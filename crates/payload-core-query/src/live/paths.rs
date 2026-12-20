//! `database/getLocalizedPaths.ts` and `utilities/getFieldByPath.ts` on live config objects.
//!
//! Both are synchronous: they run inside the caller's synchronous segment, so they work on
//! [`Local`]s. The resulting [`PathToQuery`] entries are internal to the callers (never visible
//! to user code) and hold [`Val`]s so they survive the callers' awaits; the synthetic fields
//! (`blockType`, `globalType`, `relationTo`, `id`) are real JS objects created at the TS points.

use std::cell::RefCell;
use std::collections::HashMap;
use std::mem::ManuallyDrop;
use std::rc::Rc;
use std::hash::BuildHasherDefault;

use payload_core_runtime::js::{self, FnvHasher, JsResult, Local, Val};

use super::host::{
  Loop, QueryHost, Units, call, dot, eq, field_should_be_localized, get, get_named, get_optional, host, in_op,
  is_array, is_safe_field_path, is_string, join_dot, split_dot, str_eq, string, to_string, truthy, units, units_of,
  val,
};

// ---------------------------------------------------------------------------------------------
// config lookups
//
// `fields.find((field) => field.name === segment)` and `localeCodes.includes(segment)` read config
// arrays only (sanitized config, no user input), so their results are kept per array. Like the
// fused lanes' plans (packages/engine-rs/src/fuse/plan.ts), an array is watched by identity and
// length: a different array or a changed length is a miss. Arrays are held weakly, so the
// fresh version-field arrays of draft queries are not kept alive.

/// A weak napi reference (refcount 0): `get` is `None` once the value was collected.
struct Weak(napi::sys::napi_ref);

impl Weak {
  fn new(value: Local) -> Option<Weak> {
    let mut r = std::ptr::null_mut();
    let status = unsafe { napi::sys::napi_create_reference(js::env(), value.0, 0, &mut r) };
    (status == napi::sys::Status::napi_ok).then_some(Weak(r))
  }

  fn get(&self) -> Option<Local> {
    let mut v = std::ptr::null_mut();
    unsafe { napi::sys::napi_get_reference_value(js::env(), self.0, &mut v) };
    (!v.is_null()).then_some(Local(v))
  }

  fn is(&self, value: Local) -> bool {
    self.get().is_some_and(|v| js::strict_equals(v, value))
  }
}

impl Drop for Weak {
  fn drop(&mut self) {
    let env = js::env();
    if !env.is_null() {
      unsafe { napi::sys::napi_delete_reference(env, self.0) };
    }
  }
}

/// A found field (`None`: `undefined`, not found).
struct Found {
  fields: Weak,
  length: u32,
  field: Option<Weak>,
}

/// Entries kept before the memo is cleared (each a few napi references).
const MEMO_LIMIT: usize = 2048;

thread_local! {
  /// `fields.find((field) => field.name === segment)` by segment.
  static FOUND: RefCell<(HashMap<Units, Vec<Found>, BuildHasherDefault<FnvHasher>>, usize)> =
    RefCell::new((HashMap::default(), 0));
  /// `localeCodes`: the array, its length and its elements (all strings).
  static LOCALE_CODES: RefCell<Vec<(Weak, u32, Vec<Units>)>> = const { RefCell::new(Vec::new()) };
}

