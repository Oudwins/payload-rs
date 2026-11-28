//! Fused MongoDB writes (packages/engine-rs/FUSED_WRITES.md): the statements of one write
//! operation, in upstream's order, in a transaction the Rust client owns; then the operation's
//! `afterRead` (and population, its nested reads in the same transaction) on the document the
//! statements stored or changed, through the fused read core (crates/payload-fuse-mongo
//! `run_document`); then the commit. No JS runs between the statements.
//!
//! The statements arrive as the commands the Node driver would send (BSON as the TS side
//! serialized them, packages/engine-rs/src/fuse-write).

pub mod bulk;
pub mod by_id;
pub mod ops;
pub mod prepare;
pub mod state;
pub mod unique;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use payload_fuse_mongo::{Gate, MongoReads, Overlap};
use payload_mongo_driver::mongodb::bson::{Bson, Document, RawArrayBuf, RawBsonRef, RawDocument, RawDocumentBuf, rawdoc};
use payload_mongo_driver::{command_raw, database_name, txn_command_raw, txn_end};

/// Which document of a statement the operation's result is read from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResultOf {
  None,
  /// `insert`: the inserted document (`documents[0]`, the stored document).
  Inserted,
  /// `findAndModify`: the reply's `value` (after the update, or the removed document).
  Value,
}

pub struct Statement {
  pub database: Option<String>,
  pub command: RawDocumentBuf,
  /// Inside the operation's transaction; `false`: a statement upstream sends without a session.
  pub in_txn: bool,
  pub result: ResultOf,
}

/// The fused read of the operation's result.
pub struct ResultRead {
  pub plan: u32,
  pub reads: MongoReads,
  pub request_json: String,
}

/// Decodes `{ s: [{ c: <command>, t: <in txn>, r: 0 | 1 | 2, d?: <database> }] }`.
pub fn decode_statements(bytes: &[u8]) -> Result<Vec<Statement>, String> {
  let doc = payload_mongo_driver::mongodb::bson::RawDocument::from_bytes(bytes).map_err(|e| e.to_string())?;
  let list = doc.get_array("s").map_err(|e| e.to_string())?;
  let mut out = Vec::new();
  for item in list {
    let RawBsonRef::Document(item) = item.map_err(|e| e.to_string())? else {
      return Err("statement".to_string());
    };
    let command = item.get_document("c").map_err(|e| e.to_string())?.to_raw_document_buf();
    let in_txn = item.get_bool("t").map_err(|e| e.to_string())?;
    let result = match item.get_i32("r").map_err(|e| e.to_string())? {
      1 => ResultOf::Inserted,
      2 => ResultOf::Value,
      _ => ResultOf::None,
    };
    let database = item.get_str("d").ok().map(str::to_string);
    out.push(Statement { command, database, in_txn, result });
  }
  Ok(out)
}

/// Runs `statements` in order (in transaction `txn` where `in_txn`), then `read` on the result
/// document, then commits. Returns the read's result text (`null` without a read); `!<reason>`
/// when the call must run on the exact lane (nothing is committed: the transaction is aborted);
/// `!!<error JSON>` when the commit failed (its outcome is the error upstream throws).
pub async fn exec(client: u32, txn: u32, statements: Vec<Statement>, read: Option<ResultRead>) -> String {
  exec_shadowed(client, txn, statements, read, None).await.text
}

/// What a fused write produced: the result text (see [`exec`]) and, in the write lane-shadow, the
/// state of the touched collections inside the transaction (which is then aborted, not committed).
pub struct Outcome {
  pub text: String,
  pub state: Option<String>,
  /// updateByID: the prepare's `req.context` writes (`[[key, value], ...]` in the boundary's tree
  /// encoding), replayed by JS on success.
  pub context: Option<String>,
}

