//! Node-API binding of the MongoDB driver lane (crates/payload-mongo-driver), included into
//! payload-node with `#[path]`. Contract: packages/engine-rs/MONGO_DRIVER_CONTRACT.md "napi surface".
//!
//! Every lane call returns a promise settled from the driver runtime through a deferred (one
//! wake-up of the JS thread, crate::settle). A lane call never rejects: it resolves with the
//! result JSON text, or with `"!<reason>"` when it must be re-run on the mongoose lane (JSON text
//! never starts with `!`).

use std::sync::atomic::{AtomicU64, Ordering};

use napi::bindgen_prelude::*;
use napi_derive::napi;

use payload_mongo_driver::{ConnectSpec, LaneError, ReadTarget};

/// The driver lane API version (MONGO_DRIVER_CONTRACT.md); the glue requires it.
const API_VERSION: u32 = 2;

static CALLS: AtomicU64 = AtomicU64::new(0);
static SERVED: AtomicU64 = AtomicU64::new(0);
static BAILED: AtomicU64 = AtomicU64::new(0);

#[napi]
pub fn mongo_driver_api_version() -> u32 {
  API_VERSION
}

/// Lane calls made / served by the driver / handed back to the mongoose lane, in this process.
#[napi]
pub fn mongo_driver_stats() -> Vec<f64> {
  [&CALLS, &SERVED, &BAILED].iter().map(|c| c.load(Ordering::Relaxed) as f64).collect()
}

fn spawn_lane<'env>(
  env: &'env Env,
  job: impl std::future::Future<Output = std::result::Result<String, LaneError>> + Send + 'static,
) -> Result<Object<'env>> {
  CALLS.fetch_add(1, Ordering::Relaxed);
  let (deferred, promise) = crate::settle::create::<String>(env)?;
  payload_mongo_driver::runtime().spawn(async move {
    let text = match job.await {
      Ok(text) => {
        SERVED.fetch_add(1, Ordering::Relaxed);
        text
      }
      Err(error) => {
        BAILED.fetch_add(1, Ordering::Relaxed);
        format!("!{error}")
      }
    };
    deferred.resolve(Box::new(move |_| Ok(text)));
  });
  Ok(promise)
}

fn target(client: u32, plan: u32, args: &payload_mongo_driver::ReadArgs) -> ReadTarget {
  ReadTarget {
    client,
    collection: args.collection.clone(),
    database: args.database.clone(),
    flags: args.flags,
    plan,
    txn: args.txn,
  }
}

/// `connect(url, spec)`: resolves with `{ id, defaultDatabase, replicaSet, readPreference }` (JSON), rejects with
/// the driver's error message.
#[napi]
pub fn mongo_driver_connect<'env>(env: &'env Env, url: String, spec_json: String) -> Result<Object<'env>> {
  let spec: serde_json::Value =
    serde_json::from_str(&spec_json).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
  let string = |key: &str| spec.get(key).and_then(serde_json::Value::as_str).map(str::to_string);
  let number = |key: &str| spec.get(key).and_then(serde_json::Value::as_u64);
  let connect_spec = ConnectSpec {
    app_name: string("appName"),
    connect_timeout_ms: number("connectTimeoutMS"),
    db_name: string("dbName"),
    max_pool_size: number("maxPoolSize").map(|n| n as u32),
    min_pool_size: number("minPoolSize").map(|n| n as u32),
    replica_set: string("replicaSet"),
    server_selection_timeout_ms: number("serverSelectionTimeoutMS"),
    read_preference: string("readPreference"),
    retry_reads: spec.get("retryReads").and_then(serde_json::Value::as_bool),
    local_threshold_ms: number("localThresholdMS"),
    max_idle_time_ms: number("maxIdleTimeMS"),
  };
  let (deferred, promise) = crate::settle::create::<String>(env)?;
  payload_mongo_driver::runtime().spawn(async move {
    match payload_mongo_driver::connect(&url, connect_spec).await {
      Ok(info) => {
        let text = serde_json::json!({
          "id": info.id,
          "defaultDatabase": info.default_database,
          "replicaSet": info.replica_set,
          "readPreference": info.read_preference,
        })
        .to_string();
        deferred.resolve(Box::new(move |_| Ok(text)));
      }
      Err(error) => deferred.reject(Error::new(Status::GenericFailure, error.to_string())),
    }
  });
  Ok(promise)
}

#[napi]
pub fn mongo_driver_close<'env>(env: &'env Env, client: u32) -> Result<Object<'env>> {
  let (deferred, promise) = crate::settle::create::<()>(env)?;
  payload_mongo_driver::runtime().spawn(async move {
    payload_mongo_driver::close(client).await;
    deferred.resolve(Box::new(|_| Ok(())));
  });
  Ok(promise)
}

