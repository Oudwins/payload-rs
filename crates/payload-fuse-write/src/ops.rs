//! The operation drivers of the fused writes (FUSED_WRITES.md section 13): one operation's
//! statements, in upstream's order, built from its prepared documents.
//!
//! `create` (packages/payload/src/collections/operations/create.ts, db-mongodb `create` /
//! `createVersion`):
//!
//! 1. `insert <collection>` of the document (`Model.create([data], { session })`);
//! 2. with versions: `insert <versions collection>` of the version document, then the latest flip
//!    (`updateMany` unsetting `latest` on the parent's other latest versions older than it; none
//!    when the prepare's flip update is empty: mongoose then sends nothing);
//! 3. no `enforceMaxVersions` find: the document's id was generated in this call, so the parent
//!    has no other version (owner decision 2026-11-24; fused creates never take a custom id, see
//!    the write plan in src/fuse-write/plan.ts);
//!
//! then the result's `afterRead` (population in the transaction) on the inserted document and the
//! commit ([`crate::exec_shadowed`]). Before the statements, the all-locales publish validation's
//! unique-value lookups (`u` with the templates `ut`, [`crate::unique`]; no session), then an auth
//! create's registered-email lookup (`ar`, [`registered`]; in the transaction).


use payload_engine::js::encode_value_text;
use payload_mongo_driver::mongodb::bson::{Bson, RawBsonRef, RawDocument, RawDocumentBuf, rawdoc};

use crate::prepare::{DriverPrepared, prepare_create_request, prepare_duplicate_request, write_plan};
use crate::state::StateRead;
use crate::unique::UniqueTemplates;
use crate::{Outcome, ResultOf, ResultRead, Statement};

pub enum Op {
  Create,
}

pub struct OpRequest {
  pub op: Op,
  pub database: Option<String>,
  pub statements: Vec<Statement>,
  /// The prepare's unique-value lookups `(path, locale, value)` and their templates.
  pub unique: Option<(UniqueTemplates, Vec<(String, String, Bson)>)>,
  /// A create whose Rust prepare runs here, inside the fused write (`statements` is empty).
  pub prepare: Option<CreatePrepare>,
}

/// WP-I's `prepare_create` input of a create the driver prepares itself: the registered write
/// plan, the prepare request (prepare/text.rs format), the collections, and the all-locales
/// publish validation's unique-lookup templates (`Err`: why there are none, the bail when the
/// prepare asks for lookups).
pub struct CreatePrepare {
  pub plan: u32,
  pub request: String,
  pub collection: String,
  pub versions: Option<String>,
  pub templates: Result<UniqueTemplates, String>,
  /// A duplicate's create (`sd`): the source document as its source read returned it
  /// (crates/payload-fuse-write `duplicate`, the first call on the same transaction).
  pub duplicate: Option<RawDocumentBuf>,
  /// An auth create's registered-email lookup template (`ar`).
  pub registered: Option<Registered>,
}

/// `registerLocalStrategy`'s `payload.find({ where: { email: { equals } }, limit: 1, depth: 0,
/// overrideAccess: true, pagination: false })` (auth/strategies/local/register.ts) as db-mongodb
/// builds it and mongoose casts it for a sentinel email (`s`, replaced by the prepare's email):
/// `{ s, f: <find spec> }` (src/fuse-write/mongo.ts `registeredTemplate`).
pub struct Registered {
  sentinel: String,
  find: payload_mongo_driver::FindSpec,
}

fn decode_registered(doc: &RawDocument) -> Result<Registered, String> {
  let doc = payload_mongo_driver::mongodb::bson::Document::try_from(doc).map_err(|e| e.to_string())?;
  Ok(Registered {
    sentinel: doc.get_str("s").map_err(|_| "registered:s")?.to_string(),
    find: payload_mongo_driver::find_spec(doc.get_document("f").map_err(|_| "registered:f")?).map_err(|e| e.to_string())?,
  })
}