/// [`exec`]; with `state` (the write lane-shadow, FUSED_WRITES.md section 9) the touched
/// collections are read inside the transaction after the result read, and the transaction is
/// aborted instead of committed.
pub async fn exec_shadowed(
  client: u32,
  txn: u32,
  statements: Vec<Statement>,
  read: Option<ResultRead>,
  state: Option<(Option<String>, Vec<state::StateRead>)>,
) -> Outcome {
  let text = exec_inner(client, txn, statements, read, state.as_ref()).await;
  match text {
    Ok((text, state)) => Outcome { text, state, context: None },
    Err(text) => Outcome { text, state: None, context: None },
  }
}

async fn exec_inner(
  client: u32,
  txn: u32,
  statements: Vec<Statement>,
  read: Option<ResultRead>,
  state: Option<&(Option<String>, Vec<state::StateRead>)>,
) -> Result<(String, Option<String>), String> {
  let mut result_doc: Option<RawDocumentBuf> = None;
  let written = written_collections(statements.iter().map(|s| &s.command));
  if is_merging() && statements.len() > 1 && statements.iter().all(|s| s.in_txn && s.result != ResultOf::Value) {
    // a create's inserts and latest flip: one `bulkWrite`
    result_doc = statements.iter().rfind(|s| s.result == ResultOf::Inserted).and_then(|s| inserted_document(&s.command));
    let writes = statements.into_iter().map(|s| (s.database, s.command)).collect();
    if let Err(reason) = send_writes(client, txn, writes).await {
      return Err(abort(txn, reason).await);
    }
    return read_and_finish(client, txn, result_doc, read, state, written).await;
  }
  for statement in statements {
    let Statement { command, database, in_txn, result } = statement;
    let inserted = if result == ResultOf::Inserted { inserted_document(&command) } else { None };
    let reply = match send(client, txn, database, command, in_txn).await {
      Ok(reply) => reply,
      Err(reason) => return Err(abort(txn, reason).await),
    };
    match result {
      ResultOf::None => {}
      ResultOf::Inserted => result_doc = inserted,
      ResultOf::Value => {
        result_doc = match reply.get("value") {
          Some(Bson::Document(value)) => match RawDocumentBuf::from_document(value) {
            Ok(raw) => Some(raw),
            Err(_) => return Err(abort(txn, "!statement:value".to_string()).await),
          },
          _ => None,
        }
      }
    }
  }
  read_and_finish(client, txn, result_doc, read, state, written).await
}

/// The result read of `result_doc`, then [`finish`].
async fn read_and_finish(
  client: u32,
  txn: u32,
  result_doc: Option<RawDocumentBuf>,
  read: Option<ResultRead>,
  state: Option<&(Option<String>, Vec<state::StateRead>)>,
  written: Vec<String>,
) -> Result<(String, Option<String>), String> {
  match read {
    Some(read) => read_then_finish(client, txn, read, ResultDocs::One(result_doc), written, &[], state).await,
    None => finish(client, txn, "null".to_string(), state).await,
  }
}

/// The documents a fused write's result read runs on, instead of reading them.
pub(crate) enum ResultDocs {
  /// `findByID`'s document.
  One(Option<RawDocumentBuf>),
  /// `find`'s page (bulk writes; `payload.db.find`'s documents when `lean_with_id`).
  Many(Vec<RawDocumentBuf>, bool),
}

fn result_text(client: u32, read: &ResultRead, docs: &ResultDocs, txn: Option<u32>, overlap: Option<Overlap>) -> String {
  let ResultRead { plan, reads, request_json } = read;
  match docs {
    ResultDocs::One(doc) => payload_fuse_mongo::run_document_with(client, *plan, reads, doc.clone(), request_json, txn, false, overlap),
    ResultDocs::Many(docs, lean_with_id) => {
      payload_fuse_mongo::run_documents_with(client, *plan, reads, docs, request_json, txn, *lean_with_id, overlap)
    }
  }
}

