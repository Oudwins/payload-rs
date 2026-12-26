//! Clients (one pool per adapter, from the adapter's URL), the tokio runtime they run on, and the
//! read operations of the driver lane.
//!
//! Commands are the ones the Node driver sends for the mongoose calls the lane replaces:
//! `Model.find(...)` -> `find`, `Model.findOne(...)` -> `find` with `limit: 1` / `singleBatch`,
//! `Model.countDocuments(...)` -> `aggregate [{ $match }, { $group: { _id: 1, n: { $sum: 1 } } }]`,
//! `Model.estimatedDocumentCount()` -> `count`, `Model.aggregate(...)` -> `aggregate`. Filters,
//! sorts, projections and pipelines arrive already cast by mongoose and serialized by js-bson.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use mongodb::bson::{Document, RawArrayBuf, RawDocumentBuf, doc};
use mongodb::options::{
  AggregateOptions, ClientOptions, Collation, CountOptions, EstimatedDocumentCountOptions, FindOneOptions, FindOptions,
  Hint, ReadPreference, SelectionCriteria,
};
use mongodb::{Client, ClientSession, Collection};
use tokio::runtime::Runtime;

use crate::causal::{causal_session, fenced_estimated_count};
use crate::json::{write_object, write_value};
use crate::transform::{Flags, Plan, ReadShape, transform_read};
use crate::value::{Bail, V, decode_document};
use crate::written;

/// Why a driver lane call did not produce a result: the JS glue re-runs it on the mongoose lane
/// (reads are idempotent), which yields upstream's result or error.
#[derive(Debug)]
pub enum LaneError {
  Bail(&'static str),
  Driver(String),
}

impl From<Bail> for LaneError {
  fn from(bail: Bail) -> Self {
    LaneError::Bail(bail.0)
  }
}

impl From<mongodb::error::Error> for LaneError {
  fn from(error: mongodb::error::Error) -> Self {
    LaneError::Driver(error.to_string())
  }
}

impl std::fmt::Display for LaneError {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      LaneError::Bail(reason) => write!(f, "bail: {reason}"),
      LaneError::Driver(message) => write!(f, "driver: {message}"),
    }
  }
}

pub type Result<T> = std::result::Result<T, LaneError>;

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

/// The runtime every client and lane call runs on (`PAYLOAD_MONGO_DRIVER_THREADS` workers,
/// default `default_worker_threads`).
pub fn runtime() -> &'static Runtime {
  RUNTIME.get_or_init(|| {
    let threads = std::env::var("PAYLOAD_MONGO_DRIVER_THREADS")
      .ok()
      .and_then(|v| v.parse::<usize>().ok())
      .filter(|&n| n > 0)
      .unwrap_or_else(default_worker_threads);
    tokio::runtime::Builder::new_multi_thread()
      .worker_threads(threads)
      .thread_name("payload-mongo-driver")
      .enable_all()
      .build()
      .expect("payload-mongo-driver: tokio runtime")
  })
}

/// A third of the CPUs the process may run on (its affinity and cgroup quota) plus one, 2 to 6
/// workers: the fused reads' and writes' Rust work runs on these workers (`find` and `update`
/// throughput grow with them), while the rest is left to the JS thread and its JS-bound requests
/// (more workers cost `findByID` throughput on 4 and 6 CPUs and REST throughput on 8 hyper-threads;
/// past 6 workers the gain is small and the CPU per request grows; MONGO_DRIVER_CONTRACT.md, WP-Z).
fn default_worker_threads() -> usize {
  std::thread::available_parallelism().map_or(2, |n| n.get() / 3 + 1).clamp(2, 6)
}

pub struct DriverClient {
  pub client: Client,
  pub default_database: String,
  pub replica_set: Option<String>,
}

static CLIENTS: Mutex<Vec<Option<Arc<DriverClient>>>> = Mutex::new(Vec::new());

/// Options of a client beyond its URL (the adapter's `connectOptions` the JS glue maps; anything
/// it cannot map keeps the adapter on the mongoose lane).
#[derive(Debug, Default)]
pub struct ConnectSpec {
  pub app_name: Option<String>,
  pub connect_timeout_ms: Option<u64>,
  pub db_name: Option<String>,
  pub max_pool_size: Option<u32>,
  pub min_pool_size: Option<u32>,
  pub replica_set: Option<String>,
  pub server_selection_timeout_ms: Option<u64>,
  /// The Node driver's `readPreference` mode (`primary`, `primaryPreferred`, `secondary`,
  /// `secondaryPreferred`, `nearest`).
  pub read_preference: Option<String>,
  pub retry_reads: Option<bool>,
  pub local_threshold_ms: Option<u64>,
  /// `0`: connections are never closed for being idle (the Node driver's default).
  pub max_idle_time_ms: Option<u64>,
}

pub struct ConnectInfo {
  pub id: u32,
  pub default_database: String,
  pub replica_set: Option<String>,
  /// The client's read preference mode, Node driver spelling (`primary` when none is set).
  pub read_preference: &'static str,
}

