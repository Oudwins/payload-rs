//! The operations' own steps around the field traversals (collections/operations/create.ts,
//! updateByID.ts + utilities/update.ts, db-mongodb create.ts / updateOne.ts / createVersion.ts,
//! versions/saveVersion.ts), in upstream's order.

use std::cell::{Cell, RefCell};

use payload_engine::js::JsVal;
use payload_mongo_driver::mongodb::bson::{Bson, DateTime, Document, doc};

use super::before_change::{NEW_DOC_KEY, before_change};
use super::before_validate::{INTERNAL_KEY, SUBMITTED_AUTHORSHIP_KEY, before_validate};
use super::exec::Exec;
use super::heap::{Heap, Ref, V};
use super::mongoose::{apply_set, build_insert, cast_set_update};
use super::plan::{Field, Kind, WritePlan};
use super::read::read_document;
use super::run::{Operation, Run, S};
use super::transform::{iso, transform_write};
use super::unique::pass_lookups;
use super::{Bail, IdUse, Invalid, Prepared, PreparedWrite, RestoreInput, UniqueLookup, UpdateInput, VersionWrite, WriteCtx};

fn new_run<'e>(
  plan: &'e WritePlan,
  ctx: &'e mut WriteCtx<'_>,
  operation: Operation,
  id: Option<JsVal>,
  saving_draft: bool,
) -> Result<Run<'e>, Bail> {
  if !ctx.context.is_nullish() && !matches!(ctx.context, JsVal::Obj(_)) {
    return Err(Bail::new("context:shape"));
  }
  if ctx.context.has(SUBMITTED_AUTHORSHIP_KEY) || ctx.context.has(INTERNAL_KEY) {
    // upstream mutates the object a previous operation left there
    return Err(Bail::new("context:submittedAuthorship"));
  }
  if matches!(ctx.locale, Some("all" | "*")) {
    return Err(Bail::new("locale:all"));
  }
  if plan.localization.is_some() != ctx.locale.is_some() {
    return Err(Bail::new("locale:missing"));
  }
  Ok(Run {
    locale: ctx.locale.map(str::to_string),
    merge_locale_actions: RefCell::new(Vec::new()),
    bail: RefCell::new(None),
    context_order: RefCell::new(Vec::new()),
    entropy: RefCell::new(&mut *ctx.entropy),
    errors: RefCell::new(Vec::new()),
    fallback_language: ctx.fallback_language,
    heap: RefCell::new(Heap::default()),
    id,
    internal: Cell::new(None),
    is_new_doc: Cell::new(None),
    language: ctx.language,
    operation,
    override_access: ctx.override_access,
    field_access: ctx.field_access,
    plan,
    restoring_version: ctx.context.get("isRestoringVersion").truthy(),
    root_data: Cell::new(None),
    submitted: Cell::new(None),
    t: ctx.t,
    user: ctx.user.clone(),
    status_field_access: Cell::new(false),
    saving_draft,
    autosave: ctx.autosave,
    validation_pass: false,
    req: ctx.req.clone(),
    checked: RefCell::new(Vec::new()),
    root_doc: RefCell::new(V::Undef),
    auth: ctx.auth.clone(),
  })
}

/// `config.localization && hasDraftsEnabled && publishAllLocales` (`publishAllLocales = !draft &&
/// !(localizeStatus && locale !== 'all')`; no `publishAllLocales` argument: the dispatch guards
/// it; `locale: 'all'` bailed in `new_run`): the operation validates every locale with
/// `validateLocalWithLocaleKeyedData` after its beforeChange (create.ts, utilities/update.ts; with
/// `localizeStatus` only for an authorized all-locales status, which needs `locale: 'all'`).
fn publishes_all_locales(plan: &WritePlan, draft: bool) -> bool {
  plan.localization.is_some() && plan.drafts.as_ref().is_some_and(|d| !d.localize_status) && !draft
}

/// The readings a validation pass would take (none: it skips the field hooks).
struct NoReadings;

impl super::Entropy for NoReadings {
  fn now(&mut self) -> Result<f64, Bail> {
    Err(Bail::new("drafts:localizedPublish:clock"))
  }

  fn object_id(&mut self, _used_for: IdUse) -> Result<[u8; 12], Bail> {
    Err(Bail::new("drafts:localizedPublish:objectId"))
  }
}

/// `validateLocalWithLocaleKeyedData({ data: dataWithLocales, locale: 'all' })`
/// (collections/operations/local/validate.ts, utilities/runLocaleScopedValidation.ts,
/// operations/validate.ts, utilities/runValidationLifecycle.ts with `skipAccessControl` and
/// `skipMutationHooks`): per locale code (`resolveValidationLocales`), on independent copies, the
/// data flattened to that locale (`flattenDataByLocale`) goes through beforeChange with
/// `skipHooks` and `isValidationOperation` on a request of that locale, then
/// `validateUniqueConstraints`. A pass without errors has no observable effect (the request,
/// its context and the data are clones; no hook runs, no reading is taken); any error bails, the
/// exact lane throws the aggregated `ValidationError`. The unique fields' `fieldValueExists`
/// lookups of the passes are returned (unique.rs; the driver runs them), unique compound indexes
/// bail.
///
/// create: no id and no source data (`docWithLocales` and `originalDoc` are one `{}`); update:
/// `sourceData` is the operation's `docWithLocales` and `publicationHookDoc` (its `originalDoc`
/// here) as beforeChange left them, `originalDoc` of a pass being the latter for the request's
/// locale, else `docWithLocales` flattened to the pass's locale.
fn validate_all_locales(run: &Run<'_>, result: Ref, source: Option<(Ref, Ref)>) -> Result<Vec<UniqueLookup>, Bail> {
  let plan = run.plan;
  let mut lookups = Vec::new();
  let Some(localization) = &plan.localization else {
    return Ok(lookups);
  };
  if plan.unique_indexes {
    return Err(Bail::new("drafts:localizedPublish:uniqueIndex"));
  }
  let has_unique = plan.fields.iter().any(Field::has_unique);
  if localization.filter_available_locales {
    // `resolveValidationLocales` calls it (a user function)
    return Err(Bail::new("drafts:localizedPublish:filterAvailableLocales"));
  }
  let (data, source) = {
    let heap = run.heap.borrow();
    let source = source.map(|(doc_with_locales, original_doc)| (heap.export(&V::Ref(doc_with_locales)), heap.export(&V::Ref(original_doc))));
    (heap.export(&V::Ref(result)), source)
  };
  let mut seen: Vec<&str> = Vec::new();
  for locale in &localization.locale_codes {
    if seen.contains(&locale.as_str()) {
      continue;
    }
    seen.push(locale);
    let mut readings = NoReadings;
    let pass = Run {
      locale: Some(locale.clone()),
      merge_locale_actions: RefCell::new(Vec::new()),
      bail: RefCell::new(None),
      context_order: RefCell::new(Vec::new()),
      entropy: RefCell::new(&mut readings),
      errors: RefCell::new(Vec::new()),
      fallback_language: run.fallback_language,
      heap: RefCell::new(Heap::default()),
      id: run.id.clone(),
      internal: Cell::new(None),
      is_new_doc: Cell::new(None),
      language: run.language,
      operation: run.operation,
      override_access: run.override_access,
      field_access: run.field_access,
      plan,
      restoring_version: false,
      root_data: Cell::new(None),
      submitted: Cell::new(None),
      t: run.t,
      user: run.user.clone(),
      status_field_access: Cell::new(false),
      saving_draft: false,
      autosave: false,
      validation_pass: true,
      // the pass's request is a new `createPayloadRequest` (runLocaleScopedValidation.ts): a
      // compiled function reading `req` bails here
      req: None,
      checked: RefCell::new(run.checked.borrow().clone()),
      root_doc: RefCell::new(V::Undef),
      auth: None,
    };
    let data = import_obj(&pass, &data, "data")?;
    flatten_by_locale(plan, &mut pass.heap.borrow_mut(), &plan.fields, data, locale, false)?;
    let (doc, doc_with_locales) = match &source {
      None => {
        let doc = pass.heap.borrow_mut().new_obj();
        (doc, doc)
      }
      Some((doc_with_locales, original_doc)) => {
        let original = if run.locale.as_deref() == Some(locale.as_str()) {
          import_obj(&pass, original_doc, "originalDoc")?
        } else {
          let copy = import_obj(&pass, doc_with_locales, "docWithLocales")?;
          flatten_by_locale(plan, &mut pass.heap.borrow_mut(), &plan.fields, copy, locale, false)?;
          copy
        };
        (original, import_obj(&pass, doc_with_locales, "docWithLocales")?)
      }
    };
    // `beforeChange({ data: id === undefined ? data : { ...data, id } })`, then its deep copy
    let data = match &run.id {
      Some(id) => {
        let mut heap = pass.heap.borrow_mut();
        let spread = heap.spread(data);
        let id = heap.import(id)?;
        heap.set(spread, "id", id)?;
        spread
      }
      None => data,
    };
    pass.root_data.set(Some(data));
    drive(&pass, |s| before_change(s, data, V::Ref(doc), V::Ref(doc_with_locales)))?;
    if !pass.errors.borrow().is_empty() {
      return Err(Bail::new("drafts:localizedPublish:invalid"));
    }
    if has_unique {
      // `validateData({ data: deepMergeWithSourceArraysIgnoringUndefined(originalDoc,
      // processedData) })`, processedData beforeChange's result
      let heap = pass.heap.borrow();
      pass_lookups(&plan.fields, &heap.export(&V::Ref(doc)), &heap.export(&V::Ref(data)), locale, &mut lookups)?;
    }
  }
  Ok(lookups)
}

