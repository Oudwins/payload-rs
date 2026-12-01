//! The GraphQL byte lane's response writer (FUSE_CONTRACT.md section 13): a fused read's result
//! written as the body graphql-http sends for it, `JSON.stringify` of graphql-js's execution
//! result, for selections whose every field graphql-js completes without user code (default
//! resolvers, Payload's own renaming, group and relationship resolvers, built-in scalars,
//! Payload's `JSON` and `DateTime` scalars, enums). Anything graphql-js would report as an error (a
//! non-null field without a value, a value a scalar cannot serialize) is a bail: the request then
//! runs on graphql-js.
//!
//! The plan (`"gql"` in the request) is built once per document by @payloadcms/graphql
//! (`utilities/byteLane.ts`):
//!
//! ```jsonc
//! { "p": "{\"data\":{\"Posts\":", "s": "}}", "t": <type> }
//! // <type>:  ["!", <type>] | ["[", <type>] | "String" | "Int" | "Float" | "Boolean" | "ID"
//! //          | "JSON" | "DateTime" | ["enum", [value, name, ...]] | ["obj", [<entry>, ...]]
//! //          | ["u", [[slug, <type>], ...]]  a relationship's union: the type of `value.collection`
//! // <entry>: ["c", "\"key\":", "<value JSON>"]          a constant (`__typename`)
//! //          ["f", "\"key\":", "<source key>", <type>]  `source[key]` (default / renaming resolver)
//! //          ["g", "\"key\":", "<source key>", <type>]  `{ ...source[key], _id }` (group / named tab)
//! //          ["r", "\"key\":", "<source key>", site, hasMany, polymorphic, [slug, ...], <type>]
//! //                                                    a relationship / upload resolver (FUSE_CONTRACT.md section 14)
//! ```
//!
//! Relationship fields (section 14): Payload's resolver loads each id through the request's
//! dataloader with its own key (`depth: 0`, `overrideAccess: false`, the field's `draft` /
//! `fallbackLocale` arguments), level by level: the loads of one level form one batch, whose
//! nested finds run before the next level's resolvers run. [`write_response`] writes the response
//! with a hole per relationship, runs each level's batch like `batchAndLoadDocs` on the request's
//! `"gpop"` collections (crates/payload-fuse `populate`'s nested finds without population) and
//! fills the holes with the loaded documents completed for the selection.

use std::collections::HashMap;

use payload_engine::js::{JsVal, Obj, num_to_js_string, write_json_string};

use crate::after_read::{FieldAccess, ReadArgs, after_read_docs, obj_mut};
use crate::backend::{Bail, FuseResult, Population, ReadSession};
use crate::populate::{nested_access, nested_args, nested_join_access, nested_request};
use crate::write::write;

/// Deeper values bail (graphql-js has no limit, the exact path serves them).
const MAX_DEPTH: usize = 400;

pub struct Plan {
  prefix: String,
  suffix: String,
  root: Ty,
}

enum Ty {
  NonNull(Box<Ty>),
  List(Box<Ty>),
  String,
  Int,
  Float,
  Boolean,
  Id,
  Json,
  DateTime,
  /// `(value, name)` pairs of a `GraphQLEnumType` whose values are strings
  Enum(Vec<(String, String)>),
  Object(Vec<Entry>),
  /// a polymorphic relationship's union: the member type of each related collection, by slug
  /// (Payload's `resolveType` reads `value.collection`)
  Union(Vec<(String, Ty)>),
}

enum Entry {
  Const { key: String, value: String },
  Field { key: String, source: String, ty: Ty, group: bool },
  Rel { key: String, rel: Box<Rel> },
}

/// A relationship or upload field resolved by Payload's resolver (fieldToSchemaMap.ts).
struct Rel {
  /// `field.name`: the parent's key holding the ids
  name: String,
  /// the index of the field node's arguments in the request's `"grel"` sites
  site: usize,
  many: bool,
  poly: bool,
  /// the related collections GraphQL serves (`relationTo`'s GraphQL-enabled collections)
  slugs: Vec<String>,
  /// the field's output type
  ty: Ty,
}

fn bad() -> Bail {
  Bail::new("request:gql")
}

/// `value[index]` of an array, `undefined` otherwise.
fn at(value: &JsVal, index: usize) -> &JsVal {
  value.as_arr().and_then(|items| items.get(index)).unwrap_or(&EMPTY)
}

/// The plan of a request's `"gql"` value (`None` when absent).
pub fn decode(value: &JsVal) -> FuseResult<Option<Plan>> {
  if matches!(value, JsVal::Undefined | JsVal::Null) {
    return Ok(None);
  }
  let text = |key: &str| value.get(key).as_str().map(str::to_string).ok_or_else(bad);
  Ok(Some(Plan { prefix: text("p")?, suffix: text("s")?, root: decode_ty(value.get("t"), 0)? }))
}

