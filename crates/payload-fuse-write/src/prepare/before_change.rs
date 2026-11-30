//! `beforeChange` (packages/payload/src/fields/hooks/beforeChange/{index,traverseFields,promise}.ts)
//! for the modelled field kinds: Payload's own hooks, `hasInvalidFieldValueShape`, the default
//! validators (payload-core-validate), the validation errors with their labels.

use payload_core_validate::{FilterOptionsCall, FindArgs, Req, Translate, ValidateHost, ValidationResult, Validator};
use payload_engine::bson::object_id_to_hex;
use payload_engine::error::{EngineError, Result as EngineResult};
use payload_engine::js::{JsVal, Obj as JsObj};

use super::before_validate::{Task, block_to_match, existing_row_doc};
use super::exec::{tick, ticks};
use super::heap::{Heap, Ref, V};
use super::plan::{Authorship, Field, Hook, Kind, Label, Lexical, NodeValidation, OwnHook, RelationTo, Validate};
use super::run::{Operation, S};
use super::user_fn;
use super::{Bail, FieldError, IdUse};

pub const NEW_DOC_KEY: &str = "_isNewDoc";

/// One `traverseFields` call's arguments that differ between calls.
#[derive(Clone)]
struct Level {
  data: V,
  doc: V,
  doc_with_locales: V,
  /// Upstream's `parentPath` for the named fields of this level.
  parent_path: String,
  /// `fieldLabelPath`; `None` when a label on the way is a function (an error here bails).
  label_path: Option<String>,
  skip_validation: bool,
  parent_is_localized: bool,
  /// `blockData`: the enclosing block row (`undefined` outside blocks).
  block_data: V,
}

/// `beforeChange({ data, doc, docWithLocales })` after its `deepCopyObjectSimple(data)` (the
/// caller passes the copy): `recordNewDoc`, then `await traverseFields(...)`.
pub fn before_change<'r, 'e: 'r>(s: S<'r, 'e>, data: Ref, doc: V, doc_with_locales: V) -> Task<'r, ()> {
  Box::pin(async move {
    let run = s.run;
    let is_new = match &doc_with_locales {
      V::Ref(r) => run.heap.borrow().obj(*r).is_some_and(|o| o.is_empty()),
      _ => true,
    };
    run.is_new_doc.set(Some(is_new));
    run.note_context(NEW_DOC_KEY);
    run.root_doc.replace(doc.clone());
    let level = Level {
      block_data: V::Undef,
      data: V::Ref(data),
      doc,
      doc_with_locales,
      label_path: Some(String::new()),
      parent_is_localized: false,
      parent_path: String::new(),
      // `skipValidation: isSavingDraft && !hasDraftValidationEnabled(collectionConfig)`
      skip_validation: run.saving_draft && run.plan.drafts.as_ref().is_some_and(|d| !d.validate),
    };
    s.exec.spawn(traverse_fields(s.clone(), &run.plan.fields, level)).wait().await;
    if run.failed() || !run.errors.borrow().is_empty() || run.validation_pass {
      return;
    }
    // `for (const action of mergeLocaleActions) await action()`
    let actions = std::mem::take(&mut *run.merge_locale_actions.borrow_mut());
    for (sibling_data, doc_with_locales, name) in actions {
      if let Err(bail) = merge_locale(&s, sibling_data, &doc_with_locales, &name) {
        return run.fail(bail);
      }
      tick().await;
    }
  })
}

/// One of `mergeLocaleActions`: the field's value becomes `{ [locale]: value }` of the stored
/// locales with the submitted one for `req.locale`.
fn merge_locale(s: &S<'_, '_>, sibling_data: Ref, doc_with_locales: &V, name: &str) -> Result<(), Bail> {
  let run = s.run;
  let localization = run.plan.localization.as_ref().ok_or_else(|| Bail::new("localization"))?;
  let mut heap = run.heap.borrow_mut();
  let submitted = heap.get(&V::Ref(sibling_data), name);
  let existing = heap.get(doc_with_locales, name);
  let locale_data = heap.new_obj();
  let mut any = false;
  for code in &localization.locale_codes {
    let value = if run.locale.as_deref() == Some(code.as_str()) { submitted.clone() } else { heap.get(&existing, code) };
    if !value.is_undef() {
      heap.set(locale_data, code, value)?;
      any = true;
    }
  }
  if any {
    heap.set(sibling_data, name, V::Ref(locale_data))?;
  }
  Ok(())
}

fn traverse_fields<'r, 'e: 'r>(s: S<'r, 'e>, fields: &'r [Field], level: Level) -> Task<'r, ()> {
  Box::pin(async move {
    if s.run.failed() {
      return;
    }
    let promises = fields.iter().map(|field| s.exec.spawn(promise(s.clone(), field, level.clone()))).collect();
    s.exec.all(promises).wait().await;
  })
}

/// The auth `email` field's hook (auth/baseFields/email.ts): `if (value) return
/// value.toLowerCase().trim()`. Only ASCII strings: other strings (Unicode case mapping and
/// whitespace tables) and values without `toLowerCase` bail.
fn auth_email(value: &V) -> Result<V, Bail> {
  if !value.truthy() {
    return Ok(V::Undef);
  }
  match value.as_str() {
    Some(s) if s.is_ascii() => {
      // ECMAScript `trim` on ASCII: TAB, LF, VT, FF, CR, SPACE
      let trimmed = s.trim_matches(|c| matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' '));
      Ok(V::str(&trimmed.to_ascii_lowercase()))
    }
    _ => Err(Bail::new("auth:email")),
  }
}

fn join_path(parent: &str, name: &str) -> String {
  if parent.is_empty() { name.to_string() } else { format!("{parent}.{name}") }
}