/// Whether `email` is registered (in the transaction, as upstream's find in its transaction):
/// `Err` the bail (`!auth:registered`: upstream throws its `ValidationError`).
async fn registered(client: u32, txn: u32, database: Option<&str>, collection: &str, template: Option<&Registered>, email: &str) -> Result<(), String> {
  let template = template.ok_or("!auth:registered:template")?;
  let spec = &template.find;
  let mut find = payload_mongo_driver::FindSpec {
    filter: spec.filter.clone(),
    sort: spec.sort.clone(),
    projection: spec.projection.clone(),
    skip: spec.skip,
    limit: spec.limit,
    collation: spec.collation.clone(),
    hint: spec.hint.clone(),
  };
  let mut replaced = 0;
  fn walk(value: &mut Bson, sentinel: &str, email: &str, replaced: &mut usize) {
    match value {
      Bson::String(s) if s == sentinel => {
        *s = email.to_string();
        *replaced += 1;
      }
      Bson::Document(doc) => doc.iter_mut().for_each(|(_, v)| walk(v, sentinel, email, replaced)),
      Bson::Array(items) => items.iter_mut().for_each(|v| walk(v, sentinel, email, replaced)),
      _ => {}
    }
  }
  find.filter.iter_mut().for_each(|(_, v)| walk(v, &template.sentinel, email, &mut replaced));
  if replaced != 1 {
    return Err("!auth:registered:sentinel".to_string());
  }
  let found = payload_mongo_driver::find_raw(client, database, collection, find, Some(txn)).await.map_err(|_| "!auth:registered:find")?;
  if found.is_empty() { Ok(()) } else { Err("!auth:registered".to_string()) }
}

/// What a create produced: the outcome (`context`: the prepare's `req.context` writes) and, when
/// the driver ran the prepare, the caller's `data` after `beforeValidate` (the boundary's tree
/// encoding).
pub struct CreateOutcome {
  pub outcome: Outcome,
  pub caller_data: Option<String>,
}

/// Runs a create: with [`OpRequest::prepare`] WP-I's prepare first (its bails, validation errors
/// and unused readings abort before any statement), then the unique-value lookups (no session),
/// the statements, the result read and the commit ([`crate::exec_shadowed`]).
pub async fn exec(
  client: u32,
  txn: u32,
  request: OpRequest,
  read: Option<ResultRead>,
  state: Option<(Option<String>, Vec<StateRead>)>,
) -> CreateOutcome {
  let OpRequest { database, statements, unique, prepare, .. } = request;
  let (statements, unique, context, caller_data, lookup) = match prepare {
    None => (statements, unique.map(|(templates, lookups)| (Ok(templates), lookups)), None, None, None),
    Some(prepare) => match prepared_create(prepare, database.as_deref(), read.as_ref()) {
      Ok(prepared) => prepared,
      Err(reason) => return bailed(crate::abort(txn, reason).await),
    },
  };
  if let Some((templates, lookups)) = &unique {
    let checked = match templates {
      Ok(templates) => crate::unique::run(client, database.as_deref(), Some(templates), lookups, None).await,
      Err(reason) => Err(reason.clone()),
    };
    if let Err(reason) = checked {
      return bailed(crate::abort(txn, reason).await);
    }
  }
  if let Some((collection, template, email)) = &lookup {
    if let Err(reason) = registered(client, txn, database.as_deref(), collection, template.as_ref(), email).await {
      return bailed(crate::abort(txn, reason).await);
    }
  }
  let mut outcome = crate::exec_shadowed(client, txn, statements, read, state).await;
  if !outcome.text.starts_with('!') {
    outcome.context = context;
  }
  CreateOutcome { outcome, caller_data }
}

fn bailed(text: String) -> CreateOutcome {
  CreateOutcome { outcome: Outcome { text, state: None, context: None, committed: None }, caller_data: None }
}

pub(crate) type Lookups = Option<(Result<UniqueTemplates, String>, Vec<(String, String, Bson)>)>;

/// An auth create's registered-email lookup: the collection, its template and the email.
type RegisteredLookup = Option<(String, Option<Registered>, String)>;