/// A value `flattenFields` descends into (`value && typeof value === 'object' &&
/// !Array.isArray(value)`): plain objects; typed values (dates, ObjectIds) bail.
fn flatten_object(heap: &Heap, value: &V) -> Result<Option<Ref>, Bail> {
  match value {
    V::Date(_) | V::Oid(_) => Err(Bail::new("flatten:typed")),
    V::Ref(r) if heap.obj(*r).is_some() => Ok(Some(*r)),
    _ => Ok(None),
  }
}

/// `getLocaleValue({ locale, value })`.
fn locale_value(heap: &Heap, value: &V, locale: &str) -> Result<V, Bail> {
  Ok(match flatten_object(heap, value)? {
    Some(r) => heap.get(&V::Ref(r), locale),
    None => value.clone(),
  })
}

/// The rows `flattenFields` descends into (`row && typeof row === 'object'`).
fn flatten_rows(heap: &Heap, value: &V) -> Result<Vec<Ref>, Bail> {
  let Some(rows) = value.as_ref().and_then(|r| heap.arr(r)) else {
    return Ok(Vec::new());
  };
  let mut out = Vec::with_capacity(rows.len());
  for row in rows {
    match flatten_object(heap, row)? {
      Some(r) => out.push(r),
      None if Heap::is_object_like(row) => return Err(Bail::new("flatten:row")),
      None => {}
    }
  }
  Ok(out)
}

/// `flattenDataByLocale`'s `flattenFields` (utilities/flattenDataByLocale.ts) on `data` in place
/// (the caller passes a copy).
fn flatten_by_locale(plan: &WritePlan, heap: &mut Heap, fields: &[Field], data: Ref, locale: &str, parent_localized: bool) -> Result<(), Bail> {
  let target = V::Ref(data);
  for field in fields {
    if field.affects_data() && field.kind != Kind::Tab {
      let name = field.name.as_deref().unwrap_or_default();
      if plan.localized_here(field, parent_localized) {
        let value = locale_value(heap, &heap.get(&target, name), locale)?;
        heap.set(data, name, value)?;
      }
      // `data[field.name] = transformStoredFieldValue(...)`: the identity for the modelled types
      // (the assignment still makes the key an own property)
      let value = heap.get(&target, name);
      heap.set(data, name, value.clone())?;
      let nested = parent_localized || field.localized;
      match field.kind {
        Kind::Array => {
          for r in flatten_rows(heap, &value)? {
            flatten_by_locale(plan, heap, &field.fields, r, locale, nested)?;
          }
        }
        Kind::Blocks => {
          for r in flatten_rows(heap, &value)? {
            if let Some(block) = super::transform::block_of_row_loose(heap, field, r)? {
              flatten_by_locale(plan, heap, &block.fields, r, locale, nested)?;
            }
          }
        }
        Kind::Group => {
          if let Some(r) = flatten_object(heap, &value)? {
            flatten_by_locale(plan, heap, &field.fields, r, locale, nested)?;
          }
        }
        _ => {}
      }
      continue;
    }
    match field.kind {
      // (a named group took the branch above)
      Kind::Collapsible | Kind::Group | Kind::Row => flatten_by_locale(plan, heap, &field.fields, data, locale, parent_localized)?,
      Kind::Tabs => {
        for tab in &field.tabs {
          match tab.name.as_deref() {
            Some(name) => {
              if plan.localized_here(tab, parent_localized) {
                let value = locale_value(heap, &heap.get(&target, name), locale)?;
                heap.set(data, name, value)?;
              }
              if let Some(r) = flatten_object(heap, &heap.get(&target, name))? {
                flatten_by_locale(plan, heap, &tab.fields, r, locale, parent_localized || tab.localized)?;
              }
            }
            None => flatten_by_locale(plan, heap, &tab.fields, data, locale, parent_localized)?,
          }
        }
      }
      _ => {}
    }
  }
  Ok(())
}

/// `isSavingDraft`'s data write (create.ts / utilities/update.ts: `data._status = 'draft'`, before
/// beforeValidate).
fn mark_draft(run: &Run<'_>, data: Ref) -> Result<(), Bail> {
  if run.saving_draft { run.heap.borrow_mut().set(data, "_status", V::str("draft")) } else { Ok(()) }
}

/// With `localizeStatus` (a localized `_status`): what create.ts / update.ts do with
/// beforeChange's `_status` for one locale and no all-locales publication. A string (beforeChange
/// did not localize it) is expanded by upstream, not modelled. `true`: an update that is not a
/// draft save and publishes this locale, which reads the main document and writes
/// `buildLocalizedPublishData`'s merge ([`locale_publish_statements`]).
fn check_localized_status(run: &Run<'_>, result: Ref) -> Result<bool, Bail> {
  if !run.plan.drafts.as_ref().is_some_and(|d| d.localize_status) || run.plan.localization.is_none() {
    return Ok(false);
  }
  let heap = run.heap.borrow();
  let status = heap.get(&V::Ref(result), "_status");
  if status.as_str().is_some() {
    return Err(Bail::new("drafts:statusString"));
  }
  if run.operation == Operation::Update && !run.saving_draft && heap.is_obj(&status) {
    if let Some(locale) = run.locale.as_deref() {
      return Ok(heap.get(&status, locale).as_str() == Some("published"));
    }
  }
  Ok(false)
}