fn decode_ty(value: &JsVal, depth: usize) -> FuseResult<Ty> {
  if depth > MAX_DEPTH {
    return Err(bad());
  }
  if let Some(name) = value.as_str() {
    return Ok(match name {
      "String" => Ty::String,
      "Int" => Ty::Int,
      "Float" => Ty::Float,
      "Boolean" => Ty::Boolean,
      "ID" => Ty::Id,
      "JSON" => Ty::Json,
      "DateTime" => Ty::DateTime,
      _ => return Err(bad()),
    });
  }
  let parts = value.as_arr().ok_or_else(bad)?;
  let (Some(kind), Some(of)) = (parts.first().and_then(JsVal::as_str), parts.get(1)) else { return Err(bad()) };
  Ok(match kind {
    "!" => Ty::NonNull(Box::new(decode_ty(of, depth + 1)?)),
    "[" => Ty::List(Box::new(decode_ty(of, depth + 1)?)),
    "enum" => {
      let items = of.as_arr().ok_or_else(bad)?;
      if items.len() % 2 != 0 {
        return Err(bad());
      }
      let text = |item: &JsVal| item.as_str().map(str::to_string).ok_or_else(bad);
      Ty::Enum(items.chunks(2).map(|pair| Ok((text(&pair[0])?, text(&pair[1])?))).collect::<FuseResult<_>>()?)
    }
    "obj" => Ty::Object(of.as_arr().ok_or_else(bad)?.iter().map(|entry| decode_entry(entry, depth + 1)).collect::<FuseResult<_>>()?),
    "u" => Ty::Union(
      of.as_arr()
        .ok_or_else(bad)?
        .iter()
        .map(|member| {
          let slug = at(member, 0).as_str().ok_or_else(bad)?.to_string();
          Ok((slug, decode_ty(at(member, 1), depth + 1)?))
        })
        .collect::<FuseResult<_>>()?,
    ),
    _ => return Err(bad()),
  })
}

fn decode_entry(value: &JsVal, depth: usize) -> FuseResult<Entry> {
  let parts = value.as_arr().ok_or_else(bad)?;
  let text = |index: usize| parts.get(index).and_then(JsVal::as_str).map(str::to_string).ok_or_else(bad);
  let flag = |index: usize| match parts.get(index) {
    Some(JsVal::Bool(b)) => Ok(*b),
    _ => Err(bad()),
  };
  Ok(match text(0)?.as_str() {
    "c" => Entry::Const { key: text(1)?, value: text(2)? },
    kind @ ("f" | "g") => Entry::Field {
      key: text(1)?,
      source: text(2)?,
      ty: decode_ty(parts.get(3).ok_or_else(bad)?, depth)?,
      group: kind == "g",
    },
    "r" => Entry::Rel {
      key: text(1)?,
      rel: Box::new(Rel {
        name: text(2)?,
        site: parts.get(3).and_then(JsVal::as_num).filter(|n| *n >= 0.0 && n.fract() == 0.0).ok_or_else(bad)? as usize,
        many: flag(4)?,
        poly: flag(5)?,
        slugs: parts
          .get(6)
          .and_then(JsVal::as_arr)
          .ok_or_else(bad)?
          .iter()
          .map(|slug| slug.as_str().map(str::to_string).ok_or_else(bad))
          .collect::<FuseResult<_>>()?,
        ty: decode_ty(parts.get(7).ok_or_else(bad)?, depth)?,
      }),
    },
    _ => return Err(bad()),
  })
}

/// The request's `"grel"`: what each relationship field's loads key on besides the id (its
/// arguments and the resolver's `context.req`, `createDataloaderCacheKey` in the resolver) and
/// what the nested finds read with.
///
/// The resolvers read the root resolver's isolated `req` (its own `locale`, `fallbackLocale`,
/// `transactionID`); the dataloader's nested finds run with the request the dataloader was made
/// for and change that one, so the keys never depend on the nested finds that ran before.
pub struct Loads {
  /// per relationship field node (`site`): `draft` (`Boolean(args.draft ?? req.query?.draft)`)
  /// and its `fallbackLocale` argument (JSON text; `None`: `req.fallbackLocale`)
  sites: Vec<(bool, Option<String>)>,
  /// the resolvers' `req.fallbackLocale` (JSON text)
  fallback: String,
  /// With localization: `sanitizeFallbackLocale` (at the request's locale) of each
  /// `fallbackLocale` a key can hold, by JSON text: what a nested find's `createPayloadRequest`
  /// sets `req.fallbackLocale` to and its `afterRead` reads. `None`: no localization (the nested
  /// finds leave the locales as they are).
  sanitized: Option<HashMap<String, String>>,
}

