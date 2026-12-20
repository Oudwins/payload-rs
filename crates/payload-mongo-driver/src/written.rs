//! The collections the Rust client's commands may have changed, per client, for the JS read cache
//! (packages/engine-rs/src/mongo-driver/readCache.ts). Off until the cache turns it on
//! ([`track`]); then every command the client sends ([`crate::command`], [`crate::command_raw`]
//! and the lane writes on it, [`crate::txn_command`], [`crate::txn_command_raw`]) is noted when it
//! starts and again when it ends, and a commit ([`crate::txn_end`]) notes what its transaction's
//! commands noted, at both ends too. JS takes the notes ([`take`]) before each cache lookup / fill
//! and after each engine call settles.
//!
//! A command names the collection it changes (`insert`, `update`, `delete`, `findAndModify`,
//! `drop`); reads and index / collection DDL change no document and note nothing; anything else
//! (an `aggregate` with `$out` / `$merge`, `dropDatabase`, `renameCollection`, unknown commands)
//! notes every collection.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use mongodb::bson::{Document, RawDocument};

static IS_ON: AtomicBool = AtomicBool::new(false);
/// Clients with notes not taken yet (the lock-free fast path of [`take`]).
static PENDING: AtomicUsize = AtomicUsize::new(0);

fn notes() -> &'static Mutex<HashMap<u32, Touched>> {
  static NOTES: OnceLock<Mutex<HashMap<u32, Touched>>> = OnceLock::new();
  NOTES.get_or_init(Default::default)
}

/// What a command (or a transaction's commands) may change.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Touched {
  pub all: bool,
  pub names: BTreeSet<String>,
}

impl Touched {
  pub fn is_empty(&self) -> bool {
    !self.all && self.names.is_empty()
  }

  pub fn add(&mut self, other: &Touched) {
    self.all |= other.all;
    if !self.all {
      self.names.extend(other.names.iter().cloned());
    }
  }

  fn collection(name: &str) -> Self {
    Self { all: false, names: BTreeSet::from([name.to_string()]) }
  }

  fn every() -> Self {
    Self { all: true, names: BTreeSet::new() }
  }
}

/// Turns the notes on or off (off drops the notes not taken).
pub fn track(on: bool) {
  IS_ON.store(on, Ordering::SeqCst);
  if !on {
    notes().lock().expect("written").clear();
    PENDING.store(0, Ordering::SeqCst);
  }
}

pub fn is_on() -> bool {
  IS_ON.load(Ordering::Relaxed)
}

/// Commands that change no document.
const READS: &[&str] = &[
  "abortTransaction",
  "buildInfo",
  "collStats",
  "commitTransaction",
  "connectionStatus",
  "count",
  "createIndexes",
  "dbStats",
  "distinct",
  "endSessions",
  "explain",
  "find",
  "getMore",
  "getParameter",
  "hello",
  "hostInfo",
  "isMaster",
  "ismaster",
  "killCursors",
  "listCollections",
  "listDatabases",
  "listIndexes",
  "ping",
  "serverStatus",
];

/// Commands that change the documents of the collection they name.
const WRITES: &[&str] = &["collMod", "delete", "drop", "dropIndexes", "findAndModify", "findandmodify", "insert", "update"];

/// The collection of a namespace (`<database>.<collection>`).
fn namespace_collection(ns: &str) -> Option<&str> {
  ns.split_once('.').map(|(_, collection)| collection)
}

/// What the parts of a command besides its name tell: `bulkWrite`'s `nsInfo` namespaces, whether
/// `create` makes a view, whether an `aggregate` writes.
struct Shape<'a> {
  namespaces: Option<Vec<Option<&'a str>>>,
  is_view: bool,
  has_out: bool,
}

fn classify<'a>(name: &str, collection: Option<&str>, shape: impl FnOnce() -> Shape<'a>) -> Touched {
  if name == "aggregate" {
    return if shape().has_out { Touched::every() } else { Touched::default() };
  }
  if name == "create" {
    return match collection {
      _ if !shape().is_view => Touched::default(),
      Some(collection) => Touched::collection(collection),
      None => Touched::every(),
    };
  }
  if name == "bulkWrite" {
    let namespaces = shape().namespaces.unwrap_or_default();
    if namespaces.is_empty() || namespaces.iter().any(Option::is_none) {
      return Touched::every();
    }
    return Touched { all: false, names: namespaces.into_iter().flatten().map(str::to_string).collect() };
  }
  if READS.contains(&name) {
    return Touched::default();
  }
  match collection {
    Some(collection) if WRITES.contains(&name) => Touched::collection(collection),
    _ => Touched::every(),
  }
}

