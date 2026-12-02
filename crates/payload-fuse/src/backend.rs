//! The database side of a fused read (packages/engine-rs/FUSE_CONTRACT.md section 6).

use payload_engine::js::JsVal;

/// Why a fused call gives up: the operation then runs on the exact lane (which produces
/// upstream's result or error). The reason only feeds the stats.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bail(pub String);

impl Bail {
  pub fn new(reason: impl Into<String>) -> Self {
    Bail(reason.into())
  }
}

pub type FuseResult<T> = Result<T, Bail>;

/// The reads of one fused operation, run in order on one connection.
pub trait ReadSession {
  /// `payload.db.find(args)`: the paginated result exactly as the TS adapter returns it.
  fn find(&mut self, args: &JsVal) -> FuseResult<JsVal>;
  /// `payload.db.findOne(args)`: the document or `null`.
  fn find_one(&mut self, args: &JsVal) -> FuseResult<JsVal>;
  /// `payload.db.count(args)`: `{ totalDocs }`.
  fn count(&mut self, args: &JsVal) -> FuseResult<JsVal>;

  /// `find` for collection `plan` (a backend may use the plan to keep leaf subtrees raw:
  /// [`crate::write::raw_value`]).
  fn find_planned(&mut self, args: &JsVal, _plan: &crate::plan::CollectionPlan) -> FuseResult<JsVal> {
    self.find(args)
  }
  /// The raw leaves of the session's documents ([`crate::write::RawLeaves`]).
  fn raw_leaves(&self) -> Option<crate::write::RawLeaves> {
    None
  }

  /// `find_one` for collection `plan`.
  fn find_one_planned(&mut self, args: &JsVal, _plan: &crate::plan::CollectionPlan) -> FuseResult<JsVal> {
    self.find_one(args)
  }

  /// Optional: `find` (`one: false`) or `findOne` (`one: true`) together with the operation's
  /// per-document work (auth `collection` key, `afterRead` of `read`), written directly as the
  /// result JSON. `None`: not available for this call (the core then calls `find` / `find_one`
  /// and runs `afterRead` itself). A `findOne` without a document must bail.
  fn find_json(&mut self, _args: &JsVal, _one: bool, _read: &DirectRead<'_>) -> Option<FuseResult<String>> {
    None
  }

  /// A nested `payload.find` of relationship population: `payload.db.find(args)` (unpaginated,
  /// `where: { and: [{ id: { in: ids } }] }`) of the collection `related`, its documents as the
  /// adapter returns them.
  fn populate_find(&mut self, args: &JsVal, _related: &Related, _ids: &[JsVal]) -> FuseResult<Vec<JsVal>> {
    match self.find(args)?.get("docs") {
      JsVal::Arr(docs) => Ok(docs.iter().cloned().collect()),
      _ => Err(Bail::new("populate:docs")),
    }
  }
}

/// What [`ReadSession::find_json`] applies after the database call.
pub struct DirectRead<'a> {
  pub read: &'a crate::after_read::ReadArgs<'a>,
  pub select: Option<&'a JsVal>,
  pub select_mode: Option<crate::after_read::SelectMode>,
  /// auth collection: `{ ...doc, collection: slug }`
  pub auth: bool,
  /// Relationship population (depth >= 1); `None`: a call that would populate bails.
  pub population: Option<&'a Population>,
}

/// What the nested `payload.find` calls of relationship population (`batchAndLoadDocs`) need
/// beyond the operation's own inputs (FUSE_CONTRACT.md section 9). Only with `overrideAccess`,
/// locales the nested finds keep and a fresh request dataloader (the TS side checks).
#[derive(Debug)]
pub struct Population {
  /// the operation's `draft` (nested finds pass it on)
  pub draft: bool,
  /// `payload.db.find` `joins` of the nested finds (`false` for GraphQL, else `{}`)
  pub joins: JsVal,
  /// `payload.db.find` `locale` / `req` of the nested finds
  pub locale: JsVal,
  pub req: JsVal,
  /// the collections population may reach, by slug (absent: a load of it bails)
  pub related: std::collections::HashMap<String, Related>,
  /// the request's `accessReq`: `req` for the nested finds' access functions
  pub access_req: Option<payload_fn_ir::Value>,
}

/// One collection nested finds may read.
#[derive(Debug)]
pub struct Related {
  pub plan: std::sync::Arc<crate::plan::CollectionPlan>,
  /// the nested find's `select` (`populate?.[slug] ?? defaultPopulate`, `deletedAt` added with
  /// trash) and its mode
  pub select: Option<JsVal>,
  pub select_mode: Option<crate::after_read::SelectMode>,
  /// `sanitizeSortQuery` of the collection's `defaultSort`
  pub sort: JsVal,
  pub trash: bool,
  /// the collection has drafts (a GraphQL relationship load with `draft` reads `queryDrafts`,
  /// which its `backend` was not built for: crates/payload-fuse `graphql`)
  pub drafts: bool,
  /// `customIDType || payload.db.defaultIDType` is `number`
  pub number_id: bool,
  pub auth: bool,
  /// What the backend needs for this collection's nested finds besides their `payload.db.find`
  /// args (MongoDB: the collection name, transform plan, cast sort and projection).
  pub backend: JsVal,
  /// `fieldAccess`: the compiled `field.access.read` functions of the nested finds' `afterRead`
  /// without `overrideAccess` (`None`: `overrideAccess`)
  pub field_access: Option<Vec<crate::after_read::AccessFn>>,
  /// `access`: the compiled collection read access the nested finds run without
  /// `overrideAccess` (`executeAccess({ slug, disableErrors: true, req })`): `true` reads, `false`
  /// returns no documents without a read, anything else bails
  pub access: Option<payload_fn_ir::FnId>,
  /// `accessResult`: the where constraint `access` returns that `backend`'s nested reads already
  /// combine with the ids (`combineQueries(where, accessResult)`), as the core writes it
  /// (`write::to_json`); `None`: `access` must return a boolean
  pub access_result: Option<String>,
  /// `joinAccess`: without `overrideAccess`, the compiled read access of each collection the
  /// nested finds' `sanitizeJoinQuery` runs (`executeAccess({ slug, disableErrors: true, req })`,
  /// in its order), with the result the TS side built the join stages of `backend` from
  pub join_access: Vec<JoinAccess>,
}

/// One join's collection read access of a nested find ([`Related::join_access`]).
#[derive(Debug)]
pub struct JoinAccess {
  pub id: payload_fn_ir::FnId,
  /// the joined collection (`executeAccess`'s `slug`)
  pub slug: String,
  /// the result the join stages hold, as the core writes it (`write::to_json`); `None`: no join
  /// stages read it (the GraphQL relationship loads pass `joins: false`), any result reads
  pub expected: Option<String>,
}

/// A job of one fused operation: everything after the request was decoded, run with the
/// backend's session (on the backend's thread). Returns the result JSON text.
pub type Job = Box<dyn FnOnce(&mut dyn ReadSession) -> FuseResult<String> + Send>;

/// A database backend of the fused lanes. Implementations must not call JS.
pub trait FusedBackend {
  /// `"sqlite"`, `"mongodb"`: stats and bail reasons.
  fn name(&self) -> &'static str;
  /// Runs `job` with a read session on the backend connection `conn` (the id the TS target
  /// lookup returned) and returns its result. Blocks until the job finished.
  fn run(&self, conn: u32, job: Job) -> FuseResult<String>;
}