/// Parses `url`, creates the client and waits for a server (`ping`), like the mongoose connection's
/// `openUri`.
pub async fn connect(url: &str, spec: ConnectSpec) -> Result<ConnectInfo> {
  let mut options = ClientOptions::parse(url).await?;
  let db_name = apply_connect_spec(&mut options, spec)?;
  // mongoose: `dbName` option, else the URL's database, else `test`
  let default_database = db_name.or_else(|| options.default_database.clone()).unwrap_or_else(|| "test".to_string());
  let replica_set = options.repl_set_name.clone();
  let read_preference = read_preference_mode(options.selection_criteria.as_ref());
  let client = Client::with_options(options)?;
  client.database(&default_database).run_command(doc! { "ping": 1 }).await?;
  let state = Arc::new(DriverClient { client, default_database: default_database.clone(), replica_set: replica_set.clone() });
  let mut clients = CLIENTS.lock().expect("clients");
  clients.push(Some(state));
  Ok(ConnectInfo { id: (clients.len() - 1) as u32, default_database, replica_set, read_preference })
}

/// Applies `spec` over the URL's options (`connectOptions` win, like in the Node driver); returns
/// its `dbName`.
fn apply_connect_spec(options: &mut ClientOptions, spec: ConnectSpec) -> Result<Option<String>> {
  if let Some(app_name) = spec.app_name {
    options.app_name = Some(app_name);
  }
  if let Some(ms) = spec.connect_timeout_ms {
    options.connect_timeout = Some(Duration::from_millis(ms));
  }
  if let Some(ms) = spec.server_selection_timeout_ms {
    options.server_selection_timeout = Some(Duration::from_millis(ms));
  }
  // the Node driver's pool defaults (maxPoolSize 100, minPoolSize 0)
  options.max_pool_size = Some(spec.max_pool_size.unwrap_or(100));
  options.min_pool_size = Some(spec.min_pool_size.unwrap_or(0));
  if let Some(replica_set) = spec.replica_set {
    options.repl_set_name = Some(replica_set);
  }
  if let Some(mode) = spec.read_preference {
    let read_preference = match mode.as_str() {
      "primary" => ReadPreference::Primary,
      "primaryPreferred" => ReadPreference::PrimaryPreferred { options: None },
      "secondary" => ReadPreference::Secondary { options: None },
      "secondaryPreferred" => ReadPreference::SecondaryPreferred { options: None },
      "nearest" => ReadPreference::Nearest { options: None },
      _ => return Err(LaneError::Driver(format!("unsupported readPreference {mode}"))),
    };
    options.selection_criteria = Some(SelectionCriteria::ReadPreference(read_preference));
  }
  if let Some(retry_reads) = spec.retry_reads {
    options.retry_reads = Some(retry_reads);
  }
  if let Some(ms) = spec.local_threshold_ms {
    options.local_threshold = Some(Duration::from_millis(ms));
  }
  if let Some(ms) = spec.max_idle_time_ms {
    options.max_idle_time = (ms > 0).then(|| Duration::from_millis(ms));
  }
  Ok(spec.db_name)
}

fn read_preference_mode(criteria: Option<&SelectionCriteria>) -> &'static str {
  match criteria {
    Some(SelectionCriteria::ReadPreference(ReadPreference::PrimaryPreferred { .. })) => "primaryPreferred",
    Some(SelectionCriteria::ReadPreference(ReadPreference::Secondary { .. })) => "secondary",
    Some(SelectionCriteria::ReadPreference(ReadPreference::SecondaryPreferred { .. })) => "secondaryPreferred",
    Some(SelectionCriteria::ReadPreference(ReadPreference::Nearest { .. })) => "nearest",
    _ => "primary",
  }
}

pub fn client(id: u32) -> Result<Arc<DriverClient>> {
  CLIENTS
    .lock()
    .expect("clients")
    .get(id as usize)
    .and_then(Clone::clone)
    .ok_or(LaneError::Bail("closed client"))
}

/// Shuts the client's pool down (the adapter's `destroy`).
pub async fn close(id: u32) {
  let state = CLIENTS.lock().expect("clients").get_mut(id as usize).and_then(Option::take);
  if let Some(state) = state {
    state.client.clone().shutdown().await;
  }
}

static PLANS: Mutex<Vec<Arc<Plan>>> = Mutex::new(Vec::new());

pub fn register_plan(text: &str) -> std::result::Result<u32, String> {
  let plan = Plan::parse(text)?;
  let mut plans = PLANS.lock().expect("plans");
  plans.push(Arc::new(plan));
  Ok((plans.len() - 1) as u32)
}

pub fn plan(id: u32) -> Result<Arc<Plan>> {
  PLANS.lock().expect("plans").get(id as usize).cloned().ok_or(LaneError::Bail("unknown plan"))
}

/// The find part of a read (mongoose's `_conditions` and `_optionsForExec()`).
#[derive(Debug, Default)]
pub struct FindSpec {
  pub filter: Document,
  pub sort: Option<Document>,
  pub projection: Option<Document>,
  pub skip: Option<u64>,
  pub limit: Option<i64>,
  pub collation: Option<Collation>,
  pub hint: Option<Hint>,
}

