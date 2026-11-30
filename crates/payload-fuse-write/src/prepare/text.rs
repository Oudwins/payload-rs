//! The JSON entry of the write-side library (`fuseWritePrepare`, used by the differential
//! corpus test/__rs/fuse-writes and available to the shadow): one request in, one result out.
//!
//! Request: `{ op: 'create' | 'update' | 'duplicate' | 'restore', data, id?, originalDoc?,
//! docWithLocales?, versionData? / prevVersionDoc? (restore: the version's data, raw and hoisted), user?:
//! [collection, id], overrideAccess, context, language, fallbackLanguage, translations?, clock:
//! [ms], ids: [['row' | 'document' | 'version', hex]], draft?, autosave?, req? }` (`req`: the
//! `encodeSnapshot(snapshotRequest(req))` compiled user functions read), values in the boundary's tree
//! encoding (`decode_value_bson`); `stored` (update) is the stored document's BSON. `duplicate`:
//! the create of a duplicate, `docWithLocales` its source as `getLatestCollectionVersion` returned
//! it, `originalDoc` upstream's `duplicatedFromDoc` (its depth-0 `afterRead` is the fused reads'
//! `after_read_original`, proven by the updates), `copy` `req.t('general:copy')`; the result adds
//! `duplicatedFrom`, the source after `beforeDuplicate` (`duplicatedFromDocWithLocales`).
//!
//! Result: `{ bail }` or `{ callerData, contextWrites: [[key, value]], invalid?: { collection,
//! errors }, doc?, storedAfter?, draft?: true (a draft save: no `doc`), version?: { doc,
//! flipFilter, flipUpdate }, unique?: [[path, locale, value]] (the all-locales publish
//! validation's `fieldValueExists` lookups), registered?: <email> (an auth create's
//! `registerLocalStrategy` lookup), clockLeft, idsLeft }` with BSON documents as hex. An auth
//! collection's request carries `auth: { hash, salt, sid? }` when the operation hashes a password.

use serde_json::{Value as Json, json};

use payload_core_validate::I18n;
use payload_engine::bson::object_id_bytes_from_hex;
use payload_engine::js::{JsVal, decode_value_bson, encode_value_text};
use payload_mongo_driver::mongodb::bson::Document;

use super::before_duplicate::{DuplicateCtx, duplicate_source};
use super::ops::{DuplicatedFrom, prepare_create_from, prepare_create_statements, prepare_update_set, prepare_update_version};
use super::plan::decode;
use super::plan::WritePlan;
use super::{
  Bail, Entropy, IdUse, Prepared, RecordedEntropy, RestoreInput, UpdateInput, VersionWrite, WriteCtx, prepare_create, prepare_global_update,
  prepare_restore, prepare_update,
};