/// `fieldsToSearch.find((field) => field.name === segment)`
fn find_field(h: &QueryHost, fields: Local, segment: &[u16], segment_js: Local) -> JsResult<Local> {
  if !js::is_array(fields) {
    unrecordable();
    return call(&h.find_fields_to_search, &[fields, segment_js]);
  }
  let length = js::array_length(fields);
  record(fields, length);
  let hit = FOUND.with(|m| {
    let m = m.borrow();
    let found = m.0.get(segment)?.iter().find(|f| f.length == length && f.fields.is(fields))?;
    match &found.field {
      None => Some(js::undefined()),
      Some(field) => field.get(),
    }
  });
  if let Some(field) = hit {
    return Ok(field);
  }
  let field = call(&h.find_fields_to_search, &[fields, segment_js])?;
  let memo_field = match js::type_of(field) {
    js::Type::Undefined => Some(None),
    js::Type::Object => Weak::new(field).map(Some),
    _ => None,
  };
  if let (Some(memo_field), Some(weak_fields)) = (memo_field, Weak::new(fields)) {
    FOUND.with(|m| {
      let mut m = m.borrow_mut();
      if m.1 >= MEMO_LIMIT {
        m.0.clear();
        m.1 = 0;
      }
      let entries = m.0.entry(segment.to_vec()).or_default();
      let before = entries.len();
      entries.retain(|f| f.fields.get().is_some_and(|v| !js::strict_equals(v, fields)));
      let removed = before - entries.len();
      entries.push(Found { fields: weak_fields, length, field: memo_field });
      m.1 = m.1 + 1 - removed;
    });
  }
  Ok(field)
}

// ---------------------------------------------------------------------------------------------
// path plans
//
// `getLocalizedPaths` of `validateSearchParam` / `validateSortQuery` only reads config (the
// fields, `payload.config.localization`, related collections), apart from its arguments. A plan
// keeps its result for one set of arguments with the facts the validation reads of each path's
// field, and is reused while the payload and fields are the same objects and every fields array
// the resolution searched still has its length (the discipline of the find memo above). Paths
// through blocks or join `on` fields are not planned.

/// The arrays a resolution searched (`None`: it cannot be planned).
type Recording = Option<Vec<(Weak, u32)>>;

thread_local! {
  static RECORDING: RefCell<Option<Recording>> = const { RefCell::new(None) };
  /// Never dropped by the thread-local destructor: on `process.exit` Node.js runs no env cleanup
  /// hooks and tears the JS engine down before libc runs the destructors, so releasing the plans'
  /// values there (string slots) calls into a dead engine and crashes the exit.
  static PLANS: ManuallyDrop<RefCell<(HashMap<(Units, Units), Vec<PathPlan>, BuildHasherDefault<FnvHasher>>, usize)>> =
    ManuallyDrop::new(RefCell::new((HashMap::default(), 0)));
}

fn record(fields: Local, length: u32) {
  RECORDING.with(|r| {
    if let Some(Some(list)) = r.borrow_mut().as_mut()
      && let Some(weak) = Weak::new(fields)
    {
      list.push((weak, length));
    }
  });
}

fn unrecordable() {
  RECORDING.with(|r| {
    if let Some(recording) = r.borrow_mut().as_mut() {
      *recording = None;
    }
  });
}

struct PathPlan {
  payload: Weak,
  fields: Weak,
  /// `collectionSlug` / `globalSlug` (`None`: undefined)
  collection_slug: Option<Units>,
  global_slug: Option<Units>,
  flags: u8,
  searched: Vec<(Weak, u32)>,
  paths: Vec<PathToQuery>,
}

/// A string argument of the plan key: `Some(None)` for `undefined`, `None` if not plannable.
fn slug_key(v: Local) -> Option<Option<Units>> {
  match js::type_of(v) {
    js::Type::Undefined => Some(None),
    js::Type::String => units_of(v).map(Some),
    _ => None,
  }
}