/// The count of a paginated read.
#[derive(Debug)]
pub enum CountSpec {
  None,
  Estimated,
  Documents { filter: Document, hint: Option<Hint>, collation: Option<Collation> },
}

fn collection(state: &DriverClient, database: Option<&str>, name: &str) -> Collection<RawDocumentBuf> {
  state.client.database(database.unwrap_or(&state.default_database)).collection(name)
}

async fn run_count(
  coll: &Collection<RawDocumentBuf>,
  count: CountSpec,
  session: Option<&mut ClientSession>,
) -> Result<Option<u64>> {
  let is_transaction = session.is_some();
  // outside a transaction: a fenced read's own causal session (causal.rs)
  let mut causal = if is_transaction { None } else { causal_session(coll.client()).await? };
  let session = session.or(causal.as_mut());
  Ok(match count {
    CountSpec::None => None,
    // the `count` command is not allowed in a multi-document transaction
    CountSpec::Estimated if is_transaction => return Err(LaneError::Bail("estimated count in a transaction")),
    CountSpec::Estimated => match fenced_estimated_count(coll).await? {
      Some(count) => Some(count),
      None => Some(coll.estimated_document_count().with_options(EstimatedDocumentCountOptions::default()).await?),
    },
    CountSpec::Documents { filter, hint, collation } => {
      let mut options = CountOptions::default();
      options.hint = hint;
      options.collation = collation;
      let action = coll.count_documents(filter).with_options(options);
      Some(match session {
        Some(session) => action.session(session).await?,
        None => action.await?,
      })
    }
  })
}

/// Documents per transform task: larger results are transformed in parallel on the driver
/// runtime, chunk by chunk as the cursor yields them (and joined in order).
const TRANSFORM_CHUNK: usize = 32;

/// Runs the find and writes its documents (transformed) as JSON array elements.
async fn run_find(
  coll: &Collection<RawDocumentBuf>,
  find: FindSpec,
  plan: &Arc<Plan>,
  flags: Flags,
  shape: ReadShape,
  session: Option<&mut ClientSession>,
) -> Result<String> {
  let mut causal = if session.is_none() { causal_session(coll.client()).await? } else { None };
  let session = session.or(causal.as_mut());
  let mut options = FindOptions::default();
  options.sort = find.sort;
  options.projection = find.projection;
  options.skip = find.skip;
  options.limit = find.limit;
  options.collation = find.collation;
  options.hint = find.hint;
  let mut tasks = Vec::new();
  let mut chunk = Vec::with_capacity(TRANSFORM_CHUNK);
  let mut push = |chunk: &mut Vec<RawDocumentBuf>, raw: RawDocumentBuf| {
    chunk.push(raw);
    if chunk.len() == TRANSFORM_CHUNK {
      let docs = std::mem::replace(chunk, Vec::with_capacity(TRANSFORM_CHUNK));
      let plan = plan.clone();
      tasks.push(tokio::spawn(async move { write_docs(&docs, &plan, flags, shape) }));
    }
  };
  match session {
    Some(session) => {
      let mut cursor = coll.find(find.filter).with_options(options).session(&mut *session).await?;
      while cursor.advance(&mut *session).await? {
        push(&mut chunk, cursor.current().to_raw_document_buf());
      }
    }
    None => {
      let mut cursor = coll.find(find.filter).with_options(options).await?;
      while cursor.advance().await? {
        push(&mut chunk, cursor.current().to_raw_document_buf());
      }
    }
  }
  // the last chunk in this task, while the spawned ones run on the other workers
  let tail = write_docs(&chunk, plan, flags, shape)?;
  let mut out = String::new();
  for task in tasks {
    let part = task.await.map_err(|_| LaneError::Bail("transform task failed"))??;
    if !out.is_empty() {
      out.push(',');
    }
    out.push_str(&part);
  }
  if !tail.is_empty() {
    if !out.is_empty() {
      out.push(',');
    }
    out.push_str(&tail);
  }
  Ok(out)
}

/// `docs` transformed, as comma-separated JSON documents.
fn write_docs(docs: &[RawDocumentBuf], plan: &Plan, flags: Flags, shape: ReadShape) -> Result<String> {
  let mut out = String::with_capacity(docs.iter().map(|doc| doc.as_bytes().len()).sum::<usize>() + 16);
  for (index, doc) in docs.iter().enumerate() {
    if index > 0 {
      out.push(',');
    }
    write_doc(&mut out, doc, plan, flags, shape)?;
  }
  Ok(out)
}

/// Decodes and transforms `raw` and writes it as JSON.
fn write_doc(
  out: &mut String,
  raw: &mongodb::bson::RawDocument,
  plan: &Plan,
  flags: Flags,
  shape: ReadShape,
) -> Result<()> {
  let mut doc = decode_document(raw)?;
  transform_read(plan, flags, shape, &mut doc)?;
  write_object(out, &doc)?;
  Ok(())
}

pub struct ReadTarget {
  pub client: u32,
  pub database: Option<String>,
  pub collection: String,
  pub plan: u32,
  pub flags: Flags,
  /// The Rust-owned transaction ([`txn_begin`]) the read runs in.
  pub txn: Option<u32>,
}

