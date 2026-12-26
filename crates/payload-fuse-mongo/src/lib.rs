//! The MongoDB backend of the fused read lanes (packages/engine-rs/FUSE_CONTRACT.md section 8): a
//! fused `find` / `findByID` / `count` runs the reads the driver lane would run for
//! `payload.db.find` / `findOne` / `count` (MONGO_DRIVER_CONTRACT.md: the commands
//! mongoose-paginate-v2 / mongoose would send, on the Rust `mongodb` client), the driver crate's
//! read `transform`, and the fused operation's `afterRead` (crates/payload-fuse), and writes the
//! operation's result JSON, without JS in between.
//!
//! The commands arrive built (js-bson): the TS side (packages/engine-rs/src/fuse/mongo.ts) builds
//! them like the driver lane, from upstream's query planning and the casting mongoose would
//! apply. [`run`] does the I/O on the driver runtime, then hands the documents to the fused core.

use std::sync::{Arc, Mutex};

use payload_engine::js::{JsVal, Obj as JsObj};
use payload_fuse::plan::{CollectionPlan, Field, Kind};
use payload_fuse::{Bail, FuseResult, FusedBackend, Job, RawLeaves, ReadSession, Related};
use payload_mongo_driver::client::{DriverClient, client, plan};
use payload_mongo_driver::mongodb::{self, ClientSession, Collection};
use payload_mongo_driver::mongodb::bson::oid::ObjectId;
use payload_mongo_driver::mongodb::bson::{Bson, Document, RawDocument, RawDocumentBuf};
use payload_mongo_driver::mongodb::options::{CountOptions, EstimatedDocumentCountOptions, FindOneOptions, FindOptions};
use payload_mongo_driver::transform::{Plan, ReadShape, transform_read};
use payload_mongo_driver::value::{V, decode_array, decode_document};
use payload_mongo_driver::{CountSpec, FindSpec, Flags, LaneError, read_args};

/// The reads of one fused call (js-bson): the driver lane's `ReadArgs` (`collection`,
/// `database`, `find`, `count`, `allowAdditionalKeys`) plus `op` (`find` | `findOne` | `count`),
/// for `find` the inputs of mongoose-paginate-v2's result `meta`: `{ pagination, limit, page }`
/// (its local `pagination`, `limit` and `page` after option parsing), and the relationship
/// sub-queries `buildQuery` runs first (`subqueries`, [`SubQuery`]).
pub struct MongoReads {
  database: Option<String>,
  collection: String,
  op: ReadOp,
  find: Option<FindSpec>,
  count: CountSpec,
  flags: Flags,
  subqueries: Vec<SubQuery>,
  /// `findOne` / `find` of a collection with joins: db-mongodb's `aggregatePaginate` pipeline
  /// (`$match`, `$sort`, `$skip`, `$limit`, the join stages, `$project`), sent without options
  /// (`Model.aggregate(pipeline, { collation: undefined, session })`) instead of `find`; a `find`
  /// runs it beside its count and returns `aggregatePaginate`'s result meta.
  pipeline: Option<Vec<Document>>,
  /// `queryDrafts`' documents (`versions`): version documents, each made the document of its
  /// `version` (`doc.version ?? {}` with `id = doc.parent`) after the versions plan's transform.
  versions: bool,
  /// A `find` whose first document is the read's result (`docs[0]`: findByID's draft reads).
  one: bool,
  /// findByID's draft reads after an empty first one ([`OrElse`]).
  or_else: Option<Box<OrElse>>,
}

/// findByID with `draft` on a collection with drafts, after its latest-version read found nothing:
/// `exists` (`queryDrafts` of any latest version of the id; one found leaves no document) and,
/// when it finds nothing, `find_one` (the document's `findOne`), each with its transform plan.
struct OrElse {
  exists: MongoReads,
  find_one: MongoReads,
  find_one_plan: u32,
}

/// A relationship path's sub-query (db-mongodb `buildSearchParam`, one hop):
/// `SubModel.find(subQuery).lean().select({ _id: true })` on `collection` with the cast `filter`
/// and mongoose's `projection`; its documents' `_id`s (ObjectIds) become the `$in` array at
/// `path` (keys and array indices) of the count's and the find's filters, which hold an empty
/// array there.
struct SubQuery {
  collection: String,
  filter: Document,
  projection: Option<Document>,
  path: Vec<String>,
}

fn sub_queries(doc: &Document) -> Result<Vec<SubQuery>, LaneError> {
  let bad = || LaneError::Bail("subqueries");
  let items = match doc.get("subqueries") {
    None | Some(Bson::Null) => return Ok(Vec::new()),
    Some(Bson::Array(items)) => items,
    Some(_) => return Err(bad()),
  };
  items
    .iter()
    .map(|item| {
      let Bson::Document(item) = item else { return Err(bad()) };
      let path = item.get_array("path").map_err(|_| bad())?;
      Ok(SubQuery {
        collection: item.get_str("collection").map_err(|_| bad())?.to_string(),
        filter: item.get_document("filter").map_err(|_| bad())?.clone(),
        projection: match item.get("projection") {
          None | Some(Bson::Null) => None,
          Some(Bson::Document(projection)) => Some(projection.clone()),
          Some(_) => return Err(bad()),
        },
        path: path.iter().map(|key| key.as_str().map(str::to_string).ok_or_else(bad)).collect::<Result<_, _>>()?,
      })
    })
    .collect()
}

/// Puts `ids` at `path` of `filter`, where the TS side left an empty array.
fn set_ids(filter: &mut Document, path: &[String], ids: &[Bson]) -> Result<(), LaneError> {
  let bad = || LaneError::Bail("subquery path");
  let (last, parents) = path.split_last().ok_or_else(bad)?;
  let mut slot = filter.get_mut(&parents.first().ok_or_else(bad)?[..]).ok_or_else(bad)?;
  for key in &parents[1..] {
    slot = match slot {
      Bson::Document(doc) => doc.get_mut(&key[..]).ok_or_else(bad)?,
      Bson::Array(items) => items.get_mut(key.parse::<usize>().map_err(|_| bad())?).ok_or_else(bad)?,
      _ => return Err(bad()),
    };
  }
  match slot {
    Bson::Document(doc) => match doc.get_mut(&last[..]) {
      Some(Bson::Array(items)) if items.is_empty() => {
        items.extend_from_slice(ids);
        Ok(())
      }
      _ => Err(bad()),
    },
    _ => Err(bad()),
  }
}

#[derive(Clone, Copy)]
enum ReadOp {
  Find { pagination: bool, limit: f64, page: f64 },
  FindOne,
  Count,
}

impl MongoReads {
  /// Whether [`find_stored`] reads whole stored documents (a `find` without a projection).
  pub fn reads_whole_document(&self) -> bool {
    self.pipeline.is_none() && self.find.as_ref().is_some_and(|find| find.projection.as_ref().is_none_or(Document::is_empty))
  }

  pub fn decode(bytes: &[u8]) -> Result<Self, LaneError> {
    let args = read_args(bytes)?;
    let doc = Document::from_reader(bytes).map_err(|_| LaneError::Bail("args"))?;
    let number = |value: Option<&Bson>| match value {
      Some(Bson::Int32(n)) => Some(*n as f64),
      Some(Bson::Int64(n)) => Some(*n as f64),
      Some(Bson::Double(n)) => Some(*n),
      _ => None,
    };
    let op = match doc.get_str("op") {
      Ok("find") => {
        let meta = doc.get_document("meta").map_err(|_| LaneError::Bail("meta"))?;
        ReadOp::Find {
          pagination: meta.get_bool("pagination").map_err(|_| LaneError::Bail("meta"))?,
          limit: number(meta.get("limit")).ok_or(LaneError::Bail("meta"))?,
          page: number(meta.get("page")).ok_or(LaneError::Bail("meta"))?,
        }
      }
      Ok("findOne") => ReadOp::FindOne,
      Ok("count") => ReadOp::Count,
      _ => return Err(LaneError::Bail("op")),
    };
    let or_else = match doc.get("orElse") {
      None | Some(Bson::Null) => None,
      Some(Bson::Document(or_else)) => {
        let nested = |key: &str| -> Result<(MongoReads, u32), LaneError> {
          let reads = or_else.get_document(key).map_err(|_| LaneError::Bail("orElse"))?;
          let plan = number(reads.get("plan")).filter(|n| *n >= 0.0 && n.fract() == 0.0).ok_or(LaneError::Bail("orElse"))?;
          let mut bytes = Vec::new();
          reads.to_writer(&mut bytes).map_err(|_| LaneError::Bail("orElse"))?;
          Ok((MongoReads::decode(&bytes)?, plan as u32))
        };
        let (exists, _) = nested("exists")?;
        let (find_one, find_one_plan) = nested("findOne")?;
        Some(Box::new(OrElse { exists, find_one, find_one_plan }))
      }
      Some(_) => return Err(LaneError::Bail("orElse")),
    };
    Ok(Self {
      database: args.database,
      collection: args.collection,
      op,
      find: args.find,
      count: args.count,
      flags: args.flags,
      subqueries: sub_queries(&doc)?,
      pipeline: args.pipeline,
      versions: doc.get_bool("versions").unwrap_or(false),
      one: doc.get_bool("one").unwrap_or(false),
      or_else,
    })
  }

