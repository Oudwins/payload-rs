//! Per-document work of one call split across threads: the `afterRead` traversal of documents
//! nothing is populated from (no state crosses documents) and the result JSON of large arrays.
//! Each thread takes a contiguous run of the items and the results are joined in item order, so
//! the output is the sequential one; the first error in item order is the call's error.

use std::sync::{Mutex, OnceLock};

use crate::write;

/// The threads for `len` items (1: run inline): one per 32 items from 64 items, at most
/// `PAYLOAD_RS_FUSE_PAR_THREADS` (default a third of the cores, 1 to 4; `1` keeps everything on the
/// calling thread). `PAYLOAD_RS_FUSE_PAR_MIN=<n>`: from `n` items, one per `n / 2` (the lane suites
/// lower it so that their small results take this path).
pub(crate) fn threads(len: usize) -> usize {
  static LIMITS: OnceLock<(usize, usize)> = OnceLock::new();
  let (max, min) = *LIMITS.get_or_init(|| {
    let var = |name: &str| std::env::var(name).ok().and_then(|v| v.parse::<usize>().ok()).filter(|&n| n > 0);
    let max = var("PAYLOAD_RS_FUSE_PAR_THREADS")
      .unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |n| n.get() / 3).clamp(1, 4));
    (max, var("PAYLOAD_RS_FUSE_PAR_MIN").unwrap_or(64))
  });
  if len < min {
    return 1;
  }
  (len / (min / 2).max(1)).clamp(1, max)
}

/// `f` on `threads` contiguous runs of `items` (the first on this thread), results in item order.
pub(crate) fn map_chunks_mut<T: Send, R: Send>(items: &mut [T], threads: usize, f: impl Fn(&mut [T]) -> R + Sync) -> Vec<R> {
  let size = items.len().div_ceil(threads.max(1)).max(1);
  run(items.chunks_mut(size).collect(), f)
}

/// [`map_chunks_mut`] on shared items.
pub(crate) fn map_chunks<T: Sync, R: Send>(items: &[T], threads: usize, f: impl Fn(&[T]) -> R + Sync) -> Vec<R> {
  let size = items.len().div_ceil(threads.max(1)).max(1);
  run(items.chunks(size).collect(), f)
}

/// `f` of each chunk, the first on this thread and the others on scoped threads (a thread that
/// cannot start leaves its chunk to this one). The writer's thread state (canonical text, raw
/// leaves) is the caller's on every thread.
fn run<C: Send, R: Send>(chunks: Vec<C>, f: impl Fn(C) -> R + Sync) -> Vec<R> {
  let context = write::context();
  let mut chunks = chunks.into_iter();
  let Some(first) = chunks.next() else { return Vec::new() };
  let slots: Vec<Mutex<Option<C>>> = chunks.map(|chunk| Mutex::new(Some(chunk))).collect();
  let take = |slot: &Mutex<Option<C>>| slot.lock().unwrap_or_else(|e| e.into_inner()).take();
  std::thread::scope(|scope| {
    let handles: Vec<_> = slots
      .iter()
      .map(|slot| {
        let (f, take, context) = (&f, &take, context.clone());
        std::thread::Builder::new()
          .spawn_scoped(scope, move || take(slot).map(|chunk| write::with_context(context, || f(chunk))))
          .ok()
      })
      .collect();
    let mut out = Vec::with_capacity(slots.len() + 1);
    out.push(f(first));
    for (slot, handle) in slots.iter().zip(handles) {
      let done = handle.and_then(|handle| handle.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic)));
      match done {
        Some(result) => out.push(result),
        None => {
          if let Some(chunk) = take(slot) {
            out.push(f(chunk));
          }
        }
      }
    }
    out
  })
}

/// Drops `value` (a large result's tree) on a background thread.
pub(crate) fn drop_later<T: Send + 'static>(value: T) {
  type Garbage = Box<dyn Send>;
  static DROPPER: OnceLock<Option<Mutex<std::sync::mpsc::Sender<Garbage>>>> = OnceLock::new();
  let dropper = DROPPER.get_or_init(|| {
    let (tx, rx) = std::sync::mpsc::channel::<Garbage>();
    std::thread::Builder::new()
      .name("payload-fuse-drop".to_string())
      .spawn(move || rx.into_iter().for_each(drop))
      .ok()
      .map(|_| Mutex::new(tx))
  });
  let garbage: Garbage = Box::new(value);
  if let Some(tx) = dropper {
    // a closed channel hands the value back: dropped here
    let _ = tx.lock().unwrap_or_else(|e| e.into_inner()).send(garbage);
  }
}

#[cfg(test)]
mod tests {
  use std::sync::Arc;

  use payload_engine::js::{JsVal, Obj};

  use crate::write;

  fn doc(i: usize) -> JsVal {
    let mut obj = Obj::new();
    obj.insert("id".into(), JsVal::Str(Arc::from(format!("{i:024x}"))));
    obj.insert("n".into(), JsVal::Num(i as f64 / 3.0));
    obj.insert("tags".into(), JsVal::Arr(Arc::new((0..i % 5).map(|t| JsVal::Num(t as f64)).collect::<Vec<_>>().into())));
    JsVal::obj(obj)
  }

  #[test]
  fn chunks_keep_item_order() {
    let items: Vec<usize> = (0..1000).collect();
    for threads in 1..6 {
      let parts = super::map_chunks(&items, threads, |chunk| chunk.to_vec());
      assert_eq!(parts.concat(), items);
      let mut owned = items.clone();
      let parts = super::map_chunks_mut(&mut owned, threads, |chunk| {
        chunk.iter_mut().for_each(|n| *n *= 2);
        chunk.len()
      });
      assert_eq!(parts.iter().sum::<usize>(), 1000);
      assert_eq!(owned, items.iter().map(|n| n * 2).collect::<Vec<_>>());
    }
  }

  #[test]
  fn large_arrays_write_the_sequential_text() {
    for len in [0, 1, 63, 64, 65, 200, 1001] {
      let docs: Vec<JsVal> = (0..len).map(doc).collect();
      let mut page = Obj::new();
      page.insert("docs".into(), JsVal::Arr(Arc::new(docs.clone().into())));
      page.insert("totalDocs".into(), JsVal::Num(len as f64));
      let page = JsVal::obj(page);
      let mut expected = String::from("{\"docs\":[");
      for (i, item) in docs.iter().enumerate() {
        if i > 0 {
          expected.push(',');
        }
        write::write(item, &mut expected, 2).unwrap();
      }
      expected.push_str(&format!("],\"totalDocs\":{len}}}"));
      assert_eq!(write::to_json(&page).unwrap(), expected);
    }
  }

  #[test]
  fn the_first_failing_item_is_the_error() {
    let mut docs: Vec<JsVal> = (0..300).map(doc).collect();
    docs[290] = JsVal::Num(f64::NAN);
    docs[150] = JsVal::Undefined;
    let page = JsVal::Arr(Arc::new(docs.into()));
    assert_eq!(write::to_json(&page).unwrap_err().0, "value:undefined");
  }
}