fn hex(doc: &Document) -> Result<String, Bail> {
  let mut bytes = Vec::new();
  doc.to_writer(&mut bytes).map_err(|e| Bail::new(format!("bson:{e}")))?;
  Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn value(request: &Json, key: &str) -> Result<JsVal, Bail> {
  match request.get(key) {
    None => Ok(JsVal::Undefined),
    Some(tree) => decode_value_bson(tree).map_err(|e| Bail::new(format!("request:{key}:{e}"))),
  }
}

pub fn prepare_json(plan_json: &str, request_json: &str, stored: Option<&[u8]>) -> String {
  match decode(plan_json).map_err(Bail::new).and_then(|plan| run(&plan, request_json, stored)) {
    Ok(out) => out,
    Err(Bail(reason)) => json!({ "bail": reason }).to_string(),
  }
}

/// [`prepare_json`] with the registered write plan `plan_id` ([`super::write_plan`]): the split
/// prepare of an upload create with a file (packages/engine-rs/src/fuse-write/upload.ts), which
/// stages the file between the prepare and the statements.
pub fn prepare_registered_json(plan_id: u32, request_json: &str) -> String {
  match super::write_plan(plan_id).ok_or_else(|| Bail::new("plan")).and_then(|plan| run(&plan, request_json, None)) {
    Ok(out) => out,
    Err(Bail(reason)) => json!({ "bail": reason }).to_string(),
  }
}

/// The request-derived inputs of one prepare call.
struct Request {
  json: Json,
  entropy: RecordedEntropy,
  user: Option<(String, JsVal)>,
  i18n: Option<I18n>,
  context: JsVal,
  language: String,
  fallback_language: Vec<String>,
  data: JsVal,
  locale: Option<String>,
  override_access: bool,
  field_access: Vec<Option<bool>>,
  draft: bool,
  autosave: bool,
  req: Option<payload_fn_ir::Value>,
  /// A duplicate's `req.t('general:copy')` (setDefaultBeforeDuplicate's `localizedUnique`).
  copy: Option<String>,
  /// `{ hash, salt, sid? }`: the password the operation hashes (FUSED_WRITES.md section 17).
  auth: Option<super::AuthCtx>,
}

fn parse(request_json: &str) -> Result<Request, Bail> {
  let request: Json = serde_json::from_str(request_json).map_err(|e| Bail::new(format!("request:{e}")))?;
  let mut entropy = RecordedEntropy::default();
  for ms in request.get("clock").and_then(Json::as_array).into_iter().flatten() {
    entropy.clock.push_back(ms.as_f64().ok_or_else(|| Bail::new("request:clock"))?);
  }
  for entry in request.get("ids").and_then(Json::as_array).into_iter().flatten() {
    let kind = match entry.get(0).and_then(Json::as_str) {
      Some("row") => IdUse::Row,
      Some("document") => IdUse::Document,
      Some("version") => IdUse::Version,
      _ => return Err(Bail::new("request:ids")),
    };
    let bytes = entry.get(1).and_then(Json::as_str).and_then(object_id_bytes_from_hex).ok_or_else(|| Bail::new("request:ids"))?;
    entropy.ids.push_back((kind, bytes));
  }
  let user = match request.get("user") {
    Some(Json::Array(parts)) if parts.len() == 2 => Some((
      parts[0].as_str().ok_or_else(|| Bail::new("request:user"))?.to_string(),
      decode_value_bson(&parts[1]).map_err(|_| Bail::new("request:user"))?,
    )),
    _ => None,
  };
  let i18n = request.get("translations").filter(|t| t.is_object()).map(|t| I18n { translations: JsVal::from_json(t) });
  let context = value(&request, "context")?;
  let language = request.get("language").and_then(Json::as_str).unwrap_or("en").to_string();
  let fallback_language: Vec<String> = match request.get("fallbackLanguage") {
    Some(Json::String(s)) => vec![s.clone()],
    Some(Json::Array(items)) => items.iter().filter_map(|s| s.as_str().map(str::to_string)).collect(),
    _ => Vec::new(),
  };
  let data = value(&request, "data")?;
  let locale = request.get("locale").and_then(Json::as_str).map(str::to_string);
  let override_access = request.get("overrideAccess").and_then(Json::as_bool).unwrap_or(false);
  let field_access = match request.get("fieldAccess") {
    None | Some(Json::Null) => Vec::new(),
    Some(Json::Array(items)) => items
      .iter()
      .map(|item| match item {
        Json::Null => Ok(None),
        Json::Bool(result) => Ok(Some(*result)),
        _ => Err(Bail::new("request:fieldAccess")),
      })
      .collect::<Result<_, _>>()?,
    Some(_) => return Err(Bail::new("request:fieldAccess")),
  };
  let draft = request.get("draft").and_then(Json::as_bool).unwrap_or(false);
  let autosave = request.get("autosave").and_then(Json::as_bool).unwrap_or(false);
  let req = match request.get("req") {
    None | Some(Json::Null) => None,
    Some(snapshot) => Some(super::user_fn::request_value(snapshot)?),
  };
  let copy = request.get("copy").and_then(Json::as_str).map(str::to_string);
  let auth = match request.get("auth") {
    None | Some(Json::Null) => None,
    Some(auth) => {
      let text = |key: &str| auth.get(key).and_then(Json::as_str).map(str::to_string).ok_or_else(|| Bail::new("request:auth"));
      Some(super::AuthCtx { hash: text("hash")?, salt: text("salt")?, sid: auth.get("sid").and_then(Json::as_str).map(str::to_string) })
    }
  };
  Ok(Request { json: request, entropy, user, i18n, context, language, fallback_language, data, locale, override_access, field_access, draft, autosave, req, copy, auth })
}

/// The call context of `request`, its readings from `entropy` (`None`: the request's own).
fn ctx_of<'a>(request: &'a mut Request, entropy: Option<&'a mut dyn Entropy>) -> WriteCtx<'a> {
  WriteCtx {
    locale: request.locale.as_deref(),
    context: &request.context,
    entropy: match entropy {
      Some(entropy) => entropy,
      None => &mut request.entropy,
    },
    fallback_language: &request.fallback_language,
    language: &request.language,
    override_access: request.override_access,
    field_access: &request.field_access,
    t: request.i18n.as_ref().map(|i| i as &dyn payload_core_validate::Translate),
    user: request.user.clone(),
    draft: request.draft,
    autosave: request.autosave,
    req: request.req.clone(),
    auth: request.auth.clone(),
  }
}

impl Request {
  fn ctx(&mut self) -> WriteCtx<'_> {
    ctx_of(self, None)
  }

  /// Readings the call did not take (clock, ids).
  fn left(&self) -> (usize, usize) {
    (self.entropy.clock.len(), self.entropy.ids.len())
  }
}