  /// Runs the sub-queries one after the other (upstream awaits each inside `buildQuery`, in the
  /// where's order), puts their ids into the count's and the find's filters and drops them.
  async fn resolve_subqueries(&mut self, state: &DriverClient) -> Result<(), LaneError> {
    for sub in std::mem::take(&mut self.subqueries) {
      let coll = collection(state, self.database.as_deref(), &sub.collection);
      let mut options = FindOptions::default();
      options.projection = sub.projection;
      let mut raws = Vec::new();
      // a fenced read's own causal session (payload-mongo-driver causal.rs)
      match payload_mongo_driver::causal_session(coll.client()).await? {
        Some(mut session) => {
          let mut cursor = coll.find(sub.filter).with_options(options).session(&mut session).await?;
          while cursor.advance(&mut session).await? {
            raws.push(cursor.current().to_raw_document_buf());
          }
        }
        None => {
          let mut cursor = coll.find(sub.filter).with_options(options).await?;
          while cursor.advance().await? {
            raws.push(cursor.current().to_raw_document_buf());
          }
        }
      }
      let mut ids = Vec::new();
      for raw in &raws {
        // `doc._id` when its string form is a valid ObjectId: only ObjectId ids are fused
        match raw.get("_id") {
          Ok(Some(payload_mongo_driver::mongodb::bson::RawBsonRef::ObjectId(id))) => ids.push(Bson::ObjectId(id)),
          _ => return Err(LaneError::Bail("subquery:id")),
        }
      }
      if let CountSpec::Documents { filter, .. } = &mut self.count {
        set_ids(filter, &sub.path, &ids)?;
      }
      if let Some(find) = self.find.as_mut() {
        set_ids(&mut find.filter, &sub.path, &ids)?;
      }
    }
    Ok(())
  }
}

/// What the reads returned: the documents decoded, transformed and converted.
enum Loaded {
  /// `aggregate`: read through db-mongodb's `aggregatePaginate` (its own result meta)
  Page { count: Option<u64>, docs: Vec<JsVal>, pagination: bool, limit: f64, page: f64, aggregate: bool },
  One(Option<JsVal>),
  Count(u64),
}

/// How the documents of a call become the core's values ([`document`]).
#[derive(Clone)]
struct Convert {
  plan: Arc<Plan>,
  flags: Flags,
  /// the collection plan of the operation (`None`: the request does not decode; the core bails)
  fields: Option<Arc<CollectionPlan>>,
  /// raw json / rich text leaves (not in canonical text)
  leaves: Option<RawLeaves>,
  /// version documents made documents ([`MongoReads::versions`])
  versions: bool,
  /// the documents are written as read (a hooked read, FUSE_CONTRACT.md section 11): each one is a
  /// raw leaf of the driver lane's JSON
  as_read: bool,
}

impl Convert {
  fn document(&self, raw: &RawDocument, lean_with_id: bool) -> FuseResult<JsVal> {
    document(
      &self.plan,
      self.flags,
      raw,
      lean_with_id,
      self.fields.as_deref(),
      self.leaves.as_ref(),
      self.versions,
      self.as_read,
    )
  }
}

/// Runs `reads` on client `client_id`, then the fused operation `request_json` on their
/// documents (driver transform plan `plan_id`). Returns the result JSON or `!<reason>`. `txn`: the
/// Rust-owned transaction the operation's `req` runs in (FUSE_CONTRACT.md section 3): its reads and
/// population's nested reads run in that session (relationship sub-queries outside it, like
/// upstream's `buildQuery`).
pub async fn run(client_id: u32, plan_id: u32, mut reads: MongoReads, request_json: String, txn: Option<u32>) -> String {
  let plan = match plan(plan_id) {
    Ok(plan) => plan,
    Err(_) => return "!mongo:plan".to_string(),
  };
  let (fields, canonical, as_read) = match payload_fuse::peek_request(&request_json) {
    Some((fields, canonical, as_read)) => (Some(fields), canonical, as_read),
    None => (None, false, false),
  };
  let convert = Convert {
    plan: Arc::clone(&plan),
    flags: reads.flags,
    leaves: (!canonical).then(RawLeaves::default),
    fields,
    versions: reads.versions,
    as_read,
  };
  let loaded = match load(client_id, &mut reads, &convert, txn).await {
    Ok(loaded) => loaded,
    Err(Failure::Lane(LaneError::Bail(reason))) => return format!("!mongo:{reason}"),
    Err(Failure::Lane(LaneError::Driver(_))) => return "!mongo:driver".to_string(),
    Err(Failure::Fuse(Bail(reason))) => return format!("!{reason}"),
  };
  let backend = MongoBackend {
    client: client_id,
    txn,
    database: reads.database,
    loaded: Mutex::new(Some(loaded)),
    leaves: convert.leaves.clone(),
    flags: reads.flags,
    overlap: None,
  };
  // nested finds of relationship population block this worker (`block_in_place`)
  payload_fuse::run(&backend, 0, &request_json)
}

/// The fused `findByID` request `request_json` on `doc` (the document a fused write stored or
/// changed, as the database holds it) instead of a read, with population's nested reads in the
/// Rust-owned transaction `txn` (the fused write lanes, packages/engine-rs/FUSED_WRITES.md). The
/// collection and flags are those of `reads`; `lean_with_id`: `doc` is one of `payload.db.find`'s
/// documents (read through `Model.paginate`: a bulk delete's result). Runs on a driver runtime
/// worker.
pub fn run_document(
  client_id: u32,
  plan_id: u32,
  reads: &MongoReads,
  doc: Option<RawDocumentBuf>,
  request_json: &str,
  txn: Option<u32>,
  lean_with_id: bool,
) -> String {
  run_document_with(client_id, plan_id, reads, doc, request_json, txn, lean_with_id, None)
}

/// [`run_document`] outside the write's transaction (`txn` `None`) with `overlap`: the nested
/// reads of the collections the write changed wait for its outcome ([`Overlap`]).
#[allow(clippy::too_many_arguments)]
pub fn run_document_with(
  client_id: u32,
  plan_id: u32,
  reads: &MongoReads,
  doc: Option<RawDocumentBuf>,
  request_json: &str,
  txn: Option<u32>,
  lean_with_id: bool,
  overlap: Option<Overlap>,
) -> String {
  let plan = match plan(plan_id) {
    Ok(plan) => plan,
    Err(_) => return "!mongo:plan".to_string(),
  };
  let (fields, canonical) = match payload_fuse::peek_request(request_json) {
    Some((fields, canonical, _)) => (Some(fields), canonical),
    None => (None, false),
  };
  let convert =
    Convert { plan, flags: reads.flags, leaves: (!canonical).then(RawLeaves::default), fields, versions: false, as_read: false };
  let doc = match doc.map(|raw| convert.document(&raw, lean_with_id)).transpose() {
    Ok(doc) => doc,
    Err(Bail(reason)) => return format!("!{reason}"),
  };
  let backend = MongoBackend {
    client: client_id,
    txn,
    database: reads.database.clone(),
    loaded: Mutex::new(Some(Loaded::One(doc))),
    leaves: convert.leaves.clone(),
    flags: reads.flags,
    overlap,
  };
  payload_fuse::run(&backend, 0, request_json)
}

