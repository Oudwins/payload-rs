//! Node-API binding of the fused MongoDB writes (crates/payload-fuse-write,
//! packages/engine-rs/FUSED_WRITES.md).

use napi::bindgen_prelude::*;
use napi_derive::napi;

use payload_fuse_mongo::MongoReads;
use payload_fuse_write::{ResultRead, decode_statements, exec};

type Resolver = Box<dyn FnOnce(Env) -> Result<String> + Send>;
type ListResolver = Box<dyn FnOnce(Env) -> Result<Vec<String>> + Send>;
type OpResolver = Box<dyn FnOnce(Env) -> Result<Vec<Either<String, Buffer>>> + Send>;

/// `fuseWriteMongoOp(client, txn, op, plan?, requestJson?, reads?, state?)`: one fused write
/// operation (crates/payload-fuse-write `ops`: the request names the operation and carries its
/// prepared documents, or the Rust prepare's input), its result read and the commit in the
/// Rust-owned transaction `txn`. Resolves with `[text]` (`text` as for `fuseWriteMongo`); with
/// `state` (the write lane-shadow's reads, `{ d?, r: [{ c, f, s? }] }`) with `[text, stateJson]`:
/// the touched collections read inside the transaction, which is then aborted. `updateByID` /
/// `deleteByID` (crates/payload-fuse-write `by_id`, which need the result read) resolve with
/// `[text, stateJson | '', contextWritesJson | '']`, as do `updateMany` / `deleteMany`
/// (crates/payload-fuse-write `bulk`, after `fuseWriteMongoFind` on the same transaction; `text`
/// is the `find` page of the results), and creates whose Rust prepare runs here (`wp`, see
/// crates/payload-fuse-write `ops::decode`) with `[text, stateJson | '', contextWritesJson | '',
/// callerDataJson | '']`. With `asBytes` a `text` that is not a bail comes as a `Buffer` of its
/// UTF-8 bytes (the REST write byte lanes, RUST_HTTP_LANES.md section 6). `functions`: the
/// compiled functions the result read may call (crates/payload-fuse-write `ResultRead::functions`).
/// A `text` `?<reason>` (the write committed, its result read bailed beside the commit) is never
/// bytes and comes with five entries, the fifth the committed documents (crates/payload-fuse-write
/// `Committed`). Never rejects.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn fuse_write_mongo_op<'env>(
  env: &'env Env,
  client: u32,
  txn: u32,
  op: BufferSlice,
  plan: Option<u32>,
  request_json: Option<String>,
  reads: Option<BufferSlice>,
  state: Option<BufferSlice>,
  as_bytes: Option<bool>,
  functions: Option<Vec<u32>>,
) -> Result<Object<'env>> {
  // decoded on the runtime: the JS thread only copies the bytes
  let (op, reads, state) = (op.to_vec(), reads.map(|reads| reads.to_vec()), state.map(|state| state.to_vec()));
  let (deferred, promise) = env.create_deferred::<Vec<Either<String, Buffer>>, OpResolver>()?;
  payload_mongo_driver::runtime().spawn(async move {
    let raw = payload_mongo_driver::mongodb::bson::RawDocument::from_bytes(&op);
    if let Ok(doc) = raw {
      if matches!(doc.get_str("op"), Ok("authSessions")) {
        let state = state.map(|state| payload_fuse_write::state::decode_state_reads(&state));
        let outcome = match (payload_fuse_write::auth::decode(doc), state) {
          (Ok(request), None) => payload_fuse_write::auth::exec(client, txn, request, None).await,
          (Ok(request), Some(Ok(state))) => payload_fuse_write::auth::exec(client, txn, request, Some(state)).await,
          (Err(reason), _) => {
            let _ = payload_mongo_driver::txn_end(txn, false).await;
            vec![format!("!{reason}"), String::new()]
          }
          (_, Some(Err(_))) => {
            let _ = payload_mongo_driver::txn_end(txn, false).await;
            vec!["!fuse-write:args".to_string(), String::new()]
          }
        };
        let outcome: Vec<_> = outcome.into_iter().map(Either::A).collect();
        deferred.resolve(Box::new(move |_| Ok(outcome)));
        return;
      }
    }
    let is_global = matches!(&raw, Ok(doc) if matches!(doc.get_str("op"), Ok("updateGlobal")));
    let by_id = match raw {
      Ok(doc) if matches!(doc.get_str("op"), Ok("updateByID" | "deleteByID" | "updateGlobal" | "restoreVersion")) => {
        Some(payload_fuse_write::by_id::decode(doc))
      }
      _ => None,
    };
    let bulk = match raw {
      Ok(doc) if matches!(doc.get_str("op"), Ok("updateMany" | "deleteMany")) => Some(payload_fuse_write::bulk::decode(doc)),
      _ => None,
    };
    let request = if by_id.is_some() || bulk.is_some() {
      Err("!byID".to_string())
    } else {
      payload_fuse_write::ops::decode(&op)
    };
    let read = match (plan, request_json, reads) {
      (Some(plan), Some(request_json), Some(reads)) => match MongoReads::decode(&reads) {
        Ok(reads) => Ok(Some(ResultRead { plan, reads, request_json, functions: functions.unwrap_or_default() })),
        Err(_) => Err(()),
      },
      _ => Ok(None),
    };
    let state = match state.map(|state| payload_fuse_write::state::decode_state_reads(&state)) {
      Some(Ok(state)) => Ok(Some(state)),
      Some(Err(_)) => Err(()),
      None => Ok(None),
    };
    let outcome = match (bulk, by_id, request, read, state) {
      (Some(Ok(request)), _, _, Ok(Some(read)), Ok(state)) => {
        texts(payload_fuse_write::bulk::exec(client, txn, request, read, state).await, None)
      }
      (Some(request), ..) => {
        let _ = payload_mongo_driver::txn_end(txn, false).await;
        vec![match request {
          Err(reason) => format!("!{reason}"),
          Ok(_) => "!fuse-write:args".to_string(),
        }]
      }
      (None, Some(Ok(request)), _, Ok(Some(read)), Ok(state)) if is_global => {
        let (outcome, caller_data) = payload_fuse_write::by_id::exec_global(client, txn, request, read, state).await;
        texts(outcome, Some(caller_data.unwrap_or_default()))
      }
      (None, Some(Ok(request)), _, Ok(Some(read)), Ok(state)) => {
        texts(payload_fuse_write::by_id::exec(client, txn, request, read, state).await, None)
      }
      (None, Some(request), ..) => {
        let _ = payload_mongo_driver::txn_end(txn, false).await;
        vec![match request {
          Err(reason) => format!("!{reason}"),
          Ok(_) => "!fuse-write:args".to_string(),
        }]
      }
      (None, None, Ok(request), Ok(read), Ok(state)) => {
        let is_prepared_here = request.prepare.is_some();
        let payload_fuse_write::ops::CreateOutcome { outcome, caller_data } =
          payload_fuse_write::ops::exec(client, txn, request, read, state).await;
        if is_prepared_here || outcome.committed.is_some() {
          texts(outcome, Some(caller_data.unwrap_or_default()))
        } else {
          match outcome.state {
            Some(state) => vec![outcome.text, state],
            None => vec![outcome.text],
          }
        }
      }
      (None, None, Err(reason), _, _) => {
        // a request the drivers do not model (e.g. the Rust prepare bailed): the exact lane
        let _ = payload_mongo_driver::txn_end(txn, false).await;
        vec![if reason.starts_with('!') { reason } else { format!("!{reason}") }]
      }
      _ => {
        let _ = payload_mongo_driver::txn_end(txn, false).await;
        vec!["!fuse-write:args".to_string()]
      }
    };
    let as_bytes = as_bytes.unwrap_or(false) && outcome.len() < 5;
    let outcome: Vec<_> = outcome
      .into_iter()
      .enumerate()
      .map(|(i, text)| if i == 0 { crate::fuse::text_or_bytes(text, as_bytes) } else { Either::A(text) })
      .collect();
    deferred.resolve(Box::new(move |_| Ok(outcome)));
  });
  Ok(promise)
}