fn promise<'r, 'e: 'r>(s: S<'r, 'e>, field: &'r Field, level: Level) -> Task<'r, ()> {
  Box::pin(async move {
    if s.run.failed() {
      return;
    }
    let run = s.run;
    let Some(sd) = level.data.as_ref().filter(|r| run.heap.borrow().obj(*r).is_some()) else {
      return run.fail(Bail::new("beforeChange:siblingData"));
    };
    let name = field.name.as_deref().unwrap_or_default();
    let path = if field.affects_data() { join_path(&level.parent_path, name) } else { level.parent_path.clone() };
    let localized_here = run.plan.localized_here(field, level.parent_is_localized);
    let mut skip_validation = level.skip_validation;
    // `skipValidationFromHere = skipValidation || ... || !passesCondition`
    if let Some(condition) = &field.condition {
      let call = user_fn::FieldCall {
        block_data: Some(&level.block_data),
        name,
        path: &path,
        sibling_data: &level.data,
        sibling_doc: &level.doc,
      };
      match user_fn::condition(run, condition, &level_root(&s), &call) {
        Ok(passes) => skip_validation = skip_validation || !passes,
        Err(bail) => return run.fail(bail),
      }
    }
    if field.affects_data() {
      if let Some(localization) = &run.plan.localization {
        let operation_locale = run.locale.as_deref().unwrap_or(&localization.default_locale);
        if localized_here
          && !run.validation_pass
          && operation_locale != localization.default_locale
          && matches!(field.kind, Kind::Array | Kind::Blocks)
          && matches!(run.get(&level.data, name), V::Null)
        {
          skip_validation = true;
        }
      }
      // `!skipHooks && field.hooks?.beforeChange`
      for hook in field.before_change.iter().filter(|_| !run.validation_pass) {
        let hooked = match hook {
          Hook::User(user) => {
            let value = run.get(&level.data, name);
            let call = user_fn::HookCall {
              data: &level_root(&s),
              doc: &run.root_doc.borrow().clone(),
              field: user_fn::FieldCall {
                block_data: Some(&level.block_data),
                name,
                path: &path,
                sibling_data: &level.data,
                sibling_doc: &level.doc,
              },
              sibling_doc_with_locales: Some(&level.doc_with_locales),
              value: &value,
            };
            match user_fn::field_hook(run, user, &call) {
              Ok(hooked) => hooked.unwrap_or(V::Undef),
              Err(bail) => return run.fail(bail),
            }
          }
          Hook::Own(OwnHook::RowIdBeforeChange) => {
            let value = run.get(&level.data, name);
            if value.truthy() {
              value
            } else {
              match run.object_id(IdUse::Row) {
                Ok(id) => V::str(&object_id_to_hex(&id)),
                Err(bail) => return run.fail(bail),
              }
            }
          }
          Hook::Own(OwnHook::AuthorshipBeforeChange(which)) => match authorship_before_change(&s, *which, &level) {
            Ok(value) => value,
            Err(bail) => return run.fail(bail),
          },
          Hook::Own(OwnHook::AuthorshipBeforeValidate(_)) => return run.fail(Bail::new("beforeChange:hook")),
          Hook::Own(OwnHook::SlugBeforeChange { custom }) => match generate_slug(&s, *custom, name, &level) {
            Ok((value, awaited)) => {
              if awaited {
                // `await slugify(value)` inside the async hook
                tick().await;
              }
              value
            }
            Err(bail) => return run.fail(bail),
          },
          Hook::Own(OwnHook::UploadUrlBeforeChange { original }) => match upload_url(&s, *original, name, &level) {
            Ok(value) => value,
            Err(bail) => return run.fail(bail),
          },
          Hook::Own(OwnHook::AuthEmailBeforeChange) => match auth_email(&run.get(&level.data, name)) {
            Ok(value) => value,
            Err(bail) => return run.fail(bail),
          },
        };
        // `await callUserFunction(hook)` of a synchronous hook (a compiled one settles at once)
        tick().await;
        if !hooked.is_undef() && run.check(run.set(sd, name, hooked)).is_none() {
          return;
        }
      }
      let value = run.get(&level.data, name);
      if has_invalid_field_value_shape(&run.heap.borrow(), field, &value) {
        let message = match translate(&s, "validation:invalidInput") {
          Ok(message) => message,
          Err(bail) => return run.fail(bail),
        };
        return push_error(&s, field, &level, message, &path);
      }
      if field.kind == Kind::Json {
        if !skip_validation && value.as_str().is_some() {
          // `jsonError`: whether `JSON.parse(value)` throws (not modelled)
          return run.fail(Bail::new("json:string"));
        }
        if has_operator_like_keys(&run.heap.borrow(), &value) {
          // mongoose's `castUpdate` walks `$` / dotted keys of a Mixed value as paths
          return run.fail(Bail::new("json:keys"));
        }
      }
      if !skip_validation {
        if let Some(result) = validate(&s, field, &value, &path, &level).await {
          if let Some(message) = result {
            push_error(&s, field, &level, message, &path);
          }
        } else {
          return;
        }
      }
      if localized_here {
        run.merge_locale_actions.borrow_mut().push((sd, level.doc_with_locales.clone(), name.to_string()));
      }
    }
    let mut level = level;
    level.skip_validation = skip_validation;
    let child_localized = level.parent_is_localized || field.localized;
    match field.kind {
      Kind::Array => {
        let rows = run.get(&level.data, name);
        let Some(rows) = rows.as_ref().and_then(|r| run.heap.borrow().arr(r).cloned()) else {
          return;
        };
        let existing = run.get(&level.doc, name);
        let existing_with_locales = run.get(&level.doc_with_locales, name);
        let label = translated_label(&s, &field.label, name);
        let mut promises = Vec::with_capacity(rows.len());
        for (index, row) in rows.into_iter().enumerate() {
          if !run.heap.borrow().is_obj(&row) {
            return run.fail(Bail::new("beforeChange:row"));
          }
          let Some(doc) = run.check(existing_row_doc(&run.heap, &row, &existing)) else {
            return;
          };
          let Some(doc_with_locales) = run.check(existing_row_doc(&run.heap, &row, &existing_with_locales)) else {
            return;
          };
          let label_path = match (&field.label, &label) {
            (Label::False, _) => level.label_path.clone(),
            (_, LabelText::Text(text)) => level
              .label_path
              .as_ref()
              .map(|parent| build_field_label(parent, Some(&format!("{} {}", text.as_deref().unwrap_or("undefined"), index + 1)))),
            _ => None,
          };
          let inner = Level {
            block_data: level.block_data.clone(),
            data: row,
            doc,
            doc_with_locales,
            label_path,
            parent_is_localized: child_localized,
            parent_path: format!("{path}.{index}"),
            skip_validation: level.skip_validation,
          };
          promises.push(s.exec.spawn(traverse_fields(s.clone(), &field.fields, inner)));
        }
        s.exec.all(promises).wait().await;
      }
      Kind::Blocks => {
        let rows = run.get(&level.data, name);
        let Some(rows) = rows.as_ref().and_then(|r| run.heap.borrow().arr(r).cloned()) else {
          return;
        };
        let existing = run.get(&level.doc, name);
        let existing_with_locales = run.get(&level.doc_with_locales, name);
        let mut promises = Vec::with_capacity(rows.len());
        for (index, row) in rows.into_iter().enumerate() {
          if !run.heap.borrow().is_obj(&row) {
            return run.fail(Bail::new("beforeChange:row"));
          }
          let Some(doc) = run.check(existing_row_doc(&run.heap, &row, &existing)) else {
            return;
          };
          let Some(doc_with_locales) = run.check(existing_row_doc(&run.heap, &row, &existing_with_locales)) else {
            return;
          };
          let Some(block) = run.check(block_to_match(&run.heap.borrow(), &run.plan.global_blocks, field, &row, &doc)) else {
            return;
          };
          let Some((block, block_type)) = block else {
            continue;
          };
          let label_path = match &field.label {
            Label::False => level.label_path.clone(),
            label => block_label_path(&s, label, name, &block.label, &block_type, index, level.label_path.as_deref()),
          };
          let inner = Level {
            block_data: row.clone(),
            data: row,
            doc,
            doc_with_locales,
            label_path,
            parent_is_localized: child_localized,
            parent_path: format!("{path}.{index}"),
            skip_validation: level.skip_validation,
          };
          promises.push(s.exec.spawn(traverse_fields(s.clone(), &block.fields, inner)));
        }
        s.exec.all(promises).wait().await;
      }
      Kind::Collapsible | Kind::Row => {
        let mut inner = level.clone();
        if field.kind == Kind::Collapsible && !matches!(field.label, Label::False) {
          inner.label_path = match translated_label(&s, &field.label, field.kind.name()) {
            LabelText::Text(text) => level.label_path.as_ref().map(|parent| build_field_label(parent, text.as_deref())),
            _ => None,
          };
        }
        s.exec.spawn(traverse_fields(s.clone(), &field.fields, inner)).wait().await;
      }
      Kind::Group if !field.affects_data() => {
        // an unnamed group: the parent's levels, labelled `getTranslatedLabel(field?.label ||
        // field?.type)` unless `label: false`
        let mut inner = level.clone();
        if !matches!(field.label, Label::False) {
          inner.label_path = match translated_label(&s, &field.label, field.kind.name()) {
            LabelText::Text(text) => level.label_path.as_ref().map(|parent| build_field_label(parent, text.as_deref())),
            _ => None,
          };
        }
        inner.parent_is_localized = child_localized;
        s.exec.spawn(traverse_fields(s.clone(), &field.fields, inner)).wait().await;
      }
      Kind::Group => {
        let Some(mut inner) = run.check(group_level(&s, field, sd, &level, &path)) else {
          return;
        };
        inner.parent_is_localized = child_localized;
        s.exec.spawn(traverse_fields(s.clone(), &field.fields, inner)).wait().await;
      }
      Kind::Tabs => {
        // `traverseFields` over `field.tabs.map((tab) => ({ ...tab, type: 'tab' }))`, labelled
        // `getTranslatedLabel(field?.label || '')`
        let mut inner = level.clone();
        inner.label_path = match &field.label {
          Label::False => level.label_path.clone(),
          label => match translated_label(&s, label, "") {
            LabelText::Text(text) => level.label_path.as_ref().map(|parent| build_field_label(parent, text.as_deref())),
            _ => None,
          },
        };
        s.exec.spawn(traverse_fields(s.clone(), &field.tabs, inner)).wait().await;
      }
      Kind::Tab if field.affects_data() => {
        // a named tab: like a named group
        let Some(mut inner) = run.check(group_level(&s, field, sd, &level, &path)) else {
          return;
        };
        inner.parent_is_localized = child_localized;
        s.exec.spawn(traverse_fields(s.clone(), &field.fields, inner)).wait().await;
      }
      Kind::Tab => {
        // an unnamed tab: `getTranslatedLabel(field?.label || field.name)`
        let mut inner = level.clone();
        inner.label_path = match tab_label(&s, &field.label) {
          LabelText::False => level.label_path.clone(),
          LabelText::Text(text) => level.label_path.as_ref().map(|parent| build_field_label(parent, text.as_deref())),
          LabelText::Unknown => None,
        };
        s.exec.spawn(traverse_fields(s.clone(), &field.fields, inner)).wait().await;
      }
      Kind::RichText if run.validation_pass => {
        // `!skipHooks && editor.hooks.beforeChange`: no hook
      }
      Kind::RichText => {
        // lexical's editor `beforeChange` hook: without node ids (beforeValidate bailed on them)
        // its `originalNodeIDMap` is empty and it returns `value`
        tick().await;
        let value = run.get(&level.data, name);
        if !value.is_undef() && run.check(run.set(sd, name, value)).is_none() {
          return;
        }
      }
      _ => {}
    }
  })
}