/// The fused `find` request `request_json` on `docs` (the documents a bulk fused write changed or
/// removed, in its order) instead of a read: one page, every document's `afterRead` and the
/// population of all of them together (nested reads deduplicated across documents, like the
/// request dataloader upstream's concurrent per-document `afterRead`s share), the nested reads in
/// the Rust-owned transaction `txn`. `lean_with_id`: the documents are `payload.db.find`'s.
pub fn run_documents(
  client_id: u32,
  plan_id: u32,
  reads: &MongoReads,
  docs: &[RawDocumentBuf],
  request_json: &str,
  txn: Option<u32>,
  lean_with_id: bool,
) -> String {
  run_documents_with(client_id, plan_id, reads, docs, request_json, txn, lean_with_id, None)
}

/// [`run_documents`] with `overlap` (see [`run_document_with`]).
#[allow(clippy::too_many_arguments)]
pub fn run_documents_with(
  client_id: u32,
  plan_id: u32,
  reads: &MongoReads,
  docs: &[RawDocumentBuf],
  request_json: &str,
  txn: Option<u32>,
  lean_with_id: bool,
  overlap: Option<Overlap>,
) -> String {
  let plan = match plan(plan_id) {
    Ok(plan) => plan,
    Err(_) => return "!mongo:plan".to_string(),
  };
  let (fields, canonical) = match payload_fuse::peek_request(request_json) {
    Some((fields, canonical, _)) => (Some(fields), canonical),
    None => (None, false),
  };
  let convert =
    Convert { plan, flags: reads.flags, leaves: (!canonical).then(RawLeaves::default), fields, versions: false, as_read: false };
  let docs = match docs.iter().map(|raw| convert.document(raw, lean_with_id)).collect::<FuseResult<Vec<_>>>() {
    Ok(docs) => docs,
    Err(Bail(reason)) => return format!("!{reason}"),
  };
  let backend = MongoBackend {
    client: client_id,
    txn,
    database: reads.database.clone(),
    loaded: Mutex::new(Some(Loaded::Page { count: None, docs, pagination: false, limit: 0.0, page: 1.0, aggregate: false })),
    leaves: convert.leaves.clone(),
    flags: reads.flags,
    overlap,
  };
  payload_fuse::run(&backend, 0, request_json)
}

/// updateByID's stored-document read (`getLatestCollectionVersion`'s `payload.db.findOne`) inside
/// the Rust-owned transaction `txn`: the `findOne` of `reads` (the write's result read, whose
/// `findOne` is that same read), the raw document or `None`.
pub async fn find_stored(client_id: u32, reads: &MongoReads, txn: u32) -> Result<Option<RawDocumentBuf>, String> {
  let (ReadOp::FindOne, Some(find), None) = (reads.op, reads.find.as_ref(), &reads.pipeline) else {
    return Err("stored:read".to_string());
  };
  if !reads.subqueries.is_empty() {
    return Err("stored:subquery".to_string());
  }
  let find = FindSpec {
    filter: find.filter.clone(),
    sort: find.sort.clone(),
    projection: find.projection.clone(),
    skip: find.skip,
    limit: find.limit,
    collation: find.collation.clone(),
    hint: find.hint.clone(),
  };
  payload_mongo_driver::find_one_raw(client_id, reads.database.as_deref(), &reads.collection, find, Some(txn))
    .await
    .map_err(|error| match error {
      LaneError::Bail(reason) => format!("stored:{reason}"),
      LaneError::Driver(_) => "stored:driver".to_string(),
    })
}

/// The bulk writes' document read (update.ts / delete.ts `payload.db.find` with
/// `pagination: false`) inside the Rust-owned transaction `txn`: the `find` of `reads` (which has
/// no count), the raw documents in the cursor's order.
pub async fn find_stored_many(client_id: u32, reads: &MongoReads, txn: u32) -> Result<Vec<RawDocumentBuf>, String> {
  let (ReadOp::Find { pagination: false, .. }, CountSpec::None, None) = (reads.op, &reads.count, &reads.pipeline) else {
    return Err("stored:find".to_string());
  };
  if !reads.subqueries.is_empty() {
    // the fused writes read inside their transaction; relationship sub-queries are read lanes only
    return Err("stored:subquery".to_string());
  }
  let Some(find) = reads.find.as_ref() else { return Ok(Vec::new()) };
  let find = FindSpec {
    filter: find.filter.clone(),
    sort: find.sort.clone(),
    projection: find.projection.clone(),
    skip: find.skip,
    limit: find.limit,
    collation: find.collation.clone(),
    hint: find.hint.clone(),
  };
  payload_mongo_driver::find_raw(client_id, reads.database.as_deref(), &reads.collection, find, Some(txn))
    .await
    .map_err(|error| match error {
      LaneError::Bail(reason) => format!("stored:{reason}"),
      LaneError::Driver(_) => "stored:driver".to_string(),
    })
}

/// updateByID's `docWithLocales` (the stored document `raw` after db-mongodb's read transform, as
/// `findOne` returns it; `lean_with_id`: as `payload.db.find` returns it, a bulk update's) and
/// `originalDoc` (`afterRead` of a copy at depth 0, `payload_fuse::after_read_original` with the
/// result read `request_json`), with the transform plan `plan_id` and the flags of `reads`.
pub fn update_inputs(
  plan_id: u32,
  reads: &MongoReads,
  raw: &RawDocument,
  request_json: &str,
  lean_with_id: bool,
) -> FuseResult<(JsVal, JsVal)> {
  let doc_with_locales = read_transformed(plan_id, reads, raw, lean_with_id)?;
  let mut original = doc_with_locales.clone();
  payload_fuse::after_read_original(request_json, &mut original)?;
  Ok((doc_with_locales, original))
}

/// [`update_inputs`] of a global update (FUSED_WRITES.md section 14): `globalJSON` (the stored
/// global after the read transform) and its `originalDoc`
/// (`payload_fuse::after_read_global_original`).
pub fn global_update_inputs(plan_id: u32, reads: &MongoReads, raw: &RawDocument, request_json: &str) -> FuseResult<(JsVal, JsVal)> {
  let doc_with_locales = read_transformed(plan_id, reads, raw, false)?;
  let mut original = doc_with_locales.clone();
  payload_fuse::after_read_global_original(request_json, &mut original)?;
  Ok((doc_with_locales, original))
}

/// restoreVersion's `originalDoc` / `prevVersionDoc`: `afterRead` at depth 0 of `doc` (a copy) as
/// [`update_inputs`] runs it, at `locale` (the validation locale; `None`: the request's).
pub fn hoisted_at(request_json: &str, locale: Option<&str>, doc: &mut JsVal) -> FuseResult<()> {
  payload_fuse::after_read_original_at(request_json, locale, doc)
}

/// The document `raw` after db-mongodb's read transform (`lean_with_id`: as `payload.db.find`
/// returns it), with the transform plan `plan_id` and the flags of `reads`: what a fused write's
/// result read runs `afterRead` on.
pub fn read_transformed(plan_id: u32, reads: &MongoReads, raw: &RawDocument, lean_with_id: bool) -> FuseResult<JsVal> {
  let plan = plan(plan_id).map_err(|_| bail("plan"))?;
  let mut doc = decode_document(raw).map_err(|b| bail(b.0))?;
  transform_read(&plan, reads.flags, ReadShape { lean_with_id }, &mut doc).map_err(|b| bail(b.0))?;
  to_js(V::Obj(doc), 0)
}