/// Registers a transform plan (MONGO_DRIVER_CONTRACT.md "Transform plans"); returns its id.
#[napi]
pub fn mongo_driver_register_plan(plan_json: String) -> Result<u32> {
  payload_mongo_driver::register_plan(&plan_json).map_err(|e| Error::new(Status::InvalidArg, e))
}

fn read_args(args: &[u8]) -> std::result::Result<payload_mongo_driver::ReadArgs, LaneError> {
  payload_mongo_driver::read_args(args)
}

/// `Model.paginate(...)` + transform: `[count | null, [docs...]]`.
#[napi]
pub fn mongo_driver_paginate<'env>(env: &'env Env, client: u32, plan: u32, args: BufferSlice) -> Result<Object<'env>> {
  let decoded = read_args(&args);
  spawn_lane(env, async move {
    let args = decoded?;
    let target = target(client, plan, &args);
    payload_mongo_driver::paginate(target, args.count, args.find).await
  })
}

/// `Model.findOne(...)` + transform: the document or `null`.
#[napi]
pub fn mongo_driver_find_one<'env>(env: &'env Env, client: u32, plan: u32, args: BufferSlice) -> Result<Object<'env>> {
  let decoded = read_args(&args);
  spawn_lane(env, async move {
    let mut args = decoded?;
    let target = target(client, plan, &args);
    let find = args.find.take().ok_or(LaneError::Bail("findOne without find"))?;
    payload_mongo_driver::find_one(target, find).await
  })
}

/// `Model.countDocuments(...)` / `Model.estimatedDocumentCount()`: the count as JSON.
#[napi]
pub fn mongo_driver_count<'env>(env: &'env Env, client: u32, args: BufferSlice) -> Result<Object<'env>> {
  let decoded = read_args(&args);
  spawn_lane(env, async move {
    let args = decoded?;
    let count = payload_mongo_driver::count(client, args.database, args.collection, args.count, args.txn).await?;
    Ok(count.to_string())
  })
}

/// `aggregatePaginate`: `Model.aggregate(pipeline)` and its count + transform: `[count | null, [docs...]]`.
#[napi]
pub fn mongo_driver_aggregate<'env>(env: &'env Env, client: u32, plan: u32, args: BufferSlice) -> Result<Object<'env>> {
  let decoded = read_args(&args);
  spawn_lane(env, async move {
    let mut args = decoded?;
    let target = target(client, plan, &args);
    let pipeline = args.pipeline.take().ok_or(LaneError::Bail("aggregate without pipeline"))?;
    let count = std::mem::replace(&mut args.count, payload_mongo_driver::CountSpec::None);
    payload_mongo_driver::aggregate(target, pipeline, args.collation.take(), count).await
  })
}

/// db-mongodb `findDistinct`'s `Model.aggregate(pipeline)` (`ReadArgs` `collection`, `database`,
/// `pipeline`): resolves with the documents as the BSON document `{ docs: [...] }`, rejects with
/// the reason the call runs on the mongoose lane instead (a driver error, malformed arguments).
#[napi]
pub fn mongo_driver_aggregate_raw<'env>(env: &'env Env, client: u32, args: BufferSlice) -> Result<Object<'env>> {
  let decoded = read_args(&args);
  let (deferred, promise) = crate::settle::create::<Buffer>(env)?;
  payload_mongo_driver::runtime().spawn(async move {
    let result = async {
      let mut args = decoded?;
      let pipeline = args.pipeline.take().ok_or(LaneError::Bail("aggregate without pipeline"))?;
      payload_mongo_driver::aggregate_raw(client, args.database.as_deref(), &args.collection, pipeline).await
    };
    match result.await {
      Ok(doc) => {
        let bytes = doc.into_bytes();
        deferred.resolve(Box::new(move |_| Ok(Buffer::from(bytes))));
      }
      Err(error) => deferred.reject(Error::new(Status::GenericFailure, error.to_string())),
    }
  });
  Ok(promise)
}

/// A command (js-bson document) on the client's database (or `database`): resolves with the reply
/// as js-bson bytes, rejects with an Error whose message is `{ message, code?, codeName? }` JSON.
#[napi]
pub fn mongo_driver_command<'env>(
  env: &'env Env,
  client: u32,
  database: Option<String>,
  command: BufferSlice,
) -> Result<Object<'env>> {
  let command = payload_mongo_driver::mongodb::bson::Document::from_reader(&*command).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
  let (deferred, promise) = crate::settle::create::<Buffer>(env)?;
  payload_mongo_driver::runtime().spawn(async move {
    match payload_mongo_driver::command(client, database, command).await {
      Ok(reply) => {
        let mut bytes = Vec::new();
        match reply.to_writer(&mut bytes) {
          Ok(()) => deferred.resolve(Box::new(move |_| Ok(Buffer::from(bytes)))),
          Err(error) => deferred.reject(Error::new(Status::GenericFailure, error.to_string())),
        }
      }
      Err(error) => deferred.reject(Error::new(Status::GenericFailure, error)),
    }
  });
  Ok(promise)
}