/// The prepare of a create the driver runs: its statements, unique lookups, context writes and
/// caller data, or the bail text (`!prepare:...`, as the JS side's prepare reported them).
pub(crate) fn prepared_create(
  prepare: CreatePrepare,
  database: Option<&str>,
  read: Option<&ResultRead>,
) -> Result<(Vec<Statement>, Lookups, Option<String>, Option<String>, RegisteredLookup), String> {
  let CreatePrepare { plan, request, collection, versions, templates, duplicate, registered } = prepare;
  let plan = write_plan(plan).ok_or("!prepare:plan")?;
  let prepared = match &duplicate {
    None => prepare_create_request(&plan, &request),
    Some(stored) => {
      // the source's documents come from the result read's collection plan and locales
      let read = read.ok_or("!duplicate:read")?;
      let source = crate::duplicate::source_document(read, stored)?;
      prepare_duplicate_request(&plan, &request, &source, &|doc| crate::duplicate::source_after_read(read, doc))
    }
  };
  let DriverPrepared { prepared, left, context_writes } = prepared.map_err(|bail| format!("!prepare:{}", bail.0))?;
  let caller_data = prepared.caller_data.as_ref().map(encode_value_text);
  // without translations a validation failure bails: the exact lane throws upstream's error
  let write = match prepared.outcome {
    Ok(write) if !write.draft => write,
    _ => return Err("!prepare:invalid".to_string()),
  };
  if left != (0, 0) {
    return Err("!prepare:readings-left".to_string());
  }
  let raw = |doc: &payload_mongo_driver::mongodb::bson::Document| RawDocumentBuf::from_document(doc).map_err(|e| format!("!bson:{e}"));
  let version = match (versions, &write.version) {
    (Some(versions), Some(version)) => {
      Some((versions, raw(&version.doc)?, Some((raw(&version.flip_filter)?, raw(&version.flip_update)?))))
    }
    _ => None,
  };
  let lookup = write.registered.clone().map(|email| (collection.clone(), registered, email));
  let mut statements = create_statements(&collection, raw(&write.doc)?, version).map_err(|e| format!("!{e}"))?;
  for statement in &mut statements {
    statement.database = database.map(str::to_string);
  }
  let unique = if write.unique.is_empty() {
    None
  } else {
    let lookups = write
      .unique
      .iter()
      .map(|u| Ok((u.path.clone(), u.locale.clone(), crate::by_id::lookup_value(&u.value)?)))
      .collect::<Result<Vec<_>, String>>()?;
    Some((templates, lookups))
  };
  Ok((statements, unique, Some(context_writes), caller_data, lookup))
}

/// The latest flip of a version insert: its filter and update as mongoose casts them (`None`:
/// built here, as db-mongodb `createVersion` sends it).
pub(crate) type Flip = Option<(RawDocumentBuf, RawDocumentBuf)>;

/// Decodes `{ op: "create", d?: <database>, c: <collection>, doc | dob, v?: { c, doc | dob, ff?,
/// fu? } }`, or `{ op: "create", d?, c, wp: <write plan id>, p: <prepare request>, vc?, ut? | ub? }`
/// (the prepare runs in [`exec`]): `doc` the document as a subdocument (the temporary TS prepare,
/// src/fuse-write/mongo.ts), `dob` its BSON bytes (WP-I's prepare, `fuseWritePrepare`), `ff` /
/// `fu` the flip's filter and update from that prepare.
pub fn decode(bytes: &[u8]) -> Result<OpRequest, String> {
  let request = RawDocument::from_bytes(bytes).map_err(|e| e.to_string())?;
  let op = match request.get_str("op").map_err(|e| e.to_string())? {
    "create" => Op::Create,
    other => return Err(format!("op:{other}")),
  };
  let database = request.get_str("d").ok().map(str::to_string);
  let collection = request.get_str("c").map_err(|e| e.to_string())?.to_string();
  if let Ok(plan) = request.get_i32("wp") {
    // the Rust prepare runs in the driver: `p` its request, `vc` the versions collection, `ut` the
    // unique-lookup templates or `ub` why there are none
    let templates = match (request.get_document("ut"), request.get_str("ub")) {
      (Ok(templates), _) => Ok(crate::unique::decode(templates)?),
      (Err(_), Ok(reason)) => Err(format!("!{reason}")),
      (Err(_), Err(_)) => Err("!mongo:template:unique:none".to_string()),
    };
    let prepare = CreatePrepare {
      plan: plan as u32,
      request: request.get_str("p").map_err(|e| e.to_string())?.to_string(),
      collection,
      versions: request.get_str("vc").ok().map(str::to_string),
      templates,
      duplicate: match request.get_binary("sd") {
        Ok(stored) => Some(RawDocumentBuf::from_bytes(stored.bytes.to_vec()).map_err(|e| e.to_string())?),
        Err(_) => None,
      },
      registered: match request.get_document("ar") {
        Ok(template) => Some(decode_registered(template)?),
        Err(_) => None,
      },
    };
    return Ok(OpRequest { op, database, statements: Vec::new(), unique: None, prepare: Some(prepare) });
  }
  let doc = document(request, "doc", "dob")?;
  let version = match request.get_document("v") {
    Ok(v) => {
      let flip = match (v.get_binary("ff"), v.get_binary("fu")) {
        (Ok(filter), Ok(update)) => Some((
          RawDocumentBuf::from_bytes(filter.bytes.to_vec()).map_err(|e| e.to_string())?,
          RawDocumentBuf::from_bytes(update.bytes.to_vec()).map_err(|e| e.to_string())?,
        )),
        _ => None,
      };
      Some((v.get_str("c").map_err(|e| e.to_string())?.to_string(), document(v, "doc", "dob")?, flip))
    }
    Err(_) => None,
  };
  let mut statements = match op {
    Op::Create => create_statements(&collection, doc, version)?,
  };
  for statement in &mut statements {
    statement.database.clone_from(&database);
  }
  let unique = match request.get_document("ut") {
    Ok(templates) => {
      let mut lookups = Vec::new();
      for entry in request.get_array("u").map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?.as_array().ok_or("create:u")?;
        let mut parts = entry.into_iter();
        let mut next = || parts.next().ok_or("create:u").and_then(|p| p.map_err(|_| "create:u"));
        let path = next()?.as_str().ok_or("create:u")?.to_string();
        let locale = next()?.as_str().ok_or("create:u")?.to_string();
        let value = Bson::try_from(next()?.to_raw_bson()).map_err(|e| e.to_string())?;
        lookups.push((path, locale, value));
      }
      Some((crate::unique::decode(templates)?, lookups))
    }
    Err(_) => None,
  };
  Ok(OpRequest { op, database, statements, unique, prepare: None })
}

