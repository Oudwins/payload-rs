//! The source read of a fused `duplicate` (collections/operations/duplicate.ts, which runs
//! `createOperation({ duplicateFromID })`; duplicateDocument/index.ts `getDuplicateDocumentData`),
//! the first of its two native calls on one Rust-owned transaction (FUSED_WRITES.md section 13,
//! "duplicate"):
//!
//! 1. `getLatestCollectionVersion` in the transaction: with drafts the source's latest version
//!    (`findVersions`, `latest: true`, `-updatedAt`, limit 1; its `version` with `id`), otherwise,
//!    or when there is none, the `findOne` of the source read (the read access where combined into
//!    it); none bails (the exact lane throws `NotFound` / `Forbidden`);
//! 2. a dry run of the duplicate's prepare on it: the kinds of the clock and ObjectId readings it
//!    takes in upstream's order (the row ids of `beforeDuplicate` depend on the source, which JS
//!    has not read), a bail or a validation failure aborting.
//!
//! JS then takes those readings and sends the create (crates/payload-fuse-write `ops`, with the
//! source document as `sd`) on the same transaction.

use payload_engine::js::JsVal;
use payload_fuse_mongo::{find_stored, read_transformed};
use payload_mongo_driver::mongodb::bson::{Document, RawDocument, RawDocumentBuf};
use payload_mongo_driver::{FindSpec, find_raw, find_spec};

use crate::prepare::{Bail, duplicate_readings, write_plan};
use crate::{ResultRead, abort};

pub struct SourceRequest {
  pub database: Option<String>,
  /// With drafts: the versions collection and the latest version's find.
  pub latest: Option<(String, FindSpec)>,
  /// WP-I's write plan id and the prepare request (prepare/text.rs format, without readings).
  pub plan: u32,
  pub prepare: String,
}

/// Decodes `{ d?, wp, p, vc?, lv?: <BSON { lv }> }` (`lv`: the by-id template's latest-version
/// find with the source's id, or the one of the read access where).
pub fn decode(bytes: &[u8]) -> Result<SourceRequest, String> {
  let request = RawDocument::from_bytes(bytes).map_err(|e| e.to_string())?;
  let latest = match (request.get_str("vc"), request.get_binary("lv")) {
    (Ok(versions), Ok(template)) => {
      let template = RawDocument::from_bytes(template.bytes).map_err(|e| e.to_string())?;
      let spec = template.get_document("lv").map_err(|e| e.to_string())?;
      let spec = find_spec(&Document::try_from(spec).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
      Some((versions.to_string(), spec))
    }
    _ => None,
  };
  Ok(SourceRequest {
    database: request.get_str("d").ok().map(str::to_string),
    latest,
    plan: request.get_i32("wp").map_err(|e| e.to_string())? as u32,
    prepare: request.get_str("p").map_err(|e| e.to_string())?.to_string(),
  })
}

/// Runs the source read and the dry run in transaction `txn`: `[kinds, storedHex]` (`kinds` the
/// readings, `r` / `d` / `v` / `c`; `storedHex` the source document as read, a version's `version`
/// with `_id = parent`), or `[!reason]` with the transaction aborted.
pub async fn source(client: u32, txn: u32, request: SourceRequest, read: &ResultRead) -> Vec<String> {
  match run(client, txn, request, read).await {
    Ok((kinds, stored)) => vec![kinds, stored.as_bytes().iter().map(|b| format!("{b:02x}")).collect()],
    Err(reason) => vec![abort(txn, reason).await],
  }
}

async fn run(client: u32, txn: u32, request: SourceRequest, read: &ResultRead) -> Result<(String, RawDocumentBuf), String> {
  let stored = stored_source(client, txn, &request, read).await?;
  let plan = write_plan(request.plan).ok_or("!prepare:plan")?;
  let doc = source_document(read, &stored)?;
  let kinds = duplicate_readings(&plan, &request.prepare, &doc, &|doc| source_after_read(read, doc))
    .map_err(|Bail(reason)| format!("!prepare:{reason}"))?;
  Ok((kinds, stored))
}

/// `getLatestCollectionVersion` (no `published`): the latest version's document with drafts, else
/// the `findOne`.
async fn stored_source(client: u32, txn: u32, request: &SourceRequest, read: &ResultRead) -> Result<RawDocumentBuf, String> {
  if let Some((versions, find)) = &request.latest {
    let find = FindSpec { filter: find.filter.clone(), sort: find.sort.clone(), skip: find.skip, limit: find.limit, ..FindSpec::default() };
    let found = find_raw(client, request.database.as_deref(), versions, find, Some(txn)).await.map_err(|_| "!duplicate:latestVersion:find")?;
    if let Some(version) = found.into_iter().next() {
      let version = Document::try_from(version.as_ref()).map_err(|_| "!duplicate:latestVersion")?;
      return crate::by_id::returned_version(&version);
    }
  }
  let stored = find_stored(client, &read.reads, txn).await.map_err(|reason| format!("!{reason}"))?;
  stored.ok_or_else(|| "!duplicate:notFound".to_string())
}

/// `duplicatedFromDocWithLocales` as read: the source document after db-mongodb's read transform
/// (the collection's, as `findOne` / `findVersions` leave it), with the read plan of `read`.
pub(crate) fn source_document(read: &ResultRead, stored: &RawDocument) -> Result<JsVal, String> {
  read_transformed(read.plan, &read.reads, stored, false).map_err(|bail| format!("!{}", bail.0))
}

/// getDuplicateDocumentData's `afterRead({ depth: 0, fallbackLocale: null, overrideAccess: true,
/// showHiddenFields: true, locale: req.locale })` (`payload_fuse::after_read_original`, with the
/// collection plan and locales of `read`).
pub(crate) fn source_after_read(read: &ResultRead, doc: &mut JsVal) -> Result<(), Bail> {
  payload_fuse::after_read_original(&read.request_json, doc).map_err(|bail| Bail(bail.0))
}
