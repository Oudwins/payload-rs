//! The session updates of the auth operations (packages/payload/src/auth), on the stored user
//! document: what upstream passes to `payload.db.updateOne` and how db-mongodb and mongoose turn
//! it into the statement's `$set` (FUSED_WRITES.md section 15).
//!
//! - `extend` (refresh.ts `extendSession`, auth/sessions.ts): `user.sessions?.find(({ id }) => id
//!   === sid)`, its `expiresAt` raised to `new Date(Date.now() + sessionExpiration * 1000)` when it
//!   ends earlier, then `{ ...user, sessions: removeExpiredSessions(user.sessions), updatedAt: null }`;
//! - `remove` (logout.ts): `user.sessions = (user.sessions || []).filter((s) => s.id !== sid)`,
//!   `user.updatedAt = null`;
//! - `removeAll` (logout.ts with `allSessions`): `user.sessions = []`, `user.updatedAt = null`.
//!
//! `user` is db-mongodb's `findOne` result (the read transform of the stored document); the update
//! is its write transform (`updatedAt: null` deletes the key) cast by mongoose's `castUpdate`.
//! Anything the JS would do differently (a missing session, a session row that is not an object,
//! an `expiresAt` that is not an ISO date string) bails.

use payload_engine::js::{date_to_iso_string, parse_iso_date};
use payload_mongo_driver::mongodb::bson::Document;

use super::Bail;
use super::heap::{Heap, Node, Ref, V};
use super::mongoose::cast_set_update;
use super::plan::WritePlan;
use super::read::read_document;
use super::transform::transform_write;

pub enum SessionChange {
  /// `extendSession`: `now` is its `Date.now()`, `expired_before` `removeExpiredSessions`' `new Date()`.
  Extend { sid: String, now: f64, expiration_seconds: f64, expired_before: f64 },
  Remove { sid: String },
  RemoveAll,
}

/// The `$set` update of `stored` (the user document) for `change`.
pub fn prepare_session_update(plan: &WritePlan, stored: &Document, change: &SessionChange) -> Result<Document, Bail> {
  let mut heap = Heap::default();
  let user = read_document(plan, &mut heap, stored)?;
  let sessions = heap.get(&V::Ref(user), "sessions");
  let data = match change {
    SessionChange::Extend { sid, now, expiration_seconds, expired_before } => {
      let rows = rows(&heap, &sessions)?.ok_or_else(|| Bail::new("auth:session"))?;
      let session = rows
        .iter()
        .copied()
        .find(|row| heap.get(&V::Ref(*row), "id").as_str() == Some(sid.as_str()))
        .ok_or_else(|| Bail::new("auth:session"))?;
      let expires_at = time_clip(now + expiration_seconds * 1000.0);
      let current = date_value(&heap.get(&V::Ref(session), "expiresAt"))?;
      if current < expires_at {
        heap.set(session, "expiresAt", V::Date(expires_at))?;
      }
      let mut kept = Vec::with_capacity(rows.len());
      for row in rows {
        if date_value(&heap.get(&V::Ref(row), "expiresAt"))? > *expired_before {
          kept.push(V::Ref(row));
        }
      }
      let kept = heap.alloc(Node::Arr(kept));
      let data = heap.spread(user);
      heap.set(data, "sessions", V::Ref(kept))?;
      heap.set(data, "updatedAt", V::Null)?;
      data
    }
    SessionChange::Remove { sid } => {
      let rows = if sessions.truthy() { rows(&heap, &sessions)?.ok_or_else(|| Bail::new("auth:sessions"))? } else { Vec::new() };
      let kept: Vec<V> =
        rows.into_iter().filter(|row| heap.get(&V::Ref(*row), "id").as_str() != Some(sid.as_str())).map(V::Ref).collect();
      let kept = heap.alloc(Node::Arr(kept));
      heap.set(user, "sessions", V::Ref(kept))?;
      heap.set(user, "updatedAt", V::Null)?;
      user
    }
    SessionChange::RemoveAll => {
      let empty = heap.alloc(Node::Arr(Vec::new()));
      heap.set(user, "sessions", V::Ref(empty))?;
      heap.set(user, "updatedAt", V::Null)?;
      user
    }
  };
  // `updatedAt` is `null`: the write transform deletes it and reads no clock
  transform_write(plan, &mut heap, &plan.fields, data, &mut || Err(Bail::new("auth:clock")))?;
  cast_set_update(&heap, &plan.schema, &V::Ref(data))
}

/// The rows of a `sessions` array; `None` when it is not an array (`?.find` / `.filter` would not
/// be Array's). A row that is not an object bails (the destructuring reads differ).
fn rows(heap: &Heap, sessions: &V) -> Result<Option<Vec<Ref>>, Bail> {
  if sessions.is_undef() {
    return Ok(None);
  }
  let items = sessions.as_ref().and_then(|r| heap.arr(r)).ok_or_else(|| Bail::new("auth:sessions"))?;
  items
    .iter()
    .map(|item| item.as_ref().filter(|r| heap.obj(*r).is_some()).ok_or_else(|| Bail::new("auth:sessionRow")))
    .collect::<Result<Vec<_>, _>>()
    .map(Some)
}

/// `new Date(value)`'s time value for a `Date` or the read transform's ISO string.
pub(super) fn date_value(value: &V) -> Result<f64, Bail> {
  match value {
    V::Date(ms) => Ok(*ms),
    V::Str(s) => parse_iso_date(s)
      .filter(|ms| date_to_iso_string(*ms).as_deref() == Some(&**s))
      .ok_or_else(|| Bail::new("auth:expiresAt")),
    _ => Err(Bail::new("auth:expiresAt")),
  }
}

/// ECMAScript `TimeClip` (`new Date(number)`).
fn time_clip(ms: f64) -> f64 {
  if !ms.is_finite() || ms.abs() > 8.64e15 { f64::NAN } else { ms.trunc() + 0.0 }
}
