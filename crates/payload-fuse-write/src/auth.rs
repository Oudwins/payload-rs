//! The operation driver of the fused session updates of `refresh` and `logout`
//! (packages/payload/src/auth/operations, FUSED_WRITES.md section 15), in a Rust-owned
//! transaction:
//!
//! 1. db-mongodb's `findOne` of the user (`{ id: { equals } }`, cast), in the transaction; none
//!    bails (the exact lane throws upstream's error);
//! 2. [`crate::prepare::prepare_session_update`] on it: the `$set` upstream's `db.updateOne` of the
//!    whole user document sends;
//! 3. `refresh`: the update as `findAndModify` (`new: true`), whose value is the document
//!    refresh's second `findOne` reads in the transaction, read-transformed; the transaction stays
//!    open (JS signs the token and runs `applyUserReadAccess` before the commit, as upstream);
//!    `logout`: the `update` command, then the commit.
//!
//! Resolves with `[text, state | '']`: `text` the user's JSON (`refresh`), `true` (`logout`),
//! `!<reason>` a bail (the transaction is aborted) or `!!<error JSON>` a failed commit. With
//! `state` (the write lane-shadow) the user document is read inside the transaction, which is then
//! aborted.

use payload_mongo_driver::mongodb::bson::{Bson, Document, RawDocument, RawDocumentBuf, rawdoc};
use payload_mongo_driver::{FindSpec, Flags, find_one_raw, transform_raw, txn_end};

use crate::prepare::{SessionChange, prepare_session_update, write_plan};
use crate::send;
use crate::state::{StateRead, read_state};

pub struct SessionsRequest {
  database: Option<String>,
  collection: String,
  query: Document,
  plan: u32,
  /// The read plan of the result (`refresh`'s second `findOne`), with `allowAdditionalKeys`.
  result_plan: Option<(u32, bool)>,
  change: SessionChange,
}

/// Decodes `{ op: 'authSessions', d?, c, t: <BSON { q }>, wp, rp?, aak?, k: 'extend' | 'remove' | 'removeAll',
/// sid?, n?, e?, x? }` (`n` extendSession's `Date.now()`, `e` the session expiration in seconds,
/// `x` removeExpiredSessions' `new Date()`).
pub fn decode(request: &RawDocument) -> Result<SessionsRequest, String> {
  let text = |key: &str| request.get_str(key).map(str::to_string).map_err(|_| format!("auth:{key}"));
  let number = |key: &str| match request.get(key) {
    Ok(Some(value)) => value.as_f64().or_else(|| value.as_i32().map(f64::from)).ok_or_else(|| format!("auth:{key}")),
    _ => Err(format!("auth:{key}")),
  };
  let id = |key: &str| match request.get(key) {
    Ok(Some(value)) => value
      .as_i32()
      .map(i64::from)
      .or_else(|| value.as_i64())
      .and_then(|id| u32::try_from(id).ok())
      .ok_or_else(|| format!("auth:{key}")),
    _ => Err(format!("auth:{key}")),
  };
  let change = match request.get_str("k").map_err(|_| "auth:k")? {
    "extend" => SessionChange::Extend {
      sid: text("sid")?,
      now: number("n")?,
      expiration_seconds: number("e")?,
      expired_before: number("x")?,
    },
    "remove" => SessionChange::Remove { sid: text("sid")? },
    "removeAll" => SessionChange::RemoveAll,
    _ => return Err("auth:k".to_string()),
  };
  let result_plan = match request.get("rp") {
    Ok(Some(_)) => Some((id("rp")?, request.get_bool("aak").unwrap_or(false))),
    _ => None,
  };
  Ok(SessionsRequest {
    database: request.get_str("d").ok().map(str::to_string),
    collection: text("c")?,
    query: {
      let template = RawDocument::from_bytes(request.get_binary("t").map_err(|_| "auth:t")?.bytes).map_err(|_| "auth:t")?;
      Document::try_from(template.get_document("q").map_err(|_| "auth:q")?).map_err(|_| "auth:q")?
    },
    plan: id("wp")?,
    result_plan,
    change,
  })
}

/// Runs `request` in transaction `txn` (see the module comment).
pub async fn exec(client: u32, txn: u32, request: SessionsRequest, state: Option<(Option<String>, Vec<StateRead>)>) -> Vec<String> {
  match run(client, txn, &request, state.as_ref()).await {
    Ok(texts) => texts,
    Err(reason) => {
      let _ = txn_end(txn, false).await;
      vec![reason, String::new()]
    }
  }
}

async fn run(
  client: u32,
  txn: u32,
  request: &SessionsRequest,
  state: Option<&(Option<String>, Vec<StateRead>)>,
) -> Result<Vec<String>, String> {
  let plan = write_plan(request.plan).ok_or("!auth:plan")?;
  let database = request.database.clone();
  let find = FindSpec { filter: request.query.clone(), ..FindSpec::default() };
  let stored = find_one_raw(client, database.as_deref(), &request.collection, find, Some(txn))
    .await
    .map_err(|error| format!("!statement:{error}"))?
    .ok_or("!auth:notFound")?;
  let stored = Document::try_from(stored.as_ref()).map_err(|_| "!auth:stored")?;
  let update = prepare_session_update(&plan, &stored, &request.change).map_err(|bail| format!("!{}", bail.0))?;
  let update = RawDocumentBuf::from_document(&update).map_err(|_| "!auth:update")?;
  let query = RawDocumentBuf::from_document(&request.query).map_err(|_| "!auth:q")?;
  let text = match request.result_plan {
    Some((result_plan, allow_additional_keys)) => {
      let command = rawdoc! {
        "findAndModify": request.collection.as_str(),
        "query": query,
        "remove": false,
        "new": true,
        "upsert": false,
        "update": update,
      };
      let reply = send(client, txn, database.clone(), command, true).await?;
      let Some(Bson::Document(value)) = reply.get("value") else {
        return Err("!auth:notFound".to_string());
      };
      let value = RawDocumentBuf::from_document(value).map_err(|_| "!statement:value")?;
      transform_raw(result_plan, Flags { allow_additional_keys, locale_keep: 0, locale_primary: 0 }, false, value.as_bytes())
        .map_err(|error| format!("!transform:{error}"))?
    }
    None => {
      let command = rawdoc! {
        "update": request.collection.as_str(),
        "updates": [{ "q": query, "u": update, "upsert": false, "multi": false }],
        "ordered": true,
      };
      send(client, txn, database.clone(), command, true).await?;
      "true".to_string()
    }
  };
  if let Some((database, reads)) = state {
    let state = read_state(client, database.as_deref(), Some(txn), reads).await;
    let _ = txn_end(txn, false).await;
    return state.map(|state| vec![text, state]).map_err(|_| "!shadow:state".to_string());
  }
  if request.result_plan.is_none() {
    if let Err(error) = txn_end(txn, true).await {
      return Ok(vec![format!("!!{error}"), String::new()]);
    }
  }
  Ok(vec![text, String::new()])
}