/// Runs one traversal to completion on a fresh executor.
fn drive<'r, 'e: 'r>(run: &'r Run<'e>, start: impl FnOnce(S<'r, 'e>) -> super::before_validate::Task<'r, ()>) -> Result<(), Bail> {
  let exec = Exec::new();
  let s = S { exec: exec.clone(), run };
  exec.spawn(start(s));
  exec.run();
  exec.clear();
  match run.bail.borrow_mut().take() {
    Some(bail) => Err(bail),
    None => Ok(()),
  }
}

fn context_writes(run: &Run<'_>) -> Vec<(String, JsVal)> {
  let heap = run.heap.borrow();
  run
    .context_order
    .borrow()
    .iter()
    .filter_map(|key| match *key {
      SUBMITTED_AUTHORSHIP_KEY => run.submitted.get().map(|r| (key.to_string(), heap.export(&V::Ref(r)))),
      NEW_DOC_KEY => run.is_new_doc.get().map(|b| (key.to_string(), JsVal::Bool(b))),
      INTERNAL_KEY => run.internal.get().map(|r| (key.to_string(), heap.export(&V::Ref(r)))),
      _ => None,
    })
    .collect()
}

fn invalid(run: &Run<'_>) -> Option<Invalid> {
  let errors = run.errors.borrow();
  if errors.is_empty() {
    return None;
  }
  Some(Invalid { collection: run.plan.slug.clone(), errors: errors.clone(), id: run.id.clone() })
}

fn import_obj(run: &Run<'_>, value: &JsVal, what: &str) -> Result<Ref, Bail> {
  let mut heap = run.heap.borrow_mut();
  let value = heap.import(value)?;
  value.as_ref().filter(|r| heap.obj(*r).is_some()).ok_or_else(|| Bail::new(format!("{what}:notObject")))
}

/// `payload.create` (collections/operations/create.ts) of an eligible collection.
pub fn prepare_create(plan: &WritePlan, data: &JsVal, ctx: &mut WriteCtx<'_>) -> Result<Prepared, Bail> {
  prepare_create_from(plan, data, None, ctx)
}

/// What a duplicate's create reads of its source (getDuplicateDocumentData): `duplicatedFromDoc`
/// and `duplicatedFromDocWithLocales`.
pub struct DuplicatedFrom<'a> {
  pub doc: &'a JsVal,
  pub doc_with_locales: &'a JsVal,
}

/// [`prepare_create`], or with `source` the create of `duplicate` (collections/operations/
/// duplicate.ts: `createOperation({ duplicateFromID })`), whose traversals get the source's
/// documents (`doc` of beforeValidate and beforeChange, beforeChange's `docWithLocales`) instead
/// of `{}`. A create publishes no locales together with `localizeStatus` (`resolvePublishAllLocales`
/// without a `locale`), so `allLocalesPublicationStatus` is `undefined` and the hooks' documents
/// are `duplicatedFromDoc` itself.
pub fn prepare_create_from(plan: &WritePlan, data: &JsVal, source: Option<DuplicatedFrom<'_>>, ctx: &mut WriteCtx<'_>) -> Result<Prepared, Bail> {
  // `isSavingDraft = draft && hasDraftsEnabled && !publishAllLocales` (`draft` makes
  // `publishAllLocales` false)
  let saving_draft = ctx.draft && plan.drafts.is_some();
  let publish_all_locales = publishes_all_locales(plan, ctx.draft);
  let run = new_run(plan, ctx, Operation::Create, None, saving_draft)?;
  if plan.auth.is_some() && source.is_some() {
    return Err(Bail::new("auth:duplicate"));
  }
  if run.auth.is_some() != plan.auth.is_some_and(|a| a.local) {
    return Err(Bail::new("auth:hash"));
  }
  let data = import_obj(&run, data, "data")?;
  if run.heap.borrow().has(&V::Ref(data), "id") {
    return Err(Bail::new("create:id"));
  }
  mark_draft(&run, data)?;
  // `duplicatedFromDoc` (`{}` when not duplicating) is the `doc` of both traversals
  let (doc, source_with_locales) = match &source {
    Some(source) => (import_obj(&run, source.doc, "duplicatedFromDoc")?, Some(import_obj(&run, source.doc_with_locales, "duplicatedFromDocWithLocales")?)),
    None => (run.heap.borrow_mut().new_obj(), None),
  };
  drive(&run, |s| before_validate(s, data, doc))?;
  let caller_data = run.heap.borrow().export(&V::Ref(data));
  // `docWithLocalesForFields`: `!statusFieldAccess ? { ...duplicatedFromDocWithLocales, _status:
  // {} } : duplicatedFromDocWithLocales`
  let doc_with_locales = {
    let mut heap = run.heap.borrow_mut();
    let r = match source_with_locales {
      Some(r) if run.status_field_access.get() => r,
      Some(r) => heap.spread(r),
      None => heap.new_obj(),
    };
    if !run.status_field_access.get() {
      let status = heap.new_obj();
      heap.set(r, "_status", V::Ref(status))?;
    }
    r
  };
  let copy = {
    let mut heap = run.heap.borrow_mut();
    heap.deep_copy(&V::Ref(data)).as_ref().ok_or_else(|| Bail::new("data:copy"))?
  };
  run.root_data.set(Some(copy));
  drive(&run, |s| before_change(s, copy, V::Ref(doc), V::Ref(doc_with_locales)))?;
  let context_writes = context_writes(&run);
  if let Some(invalid) = invalid(&run) {
    return Ok(Prepared { caller_data: Some(caller_data), validated_data: None, context_writes, outcome: Err(invalid) });
  }
  check_localized_status(&run, copy)?;
  let unique = if publish_all_locales { validate_all_locales(&run, copy, None)? } else { Vec::new() };
  let mut write = create_statements(&run, copy)?;
  write.unique = unique;
  Ok(Prepared { caller_data: Some(caller_data), validated_data: None, context_writes, outcome: Ok(write) })
}

fn create_statements(run: &Run<'_>, data: Ref) -> Result<PreparedWrite, Bail> {
  let plan = run.plan;
  let registered = match plan.auth {
    Some(auth) if auth.local => Some(register_local_strategy(run, data)?),
    _ => None,
  };
  let mut heap = run.heap.borrow_mut();
  let target = V::Ref(data);
  // db-mongodb create.ts
  if !heap.get(&target, "createdAt").truthy() {
    let now = iso(run.now()?)?;
    heap.set(data, "createdAt", V::str(&now))?;
  }
  transform_write(plan, &mut heap, &plan.fields, data, &mut || run.now())?;
  if plan.allow_id_on_create && heap.get(&target, "id").truthy() {
    return Err(Bail::new("create:allowIDOnCreate"));
  }
  let doc = build_insert(&heap, &plan.schema, &target, &mut || run.object_id(IdUse::Document))?;
  let version = match &plan.versions {
    Some(_) => {
      let stored = read_document(plan, &mut heap, &doc)?;
      Some(version_statements(run, &mut heap, stored)?)
    }
    None => None,
  };
  Ok(PreparedWrite { doc, stored_after: None, draft: false, version, unique: Vec::new(), registered })
}