fn group_level(s: &S<'_, '_>, field: &Field, sd: Ref, level: &Level, path: &str) -> Result<Level, Bail> {
  let name = field.name.as_deref().unwrap_or_default();
  let run = s.run;
  let mut heap = run.heap.borrow_mut();
  for holder in [&V::Ref(sd), &level.doc, &level.doc_with_locales] {
    if !Heap::is_object_like(&heap.get(holder, name)) {
      let r = holder.as_ref().filter(|r| heap.obj(*r).is_some()).ok_or_else(|| Bail::new("group:holder"))?;
      let empty = heap.new_obj();
      heap.set(r, name, V::Ref(empty))?;
    }
  }
  let data = heap.get(&V::Ref(sd), name);
  let doc = heap.get(&level.doc, name);
  let doc_with_locales = heap.get(&level.doc_with_locales, name);
  if !heap.is_obj(&data) || !heap.is_obj(&doc) || !heap.is_obj(&doc_with_locales) {
    return Err(Bail::new("group:notObject"));
  }
  drop(heap);
  let label_path = match &field.label {
    Label::False => level.label_path.clone(),
    label => match translated_label(s, label, name) {
      LabelText::Text(text) => level.label_path.as_ref().map(|parent| build_field_label(parent, text.as_deref())),
      _ => None,
    },
  };
  Ok(Level {
    block_data: level.block_data.clone(),
    data,
    doc,
    doc_with_locales,
    label_path,
    parent_is_localized: level.parent_is_localized,
    parent_path: path.to_string(),
    skip_validation: level.skip_validation,
  })
}