/// What `command` may change (nothing while the notes are off).
pub fn of_raw(command: &RawDocument) -> Touched {
  if !is_on() {
    return Touched::default();
  }
  let Some(Ok((name, value))) = command.into_iter().next() else {
    return Touched::every();
  };
  classify(name, value.as_str(), || Shape {
    namespaces: command.get_array("nsInfo").ok().map(|infos| {
      infos
        .into_iter()
        .map(|info| {
          info.ok().and_then(|info| info.as_document()).and_then(|info| info.get_str("ns").ok()).and_then(namespace_collection)
        })
        .collect()
    }),
    is_view: command.get("viewOn").ok().flatten().is_some() || command.get("pipeline").ok().flatten().is_some(),
    has_out: command.get_array("pipeline").ok().is_none_or(|pipeline| {
      pipeline.into_iter().any(|stage| {
        stage.ok().and_then(|stage| stage.as_document()).is_none_or(|stage| {
          stage.into_iter().any(|entry| entry.is_ok_and(|(key, _)| key == "$out" || key == "$merge"))
        })
      })
    }),
  })
}

/// What `command` may change (nothing while the notes are off).
pub fn of_document(command: &Document) -> Touched {
  if !is_on() {
    return Touched::default();
  }
  let Some((name, value)) = command.iter().next() else {
    return Touched::every();
  };
  classify(name, value.as_str(), || Shape {
    namespaces: command.get_array("nsInfo").ok().map(|infos| {
      infos
        .iter()
        .map(|info| info.as_document().and_then(|info| info.get_str("ns").ok()).and_then(namespace_collection))
        .collect()
    }),
    is_view: command.contains_key("viewOn") || command.contains_key("pipeline"),
    has_out: command.get_array("pipeline").map_or(true, |pipeline| {
      pipeline.iter().any(|stage| {
        stage.as_document().is_none_or(|stage| stage.contains_key("$out") || stage.contains_key("$merge"))
      })
    }),
  })
}

/// Notes that `client`'s data in `touched` may have changed.
pub fn note(client: u32, touched: &Touched) {
  if touched.is_empty() || !is_on() {
    return;
  }
  let mut notes = notes().lock().expect("written");
  let entry = notes.entry(client).or_insert_with(|| {
    PENDING.fetch_add(1, Ordering::SeqCst);
    Touched::default()
  });
  entry.add(touched);
}

/// Takes `client`'s notes: `None` when there are none.
pub fn take(client: u32) -> Option<Touched> {
  if PENDING.load(Ordering::SeqCst) == 0 {
    return None;
  }
  let taken = notes().lock().expect("written").remove(&client);
  if taken.is_some() {
    PENDING.fetch_sub(1, Ordering::SeqCst);
  }
  taken
}

#[cfg(test)]
mod tests {
  use super::*;
  use mongodb::bson::{RawDocumentBuf, doc};

  #[test]
  fn classifies_commands() {
    track(true);
    let raw = |d: Document| of_raw(&RawDocumentBuf::from_document(&d).unwrap());
    assert_eq!(raw(doc! { "insert": "posts", "documents": [] }), Touched::collection("posts"));
    assert_eq!(of_document(&doc! { "findAndModify": "a", "query": {} }), Touched::collection("a"));
    assert_eq!(raw(doc! { "find": "posts" }), Touched::default());
    assert_eq!(raw(doc! { "createIndexes": "posts" }), Touched::default());
    assert_eq!(raw(doc! { "aggregate": "posts", "pipeline": [{ "$match": {} }] }), Touched::default());
    assert_eq!(raw(doc! { "aggregate": "posts", "pipeline": [{ "$out": "x" }] }), Touched::every());
    assert_eq!(of_document(&doc! { "aggregate": "p", "pipeline": [{ "$merge": "x" }] }), Touched::every());
    assert_eq!(of_document(&doc! { "dropDatabase": 1 }), Touched::every());
    // DDL that changes what reads return
    assert_eq!(raw(doc! { "collMod": "posts", "validator": {} }), Touched::collection("posts"));
    assert_eq!(raw(doc! { "dropIndexes": "posts", "index": "*" }), Touched::collection("posts"));
    assert_eq!(raw(doc! { "create": "posts" }), Touched::default());
    assert_eq!(raw(doc! { "create": "v", "viewOn": "posts", "pipeline": [] }), Touched::collection("v"));
    assert_eq!(of_document(&doc! { "create": "v", "viewOn": "posts" }), Touched::collection("v"));
    // merged fused writes: the namespaces they name, not every collection
    let bulk = doc! { "bulkWrite": 1, "ops": [], "nsInfo": [{ "ns": "db.posts" }, { "ns": "db._posts_versions" }] };
    let both = Touched { all: false, names: BTreeSet::from(["posts".to_string(), "_posts_versions".to_string()]) };
    assert_eq!(raw(bulk.clone()), both);
    assert_eq!(of_document(&bulk), both);
    assert_eq!(raw(doc! { "bulkWrite": 1, "ops": [] }), Touched::every());
    assert_eq!(raw(doc! { "bulkWrite": 1, "nsInfo": [{ "ns": "nodot" }] }), Touched::every());
    assert_eq!(raw(doc! { "renameCollection": "a.b", "to": "a.c" }), Touched::every());
    note(7, &Touched::collection("a"));
    note(7, &Touched::collection("b"));
    let taken = take(7).unwrap();
    assert_eq!(taken.names.len(), 2);
    assert!(take(7).is_none());
    track(false);
    assert_eq!(raw(doc! { "insert": "posts" }), Touched::default());
  }
}