/// db-mongodb `queryDrafts`' `result.docs[i] = result.docs[i].version ?? {}; result.docs[i].id =
/// parent` on a transformed version document (`parent` the transform's string id).
fn version_document(mut doc: payload_mongo_driver::value::Obj<'_>) -> FuseResult<payload_mongo_driver::value::Obj<'_>> {
  let parent = doc.get_mut("parent").map(|slot| std::mem::replace(slot, V::Undefined)).unwrap_or(V::Undefined);
  if !matches!(parent, V::Str(_)) {
    return Err(bail("drafts:parent"));
  }
  let mut version = doc.get_mut("version").map(|slot| std::mem::replace(slot, V::Undefined)).unwrap_or(V::Undefined);
  let mut out = match &mut version {
    V::Undefined | V::Null => payload_mongo_driver::value::Obj::default(),
    // `{}.id = parent` on a plain object; on a primitive it throws (strict mode): the exact lane
    value if value.is_plain_object() => value.obj_mut().map_err(|b| bail(b.0))?.map(std::mem::take).unwrap_or_default(),
    _ => return Err(bail("drafts:version")),
  };
  out.set("id", parent);
  Ok(out)
}

enum Failure {
  Lane(LaneError),
  Fuse(Bail),
}

impl From<LaneError> for Failure {
  fn from(error: LaneError) -> Self {
    Failure::Lane(error)
  }
}

impl From<mongodb::error::Error> for Failure {
  fn from(error: mongodb::error::Error) -> Self {
    Failure::Lane(LaneError::from(error))
  }
}

impl From<Bail> for Failure {
  fn from(bail: Bail) -> Self {
    Failure::Fuse(bail)
  }
}

fn collection(state: &DriverClient, database: Option<&str>, name: &str) -> Collection<RawDocumentBuf> {
  state.client.database(database.unwrap_or(&state.default_database)).collection(name)
}

/// `session`: in a Rust-owned transaction.
async fn run_count(
  coll: &Collection<RawDocumentBuf>,
  count: &CountSpec,
  session: Option<&mut ClientSession>,
) -> Result<Option<u64>, LaneError> {
  let is_transaction = session.is_some();
  // outside a transaction: a fenced read's own causal session (payload-mongo-driver causal.rs)
  let mut causal = if is_transaction { None } else { payload_mongo_driver::causal_session(coll.client()).await? };
  let session = session.or(causal.as_mut());
  Ok(match count {
    CountSpec::None => None,
    // `payload.db.count`'s `estimatedDocumentCount({ session })`: the `count` command is not
    // allowed in a multi-document transaction (the exact lane throws upstream's error)
    CountSpec::Estimated if is_transaction => return Err(LaneError::Bail("txn:estimated")),
    CountSpec::Estimated => match payload_mongo_driver::fenced_estimated_count(coll).await? {
      Some(count) => Some(count),
      None => Some(coll.estimated_document_count().with_options(EstimatedDocumentCountOptions::default()).await?),
    },
    CountSpec::Documents { filter, hint, collation } => {
      let mut options = CountOptions::default();
      options.hint = hint.clone();
      options.collation = collation.clone();
      let action = coll.count_documents(filter.clone()).with_options(options);
      Some(match session {
        Some(session) => action.session(session).await?,
        None => action.await?,
      })
    }
  })
}

/// Documents per conversion task: larger results are converted on the driver runtime's workers
/// while the cursor still yields (chunks joined in order), like the driver lane's transform.
const CHUNK: usize = 32;

fn find_options(find: &FindSpec) -> FindOptions {
  let mut options = FindOptions::default();
  options.sort = find.sort.clone();
  options.projection = find.projection.clone();
  options.skip = find.skip;
  options.limit = find.limit;
  options.collation = find.collation.clone();
  options.hint = find.hint.clone();
  options
}

/// The find's documents, converted by `convert` (`lean_with_id`: read through `Model.paginate`;
/// `session`: in a Rust-owned transaction).
async fn run_find(
  coll: &Collection<RawDocumentBuf>,
  find: Option<&FindSpec>,
  convert: &Convert,
  lean_with_id: bool,
  session: Option<&mut ClientSession>,
) -> Result<Vec<JsVal>, Failure> {
  let Some(find) = find else { return Ok(Vec::new()) };
  let mut causal = if session.is_none() { payload_mongo_driver::causal_session(coll.client()).await? } else { None };
  let session = session.or(causal.as_mut());
  let mut tasks = Vec::new();
  let mut chunk = Vec::with_capacity(CHUNK);
  let mut push = |chunk: &mut Vec<RawDocumentBuf>, raw: RawDocumentBuf| {
    chunk.push(raw);
    if chunk.len() == CHUNK {
      let docs = std::mem::replace(chunk, Vec::with_capacity(CHUNK));
      let convert = convert.clone();
      tasks.push(tokio::spawn(async move {
        docs.iter().map(|raw| convert.document(raw, lean_with_id)).collect::<FuseResult<Vec<_>>>()
      }));
    }
  };
  match session {
    Some(session) => {
      let mut cursor = coll.find(find.filter.clone()).with_options(find_options(find)).session(&mut *session).await?;
      while cursor.advance(&mut *session).await? {
        push(&mut chunk, cursor.current().to_raw_document_buf());
      }
    }
    None => {
      let mut cursor = coll.find(find.filter.clone()).with_options(find_options(find)).await?;
      while cursor.advance().await? {
        push(&mut chunk, cursor.current().to_raw_document_buf());
      }
    }
  }
  // the last chunk in this task, while the spawned ones run on the other workers
  let tail = chunk.iter().map(|raw| convert.document(raw, lean_with_id)).collect::<FuseResult<Vec<_>>>()?;
  let mut docs = Vec::new();
  for task in tasks {
    docs.extend(task.await.map_err(|_| LaneError::Bail("conversion task failed"))??);
  }
  docs.extend(tail);
  Ok(docs)
}

/// The documents of an aggregation (raw documents: `_id`, no `leanWithId`), converted by `convert`
/// in chunks like [`run_find`].
async fn run_aggregate(
  coll: &Collection<RawDocumentBuf>,
  pipeline: Vec<Document>,
  convert: &Convert,
  session: Option<&mut ClientSession>,
) -> Result<Vec<JsVal>, Failure> {
  let mut causal = if session.is_none() { payload_mongo_driver::causal_session(coll.client()).await? } else { None };
  let session = session.or(causal.as_mut());
  let mut tasks = Vec::new();
  let mut chunk = Vec::with_capacity(CHUNK);
  let mut push = |chunk: &mut Vec<RawDocumentBuf>, raw: RawDocumentBuf| {
    chunk.push(raw);
    if chunk.len() == CHUNK {
      let docs = std::mem::replace(chunk, Vec::with_capacity(CHUNK));
      let convert = convert.clone();
      tasks.push(tokio::spawn(async move { docs.iter().map(|raw| convert.document(raw, false)).collect::<FuseResult<Vec<_>>>() }));
    }
  };
  match session {
    Some(session) => {
      let mut cursor = coll.aggregate(pipeline).session(&mut *session).await?;
      while cursor.advance(&mut *session).await? {
        push(&mut chunk, cursor.current().to_raw_document_buf());
      }
    }
    None => {
      let mut cursor = coll.aggregate(pipeline).await?;
      while cursor.advance().await? {
        push(&mut chunk, cursor.current().to_raw_document_buf());
      }
    }
  }
  let tail = chunk.iter().map(|raw| convert.document(raw, false)).collect::<FuseResult<Vec<_>>>()?;
  let mut docs = Vec::new();
  for task in tasks {
    docs.extend(task.await.map_err(|_| LaneError::Bail("conversion task failed"))??);
  }
  docs.extend(tail);
  Ok(docs)
}

async fn load(client_id: u32, reads: &mut MongoReads, convert: &Convert, txn: Option<u32>) -> Result<Loaded, Failure> {
  let loaded = load_reads(client_id, reads, convert, txn).await?;
  let Some(or_else) = reads.or_else.take() else { return Ok(loaded) };
  let Loaded::One(None) = loaded else { return Ok(loaded) };
  // findByID's draft reads after an empty latest-version read (`existingVersions[0]`: any document)
  let OrElse { exists, mut find_one, find_one_plan } = *or_else;
  let state = client(client_id)?;
  let Some(find) = exists.find.as_ref() else { return Err(LaneError::Bail("orElse:exists").into()) };
  let coll = collection(&state, exists.database.as_deref(), &exists.collection);
  let is_found = match txn {
    Some(txn) => {
      let mut session = payload_mongo_driver::txn_session(txn).await?;
      let session = session.get();
      let mut cursor = coll.find(find.filter.clone()).with_options(find_options(find)).session(&mut *session).await?;
      cursor.advance(&mut *session).await?
    }
    None => match payload_mongo_driver::causal_session(coll.client()).await? {
      Some(mut session) => {
        let mut cursor = coll.find(find.filter.clone()).with_options(find_options(find)).session(&mut session).await?;
        cursor.advance(&mut session).await?
      }
      None => coll.find(find.filter.clone()).with_options(find_options(find)).await?.advance().await?,
    },
  };
  if is_found {
    return Ok(Loaded::One(None));
  }
  let plan = plan(find_one_plan).map_err(|_| LaneError::Bail("plan"))?;
  let convert = Convert {
    plan,
    flags: find_one.flags,
    fields: convert.fields.clone(),
    leaves: convert.leaves.clone(),
    versions: false,
    as_read: convert.as_read,
  };
  load_reads(client_id, &mut find_one, &convert, txn).await
}

/// `txn`: the reads run in that Rust-owned transaction's session, one statement at a time in the
/// driver lane's order inside a transaction (client.rs `paginate` / `aggregate`); the relationship
/// sub-queries run outside it (upstream's `buildQuery` passes no session).
async fn load_reads(client_id: u32, reads: &mut MongoReads, convert: &Convert, txn: Option<u32>) -> Result<Loaded, Failure> {
  let state = client(client_id)?;
  reads.resolve_subqueries(&state).await?;
  let coll = collection(&state, reads.database.as_deref(), &reads.collection);
  let mut guard = match txn {
    Some(txn) => Some(payload_mongo_driver::txn_session(txn).await?),
    None => None,
  };
  let mut session = guard.as_mut().map(|guard| guard.get());
  Ok(match reads.op {
    ReadOp::Find { .. } if reads.one => {
      // `docs[0]` of an unpaginated find (no count)
      let docs = match &reads.pipeline {
        Some(pipeline) => run_aggregate(&coll, pipeline.clone(), convert, session).await?,
        None => run_find(&coll, reads.find.as_ref(), convert, true, session).await?,
      };
      Loaded::One(docs.into_iter().next())
    }
    ReadOp::Find { pagination, limit, page } if reads.pipeline.is_some() => {
      if !reads.subqueries.is_empty() {
        return Err(LaneError::Bail("aggregate:subqueries").into());
      }
      // db-mongodb `aggregatePaginate`: `Promise.all([Model.aggregate(...), countPromise])`, the
      // aggregation started first, both in flight
      let pipeline = reads.pipeline.clone().unwrap_or_default();
      let (docs, count) = match session.as_deref_mut() {
        // `aggregatePaginate`'s estimated count (`Model.estimatedDocumentCount(query)`) takes no
        // session: it runs outside the transaction, beside the aggregation
        Some(session) if matches!(reads.count, CountSpec::Estimated) => {
          let (docs, count) =
            tokio::join!(run_aggregate(&coll, pipeline, convert, Some(session)), run_count(&coll, &reads.count, None));
          (docs?, count?)
        }
        // a session runs one statement at a time: the aggregation first
        Some(session) => {
          let docs = run_aggregate(&coll, pipeline, convert, Some(&mut *session)).await?;
          (docs, run_count(&coll, &reads.count, Some(session)).await?)
        }
        None => {
          let (docs, count) = tokio::join!(run_aggregate(&coll, pipeline, convert, None), run_count(&coll, &reads.count, None));
          (docs?, count?)
        }
      };
      Loaded::Page { count, docs, pagination, limit, page, aggregate: true }
    }
    ReadOp::Find { pagination, limit, page } => {
      let (count, docs) = match session.as_deref_mut() {
        // mongoose-paginate-v2's estimated count (`estimatedDocumentCount()`) takes no session: it
        // runs outside the transaction, started first, beside the find
        Some(session) if matches!(reads.count, CountSpec::Estimated) => {
          let (count, docs) =
            tokio::join!(run_count(&coll, &reads.count, None), run_find(&coll, reads.find.as_ref(), convert, true, Some(session)));
          (count?, docs?)
        }
        // a session runs one statement at a time: the count first
        Some(session) => {
          let count = run_count(&coll, &reads.count, Some(&mut *session)).await?;
          (count, run_find(&coll, reads.find.as_ref(), convert, true, Some(session)).await?)
        }
        // mongoose-paginate-v2: the count is started first, both in flight
        None => {
          let (count, docs) =
            tokio::join!(run_count(&coll, &reads.count, None), run_find(&coll, reads.find.as_ref(), convert, true, None));
          (count?, docs?)
        }
      };
      Loaded::Page { count, docs, pagination, limit, page, aggregate: false }
    }
    ReadOp::FindOne if reads.pipeline.is_some() => {
      if !reads.subqueries.is_empty() {
        return Err(LaneError::Bail("aggregate:subqueries").into());
      }
      let pipeline = reads.pipeline.clone().unwrap_or_default();
      // `docs[0] ?? null` of the aggregation (raw documents: `_id`, no `leanWithId`)
      let mut causal = if session.is_none() { payload_mongo_driver::causal_session(coll.client()).await? } else { None };
      let raw = match session.or(causal.as_mut()) {
        Some(session) => {
          let mut cursor = coll.aggregate(pipeline).session(&mut *session).await?;
          if cursor.advance(&mut *session).await? { Some(cursor.current().to_raw_document_buf()) } else { None }
        }
        None => {
          let mut cursor = coll.aggregate(pipeline).await?;
          if cursor.advance().await? { Some(cursor.current().to_raw_document_buf()) } else { None }
        }
      };
      Loaded::One(raw.map(|raw| convert.document(&raw, false)).transpose()?)
    }
    ReadOp::FindOne => {
      let find = reads.find.as_ref().ok_or(LaneError::Bail("findOne without find"))?;
      let mut options = FindOneOptions::default();
      options.sort = find.sort.clone();
      options.projection = find.projection.clone();
      options.skip = find.skip;
      options.collation = find.collation.clone();
      options.hint = find.hint.clone();
      let action = coll.find_one(find.filter.clone()).with_options(options);
      let mut causal = if session.is_none() { payload_mongo_driver::causal_session(coll.client()).await? } else { None };
      let found = match session.or(causal.as_mut()) {
        Some(session) => action.session(session).await?,
        None => action.await?,
      };
      match found {
        Some(raw) => Loaded::One(Some(convert.document(&raw, false)?)),
        None => Loaded::One(None),
      }
    }
    ReadOp::Count => Loaded::Count(run_count(&coll, &reads.count, session).await?.ok_or(LaneError::Bail("no count"))?),
  })
}

/// The fused core's view of the loaded reads: each read is served once, in the operation's order.
struct MongoBackend {
  client: u32,
  /// The Rust-owned transaction nested reads run in (fused writes, [`run_document`]).
  txn: Option<u32>,
  database: Option<String>,
  loaded: Mutex<Option<Loaded>>,
  leaves: Option<RawLeaves>,
  flags: Flags,
  overlap: Option<Overlap>,
}

/// A fused write's result read outside its transaction (the measurement switch
/// `PAYLOAD_RS_FUSE_WRITES_OVERLAP_READ`, packages/engine-rs/DB_LEVERS_PROPOSAL.md): nested reads
/// of other collections run at once, without a session; those of a collection the write changed
/// (`written`), and every aggregation (its join stages may read one), go through `gate`.
pub struct Overlap {
  pub written: Vec<String>,
  pub gate: Gate,
}

pub enum Gate {
  /// In this transaction (the write lane-shadow, which aborts instead of committing).
  Txn(u32),
  /// After the commit, without a session: the receiver turns `Some(committed)` once the commit
  /// returned; a failed commit bails the read (the write's outcome is the commit's error).
  Committed(tokio::sync::watch::Receiver<Option<bool>>),
}

impl MongoBackend {
  /// The transaction a nested read of `collection` runs in (`aggregate`: an aggregation), after
  /// waiting for the commit where the overlap says so.
  fn nested_txn(&self, collection: &str, aggregate: bool) -> FuseResult<Option<u32>> {
    let Some(overlap) = &self.overlap else { return Ok(self.txn) };
    if !aggregate && !overlap.written.iter().any(|written| written == collection) {
      return Ok(None);
    }
    match &overlap.gate {
      Gate::Txn(txn) => Ok(Some(*txn)),
      Gate::Committed(committed) => {
        let mut committed = committed.clone();
        let outcome = tokio::task::block_in_place(|| {
          tokio::runtime::Handle::current().block_on(async { committed.wait_for(Option::is_some).await.map(|value| *value) })
        });
        match outcome {
          Ok(Some(true)) => Ok(None),
          _ => Err(bail("overlap:commit")),
        }
      }
    }
  }
}

impl FusedBackend for MongoBackend {
  fn name(&self) -> &'static str {
    "mongodb"
  }

  fn run(&self, _conn: u32, job: Job) -> FuseResult<String> {
    let loaded = self.loaded.lock().unwrap_or_else(|e| e.into_inner()).take();
    let mut session = MongoSession { backend: self, loaded };
    job(&mut session)
  }
}

