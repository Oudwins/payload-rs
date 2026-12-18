//! JS helpers the live query port calls, installed by the binding's `init`
//! (`test/__rs/core-query/glue.ts` defines them), and the JS-semantic operations built on them.
//!
//! A helper is either a Payload function the TS calls at that point (`getEntityPermissions`,
//! `executeAccess`, `isolateObjectProperty`, `isNestedRelationshipQuery`,
//! `deepCopyObjectSimple`, `QueryError`, ...) or a TS expression copied verbatim (destructuring
//! patterns with their defaults, `for...in` / `for...of` loops, `fields.find(...)`, spreads,
//! object literals), so property reads, iterator protocol steps, `this` values and V8 error
//! messages are the ones the TS produces. Control flow, awaits and task structure stay in Rust.
//!
//! Operations that are not observable on the values they apply to (reads of plain config data,
//! loops over ordinary objects and arrays, `Array.isArray` of a real array, comparisons of
//! primitives) run natively instead, with the helper as the fallback for every other value.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use payload_core_runtime::host as rt;
use payload_core_runtime::js::{self, JsResult, Local, Persist, Thrown, Type, Val};

macro_rules! query_host {
  ($($field:ident => $js:literal),* $(,)?) => {
    pub struct QueryHost {
      $(pub $field: Persist,)*
    }

    /// Installs the helper object (`init(host)` of the binding).
    pub fn install(obj: Local) -> JsResult<()> {
      let f = |name: &str| -> JsResult<Persist> {
        let v = js::get_named(obj, name)?;
        if js::type_of(v) == Type::Undefined {
          return Err(js::engine_error(&format!("core query host helper `{name}` is missing")));
        }
        Persist::new(v)
      };
      let host = QueryHost { $($field: f($js)?,)* };
      HOST.with(|h| *h.borrow_mut() = Some(Rc::new(host)));
      Ok(())
    }
  };
}

query_host! {
  done => "DONE",
  promise_all => "promiseAll",
  array_mark => "ARRAY",
  array_prototype => "arrayPrototype",
  iterator_symbol => "iteratorSymbol",
  for_in => "forIn",
  for_in_loop => "forInLoop",
  array_or_for_in => "arrayOrForIn",
  for_of => "forOf",
  next => "next",
  is_array => "isArray",
  in_op => "inOp",
  str => "str",
  object_entries => "objectEntries",
  push_path => "pushPath",
  greater_than_zero => "greaterThanZero",
  new_query_error => "newQueryError",
  new_api_error => "newAPIError",
  default_policies => "defaultPolicies",
  validate_query_paths_args => "validateQueryPathsArgs",
  validate_search_param_args => "validateSearchParamArgs",
  validate_sort_query_args => "validateSortQueryArgs",
  sanitize_join_query_args => "sanitizeJoinQueryArgs",
  get_localized_paths_args => "getLocalizedPathsArgs",
  get_field_by_path_args => "getFieldByPathArgs",
  sanitize_where_query_args => "sanitizeWhereQueryArgs",
  prefix_where_paths_args => "prefixWherePathsArgs",
  slug_of => "slugOf",
  collection_config_of => "collectionConfigOf",
  await_global_permissions => "awaitGlobalPermissions",
  await_collection_permissions => "awaitCollectionPermissions",
  await_execute_access => "awaitExecuteAccess",
  is_nested_relationship_query => "isNestedRelationshipQuery",
  some_nested => "someNested",
  has_where_access_result => "hasWhereAccessResult",
  deep_copy_object_simple => "deepCopyObjectSimple",
  find_fields_to_search => "findFieldsToSearch",
  find_in_block => "findInBlock",
  find_current => "findCurrent",
  find_collection_flattened_fields => "findCollectionFlattenedFields",
  find_block => "findBlock",
  blocks_of => "blocksOf",
  includes => "includes",
  relation_to_field => "relationToField",
  id_field => "idField",
  text_field => "textField",
  strip_locale_with => "stripLocaleWith",
  slice_locale => "sliceLocale",
  scoped_and => "scopedAnd",
  append_and => "appendAnd",
  prefix_map => "prefixMap",
  nested_where => "nestedWhere",
  exists_true => "existsTrue",
  split_path => "splitPath",
  sort_path => "sortPath",
  sort_fields_of => "sortFieldsOf",
  joins_of => "joinsOf",
  polymorphic_joins_of => "polymorphicJoinsOf",
  join_collections_of => "joinCollectionsOf",
  is_polymorphic_join => "isPolymorphicJoin",
  join_sort => "joinSort",
  and_of => "andOf",
  path_to_query => "pathToQuery",
  field_by_path_result => "fieldByPathResult",
  join_path_of => "joinPathOf",
  replace_dunder => "replaceDunder",
}