/// [`get_localized_paths`] through the path plans, its entries with their [`FieldFacts`].
pub fn get_localized_paths_planned(args: &LocalizedPathsArgs) -> JsResult<Vec<PathToQuery>> {
  // `undefined`, `false` or `true` (the entries keep the value)
  let parent_is_localized = match js::type_of(args.parent_is_localized) {
    js::Type::Undefined => Some(0u8),
    js::Type::Boolean => Some(1 + u8::from(js::get_bool(args.parent_is_localized))),
    _ => None,
  };
  let (Some(path), Some(locale), Some(collection_slug), Some(global_slug), Some(parent_is_localized)) = (
    units_of(args.incoming_path),
    units_of(args.locale),
    slug_key(args.collection_slug),
    slug_key(args.global_slug),
    parent_is_localized,
  ) else {
    return get_localized_paths(args);
  };
  if !js::type_of(args.payload).is_object_like()
    || !js::is_array(args.fields)
    || RECORDING.with(|r| r.borrow().is_some())
  {
    return get_localized_paths(args);
  }
  let flags = u8::from(args.override_access) | u8::from(args.show_hidden_fields) << 1 | parent_is_localized << 2;
  let key = (path, locale);

  let hit = PLANS.with(|plans| {
    let plans = plans.borrow();
    let plan = plans.0.get(&key)?.iter().find(|p| {
      p.flags == flags
        && p.collection_slug == collection_slug
        && p.global_slug == global_slug
        && p.fields.is(args.fields)
        && p.payload.is(args.payload)
        && p.searched.iter().all(|(array, length)| array.get().is_some_and(|a| js::array_length(a) == *length))
    })?;
    Some(plan.paths.clone())
  });
  if let Some(paths) = hit {
    return Ok(paths);
  }

  RECORDING.with(|r| *r.borrow_mut() = Some(Some(Vec::new())));
  let result = get_localized_paths(args);
  let searched = RECORDING.with(|r| r.borrow_mut().take().flatten());
  let mut paths = result?;
  let Some(searched) = searched else {
    return Ok(paths);
  };
  // the facts of every field the validation will read (any failure: no plan, it reads them itself)
  let mut facts = Vec::with_capacity(paths.len());
  for p in &paths {
    let field = p.field.get();
    match js::type_of(field) {
      js::Type::Undefined if p.invalid => facts.push(None),
      js::Type::Object => match FieldFacts::read(field) {
        Ok(f) => facts.push(Some(Rc::new(f))),
        Err(_) => return Ok(paths),
      },
      _ => return Ok(paths),
    }
  }
  for (p, f) in paths.iter_mut().zip(facts) {
    p.facts = f;
  }
  let (Some(payload), Some(fields)) = (Weak::new(args.payload), Weak::new(args.fields)) else {
    return Ok(paths);
  };
  let plan = PathPlan { payload, fields, collection_slug, global_slug, flags, searched, paths: paths.clone() };
  PLANS.with(|plans| {
    let mut plans = plans.borrow_mut();
    if plans.1 >= MEMO_LIMIT {
      plans.0.clear();
      plans.1 = 0;
    }
    let entries = plans.0.entry(key).or_default();
    let before = entries.len();
    // drop the plans this one replaces (same arguments) and the ones of collected objects
    entries.retain(|p| {
      let alive = p.payload.get().is_some() && p.fields.get().is_some();
      let same = p.flags == plan.flags
        && p.collection_slug == plan.collection_slug
        && p.global_slug == plan.global_slug
        && p.fields.is(args.fields)
        && p.payload.is(args.payload);
      alive && !same
    });
    let removed = before - entries.len();
    entries.push(plan);
    plans.1 = plans.1 + 1 - removed;
  });
  Ok(paths)
}

/// `localizationConfig.localeCodes.includes(nextSegment)` (`localizationConfig` is truthy).
fn locale_codes_include(h: &QueryHost, localization_config: Local, next_segment: Option<&Units>) -> JsResult<bool> {
  let codes = get_named(localization_config, "localeCodes")?;
  if js::is_array(codes) {
    let length = js::array_length(codes);
    let hit = LOCALE_CODES.with(|m| {
      let m = m.borrow();
      let (_, _, list) = m.iter().find(|(array, l, _)| *l == length && array.is(codes))?;
      // `includes(undefined)` is false: every element is a string
      Some(next_segment.is_some_and(|segment| list.contains(segment)))
    });
    if let Some(included) = hit {
      return Ok(included);
    }
    let mut list = Vec::with_capacity(length as usize);
    for i in 0..length {
      let Some(code) = units_of(js::get_element(codes, i)?) else {
        break;
      };
      list.push(code);
    }
    if list.len() == length as usize
      && let Some(array) = Weak::new(codes)
    {
      LOCALE_CODES.with(|m| {
        let mut m = m.borrow_mut();
        m.retain(|(a, _, _)| a.get().is_some_and(|v| !js::strict_equals(v, codes)));
        if m.len() >= 64 {
          m.clear();
        }
        m.push((array, length, list));
      });
    }
  }
  let next = next_segment.map(|s| string(s)).unwrap_or_else(js::undefined);
  Ok(truthy(call(&h.includes, &[codes, next])?))
}