/// What a driver-run prepare produced: the outcome, the readings it did not take (clock, ids)
/// and `contextWrites` as the JSON text `[[key, value], ...]` (values in the boundary's tree
/// encoding).
pub struct DriverPrepared {
  pub prepared: Prepared,
  pub left: (usize, usize),
  pub context_writes: String,
}

/// `prepare_update` with the request `request_json` (this module's format; `stored`,
/// `docWithLocales`, `originalDoc` come from `input`, the operation driver's stored-document read).
pub fn prepare_update_request(plan: &WritePlan, request_json: &str, input: &UpdateInput) -> Result<DriverPrepared, Bail> {
  let mut request = parse(request_json)?;
  let id = value(&request.json, "id")?;
  let data = request.data.clone();
  let prepared = prepare_update(plan, &id, &data, input, &mut request.ctx())?;
  let left = request.left();
  let context_writes = format!("[{}]", context_writes_text(&prepared).join(","));
  Ok(DriverPrepared { prepared, left, context_writes })
}

/// `prepare_global_update` with the request `request_json` (this module's format, without `id`;
/// `stored`, `docWithLocales`, `originalDoc` come from `input`, the global's stored document).
pub fn prepare_global_update_request(plan: &WritePlan, request_json: &str, input: &UpdateInput) -> Result<DriverPrepared, Bail> {
  let mut request = parse(request_json)?;
  let data = request.data.clone();
  let prepared = prepare_global_update(plan, &data, input, &mut request.ctx())?;
  let left = request.left();
  let context_writes = format!("[{}]", context_writes_text(&prepared).join(","));
  Ok(DriverPrepared { prepared, left, context_writes })
}

/// `prepare_restore` with the request `request_json` (this module's format, `op: 'restore'`; its
/// inputs from `input`, the restore driver's reads).
pub fn prepare_restore_request(plan: &WritePlan, request_json: &str, input: &RestoreInput) -> Result<DriverPrepared, Bail> {
  let mut request = parse(request_json)?;
  let id = value(&request.json, "id")?;
  let prepared = prepare_restore(plan, &id, input, &mut request.ctx())?;
  let left = request.left();
  let context_writes = format!("[{}]", context_writes_text(&prepared).join(","));
  Ok(DriverPrepared { prepared, left, context_writes })
}

/// `prepare_create` with the request `request_json` (this module's format), for the create driver
/// (crates/payload-fuse-write `ops`, which runs it inside the fused write).
pub fn prepare_create_request(plan: &WritePlan, request_json: &str) -> Result<DriverPrepared, Bail> {
  let mut request = parse(request_json)?;
  let data = request.data.clone();
  // `st`: the hooked write lane's statements of beforeChange's result (crates/payload-fuse-write
  // `hooked`)
  let prepared = if request.json.get("st").and_then(Json::as_bool) == Some(true) {
    prepare_create_statements(plan, &data, &mut request.ctx())?
  } else {
    prepare_create(plan, &data, &mut request.ctx())?
  };
  let left = request.left();
  let context_writes = format!("[{}]", context_writes_text(&prepared).join(","));
  Ok(DriverPrepared { prepared, left, context_writes })
}

/// The hooked write lane's update (crates/payload-fuse-write `hooked`) with the request
/// `request_json` (`data`: `dataToUpdate`): the `$set` of `updateOne`, which takes no reading.
pub fn prepare_update_set_request(plan: &WritePlan, request_json: &str) -> Result<Document, Bail> {
  let mut request = parse(request_json)?;
  let readings = request.left();
  let data = request.data.clone();
  let update = prepare_update_set(plan, &data, &mut request.ctx())?;
  if request.left() != readings {
    return Err(Bail::new("readings:set"));
  }
  Ok(update)
}

/// The hooked write lane's update: saveVersion's version of the updated document `stored_after`,
/// with the request's readings (saveVersion's `now`, the version's id), all of them used.
pub fn prepare_update_version_request(plan: &WritePlan, request_json: &str, stored_after: &Document) -> Result<VersionWrite, Bail> {
  let mut request = parse(request_json)?;
  let version = prepare_update_version(plan, stored_after, &mut request.ctx())?;
  if request.left() != (0, 0) {
    return Err(Bail::new("readings-left"));
  }
  Ok(version)
}