/// `"grel"`: `{ s: [[draft, fallbackText | null], ...], f: fallbackText, t: [[text, sanitized],
/// ...] | null }`
pub fn decode_loads(value: &JsVal) -> FuseResult<Option<Loads>> {
  if matches!(value, JsVal::Undefined | JsVal::Null) {
    return Ok(None);
  }
  let bad = || Bail::new("request:grel");
  let sites = value
    .get("s")
    .as_arr()
    .ok_or_else(bad)?
    .iter()
    .map(|site| {
      let draft = match at(site, 0) {
        JsVal::Bool(b) => *b,
        _ => return Err(bad()),
      };
      let fallback = match at(site, 1) {
        JsVal::Null => None,
        JsVal::Str(text) => Some(text.to_string()),
        _ => return Err(bad()),
      };
      Ok((draft, fallback))
    })
    .collect::<FuseResult<_>>()?;
  let sanitized = match value.get("t") {
    JsVal::Null | JsVal::Undefined => None,
    JsVal::Arr(pairs) => Some(
      pairs
        .iter()
        .map(|pair| match (at(pair, 0).as_str(), at(pair, 1).as_str()) {
          (Some(text), Some(sanitized)) => Ok((text.to_string(), sanitized.to_string())),
          _ => Err(bad()),
        })
        .collect::<FuseResult<_>>()?,
    ),
    _ => return Err(bad()),
  };
  Ok(Some(Loads { sites, fallback: value.get("f").as_str().ok_or_else(bad)?.to_string(), sanitized }))
}

/// What the relationship loads of a response need (absent: a relationship in the plan bails).
pub struct Relations<'a> {
  pub pop: &'a Population,
  pub loads: &'a Loads,
  /// the operation's read inputs: the nested finds' `locale`, `localization` and (without
  /// localization) `fallbackLocale`
  pub base: &'a ReadArgs<'a>,
  pub checked: &'a std::sync::Mutex<Vec<payload_fn_ir::FnId>>,
  pub session: &'a mut dyn ReadSession,
}

/// The response body: the plan's prefix, the root field's value completed like graphql-js, the
/// suffix. Canonical number and string formatting (`JSON.stringify`). When relationship loads
/// ran nested finds, the text is `#[fallback,...]\n` + body: the `fallbackLocale` of each nested
/// find's key (JSON), in the order they ran, whose `createPayloadRequest` JS replays on the
/// dataloader's request (src/fuse/graphqlRelations.ts; the body has no line break).
pub fn write_response(plan: &Plan, value: &JsVal, relations: Option<Relations<'_>>) -> FuseResult<String> {
  let mut walk = Walk { loader: relations.map(Loader::new), sites: Vec::new(), next_site: 0 };
  let mut root = Out { buf: String::with_capacity(256 + plan.prefix.len() + plan.suffix.len()), holes: Vec::new() };
  root.buf.push_str(&plan.prefix);
  complete(&plan.root, value, &mut root, 0, &mut walk)?;
  root.buf.push_str(&plan.suffix);
  if root.holes.is_empty() {
    return Ok(root.buf);
  }
  let mut filled: Vec<Option<Out>> = Vec::new();
  let mut level = 0usize;
  while !walk.sites.is_empty() {
    let sites = std::mem::take(&mut walk.sites);
    let loader = walk.loader.as_mut().ok_or_else(|| Bail::new("graphql:rel"))?;
    loader.dispatch(level)?;
    let resolved = sites.iter().map(|site| loader.resolve(site, level)).collect::<FuseResult<Vec<_>>>()?;
    // the next level's loads form the next batch
    loader.batch += 1;
    filled.resize_with(walk.next_site, || None);
    for (site, value) in sites.iter().zip(resolved) {
      let mut out = Out { buf: String::with_capacity(128), holes: Vec::new() };
      complete(&site.rel.ty, &value, &mut out, site.depth, &mut walk)?;
      filled[site.id] = Some(out);
    }
    level += 1;
  }
  filled.resize_with(walk.next_site, || None);
  let loader = walk.loader.as_ref().ok_or_else(|| Bail::new("graphql:rel"))?;
  if loader.is_order_unknown {
    return Err(Bail::new("graphql:rel:fallback-order"));
  }
  let mut body = String::with_capacity(root.buf.len() * 2 + 16);
  if !loader.nested.is_empty() {
    body.push_str("#[");
    body.push_str(&loader.nested.join(","));
    body.push_str("]\n");
  }
  assemble(&root, &mut filled, &mut body)?;
  Ok(body)
}

/// Text with holes: `(offset, site)`, where a relationship's completed value goes.
struct Out {
  buf: String,
  holes: Vec<(usize, usize)>,
}

fn assemble(out: &Out, filled: &mut [Option<Out>], dst: &mut String) -> FuseResult<()> {
  let mut from = 0;
  for &(offset, site) in &out.holes {
    dst.push_str(&out.buf[from..offset]);
    let child = filled.get_mut(site).and_then(Option::take).ok_or_else(|| Bail::new("graphql:rel:hole"))?;
    assemble(&child, filled, dst)?;
    from = offset;
  }
  dst.push_str(&out.buf[from..]);
  Ok(())
}

