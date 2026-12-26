//! Causal reads for the JS read cache (packages/engine-rs/src/mongo-driver/readCache.ts, "causal
//! fill fence"). With a read preference other than `primary` a read may reach a secondary that has
//! not applied a write yet. The cache takes a sync point ([`sync_time`]: the `operationTime` of a
//! `ping` on the primary, which covers every write acknowledged before it was sent) and runs the
//! reads whose results it may keep with that time as their fence ([`reading_after`]): each of their
//! statements outside a transaction runs in its own causally consistent session advanced to it, so
//! MongoDB sends `readConcern: { afterClusterTime }` and the server answering waits until it has
//! applied every write up to the fence before it reads.

use std::future::Future;

use mongodb::bson::{Bson, Timestamp, doc};
use mongodb::options::{ReadPreference, SelectionCriteria};
use mongodb::{Client, ClientSession, Collection};

use crate::client::{LaneError, Result, client};

tokio::task_local! {
  static AFTER: Timestamp;
}

/// A fence as JS passes it: the timestamp's seconds in the high 32 bits, its increment in the low.
fn timestamp(packed: u64) -> Timestamp {
  Timestamp { time: (packed >> 32) as u32, increment: packed as u32 }
}

/// Runs `future` with its reads fenced at `after` (none: as they are).
pub async fn reading_after<F: Future>(after: Option<u64>, future: F) -> F::Output {
  match after {
    Some(after) => AFTER.scope(timestamp(after), future).await,
    None => future.await,
  }
}

/// The fence of the reads running now ([`reading_after`]), if any.
pub fn current_after() -> Option<u64> {
  AFTER.try_with(|ts| (u64::from(ts.time) << 32) | u64::from(ts.increment)).ok()
}

/// The session a statement outside a transaction runs in: a causally consistent one advanced to the
/// fence of [`reading_after`], or none without a fence.
pub async fn causal_session(client: &Client) -> Result<Option<ClientSession>> {
  let Ok(after) = AFTER.try_with(|ts| *ts) else { return Ok(None) };
  let mut session = client.start_session().causal_consistency(true).await?;
  session.advance_operation_time(after);
  Ok(Some(session))
}

/// `Collection::estimated_document_count` takes no session, so a fenced one is its `count` command
/// with `readConcern.afterClusterTime` set by hand (in a causally consistent session, on the
/// collection's read preference): the count, or `None` without a fence.
pub async fn fenced_estimated_count<T: Send + Sync>(coll: &Collection<T>) -> Result<Option<u64>> {
  let Ok(after) = AFTER.try_with(|ts| *ts) else { return Ok(None) };
  let mut session = coll.client().start_session().causal_consistency(true).await?;
  session.advance_operation_time(after);
  let criteria =
    coll.selection_criteria().cloned().unwrap_or(SelectionCriteria::ReadPreference(ReadPreference::Primary));
  let reply = coll
    .client()
    .database(&coll.namespace().db)
    .run_command(doc! { "count": coll.name(), "readConcern": { "afterClusterTime": after } })
    .selection_criteria(criteria)
    .session(&mut session)
    .await;
  let reply = match reply {
    Ok(reply) => reply,
    // the driver's estimated count: a collection that does not exist counts 0
    Err(error) if matches!(error.kind.as_ref(), mongodb::error::ErrorKind::Command(command) if command.code == 26) => {
      return Ok(Some(0));
    }
    Err(error) => return Err(error.into()),
  };
  match reply.get("n") {
    Some(Bson::Int32(n)) if *n >= 0 => Ok(Some(*n as u64)),
    Some(Bson::Int64(n)) if *n >= 0 => Ok(Some(*n as u64)),
    Some(Bson::Double(n)) if *n >= 0.0 && n.fract() == 0.0 => Ok(Some(*n as u64)),
    _ => Err(LaneError::Driver("count without n".to_string())),
  }
}

/// The primary's `operationTime` after a `ping` (packed like [`reading_after`]'s fence): every
/// write acknowledged before the call is at or before it. `None`: the deployment reports no
/// operation time (a standalone server).
pub async fn sync_time(client_id: u32) -> Result<Option<u64>> {
  let state = client(client_id)?;
  let reply = state
    .client
    .database("admin")
    .run_command(doc! { "ping": 1 })
    .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
    .await?;
  match reply.get("operationTime") {
    None => Ok(None),
    Some(Bson::Timestamp(ts)) => Ok(Some((u64::from(ts.time) << 32) | u64::from(ts.increment))),
    Some(_) => Err(LaneError::Driver("operationTime is not a timestamp".to_string())),
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn packs_timestamps() {
    let packed = (7u64 << 32) | 3;
    assert_eq!(timestamp(packed), Timestamp { time: 7, increment: 3 });
  }

  #[test]
  fn the_fence_reaches_nested_blocking_reads() {
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let (outside, inside, nested) = runtime.block_on(async {
      let outside = current_after();
      tokio::spawn(reading_after(Some(42), async {
        let inside = current_after();
        // the fused lanes' population reads: block_in_place + block_on inside the fenced future
        let nested = tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(async { current_after() }));
        let joined = tokio::join!(async { current_after() }, async { current_after() });
        assert_eq!(joined, (Some(42), Some(42)));
        (inside, nested)
      }))
      .await
      .map(|(inside, nested)| (outside, inside, nested))
      .unwrap()
    });
    assert_eq!((outside, inside, nested), (None, Some(42), Some(42)));
  }
}