/// mongoose-paginate-v2's `Promise.all([countPromise, docsPromise])` (the count started first) plus
/// `leanWithId` and transform: `[count, [docs...]]` (`count` is `null` without a count query).
pub async fn paginate(target: ReadTarget, count: CountSpec, find: Option<FindSpec>) -> Result<String> {
  let state = client(target.client)?;
  let plan = plan(target.plan)?;
  let coll = collection(&state, target.database.as_deref(), &target.collection);
  let shape = ReadShape { lean_with_id: true };
  let (count, docs) = match target.txn {
    // a session runs one statement at a time: the count first (it is started first otherwise)
    Some(txn) => {
      let mut session = txn_session(txn).await?;
      let count = run_count(&coll, count, Some(session.get())).await?;
      let docs = match find {
        Some(find) => run_find(&coll, find, &plan, target.flags, shape, Some(session.get())).await?,
        None => String::new(),
      };
      (count, docs)
    }
    None => {
      let count_future = run_count(&coll, count, None);
      let find_future = async {
        match find {
          Some(find) => run_find(&coll, find, &plan, target.flags, shape, None).await,
          None => Ok(String::new()),
        }
      };
      let (count, docs) = tokio::join!(count_future, find_future);
      (count?, docs?)
    }
  };
  let mut out = String::with_capacity(docs.len() + 32);
  out.push('[');
  match count {
    Some(count) => write_value(&mut out, &V::Num(count as f64))?,
    None => out.push_str("null"),
  }
  out.push_str(",[");
  out.push_str(&docs);
  out.push_str("]]");
  Ok(out)
}

/// `Model.findOne(filter, {}, { lean: true, projection })` plus transform: the document's JSON, or
/// `null`.
pub async fn find_one(target: ReadTarget, find: FindSpec) -> Result<String> {
  let state = client(target.client)?;
  let plan = plan(target.plan)?;
  let coll = collection(&state, target.database.as_deref(), &target.collection);
  let mut options = FindOneOptions::default();
  options.sort = find.sort;
  options.projection = find.projection;
  options.skip = find.skip;
  options.collation = find.collation;
  options.hint = find.hint;
  let action = coll.find_one(find.filter).with_options(options);
  let doc = match target.txn {
    Some(txn) => action.session(txn_session(txn).await?.get()).await?,
    None => match causal_session(coll.client()).await? {
      Some(mut session) => action.session(&mut session).await?,
      None => action.await?,
    },
  };
  let mut out = String::new();
  match doc {
    Some(raw) => write_doc(&mut out, &raw, &plan, target.flags, ReadShape { lean_with_id: false })?,
    None => out.push_str("null"),
  }
  Ok(out)
}

/// `Model.countDocuments(...)` / `Model.estimatedDocumentCount()`.
pub async fn count(
  client_id: u32,
  database: Option<String>,
  collection_name: String,
  count: CountSpec,
  txn: Option<u32>,
) -> Result<u64> {
  let state = client(client_id)?;
  let coll = collection(&state, database.as_deref(), &collection_name);
  let count = match txn {
    Some(txn) => run_count(&coll, count, Some(txn_session(txn).await?.get())).await?,
    None => run_count(&coll, count, None).await?,
  };
  count.ok_or(LaneError::Bail("no count"))
}

/// db-mongodb's `aggregatePaginate`: `Promise.all([Model.aggregate(pipeline, { collation }),
/// countPromise])` plus transform per document: `[count | null, [docs...]]`.
pub async fn aggregate(
  target: ReadTarget,
  pipeline: Vec<Document>,
  collation: Option<Collation>,
  count: CountSpec,
) -> Result<String> {
  let state = client(target.client)?;
  let plan = plan(target.plan)?;
  let coll = collection(&state, target.database.as_deref(), &target.collection);
  let mut options = AggregateOptions::default();
  options.collation = collation;
  let shape = ReadShape { lean_with_id: false };
  let (docs, count) = match target.txn {
    // a session runs one statement at a time: the aggregate first (it is started first otherwise)
    Some(txn) => {
      let mut session = txn_session(txn).await?;
      let session = session.get();
      let mut cursor = coll.aggregate(pipeline).with_options(options).session(&mut *session).await?;
      let mut out = String::new();
      while cursor.advance(&mut *session).await? {
        if !out.is_empty() {
          out.push(',');
        }
        write_doc(&mut out, cursor.current(), &plan, target.flags, shape)?;
      }
      drop(cursor);
      let count = run_count(&coll, count, Some(session)).await?;
      (out, count)
    }
    None => {
      let docs_future = async {
        let mut out = String::new();
        let mut first = true;
        match causal_session(coll.client()).await? {
          Some(mut session) => {
            let mut cursor = coll.aggregate(pipeline).with_options(options).session(&mut session).await?;
            while cursor.advance(&mut session).await? {
              if !first {
                out.push(',');
              }
              first = false;
              write_doc(&mut out, cursor.current(), &plan, target.flags, shape)?;
            }
          }
          None => {
            let mut cursor = coll.aggregate(pipeline).with_options(options).await?;
            while cursor.advance().await? {
              if !first {
                out.push(',');
              }
              first = false;
              write_doc(&mut out, cursor.current(), &plan, target.flags, shape)?;
            }
          }
        }
        Ok::<_, LaneError>(out)
      };
      let (docs, count) = tokio::join!(docs_future, run_count(&coll, count, None));
      (docs?, count?)
    }
  };
  let mut out = String::with_capacity(docs.len() + 32);
  out.push('[');
  match count {
    Some(count) => write_value(&mut out, &V::Num(count as f64))?,
    None => out.push_str("null"),
  }
  out.push_str(",[");
  out.push_str(&docs);
  out.push_str("]]");
  Ok(out)
}