/// create.ts `writeDocument` of an auth collection with the local strategy
/// (auth/strategies/local/register.ts) on beforeChange's result `doc`, in place: the email
/// `registerLocalStrategy` looks up (returned; the driver runs the find), then `{ ...sanitizedDoc,
/// hash, salt }` with a truthy `password` deleted, the data db-mongodb `create` writes. The hash
/// is JS's (`WriteCtx::auth`); a create without it bails.
fn register_local_strategy(run: &Run<'_>, doc: Ref) -> Result<String, Bail> {
  let auth = run.auth.as_ref().ok_or_else(|| Bail::new("auth:hash"))?;
  let mut heap = run.heap.borrow_mut();
  // `{ email: { equals: doc.email } }`: a string after the field's validator and hook
  let email = match heap.get(&V::Ref(doc), "email") {
    V::Str(email) => email.to_string(),
    _ => return Err(Bail::new("auth:email")),
  };
  if heap.get(&V::Ref(doc), "password").truthy() {
    heap.delete(doc, "password");
  }
  heap.set(doc, "hash", V::str(&auth.hash))?;
  heap.set(doc, "salt", V::str(&auth.salt))?;
  Ok(email)
}

/// `saveVersion` + db-mongodb `createVersion` (a new version; `updateLatestVersion` is not
/// modelled): the version insert and the latest-flip `updateMany` (none when mongoose's cast
/// leaves its update empty). `result` is saveVersion's `docWithLocales`: the stored document
/// after the write, or for a draft save beforeChange's result (then `versionData.updatedAt =
/// now` with timestamps).
fn version_statements(run: &Run<'_>, heap: &mut Heap, result: Ref) -> Result<VersionWrite, Bail> {
  // saveVersion's `draft` is `isSavingDraft` for updates (create passes none)
  version_statements_with(run, heap, result, run.saving_draft && run.operation == Operation::Update, false)
}

/// [`version_statements`] with saveVersion's `draft` argument; `is_restore`: `operation:
/// 'restoreVersion'`, whose version keeps `versionData.createdAt` (createVersion reads the clock
/// when it is falsy).
fn version_statements_with(run: &Run<'_>, heap: &mut Heap, result: Ref, draft: bool, is_restore: bool) -> Result<VersionWrite, Bail> {
  let plan = run.plan;
  let versions = plan.versions.as_ref().ok_or_else(|| Bail::new("versions"))?;
  let now = iso(run.now()?)?;
  let version_data = heap.deep_copy(&V::Ref(result));
  let version_ref = version_data.as_ref().ok_or_else(|| Bail::new("version:data"))?;
  if plan.timestamps && draft {
    heap.set(version_ref, "updatedAt", V::str(&now))?;
  }
  heap.delete(version_ref, "_id");
  if let (Some(localization), Some(true)) = (&plan.localization, plan.drafts.as_ref().map(|d| d.localize_status)) {
    // a string `_status` is stored localized: one entry per locale code
    if let Some(status) = heap.get(&version_data, "_status").as_str().map(str::to_string) {
      let statuses = heap.new_obj();
      for code in &localization.locale_codes {
        heap.set(statuses, code, V::str(&status))?;
      }
      heap.set(version_ref, "_status", V::Ref(statuses))?;
    }
  }
  let created_at = if is_restore {
    let created_at = heap.get(&version_data, "createdAt");
    if created_at.truthy() { created_at } else { V::str(&iso(run.now()?)?) }
  } else {
    V::str(&now)
  };
  let parent = heap.get(&V::Ref(result), "id");
  let data = heap.new_obj();
  for (key, value) in [
    ("autosave", V::Bool(run.autosave)),
    ("createdAt", created_at),
    ("latest", V::Bool(true)),
    ("parent", parent),
    ("publishedLocale", V::Undef),
    ("snapshot", V::Undef),
    ("updatedAt", V::str(&now)),
    ("version", version_data),
  ] {
    heap.set(data, key, value)?;
  }
  transform_write(plan, heap, &versions.fields, data, &mut || Err(Bail::new("version:clock")))?;
  let doc = build_insert(heap, &versions.schema, &V::Ref(data), &mut || run.object_id(IdUse::Version))?;
  let id = doc.get("_id").cloned().ok_or_else(|| Bail::new("version:_id"))?;
  let updated_at = match doc.get("updatedAt") {
    Some(Bson::DateTime(dt)) => *dt,
    _ => return Err(Bail::new("version:updatedAt")),
  };
  let parent = match doc.get("parent") {
    Some(parent) => parent.clone(),
    None => Bson::Null,
  };
  let flip_filter = doc! {
    "$and": [
      { "_id": { "$ne": id } },
      { "$or": [{ "parent": { "$eq": parent } }] },
      { "latest": { "$eq": true } },
      { "updatedAt": { "$lt": Bson::DateTime(DateTime::from_millis(updated_at.timestamp_millis())) } },
    ]
  };
  let flip_update = if versions.schema.paths.contains_key("latest") { doc! { "$unset": { "latest": 1 } } } else { Document::new() };
  Ok(VersionWrite { doc, flip_filter, flip_update })
}

/// The hooked write lane's create (packages/engine-rs/src/fuse-write/hooked.ts, the operation's
/// traversals and hooks ran in JS): db-mongodb `create` and saveVersion's `createVersion` of
/// `data`, beforeChange's result (`dataWithLocales`).
pub fn prepare_create_statements(plan: &WritePlan, data: &JsVal, ctx: &mut WriteCtx<'_>) -> Result<Prepared, Bail> {
  let run = new_run(plan, ctx, Operation::Create, None, false)?;
  let data = import_obj(&run, data, "data")?;
  let write = create_statements(&run, data)?;
  Ok(Prepared { caller_data: None, validated_data: None, context_writes: Vec::new(), outcome: Ok(write) })
}

/// The hooked write lane's update (utilities/update.ts `writeDocument`, its traversals and hooks
/// ran in JS): db-mongodb `updateOne`'s `$set` of `data`, `dataToUpdate` (beforeChange's result
/// with `updatedAt`).
pub fn prepare_update_set(plan: &WritePlan, data: &JsVal, ctx: &mut WriteCtx<'_>) -> Result<Document, Bail> {
  let run = new_run(plan, ctx, Operation::Update, None, false)?;
  let data = import_obj(&run, data, "data")?;
  let mut heap = run.heap.borrow_mut();
  transform_write(plan, &mut heap, &plan.fields, data, &mut || run.now())?;
  cast_set_update(&heap, &plan.schema, &V::Ref(data))
}

/// The hooked write lane's update: saveVersion's version of `stored_after`, the document
/// `findAndModify` returned (db-mongodb `updateOne`'s result, read-transformed, is saveVersion's
/// `docWithLocales`).
pub fn prepare_update_version(plan: &WritePlan, stored_after: &Document, ctx: &mut WriteCtx<'_>) -> Result<VersionWrite, Bail> {
  let run = new_run(plan, ctx, Operation::Update, None, false)?;
  let mut heap = run.heap.borrow_mut();
  let stored = read_document(plan, &mut heap, stored_after)?;
  version_statements(&run, &mut heap, stored)
}