struct Walk<'p, 'r> {
  loader: Option<Loader<'r>>,
  /// the relationships of the level being written (their loads are the current batch's)
  sites: Vec<Site<'p>>,
  next_site: usize,
}

/// One relationship field on one parent, with its loads in the order its resolver made them.
struct Site<'r> {
  id: usize,
  rel: &'r Rel,
  /// the depth of the hole (`MAX_DEPTH`)
  depth: usize,
  loads: SiteLoads,
}

enum SiteLoads {
  One { key: usize, slug: String },
  /// hasMany: the loads that can find a document (`(key, fresh, slug)`; `fresh`: the load added
  /// the key to the batch, else it was a cache hit)
  Many(Vec<(usize, bool, String)>),
}

/// A dataloader key of a relationship load: the parts of `createDataloaderCacheKey` that vary
/// within one request (`locale` is the request's, `transactionID` `null`, `depth` /
/// `currentDepth` `0`, `overrideAccess` / `showHiddenFields` `false`, no `select`).
#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
  slug: String,
  id: IdKey,
  fallback: String,
  draft: bool,
}

#[derive(Clone, PartialEq, Eq, Hash)]
enum IdKey {
  Num(u64),
  Str(String),
}

enum Loaded {
  Pending,
  Missing,
  Doc(JsVal),
}

struct KeyEntry {
  key: Key,
  id: JsVal,
  batch: usize,
  value: Loaded,
  /// the sites of its batch that loaded it (each counted once) and the last one
  sites: usize,
  last_site: usize,
}

/// The request's dataloader as the relationship loads use it (`req.payloadDataLoader`, unused
/// before the operation) and the nested finds it ran.
struct Loader<'r> {
  inputs: Relations<'r>,
  index: HashMap<Key, usize>,
  entries: Vec<KeyEntry>,
  /// the batch new loads go to (the level of the relationships being written, from 0)
  batch: usize,
  /// the `fallbackLocale` of each nested find's key (JSON text), in the order they ran
  nested: Vec<String>,
  /// The last batch's nested finds left the dataloader's request with a `fallbackLocale` that
  /// depends on their order: past the first level, a batch's keys are in the order its parents'
  /// resolvers settled, which is not modelled.
  is_order_unknown: bool,
}

fn number_key(n: f64) -> u64 {
  // `JSON.stringify(-0)` is `0`
  if n == 0.0 { 0.0f64.to_bits() } else { n.to_bits() }
}

impl<'r> Loader<'r> {
  fn new(inputs: Relations<'r>) -> Self {
    Self { inputs, index: HashMap::new(), entries: Vec::new(), batch: 0, nested: Vec::new(), is_order_unknown: false }
  }

  /// `payloadDataLoader.load(createDataloaderCacheKey(...))` of `id` in `slug` by the resolver of
  /// site `site_id`: the key's index and whether this load added it to the batch (else a cache
  /// hit); `None`: an id `batchAndLoadDocs` never queries (`isValidID`), which resolves to `null`.
  fn load(&mut self, rel: &Rel, site_id: usize, slug: &str, id: &JsVal) -> FuseResult<Option<(usize, bool)>> {
    let related = self.inputs.pop.related.get(slug).ok_or_else(|| Bail::new("graphql:rel:related"))?;
    let id_key = match (id, related.number_id) {
      (JsVal::Undefined | JsVal::Null, _) => return Ok(None),
      (JsVal::Str(s), false) if s.is_empty() => return Ok(None),
      (JsVal::Num(n), true) if n.is_finite() => IdKey::Num(number_key(*n)),
      (JsVal::Str(s), false) => IdKey::Str(s.to_string()),
      _ => return Err(Bail::new("graphql:rel:id")),
    };
    let (draft, fallback) = self.inputs.loads.sites.get(rel.site).ok_or_else(|| Bail::new("request:grel"))?;
    let fallback = fallback.as_ref().unwrap_or(&self.inputs.loads.fallback).clone();
    let key = Key { slug: slug.to_string(), id: id_key, fallback, draft: *draft };
    if let Some(&index) = self.index.get(&key) {
      let entry = &mut self.entries[index];
      if entry.batch == self.batch && entry.last_site != site_id {
        entry.sites += 1;
        entry.last_site = site_id;
      }
      return Ok(Some((index, false)));
    }
    let index = self.entries.len();
    self.index.insert(key.clone(), index);
    self.entries.push(KeyEntry { key, id: id.clone(), batch: self.batch, value: Loaded::Pending, sites: 1, last_site: site_id });
    Ok(Some((index, true)))
  }