/// `${getTranslatedLabel(field?.label || field?.name)} > ${req.t('fields:block')} ${rowIndex + 1}
/// (${getTranslatedLabel(block?.labels?.singular || blockTypeToMatch)})`, under the parent's.
fn block_label_path(
  s: &S<'_, '_>,
  label: &Label,
  name: &str,
  block_label: &Label,
  block_type: &V,
  index: usize,
  parent: Option<&str>,
) -> Option<String> {
  let field_label = match translated_label(s, label, name) {
    LabelText::Text(text) => text.unwrap_or_else(|| "undefined".to_string()),
    _ => return None,
  };
  let block_text = match block_label {
    Label::Absent | Label::False => block_type.as_str().map(str::to_string)?,
    Label::Str(text) if text.is_empty() => block_type.as_str().map(str::to_string)?,
    other => match translated_label(s, other, "") {
      LabelText::Text(text) => text.unwrap_or_else(|| "undefined".to_string()),
      _ => return None,
    },
  };
  let block_word = translate(s, "fields:block").ok()?;
  Some(build_field_label(parent?, Some(&format!("{field_label} > {block_word} {} ({block_text})", index + 1))))
}

/// `setCreatedBy` / `setUpdatedBy` (fields/baseFields/authorship).
fn authorship_before_change(s: &S<'_, '_>, which: Authorship, level: &Level) -> Result<V, Bail> {
  let run = s.run;
  let key = which.key();
  let previous = run.get(&level.doc, key);
  if which == Authorship::CreatedBy && run.operation != Operation::Create {
    // not a first write (collections: `operation === 'create'`)
    return Ok(previous);
  }
  let submitted = run.submitted.get().is_some_and(|r| matches!(run.get(&V::Ref(r), key), V::Bool(true)));
  if run.override_access && submitted {
    // `data?.updatedBy` / `data?.createdBy`: the top-level data of beforeChange
    return Ok(run.get(&level_root(s), key));
  }
  match &run.user {
    Some((collection, id)) if !id.is_nullish() && !collection.is_empty() => {
      let mut heap = run.heap.borrow_mut();
      let relation = heap.new_obj();
      let value = heap.import(id)?;
      heap.set(relation, "relationTo", V::str(collection))?;
      heap.set(relation, "value", value)?;
      Ok(V::Ref(relation))
    }
    _ => Ok(previous),
  }
}

/// The authorship fields are top-level (sanitization appends them to `collection.fields`).
/// The upload URL hook (uploads/getBaseFields.ts): `generateFilePathOrURL({ filename:
/// data?.filename || originalDoc?.filename, relative: true, serverURL:
/// req.payload.config.serverURL, urlOrPath: value })` (`original`: `data?.original?.filename ||
/// originalDoc?.original?.filename`), `data` the top-level data, `originalDoc` the operation's.
/// The relative URL of a filename is the probed text around `encodeURIComponent(filename)`.
fn upload_url(s: &S<'_, '_>, original: bool, name: &str, level: &Level) -> Result<V, Bail> {
  let run = s.run;
  let upload = run.plan.upload_url.as_ref().ok_or_else(|| Bail::new("uploadURL:plan"))?;
  let value = run.get(&level.data, name);
  if value.truthy() {
    let Some(url) = value.as_str() else {
      // `urlOrPath.startsWith` of a non-string throws
      return Err(Bail::new("uploadURL:value"));
    };
    let server_url = upload.server_url.as_deref().filter(|url| !url.is_empty());
    if !url.starts_with('/') && server_url.is_none_or(|server_url| !url.starts_with(server_url)) {
      // an external URL
      return Ok(value);
    }
  }
  let filename_of = |doc: &V| {
    let heap = run.heap.borrow();
    let holder = if original { heap.get(doc, "original") } else { doc.clone() };
    heap.get(&holder, "filename")
  };
  let from_data = filename_of(&level_root(s));
  let filename = if from_data.truthy() { from_data } else { filename_of(&run.root_doc.borrow()) };
  if !filename.truthy() {
    return Ok(V::Null);
  }
  let Some(filename) = filename.as_str() else {
    // `encodeURIComponent` of a non-string (its `toString`)
    return Err(Bail::new("uploadURL:filename"));
  };
  let (before, after) = if original { upload.original.as_ref() } else { upload.url.as_ref() }.ok_or_else(|| Bail::new("uploadURL:plan"))?;
  Ok(V::str(&format!("{before}{}{after}", encode_uri_component(filename))))
}