/// The result read of `docs` in the transaction, then [`finish`] (a bail of the read aborts).
/// With [`is_overlapping_read`] the read runs outside the transaction instead, beside the commit
/// (the write lane-shadow: beside its state reads, before the abort); its nested reads of the
/// `written` collections wait for the commit (in the shadow: run in the transaction). A failed
/// commit is the outcome whatever the read did; a read that bails after a commit runs once more
/// (nothing can be rerun on the exact lane once committed), and if it bails again the write
/// throws (the gap of this prototype, DB_LEVERS_PROPOSAL.md). `unserved`: the relationship paths
/// to collections the read does not serve (a value at one bails before the commit).
pub(crate) async fn read_then_finish(
  client: u32,
  txn: u32,
  read: ResultRead,
  docs: ResultDocs,
  written: Vec<String>,
  unserved: &[Vec<String>],
  state: Option<&(Option<String>, Vec<state::StateRead>)>,
) -> Result<(String, Option<String>), String> {
  if !is_overlapping_read() {
    let ResultRead { plan, reads, request_json } = &read;
    let text = match docs {
      ResultDocs::One(doc) => payload_fuse_mongo::run_document(client, *plan, reads, doc, request_json, Some(txn), false),
      ResultDocs::Many(docs, lean_with_id) => {
        payload_fuse_mongo::run_documents(client, *plan, reads, &docs, request_json, Some(txn), lean_with_id)
      }
    };
    if text.starts_with('!') {
      return Err(abort(txn, text).await);
    }
    return finish(client, txn, text, state).await;
  }
  // a read that bails after the commit cannot rerun the write on the exact lane: what can be known
  // before the commit is checked here (a value at a relationship to a collection the read does not
  // serve, which bulk updates do not check before their statements)
  let result_docs: Vec<&RawDocumentBuf> = match &docs {
    ResultDocs::One(doc) => doc.iter().collect(),
    ResultDocs::Many(docs, _) => docs.iter().collect(),
  };
  if result_docs.iter().any(|doc| unserved.iter().any(|path| by_id::holds_value(doc, path))) {
    return Err(abort(txn, "!populate:related".to_string()).await);
  }
  let shared = Arc::new((read, docs));
  let spawn_read = |gate: Gate| {
    let shared = Arc::clone(&shared);
    let overlap = Overlap { written, gate };
    tokio::spawn(async move { result_text(client, &shared.0, &shared.1, None, Some(overlap)) })
  };
  let joined = |text: Result<String, tokio::task::JoinError>| text.unwrap_or_else(|_| "!overlap:join".to_string());
  if let Some((database, reads)) = state {
    let task = spawn_read(Gate::Txn(txn));
    let state = state::read_state(client, database.as_deref(), Some(txn), reads).await;
    let text = joined(task.await);
    let _ = txn_end(txn, false).await;
    if text.starts_with('!') {
      return Err(text);
    }
    return state.map(|state| (text, Some(state))).map_err(|_| "!shadow:state".to_string());
  }
  let (committed_tx, committed_rx) = tokio::sync::watch::channel(None);
  let task = spawn_read(Gate::Committed(committed_rx));
  let committed = txn_end(txn, true).await;
  let _ = committed_tx.send(Some(committed.is_ok()));
  let text = joined(task.await);
  if let Err(error) = committed {
    note_overlap(&format!("commit failed: {error} (read: {})", text.get(..text.len().min(80)).unwrap_or("")));
    return Err(format!("!!{error}"));
  }
  if !text.starts_with('!') {
    return Ok((text, None));
  }
  let (read, docs) = &*shared;
  let again = result_text(client, read, docs, None, None);
  if again.starts_with('!') {
    note_overlap(&format!("committed write, result read bailed twice: {text} / {again}"));
    let message = format!("fused write committed but its result read bailed ({again})");
    return Err(format!("!!{}", serde_json::json!({ "message": message })));
  }
  note_overlap(&format!("committed write, result read bailed once: {text}"));
  Ok((again, None))
}

