//! The write-side steps of a fused write on Rust values (packages/engine-rs/FUSED_WRITES.md
//! section 12): upstream's `beforeValidate`, `beforeChange` (default validators, Payload's own
//! hooks), the operation's own steps, db-mongodb's write transform and mongoose's casting, from a
//! [`WritePlan`]. No Node-API, no JS, no I/O.

mod auth;
mod before_change;
mod before_duplicate;
mod before_validate;
mod exec;
mod heap;
mod json_schema;
mod mongoose;
mod ops;
pub mod plan;
mod read;
mod run;
mod text;
mod transform;
mod unique;
mod user_fn;
#[cfg(test)]
mod tests;

use std::time::{SystemTime, UNIX_EPOCH};

use payload_core_validate::Translate;
use payload_engine::js::JsVal;
use payload_mongo_driver::mongodb::bson::{Document, oid::ObjectId};

pub use auth::{SessionChange, prepare_session_update};
pub use ops::{prepare_create, prepare_global_update, prepare_restore, prepare_update};
pub use plan::{WritePlan, register_write_plan, write_plan};
pub use text::{
  DriverPrepared, duplicate_readings, prepare_create_request, prepare_duplicate_request, prepare_global_update_request, prepare_json,
  prepare_registered_json, prepare_restore_request, prepare_update_request, prepare_update_set_request, prepare_update_version_request,
};
pub use unique::UniqueLookup;

/// Not modelled for this input: run the exact lane with the untouched arguments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bail(pub String);

impl Bail {
  pub fn new(reason: impl Into<String>) -> Bail {
    Bail(reason.into())
  }
}

/// What a nondeterministic reading is for (12.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdUse {
  /// A row id (`baseIDField`: bson-objectid's `new ObjectId().toHexString()`).
  Row,
  /// The main document's `_id` (mongoose's `auto` default).
  Document,
  /// The version document's `_id`.
  Version,
}

/// The clock and ObjectId readings upstream takes (12.3).
pub trait Entropy {
  /// One upstream `new Date()` (ms since the epoch).
  fn now(&mut self) -> Result<f64, Bail>;
  /// One upstream `new ObjectId()`.
  fn object_id(&mut self, used_for: IdUse) -> Result<[u8; 12], Bail>;
}

/// The live lane's readings: the system clock and new ObjectIds.
pub struct SystemEntropy;

impl Entropy for SystemEntropy {
  fn now(&mut self) -> Result<f64, Bail> {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| Bail::new("clock"))?;
    Ok(elapsed.as_millis() as f64)
  }

  fn object_id(&mut self, _used_for: IdUse) -> Result<[u8; 12], Bail> {
    Ok(ObjectId::new().bytes())
  }
}

/// Replays recorded readings in order (the shadow, the differential corpus); bails when a
/// reading is missing or of another kind.
#[derive(Clone, Debug, Default)]
pub struct RecordedEntropy {
  pub clock: std::collections::VecDeque<f64>,
  pub ids: std::collections::VecDeque<(IdUse, [u8; 12])>,
}

impl Entropy for RecordedEntropy {
  fn now(&mut self) -> Result<f64, Bail> {
    self.clock.pop_front().ok_or_else(|| Bail::new("entropy:clock"))
  }

  fn object_id(&mut self, used_for: IdUse) -> Result<[u8; 12], Bail> {
    match self.ids.pop_front() {
      Some((recorded, bytes)) if recorded == used_for => Ok(bytes),
      _ => Err(Bail::new("entropy:objectId")),
    }
  }
}

/// The request-derived inputs of one call (12.2).
pub struct WriteCtx<'a> {
  /// `req.user` as authorship reads it: `Some((user.collection, user.id))` when both are set.
  pub user: Option<(String, JsVal)>,
  pub override_access: bool,
  /// Without `overrideAccess`: per `Field::access` index, `field.access[operation]`'s result for
  /// this call (`None`: the operation has no access function, upstream calls nothing).
  pub field_access: &'a [Option<bool>],
  /// `req.context` at the start of the operation.
  pub context: &'a JsVal,
  /// `req.locale` (`None` without localization; `'all'` / `'*'` bail).
  pub locale: Option<&'a str>,
  /// `req.t`: only used to build a validation error (`None`: every validation failure bails).
  pub t: Option<&'a dyn Translate>,
  /// `req.i18n.language` / `fallbackLanguage` (labels of validation errors).
  pub language: &'a str,
  pub fallback_language: &'a [String],
  pub entropy: &'a mut dyn Entropy,
  /// The operation's `draft` argument (truthy); with drafts it decides `isSavingDraft`. Added
  /// 2026-11-25 (drafts).
  pub draft: bool,
  /// The operation's `autosave` argument (the version's `autosave`).
  pub autosave: bool,
  /// `req` as compiled user functions read it (`payload_fn_ir::lanes::from_typed` of the
  /// dispatch's `snapshotRequest(req)`, without `context`, which the operation changes): `None`
  /// when the plan's user functions do not read it (reading it then bails).
  pub req: Option<payload_fn_ir::Value>,
  /// An auth collection's password handling (FUSED_WRITES.md section 17), taken by JS where
  /// upstream hashes: `None` when the operation hashes nothing.
  pub auth: Option<AuthCtx>,
}