/// `PathToQuery`
#[derive(Clone)]
pub struct PathToQuery {
  pub collection_slug: Val,
  pub complete: bool,
  pub field: Val,
  pub fields: Val,
  pub global_slug: Val,
  pub invalid: bool,
  pub parent_is_localized: Val,
  pub path: Units,
  /// What the validation reads of `field`, when the entry comes from a path plan.
  pub facts: Option<Rc<FieldFacts>>,
}

/// The reads of a path's `field` (sanitized config) that `validateSearchParam` and its path
/// callbacks make, taken once when the path plan is built.
pub struct FieldFacts {
  /// `field.type === 'join'` / `'relationship'` / `'upload'` / `'ui'`
  pub is_join: bool,
  pub is_relationship: bool,
  pub is_upload: bool,
  pub is_ui: bool,
  /// `'name' in field`
  pub has_name: bool,
  /// `'virtual' in field && field.virtual === true`
  pub is_virtual: bool,
  /// `Boolean(field.hasMany)`
  pub has_many: bool,
  /// `field.relationTo`, and whether it is a string / `Array.isArray`
  pub relation_to: Val,
  pub relation_to_is_string: bool,
  pub relation_to_is_array: bool,
}

impl FieldFacts {
  pub fn is_rel_or_upload(&self) -> bool {
    self.is_relationship || self.is_upload
  }

  fn read(field: Local) -> JsResult<FieldFacts> {
    let ty = get_named(field, "type")?;
    let relation_to = get_named(field, "relationTo")?;
    Ok(FieldFacts {
      is_join: str_eq(ty, "join"),
      is_relationship: str_eq(ty, "relationship"),
      is_upload: str_eq(ty, "upload"),
      is_ui: str_eq(ty, "ui"),
      has_name: in_op("name", field)?,
      is_virtual: in_op("virtual", field)? && super::host::is_true(get_named(field, "virtual")?),
      has_many: truthy(get_named(field, "hasMany")?),
      relation_to_is_string: is_string(relation_to),
      relation_to_is_array: is_array(relation_to)?,
      relation_to: val(relation_to)?,
    })
  }
}

impl PathToQuery {
  /// The `PathToQuery` object literal (for the `getLocalizedPaths` export).
  pub fn to_js(&self) -> JsResult<Local> {
    call(
      &host()?.path_to_query,
      &[
        self.collection_slug.get(),
        js::boolean(self.complete),
        self.field.get(),
        self.fields.get(),
        self.global_slug.get(),
        js::boolean(self.invalid),
        self.parent_is_localized.get(),
        string(&self.path),
      ],
    )
  }
}

pub struct LocalizedPathsArgs {
  pub collection_slug: Local,
  pub fields: Local,
  pub global_slug: Local,
  /// Any JS value (a string everywhere upstream calls it).
  pub incoming_path: Local,
  pub locale: Local,
  /// `overrideAccess = false`
  pub override_access: bool,
  pub parent_is_localized: Local,
  pub payload: Local,
  /// `showHiddenFields = false`
  pub show_hidden_fields: bool,
}

/// `incomingPath.split('.')`
fn split_incoming(path: Local) -> JsResult<Vec<Units>> {
  if let Some(u) = units_of(path) {
    return Ok(split_dot(&u));
  }
  // not a string: `path.split` throws the V8 TypeError; a custom `split` is not supported
  call(&host()?.split_path, &[path])?;
  Err(js::engine_error("core query: a non-string path with its own `split` method is not supported"))
}