/// JS `encodeURIComponent` of a well-formed string: UTF-8 percent-encoding of everything but
/// `A-Z a-z 0-9 - _ . ! ~ * ' ( )`.
fn encode_uri_component(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  for byte in text.bytes() {
    if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
      out.push(byte as char);
    } else {
      out.push_str(&format!("%{byte:02X}"));
    }
  }
  out
}

/// `validateUploadFilename` (uploads/validateUploadFilename.ts): `Invalid filename` for absolute
/// paths (posix, or win32 on the raw value) and paths with a `..` segment.
fn validate_upload_filename(value: &V) -> Result<Option<String>, Bail> {
  if !value.truthy() {
    return Ok(None);
  }
  let Some(value) = value.as_str() else {
    // `value.replaceAll` of a non-string
    return Err(Bail::new("uploadFilename:value"));
  };
  let normalized = value.replace('\\', "/");
  let bytes = value.as_bytes();
  // path.win32.isAbsolute: a leading separator, or a drive letter, `:` and a separator
  let is_win32_absolute = matches!(bytes.first(), Some(b'/' | b'\\'))
    || (bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\'));
  if normalized.starts_with('/') || is_win32_absolute || normalized.split('/').any(|segment| segment == "..") {
    return Ok(Some("Invalid filename".to_string()));
  }
  Ok(None)
}

fn level_root(s: &S<'_, '_>) -> V {
  V::Ref(s.run.root_data.get().unwrap_or_default())
}

/// Whether a value holds a key starting with `$` or containing `.` at any depth.
fn has_operator_like_keys(heap: &Heap, value: &V) -> bool {
  let Some(r) = value.as_ref() else {
    return false;
  };
  if let Some(items) = heap.arr(r) {
    return items.iter().any(|item| has_operator_like_keys(heap, item));
  }
  heap.obj(r).is_some_and(|o| o.iter().any(|(key, item)| key.starts_with('$') || key.contains('.') || has_operator_like_keys(heap, item)))
}

/// `hasInvalidFieldValueShape({ field, value })`.
/// `generateSlug` (fields/baseFields/slug/generateSlug.ts) where it reads nothing: an update
/// keeping the stored slug (the value slugifies to it, or there is no value). Every other branch
/// queries the database (`fieldValueExists`, `getUniqueFieldValue`, `getSlugFallbackValue`): a
/// bail. The hook's result and whether it awaited `slugify`.
fn generate_slug(s: &S<'_, '_>, custom: bool, name: &str, level: &Level) -> Result<(V, bool), Bail> {
  let run = s.run;
  if run.operation == Operation::Create {
    return Err(Bail::new("slug:lookup"));
  }
  let has_value = |v: &V| !v.is_nullish() && v.as_str() != Some("");
  let value = run.get(&level.data, name);
  // `originalDoc?.[name]`: the top-level document's
  let stored = run.get(&run.root_doc.borrow(), name);
  if Heap::is_object_like(&stored) {
    return Err(Bail::new("slug:stored"));
  }
  let mut awaited = false;
  if has_value(&value) {
    if custom {
      return Err(Bail::new("slug:slugify"));
    }
    let Some(text) = value.as_str() else {
      // `val?.trim()` of a non-string throws
      return Err(Bail::new("slug:value"));
    };
    let slugified = default_slugify(text);
    awaited = true;
    if !slugified.is_empty() {
      if stored.as_str() == Some(slugified.as_str()) {
        return Ok((stored, awaited));
      }
      return Err(Bail::new("slug:lookup"));
    }
  }
  if has_value(&stored) {
    return Ok((stored, awaited));
  }
  // derived from the source, or the `<singular>-<N>` fallback: both look up the database
  Err(Bail::new("slug:lookup"))
}

/// payload `utilities/slugify.ts`: `trim()`, spaces to `-`, everything but `[A-Za-z0-9_-]` removed,
/// `toLowerCase()`.
fn default_slugify(value: &str) -> String {
  // ECMAScript `WhiteSpace` and `LineTerminator`
  let is_js_space = |c: char| {
    matches!(c, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
  };
  value
    .trim_matches(is_js_space)
    .chars()
    .filter_map(|c| match c {
      ' ' => Some('-'),
      c if c.is_ascii_alphanumeric() || c == '_' || c == '-' => Some(c.to_ascii_lowercase()),
      _ => None,
    })
    .collect()
}

fn has_invalid_field_value_shape(heap: &Heap, field: &Field, value: &V) -> bool {
  if value.is_nullish() || !field.affects_data() {
    return false;
  }
  let is_object = Heap::is_object_like(value);
  match field.kind {
    Kind::Array | Kind::Blocks => !(heap.is_arr(value) || matches!(value, V::Num(_))),
    Kind::Number => is_object && !(field.has_many && heap.is_arr(value)),
    Kind::Relationship if field.has_many => {
      if !is_object || heap.is_arr(value) {
        return false;
      }
      let RelationTo::Many(slugs) = &field.relation_to else {
        return true;
      };
      let Some(obj) = value.as_ref().and_then(|r| heap.obj(r)) else {
        return true;
      };
      let single = obj.len() == 2
        && matches!(obj.get("relationTo"), Some(V::Str(slug)) if slugs.iter().any(|s| s == &**slug))
        && matches!(obj.get("value"), Some(V::Str(_) | V::Num(_)));
      !single
    }
    _ => false,
  }
}

/// Runs `field.validate`; `None` when the run bailed, `Some(Some(message))` for an error.
async fn validate(s: &S<'_, '_>, field: &Field, value: &V, path: &str, level: &Level) -> Option<Option<String>> {
  let run = s.run;
  match &field.validate {
    Validate::User(user) => {
      let call = user_fn::FieldCall {
        block_data: Some(&level.block_data),
        name: field.name.as_deref().unwrap_or_default(),
        path,
        sibling_data: &level.data,
        sibling_doc: &level.doc,
      };
      let result = run.check(user_fn::validate(run, user, value, &call))?;
      // `await callUserFunction(validateFn, ...)` of a call that settles at once
      tick().await;
      if run.failed() {
        return None;
      }
      Some(result)
    }
    Validate::None => Some(None),
    Validate::True => {
      tick().await;
      Some(None)
    }
    Validate::UploadFilename => {
      let result = match validate_upload_filename(value) {
        Ok(result) => result,
        Err(bail) => {
          run.fail(bail);
          return None;
        }
      };
      // `await validate(...)` of a synchronous validator
      tick().await;
      Some(result)
    }
    Validate::Default(_, _) if field.filter_options_fn && value.truthy() => {
      // `validateFilterOptions` awaits the user's `filterOptions` and reads the database
      run.fail(Bail::new("filterOptions:function"));
      None
    }
    Validate::Default(validator, field_options) => {
      let outcome = if *validator == Validator::RichText {
        lexical_validate(s, field, field_options, value)
      } else {
        run_validator(s, *validator, field_options, value, path, level)
      };
      let (result, job_ticks) = match outcome {
        Ok(result) => result,
        Err(bail) => {
          run.fail(bail);
          return None;
        }
      };
      ticks(job_ticks).await;
      if run.failed() {
        return None;
      }
      match result {
        ValidationResult::Valid => Some(None),
        ValidationResult::Invalid(message) => Some(Some(message)),
      }
    }
  }
}

/// The validator's result and how many jobs `await validate(...)` takes: synchronous validators
/// and async ones returning a value resume after one job; `relationship` returning
/// `validateFilterOptions(...)` (a promise from an async function) after three.
fn run_validator(
  s: &S<'_, '_>,
  validator: Validator,
  field_options: &JsVal,
  value: &V,
  path: &str,
  level: &Level,
) -> Result<(ValidationResult, usize), Bail> {
  let run = s.run;
  let mut options = field_options.as_obj().cloned().unwrap_or_default();
  if validator == Validator::Date && field_options.get("timezone").truthy() {
    // the date validator reads `siblingData[`${name}_tz`]`
    // (`deepMergeWithSourceArrays(siblingDoc, siblingData)`): the key of that merge
    options.insert("siblingData".to_string(), timezone_sibling_data(s, field_options, level)?);
  }
  let value = run.heap.borrow().export(value);
  let extras: [(&str, JsVal); 7] = [
    ("id", run.id.clone().unwrap_or_default()),
    // a global's beforeChange gets `collection: null` (`collectionSlug: collection?.slug`)
    ("collectionSlug", if run.plan.global { JsVal::Undefined } else { JsVal::str(&*run.plan.slug) }),
    ("event", JsVal::str("submit")),
    ("operation", JsVal::str(run.operation.name())),
    ("overrideAccess", JsVal::Bool(run.override_access)),
    ("path", JsVal::arr(path.split('.').filter(|p| !p.is_empty()).map(JsVal::str).collect())),
    ("preferences", JsVal::obj(JsObj::from_iter([("fields".to_string(), JsVal::obj(JsObj::new()))]))),
  ];
  for (key, extra) in extras {
    options.insert(key.to_string(), extra);
  }
  let options = JsVal::obj(options);
  let translate = MaybeTranslate(run.t);
  let req = Req {
    collections: &run.plan.validate_collections,
    config: &run.plan.validate_config,
    default_id_type: &run.plan.default_id_type,
    host: &NoHost,
    t: &translate,
  };
  let result = payload_core_validate::validate(validator, &value, &options, &req).map_err(|e| Bail::new(format!("validate:{e}")))?;
  let jobs = if matches!(validator, Validator::Relationship | Validator::Upload) {
    match payload_core_validate::relationship_prefix(&value, &options, &req).map_err(|e| Bail::new(format!("validate:{e}")))? {
      Some(_) => 1,
      None => 3,
    }
  } else {
    1
  };
  Ok((result, jobs))
}

/// The date validator's `siblingData`, reduced to the `<name>_tz` key it reads: deepmerge copies
/// the source's (`siblingData`) value when it has the key (a copy of an object is an object), else
/// the target's (`siblingDoc`).
fn timezone_sibling_data(s: &S<'_, '_>, field_options: &JsVal, level: &Level) -> Result<JsVal, Bail> {
  let name = field_options.get("name").as_str().ok_or_else(|| Bail::new("timezone:name"))?;
  let key = format!("{name}_tz");
  let heap = s.run.heap.borrow();
  let selected = if heap.has(&level.data, &key) {
    heap.get(&level.data, &key)
  } else if heap.has(&level.doc, &key) {
    heap.get(&level.doc, &key)
  } else {
    return Ok(JsVal::obj(JsObj::new()));
  };
  Ok(JsVal::obj(JsObj::from_iter([(key, heap.export(&selected))])))
}

/// lexical's `richTextValidate` (richtext-lexical validate/) behind payload's `validations.richText`:
/// the result and the jobs `await validate(...)` takes. `validations.richText` returns the editor's
/// promise from an async function (resolved one job after `max(R, 1)`, R being when the editor's
/// promise settles), and `validateNodes` awaits itself once per node with `children`.
fn lexical_validate(s: &S<'_, '_>, field: &Field, field_options: &JsVal, value: &V) -> Result<(ValidationResult, usize), Bail> {
  let run = s.run;
  let lexical = field.lexical.as_ref().ok_or_else(|| Bail::new("lexical:plan"))?;
  let heap = run.heap.borrow();
  if !value.is_nullish() && !heap.is_obj(value) {
    return Err(Bail::new("lexical:value"));
  }
  let root = heap.get(value, "root");
  if !root.is_nullish() && !heap.is_obj(&root) {
    return Err(Bail::new("lexical:root"));
  }
  let children = heap.get(&root, "children");
  if !children.is_nullish() && !heap.is_arr(&children) {
    return Err(Bail::new("lexical:children"));
  }
  if field_options.get("required").truthy() && !has_text(&heap, &children)? {
    let message = translate(s, "validation:required")?;
    return Ok((ValidationResult::Invalid(message), 3));
  }
  let (settled, result) = match children.as_ref().and_then(|r| heap.arr(r)) {
    Some(nodes) if !nodes.is_empty() => {
      let (jobs, failure) = validate_nodes(s, &heap, nodes, lexical)?;
      (jobs + 1, failure.map_or(ValidationResult::Valid, ValidationResult::Invalid))
    }
    _ => (0, ValidationResult::Valid),
  };
  Ok((result, settled.max(1) + 2))
}

/// `hasText(value)` of the root's `children` (an array or nullish).
fn has_text(heap: &Heap, children: &V) -> Result<bool, Bail> {
  let Some(nodes) = children.as_ref().and_then(|r| heap.arr(r)) else {
    return Ok(false);
  };
  if nodes.is_empty() {
    return Ok(false);
  }
  if nodes.len() == 1 && matches!(heap.get(&nodes[0], "type"), V::Str(t) if &*t == "paragraph") {
    let paragraph_children = heap.get(&nodes[0], "children");
    match paragraph_children.as_ref().and_then(|r| heap.arr(r)) {
      None if paragraph_children.is_nullish() => return Ok(false),
      None => return Err(Bail::new("lexical:paragraph")),
      Some(items) if items.is_empty() => return Ok(false),
      Some(items) if items.len() == 1 && matches!(heap.get(&items[0], "type"), V::Str(t) if &*t == "text") => {
        let text = heap.get(&items[0], "text");
        return match text {
          V::Str(t) => Ok(!t.is_empty()),
          V::Undef | V::Null => Ok(false),
          _ => Err(Bail::new("lexical:text")),
        };
      }
      Some(_) => {}
    }
  }
  Ok(true)
}

/// `validateNodes({ nodes, nodeValidations })`: when it settles (jobs after its call) and its
/// failure message; a node type whose validations are not ported bails.
fn validate_nodes(s: &S<'_, '_>, heap: &Heap, nodes: &[V], lexical: &Lexical) -> Result<(usize, Option<String>), Bail> {
  let mut jobs = 0;
  for node in nodes {
    if !heap.is_obj(node) {
      return Err(Bail::new("lexical:node"));
    }
    let node_type = match heap.get(node, "type") {
      V::Str(t) if lexical.validated.iter().any(|v| v == &*t) => return Err(Bail::new("lexical:validatedNode")),
      V::Str(t) => Some(t),
      V::Undef => None,
      _ => return Err(Bail::new("lexical:nodeType")),
    };
    for validation in node_type.as_ref().and_then(|t| lexical.node_validations.get(&**t)).into_iter().flatten() {
      // `await validation({ node, ... })` of a synchronous validation
      jobs += 1;
      if let Some(message) = node_validation(s, heap, node, validation)? {
        let node_type = node_type.as_deref().unwrap_or_default();
        return Ok((jobs, Some(format!("{node_type} node failed to validate: {message}"))));
      }
    }
    let children = heap.get(node, "children");
    if heap.has(node, "children") && children.truthy() {
      let Some(items) = children.as_ref().and_then(|r| heap.arr(r)) else {
        return Err(Bail::new("lexical:children"));
      };
      let (child_jobs, failure) = validate_nodes(s, heap, items, lexical)?;
      jobs += child_jobs + 1;
      if failure.is_some() {
        return Ok((jobs, failure));
      }
    }
  }
  Ok((jobs, None))
}

/// richtext-lexical's `headingValidation` / `listValidation` / `listItemValidation`: `None` when
/// valid.
fn node_validation(s: &S<'_, '_>, heap: &Heap, node: &V, validation: &NodeValidation) -> Result<Option<String>, Bail> {
  let enabled = |allowed: &[String]| matches!(heap.get(node, "relationTo"), V::Str(slug) if allowed.iter().any(|a| a == &*slug));
  Ok(match validation {
    NodeValidation::Relationship(allowed) => {
      if enabled(allowed) {
        None
      } else {
        Some(translate(s, "validation:invalidSelection")?)
      }
    }
    NodeValidation::Upload(allowed, form_state) => {
      if !enabled(allowed) {
        return Ok(Some(translate(s, "validation:invalidSelection")?));
      }
      let slug = heap.get(node, "relationTo");
      let slug = slug.as_str().unwrap_or_default();
      // `payload.collections[relationTo]?.customIDType || payload.db.defaultIDType`
      let id_type = match s.run.plan.relations.get(slug) {
        Some(Some(custom)) => custom.clone(),
        Some(None) => s.run.plan.default_id_type.as_str().unwrap_or_default().to_string(),
        None => return Err(Bail::new("lexical:uploadCollection")),
      };
      let value = heap.get(node, "value");
      let inner = heap.get(&value, "id");
      let id = if inner.truthy() { inner } else { value };
      let valid = match (id_type.as_str(), &id) {
        ("text", V::Str(s)) => !s.is_empty(),
        ("text", V::Ref(_) | V::Date(_) | V::Oid(_)) => return Err(Bail::new("lexical:uploadID")),
        ("text", _) => false,
        ("number", V::Num(n)) => !n.is_nan(),
        ("number", _) => false,
        _ => return Err(Bail::new("lexical:uploadIDType")),
      };
      if !valid {
        return Ok(Some(translate(s, "validation:validUploadID")?));
      }
      if form_state.iter().any(|f| f == slug) {
        return Err(Bail::new("lexical:uploadFields"));
      }
      None
    }
    NodeValidation::Heading(allowed) => {
      let tag = heap.get(node, "tag");
      if tag.as_str().is_some_and(|t| allowed.iter().any(|a| a == t)) {
        None
      } else if allowed.is_empty() {
        Some("Headings are not enabled.".to_string())
      } else {
        Some(format!("Heading tag must be one of {}.", allowed.join(", ")))
      }
    }
    NodeValidation::List => match heap.get(node, "tag") {
      V::Str(t) if matches!(&*t, "ol" | "ul") => None,
      _ => Some("List tag must be one of ol, ul.".to_string()),
    },
    NodeValidation::ListItem => match heap.get(node, "value") {
      V::Num(n) if n.is_finite() => None,
      _ => Some("List item value must be a finite number.".to_string()),
    },
  })
}

/// `req.t`, or an error when the caller gave none (the failure then bails).
struct MaybeTranslate<'a>(Option<&'a dyn Translate>);

impl Translate for MaybeTranslate<'_> {
  fn t(&self, key: &str, vars: Option<&JsObj>) -> EngineResult<String> {
    match self.0 {
      Some(t) => t.t(key, vars),
      None => Err(EngineError::internal("no translations")),
    }
  }
}