struct MongoSession<'p> {
  backend: &'p MongoBackend,
  loaded: Option<Loaded>,
}

fn bail(reason: &'static str) -> Bail {
  Bail::new(format!("mongo:{reason}"))
}

impl MongoSession<'_> {
  /// A nested find of population with `draft` on a collection with drafts: its `queryDrafts`
  /// reads (`related.backend.drafts`, js-bson hex, src/fuse/mongo.ts `draftsRelatedBackend`) with
  /// `ids` in the `$in` array at `backend.ids`, read like the other nested finds (`Model.paginate`:
  /// `leanWithId`; `aggregatePaginate`: raw documents) and made documents of their `version`.
  fn populate_drafts(&self, related: &Related, collection_name: String, plan: Arc<Plan>, hex: &str, ids: &[Bson]) -> Result<Vec<JsVal>, Failure> {
    let backend = &related.backend;
    let JsVal::Arr(path) = backend.get("ids") else { return Err(bail("populate:drafts").into()) };
    let path = path.iter().map(|key| key.as_str().map(str::to_string).ok_or_else(|| bail("populate:drafts"))).collect::<FuseResult<Vec<_>>>()?;
    let mut doc = hex_document(hex)?;
    set_ids(&mut doc, &path, ids)?;
    let mut bytes = Vec::new();
    doc.to_writer(&mut bytes).map_err(|_| bail("populate:drafts"))?;
    let reads = MongoReads::decode(&bytes)?;
    let convert = Convert {
      plan,
      flags: self.backend.flags,
      fields: Some(Arc::clone(&related.plan)),
      leaves: self.backend.leaves.clone(),
      versions: true,
      as_read: false,
    };
    let database = self.backend.database.as_deref();
    let client_id = self.backend.client;
    if let Some(pipeline) = reads.pipeline {
      let txn = self.backend.nested_txn(&collection_name, true)?;
      let raws = tokio::task::block_in_place(|| {
        tokio::runtime::Handle::current().block_on(payload_mongo_driver::aggregate_docs_raw(client_id, database, &collection_name, pipeline, txn))
      })?;
      return Ok(raws.iter().map(|raw| convert.document(raw, false)).collect::<FuseResult<_>>()?);
    }
    let Some(find) = reads.find else { return Ok(Vec::new()) };
    if let Some(txn) = self.backend.nested_txn(&collection_name, false)? {
      let raws = tokio::task::block_in_place(|| {
        tokio::runtime::Handle::current().block_on(payload_mongo_driver::find_raw(client_id, database, &collection_name, find, Some(txn)))
      })?;
      return Ok(raws.iter().map(|raw| convert.document(raw, true)).collect::<FuseResult<_>>()?);
    }
    let state = client(self.backend.client)?;
    let coll = collection(&state, database, &collection_name);
    tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(run_find(&coll, Some(&find), &convert, true, None)))
  }

  fn page(&mut self) -> FuseResult<JsVal> {
    let Some(Loaded::Page { count, docs, pagination, limit, page, aggregate }) = self.loaded.take() else {
      return Err(bail("read order"));
    };
    Ok(if aggregate {
      aggregate_page_result(docs, count, pagination, limit, page)
    } else {
      page_result(docs, count, pagination, limit, page)
    })
  }

  fn one(&mut self) -> FuseResult<JsVal> {
    let Some(Loaded::One(doc)) = self.loaded.take() else { return Err(bail("read order")) };
    Ok(doc.unwrap_or(JsVal::Null))
  }
}