fn type_is(field: Local, t: &str) -> JsResult<bool> {
  Ok(str_eq(get_named(field, "type")?, t))
}

/// `field.type === 'relationship' || field.type === 'upload'` (reads `type` once or twice).
fn is_rel_or_upload(field: Local) -> JsResult<bool> {
  Ok(type_is(field, "relationship")? || type_is(field, "upload")?)
}

/// `getLocalizedPaths({ collectionSlug, fields, globalSlug, incomingPath, locale, overrideAccess,
/// parentIsLocalized, payload, showHiddenFields })`
pub fn get_localized_paths(args: &LocalizedPathsArgs) -> JsResult<Vec<PathToQuery>> {
  let h = host()?;
  let path_segments = split_incoming(args.incoming_path)?;
  let localization_config = get_named(get_named(args.payload, "config")?, "localization")?;

  let mut paths = vec![PathToQuery {
    collection_slug: val(args.collection_slug)?,
    complete: false,
    field: Val::Undefined,
    fields: val(args.fields)?,
    global_slug: val(args.global_slug)?,
    invalid: false,
    parent_is_localized: val(args.parent_is_localized)?,
    path: Units::new(),
    facts: None,
  }];

  let mut i = 0usize;
  while i < path_segments.len() {
    let segment = &path_segments[i];
    let segment_js = string(segment);

    if let Some(idx) = paths.iter().position(|p| !p.complete) {
      let mut current_path = if paths[idx].path.is_empty() { segment.clone() } else { dot(&paths[idx].path, segment) };
      let mut parent_is_localized = args.parent_is_localized;
      let last_field = paths[idx].field.get();
      let mut matched = js::undefined();

      // lastIncompletePath?.field?.type === 'blocks'
      if str_eq(get_optional(last_field, "type")?, "blocks") {
        if eq(segment, "blockType") {
          matched = call(&h.text_field, &[js::string("blockType")])?;
        } else {
          unrecordable();
          let blocks = Loop::from_helper(&h.blocks_of, &[last_field])?;
          while let Some(block_ref) = blocks.next()? {
            let block =
              if is_string(block_ref) { get(get_named(args.payload, "blocks")?, block_ref)? } else { block_ref };
            matched = call(&h.find_in_block, &[block, segment_js])?;
            if truthy(matched) {
              break;
            }
          }
        }
      } else {
        let fields_to_search = if truthy(last_field) && in_op("flattenedFields", last_field)? {
          get_named(last_field, "flattenedFields")?
        } else {
          paths[idx].fields.get()
        };
        // parentIsLocalized || lastIncompletePath.field?.localized
        parent_is_localized =
          if truthy(args.parent_is_localized) { args.parent_is_localized } else { get_optional(last_field, "localized")? };
        matched = find_field(&h, fields_to_search, segment, segment_js)?;
      }

      paths[idx].field = val(matched)?;

      if eq(&current_path, "globalType") && truthy(args.global_slug) {
        let p = &mut paths[idx];
        p.path = current_path;
        p.complete = true;
        p.field = val(call(&h.text_field, &[js::string("globalType")])?)?;
        return Ok(paths);
      }

      if eq(&current_path, "relationTo") {
        paths[idx].path = current_path;
        paths[idx].complete = true;
        paths[idx].field = val(call(&h.relation_to_field, &[args.payload])?)?;
        return Ok(paths);
      }

      if !truthy(matched) && eq(&current_path, "id") && i == path_segments.len() - 1 {
        paths[idx].path = current_path;
        paths[idx].field = val(call(&h.id_field, &[args.payload])?)?;
        paths[idx].complete = true;
        return Ok(paths);
      }

      if !truthy(matched) {
        let p = &mut paths[idx];
        p.invalid = true;
        p.path = current_path;
        return Ok(paths);
      }

      if in_op("hidden", matched)?
        && truthy(get_named(matched, "hidden")?)
        && !args.override_access
        && !args.show_hidden_fields
      {
        paths[idx].invalid = true;
      }

      let next_segment = path_segments.get(i + 1);
      let next_segment_js = next_segment.map(|s| string(s)).unwrap_or_else(js::undefined);
      let current_field_is_localized = field_should_be_localized(matched, parent_is_localized)?;

      let next_segment_is_locale = truthy(localization_config)
        && locale_codes_include(&h, localization_config, next_segment)?
        && current_field_is_localized;

      if next_segment_is_locale {
        i += 1;
        current_path = dot(&current_path, &to_string(next_segment_js)?);
      } else if truthy(localization_config) && current_field_is_localized {
        current_path = dot(&current_path, &to_string(args.locale)?);
      }

      let field_type = get_named(matched, "type")?;
      if str_eq(field_type, "join") || str_eq(field_type, "relationship") || str_eq(field_type, "upload") {
        // matchedField.type !== 'join' && typeof matchedField.relationTo !== 'string'
        if !type_is(matched, "join")? && !is_string(get_named(matched, "relationTo")?) {
          let p = &mut paths[idx];
          p.path = join_dot(&path_segments);
          let last = string(path_segments.last().map(Vec::as_slice).unwrap_or(&[]));
          let name = get_named(matched, "name")?;
          // [matchedField.name, 'relationTo', 'value'].includes(pathSegments.at(-1))
          if !(js::strict_equals(name, last) || str_eq(last, "relationTo") || str_eq(last, "value")) {
            paths[idx].invalid = true;
          } else {
            paths[idx].complete = true;
          }
        } else {
          paths[idx].complete = true;
          paths[idx].path = current_path.clone();

          let start = if next_segment_is_locale { i + 2 } else { i + 1 };
          let nested_path_to_query = join_dot(path_segments.get(start..).unwrap_or(&[]));

          if !nested_path_to_query.is_empty() {
            let related_collection = if type_is(matched, "join")? {
              if is_array(get_named(matched, "collection")?)? {
                return Err(super::host::api_error("Not supported")?);
              }
              // payload.collections[matchedField.collection]!.config (base before key)
              let collections = get_named(args.payload, "collections")?;
              let related = get_named(get(collections, get_named(matched, "collection")?)?, "config")?;
              unrecordable();
              let found = get_field_by_path(&FieldByPathArgs {
                config: js::undefined(),
                fields: get_named(related, "flattenedFields")?,
                include_relationships: false,
                localized_path: LocalizedPathArg::Units(Units::new()),
                path: get_named(matched, "on")?,
              })?;
              if let Some(found) = found {
                let join_on_field = found.field.get();
                if truthy(join_on_field)
                  && is_rel_or_upload(join_on_field)?
                  && is_array(get_named(join_on_field, "relationTo")?)?
                {
                  return Err(super::host::api_error("Not supported")?);
                }
              }
              related
            } else {
              let collections = get_named(args.payload, "collections")?;
              get_named(get(collections, get_named(matched, "relationTo")?)?, "config")?
            };

            let remaining = get_localized_paths(&LocalizedPathsArgs {
              collection_slug: get_named(related_collection, "slug")?,
              fields: get_named(related_collection, "flattenedFields")?,
              global_slug: args.global_slug,
              incoming_path: string(&nested_path_to_query),
              locale: args.locale,
              override_access: false,
              parent_is_localized: js::boolean(false),
              payload: args.payload,
              show_hidden_fields: args.show_hidden_fields,
            })?;
            paths.extend(remaining);
          }
          return Ok(paths);
        }
      } else if str_eq(field_type, "json") || str_eq(field_type, "richText") {
        let upcoming_segments = join_dot(path_segments.get(i + 1..).unwrap_or(&[]));
        if path_segments.iter().any(|s| !is_safe_field_path(s)) {
          paths[idx].invalid = true;
        }
        let p = &mut paths[idx];
        p.complete = true;
        p.path = if upcoming_segments.is_empty() { current_path } else { dot(&current_path, &upcoming_segments) };
        return Ok(paths);
      } else {
        if i + 1 == path_segments.len() {
          paths[idx].complete = true;
        }
        paths[idx].path = current_path;
      }
    }
    i += 1;
  }

  Ok(paths)
}