/// The document at `key` (a subdocument) or at `bytes_key` (its BSON bytes).
fn document(owner: &RawDocument, key: &str, bytes_key: &str) -> Result<RawDocumentBuf, String> {
  if let Ok(doc) = owner.get_document(key) {
    return Ok(doc.to_raw_document_buf());
  }
  let bytes = owner.get_binary(bytes_key).map_err(|e| e.to_string())?;
  RawDocumentBuf::from_bytes(bytes.bytes.to_vec()).map_err(|e| e.to_string())
}

fn create_statements(
  collection: &str,
  doc: RawDocumentBuf,
  version: Option<(String, RawDocumentBuf, Flip)>,
) -> Result<Vec<Statement>, String> {
  let mut statements = vec![Statement {
    database: None,
    command: rawdoc! { "insert": collection, "documents": [doc], "ordered": true },
    in_txn: true,
    result: ResultOf::Inserted,
  }];
  if let Some((versions, version, flip)) = version {
    statements.extend(version_statements(&versions, version, flip)?);
  }
  Ok(statements)
}

/// db-mongodb `createVersion`'s statements: the version insert, then the latest flip (none when
/// its update is empty).
pub(crate) fn version_statements(versions: &str, version: RawDocumentBuf, flip: Flip) -> Result<Vec<Statement>, String> {
  let (filter, update) = match flip {
    Some(flip) => flip,
    None => built_flip(&version)?,
  };
  let mut statements = vec![Statement {
    database: None,
    command: rawdoc! { "insert": versions, "documents": [version], "ordered": true },
    in_txn: true,
    result: ResultOf::None,
  }];
  if !update.is_empty() {
    statements.push(Statement {
      database: None,
      command: rawdoc! {
        "update": versions,
        "updates": [{ "q": filter, "u": update, "multi": true }],
        "ordered": true,
      },
      in_txn: true,
      result: ResultOf::None,
    });
  }
  Ok(statements)
}

/// db-mongodb `createVersion`'s flip for `version`: the parent's other latest versions older than it.
fn built_flip(version: &RawDocumentBuf) -> Result<(RawDocumentBuf, RawDocumentBuf), String> {
  let id = version.get_object_id("_id").map_err(|_| "version:_id")?;
  let parent = version.get("parent").map_err(|e| e.to_string())?.ok_or("version:parent")?.to_raw_bson();
  let updated_at = match version.get("updatedAt").map_err(|e| e.to_string())? {
    Some(value @ RawBsonRef::DateTime(_)) => value.to_raw_bson(),
    _ => return Err("version:updatedAt".to_string()),
  };
  let filter = rawdoc! {
    "$and": [
      { "_id": { "$ne": id } },
      { "$or": [{ "parent": { "$eq": parent } }] },
      { "latest": { "$eq": true } },
      { "updatedAt": { "$lt": updated_at } },
    ]
  };
  Ok((filter, rawdoc! { "$unset": { "latest": 1 } }))
}
