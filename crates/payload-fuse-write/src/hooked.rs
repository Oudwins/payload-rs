//! The database steps of the hooked write lane (packages/engine-rs/src/fuse-write/hooked.ts,
//! FUSED_WRITES.md section 16). The operation runs in JS with its hooks; its transaction is a
//! Rust-owned one, and the statements of its database step are sent here, in it, from the prepare
//! of beforeChange's result (WP-I's write transform and mongoose's casting, prepare `st` mode),
//! without the commit: JS goes on with the operation's `afterRead` and `afterChange`, then commits.
//!
//! - `create`: db-mongodb `create` and saveVersion's `createVersion` (the document insert, the
//!   version insert, the latest flip; no `enforceMaxVersions`, the id is generated), one
//!   `bulkWrite` when merging. The result is the inserted document (`payload.db.create`'s, before
//!   its read transform, which JS runs).
//! - `updateByID`: utilities/update.ts `writeDocument`: db-mongodb `updateOne` (`findAndModify`
//!   of the `$set`), then saveVersion (the version of the document it returned, its insert and the
//!   latest flip, `enforceMaxVersions`' find and delete). The result is saveVersion's returned
//!   version, or without versions the updated document.
//!
//! - `deleteByID`: deleteByID.ts's `deleteCollectionVersions` (`deleteVersions` of the parent),
//!   `payload.db.deleteOne` (`findAndModify` with `remove`) and `deleteUserPreferences` (the
//!   preferences `delete`), in that order. The result is the removed document.
//!
//! The result is `[hex]`, the result document's BSON as hex; `[!reason]` when the step did not run
//! (a prepare bail, a statement the server refused): the transaction is then aborted, and JS runs
//! upstream's database step in a new one (nothing else was written in it: the operations' earlier
//! statements are reads).

use payload_mongo_driver::mongodb::bson::{Bson, RawDocument, RawDocumentBuf, rawdoc};

use crate::by_id::{ByID, ByIDRequest, delete_command, delete_older_versions, max_versions_find, returned_version, to_raw, version_writes};
use crate::ops::{OpRequest, prepared_create};
use crate::prepare::{prepare_update_set_request, prepare_update_version_request, write_plan};
use crate::state::{StateRead, read_state};
use crate::{ResultOf, abort, inserted_document, send, send_writes};

/// Runs a hooked create's statements in transaction `txn` (`request`: [`crate::ops::decode`] of a
/// request with a prepare in `st` mode).
pub async fn create(client: u32, txn: u32, request: OpRequest, state: Option<State>) -> Vec<String> {
  let ran = create_steps(client, txn, request).await;
  outcome(client, txn, ran, state).await
}

/// The write lane-shadow's state reads: the touched collections read inside the transaction after
/// the step, which is then aborted.
pub type State = (Option<String>, Vec<StateRead>);

/// `[hex]`, with `state` `[hex, stateJson]` (the transaction aborted), or `[!reason]` (aborted).
async fn outcome(client: u32, txn: u32, ran: Result<RawDocumentBuf, String>, state: Option<State>) -> Vec<String> {
  let doc = match ran {
    Ok(doc) => doc,
    Err(reason) => return vec![abort(txn, reason).await],
  };
  let Some((database, reads)) = state else { return vec![hex(&doc)] };
  let read = read_state(client, database.as_deref(), Some(txn), &reads).await;
  let _ = abort(txn, String::new()).await;
  match read {
    Ok(state) => vec![hex(&doc), state],
    Err(_) => vec!["!shadow:state".to_string()],
  }
}

async fn create_steps(client: u32, txn: u32, request: OpRequest) -> Result<RawDocumentBuf, String> {
  let OpRequest { database, prepare, .. } = request;
  let prepare = prepare.ok_or("!hooked:prepare")?;
  let (statements, unique, ..) = prepared_create(prepare, database.as_deref(), None)?;
  if unique.is_some() {
    return Err("!hooked:unique".to_string());
  }
  let inserted = statements
    .iter()
    .find(|s| s.result == ResultOf::Inserted)
    .and_then(|s| inserted_document(&s.command))
    .ok_or("!hooked:inserted")?;
  if statements.iter().any(|s| !s.in_txn || s.result == ResultOf::Value) {
    return Err("!hooked:statements".to_string());
  }
  send_writes(client, txn, statements.into_iter().map(|s| (s.database, s.command)).collect()).await?;
  Ok(inserted)
}