  /// `batchAndLoadDocs` of the current batch: its keys grouped by everything but the id (first
  /// appearance), one nested find per group, one after the other.
  fn dispatch(&mut self, level: usize) -> FuseResult<()> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for (index, entry) in self.entries.iter().enumerate() {
      if entry.batch != self.batch {
        continue;
      }
      match groups.iter_mut().find(|group| {
        let first = &self.entries[group[0]].key;
        first.slug == entry.key.slug && first.fallback == entry.key.fallback && first.draft == entry.key.draft
      }) {
        Some(group) => group.push(index),
        None => groups.push(vec![index]),
      }
    }
    let mut states = Vec::with_capacity(groups.len());
    for group in &groups {
      let docs = self.nested_find(group)?;
      let first = self.entries[group[0]].key.clone();
      let number_id = self.inputs.pop.related.get(&first.slug).is_some_and(|related| related.number_id);
      for doc in docs {
        let id = match (doc.get("id"), number_id) {
          (JsVal::Num(n), true) => IdKey::Num(number_key(*n)),
          (JsVal::Str(s), false) => IdKey::Str(s.to_string()),
          _ => return Err(Bail::new("graphql:rel:doc-id")),
        };
        if let Some(&index) = self.index.get(&Key { id, ..first.clone() }) {
          if group.contains(&index) {
            self.entries[index].value = Loaded::Doc(doc);
          }
        }
      }
      if let Some(sanitized) = &self.inputs.loads.sanitized {
        states.push(sanitized.get(&first.fallback).cloned().ok_or_else(|| Bail::new("graphql:rel:sanitize"))?);
      }
    }
    let batch = self.batch;
    for entry in self.entries.iter_mut().filter(|entry| entry.batch == batch) {
      if matches!(entry.value, Loaded::Pending) {
        entry.value = Loaded::Missing;
      }
    }
    // the nested finds' `createPayloadRequest` leaves the request's `fallbackLocale` at the last
    // one's: the first level's groups are in the order the walk loaded them
    if let Some(last) = states.last() {
      self.is_order_unknown = level > 0 && states.iter().any(|state| state != last);
    }
    Ok(())
  }

  /// One nested `payload.find({ collection, depth: 0, currentDepth: 0, overrideAccess: false,
  /// pagination: false, where: { id: { in } }, ... })` of a group: its documents after `afterRead`.
  fn nested_find(&mut self, group: &[usize]) -> FuseResult<Vec<JsVal>> {
    let first = self.entries[group[0]].key.clone();
    let ids: Vec<JsVal> = group.iter().map(|&index| self.entries[index].id.clone()).collect();
    let Relations { pop, base, checked, loads, session } = &mut self.inputs;
    let related = pop.related.get(&first.slug).ok_or_else(|| Bail::new("graphql:rel:related"))?;
    if first.draft && related.drafts {
      // a draft read (`queryDrafts`) without `overrideAccess`
      return Err(Bail::new("graphql:rel:draft"));
    }
    // `createPayloadRequest({ fallbackLocale, locale, req })`: `req.fallbackLocale` sanitized
    let sanitized = match &loads.sanitized {
      Some(table) => {
        let text = table.get(&first.fallback).ok_or_else(|| Bail::new("graphql:rel:sanitize"))?;
        Some(crate::json::parse(text).ok_or_else(|| Bail::new("request:grel"))?)
      }
      None => None,
    };
    let fallback = match &sanitized {
      Some(value) => crate::fallback_of(value)?,
      None => base.fallback.clone(),
    };
    let mut db_req = pop.req.clone();
    if let Some(value) = &sanitized {
      obj_mut(&mut db_req).ok_or_else(|| Bail::new("graphql:rel:req"))?.insert("fallbackLocale".to_string(), value.clone());
    }
    let db_args = nested_args(pop, &first.slug, related, &ids, first.draft, db_req);
    let req = match (&related.access, &related.field_access, related.join_access.is_empty()) {
      (None, None, true) => None,
      _ => {
        let req = pop.access_req.as_ref().ok_or_else(|| Bail::new("request:accessReq"))?;
        Some(loaded_request(nested_request(req, 0.0)?, sanitized.as_ref())?)
      }
    };
    let can_read = match (related.access, &req) {
      (Some(id), Some(req)) => nested_access(checked, id, &first.slug, related.access_result.as_deref(), req)?,
      // GraphQL's loads never override access
      _ => return Err(Bail::new("graphql:rel:access")),
    };
    if can_read {
      if let Some(req) = &req {
        for join in &related.join_access {
          nested_join_access(checked, join, req)?;
        }
      }
    }
    self.nested.push(first.fallback.clone());
    // `find` with read access `false` and `disableErrors`: no documents, no database call
    let mut docs = if can_read { session.populate_find(&db_args, related, &ids)? } else { Vec::new() };
    let field_access = match (&related.field_access, req) {
      (Some(functions), Some(req)) => Some(FieldAccess { functions, req, checked }),
      _ => None,
    };
    let args = ReadArgs {
      plan: &related.plan,
      field_access,
      locale: base.locale.clone(),
      fallback,
      localization: base.localization,
      flatten_locales: true,
      show_hidden: false,
      depth: 0.0,
      current_depth: 0.0,
    };
    if related.auth {
      for doc in docs.iter_mut() {
        crate::add_collection(doc, &related.plan.slug)?;
      }
    }
    // the nested find's collection `beforeRead` hook
    if let Some(parts) = &related.plan.legacy_file {
      for doc in docs.iter_mut() {
        crate::after_read::legacy_file_data(doc, parts)?;
      }
    }
    after_read_docs(&args, &mut docs, None, None, None)?;
    Ok(docs)
  }

  /// What a site's resolver returns once its loads settled: the document, `{ relationTo, value: {
  /// ...doc, collection } }` (polymorphic) or `null`; hasMany: the documents in the order their
  /// loads settled (the batch's fresh keys first, then the cache hits; no `null`s).
  fn resolve(&self, site: &Site<'_>, level: usize) -> FuseResult<JsVal> {
    let doc = |index: usize| match &self.entries[index].value {
      Loaded::Doc(doc) => Ok(Some(doc)),
      Loaded::Missing => Ok(None),
      Loaded::Pending => Err(Bail::new("graphql:rel:pending")),
    };
    let wrap = |doc: &JsVal, slug: &str| -> FuseResult<JsVal> {
      if !site.rel.poly {
        return Ok(doc.clone());
      }
      let mut value = doc.clone();
      obj_mut(&mut value).ok_or_else(|| Bail::new("graphql:rel:doc"))?.insert("collection".to_string(), JsVal::str(slug));
      let mut wrapper = Obj::new();
      wrapper.insert("relationTo".to_string(), JsVal::str(slug));
      wrapper.insert("value".to_string(), value);
      Ok(JsVal::obj(wrapper))
    };
    match &site.loads {
      SiteLoads::One { key, slug } => match doc(*key)? {
        Some(found) => wrap(found, slug),
        None => Ok(JsVal::Null),
      },
      SiteLoads::Many(loads) => {
        let mut found = Vec::with_capacity(loads.len());
        let mut is_uncertain = false;
        for (key, fresh, slug) in loads {
          if let Some(document) = doc(*key)? {
            let entry = &self.entries[*key];
            // past the first level, whether this site's load was the key's first in the batch
            // depends on the order its parents' resolvers settled
            is_uncertain |= level > 0 && entry.batch == self.batch && entry.sites > 1;
            found.push((*fresh, wrap(document, slug)?));
          }
        }
        if is_uncertain && found.len() > 1 {
          return Err(Bail::new("graphql:rel:order"));
        }
        let mut items: Vec<JsVal> = found.iter().filter(|(fresh, _)| *fresh).map(|(_, value)| value.clone()).collect();
        items.extend(found.into_iter().filter(|(fresh, _)| !*fresh).map(|(_, value)| value));
        Ok(JsVal::arr(items))
      }
    }
  }
}