/// `[text, state | '', context | '']` of `outcome`, then `caller_data` (creates the driver
/// prepares); with [`payload_fuse_write::Outcome::committed`] always five entries, the committed
/// documents last.
fn texts(outcome: payload_fuse_write::Outcome, caller_data: Option<String>) -> Vec<String> {
  let payload_fuse_write::Outcome { text, state, context, committed } = outcome;
  let mut out = vec![text, state.unwrap_or_default(), context.unwrap_or_default()];
  if caller_data.is_some() || committed.is_some() {
    out.push(caller_data.unwrap_or_default());
  }
  if let Some(committed) = committed {
    out.push(committed);
  }
  out
}

/// `fuseWriteMongoVersion(client, txn, collection, filter, database?)`: restoreVersion's version
/// read (crates/payload-fuse-write `by_id::restored_version`) in the Rust-owned transaction `txn`,
/// `filter` the BSON `{ q }` of its cast id filter. Resolves with `[parentHex, statusJson,
/// versionHex]` or `[!reason]` (the transaction is aborted). Never rejects.
#[napi]
pub fn fuse_write_mongo_version<'env>(
  env: &'env Env,
  client: u32,
  txn: u32,
  collection: String,
  filter: BufferSlice,
  database: Option<String>,
) -> Result<Object<'env>> {
  let filter = filter.to_vec();
  let (deferred, promise) = env.create_deferred::<Vec<String>, ListResolver>()?;
  payload_mongo_driver::runtime().spawn(async move {
    let outcome = payload_fuse_write::by_id::restored_version(client, txn, database, collection, &filter).await;
    deferred.resolve(Box::new(move |_| Ok(outcome)));
  });
  Ok(promise)
}