/// `payload.update({ id })` / `updateByID` (collections/operations/updateByID.ts,
/// utilities/update.ts) of an eligible collection, after the lock check, on the stored document.
pub fn prepare_update(plan: &WritePlan, id: &JsVal, data: &JsVal, input: &UpdateInput, ctx: &mut WriteCtx<'_>) -> Result<Prepared, Bail> {
  // `isSavingDraft = draft && hasDraftsEnabled && data._status !== 'published' &&
  // !publishAllLocales` (`draft` makes `publishAllLocales` false)
  let saving_draft = ctx.draft && plan.drafts.is_some() && data.get("_status").as_str() != Some("published");
  let publish_all_locales = publishes_all_locales(plan, ctx.draft);
  let run = new_run(plan, ctx, Operation::Update, Some(id.clone()), saving_draft)?;
  // updateByID: `deepCopyObjectSimple(data)`; the caller's object is not touched
  let data = import_obj(&run, data, "data")?;
  mark_draft(&run, data)?;
  let original_doc = import_obj(&run, &input.original_doc, "originalDoc")?;
  let doc_with_locales = import_obj(&run, &input.doc_with_locales, "docWithLocales")?;
  drive(&run, |s| before_validate(s, data, original_doc))?;
  // utilities/update.ts `shouldSavePassword`: a truthy `data.password` of the local strategy,
  // not a draft save; the dispatch hashed it exactly then
  let saves_password = plan.auth.is_some_and(|a| a.local) && !run.saving_draft && run.heap.borrow().get(&V::Ref(data), "password").truthy();
  if saves_password != run.auth.is_some() {
    return Err(Bail::new("auth:hash"));
  }
  // utilities/update.ts: `afterChange({ data })` gets `data` as beforeValidate left it
  let validated_data = Some(run.heap.borrow().export(&V::Ref(data)));
  // `beforeChange({ data: { ...data, id } })`, then its `deepCopyObjectSimple`
  let copy = {
    let mut heap = run.heap.borrow_mut();
    let spread = heap.spread(data);
    let id = heap.import(id)?;
    heap.set(spread, "id", id)?;
    heap.deep_copy(&V::Ref(spread)).as_ref().ok_or_else(|| Bail::new("data:copy"))?
  };
  run.root_data.set(Some(copy));
  drive(&run, |s| before_change(s, copy, V::Ref(original_doc), V::Ref(doc_with_locales)))?;
  let context_writes = context_writes(&run);
  if let Some(invalid) = invalid(&run) {
    return Ok(Prepared { caller_data: None, validated_data, context_writes, outcome: Err(invalid) });
  }
  let is_locale_publish = check_localized_status(&run, copy)?;
  let unique =
    if publish_all_locales { validate_all_locales(&run, copy, Some((doc_with_locales, original_doc)))? } else { Vec::new() };
  let mut write = if run.saving_draft {
    draft_statements(&run, copy)?
  } else if is_locale_publish {
    if run.auth.is_some() {
      // the password update of a single-locale publish (`localizedPublishData`): not modelled
      return Err(Bail::new("auth:localePublish"));
    }
    locale_publish_statements(&run, copy, input)?
  } else {
    update_statements(&run, copy, &input.stored, &V::Ref(doc_with_locales))?
  };
  write.unique = unique;
  Ok(Prepared { caller_data: None, validated_data, context_writes, outcome: Ok(write) })
}

/// `payload.updateGlobal` (globals/operations/update.ts) of an eligible global without drafts,
/// after the lock check, on the stored global document (`getLatestGlobalVersion`'s `findGlobal`,
/// FUSED_WRITES.md section 14). Unlike updateByID, the operation hands `beforeValidate` the
/// caller's `data` itself (`caller_data`: what it leaves there) and no `id`.
pub fn prepare_global_update(plan: &WritePlan, data: &JsVal, input: &UpdateInput, ctx: &mut WriteCtx<'_>) -> Result<Prepared, Bail> {
  if !plan.global {
    return Err(Bail::new("global:plan"));
  }
  if plan.drafts.is_some() {
    // `getLatestGlobalVersion` reads the latest version first, saveVersion's draft saves
    return Err(Bail::new("global:drafts"));
  }
  let run = new_run(plan, ctx, Operation::Update, None, false)?;
  let data = import_obj(&run, data, "data")?;
  let original_doc = import_obj(&run, &input.original_doc, "originalDoc")?;
  let doc_with_locales = import_obj(&run, &input.doc_with_locales, "docWithLocales")?;
  drive(&run, |s| before_validate(s, data, original_doc))?;
  let caller_data = run.heap.borrow().export(&V::Ref(data));
  // beforeChange's own `deepCopyObjectSimple(data)`
  let copy = {
    let mut heap = run.heap.borrow_mut();
    heap.deep_copy(&V::Ref(data)).as_ref().ok_or_else(|| Bail::new("data:copy"))?
  };
  run.root_data.set(Some(copy));
  drive(&run, |s| before_change(s, copy, V::Ref(original_doc), V::Ref(doc_with_locales)))?;
  let context_writes = context_writes(&run);
  if let Some(invalid) = invalid(&run) {
    return Ok(Prepared { caller_data: Some(caller_data.clone()), validated_data: Some(caller_data), context_writes, outcome: Err(invalid) });
  }
  let write = global_update_statements(&run, copy, &input.stored)?;
  Ok(Prepared { caller_data: Some(caller_data.clone()), validated_data: Some(caller_data), context_writes, outcome: Ok(write) })
}

/// globals/operations/update.ts after beforeChange (no drafts, no localized status):
/// `dataToUpdate = { ...result }` with `createdAt` (when falsy) and `updatedAt` from one `now`,
/// db-mongodb `updateGlobal` (the write transform with `globalSlug`: `globalType`, then
/// `findOneAndUpdate({ globalType }, data)` cast on the global's discriminator schema), then with
/// versions `saveVersion` on the returned document.
fn global_update_statements(run: &Run<'_>, result: Ref, stored: &Document) -> Result<PreparedWrite, Bail> {
  let plan = run.plan;
  let mut heap = run.heap.borrow_mut();
  let data = heap.spread(result);
  let now = iso(run.now()?)?;
  if !heap.get(&V::Ref(data), "createdAt").truthy() {
    heap.set(data, "createdAt", V::str(&now))?;
  }
  heap.set(data, "updatedAt", V::str(&now))?;
  heap.set(data, "globalType", V::str(&plan.slug))?;
  transform_write(plan, &mut heap, &plan.fields, data, &mut || run.now())?;
  let update = cast_set_update(&heap, &plan.schema, &V::Ref(data))?;
  let after = apply_set(stored, &update)?;
  let version = match &plan.versions {
    Some(_) => {
      // `resultWithLocales.updatedAt = now`: the read transform's ISO string of the same instant
      let stored = read_document(plan, &mut heap, &after)?;
      Some(global_version_statements(run, &mut heap, stored)?)
    }
    None => None,
  };
  Ok(PreparedWrite { doc: update, stored_after: Some(after), draft: false, version, unique: Vec::new(), registered: None })
}