/// The validators of the modelled fields call no JS (a json field's `jsonSchema` is checked on
/// the write plan's conversion of it).
struct NoHost;

impl ValidateHost for NoHost {
  fn filter_options(&self, _func: u32, _call: FilterOptionsCall<'_>) -> EngineResult<JsVal> {
    Err(EngineError::internal("filterOptions"))
  }

  fn find(&self, _args: FindArgs<'_>) -> EngineResult<JsVal> {
    Err(EngineError::internal("find"))
  }

  fn log_error(&self, _msg: &str, _err: &EngineError) -> EngineResult<()> {
    Err(EngineError::internal("logger"))
  }

  /// `validateJSONSchema`: the write plan's conversion of the schema (`json_schema`); zod's
  /// message for a rejected value is not built here (a bail, the exact lane validates).
  fn validate_json_schema(&self, json_schema: &JsVal, value: &JsVal) -> EngineResult<ValidationResult> {
    match super::json_schema::accepts(json_schema, value) {
      Ok(true) => Ok(ValidationResult::Valid),
      Ok(false) => Err(EngineError::internal("jsonSchema:invalid")),
      Err(reason) => Err(EngineError::internal(format!("jsonSchema:{reason}"))),
    }
  }

  fn rich_text_validate(&self, _editor: &JsVal, _value: &JsVal, _options: &JsVal) -> EngineResult<ValidationResult> {
    Err(EngineError::internal("richText"))
  }
}