/// A document decoded and transformed (`transform_read` of `plan`), as the core's value. With the
/// collection plan `fields` and raw `leaves` (not in canonical text), json / rich text subtrees the
/// transform left raw stay JSON text ([`RawLeaves`]).
fn document(
  plan: &Plan,
  flags: Flags,
  raw: &RawDocument,
  lean_with_id: bool,
  fields: Option<&CollectionPlan>,
  leaves: Option<&RawLeaves>,
  versions: bool,
  as_read: bool,
) -> FuseResult<JsVal> {
  let mut doc = decode_document(raw).map_err(|b| bail(b.0))?;
  transform_read(plan, flags, ReadShape { lean_with_id }, &mut doc).map_err(|b| bail(b.0))?;
  if versions {
    doc = version_document(doc)?;
  }
  if let (true, Some(leaves)) = (as_read, leaves) {
    return raw_leaf(leaves, &V::Obj(doc));
  }
  match (fields, leaves) {
    (Some(collection), Some(leaves)) => {
      let planned = Planned { collection, leaves, localized: plan.localization.is_some() };
      planned.object(doc, &collection.fields, false, 0)
    }
    _ => to_js(V::Obj(doc), 0),
  }
}

impl ReadSession for MongoSession<'_> {
  fn find(&mut self, _args: &JsVal) -> FuseResult<JsVal> {
    self.page()
  }

  fn find_one(&mut self, _args: &JsVal) -> FuseResult<JsVal> {
    self.one()
  }

  fn raw_leaves(&self) -> Option<RawLeaves> {
    self.backend.leaves.clone()
  }

  fn count(&mut self, _args: &JsVal) -> FuseResult<JsVal> {
    let Some(Loaded::Count(total)) = self.loaded.take() else { return Err(bail("read order")) };
    let mut out = JsObj::new();
    out.insert("totalDocs".to_string(), JsVal::Num(total as f64));
    Ok(JsVal::obj(out))
  }

  /// db-mongodb `find` of a nested find (`pagination: false`, `where: { and: [{ id: { in } }] }`):
  /// mongoose-paginate-v2's `Model.find(query, projection, { limit: 0 })` with the cast filter
  /// `{ $and: [{ _id: { $in: [ObjectId...] } }] }` and the sort / projection the TS side cast for
  /// the collection (`related.backend`: `{ collection, plan, sort, projection }`).
  fn populate_find(&mut self, _args: &JsVal, related: &Related, ids: &[JsVal]) -> FuseResult<Vec<JsVal>> {
    let backend = &related.backend;
    let collection_name = backend.get("collection").as_str().ok_or_else(|| bail("populate:backend"))?.to_string();
    let plan_id = backend.get("plan").as_num().ok_or_else(|| bail("populate:backend"))? as u32;
    let plan = plan(plan_id).map_err(|_| bail("plan"))?;
    let mut in_ids = Vec::with_capacity(ids.len());
    for id in ids {
      // `Types.ObjectId.isValid` strings become ObjectIds; only canonical hex ids are fused
      let hex = id.as_str().filter(|s| s.len() == 24 && s.bytes().all(|b| b.is_ascii_hexdigit()));
      let oid = hex.and_then(|hex| ObjectId::parse_str(hex).ok()).ok_or_else(|| bail("populate:id"))?;
      in_ids.push(Bson::ObjectId(oid));
    }
    let lane_bail = |error: LaneError| match error {
      LaneError::Bail(reason) => bail(reason),
      LaneError::Driver(_) => bail("driver"),
    };
    if let Some(hex) = backend.get("drafts").as_str() {
      return self.populate_drafts(related, collection_name, plan, hex, &in_ids).map_err(|error| match error {
        Failure::Lane(error) => lane_bail(error),
        Failure::Fuse(bail) => bail,
      });
    }
    let mut id_condition = Document::new();
    id_condition.insert("$in", Bson::Array(in_ids));
    let mut condition = Document::new();
    condition.insert("_id", id_condition);
    // with a where constraint of the collection's read access (`related.access_result`):
    // `combineQueries({ id: { in } }, accessResult)` is `{ and: [{ id: { in } }, accessResult] }`,
    // whose `buildQuery` holds the constraint's own query second (`accessQuery`: cast for
    // `Model.find`, uncast for an aggregation)
    let pipeline_stages_hex = backend.get("pipeline").as_str();
    let access = match &related.access_result {
      None => None,
      Some(_) => {
        let key = if pipeline_stages_hex.is_some() { "accessMatch" } else { "accessFilter" };
        let hex = backend.get(key).as_str().ok_or_else(|| bail("populate:access"))?;
        Some(hex_document(hex)?.get_document("query").map_err(|_| bail("populate:access"))?.clone())
      }
    };
    let mut and = vec![Bson::Document(condition)];
    and.extend(access.map(Bson::Document));
    let mut filter = Document::new();
    filter.insert("$and", Bson::Array(and));
    if let Some(stages) = pipeline_stages_hex {
      // a collection with joins: `aggregatePaginate`'s `[{ $match: query }, ...stages]` (the
      // uncast `buildQuery` of the ids is this same filter), raw documents (no `leanWithId`)
      let mut pipeline = vec![{
        let mut stage = Document::new();
        stage.insert("$match", filter);
        stage
      }];
      pipeline.extend(pipeline_stages(stages)?);
      let convert = Convert {
        plan,
        flags: self.backend.flags,
        fields: Some(Arc::clone(&related.plan)),
        leaves: self.backend.leaves.clone(),
        versions: false,
        as_read: false,
      };
      let txn = self.backend.nested_txn(&collection_name, true)?;
      let raws = tokio::task::block_in_place(|| {
        tokio::runtime::Handle::current().block_on(payload_mongo_driver::aggregate_docs_raw(
          self.backend.client,
          self.backend.database.as_deref(),
          &collection_name,
          pipeline,
          txn,
        ))
      })
      .map_err(lane_bail)?;
      return raws.iter().map(|raw| convert.document(raw, false)).collect();
    }
    let find = FindSpec {
      filter,
      sort: to_document(backend.get("sort"))?,
      projection: to_document(backend.get("projection"))?,
      skip: None,
      limit: Some(0),
      collation: None,
      hint: None,
    };
    let convert = Convert {
      plan,
      flags: self.backend.flags,
      fields: Some(Arc::clone(&related.plan)),
      leaves: self.backend.leaves.clone(),
      versions: false,
      as_read: false,
    };
    if let Some(txn) = self.backend.nested_txn(&collection_name, false)? {
      let database = self.backend.database.as_deref();
      let raws = tokio::task::block_in_place(|| {
        tokio::runtime::Handle::current().block_on(payload_mongo_driver::find_raw(
          self.backend.client,
          database,
          &collection_name,
          find,
          Some(txn),
        ))
      })
      .map_err(lane_bail)?;
      return raws.iter().map(|raw| convert.document(raw, true)).collect();
    }
    let state = client(self.backend.client).map_err(|_| bail("client"))?;
    let coll = collection(&state, self.backend.database.as_deref(), &collection_name);
    tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(run_find(&coll, Some(&find), &convert, true, None)))
      .map_err(|error| match error {
        Failure::Lane(error) => lane_bail(error),
        Failure::Fuse(bail) => bail,
      })
  }
}