thread_local! {
  static HOST: RefCell<Option<Rc<QueryHost>>> = const { RefCell::new(None) };
}

pub fn host() -> JsResult<Rc<QueryHost>> {
  HOST
    .with(|h| h.borrow().clone())
    .ok_or_else(|| js::engine_error("core query binding not initialized"))
}

/// Calls a helper (`this` undefined).
pub fn call(f: &Persist, args: &[Local]) -> JsResult<Local> {
  js::call_unguarded(f.get(), js::undefined(), args)
}

pub fn val(v: Local) -> JsResult<Val> {
  Val::from_local(v)
}

// ---------------------------------------------------------------------------------------------
// property operations (JS semantics: TypeErrors for nullish receivers, strict-mode writes)

/// `o[k]`
pub fn get(o: Local, k: Local) -> JsResult<Local> {
  rt::get(o, k)
}

/// `o.name`
pub fn get_named(o: Local, name: &str) -> JsResult<Local> {
  rt::get_named(o, name)
}

/// `o?.name`
pub fn get_optional(o: Local, name: &str) -> JsResult<Local> {
  rt::get_optional(o, js::key(name))
}

/// `o[k] = v` (strict mode)
pub fn set(o: Local, k: Local, v: Local) -> JsResult<()> {
  rt::set(o, k, v)
}

pub fn set_named(o: Local, name: &str, v: Local) -> JsResult<()> {
  rt::set(o, js::key(name), v)
}

/// `delete o[k]` (strict mode)
pub fn del(o: Local, k: Local) -> JsResult<()> {
  rt::del(o, k)
}

/// `key in obj` (TypeError for primitives).
pub fn in_op(key: &str, obj: Local) -> JsResult<bool> {
  if js::type_of(obj).is_object_like() {
    return js::has_property(obj, js::key(key));
  }
  Ok(js::truthy(call(&host()?.in_op, &[js::key(key), obj])?))
}

/// `Array.isArray(v)` (true for proxies of arrays, unlike `napi_is_array`, so only a `true` of
/// `napi_is_array` is final).
pub fn is_array(v: Local) -> JsResult<bool> {
  if !js::type_of(v).is_object_like() {
    return Ok(false);
  }
  if js::is_array(v) {
    return Ok(true);
  }
  Ok(js::truthy(call(&host()?.is_array, &[v])?))
}

/// `Array.isArray(v)` followed directly (nothing observable in between) by `for (const k in v)`
/// when it is false: `None` for an array, else the loop.
pub fn array_or_for_in(v: Local) -> JsResult<Option<Loop>> {
  if !js::type_of(v).is_object_like() {
    return Loop::for_in(v).map(Some);
  }
  if js::is_array(v) {
    return Ok(None);
  }
  let h = host()?;
  let r = call(&h.array_or_for_in, &[v])?;
  if js::strict_equals(r, h.array_mark.get()) {
    return Ok(None);
  }
  Loop::from_for_in(v, r).map(Some)
}

pub fn truthy(v: Local) -> bool {
  js::truthy(v)
}

/// `typeof v === 'object'` (true for `null`).
pub fn is_typeof_object(v: Local) -> bool {
  js::type_of(v).is_typeof_object()
}

pub fn is_string(v: Local) -> bool {
  js::type_of(v) == Type::String
}