/// `fuseWriteMongoFind(client, txn, plan, requestJson, reads)`: the document read of a bulk fused
/// write (update-many / delete-many: `payload.db.find`, the `find` of `reads`) in the Rust-owned
/// transaction `txn` (crates/payload-fuse-write `bulk::find`). Resolves with `[idsJson, docsHex]`
/// (the documents' ids and their BSON for the operation request) or `[!reason]` (the transaction
/// is aborted). Never rejects.
#[napi]
pub fn fuse_write_mongo_find<'env>(
  env: &'env Env,
  client: u32,
  txn: u32,
  plan: u32,
  request_json: String,
  reads: BufferSlice,
) -> Result<Object<'env>> {
  let reads = reads.to_vec();
  let (deferred, promise) = env.create_deferred::<Vec<String>, ListResolver>()?;
  payload_mongo_driver::runtime().spawn(async move {
    let outcome = match MongoReads::decode(&reads) {
      Ok(reads) => payload_fuse_write::bulk::find(client, txn, &ResultRead { plan, reads, request_json, functions: Vec::new() }).await,
      Err(_) => {
        let _ = payload_mongo_driver::txn_end(txn, false).await;
        vec!["!fuse-write:args".to_string()]
      }
    };
    deferred.resolve(Box::new(move |_| Ok(outcome)));
  });
  Ok(promise)
}

/// `fuseWriteMongoHooked(client, txn, op)`: the database step of a hooked write
/// (crates/payload-fuse-write `hooked`, packages/engine-rs/src/fuse-write/hooked.ts) in the
/// Rust-owned transaction `txn`, which stays open: `op` a create request (`ops::decode`) or an
/// `updateByID` request (`by_id::decode`), its prepare in `st` mode. Resolves with `[hex]` (the
/// result document's BSON) or `[!reason]` (the transaction is aborted); with `state` (the
/// shadow's reads, as for `fuseWriteMongoOp`) `[hex, stateJson]`, the transaction aborted. Never
/// rejects.
#[napi]
pub fn fuse_write_mongo_hooked<'env>(
  env: &'env Env,
  client: u32,
  txn: u32,
  op: BufferSlice,
  state: Option<BufferSlice>,
) -> Result<Object<'env>> {
  let op = op.to_vec();
  let state = state.map(|state| payload_fuse_write::state::decode_state_reads(&state));
  let (deferred, promise) = env.create_deferred::<Vec<String>, ListResolver>()?;
  payload_mongo_driver::runtime().spawn(async move {
    let state = match state {
      None => None,
      Some(Ok(state)) => Some(state),
      Some(Err(_)) => {
        let outcome = aborted(txn, "!shadow:state".to_string()).await;
        deferred.resolve(Box::new(move |_| Ok(outcome)));
        return;
      }
    };
    let raw = payload_mongo_driver::mongodb::bson::RawDocument::from_bytes(&op);
    let outcome = match raw.map(|doc| matches!(doc.get_str("op"), Ok("updateByID" | "deleteByID"))) {
      Ok(true) => match payload_mongo_driver::mongodb::bson::RawDocument::from_bytes(&op).map_err(|e| e.to_string()).and_then(payload_fuse_write::by_id::decode) {
        Ok(request) => payload_fuse_write::hooked::update(client, txn, request, state).await,
        Err(reason) => aborted(txn, format!("!hooked:{reason}")).await,
      },
      Ok(false) => match payload_fuse_write::ops::decode(&op) {
        Ok(request) => payload_fuse_write::hooked::create(client, txn, request, state).await,
        Err(reason) => aborted(txn, format!("!hooked:{reason}")).await,
      },
      Err(_) => aborted(txn, "!hooked:args".to_string()).await,
    };
    deferred.resolve(Box::new(move |_| Ok(outcome)));
  });
  Ok(promise)
}