/// A command on the client's database (index builds, `create`, `dropDatabase`, ...), returning
/// the raw reply, or the error as JSON `{ message, code?, codeName? }` (the server's code, which
/// mongoose / db-mongodb branch on, e.g. 48 `NamespaceExists`).
pub async fn command(
  client_id: u32,
  database: Option<String>,
  command: Document,
) -> std::result::Result<Document, String> {
  let state = client(client_id).map_err(|e| serde_json::json!({ "message": e.to_string() }).to_string())?;
  let database = state.client.database(database.as_deref().unwrap_or(&state.default_database));
  let touched = written::of_document(&command);
  written::note(client_id, &touched);
  let reply = database.run_command(command).await;
  written::note(client_id, &touched);
  reply.map_err(|error| {
    let mut out = serde_json::json!({ "message": error.to_string() });
    if let mongodb::error::ErrorKind::Command(command_error) = error.kind.as_ref() {
      out["code"] = serde_json::json!(command_error.code);
      out["codeName"] = serde_json::json!(command_error.code_name);
      out["message"] = serde_json::json!(command_error.message);
    }
    out.to_string()
  })
}

/// One Rust-owned transaction (RUST_PERF_PLAN.md D4, prototype behind `PAYLOAD_MONGO_RUST_TXN`,
/// off by default): its session and transaction start with its first statement (the Node driver
/// sends `startTransaction` with the first command too), so beginning one is synchronous.
struct Txn {
  client: u32,
  session: Arc<tokio::sync::Mutex<Option<ClientSession>>>,
  /// what its commands may change (noted again when it commits: `written`)
  touched: Mutex<written::Touched>,
}

impl Txn {
  /// Notes `touched` for a command of this transaction (when it starts / ends).
  fn note(&self, touched: &written::Touched) {
    if !touched.is_empty() {
      written::note(self.client, touched);
      self.touched.lock().expect("txn touched").add(touched);
    }
  }
}

static NEXT_TXN: AtomicU32 = AtomicU32::new(1);

fn txns() -> &'static Mutex<HashMap<u32, Arc<Txn>>> {
  static TXNS: OnceLock<Mutex<HashMap<u32, Arc<Txn>>>> = OnceLock::new();
  TXNS.get_or_init(Default::default)
}

fn txn(id: u32) -> Option<Arc<Txn>> {
  txns().lock().expect("txns").get(&id).cloned()
}

/// Registers a transaction on `client`; returns its id.
pub fn txn_begin(client: u32) -> u32 {
  let id = NEXT_TXN.fetch_add(1, Ordering::Relaxed);
  txns().lock().expect("txns").insert(id, Arc::new(Txn { client, session: Default::default(), touched: Default::default() }));
  id
}

/// The session of a transaction, locked for one statement (a session runs one at a time).
pub struct TxnSession(tokio::sync::OwnedMutexGuard<Option<ClientSession>>);

impl TxnSession {
  pub fn get(&mut self) -> &mut ClientSession {
    self.0.as_mut().expect("started session")
  }
}

/// The session of the Rust-owned transaction `id`, started with its first statement (the fused
/// read lanes' reads inside it, payload-fuse-mongo).
pub async fn txn_session(id: u32) -> Result<TxnSession> {
  let txn = txn(id).ok_or(LaneError::Bail("unknown transaction"))?;
  let mut guard = txn.session.clone().lock_owned().await;
  if guard.is_none() {
    let state = client(txn.client)?;
    let mut session = state.client.start_session().await?;
    // transactions read from the primary (both drivers reject any other read preference in one);
    // the JS glue owns a transaction only when upstream's would be primary too
    session.start_transaction().selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary)).await?;
    *guard = Some(session);
  }
  Ok(TxnSession(guard))
}

/// Commits (`commit`) or aborts the transaction and ends its session (a transaction that ran no
/// statement has nothing on the server).
pub async fn txn_end(id: u32, commit: bool) -> std::result::Result<(), String> {
  let Some(txn) = txns().lock().expect("txns").remove(&id) else {
    return Ok(());
  };
  let mut guard = txn.session.lock().await;
  let Some(session) = guard.as_mut() else {
    return Ok(());
  };
  let touched = if commit { txn.touched.lock().expect("txn touched").clone() } else { Default::default() };
  written::note(txn.client, &touched);
  let outcome = if commit { session.commit_transaction().await } else { session.abort_transaction().await };
  written::note(txn.client, &touched);
  guard.take();
  outcome.map_err(|error| command_error_json(&error))
}

