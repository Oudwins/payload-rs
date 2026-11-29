//! `getDuplicateDocumentData`'s `beforeDuplicate` (packages/payload/src/duplicateDocument,
//! fields/hooks/beforeDuplicate/{index,traverseFields,promise}.ts) on the source document after
//! the read transform, with Payload's own hooks only (the write plan's `bd`: row ids, authorship's
//! clears, setDefaultBeforeDuplicate's defaults).
//!
//! Every hook these plans hold is synchronous and every traversal starts its fields' promises
//! synchronously (`fields.forEach(... promises.push(promise(...)))`; a field's sub-traversal starts
//! after its own hooks' `await`s only when it has both, which no own hook allows: containers get
//! none), so upstream calls the hooks, and takes the row ids, in document order (fields in config
//! order, rows in stored order, locales in `localeCodes` order); each hook's assignment follows
//! one tick later on its own sibling object, which nothing else reads before the traversal ends.
//! The final document is therefore the sequential traversal's. Whatever upstream would throw on
//! (a `null` or primitive row or group, an unknown localized block) or look up elsewhere (a global
//! block) bails.

use payload_core_validate::js::trim;
use payload_engine::bson::object_id_to_hex;
use payload_engine::js::{JsVal, Obj};

use super::plan::{DuplicateHook, Field, Kind, WritePlan};
use super::{Bail, Entropy, IdUse};

/// What the hooks read besides the document.
pub struct DuplicateCtx<'a> {
  pub entropy: &'a mut dyn Entropy,
  /// `req.t('general:copy')` (setDefaultBeforeDuplicate's `localizedUnique`): `None` bails there.
  pub copy: Option<&'a str>,
}

/// getDuplicateDocumentData on `doc` (`duplicatedFromDocWithLocales` as read): `delete
/// createdAt`, `delete id`, then `beforeDuplicate`.
pub fn duplicate_source(plan: &WritePlan, doc: &mut JsVal, cx: &mut DuplicateCtx<'_>) -> Result<(), Bail> {
  let props = plain_mut(doc).ok_or_else(|| Bail::new("duplicate:source"))?;
  props.shift_remove("createdAt");
  props.shift_remove("id");
  traverse(plan, &plan.fields, doc, false, cx)
}

fn is_plain(value: &JsVal) -> bool {
  matches!(value, JsVal::Obj(_)) && value.typed().is_none() && value.bson().is_none() && value.as_host_object().is_none() && value.as_bigint().is_none()
}

fn plain_mut(value: &mut JsVal) -> Option<&mut Obj> {
  if !is_plain(value) {
    return None;
  }
  match value {
    JsVal::Obj(props) => Some(&mut **std::sync::Arc::make_mut(props)),
    _ => None,
  }
}

fn traverse(plan: &WritePlan, fields: &[Field], sibling: &mut JsVal, parent_localized: bool, cx: &mut DuplicateCtx<'_>) -> Result<(), Bail> {
  for field in fields {
    field_step(plan, field, sibling, parent_localized, cx)?;
  }
  Ok(())
}

/// The hook's result for `value` (`undefined`: no assignment).
fn run_hook(hook: DuplicateHook, value: &JsVal, cx: &mut DuplicateCtx<'_>) -> Result<JsVal, Bail> {
  // `typeof value === 'string' && value.trim() !== ''`
  let text = value.as_str().filter(|s| !trim(s).is_empty());
  Ok(match hook {
    DuplicateHook::RowId => JsVal::str(object_id_to_hex(&cx.entropy.object_id(IdUse::Row)?)),
    DuplicateHook::Clear | DuplicateHook::Undefined => JsVal::Undefined,
    DuplicateHook::Unique => text.map_or(JsVal::Undefined, |s| JsVal::str(format!("{s} - Copy"))),
    DuplicateHook::LocalizedUnique => match text {
      None => JsVal::Undefined,
      Some(s) => JsVal::str(format!("{s} - {}", cx.copy.ok_or_else(|| Bail::new("duplicate:copy"))?)),
    },
  })
}