/// `saveVersion` + db-mongodb `createGlobalVersion` (a new version, no draft): the version insert
/// (`{ autosave, createdAt, latest, publishedLocale, snapshot, updatedAt, version }`, no `parent`)
/// and the latest flip (`$and: [{ _id: { $ne } }, { latest: { $eq: true } }]`; none when
/// mongoose's cast leaves its update empty).
fn global_version_statements(run: &Run<'_>, heap: &mut Heap, result: Ref) -> Result<VersionWrite, Bail> {
  let plan = run.plan;
  let versions = plan.versions.as_ref().ok_or_else(|| Bail::new("versions"))?;
  let now = iso(run.now()?)?;
  let version_data = heap.deep_copy(&V::Ref(result));
  let version_ref = version_data.as_ref().ok_or_else(|| Bail::new("version:data"))?;
  heap.delete(version_ref, "_id");
  let data = heap.new_obj();
  for (key, value) in [
    ("autosave", V::Bool(run.autosave)),
    ("createdAt", V::str(&now)),
    ("latest", V::Bool(true)),
    ("publishedLocale", V::Undef),
    ("snapshot", V::Undef),
    ("updatedAt", V::str(&now)),
    ("version", version_data),
  ] {
    heap.set(data, key, value)?;
  }
  transform_write(plan, heap, &versions.fields, data, &mut || Err(Bail::new("version:clock")))?;
  let doc = build_insert(heap, &versions.schema, &V::Ref(data), &mut || run.object_id(IdUse::Version))?;
  let id = doc.get("_id").cloned().ok_or_else(|| Bail::new("version:_id"))?;
  let flip_filter = doc! {
    "$and": [
      { "_id": { "$ne": id } },
      { "latest": { "$eq": true } },
    ]
  };
  let flip_update = if versions.schema.paths.contains_key("latest") { doc! { "$unset": { "latest": 1 } } } else { Document::new() };
  Ok(VersionWrite { doc, flip_filter, flip_update })
}

fn update_statements(run: &Run<'_>, result: Ref, stored: &Document, doc_with_locales: &V) -> Result<PreparedWrite, Bail> {
  let plan = run.plan;
  let mut heap = run.heap.borrow_mut();
  // writeDocument: `{ ...result }`, `updatedAt = new Date().toISOString()`
  let data = heap.spread(result);
  if let Some(auth) = &run.auth {
    save_password(run, &mut heap, auth, data, doc_with_locales)?;
  }
  let now = iso(run.now()?)?;
  heap.set(data, "updatedAt", V::str(&now))?;
  transform_write(plan, &mut heap, &plan.fields, data, &mut || run.now())?;
  let update = cast_set_update(&heap, &plan.schema, &V::Ref(data))?;
  let after = apply_set(stored, &update)?;
  let version = match &plan.versions {
    Some(_) => {
      let stored = read_document(plan, &mut heap, &after)?;
      Some(version_statements(run, &mut heap, stored)?)
    }
    None => None,
  };
  Ok(PreparedWrite { doc: update, stored_after: Some(after), draft: false, version, unique: Vec::new(), registered: None })
}

/// utilities/update.ts `writeDocument`'s password update (`shouldSavePassword`: the dispatch
/// hashed `data.password`, `WriteCtx::auth`) on `dataToUpdate`: `salt`, `hash`, `delete password`,
/// and with sessions `removeExpiredSessions(docWithLocales.sessions ?? [])` (its `new Date()`)
/// filtered to the current session, or none.
fn save_password(run: &Run<'_>, heap: &mut Heap, auth: &super::AuthCtx, data: Ref, doc_with_locales: &V) -> Result<(), Bail> {
  heap.set(data, "salt", V::str(&auth.salt))?;
  heap.set(data, "hash", V::str(&auth.hash))?;
  heap.delete(data, "password");
  if !run.plan.auth.is_some_and(|a| a.sessions) {
    return Ok(());
  }
  let sessions = heap.get(doc_with_locales, "sessions");
  let rows = if sessions.is_nullish() {
    Vec::new()
  } else {
    let items = sessions.as_ref().and_then(|r| heap.arr(r).cloned()).ok_or_else(|| Bail::new("auth:sessions"))?;
    if !items.iter().all(|row| heap.is_obj(row)) {
      return Err(Bail::new("auth:sessionRow"));
    }
    items
  };
  let now = run.now()?;
  let mut kept = Vec::new();
  for row in rows {
    if super::auth::date_value(&heap.get(&row, "expiresAt"))? > now
      && auth.sid.as_deref().is_some_and(|sid| heap.get(&row, "id").as_str() == Some(sid))
    {
      kept.push(row);
    }
  }
  let kept = heap.alloc(super::heap::Node::Arr(kept));
  heap.set(data, "sessions", V::Ref(kept))?;
  Ok(())
}

/// utilities/update.ts of a publish of the request's locale with `localizeStatus`:
/// `buildLocalizedPublishData` (versions/buildSingleLocalePublishData.ts) on the main document
/// `currentDoc` (`payload.db.findOne({ locale: 'all' })`, also `stored`), `writeDocument`'s
/// `updateOne` of `{ ...localizedPublishData, updatedAt }`, then saveVersion on `{ ...result,
/// updatedAt }` (all locales of beforeChange's `result`).
fn locale_publish_statements(run: &Run<'_>, result: Ref, input: &UpdateInput) -> Result<PreparedWrite, Bail> {
  let plan = run.plan;
  let locale = run.locale.as_deref().ok_or_else(|| Bail::new("drafts:localePublish:locale"))?;
  let current = input.current_doc.as_ref().ok_or_else(|| Bail::new("drafts:localePublish"))?;
  let mut heap = run.heap.borrow_mut();
  let current = heap.import(current)?;
  let current =
    current.as_ref().filter(|r| heap.obj(*r).is_some()).ok_or_else(|| Bail::new("drafts:localePublish:currentDoc"))?;
  let merged = localized_publish_data(plan, &mut heap, current, result, locale)?;
  let data = heap.spread(merged);
  let now = iso(run.now()?)?;
  heap.set(data, "updatedAt", V::str(&now))?;
  transform_write(plan, &mut heap, &plan.fields, data, &mut || run.now())?;
  let update = cast_set_update(&heap, &plan.schema, &V::Ref(data))?;
  let after = apply_set(&input.stored, &update)?;
  if plan.versions.is_none() {
    return Err(Bail::new("drafts:versions"));
  }
  let with_locales = heap.spread(result);
  let updated_at = heap.get(&V::Ref(data), "updatedAt");
  heap.set(with_locales, "updatedAt", updated_at)?;
  let version = Some(version_statements(run, &mut heap, with_locales)?);
  Ok(PreparedWrite { doc: update, stored_after: Some(after), draft: false, version, unique: Vec::new(), registered: None })
}

/// `buildLocalizedPublishData({ currentDoc, fields: collection.fields, locale, result })`: the
/// main document's previously published locales plus `locale` from `result`, with the merged
/// `_status` map.
fn localized_publish_data(plan: &WritePlan, heap: &mut Heap, current: Ref, result: Ref, locale: &str) -> Result<Ref, Bail> {
  let status = heap.get(&V::Ref(current), "_status");
  let current_status = match &status {
    V::Ref(r) if heap.obj(*r).is_some() => Some(*r),
    V::Ref(_) | V::Date(_) | V::Oid(_) => return Err(Bail::new("drafts:localePublish:status")),
    _ => None,
  };
  let preserve: Vec<String> = match current_status.and_then(|r| heap.obj(r)) {
    Some(entries) => entries.iter().filter(|(_, v)| v.as_str() == Some("published")).map(|(k, _)| k.to_string()).collect(),
    None => Vec::new(),
  };
  let update = [locale.to_string()];
  let merged = merge_level(&Merge { plan, preserve: &preserve, update: &update }, heap, &plan.fields, result, &V::Ref(current), false)?;
  let merged = merged.as_ref().filter(|r| heap.obj(*r).is_some()).ok_or_else(|| Bail::new("drafts:localePublish:merged"))?;
  // `result._status` when a plain object, else `{}`
  let result_status = heap.get(&V::Ref(result), "_status");
  let value = if heap.is_obj(&result_status) { heap.get(&result_status, locale) } else { V::Undef };
  let value = if matches!(value, V::Undef | V::Null) { V::str("published") } else { value };
  let statuses = match current_status {
    Some(r) => heap.spread(r),
    None => heap.new_obj(),
  };
  heap.set(statuses, locale, value)?;
  heap.set(merged, "_status", V::Ref(statuses))?;
  Ok(merged)
}