/// A write of the lane's write methods (crates/payload-mongo-driver `write`): `command` (js-bson
/// bytes, sent as they are) outside any transaction; `result` 0 = counts, 1 = `findAndModify`'s
/// `value`, 2 = the inserted document, transformed with `plan` (`null`: none, `#<hex>` instead). Resolves with the result
/// text, or `!<error JSON>` (never rejects).
#[napi]
pub fn mongo_driver_write<'env>(
  env: &'env Env,
  client: u32,
  database: Option<String>,
  command: BufferSlice,
  plan: Option<u32>,
  result: u32,
  allow_additional_keys: bool,
) -> Result<Object<'env>> {
  let command = payload_mongo_driver::mongodb::bson::RawDocumentBuf::from_bytes(command.to_vec())
    .map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
  let result = match result {
    0 => payload_mongo_driver::WriteResult::Counts,
    1 => payload_mongo_driver::WriteResult::Value,
    2 => payload_mongo_driver::WriteResult::Inserted,
    _ => return Err(Error::new(Status::InvalidArg, "unknown write result")),
  };
  let flags = payload_mongo_driver::Flags { allow_additional_keys, locale_keep: 0, locale_primary: 0 };
  let (deferred, promise) = crate::settle::create::<String>(env)?;
  payload_mongo_driver::runtime().spawn(async move {
    let text = match payload_mongo_driver::write(client, database, command, plan, flags, result).await {
      Ok(text) => text,
      Err(error) => format!("!{error}"),
    };
    deferred.resolve(Box::new(move |_| Ok(text)));
  });
  Ok(promise)
}

/// Begins a Rust-owned transaction on `client` (RUST_PERF_PLAN.md D4 prototype, off by default):
/// returns its id (reads take it as `txn`, writes run through `mongoDriverTxnCommand`).
#[napi]
pub fn mongo_driver_txn_begin(client: u32) -> u32 {
  payload_mongo_driver::txn_begin(client)
}

/// Commits (`commit`) or aborts a Rust-owned transaction: resolves with `""`, or with the error as
/// `{ message, code?, codeName?, errorLabels? }` JSON.
#[napi]
pub fn mongo_driver_txn_end<'env>(env: &'env Env, txn: u32, commit: bool) -> Result<Object<'env>> {
  let (deferred, promise) = crate::settle::create::<String>(env)?;
  payload_mongo_driver::runtime().spawn(async move {
    let text = payload_mongo_driver::txn_end(txn, commit).await.err().unwrap_or_default();
    deferred.resolve(Box::new(move |_| Ok(text)));
  });
  Ok(promise)
}

/// A command (js-bson document) in a Rust-owned transaction: resolves with the reply as js-bson
/// bytes, rejects with an Error whose message is `{ message, code?, codeName?, errorLabels? }` JSON.
#[napi]
pub fn mongo_driver_txn_command<'env>(
  env: &'env Env,
  txn: u32,
  database: Option<String>,
  command: BufferSlice,
) -> Result<Object<'env>> {
  let command = payload_mongo_driver::mongodb::bson::Document::from_reader(&*command).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
  let (deferred, promise) = crate::settle::create::<Buffer>(env)?;
  payload_mongo_driver::runtime().spawn(async move {
    match payload_mongo_driver::txn_command(txn, database, command).await {
      Ok(reply) => {
        let mut bytes = Vec::new();
        match reply.to_writer(&mut bytes) {
          Ok(()) => deferred.resolve(Box::new(move |_| Ok(Buffer::from(bytes)))),
          Err(error) => deferred.reject(Error::new(Status::GenericFailure, error.to_string())),
        }
      }
      Err(error) => deferred.reject(Error::new(Status::GenericFailure, error)),
    }
  });
  Ok(promise)
}

/// The read transform of a read the Node driver ran inside a mongoose transaction (`raw: true`
/// documents, concatenated): comma-separated JSON documents, or `"!<reason>"` (synchronous: a
/// handful of documents, no I/O).
#[napi]
pub fn mongo_driver_transform(plan: u32, docs: BufferSlice, lean_with_id: bool, allow_additional_keys: bool) -> String {
  let flags = payload_mongo_driver::Flags { allow_additional_keys, locale_keep: 0, locale_primary: 0 };
  match payload_mongo_driver::transform_raw(plan, flags, lean_with_id, &docs) {
    Ok(text) => text,
    Err(error) => format!("!{error}"),
  }
}