/// The overlapped read's unusual outcomes, on stderr and appended to
/// `<tmp>/payload-rs-overlap-read-<pid>.log` (the measurement switch only).
fn note_overlap(line: &str) {
  use std::io::Write;
  eprintln!("[payload-rs overlap-read] {line}");
  let path = std::env::temp_dir().join(format!("payload-rs-overlap-read-{}.log", std::process::id()));
  if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
    let _ = writeln!(file, "{line}");
  }
}

/// Whether a fused write's result read runs outside its transaction, beside the commit
/// (`PAYLOAD_RS_FUSE_WRITES_OVERLAP_READ=on`, off by default: a measurement switch,
/// packages/engine-rs/DB_LEVERS_PROPOSAL.md).
pub(crate) fn is_overlapping_read() -> bool {
  static IS_OVERLAPPING: OnceLock<bool> = OnceLock::new();
  *IS_OVERLAPPING.get_or_init(|| std::env::var("PAYLOAD_RS_FUSE_WRITES_OVERLAP_READ").is_ok_and(|value| value == "on"))
}

/// The collections write commands change (each command's first value).
pub(crate) fn written_collections<'a>(commands: impl IntoIterator<Item = &'a RawDocumentBuf>) -> Vec<String> {
  let mut out: Vec<String> = Vec::new();
  for command in commands {
    let first = command.iter().next().and_then(Result::ok).and_then(|(_, value)| value.as_str().map(str::to_string));
    if let Some(collection) = first.filter(|collection| !out.contains(collection)) {
      out.push(collection);
    }
  }
  out
}

/// Sends one statement (in transaction `txn` where `in_txn`, else without a session) and checks
/// its reply; `Err` is the bail reason (the caller aborts).
async fn send(client: u32, txn: u32, database: Option<String>, command: RawDocumentBuf, in_txn: bool) -> Result<Document, String> {
  let reply =
    if in_txn { txn_command_raw(txn, database, command).await } else { command_raw(client, database, command).await };
  let reply = reply.map_err(|error| format!("!statement:{error}"))?;
  if let Some(Bson::Array(errors)) = reply.get("writeErrors") {
    if !errors.is_empty() {
      return Err("!statement:writeErrors".to_string());
    }
  }
  Ok(reply)
}

/// Whether independent statements of a fused write share a round trip (FUSED_WRITES.md section
/// 13, "Merged statements"); `PAYLOAD_RS_FUSE_WRITES_MERGE=off` sends one command per statement
/// (a measurement switch).
pub(crate) fn is_merging() -> bool {
  static IS_MERGING: OnceLock<bool> = OnceLock::new();
  let is_on = *IS_MERGING.get_or_init(|| std::env::var("PAYLOAD_RS_FUSE_WRITES_MERGE").ok().is_none_or(|value| value != "off"));
  is_on && !IS_MERGE_UNSUPPORTED.load(Ordering::Relaxed)
}

/// Set once a server refused a merged command (`bulkWrite` before MongoDB 8.0, a stage some
/// compatible servers lack): the write that sent it bails, the later ones send their statements
/// one by one.
static IS_MERGE_UNSUPPORTED: AtomicBool = AtomicBool::new(false);

/// The bail of a merged command's failure (`!statement:<error JSON>`); a refusal of the command or
/// a stage itself turns merging off for the process.
pub(crate) fn merged_command_failed(error: String) -> String {
  const UNSUPPORTED: [&str; 4] = ["CommandNotFound", "CommandNotSupported", "OperationNotSupportedInTransaction", "Location40324"];
  if let Ok(error) = serde_json::from_str::<serde_json::Value>(&error) {
    let code = error.get("code").and_then(serde_json::Value::as_i64);
    let name = error.get("codeName").and_then(serde_json::Value::as_str);
    if matches!(code, Some(59 | 115 | 263 | 40324)) || name.is_some_and(|name| UNSUPPORTED.contains(&name)) {
      IS_MERGE_UNSUPPORTED.store(true, Ordering::Relaxed);
    }
  }
  format!("!statement:{error}")
}