/// Aborts the Rust-owned transaction `txn`: `[reason]`.
async fn aborted(txn: u32, reason: String) -> Vec<String> {
  let _ = payload_mongo_driver::txn_end(txn, false).await;
  vec![reason]
}

/// `fuseWriteMongoDuplicateSource(client, txn, op, plan, requestJson, reads)`: the first of a
/// fused `duplicate`'s two calls on the Rust-owned transaction `txn` (crates/payload-fuse-write
/// `duplicate`): the source document's read (`reads`, the fused `findByID` request of the source;
/// with drafts first its latest version) and the dry run of the duplicate's prepare (`op`: `{ wp,
/// p, vc?, lv? }`). Resolves with `[kinds, storedHex]` (the readings to take, the source document)
/// or `[!reason]` (the transaction is aborted). Never rejects.
#[napi]
pub fn fuse_write_mongo_duplicate_source<'env>(
  env: &'env Env,
  client: u32,
  txn: u32,
  op: BufferSlice,
  plan: u32,
  request_json: String,
  reads: BufferSlice,
) -> Result<Object<'env>> {
  let (op, reads) = (op.to_vec(), reads.to_vec());
  let (deferred, promise) = env.create_deferred::<Vec<String>, ListResolver>()?;
  payload_mongo_driver::runtime().spawn(async move {
    let outcome = match (payload_fuse_write::duplicate::decode(&op), MongoReads::decode(&reads)) {
      (Ok(request), Ok(reads)) => {
        let read = ResultRead { plan, reads, request_json, functions: Vec::new() };
        payload_fuse_write::duplicate::source(client, txn, request, &read).await
      }
      _ => {
        let _ = payload_mongo_driver::txn_end(txn, false).await;
        vec!["!fuse-write:args".to_string()]
      }
    };
    deferred.resolve(Box::new(move |_| Ok(outcome)));
  });
  Ok(promise)
}

/// `fuseWriteMongoState(client, state)`: the write lane-shadow's reads (`{ d?, r: [...] }`)
/// outside any transaction (the exact lane's side, after its commit), or with `txn` inside that
/// Rust-owned transaction (the hooked write lane's shadow), as canonical extended JSON
/// (crates/payload-fuse-write `state`). Resolves with `!<reason>` on a failure.
#[napi]
pub fn fuse_write_mongo_state<'env>(env: &'env Env, client: u32, state: BufferSlice, txn: Option<u32>) -> Result<Object<'env>> {
  let reads = payload_fuse_write::state::decode_state_reads(&state);
  let (deferred, promise) = env.create_deferred::<String, Resolver>()?;
  payload_mongo_driver::runtime().spawn(async move {
    let text = match reads {
      Ok((database, reads)) => payload_fuse_write::state::read_state(client, database.as_deref(), txn, &reads)
        .await
        .unwrap_or_else(|error| format!("!state:{error}")),
      Err(error) => format!("!state:{error}"),
    };
    deferred.resolve(Box::new(move |_| Ok(text)));
  });
  Ok(promise)
}

/// `fuseWriteMongo(client, txn, statements, plan?, requestJson?, reads?)`: runs the statements of
/// one fused write in the Rust-owned transaction `txn` (`mongoDriverTxnBegin`), the result's
/// fused `findByID` request on the stored document, and the commit. Resolves with the result text,
/// `!<reason>` (aborted, nothing committed: run the exact lane) or `!!<error JSON>` (the commit
/// failed). Never rejects.
#[napi]
pub fn fuse_write_mongo<'env>(
  env: &'env Env,
  client: u32,
  txn: u32,
  statements: BufferSlice,
  plan: Option<u32>,
  request_json: Option<String>,
  reads: Option<BufferSlice>,
) -> Result<Object<'env>> {
  let statements = decode_statements(&statements);
  let read = match (plan, request_json, reads) {
    (Some(plan), Some(request_json), Some(reads)) => Some(MongoReads::decode(&reads).map(|reads| ResultRead { plan, reads, request_json, functions: Vec::new() })),
    _ => None,
  };
  let (deferred, promise) = env.create_deferred::<String, Resolver>()?;
  payload_mongo_driver::runtime().spawn(async move {
    let text = match (statements, read) {
      (Ok(statements), None) => exec(client, txn, statements, None).await,
      (Ok(statements), Some(Ok(read))) => exec(client, txn, statements, Some(read)).await,
      (Err(_), _) | (_, Some(Err(_))) => {
        let _ = payload_mongo_driver::txn_end(txn, false).await;
        "!fuse-write:args".to_string()
      }
    };
    deferred.resolve(Box::new(move |_| Ok(text)));
  });
  Ok(promise)
}