/// `req` as a nested find's access functions see it: `req.transactionID` set from the key (`null`)
/// and `req.fallbackLocale` sanitized, where the snapshot holds them.
fn loaded_request(req: payload_fn_ir::Value, fallback: Option<&JsVal>) -> FuseResult<payload_fn_ir::Value> {
  use payload_fn_ir::Value;
  let Value::Object(props) = &req else { return Err(Bail::new("graphql:rel:req")) };
  let has_transaction = props.get("transactionID").is_some();
  let fallback = fallback.filter(|_| props.get("fallbackLocale").is_some());
  if !has_transaction && fallback.is_none() {
    return Ok(req);
  }
  let mut props = (**props).clone();
  if has_transaction {
    props.set(std::sync::Arc::from("transactionID"), Value::Null);
  }
  if let Some(fallback) = fallback {
    props.set(std::sync::Arc::from("fallbackLocale"), Value::from_js_val(fallback));
  }
  Ok(Value::Object(std::sync::Arc::new(props)))
}

/// A relationship field of `source`: its resolver's loads go to the current batch and its hole is
/// filled once they settled; a value the resolver returns without a load is written now.
fn relationship<'p>(rel: &'p Rel, source: &JsVal, out: &mut Out, depth: usize, walk: &mut Walk<'p, '_>) -> FuseResult<()> {
  let value = source.get(&rel.name);
  let id = walk.next_site;
  let allowed = |slug: &JsVal| match slug.as_str() {
    Some(slug) if rel.slugs.iter().any(|allowed| allowed == slug) => Ok(slug.to_string()),
    // a collection the union does not hold (graphql-js reports an error), or none
    _ => Err(Bail::new("graphql:rel:relationTo")),
  };
  let first_slug = || rel.slugs.first().cloned().ok_or_else(|| Bail::new("request:gql"));
  let loads = if rel.many {
    if !value.truthy() {
      return complete(&rel.ty, &JsVal::arr(Vec::new()), out, depth, walk);
    }
    let items = value.as_arr().ok_or_else(|| Bail::new("graphql:rel:many"))?;
    let loader = walk.loader.as_mut().ok_or_else(|| Bail::new("graphql:rel"))?;
    let mut loads = Vec::with_capacity(items.len());
    for item in items {
      let (slug, item_id) = if rel.poly {
        if item.as_obj().is_none() {
          return Err(Bail::new("graphql:rel:item"));
        }
        (allowed(item.get("relationTo"))?, item.get("value"))
      } else {
        (first_slug()?, item)
      };
      if let Some((key, fresh)) = loader.load(rel, id, &slug, item_id)? {
        loads.push((key, fresh, slug));
      }
    }
    SiteLoads::Many(loads)
  } else {
    // `if (id)`, a polymorphic value's `value`
    let item_id = if rel.poly { value.get("value") } else { value };
    if !item_id.truthy() {
      return complete(&rel.ty, &JsVal::Null, out, depth, walk);
    }
    let slug = if rel.poly { allowed(value.get("relationTo"))? } else { first_slug()? };
    let loader = walk.loader.as_mut().ok_or_else(|| Bail::new("graphql:rel"))?;
    match loader.load(rel, id, &slug, item_id)? {
      Some((key, _)) => SiteLoads::One { key, slug },
      None => return Err(Bail::new("graphql:rel:id")),
    }
  };
  walk.next_site += 1;
  out.holes.push((out.buf.len(), id));
  walk.sites.push(Site { id, rel, depth: depth + 1, loads });
  Ok(())
}