fn translate(s: &S<'_, '_>, key: &str) -> Result<String, Bail> {
  MaybeTranslate(s.run.t).t(key, None).map_err(|_| Bail::new("validation:translations"))
}

enum LabelText {
  False,
  /// `getTranslatedLabel(...)`: a string, or `undefined`.
  Text(Option<String>),
  /// A function label.
  Unknown,
}

/// `getTranslatedLabel(field?.label || fallback, req.i18n)`.
fn translated_label(s: &S<'_, '_>, label: &Label, fallback: &str) -> LabelText {
  match label {
    Label::Absent | Label::False => LabelText::Text(Some(fallback.to_string())),
    Label::Str(text) if text.is_empty() => LabelText::Text(Some(fallback.to_string())),
    Label::Str(text) => LabelText::Text(Some(text.clone())),
    Label::Map(map) => get_translation(s, map),
    Label::Function => LabelText::Unknown,
  }
}

/// An unnamed tab's label (`field?.label || field.name`, the name being `undefined`).
fn tab_label(s: &S<'_, '_>, label: &Label) -> LabelText {
  match label {
    Label::False => LabelText::False,
    Label::Absent => LabelText::Text(None),
    Label::Str(text) if text.is_empty() => LabelText::Text(None),
    other => translated_label(s, other, ""),
  }
}