/// A command in the transaction `id` (its writes): the raw reply, or the error as JSON `{ message,
/// code?, codeName?, errorLabels? }`.
pub async fn txn_command(id: u32, database: Option<String>, command: Document) -> std::result::Result<Document, String> {
  let message = |e: LaneError| serde_json::json!({ "message": e.to_string() }).to_string();
  let owner = txn(id).ok_or_else(|| message(LaneError::Bail("unknown transaction")))?;
  let state = client(owner.client).map_err(message)?;
  let mut session = txn_session(id).await.map_err(message)?;
  let database = state.client.database(database.as_deref().unwrap_or(&state.default_database));
  let touched = written::of_document(&command);
  owner.note(&touched);
  let reply = database.run_command(command).session(session.get()).await;
  owner.note(&touched);
  reply.map_err(|error| command_error_json(&error))
}

fn command_error_json(error: &mongodb::error::Error) -> String {
  let mut out = serde_json::json!({ "message": error.to_string() });
  if let mongodb::error::ErrorKind::Command(command_error) = error.kind.as_ref() {
    out["code"] = serde_json::json!(command_error.code);
    out["codeName"] = serde_json::json!(command_error.code_name);
    out["message"] = serde_json::json!(command_error.message);
  }
  let labels: Vec<&String> = error.labels().iter().collect();
  if !labels.is_empty() {
    out["errorLabels"] = serde_json::json!(labels);
  }
  out.to_string()
}

/// The read transform of documents another driver fetched (the Node driver's `raw: true` results
/// of a read inside a mongoose transaction, concatenated BSON documents): comma-separated JSON
/// documents, like the lane's own reads write them.
pub fn transform_raw(plan_id: u32, flags: Flags, lean_with_id: bool, bytes: &[u8]) -> Result<String> {
  let plan = plan(plan_id)?;
  let shape = ReadShape { lean_with_id };
  let mut out = String::with_capacity(bytes.len() + 16);
  let mut rest = bytes;
  while !rest.is_empty() {
    let length = rest
      .get(..4)
      .map(|prefix| i32::from_le_bytes([prefix[0], prefix[1], prefix[2], prefix[3]]))
      .and_then(|length| usize::try_from(length).ok())
      .filter(|&length| length >= 5 && length <= rest.len())
      .ok_or(LaneError::Bail("malformed raw documents"))?;
    let raw = mongodb::bson::RawDocument::from_bytes(&rest[..length])
      .map_err(|_| LaneError::Bail("malformed raw document"))?;
    if !out.is_empty() {
      out.push(',');
    }
    write_doc(&mut out, raw, &plan, flags, shape)?;
    rest = &rest[length..];
  }
  Ok(out)
}

/// db-mongodb `findDistinct`'s `Model.aggregate(pipeline, { session })` outside a transaction (the
/// Node driver's `aggregate` without options): its documents, untransformed, as the BSON document
/// `{ docs: [...] }`.
pub async fn aggregate_raw(
  client_id: u32,
  database: Option<&str>,
  collection_name: &str,
  pipeline: Vec<Document>,
) -> Result<RawDocumentBuf> {
  let state = client(client_id)?;
  let coll = collection(&state, database, collection_name);
  let mut docs = RawArrayBuf::new();
  match causal_session(coll.client()).await? {
    Some(mut session) => {
      let mut cursor = coll.aggregate(pipeline).session(&mut session).await?;
      while cursor.advance(&mut session).await? {
        docs.push(cursor.current().to_raw_document_buf());
      }
    }
    None => {
      let mut cursor = coll.aggregate(pipeline).await?;
      while cursor.advance().await? {
        docs.push(cursor.current().to_raw_document_buf());
      }
    }
  }
  let mut out = RawDocumentBuf::new();
  out.append("docs", docs);
  Ok(out)
}

/// The raw documents of a find on `collection_name`, inside the Rust-owned transaction `txn` when
/// given (the fused write lanes' nested reads).
pub async fn find_raw(
  client_id: u32,
  database: Option<&str>,
  collection_name: &str,
  find: FindSpec,
  txn: Option<u32>,
) -> Result<Vec<RawDocumentBuf>> {
  let state = client(client_id)?;
  let coll = collection(&state, database, collection_name);
  let mut options = FindOptions::default();
  options.sort = find.sort;
  options.projection = find.projection;
  options.skip = find.skip;
  options.limit = find.limit;
  options.collation = find.collation;
  options.hint = find.hint;
  let mut docs = Vec::new();
  let mut guard = match txn {
    Some(txn) => Some(txn_session(txn).await?),
    None => None,
  };
  let mut causal = if txn.is_none() { causal_session(coll.client()).await? } else { None };
  match guard.as_mut().map(|guard| guard.get()).or(causal.as_mut()) {
    Some(session) => {
      let mut cursor = coll.find(find.filter).with_options(options).session(&mut *session).await?;
      while cursor.advance(&mut *session).await? {
        docs.push(cursor.current().to_raw_document_buf());
      }
    }
    None => {
      let mut cursor = coll.find(find.filter).with_options(options).await?;
      while cursor.advance().await? {
        docs.push(cursor.current().to_raw_document_buf());
      }
    }
  }
  Ok(docs)
}