/// Sends write commands (`insert` / `update` / `delete`, as the Node driver builds them) in
/// transaction `txn`, in order: when merging and there are several, as one `bulkWrite` command
/// (MongoDB 8.0: the same writes, ordered, one round trip). Each command's affected count (`n`).
pub(crate) async fn send_writes(client: u32, txn: u32, writes: Vec<(Option<String>, RawDocumentBuf)>) -> Result<Vec<i64>, String> {
  if writes.len() > 1 && is_merging() {
    if let Some((command, owners)) = bulk_write_command(client, &writes)? {
      return send_bulk_write(txn, command, &owners, writes.len()).await;
    }
  }
  let mut counts = Vec::with_capacity(writes.len());
  for (database, command) in writes {
    let reply = send(client, txn, database, command, true).await?;
    counts.push(reply.get("n").and_then(count_of).unwrap_or(0));
  }
  Ok(counts)
}

/// The `bulkWrite` command of `writes` and, per op, the index of the write it came from; `None`
/// when a write has an option `bulkWrite` would not apply the same way (it is then sent alone).
fn bulk_write_command(client: u32, writes: &[(Option<String>, RawDocumentBuf)]) -> Result<Option<(RawDocumentBuf, Vec<usize>)>, String> {
  let mut namespaces: Vec<String> = Vec::new();
  let mut ops = RawArrayBuf::new();
  let mut owners = Vec::new();
  for (owner, (database, command)) in writes.iter().enumerate() {
    let Some((kind, collection)) = command.iter().next().and_then(Result::ok).and_then(|(key, value)| Some((key, value.as_str()?))) else {
      return Ok(None);
    };
    let database = database_name(client, database.as_deref()).map_err(|_| "!mongo:client".to_string())?;
    let namespace = format!("{database}.{collection}");
    let ns = match namespaces.iter().position(|known| *known == namespace) {
      Some(index) => index,
      None => {
        namespaces.push(namespace);
        namespaces.len() - 1
      }
    };
    let Some(command_ops) = bulk_ops(command, kind, ns as i32) else { return Ok(None) };
    for op in command_ops {
      ops.push(op);
      owners.push(owner);
    }
  }
  let mut ns_info = RawArrayBuf::new();
  for namespace in namespaces {
    ns_info.push(rawdoc! { "ns": namespace });
  }
  Ok(Some((rawdoc! { "bulkWrite": 1, "ops": ops, "nsInfo": ns_info, "ordered": true, "errorsOnly": false }, owners)))
}

/// The `bulkWrite` ops of one write command: `insert` (`documents`), `update` (`updates`: `q`, `u`
/// a document, `multi`, `upsert`) or `delete` (`deletes`: `q`, `limit`), with `ordered: true` and
/// no other option.
fn bulk_ops(command: &RawDocument, kind: &str, ns: i32) -> Option<Vec<RawDocumentBuf>> {
  let entries_key = match kind {
    "insert" => "documents",
    "update" => "updates",
    "delete" => "deletes",
    _ => return None,
  };
  for item in command {
    let (key, value) = item.ok()?;
    if key != kind && key != entries_key && !(key == "ordered" && value.as_bool() == Some(true)) {
      return None;
    }
  }
  let mut ops = Vec::new();
  for entry in command.get_array(entries_key).ok()? {
    let entry = entry.ok()?.as_document()?;
    if kind == "insert" {
      ops.push(rawdoc! { "insert": ns, "document": entry.to_raw_document_buf() });
      continue;
    }
    let (mut filter, mut mods, mut is_multi, mut is_upsert, mut limit) = (None, None, false, false, None);
    for item in entry {
      let (key, value) = item.ok()?;
      match (kind, key) {
        (_, "q") => filter = Some(value.as_document()?.to_raw_document_buf()),
        ("update", "u") => mods = Some(value.as_document()?.to_raw_document_buf()),
        ("update", "multi") => is_multi = value.as_bool()?,
        ("update", "upsert") => is_upsert = value.as_bool()?,
        ("delete", "limit") => limit = Some(count_of(&Bson::try_from(value.to_raw_bson()).ok()?)?),
        _ => return None,
      }
    }
    let filter = filter?;
    if kind == "update" {
      let mods = mods?;
      ops.push(rawdoc! { "update": ns, "filter": filter, "updateMods": mods, "multi": is_multi, "upsert": is_upsert });
    } else {
      let is_multi = match limit? {
        0 => true,
        1 => false,
        _ => return None,
      };
      ops.push(rawdoc! { "delete": ns, "filter": filter, "multi": is_multi });
    }
  }
  Some(ops)
}