/// `v === 'literal'` (an ASCII literal): one napi call. The UTF-8 copy gets room for the literal
/// and one more character of any width, so a longer string never copies as the literal; a
/// non-string is `napi_string_expected`.
pub fn str_eq(v: Local, lit: &str) -> bool {
  let mut buf = [0u8; 32];
  if !lit.is_ascii() || lit.len() + 5 > buf.len() {
    return js::get_string_utf16(v).is_some_and(|u| eq(&u, lit));
  }
  let mut len = 0usize;
  let status = unsafe {
    napi::sys::napi_get_value_string_utf8(js::env(), v.0, buf.as_mut_ptr().cast(), lit.len() + 5, &mut len)
  };
  status == napi::sys::Status::napi_ok && &buf[..len] == lit.as_bytes()
}

/// `v === false`
pub fn is_false(v: Local) -> bool {
  js::type_of(v) == Type::Boolean && !js::get_bool(v)
}

/// `v === true`
pub fn is_true(v: Local) -> bool {
  js::type_of(v) == Type::Boolean && js::get_bool(v)
}

/// `` `${v}` `` (ToString, as template literals do).
pub fn to_string(v: Local) -> JsResult<Units> {
  if let Some(u) = units_of(v) {
    return Ok(u);
  }
  let s = call(&host()?.str, &[v])?;
  Ok(units_of(s).unwrap_or_default())
}

/// `errors.push({ path })`
pub fn push_path(errors: Local, path: &[u16]) -> JsResult<()> {
  call(&host()?.push_path, &[errors, string(path)]).map(|_| ())
}

/// `errors.length > 0`
pub fn has_errors(errors: Local) -> JsResult<bool> {
  let length = get_named(errors, "length")?;
  if js::type_of(length) == Type::Number {
    return Ok(js::get_f64(length) > 0.0);
  }
  Ok(js::truthy(call(&host()?.greater_than_zero, &[length])?))
}

/// `isNestedRelationshipQuery(value)`: false without any observable step for primitives and real
/// arrays; any other object goes to the payload function (proxy-aware `Array.isArray`, then
/// `Object.getPrototypeOf`).
pub fn is_nested_relationship_query(value: Local) -> JsResult<bool> {
  if js::type_of(value) != Type::Object || js::is_array(value) {
    return Ok(false);
  }
  Ok(js::truthy(call(&host()?.is_nested_relationship_query, &[value])?))
}

/// `fieldAffectsData(field)`: `'name' in field && !(field.type === 'ui')`
pub fn field_affects_data(field: Local) -> JsResult<bool> {
  Ok(rt::has(field, js::key("name"))? && !str_eq(get_named(field, "type")?, "ui"))
}

/// `fieldShouldBeLocalized({ field, parentIsLocalized })`:
/// `Boolean('localized' in field && field.localized && !parentIsLocalized)`
pub fn field_should_be_localized(field: Local, parent_is_localized: Local) -> JsResult<bool> {
  Ok(rt::has(field, js::key("localized"))? && truthy(get_named(field, "localized")?) && !truthy(parent_is_localized))
}

/// `new QueryError(errors)` (the payload class; `data` is `errors` itself).
pub fn query_error(errors: Local) -> JsResult<Thrown> {
  Ok(Thrown(val(call(&host()?.new_query_error, &[errors])?)?))
}

/// `new APIError(message)`
pub fn api_error(message: &str) -> JsResult<Thrown> {
  Ok(Thrown(val(call(&host()?.new_api_error, &[js::string(message)])?)?))
}

/// `Promise.all(promises)` over a fresh array of the task promises (built by the helper's rest
/// parameter).
pub fn promise_all(promises: &[Val]) -> JsResult<Local> {
  let args: Vec<Local> = promises.iter().map(Val::get).collect();
  call(&host()?.promise_all, &args)
}

// ---------------------------------------------------------------------------------------------
// iteration