/// `value && typeof value === 'object' && !Array.isArray(value)`; dates and ObjectIds bail.
fn plain_object(heap: &Heap, value: &V) -> Result<Option<Ref>, Bail> {
  match value {
    V::Date(_) | V::Oid(_) => Err(Bail::new("merge:typed")),
    V::Ref(r) if heap.obj(*r).is_some() => Ok(Some(*r)),
    _ => Ok(None),
  }
}

/// The locale-keyed branch of a localized field: `filterPreservedData(existingValue,
/// localesToPreserve)` with `newValue`'s `localesToUpdate` over it, or `existingValue` when
/// `newValue` is not a plain object. `is_object_only`: groups and named tabs take a locale's value
/// only when it is `typeof 'object'`.
fn merge_locale_keys(heap: &mut Heap, new: &V, existing: &V, preserve: &[String], update: &[String], is_object_only: bool) -> Result<V, Bail> {
  let Some(new) = plain_object(heap, new)? else { return Ok(existing.clone()) };
  if matches!(existing, V::Date(_) | V::Oid(_)) {
    return Err(Bail::new("merge:typed"));
  }
  let out = heap.new_obj();
  for locale in preserve {
    if heap.has(existing, locale) {
      let value = heap.get(existing, locale);
      heap.set(out, locale, value)?;
    }
  }
  let new = V::Ref(new);
  for locale in update {
    if heap.has(&new, locale) {
      let value = heap.get(&new, locale);
      if !is_object_only || Heap::is_object_like(&value) {
        heap.set(out, locale, value)?;
      }
    }
  }
  Ok(V::Ref(out))
}

/// `collectFlattenedFieldNames(fields)`.
fn flattened_names(fields: &[Field], out: &mut Vec<String>) {
  for field in fields {
    if field.affects_data() {
      out.extend(field.name.clone());
    } else if field.kind == Kind::Tabs {
      for tab in &field.tabs {
        match &tab.name {
          Some(name) => out.push(name.clone()),
          None => flattened_names(&tab.fields, out),
        }
      }
    } else {
      flattened_names(&field.fields, out);
    }
  }
}

/// The arguments every level of [`merge_level`] shares.
struct Merge<'a> {
  plan: &'a WritePlan,
  preserve: &'a [String],
  update: &'a [String],
}

/// A layout level (`collapsible`, `row`, an unnamed group or tab): merged on the same data, only
/// its own names copied into `result`.
fn merge_layout(m: &Merge<'_>, heap: &mut Heap, fields: &[Field], data: Ref, doc: &V, result: Ref, parent_localized: bool) -> Result<(), Bail> {
  let merged = merge_level(m, heap, fields, data, doc, parent_localized)?;
  let mut names = Vec::new();
  flattened_names(fields, &mut names);
  for name in names {
    if heap.has(&merged, &name) {
      let value = heap.get(&merged, &name);
      heap.set(result, &name, value)?;
    }
  }
  Ok(())
}

/// `mergeLocalizedData({ dataWithLocales: data, docWithLocales: doc, fields, localesToPreserve,
/// localesToUpdate, parentIsLocalized })` (utilities/mergeLocalizedData.ts): a new object, values
/// shared by reference as upstream's.
fn merge_level(m: &Merge<'_>, heap: &mut Heap, fields: &[Field], data: Ref, doc: &V, parent_localized: bool) -> Result<V, Bail> {
  let doc = match doc {
    V::Ref(r) if heap.obj(*r).is_some() => *r,
    V::Ref(_) | V::Date(_) | V::Oid(_) => return Err(Bail::new("merge:doc")),
    // `if (!docWithLocales || typeof docWithLocales !== 'object') return dataWithLocales || docWithLocales`
    _ => return Ok(V::Ref(data)),
  };
  if heap.obj(data).is_none() {
    return Err(Bail::new("merge:data"));
  }
  let (preserve, update) = (m.preserve, m.update);
  let result = heap.spread(doc);
  let (data_v, doc_v) = (V::Ref(data), V::Ref(doc));
  for field in fields {
    if !field.affects_data() {
      match field.kind {
        Kind::Collapsible | Kind::Group | Kind::Row => merge_layout(m, heap, &field.fields, data, &doc_v, result, parent_localized)?,
        Kind::Tabs => {
          for tab in &field.tabs {
            let Some(name) = tab.name.as_deref() else {
              merge_layout(m, heap, &tab.fields, data, &doc_v, result, parent_localized)?;
              continue;
            };
            if !heap.has(&data_v, name) {
              continue;
            }
            let (new, existing) = (heap.get(&data_v, name), heap.get(&doc_v, name));
            if m.plan.localized_here(tab, parent_localized) {
              let value = merge_locale_keys(heap, &new, &existing, preserve, update, true)?;
              heap.set(result, name, value)?;
            } else if Heap::is_object_like(&new) && !heap.is_arr(&new) {
              let value = merge_nested(m, heap, &tab.fields, &new, &existing, parent_localized)?;
              heap.set(result, name, value)?;
            }
          }
        }
        _ => {}
      }
      continue;
    }
    let name = field.name.as_deref().unwrap_or_default();
    if parent_localized && heap.get(&data_v, name).truthy() {
      let value = heap.get(&data_v, name);
      heap.set(result, name, value)?;
      continue;
    }
    let is_localized = m.plan.localized_here(field, parent_localized);
    match field.kind {
      Kind::Array | Kind::Blocks => {
        if !heap.has(&data_v, name) {
          continue;
        }
        let (new, existing) = (heap.get(&data_v, name), heap.get(&doc_v, name));
        if is_localized {
          let value = merge_locale_keys(heap, &new, &existing, preserve, update, false)?;
          heap.set(result, name, value)?;
          continue;
        }
        let Some(rows) = new.as_ref().and_then(|r| heap.arr(r)).cloned() else { continue };
        let mut out = Vec::with_capacity(rows.len());
        for (index, row) in rows.iter().enumerate() {
          let row_ref = plain_object(heap, row)?.ok_or_else(|| Bail::new("merge:row"))?;
          let existing_row = heap.get(&existing, &index.to_string());
          if field.kind == Kind::Array {
            // `existingValue?.[index] || {}`
            let existing_row = if existing_row.truthy() { existing_row } else { V::Ref(heap.new_obj()) };
            out.push(merge_level(m, heap, &field.fields, row_ref, &existing_row, parent_localized)?);
            continue;
          }
          let Some(block) = super::transform::block_of_row_loose(heap, field, row_ref)? else {
            out.push(row.clone());
            continue;
          };
          let block_data = if heap.is_arr(&existing) && existing_row.truthy() { existing_row } else { V::Ref(heap.new_obj()) };
          let merged = merge_level(m, heap, &block.fields, row_ref, &block_data, parent_localized)?;
          let merged_ref = merged.as_ref().filter(|r| heap.obj(*r).is_some()).ok_or_else(|| Bail::new("merge:block"))?;
          // blockType, id, blockName are set by Payload internally, not part of block.fields
          for key in ["blockType", "id", "blockName"] {
            let value = heap.get(row, key);
            heap.set(merged_ref, key, value)?;
          }
          out.push(merged);
        }
        let rows = heap.alloc(super::heap::Node::Arr(out));
        heap.set(result, name, V::Ref(rows))?;
      }
      Kind::Group => {
        if !heap.has(&data_v, name) {
          continue;
        }
        let (new, existing) = (heap.get(&data_v, name), heap.get(&doc_v, name));
        if is_localized {
          let value = merge_locale_keys(heap, &new, &existing, preserve, update, true)?;
          heap.set(result, name, value)?;
        } else if Heap::is_object_like(&new) && !heap.is_arr(&new) {
          let value = merge_nested(m, heap, &field.fields, &new, &existing, parent_localized)?;
          heap.set(result, name, value)?;
        }
      }
      _ => {
        let value = if is_localized {
          if !heap.has(&data_v, name) {
            continue;
          }
          let new = heap.get(&data_v, name);
          // `docWithLocales[field.name] || {}`
          let existing = heap.get(&doc_v, name);
          let existing = if existing.truthy() { existing } else { V::Ref(heap.new_obj()) };
          if plain_object(heap, &new)?.is_some() {
            merge_locale_keys(heap, &new, &existing, preserve, update, false)?
          } else if parent_localized {
            new
          } else {
            existing
          }
        } else if parent_localized || heap.has(&data_v, name) {
          heap.get(&data_v, name)
        } else {
          heap.get(&doc_v, name)
        };
        heap.set(result, name, value)?;
      }
    }
  }
  Ok(V::Ref(result))
}