/// graphql-js `completeValue` of `value` (`undefined` for a missing key).
fn complete<'p>(ty: &'p Ty, value: &JsVal, out: &mut Out, depth: usize, walk: &mut Walk<'p, '_>) -> FuseResult<()> {
  if depth > MAX_DEPTH {
    return Err(Bail::new("graphql:deep"));
  }
  if let Ty::NonNull(inner) = ty {
    if matches!(value, JsVal::Undefined | JsVal::Null) {
      return Err(Bail::new("graphql:non-null"));
    }
    return complete(inner, value, out, depth + 1, walk);
  }
  if matches!(value, JsVal::Undefined | JsVal::Null) {
    out.buf.push_str("null");
    return Ok(());
  }
  if is_special(value) {
    // a date, ObjectId, bigint, raw leaf: graphql-js would see a class instance
    return Err(Bail::new("graphql:typed"));
  }
  let buf = &mut out.buf;
  match ty {
    Ty::NonNull(_) => unreachable!(),
    Ty::List(item) => {
      let items = value.as_arr().ok_or_else(|| Bail::new("graphql:list"))?;
      out.buf.push('[');
      for (index, entry) in items.iter().enumerate() {
        if index > 0 {
          out.buf.push(',');
        }
        complete(item, entry, out, depth + 1, walk)?;
      }
      out.buf.push(']');
    }
    Ty::Object(entries) => {
      if value.as_obj().is_none() {
        return Err(Bail::new("graphql:object"));
      }
      write_object(entries, value, out, depth, walk)?;
    }
    Ty::Union(members) => {
      // `resolveType(data)`: the type of `data.collection`
      let slug = value.get("collection").as_str().ok_or_else(|| Bail::new("graphql:union"))?;
      let (_, member) = members.iter().find(|(member, _)| member == slug).ok_or_else(|| Bail::new("graphql:union"))?;
      complete(member, value, out, depth + 1, walk)?;
    }
    Ty::String => match value {
      JsVal::Str(s) => write_json_string(s, buf),
      JsVal::Bool(b) => buf.push_str(if *b { "\"true\"" } else { "\"false\"" }),
      JsVal::Num(n) if n.is_finite() => {
        buf.push('"');
        buf.push_str(&num_to_js_string(*n));
        buf.push('"');
      }
      _ => return Err(Bail::new("graphql:String")),
    },
    Ty::Int => match value {
      JsVal::Num(n) if n.fract() == 0.0 && *n >= -2_147_483_648.0 && *n <= 2_147_483_647.0 => write(value, buf, 0)?,
      JsVal::Bool(b) => buf.push(if *b { '1' } else { '0' }),
      _ => return Err(Bail::new("graphql:Int")),
    },
    Ty::Float => match value {
      JsVal::Num(n) if n.is_finite() => write(value, buf, 0)?,
      JsVal::Bool(b) => buf.push(if *b { '1' } else { '0' }),
      _ => return Err(Bail::new("graphql:Float")),
    },
    Ty::Boolean => match value {
      JsVal::Bool(b) => buf.push_str(if *b { "true" } else { "false" }),
      JsVal::Num(n) if n.is_finite() => buf.push_str(if *n != 0.0 { "true" } else { "false" }),
      _ => return Err(Bail::new("graphql:Boolean")),
    },
    Ty::Id => match value {
      JsVal::Str(s) => write_json_string(s, buf),
      JsVal::Num(n) if n.is_finite() && n.fract() == 0.0 => {
        buf.push('"');
        buf.push_str(&num_to_js_string(*n));
        buf.push('"');
      }
      _ => return Err(Bail::new("graphql:ID")),
    },
    // `serialize` is the identity: `JSON.stringify` of the value
    Ty::Json => write(value, buf, depth)?,
    Ty::DateTime => match value.as_str() {
      Some(text) if is_iso_date_time(text) => write_json_string(text, buf),
      _ => return Err(Bail::new("graphql:DateTime")),
    },
    Ty::Enum(values) => {
      let text = value.as_str().ok_or_else(|| Bail::new("graphql:enum"))?;
      let (_, name) = values.iter().find(|(enum_value, _)| enum_value == text).ok_or_else(|| Bail::new("graphql:enum"))?;
      write_json_string(name, buf);
    }
  }
  Ok(())
}