/// A `for (const k in o)` / `for (const x of v)` loop. Survives awaits of the loop body.
///
/// - Generator: a host generator that contains the loop itself, so key snapshots, deletion
///   checks, the iterator protocol and error messages are V8's.
/// - Keys: `for...in` over an object without proxies on its prototype chain. Collecting its keys
///   is not observable, so the host collects them up front (as V8 does when the loop starts), and
///   each step does what V8's `ForInFilter` does: skip a key the object no longer has
///   ([[HasProperty]], which nothing on such a chain observes unless it is changed meanwhile, when
///   V8 filters too).
/// - Array: `for...of` over a real array (no proxy) with `Array.prototype` as its prototype and no
///   own `Symbol.iterator`: the array iterator's steps, `index < array.length` then `array[index]`.
pub struct Loop(LoopKind);

enum LoopKind {
  Generator(Val),
  Keys { object: Val, keys: Val, index: Cell<u32> },
  Array { array: Val, index: Cell<u32>, done: Cell<bool> },
}

impl Loop {
  /// `for (const key in o)`
  pub fn for_in(o: Local) -> JsResult<Loop> {
    let h = host()?;
    if js::type_of(o).is_object_like() {
      let r = call(&h.for_in_loop, &[o])?;
      return Loop::from_for_in(o, r);
    }
    Ok(Loop(LoopKind::Generator(val(call(&h.for_in, &[o])?)?)))
  }

  /// The loop of a `forInLoop` result: the keys, or the generator.
  fn from_for_in(o: Local, r: Local) -> JsResult<Loop> {
    if js::is_array(r) {
      return Ok(Loop(LoopKind::Keys { object: val(o)?, keys: val(r)?, index: Cell::new(0) }));
    }
    Ok(Loop(LoopKind::Generator(val(r)?)))
  }

  /// `for (const item of v)`
  pub fn for_of(v: Local) -> JsResult<Loop> {
    let h = host()?;
    if js::is_array(v) && is_plain_array(&h, v)? {
      return Ok(Loop(LoopKind::Array { array: val(v)?, index: Cell::new(0), done: Cell::new(false) }));
    }
    Ok(Loop(LoopKind::Generator(val(call(&h.for_of, &[v])?)?)))
  }

  /// A loop generator built by a site-specific helper (same expression text as the TS loop).
  pub fn from_helper(f: &Persist, args: &[Local]) -> JsResult<Loop> {
    Ok(Loop(LoopKind::Generator(val(call(f, args)?)?)))
  }

  /// The next item, or `None` when the loop is done.
  pub fn next(&self) -> JsResult<Option<Local>> {
    match &self.0 {
      LoopKind::Generator(generator) => {
        let h = host()?;
        let item = call(&h.next, &[generator.get()])?;
        Ok((!js::strict_equals(item, h.done.get())).then_some(item))
      }
      LoopKind::Keys { object, keys, index } => {
        let keys = keys.get();
        let length = js::array_length(keys);
        while index.get() < length {
          let key = js::get_element(keys, index.get())?;
          index.set(index.get() + 1);
          if js::has_property(object.get(), key)? {
            return Ok(Some(key));
          }
        }
        Ok(None)
      }
      LoopKind::Array { array, index, done } => {
        let array = array.get();
        if done.get() || index.get() >= js::array_length(array) {
          done.set(true);
          return Ok(None);
        }
        let item = js::get_element(array, index.get())?;
        index.set(index.get() + 1);
        Ok(Some(item))
      }
    }
  }
}

/// A real array (`napi_is_array`, so no proxy) whose iteration is the intrinsic array iterator's:
/// prototype `Array.prototype` and no own `Symbol.iterator` (both checks unobservable on it).
fn is_plain_array(h: &QueryHost, v: Local) -> JsResult<bool> {
  let env = js::env();
  let mut proto = std::ptr::null_mut();
  js::check(unsafe { napi::sys::napi_get_prototype(env, v.0, &mut proto) })?;
  if !js::strict_equals(Local(proto), h.array_prototype.get()) {
    return Ok(false);
  }
  let mut own = false;
  js::check(unsafe { napi::sys::napi_has_own_property(env, v.0, h.iterator_symbol.get().0, &mut own) })?;
  Ok(!own)
}