/// A non-localized named group's or tab's merge: `mergeLocalizedData({ dataWithLocales: newValue,
/// docWithLocales: existingValue || {} })` (a `null` value throws upstream: a bail).
fn merge_nested(m: &Merge<'_>, heap: &mut Heap, fields: &[Field], new: &V, existing: &V, parent_localized: bool) -> Result<V, Bail> {
  let new = plain_object(heap, new)?.ok_or_else(|| Bail::new("merge:group"))?;
  let existing = if existing.truthy() { existing.clone() } else { V::Ref(heap.new_obj()) };
  merge_level(m, heap, fields, new, &existing, parent_localized)
}

/// `restoreVersion` (collections/operations/restoreVersion.ts) of an eligible collection after its
/// reads: beforeValidate on a copy of the version's data hoisted to the validation locale
/// (`prevVersionDoc`) against `originalDoc` (the latest document hoisted the same way), then
/// beforeChange of `{ ...data, id }` with the version's raw data as `docWithLocales`, on a request
/// of the validation locale (`ctx.locale`; the dispatch sets `req.context.isRestoringVersion`
/// first, the context it passes holds it). Then `result.updatedAt` (one reading) and `_status`
/// (`'draft'` for a draft restore), `updateOne` of `result` unless restoring as a draft, and
/// `saveVersion({ operation: 'restoreVersion', draft })`. `ctx.draft`: the `draft` argument (with
/// drafts; it also skips validation unless `drafts.validate`).
pub fn prepare_restore(plan: &WritePlan, id: &JsVal, input: &RestoreInput, ctx: &mut WriteCtx<'_>) -> Result<Prepared, Bail> {
  if ctx.draft && plan.drafts.is_none() {
    // saveVersion's `draft` without `isSavingDraft`'s validation skip: not modelled
    return Err(Bail::new("restore:draft"));
  }
  if !ctx.context.get("isRestoringVersion").truthy() {
    return Err(Bail::new("restore:context"));
  }
  let saving_draft = ctx.draft;
  let run = new_run(plan, ctx, Operation::Update, Some(id.clone()), saving_draft)?;
  let data = import_obj(&run, &input.prev_version_doc, "prevVersionDoc")?;
  let original_doc = import_obj(&run, &input.original_doc, "originalDoc")?;
  let doc_with_locales = import_obj(&run, &input.version_data, "versionData")?;
  drive(&run, |s| before_validate(s, data, original_doc))?;
  // `beforeChange({ data: { ...data, id } })`, then its `deepCopyObjectSimple`
  let copy = {
    let mut heap = run.heap.borrow_mut();
    let spread = heap.spread(data);
    let id = heap.import(id)?;
    heap.set(spread, "id", id)?;
    heap.deep_copy(&V::Ref(spread)).as_ref().ok_or_else(|| Bail::new("data:copy"))?
  };
  run.root_data.set(Some(copy));
  drive(&run, |s| before_change(s, copy, V::Ref(original_doc), V::Ref(doc_with_locales)))?;
  let context_writes = context_writes(&run);
  if let Some(invalid) = invalid(&run) {
    return Ok(Prepared { caller_data: None, validated_data: None, context_writes, outcome: Err(invalid) });
  }
  let write = restore_statements(&run, copy, &input.stored)?;
  Ok(Prepared { caller_data: None, validated_data: None, context_writes, outcome: Ok(write) })
}

/// restoreVersion.ts after beforeChange: `result.updatedAt = new Date().toISOString()`, `result._status
/// = draft ? 'draft' : result._status`, db-mongodb `updateOne({ data: result })` (not for a draft
/// restore), then saveVersion on the updated document (a draft restore: on `result`).
fn restore_statements(run: &Run<'_>, result: Ref, stored: &Document) -> Result<PreparedWrite, Bail> {
  let plan = run.plan;
  if plan.versions.is_none() {
    return Err(Bail::new("restore:versions"));
  }
  let mut heap = run.heap.borrow_mut();
  let target = V::Ref(result);
  let status = heap.get(&target, "_status");
  if !run.saving_draft {
    if plan.drafts.as_ref().is_some_and(|d| d.localize_status) && status.as_str().is_some() {
      // a string for a localized `_status` in `updateOne`: not modelled
      return Err(Bail::new("restore:statusString"));
    }
    if plan.drafts.is_some() && !heap.has(&target, "_status") {
      // `_status: undefined` in the `$set`
      return Err(Bail::new("restore:status"));
    }
  }
  let now = iso(run.now()?)?;
  heap.set(result, "updatedAt", V::str(&now))?;
  heap.set(result, "_status", if run.saving_draft { V::str("draft") } else { status })?;
  if run.saving_draft {
    let version = version_statements_with(run, &mut heap, result, true, true)?;
    return Ok(PreparedWrite { doc: Document::new(), stored_after: None, draft: true, version: Some(version), unique: Vec::new(), registered: None });
  }
  transform_write(plan, &mut heap, &plan.fields, result, &mut || run.now())?;
  let update = cast_set_update(&heap, &plan.schema, &target)?;
  let after = apply_set(stored, &update)?;
  let updated = read_document(plan, &mut heap, &after)?;
  let version = version_statements_with(run, &mut heap, updated, false, true)?;
  Ok(PreparedWrite { doc: update, stored_after: Some(after), draft: false, version: Some(version), unique: Vec::new(), registered: None })
}

/// utilities/update.ts `writeDocument` of a draft save: no `updateOne`, saveVersion on
/// beforeChange's `result`.
fn draft_statements(run: &Run<'_>, result: Ref) -> Result<PreparedWrite, Bail> {
  let mut heap = run.heap.borrow_mut();
  let version = match &run.plan.versions {
    Some(_) => Some(version_statements(run, &mut heap, result)?),
    None => return Err(Bail::new("drafts:versions")),
  };
  Ok(PreparedWrite { doc: Document::new(), stored_after: None, draft: true, version, unique: Vec::new(), registered: None })
}