/// `generatePasswordSaltHash`'s result for the operation's password (JS: pbkdf2), and for an
/// update of a collection with sessions what writeDocument keeps of them.
#[derive(Clone, Debug)]
pub struct AuthCtx {
  pub hash: String,
  pub salt: String,
  /// update with `useSessions`: `req.user._sid` when `req.user` is the updated document (its
  /// session is kept), else `None` (all sessions are removed).
  pub sid: Option<String>,
}

/// The input of `prepare_update` from the operation's first statement (12.4).
pub struct UpdateInput {
  /// The stored document as the find returned it.
  pub stored: Document,
  /// `docWithLocales`: `stored` after db-mongodb's read transform.
  pub doc_with_locales: JsVal,
  /// `originalDoc`: `afterRead` (depth 0) of a deep copy of `docWithLocales`.
  pub original_doc: JsVal,
  /// With `localizeStatus`, for an update that is not a draft save: the main document as
  /// `payload.db.findOne({ locale: 'all' })` returns it, the `currentDoc` of
  /// `buildLocalizedPublishData` when the update publishes the request's locale (`stored` is then
  /// that document too). `None`: such a publish bails `drafts:localePublish`.
  pub current_doc: Option<JsVal>,
}

/// The input of `prepare_restore` from restoreVersion's reads.
pub struct RestoreInput {
  /// The main document as the find returned it (what `updateOne`'s `$set` applies to).
  pub stored: Document,
  /// The restored version's `version` after db-mongodb's read transform (`docWithLocales`).
  pub version_data: JsVal,
  /// `prevVersionDoc`: `afterRead` (depth 0, the validation locale) of a copy of `version_data`.
  pub prev_version_doc: JsVal,
  /// `originalDoc`: `afterRead` (depth 0, the validation locale) of a copy of the latest document
  /// (`getLatestCollectionVersion`).
  pub original_doc: JsVal,
}

/// The outcome of a prepare call (12.4).
#[derive(Debug)]
pub struct Prepared {
  /// create: the caller's `data` after `beforeValidate` (upstream mutates it in place).
  pub caller_data: Option<JsVal>,
  /// update: `data` after `beforeValidate` (its copy of the caller's), which upstream's
  /// `afterChange` gets; a fused write's result path after the commit runs it (FUSED_WRITES.md
  /// section 13).
  pub validated_data: Option<JsVal>,
  /// `req.context` keys upstream sets, in order, with their final values.
  pub context_writes: Vec<(String, JsVal)>,
  pub outcome: Result<PreparedWrite, Invalid>,
}

#[derive(Debug)]
pub struct PreparedWrite {
  /// create: `documents[0]` of the insert; update: the `update` of the findAndModify.
  pub doc: Document,
  /// update: the document the findAndModify returns.
  pub stored_after: Option<Document>,
  /// update: a draft save (`isSavingDraft`): no main statement (`doc` is empty, `stored_after`
  /// `None`), the version is built from beforeChange's result.
  pub draft: bool,
  pub version: Option<VersionWrite>,
  /// The all-locales publish validation's `fieldValueExists` lookups (unique fields with a value,
  /// in upstream's order): the driver runs them before any statement, a conflict bails.
  pub unique: Vec<UniqueLookup>,
  /// An auth create with the local strategy: the email `registerLocalStrategy` looks up
  /// (`payload.find({ where: { email: { equals } } })` in the transaction); a registered one is
  /// upstream's `ValidationError` (the driver bails).
  pub registered: Option<String>,
}

#[derive(Debug)]
pub struct VersionWrite {
  /// `documents[0]` of `insert _<slug>_versions`.
  pub doc: Document,
  /// The latest-flip `updateMany`'s filter and update.
  pub flip_filter: Document,
  pub flip_update: Document,
}

/// The `ValidationError` upstream throws from `beforeChange`.
#[derive(Clone, Debug)]
pub struct Invalid {
  pub collection: String,
  pub id: Option<JsVal>,
  pub errors: Vec<FieldError>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FieldError {
  pub label: String,
  pub message: String,
  pub path: String,
}