// ---------------------------------------------------------------------------------------------
// strings: JS strings as UTF-16 code units (lone surrogates kept)

pub type Units = Vec<u16>;

pub fn units(s: &str) -> Units {
  s.encode_utf16().collect()
}

pub fn eq(u: &[u16], lit: &str) -> bool {
  u.iter().copied().eq(lit.encode_utf16())
}

/// The JS string with these code units.
pub fn string(u: &[u16]) -> Local {
  js::property_key_utf16(u)
}

/// Code units of a JS string value (`None` for non-strings): one napi call for short strings.
pub fn units_of(v: Local) -> Option<Units> {
  let mut buf = [0u16; 64];
  let mut len = 0usize;
  let status =
    unsafe { napi::sys::napi_get_value_string_utf16(js::env(), v.0, buf.as_mut_ptr(), buf.len(), &mut len) };
  if status != napi::sys::Status::napi_ok {
    return None;
  }
  if len < buf.len() - 1 {
    return Some(buf[..len].to_vec());
  }
  js::get_string_utf16(v)
}

/// `s.split('.')`
pub fn split_dot(s: &[u16]) -> Vec<Units> {
  s.split(|u| *u == u16::from(b'.')).map(<[u16]>::to_vec).collect()
}

/// `parts.join('.')`
pub fn join_dot(parts: &[Units]) -> Units {
  let mut out = Units::new();
  for (i, p) in parts.iter().enumerate() {
    if i > 0 {
      out.push(u16::from(b'.'));
    }
    out.extend_from_slice(p);
  }
  out
}

/// `` `${a}.${b}` `` for strings.
pub fn dot(a: &[u16], b: &[u16]) -> Units {
  let mut out = a.to_vec();
  out.push(u16::from(b'.'));
  out.extend_from_slice(b);
  out
}

/// `s.replace(/<from>/g, to)` for a literal pattern (left to right, non-overlapping).
pub fn replace_all(s: &[u16], from: &str, to: &str) -> Units {
  let from = units(from);
  let to = units(to);
  let mut out = Units::new();
  let mut i = 0;
  while i < s.len() {
    if s[i..].starts_with(&from) {
      out.extend_from_slice(&to);
      i += from.len();
    } else {
      out.push(s[i]);
      i += 1;
    }
  }
  out
}

/// `s.replace('<from>', to)` (first occurrence).
pub fn replace_first(s: &[u16], from: &str, to: &str) -> Units {
  let from = units(from);
  match s.windows(from.len().max(1)).position(|w| w == from.as_slice()) {
    Some(i) if !from.is_empty() => {
      let mut out = s[..i].to_vec();
      out.extend(units(to));
      out.extend_from_slice(&s[i + from.len()..]);
      out
    }
    _ if from.is_empty() => {
      let mut out = units(to);
      out.extend_from_slice(s);
      out
    }
    _ => s.to_vec(),
  }
}

/// `['and', 'or'].includes(key.toLowerCase())`. No non-ASCII code point lowercases to an ASCII
/// letter of these words, so an ASCII case-insensitive comparison is exact.
pub fn is_and_or(key: &[u16]) -> bool {
  let lower: Vec<u16> = key
    .iter()
    .map(|u| if (u16::from(b'A')..=u16::from(b'Z')).contains(u) { u + 32 } else { *u })
    .collect();
  eq(&lower, "and") || eq(&lower, "or")
}

/// `SAFE_FIELD_PATH_REGEX.test(path)` (`/^\w+(?:\.\w+)*$/`, ASCII `\w`).
pub fn is_safe_field_path(path: &[u16]) -> bool {
  let word = |u: &u16| *u < 128 && ((*u as u8).is_ascii_alphanumeric() || *u == u16::from(b'_'));
  !path.is_empty() && path.split(|u| *u == u16::from(b'.')).all(|seg| !seg.is_empty() && seg.iter().all(word))
}