/// The raw documents of an aggregate on `collection_name` (no options: what `Model.aggregate(
/// pipeline, { session })` sends), inside the Rust-owned transaction `txn` when given (the fused
/// lanes' population of collections with joins).
pub async fn aggregate_docs_raw(
  client_id: u32,
  database: Option<&str>,
  collection_name: &str,
  pipeline: Vec<Document>,
  txn: Option<u32>,
) -> Result<Vec<RawDocumentBuf>> {
  let state = client(client_id)?;
  let coll = collection(&state, database, collection_name);
  let mut docs = Vec::new();
  let mut guard = match txn {
    Some(txn) => Some(txn_session(txn).await?),
    None => None,
  };
  let mut causal = if txn.is_none() { causal_session(coll.client()).await? } else { None };
  match guard.as_mut().map(|guard| guard.get()).or(causal.as_mut()) {
    Some(session) => {
      let mut cursor = coll.aggregate(pipeline).session(&mut *session).await?;
      while cursor.advance(&mut *session).await? {
        docs.push(cursor.current().to_raw_document_buf());
      }
    }
    None => {
      let mut cursor = coll.aggregate(pipeline).await?;
      while cursor.advance().await? {
        docs.push(cursor.current().to_raw_document_buf());
      }
    }
  }
  Ok(docs)
}

/// The raw document of a `findOne` on `collection_name` (the Node driver's `find` with `limit: 1`,
/// `singleBatch: true`), inside the Rust-owned transaction `txn` when given (the fused writes'
/// stored-document read).
pub async fn find_one_raw(
  client_id: u32,
  database: Option<&str>,
  collection_name: &str,
  find: FindSpec,
  txn: Option<u32>,
) -> Result<Option<RawDocumentBuf>> {
  let state = client(client_id)?;
  let coll = collection(&state, database, collection_name);
  let mut options = FindOneOptions::default();
  options.sort = find.sort;
  options.projection = find.projection;
  options.skip = find.skip;
  options.collation = find.collation;
  options.hint = find.hint;
  let action = coll.find_one(find.filter).with_options(options);
  Ok(match txn {
    Some(txn) => action.session(txn_session(txn).await?.get()).await?,
    None => match causal_session(coll.client()).await? {
      Some(mut session) => action.session(&mut session).await?,
      None => action.await?,
    },
  })
}

/// A command (BSON as the caller serialized it) in the Rust-owned transaction `txn` (the fused
/// write lanes).
pub async fn txn_command_raw(
  id: u32,
  database: Option<String>,
  command: RawDocumentBuf,
) -> std::result::Result<Document, String> {
  let message = |e: LaneError| serde_json::json!({ "message": e.to_string() }).to_string();
  let owner = txn(id).ok_or_else(|| message(LaneError::Bail("unknown transaction")))?;
  let state = client(owner.client).map_err(message)?;
  let mut session = txn_session(id).await.map_err(message)?;
  let database = state.client.database(database.as_deref().unwrap_or(&state.default_database));
  let touched = written::of_raw(&command);
  owner.note(&touched);
  let reply = database.run_raw_command(command).session(session.get()).await;
  owner.note(&touched);
  reply.map_err(|error| command_error_json(&error))
}

/// The name of the database commands for `database` run on (`None`: the client's default).
pub fn database_name(client_id: u32, database: Option<&str>) -> Result<String> {
  let state = client(client_id)?;
  Ok(database.unwrap_or(&state.default_database).to_string())
}

/// A command (BSON as the caller serialized it) outside any transaction (statements upstream sends
/// without a session, e.g. the expired-locks delete of `checkDocumentLockStatus`).
pub async fn command_raw(
  client_id: u32,
  database: Option<String>,
  command: RawDocumentBuf,
) -> std::result::Result<Document, String> {
  let state = client(client_id).map_err(|e| serde_json::json!({ "message": e.to_string() }).to_string())?;
  let database = state.client.database(database.as_deref().unwrap_or(&state.default_database));
  let touched = written::of_raw(&command);
  written::note(client_id, &touched);
  let reply = database.run_raw_command(command).await;
  written::note(client_id, &touched);
  reply.map_err(|error| command_error_json(&error))
}

/// What a lane write ([`write`]) resolves with after a successful command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteResult {
  /// `[n, nModified]` of the reply (`insert` / `update` / `delete`).
  Counts,
  /// `findAndModify`: its `value` transformed with the plan, or `null`.
  Value,
  /// `insert` of one document: the inserted `documents[0]` transformed with the plan.
  Inserted,
}

