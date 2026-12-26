//! napi binding of the fused read lanes (packages/engine-rs/FUSE_CONTRACT.md):
//!
//! ```ts
//! fuseRegisterPlan(planJson: string): number
//! fuseRunSqlite(engine: SqliteEngine, connId: number, blocksAsJSON: boolean | undefined,
//!               limitedBoundParameters: boolean | undefined, requestJson: string): string
//!
//! fuseRunMongo(client: number, transformPlan: number, requestJson: string,
//!              reads: Uint8Array, asBytes?: boolean, txn?: number): Promise<string | Buffer>
//! ```
//!
//! `fuseRunSqlite` runs synchronously: the whole operation is one `payload-sqlite` queue job
//! (the JS thread waits, as for every engine statement). `fuseRunMongo` runs on the MongoDB
//! driver's runtime (the reads, then the fused core) and settles its promise from there; it never
//! rejects. The result is the operation's JSON or `!<reason>` when it bailed; with `asBytes` the
//! JSON comes as a `Buffer` of its UTF-8 bytes (the byte lanes' response body, RUST_HTTP_LANES.md
//! section 6) and a bail stays a string. With `txn` the reads run in that Rust-owned transaction
//! (`mongoDriverTxnBegin`; FUSE_CONTRACT.md section 3).

use napi::bindgen_prelude::{BigInt, Buffer, BufferSlice, Either, Env, Object};
use napi::Result;
use napi_derive::napi;
use payload_fuse_mongo::MongoReads;
use payload_fuse_sqlite::SqliteBackend;
use payload_sqlite::worker;

use crate::engine::SqliteEngineJs;

#[napi]
pub fn fuse_register_plan(plan_json: String) -> Result<u32> {
  payload_fuse::register_plan(&plan_json).map_err(|reason| napi::Error::new(napi::Status::InvalidArg, reason))
}

#[napi]
pub fn fuse_run_sqlite(
  engine: &SqliteEngineJs,
  conn_id: u32,
  blocks_as_json: Option<bool>,
  limited_bound_parameters: Option<bool>,
  request_json: String,
) -> String {
  let (engine, client_id) = engine.fused_target();
  if let Some(client) = client_id {
    if client != conn_id && !worker::same_database(client, conn_id) {
      return "!sqlite:foreign-connection".to_string();
    }
  }
  // `contextJson` of `SqliteEngine.call`: a flag left out keeps the engine's create-time option
  let mut context = serde_json::Map::new();
  if let Some(flag) = blocks_as_json {
    context.insert("blocksAsJSON".into(), flag.into());
  }
  if let Some(flag) = limited_bound_parameters {
    context.insert("limitedBoundParameters".into(), flag.into());
  }
  let context = serde_json::Value::Object(context);
  let backend = SqliteBackend::new(engine, &context);
  payload_fuse::run(&backend, conn_id, &request_json)
}

#[napi]
pub fn fuse_run_mongo<'env>(
  env: &'env Env,
  client: u32,
  transform_plan: u32,
  request_json: String,
  reads: BufferSlice,
  as_bytes: Option<bool>,
  txn: Option<u32>,
  // readCache.ts's causal fill fence (payload-mongo-driver causal.rs), packed `(seconds << 32) | increment`
  after: Option<BigInt>,
) -> Result<Object<'env>> {
  let after = after.map(|after| after.get_u64().1);
  // decoded on the runtime: the JS thread only copies the bytes
  let reads = reads.to_vec();
  let (deferred, promise) = crate::settle::create::<Either<String, Buffer>>(env)?;
  let as_bytes = as_bytes.unwrap_or(false);
  let runtime = payload_mongo_driver::runtime();
  // spawning moves the task's future into its cell on this (JS) thread, and the fused core's
  // future is large: the worker that first polls the task boxes it instead
  if is_spawn_boxed() {
    runtime.spawn(async move {
      let text =
        Box::pin(payload_mongo_driver::reading_after(after, fused_mongo_text(client, transform_plan, reads, request_json, txn))).await;
      let result = text_or_bytes(text, as_bytes);
      deferred.resolve(Box::new(move |_| Ok(result)));
    });
  } else {
    runtime.spawn(async move {
      let text = payload_mongo_driver::reading_after(after, fused_mongo_text(client, transform_plan, reads, request_json, txn)).await;
      let result = text_or_bytes(text, as_bytes);
      deferred.resolve(Box::new(move |_| Ok(result)));
    });
  }
  Ok(promise)
}

async fn fused_mongo_text(client: u32, transform_plan: u32, reads: Vec<u8>, request_json: String, txn: Option<u32>) -> String {
  match MongoReads::decode(&reads) {
    Ok(reads) => payload_fuse_mongo::run(client, transform_plan, reads, request_json, txn).await,
    Err(_) => "!mongo:args".to_string(),
  }
}

/// `PAYLOAD_RS_FUSE_SPAWN_BOXED=off` spawns the fused read's whole future from the JS thread
/// (measurements; the perf suite's `rs-spawn-boxed-off`).
fn is_spawn_boxed() -> bool {
  static IS_BOXED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
  *IS_BOXED.get_or_init(|| std::env::var("PAYLOAD_RS_FUSE_SPAWN_BOXED").ok().is_none_or(|value| value != "off"))
}

/// A fused result as JS receives it: `text` itself, or with `as_bytes` its UTF-8 bytes unless it
/// is a bail (`!<reason>`, always a string).
pub(crate) fn text_or_bytes(text: String, as_bytes: bool) -> Either<String, Buffer> {
  if as_bytes && !text.starts_with('!') {
    Either::B(Buffer::from(text.into_bytes()))
  } else {
    Either::A(text)
  }
}