/// Sends a `bulkWrite` (on `admin`) in transaction `txn`; the summed `n` per write (`owners`: the
/// write of each op). Any op error bails, as a write error of the separate commands does.
async fn send_bulk_write(txn: u32, command: RawDocumentBuf, owners: &[usize], writes: usize) -> Result<Vec<i64>, String> {
  let reply = txn_command_raw(txn, Some("admin".to_string()), command).await.map_err(merged_command_failed)?;
  if reply.get("nErrors").and_then(count_of) != Some(0) {
    return Err("!statement:writeErrors".to_string());
  }
  let cursor = reply.get_document("cursor").map_err(|_| "!bulkWrite:cursor")?;
  let results = cursor.get_array("firstBatch").map_err(|_| "!bulkWrite:cursor")?;
  if cursor.get("id").and_then(count_of) != Some(0) || results.len() != owners.len() {
    return Err("!bulkWrite:cursor".to_string());
  }
  let mut counts = vec![0; writes];
  for result in results {
    let result = result.as_document().ok_or("!bulkWrite:result")?;
    let ok = result.get("ok").and_then(count_of);
    let op = result.get("idx").and_then(count_of).and_then(|idx| usize::try_from(idx).ok());
    let (Some(1), Some(op), Some(n)) = (ok, op, result.get("n").and_then(count_of)) else {
      return Err("!statement:writeErrors".to_string());
    };
    counts[*owners.get(op).ok_or("!bulkWrite:result")?] += n;
  }
  Ok(counts)
}

/// An integral count (int32, int64 or a double holding one).
fn count_of(value: &Bson) -> Option<i64> {
  match value {
    Bson::Int32(n) => Some(i64::from(*n)),
    Bson::Int64(n) => Some(*n),
    Bson::Double(n) if n.fract() == 0.0 => Some(*n as i64),
    _ => None,
  }
}

/// After the result read: with `state` (the write lane-shadow) the touched collections are read
/// inside the transaction, which is then aborted; otherwise the commit.
async fn finish(
  client: u32,
  txn: u32,
  text: String,
  state: Option<&(Option<String>, Vec<state::StateRead>)>,
) -> Result<(String, Option<String>), String> {
  if let Some((database, reads)) = state {
    let state = state::read_state(client, database.as_deref(), Some(txn), reads).await;
    let _ = txn_end(txn, false).await;
    return state.map(|state| (text, Some(state))).map_err(|_| "!shadow:state".to_string());
  }
  match txn_end(txn, true).await {
    Ok(()) => Ok((text, None)),
    Err(error) => Err(format!("!!{error}")),
  }
}

fn inserted_document(command: &RawDocumentBuf) -> Option<RawDocumentBuf> {
  let documents = command.get_array("documents").ok()?;
  match documents.into_iter().next()?.ok()? {
    RawBsonRef::Document(doc) => Some(doc.to_raw_document_buf()),
    _ => None,
  }
}

async fn abort(txn: u32, reason: String) -> String {
  let _ = txn_end(txn, false).await;
  reason
}