/// getDuplicateDocumentData's step after the read: the source document `source` (after the read
/// transform) through `delete createdAt` / `id` and `beforeDuplicate`, `duplicatedFromDoc` its
/// copy through `after_read` (the depth-0 `afterRead`), then the create on both.
fn run_duplicate(
  plan: &WritePlan,
  request: &mut Request,
  source: &JsVal,
  after_read: &dyn Fn(&mut JsVal) -> Result<(), Bail>,
  mut counting: Option<&mut CountingEntropy>,
) -> Result<(Prepared, JsVal), Bail> {
  let data = request.data.clone();
  let mut with_locales = source.clone();
  {
    let copy = request.copy.clone();
    let readings: &mut dyn Entropy = match counting.as_deref_mut() {
      Some(counting) => counting,
      None => &mut request.entropy,
    };
    duplicate_source(plan, &mut with_locales, &mut DuplicateCtx { entropy: readings, copy: copy.as_deref() })?;
  }
  let mut doc = with_locales.clone();
  after_read(&mut doc)?;
  let source = DuplicatedFrom { doc: &doc, doc_with_locales: &with_locales };
  let prepared = prepare_create_from(plan, &data, Some(source), &mut ctx_of(request, counting.map(|c| c as &mut dyn Entropy)))?;
  Ok((prepared, with_locales))
}

/// A duplicate's create for the create driver (crates/payload-fuse-write `ops`, the request in
/// this module's format with the readings of [`duplicate_readings`]).
pub fn prepare_duplicate_request(
  plan: &WritePlan,
  request_json: &str,
  source: &JsVal,
  after_read: &dyn Fn(&mut JsVal) -> Result<(), Bail>,
) -> Result<DriverPrepared, Bail> {
  let mut request = parse(request_json)?;
  let (prepared, _) = run_duplicate(plan, &mut request, source, after_read, None)?;
  let left = request.left();
  let context_writes = format!("[{}]", context_writes_text(&prepared).join(","));
  Ok(DriverPrepared { prepared, left, context_writes })
}

/// The kinds of the readings [`prepare_duplicate_request`] takes for `source`, in its order: `r` a
/// row id, `d` the document's id, `v` the version's id, `c` a clock reading (which ones it takes
/// depend on the source, which JS has not read). A validation failure bails (`invalid`: the
/// drivers have no translations).
pub fn duplicate_readings(
  plan: &WritePlan,
  request_json: &str,
  source: &JsVal,
  after_read: &dyn Fn(&mut JsVal) -> Result<(), Bail>,
) -> Result<String, Bail> {
  let mut request = parse(request_json)?;
  let mut counting = CountingEntropy::default();
  let (prepared, _) = run_duplicate(plan, &mut request, source, after_read, Some(&mut counting))?;
  if prepared.outcome.is_err() {
    return Err(Bail::new("invalid"));
  }
  Ok(counting.kinds)
}

/// Readings of any kind, recorded by kind (their values change no decision of the prepare).
#[derive(Default)]
struct CountingEntropy {
  kinds: String,
  count: u32,
}

impl Entropy for CountingEntropy {
  fn now(&mut self) -> Result<f64, Bail> {
    self.kinds.push('c');
    Ok(1_767_225_600_000.0)
  }

  fn object_id(&mut self, used_for: IdUse) -> Result<[u8; 12], Bail> {
    self.kinds.push(match used_for {
      IdUse::Row => 'r',
      IdUse::Document => 'd',
      IdUse::Version => 'v',
    });
    self.count += 1;
    let mut bytes = [0u8; 12];
    bytes[8..].copy_from_slice(&self.count.to_be_bytes());
    Ok(bytes)
  }
}

fn context_writes_text(prepared: &Prepared) -> Vec<String> {
  prepared
    .context_writes
    .iter()
    .map(|(k, v)| format!("[{},{}]", Json::String(k.clone()), encode_value_text(v)))
    .collect()
}