fn write_object<'p>(entries: &'p [Entry], source: &JsVal, out: &mut Out, depth: usize, walk: &mut Walk<'p, '_>) -> FuseResult<()> {
  out.buf.push('{');
  for (index, entry) in entries.iter().enumerate() {
    if index > 0 {
      out.buf.push(',');
    }
    match entry {
      Entry::Const { key, value } => {
        out.buf.push_str(key);
        out.buf.push_str(value);
      }
      Entry::Field { key, source: name, ty, group } => {
        out.buf.push_str(key);
        let value = source.get(name);
        if *group {
          // `{ ...source[name], _id: source._id ?? source.id }`: an object whatever the value; the
          // group's fields read own keys of the value when it is a plain object (the plan has no
          // `_id` field and no integer-like key)
          if is_special(value) {
            return Err(Bail::new("graphql:typed"));
          }
          let Ty::Object(group_entries) = ty else { return Err(Bail::new("graphql:group")) };
          let spread = if value.as_obj().is_some() { value } else { &EMPTY };
          write_object(group_entries, spread, out, depth + 1, walk)?;
        } else {
          complete(ty, value, out, depth + 1, walk)?;
        }
      }
      Entry::Rel { key, rel } => {
        out.buf.push_str(key);
        relationship(rel, source, out, depth + 1, walk)?;
      }
    }
  }
  out.buf.push('}');
  Ok(())
}

static EMPTY: JsVal = JsVal::Undefined;

/// A value written by the core as something other than plain JSON data.
fn is_special(value: &JsVal) -> bool {
  matches!(value, JsVal::Fn(_))
    || (matches!(value, JsVal::Obj(props) if props.is_empty())
      && (value.typed().is_some() || value.bson().is_some() || value.as_host_object().is_some() || crate::write::is_raw_leaf(value)))
}

/// `DateTime.serialize` of a string (graphql-scalars: `validateDateTime`, then `new Date(value)`,
/// which `JSON.stringify` writes as its `toISOString()`) gives the string back exactly when it is
/// `YYYY-MM-DDTHH:MM:SS.sssZ` with a valid date and time; other forms bail.
fn is_iso_date_time(text: &str) -> bool {
  let b = text.as_bytes();
  if b.len() != 24 {
    return false;
  }
  let digits = |range: std::ops::Range<usize>| -> Option<u32> {
    b[range].iter().try_fold(0u32, |acc, c| c.is_ascii_digit().then(|| acc * 10 + u32::from(c - b'0')))
  };
  let separators = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':'), (19, b'.'), (23, b'Z')];
  if separators.iter().any(|(at, c)| b[*at] != *c) {
    return false;
  }
  let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second), Some(_)) =
    (digits(0..4), digits(5..7), digits(8..10), digits(11..13), digits(14..16), digits(17..19), digits(20..23))
  else {
    return false;
  };
  let is_leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
  let days = match month {
    1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
    4 | 6 | 9 | 11 => 30,
    2 if is_leap => 29,
    2 => 28,
    _ => return false,
  };
  (1..=days).contains(&day) && hour < 24 && minute < 60 && second < 60
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn iso_date_times() {
    assert!(is_iso_date_time("2024-02-29T23:59:59.999Z"));
    assert!(is_iso_date_time("0000-01-01T00:00:00.000Z"));
    assert!(!is_iso_date_time("2023-02-29T00:00:00.000Z"));
    assert!(!is_iso_date_time("2024-01-01T00:00:60.000Z"));
    assert!(!is_iso_date_time("2024-01-01T00:00:00Z"));
    assert!(!is_iso_date_time("2024-01-01T00:00:00.000+00:00"));
    assert!(!is_iso_date_time("2024-13-01T00:00:00.000Z"));
    assert!(!is_iso_date_time("2024-01-01t00:00:00.000Z"));
  }
}