/// A write of the driver lane's write methods (MONGO_DRIVER_CONTRACT.md "Write methods"): the
/// command as the JS glue serialized it (mongoose's cast statement in the Node driver's command
/// shape), outside any transaction, then its result per `result`:
///
/// - `Err(json)`: nothing the reply reports was written. `{ message, code?, codeName?, unsent? }`:
///   `unsent` when nothing was sent; with a `code` the server refused the statement (a command
///   error, or the `writeErrors` of a one-statement write): either way the mongoose lane may run
///   it instead and report upstream's result or error. Without either the outcome is unknown.
/// - `Ok(text)`: `?<relaxed extended JSON of the reply>` when it carries a `writeConcernError` (the
///   write happened), `#<hex BSON>` of the document when the transform bailed (JS transforms it),
///   else the result JSON.
pub async fn write(
  client_id: u32,
  database: Option<String>,
  command: RawDocumentBuf,
  plan_id: Option<u32>,
  flags: Flags,
  result: WriteResult,
) -> std::result::Result<String, String> {
  // nothing was sent: the mongoose lane may run the statement
  let message = |e: LaneError| serde_json::json!({ "message": e.to_string(), "unsent": true }).to_string();
  let plan = match plan_id {
    Some(id) => Some(plan(id).map_err(message)?),
    None => None,
  };
  let inserted = match result {
    WriteResult::Inserted => {
      let documents = command.get_array("documents").map_err(|e| message(LaneError::Driver(e.to_string())))?;
      let first = documents.into_iter().next().and_then(|v| v.ok()).and_then(|v| v.as_document().map(|d| d.to_owned()));
      Some(first.ok_or_else(|| message(LaneError::Bail("insert without documents")))?)
    }
    _ => None,
  };
  let reply = command_raw(client_id, database, command).await?;
  if let Ok(errors) = reply.get_array("writeErrors") {
    let first = errors.first().and_then(|e| e.as_document());
    let code = first.and_then(|e| e.get_i32("code").ok());
    let text = first.and_then(|e| e.get_str("errmsg").ok()).unwrap_or("write error");
    return Err(serde_json::json!({ "message": text, "code": code.unwrap_or(-1) }).to_string());
  }
  if reply.contains_key("writeConcernError") {
    return Ok(format!("?{}", mongodb::bson::Bson::Document(reply).into_relaxed_extjson()));
  }
  let raw = match result {
    WriteResult::Counts => {
      let count = |key: &str| reply.get(key).and_then(mongodb::bson::Bson::as_f64).or_else(|| reply.get_i32(key).ok().map(f64::from)).or_else(|| reply.get_i64(key).ok().map(|n| n as f64)).unwrap_or(0.0);
      return Ok(format!("[{},{}]", count("n"), count("nModified")));
    }
    WriteResult::Value => match reply.get("value") {
      Some(mongodb::bson::Bson::Document(doc)) => {
        RawDocumentBuf::from_document(doc).map_err(|e| message(LaneError::Driver(e.to_string())))?
      }
      _ => return Ok("null".to_string()),
    },
    WriteResult::Inserted => inserted.expect("inserted document"),
  };
  let Some(plan) = plan else {
    return Ok(format!("#{}", hex(raw.as_bytes())));
  };
  let mut out = String::with_capacity(raw.as_bytes().len() + 16);
  match write_doc(&mut out, &raw, &plan, flags, ReadShape { lean_with_id: false }) {
    Ok(()) => Ok(out),
    Err(_) => Ok(format!("#{}", hex(raw.as_bytes()))),
  }
}

fn hex(bytes: &[u8]) -> String {
  const DIGITS: &[u8; 16] = b"0123456789abcdef";
  let mut out = String::with_capacity(bytes.len() * 2);
  for byte in bytes {
    out.push(DIGITS[(byte >> 4) as usize] as char);
    out.push(DIGITS[(byte & 15) as usize] as char);
  }
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  fn applied(spec: ConnectSpec) -> ClientOptions {
    let mut options = ClientOptions::default();
    apply_connect_spec(&mut options, spec).expect("spec applies");
    options
  }

  #[test]
  fn maps_the_production_connect_options() {
    let options = applied(ConnectSpec {
      read_preference: Some("nearest".to_string()),
      retry_reads: Some(true),
      local_threshold_ms: Some(5_000),
      max_idle_time_ms: Some(0),
      ..Default::default()
    });
    assert_eq!(read_preference_mode(options.selection_criteria.as_ref()), "nearest");
    assert_eq!(options.retry_reads, Some(true));
    assert_eq!(options.local_threshold, Some(Duration::from_millis(5_000)));
    // 0 is "never close idle connections", not a zero idle time
    assert_eq!(options.max_idle_time, None);
    assert_eq!(applied(ConnectSpec { max_idle_time_ms: Some(250), ..Default::default() }).max_idle_time, Some(Duration::from_millis(250)));
  }

  #[test]
  fn maps_every_read_preference_mode() {
    for mode in ["primary", "primaryPreferred", "secondary", "secondaryPreferred", "nearest"] {
      let options = applied(ConnectSpec { read_preference: Some(mode.to_string()), ..Default::default() });
      assert_eq!(read_preference_mode(options.selection_criteria.as_ref()), mode);
    }
    assert_eq!(read_preference_mode(applied(ConnectSpec::default()).selection_criteria.as_ref()), "primary");
    let mut options = ClientOptions::default();
    assert!(apply_connect_spec(&mut options, ConnectSpec { read_preference: Some("Nearest".to_string()), ..Default::default() }).is_err());
  }
}