/// `getTranslation(label, i18n)` of a language map.
fn get_translation(s: &S<'_, '_>, map: &JsVal) -> LabelText {
  let run = s.run;
  let text = |value: &JsVal| match value {
    JsVal::Str(text) => Some(LabelText::Text(Some(text.to_string()))),
    JsVal::Undefined => Some(LabelText::Text(None)),
    _ => None,
  };
  let own = map.get(run.language);
  if own.truthy() {
    return text(own).unwrap_or(LabelText::Unknown);
  }
  if let Some(fallback) = run.fallback_language.iter().find(|language| map.get(language).truthy()) {
    return text(map.get(fallback)).unwrap_or(LabelText::Unknown);
  }
  let first = map.as_obj().and_then(|o| o.values().next().cloned()).unwrap_or_default();
  text(&first).unwrap_or(LabelText::Unknown)
}

/// `buildFieldLabel(parentLabel, label)`.
fn build_field_label(parent: &str, label: Option<&str>) -> String {
  let Some(label) = label.filter(|l| !l.is_empty()) else {
    return parent.to_string();
  };
  let mut chars = label.chars();
  let first = chars.next().unwrap_or_default();
  // `charAt(0).toUpperCase()`: one UTF-16 unit; astral characters are left as they are
  let capitalized = if (first as u32) > 0xFFFF { label.to_string() } else { format!("{}{}", js_upper(first), chars.as_str()) };
  if parent.is_empty() { capitalized } else { format!("{parent} > {capitalized}") }
}

/// `String.prototype.toUpperCase` of one BMP character.
fn js_upper(c: char) -> String {
  c.to_uppercase().collect()
}

fn push_error(s: &S<'_, '_>, field: &Field, level: &Level, message: String, path: &str) {
  let run = s.run;
  let name = field.name.as_deref().unwrap_or_default();
  let Some(parent) = &level.label_path else {
    return run.fail(Bail::new("validation:label"));
  };
  let label = match translated_label(s, &field.label, name) {
    LabelText::Text(text) => build_field_label(parent, text.as_deref()),
    _ => return run.fail(Bail::new("validation:label")),
  };
  run.errors.borrow_mut().push(FieldError { label, message, path: path.to_string() });
}