fn field_step(plan: &WritePlan, field: &Field, sibling: &mut JsVal, parent_localized: bool, cx: &mut DuplicateCtx<'_>) -> Result<(), Bail> {
  let nested = parent_localized || field.localized;
  if !field.affects_data() {
    return match field.kind {
      Kind::Collapsible | Kind::Group | Kind::Row | Kind::Tab => traverse(plan, &field.fields, sibling, parent_localized, cx),
      Kind::Tabs => traverse(plan, &field.tabs, sibling, parent_localized, cx),
      _ => Ok(()),
    };
  }
  let name = field.name.as_deref().unwrap_or_default();
  let props = plain_mut(sibling).ok_or_else(|| Bail::new("duplicate:sibling"))?;
  if field.disable_duplicate {
    props.shift_remove(name);
    return Ok(());
  }
  let localized = plan.localized_here(field, parent_localized);
  let field_data = props.get(name).cloned().unwrap_or_default();
  if let Some(hook) = field.before_duplicate {
    if !field.fields.is_empty() || !field.blocks.is_empty() || !field.tabs.is_empty() {
      // a container's hook would delay its sub-traversal past its own `await`
      return Err(Bail::new("duplicate:containerHook"));
    }
    if localized {
      let codes = &plan.localization.as_ref().ok_or_else(|| Bail::new("duplicate:localization"))?.locale_codes;
      let mut locale_data = Obj::new();
      for locale in codes {
        // `siblingDoc[field.name]?.[locale]`
        let value = props.get(name).map(|v| v.get(locale).clone()).unwrap_or_default();
        let result = run_hook(hook, &value, cx)?;
        if hook == DuplicateHook::Clear {
          props.shift_remove(name);
        }
        if !result.is_undefined() {
          locale_data.insert(locale.clone(), result);
        }
      }
      props.insert(name.to_string(), JsVal::obj(locale_data));
    } else {
      let value = props.get(name).cloned().unwrap_or_default();
      let result = run_hook(hook, &value, cx)?;
      if hook == DuplicateHook::Clear {
        props.shift_remove(name);
      }
      if !result.is_undefined() {
        props.insert(name.to_string(), result);
      }
    }
  }
  if localized {
    // `typeof fieldData !== 'object' || fieldData === null` (the value read before the hooks)
    if !matches!(field_data, JsVal::Obj(_) | JsVal::Arr(_)) {
      props.insert(name.to_string(), JsVal::obj(Obj::new()));
      return Ok(());
    }
    if !is_plain(&field_data) {
      // an array (not locale-keyed) or a typed value
      return Err(Bail::new("duplicate:localizedShape"));
    }
    if field.before_duplicate.is_some() || !matches!(field.kind, Kind::Array | Kind::Blocks | Kind::Group | Kind::Tab) {
      return Ok(());
    }
    let codes = plan.localization.as_ref().ok_or_else(|| Bail::new("duplicate:localization"))?.locale_codes.clone();
    let value = props.get_mut(name).ok_or_else(|| Bail::new("duplicate:field"))?;
    let Some(locales) = plain_mut(value) else { return Ok(()) };
    for locale in &codes {
      let Some(item) = locales.get_mut(locale.as_str()) else { continue };
      if !item.truthy() {
        continue;
      }
      match field.kind {
        Kind::Array => rows(plan, field, item, nested, false, cx)?,
        Kind::Blocks => rows(plan, field, item, nested, true, cx)?,
        _ => {
          if !is_plain(item) {
            return Err(Bail::new("duplicate:group"));
          }
          traverse(plan, &field.fields, item, nested, cx)?;
        }
      }
    }
    return Ok(());
  }
  match field.kind {
    Kind::Array | Kind::Blocks => {
      if let Some(value) = props.get_mut(name) {
        rows(plan, field, value, nested, false, cx)?;
      }
    }
    Kind::Group | Kind::Tab => {
      let is_object = matches!(props.get(name), Some(JsVal::Obj(_) | JsVal::Arr(_) | JsVal::Null));
      if !is_object {
        props.insert(name.to_string(), JsVal::obj(Obj::new()));
      }
      let value = props.get_mut(name).ok_or_else(|| Bail::new("duplicate:field"))?;
      if !is_plain(value) {
        // `null` (a `typeof` object), an array or a typed value
        return Err(Bail::new("duplicate:group"));
      }
      traverse(plan, &field.fields, value, nested, cx)?;
    }
    _ => {}
  }
  Ok(())
}

/// The rows of an array / blocks field (`Array.isArray(rows)`; others are left alone). `localized`:
/// the localized branch, where an unknown block throws and the row's `blockType` is not assigned.
fn rows(plan: &WritePlan, field: &Field, value: &mut JsVal, nested: bool, localized: bool, cx: &mut DuplicateCtx<'_>) -> Result<(), Bail> {
  let JsVal::Arr(items) = value else { return Ok(()) };
  let items = std::sync::Arc::make_mut(items);
  for row in items.iter_mut() {
    if !is_plain(row) {
      return Err(Bail::new("duplicate:row"));
    }
    if field.kind == Kind::Array {
      traverse(plan, &field.fields, row, nested, cx)?;
      continue;
    }
    let block_type = row.get("blockType").clone();
    // `req.payload.blocks[blockTypeToMatch] ?? field.blocks.find(...)`
    if block_type.as_str().is_some_and(|slug| plan.global_blocks.contains(slug)) {
      return Err(Bail::new("duplicate:globalBlock"));
    }
    let block = block_type.as_str().and_then(|slug| field.block(slug));
    match block {
      Some(block) => traverse(plan, &block.fields, row, nested, cx)?,
      // `block!.fields` of an unknown block throws in the localized branch
      None if localized => return Err(Bail::new("duplicate:block")),
      None => {}
    }
  }
  Ok(())
}