fn run(plan: &WritePlan, request_json: &str, stored: Option<&[u8]>) -> Result<String, Bail> {
  let mut request = parse(request_json)?;
  let data = request.data.clone();
  let mut duplicated_from = None;
  let prepared = match request.json.get("op").and_then(Json::as_str) {
    Some("create") => prepare_create(plan, &data, &mut request.ctx())?,
    Some("duplicate") => {
      let source = value(&request.json, "docWithLocales")?;
      let original_doc = value(&request.json, "originalDoc")?;
      let after_read = |doc: &mut JsVal| {
        *doc = original_doc.clone();
        Ok(())
      };
      let (prepared, with_locales) = run_duplicate(plan, &mut request, &source, &after_read, None)?;
      duplicated_from = Some(with_locales);
      prepared
    }
    Some("update") => {
      let stored = stored.ok_or_else(|| Bail::new("request:stored"))?;
      let stored = Document::from_reader(stored).map_err(|e| Bail::new(format!("request:stored:{e}")))?;
      let input = UpdateInput {
        doc_with_locales: value(&request.json, "docWithLocales")?,
        original_doc: value(&request.json, "originalDoc")?,
        current_doc: request.json.get("currentDoc").map(|_| value(&request.json, "currentDoc")).transpose()?,
        stored,
      };
      let id = value(&request.json, "id")?;
      prepare_update(plan, &id, &data, &input, &mut request.ctx())?
    }
    Some("updateGlobal") => {
      let stored = stored.ok_or_else(|| Bail::new("request:stored"))?;
      let stored = Document::from_reader(stored).map_err(|e| Bail::new(format!("request:stored:{e}")))?;
      let input = UpdateInput {
        doc_with_locales: value(&request.json, "docWithLocales")?,
        original_doc: value(&request.json, "originalDoc")?,
        current_doc: None,
        stored,
      };
      prepare_global_update(plan, &data, &input, &mut request.ctx())?
    }
    Some("restore") => {
      let stored = stored.ok_or_else(|| Bail::new("request:stored"))?;
      let stored = Document::from_reader(stored).map_err(|e| Bail::new(format!("request:stored:{e}")))?;
      let input = RestoreInput {
        stored,
        version_data: value(&request.json, "versionData")?,
        prev_version_doc: value(&request.json, "prevVersionDoc")?,
        original_doc: value(&request.json, "originalDoc")?,
      };
      let id = value(&request.json, "id")?;
      prepare_restore(plan, &id, &input, &mut request.ctx())?
    }
    _ => return Err(Bail::new("request:op")),
  };
  let mut out = serde_json::Map::new();
  // values as `encode_value_text` writes them (`-0` kept), spliced below
  let caller_data = prepared.caller_data.as_ref().map(encode_value_text);
  let context_writes = context_writes_text(&prepared);
  // the all-locales publish validation's unique lookups: `[[path, locale, value], ...]`
  let unique: Vec<String> = match &prepared.outcome {
    Ok(write) => write
      .unique
      .iter()
      .map(|u| format!("[{},{},{}]", Json::String(u.path.clone()), Json::String(u.locale.clone()), encode_value_text(&u.value)))
      .collect(),
    Err(_) => Vec::new(),
  };
  match &prepared.outcome {
    Err(invalid) => {
      let errors: Vec<Json> =
        invalid.errors.iter().map(|e| json!({ "label": e.label, "message": e.message, "path": e.path })).collect();
      out.insert("invalid".to_string(), json!({ "collection": invalid.collection, "errors": errors }));
    }
    Ok(write) if write.draft => {
      out.insert("draft".to_string(), Json::Bool(true));
      if let Some(version) = &write.version {
        out.insert(
          "version".to_string(),
          json!({ "doc": hex(&version.doc)?, "flipFilter": hex(&version.flip_filter)?, "flipUpdate": hex(&version.flip_update)? }),
        );
      }
    }
    Ok(write) => {
      out.insert("doc".to_string(), Json::String(hex(&write.doc)?));
      if let Some(email) = &write.registered {
        out.insert("registered".to_string(), Json::String(email.clone()));
      }
      if let Some(after) = &write.stored_after {
        out.insert("storedAfter".to_string(), Json::String(hex(after)?));
      }
      if let Some(version) = &write.version {
        out.insert(
          "version".to_string(),
          json!({ "doc": hex(&version.doc)?, "flipFilter": hex(&version.flip_filter)?, "flipUpdate": hex(&version.flip_update)? }),
        );
      }
    }
  }
  let (clock_left, ids_left) = request.left();
  out.insert("clockLeft".to_string(), json!(clock_left));
  out.insert("idsLeft".to_string(), json!(ids_left));
  let rest = Json::Object(out).to_string();
  let mut text = format!("{{\"contextWrites\":[{}]", context_writes.join(","));
  if let Some(caller_data) = caller_data {
    text.push_str(",\"callerData\":");
    text.push_str(&caller_data);
  }
  if !unique.is_empty() {
    text.push_str(&format!(",\"unique\":[{}]", unique.join(",")));
  }
  if let Some(duplicated_from) = &duplicated_from {
    text.push_str(",\"duplicatedFrom\":");
    text.push_str(&encode_value_text(duplicated_from));
  }
  if rest.len() > 2 {
    text.push(',');
    text.push_str(&rest[1..]);
  } else {
    text.push('}');
  }
  Ok(text)
}