pub struct FieldByPathArgs {
  pub config: Local,
  pub fields: Local,
  pub include_relationships: bool,
  pub localized_path: LocalizedPathArg,
  pub path: Local,
}

/// The `localizedPath` argument: a string built by the port, or the caller's value (any type).
pub enum LocalizedPathArg {
  Units(Units),
  Raw(Local),
}

pub struct FieldByPath {
  pub field: Val,
  pub localized_path: Units,
  pub path_has_localized: bool,
}

impl FieldByPath {
  pub fn to_js(&self) -> JsResult<Local> {
    call(
      &host()?.field_by_path_result,
      &[self.field.get(), string(&self.localized_path), js::boolean(self.path_has_localized)],
    )
  }
}

/// `getFieldByPath({ config, fields, includeRelationships, localizedPath, path })`
pub fn get_field_by_path(args: &FieldByPathArgs) -> JsResult<Option<FieldByPath>> {
  let h = host()?;
  let mut current_fields = args.fields;
  let mut current_field: Option<Local> = None;
  let mut segments: std::collections::VecDeque<Units> = split_incoming(args.path)?.into();
  // `localizedPath` is evaluated (truthiness, then ToString) in the first iteration, after the split.
  let mut raw_localized_path = match &args.localized_path {
    LocalizedPathArg::Raw(raw) => Some(*raw),
    LocalizedPathArg::Units(_) => None,
  };
  let mut localized_path = match &args.localized_path {
    LocalizedPathArg::Units(u) => u.clone(),
    LocalizedPathArg::Raw(_) => Units::new(),
  };
  let mut path_has_localized = false;

  while let Some(segment) = segments.pop_front() {
    // `${localizedPath ? `${localizedPath}.` : ''}${segment}`
    localized_path = match raw_localized_path.take() {
      Some(raw) if truthy(raw) => dot(&to_string(raw)?, &segment),
      Some(_) => segment.clone(),
      None if localized_path.is_empty() => segment.clone(),
      None => dot(&localized_path, &segment),
    };
    let field = call(&h.find_current, &[current_fields, string(&segment)])?;
    if !truthy(field) {
      return Ok(None);
    }

    if truthy(get_named(field, "localized")?) {
      path_has_localized = true;
      localized_path.extend(units(".<locale>"));
    }

    if in_op("flattenedFields", field)? {
      current_fields = get_named(field, "flattenedFields")?;
    }

    if truthy(args.config)
      && args.include_relationships
      && is_rel_or_upload(field)?
      && !is_array(get_named(field, "relationTo")?)?
    {
      let flattened = call(&h.find_collection_flattened_fields, &[args.config, field])?;
      if truthy(flattened) {
        current_fields = flattened;
      }
      if segments.len() == 1 && eq(&segments[0], "id") {
        return Ok(Some(FieldByPath { field: val(field)?, localized_path, path_has_localized }));
      }
    }

    if in_op("blocks", field)? && !segments.is_empty() {
      let block_slug = segments[0].clone();
      let block = call(&h.find_block, &[args.config, field, string(&block_slug)])?;
      if truthy(block) {
        segments.pop_front();
        localized_path = dot(&localized_path, &block_slug);
        if segments.is_empty() {
          return Ok(None);
        }
        let rest: Vec<Units> = segments.into_iter().collect();
        return get_field_by_path(&FieldByPathArgs {
          config: args.config,
          fields: get_named(block, "flattenedFields")?,
          include_relationships: args.include_relationships,
          localized_path: LocalizedPathArg::Units(localized_path),
          path: string(&join_dot(&rest)),
        });
      }
    }

    current_field = Some(field);
  }

  match current_field {
    Some(field) => Ok(Some(FieldByPath { field: val(field)?, localized_path, path_has_localized })),
    None => Ok(None),
  }
}