/// The stages after `$match` of a nested find's aggregation: hex of the js-bson document
/// `{ stages: [...] }` the TS side serialized (src/fuse/mongo.ts `relatedBackend`).
fn pipeline_stages(hex: &str) -> FuseResult<Vec<Document>> {
  let bad = || bail("populate:pipeline");
  let doc = hex_document(hex).map_err(|_| bad())?;
  let Ok(stages) = doc.get_array("stages") else { return Err(bad()) };
  stages.iter().map(|stage| stage.as_document().cloned().ok_or_else(bad)).collect()
}

/// A js-bson document the TS side serialized as hex (src/fuse/mongo.ts `relatedBackend`).
fn hex_document(hex: &str) -> FuseResult<Document> {
  let bad = || bail("populate:backend");
  if hex.len() % 2 != 0 {
    return Err(bad());
  }
  let bytes = (0..hex.len())
    .step_by(2)
    .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).map_err(|_| bad()))
    .collect::<FuseResult<Vec<u8>>>()?;
  Document::from_reader(bytes.as_slice()).map_err(|_| bad())
}

/// A JSON-like sort / projection as js-bson serializes it (integers as int32).
fn to_document(value: &JsVal) -> FuseResult<Option<Document>> {
  match value {
    JsVal::Undefined | JsVal::Null => Ok(None),
    JsVal::Obj(props) => {
      let mut out = Document::new();
      for (key, value) in props.iter() {
        let bson = match value {
          JsVal::Bool(b) => Bson::Boolean(*b),
          JsVal::Num(n) if n.fract() == 0.0 && *n >= i32::MIN as f64 && *n <= i32::MAX as f64 && !(*n == 0.0 && n.is_sign_negative()) => {
            Bson::Int32(*n as i32)
          }
          JsVal::Num(n) => Bson::Double(*n),
          JsVal::Str(s) => Bson::String(s.to_string()),
          _ => return Err(bail("populate:backend")),
        };
        out.insert(key.clone(), bson);
      }
      Ok(Some(out))
    }
    _ => Err(bail("populate:backend")),
  }
}

/// mongoose-paginate-v2's result (`{ docs, ...meta }`, src/index.js) for db-mongodb's options
/// (never an `offset`; `lean`, `leanWithId`).
fn page_result(docs: Vec<JsVal>, count: Option<u64>, pagination: bool, limit: f64, page: f64) -> JsVal {
  let total = if pagination { count.map_or(f64::NAN, |n| n as f64) } else { docs.len() as f64 };
  let pages = if limit > 0.0 {
    let pages = (total / limit).ceil();
    // `Math.ceil(total / limit) || 1`
    JsVal::Num(if pages == 0.0 || pages.is_nan() { 1.0 } else { pages })
  } else {
    JsVal::Null
  };
  let mut meta_limit = JsVal::Num(total);
  let mut total_pages = JsVal::Num(1.0);
  let mut page_value = page;
  let mut paging_counter = (page - 1.0) * limit + 1.0;
  let mut has_prev = false;
  let mut has_next = false;
  let mut prev = JsVal::Null;
  let mut next = JsVal::Null;
  if pagination {
    meta_limit = JsVal::Num(limit);
    total_pages = pages.clone();
    if page > 1.0 {
      has_prev = true;
      prev = JsVal::Num(page - 1.0);
    }
    // `page < pages` (`null` is 0)
    let pages_number = match pages {
      JsVal::Num(n) => n,
      _ => 0.0,
    };
    if page < pages_number {
      has_next = true;
      next = JsVal::Num(page + 1.0);
    }
  }
  if limit == 0.0 {
    meta_limit = JsVal::Num(0.0);
    total_pages = JsVal::Num(1.0);
    page_value = 1.0;
    paging_counter = 1.0;
    prev = JsVal::Null;
    next = JsVal::Null;
    has_prev = false;
    has_next = false;
  }
  let mut out = JsObj::with_capacity(10);
  out.insert("docs".to_string(), JsVal::arr(docs));
  out.insert("totalDocs".to_string(), JsVal::Num(total));
  out.insert("limit".to_string(), meta_limit);
  out.insert("totalPages".to_string(), total_pages);
  out.insert("page".to_string(), JsVal::Num(page_value));
  out.insert("pagingCounter".to_string(), JsVal::Num(paging_counter));
  out.insert("hasPrevPage".to_string(), JsVal::Bool(has_prev));
  out.insert("hasNextPage".to_string(), JsVal::Bool(has_next));
  out.insert("prevPage".to_string(), prev);
  out.insert("nextPage".to_string(), next);
  JsVal::obj(out)
}

/// db-mongodb `aggregatePaginate`'s result (utilities/aggregatePaginate.ts): `count` is the
/// count query's result (`null` without one: the documents' number); `page` and `limit` are the
/// numbers `find` passes, `pagination` is `pagination !== false`.
fn aggregate_page_result(docs: Vec<JsVal>, count: Option<u64>, pagination: bool, limit: f64, page: f64) -> JsVal {
  let total = count.map_or(docs.len() as f64, |n| n as f64);
  let total_pages = if pagination && limit != 0.0 { (total / limit).ceil() } else { 1.0 };
  let has_prev = pagination && page > 1.0;
  let has_next = pagination && total_pages > page;
  let paging_counter = if pagination { (page - 1.0) * limit + 1.0 } else { 1.0 };
  let mut out = JsObj::with_capacity(10);
  out.insert("docs".to_string(), JsVal::arr(docs));
  out.insert("hasNextPage".to_string(), JsVal::Bool(has_next));
  out.insert("hasPrevPage".to_string(), JsVal::Bool(has_prev));
  out.insert("limit".to_string(), JsVal::Num(limit));
  out.insert("nextPage".to_string(), if has_next { JsVal::Num(page + 1.0) } else { JsVal::Null });
  out.insert("page".to_string(), JsVal::Num(page));
  out.insert("pagingCounter".to_string(), JsVal::Num(paging_counter));
  out.insert("prevPage".to_string(), if has_prev { JsVal::Num(page - 1.0) } else { JsVal::Null });
  out.insert("totalDocs".to_string(), JsVal::Num(total));
  out.insert("totalPages".to_string(), JsVal::Num(total_pages));
  JsVal::obj(out)
}

