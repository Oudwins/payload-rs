//! Node-API entry of the write-side library of the fused MongoDB writes
//! (crates/payload-fuse-write `prepare`, packages/engine-rs/FUSED_WRITES.md section 12).

use napi::bindgen_prelude::*;
use napi_derive::napi;

/// `fuseWritePrepare(planJson, requestJson, stored?)`: runs `prepare_create` / `prepare_update`
/// on one JSON request (`crates/payload-fuse-write/src/prepare/text.rs` documents both texts);
/// `stored` is the stored document's BSON for updates.
#[napi]
pub fn fuse_write_prepare(plan_json: String, request_json: String, stored: Option<BufferSlice>) -> String {
  payload_fuse_write::prepare::prepare_json(&plan_json, &request_json, stored.as_deref())
}

/// `fuseWritePrepareRegistered(planID, requestJson)`: `fuseWritePrepare` of a create with the
/// write plan `fuseWriteRegisterPlan` registered (the split prepare of an upload create with a
/// file, packages/engine-rs/src/fuse-write/upload.ts).
#[napi]
pub fn fuse_write_prepare_registered(plan_id: u32, request_json: String) -> String {
  payload_fuse_write::prepare::prepare_registered_json(plan_id, &request_json)
}

/// `fuseWriteRegisterPlan(planJson)`: registers a write plan (packages/engine-rs/src/fuse-write/
/// writePlan.ts) for the operation drivers (`updateByID`'s prepare runs inside the fused write)
/// and returns its id. Throws on an invalid plan.
#[napi]
pub fn fuse_write_register_plan(plan_json: String) -> Result<u32> {
  payload_fuse_write::prepare::register_write_plan(&plan_json).map_err(Error::from_reason)
}