/// Runs a hooked update's statements in transaction `txn` (`request`: [`crate::by_id::decode`] of
/// an `updateByID` request without a lock check, its prepare request in `st` mode: `data` is
/// `dataToUpdate`, the readings saveVersion's).
pub async fn update(client: u32, txn: u32, request: ByIDRequest, state: Option<State>) -> Vec<String> {
  let ran = update_steps(client, txn, &request).await;
  outcome(client, txn, ran, state).await
}

async fn update_steps(client: u32, txn: u32, request: &ByIDRequest) -> Result<RawDocumentBuf, String> {
  if request.op == ByID::Delete {
    return delete_steps(client, txn, request).await;
  }
  if request.lock.is_some() || request.latest.is_some() || request.global.is_some() {
    return Err("!hooked:request".to_string());
  }
  let (plan_id, prepare) = request.update.as_ref().ok_or("!hooked:prepare")?;
  let plan = write_plan(*plan_id).ok_or("!hooked:plan")?;
  let update = prepare_update_set_request(&plan, prepare).map_err(|bail| format!("!prepare:{}", bail.0))?;
  let database = request.database.clone();
  let command = rawdoc! {
    "findAndModify": request.collection.as_str(),
    "query": request.query.clone(),
    "remove": false,
    "new": true,
    "upsert": false,
    "update": to_raw(&update)?,
  };
  let reply = send(client, txn, database.clone(), command, true).await?;
  let value = match reply.get("value") {
    Some(Bson::Document(value)) => value.clone(),
    _ => return Err("!byID:notFound".to_string()),
  };
  let Some((versions, max_find, _)) = &request.versions else {
    if plan.versions.is_some() {
      return Err("!hooked:versions".to_string());
    }
    return to_raw(&value);
  };
  let version = prepare_update_version_request(&plan, prepare, &value).map_err(|bail| format!("!prepare:{}", bail.0))?;
  let returned = returned_version(&version.doc)?;
  send_writes(client, txn, version_writes(&database, versions, &version)?).await?;
  let oldest = max_versions_find(client, txn, database.as_deref(), versions, max_find.as_ref()).await?;
  delete_older_versions(client, txn, request, versions, oldest.as_deref()).await?;
  Ok(returned)
}

async fn delete_steps(client: u32, txn: u32, request: &ByIDRequest) -> Result<RawDocumentBuf, String> {
  if request.lock.is_some() || request.global.is_some() || request.upload_files.is_some() {
    return Err("!hooked:request".to_string());
  }
  let database = request.database.clone();
  if let Some((versions, _, Some(filter))) = &request.versions {
    send(client, txn, database.clone(), delete_command(versions, filter.clone()), true).await?;
  }
  let command = rawdoc! {
    "findAndModify": request.collection.as_str(),
    "query": request.query.clone(),
    "remove": true,
    "new": false,
    "upsert": false,
  };
  let reply = send(client, txn, database.clone(), command, true).await?;
  let doc = match reply.get("value") {
    Some(Bson::Document(value)) => to_raw(value)?,
    _ => return Err("!byID:notFound".to_string()),
  };
  if let Some((preferences, filter)) = &request.preferences {
    send(client, txn, database, delete_command(preferences, filter.clone()), true).await?;
  }
  Ok(doc)
}

fn hex(doc: &RawDocument) -> String {
  const DIGITS: &[u8; 16] = b"0123456789abcdef";
  let mut out = String::with_capacity(doc.as_bytes().len() * 2);
  for byte in doc.as_bytes() {
    out.push(char::from(DIGITS[usize::from(byte >> 4)]));
    out.push(char::from(DIGITS[usize::from(byte & 0xf)]));
  }
  out
}