const MAX_DEPTH: usize = 400;

/// A transformed document value as the JS value `JSON.parse` of the driver lane's text gives:
/// subtrees the transform left raw are decoded with js-bson's promotions; values JSON cannot carry
/// bail (the exact lane serves the call).
fn to_js(value: V<'_>, depth: usize) -> FuseResult<JsVal> {
  if depth > MAX_DEPTH {
    return Err(bail("deep"));
  }
  Ok(match value {
    V::Undefined => JsVal::Undefined,
    V::Null => JsVal::Null,
    V::Bool(b) => JsVal::Bool(b),
    V::Num(n) => {
      if !n.is_finite() {
        return Err(bail("non-finite"));
      }
      JsVal::Num(n)
    }
    V::Int(i) => JsVal::Num(i as f64),
    V::Str(s) => JsVal::str(s.as_ref()),
    V::Arr(items) => JsVal::arr(items.into_iter().map(|item| to_js(item, depth + 1)).collect::<FuseResult<_>>()?),
    V::Obj(obj) => {
      let mut out = JsObj::with_capacity(obj.0.len());
      for (key, value) in obj.0 {
        let value = to_js(value, depth + 1)?;
        // a repeated key keeps its first position with the last value (`decode_document` already
        // merged repeats)
        out.insert(key.into_owned(), value);
      }
      JsVal::obj(out)
    }
    V::RawDoc(doc) => to_js(V::Obj(decode_document(doc).map_err(|b| bail(b.0))?), depth)?,
    V::RawArr(array) => to_js(V::Arr(decode_array(array).map_err(|b| bail(b.0))?), depth)?,
    V::ObjectId(_) => return Err(bail("objectid")),
    V::Date(_) => return Err(bail("date")),
    V::Opaque(what) => return Err(bail(what)),
  })
}

/// The conversion of a transformed document guided by the collection plan: the same values as
/// [`to_js`], except that a raw (not yet decoded) object holding a whole json or rich text value
/// (one the `afterRead` traversal does not look into: a json leaf, rich text without node types
/// that have `afterRead` work) is kept as its JSON text.
struct Planned<'p> {
  collection: &'p CollectionPlan,
  leaves: &'p RawLeaves,
  /// localized fields hold `{ [locale]: value }`
  localized: bool,
}

impl Planned<'_> {
  fn object(&self, obj: payload_mongo_driver::value::Obj<'_>, fields: &[Field], parent_localized: bool, depth: usize) -> FuseResult<JsVal> {
    if depth > MAX_DEPTH {
      return Err(bail("deep"));
    }
    let mut out = JsObj::with_capacity(obj.0.len());
    for (key, value) in obj.0 {
      let value = match find_field(fields, &key) {
        Some(field) => self.field(value, field, parent_localized, depth + 1)?,
        None => to_js(value, depth + 1)?,
      };
      out.insert(key.into_owned(), value);
    }
    Ok(JsVal::obj(out))
  }

  /// The value of `field` (for a localized field, its `{ [locale]: value }` object).
  fn field(&self, mut value: V<'_>, field: &Field, parent_localized: bool, depth: usize) -> FuseResult<JsVal> {
    if self.localized && field.localized && !parent_localized && value.is_plain_object() {
      let Some(locales) = value.obj_mut().map_err(|b| bail(b.0))?.map(std::mem::take) else { return to_js(value, depth) };
      let mut out = JsObj::with_capacity(locales.0.len());
      for (locale, localized) in locales.0 {
        out.insert(locale.into_owned(), self.value(localized, field, true, depth + 1)?);
      }
      return Ok(JsVal::obj(out));
    }
    self.value(value, field, parent_localized || field.localized, depth)
  }

  fn value(&self, value: V<'_>, field: &Field, parent_localized: bool, depth: usize) -> FuseResult<JsVal> {
    match (field.kind, value) {
      (Kind::Leaf, V::RawDoc(doc)) if field.type_name == "json" => raw_leaf(self.leaves, &V::RawDoc(doc)),
      (Kind::RichText, V::RawDoc(doc)) if field.lexical_active.as_ref().is_some_and(|active| active.is_empty()) => {
        raw_leaf(self.leaves, &V::RawDoc(doc))
      }
      (Kind::Group | Kind::Tab, mut value) if field.affects_data && value.is_plain_object() => {
        let obj = value.obj_mut().map_err(|b| bail(b.0))?.map(std::mem::take).unwrap_or_default();
        self.object(obj, &field.fields, parent_localized, depth)
      }
      (Kind::Array, mut value) if value.is_array() => {
        let rows = value.arr_mut().map_err(|b| bail(b.0))?.map(std::mem::take).unwrap_or_default();
        let mut out = Vec::with_capacity(rows.len());
        for mut row in rows {
          out.push(if row.is_plain_object() {
            let obj = row.obj_mut().map_err(|b| bail(b.0))?.map(std::mem::take).unwrap_or_default();
            self.object(obj, &field.fields, parent_localized, depth + 1)?
          } else {
            to_js(row, depth + 1)?
          });
        }
        Ok(JsVal::arr(out))
      }
      (Kind::Blocks, mut value) if value.is_array() => {
        let rows = value.arr_mut().map_err(|b| bail(b.0))?.map(std::mem::take).unwrap_or_default();
        let mut out = Vec::with_capacity(rows.len());
        for mut row in rows {
          let fields = match row.obj_mut().map_err(|b| bail(b.0))? {
            Some(obj) => match obj.get("blockType") {
              Some(V::Str(slug)) => self.block_fields(field, slug),
              _ => None,
            },
            None => None,
          };
          out.push(match (fields, row.is_plain_object()) {
            (Some(fields), true) => {
              let obj = row.obj_mut().map_err(|b| bail(b.0))?.map(std::mem::take).unwrap_or_default();
              self.object(obj, &fields, parent_localized, depth + 1)?
            }
            _ => to_js(row, depth + 1)?,
          });
        }
        Ok(JsVal::arr(out))
      }
      (_, value) => to_js(value, depth),
    }
  }

  fn block_fields(&self, field: &Field, slug: &str) -> Option<std::sync::Arc<Vec<Field>>> {
    self
      .collection
      .global_blocks
      .get(slug)
      .cloned()
      .or_else(|| field.blocks.iter().find(|(s, _)| s == slug).map(|(_, fields)| fields.clone()))
  }
}

/// The data field named `name` of one object level (rows, collapsibles, unnamed groups and
/// unnamed tabs are part of their parent's level).
fn find_field<'f>(fields: &'f [Field], name: &str) -> Option<&'f Field> {
  for field in fields {
    match field.kind {
      Kind::Row => {
        if let Some(found) = find_field(&field.fields, name) {
          return Some(found);
        }
      }
      Kind::Group if !field.affects_data => {
        if let Some(found) = find_field(&field.fields, name) {
          return Some(found);
        }
      }
      Kind::Tabs => {
        for tab in &field.tabs {
          if tab.affects_data {
            if tab.name.as_deref() == Some(name) {
              return Some(tab);
            }
          } else if let Some(found) = find_field(&tab.fields, name) {
            return Some(found);
          }
        }
      }
      Kind::Ui => {}
      _ if field.affects_data && field.name.as_deref() == Some(name) => return Some(field),
      _ => {}
    }
  }
  None
}

/// A raw subtree as a raw leaf (its JSON as the driver lane writes it).
fn raw_leaf(leaves: &RawLeaves, value: &V<'_>) -> FuseResult<JsVal> {
  let mut text = String::new();
  payload_mongo_driver::json::write_value(&mut text, value).map_err(|b| bail(b.0))?;
  Ok(leaves.value(text))
}
