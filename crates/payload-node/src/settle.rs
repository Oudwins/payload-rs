//! The promises of the driver runtime's calls, settled through one `uv_async_t` per Node.js
//! environment.
//!
//! napi-rs' `Env::create_deferred` creates a threadsafe function per call (an async resource, a
//! `uv_async_t`, an environment cleanup hook) and closes it again when the promise settles: about
//! 10-25 µs of JS-thread time per call. A [`Deferred`] here is a plain `napi_deferred`; settling
//! it queues the resolver on the environment's [`Port`] and wakes the JS thread through the port's
//! one `uv_async_t` (created on first use, referenced only while a call is pending, so an idle port
//! keeps no process alive). On the JS thread each settle runs as in napi-rs' per-call function:
//! inside its own handle scope and callback scope the resolver builds the value, then
//! `napi_resolve_deferred` (or `napi_reject_deferred` for an error), and closing the callback scope
//! drains the ticks and microtasks before the next settle.
//!
//! One wake-up settles the calls queued when it starts; a call settled meanwhile waits for the next
//! turn of the event loop, as a per-call function's handle does. One threadsafe function for every
//! call does not keep that: Node's dispatch of a threadsafe function keeps popping its queue, calls
//! queued while it runs included, for up to 1000 calls before it returns to the event loop. Under
//! concurrent calls the queue never drains (each continuation starts the next call, which settles
//! while the dispatch still runs), so every dispatch runs 1000 settles and their continuations
//! (about 1 s of JS for REST writes) while timers, immediates and sockets wait: a request waiting
//! for one of those stalled for a whole dispatch.
//!
//! A host without libuv's functions (resolved from the process at the first call) keeps napi-rs'
//! per-call deferreds, as does `PAYLOAD_RS_SETTLE_PORT=off`.

use std::cell::RefCell;
use std::ffi::{c_int, c_void};
use std::marker::PhantomData;
use std::ptr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use napi::bindgen_prelude::{Object, ToNapiValue};
use napi::{Env, Error, JsDeferred, JsError, Result, Status, sys};

type Resolver<T> = Box<dyn FnOnce(Env) -> Result<T> + Send>;

/// A pending promise of a call: settle it from any thread, once.
pub struct Deferred<T: ToNapiValue + 'static>(Inner<T>);

enum Inner<T: ToNapiValue + 'static> {
  Port(Pending, PhantomData<fn() -> T>),
  PerCall(JsDeferred<T, Resolver<T>>),
}

/// A promise and its [`Deferred`] (what `Env::create_deferred` returns, on the environment's port).
pub fn create<T: ToNapiValue + 'static>(env: &Env) -> Result<(Deferred<T>, Object<'_>)> {
  let port = if is_port_on() { port_of(env.raw())? } else { None };
  let Some(port) = port else {
    let (deferred, promise) = env.create_deferred::<T, Resolver<T>>()?;
    return Ok((Deferred(Inner::PerCall(deferred)), promise));
  };
  let mut deferred = ptr::null_mut();
  let mut promise = ptr::null_mut();
  check(unsafe { sys::napi_create_promise(env.raw(), &mut deferred, &mut promise) })?;
  if port.pending.fetch_add(1, Ordering::Relaxed) == 0 {
    unsafe { (port.uv.uv_ref)(port.handle as *mut c_void) };
  }
  Ok((
    Deferred(Inner::Port(Pending { deferred: deferred as usize, port: Some(port) }, PhantomData)),
    Object::from_raw(env.raw(), promise),
  ))
}

/// `PAYLOAD_RS_SETTLE_PORT=off` keeps napi-rs' per-call deferreds (the perf suite's
/// `rs-settle-port-off`).
fn is_port_on() -> bool {
  static IS_ON: OnceLock<bool> = OnceLock::new();
  *IS_ON.get_or_init(|| std::env::var("PAYLOAD_RS_SETTLE_PORT").ok().is_none_or(|value| value != "off"))
}

impl<T: ToNapiValue + 'static> Deferred<T> {
  /// Resolves the promise with what `resolver` returns on the JS thread (rejects it with its error).
  pub fn resolve(self, resolver: Resolver<T>) {
    match self.0 {
      Inner::Port(mut pending, _) => pending.queue(Box::new(move |env| {
        resolver(Env::from_raw(env)).and_then(|value| unsafe { T::to_napi_value(env, value) })
      })),
      Inner::PerCall(deferred) => deferred.resolve(resolver),
    }
  }

  /// Rejects the promise with `error`.
  pub fn reject(self, error: Error) {
    match self.0 {
      Inner::Port(mut pending, _) => pending.queue(Box::new(move |_| Err(error))),
      Inner::PerCall(deferred) => deferred.reject(error),
    }
  }
}

type Settle = Box<dyn FnOnce(sys::napi_env) -> Result<sys::napi_value> + Send>;

/// The deferred of a call on a port, until its settle is queued.
struct Pending {
  deferred: usize,
  port: Option<Arc<Port>>,
}

impl Pending {
  fn queue(&mut self, settle: Settle) {
    let Some(port) = self.port.take() else {
      return;
    };
    let mut queue = port.queue.lock().expect("settle port lock");
    if queue.is_closed {
      return;
    }
    queue.items.push(Item { deferred: self.deferred, settle });
    if queue.items.len() == 1 {
      // the first since the JS thread took the queue: wake it (later ones ride on this wake-up)
      unsafe { (port.uv.uv_async_send)(port.handle as *mut c_void) };
    }
  }
}

impl Drop for Pending {
  /// A call dropped without a settle (a panicked task) rejects its promise instead of leaving it
  /// pending.
  fn drop(&mut self) {
    self.queue(Box::new(|_| Err(Error::new(Status::GenericFailure, "the engine dropped the call"))));
  }
}

/// One queued settle: the deferred and what settles it.
struct Item {
  deferred: usize,
  settle: Settle,
}

/// The settles queued for the JS thread; `is_closed` once the environment tore down (a settle
/// after that has no promise left to settle, and the handle is gone).
struct Queue {
  items: Vec<Item>,
  is_closed: bool,
}

/// The wake-up of one environment. `handle` (a `uv_async_t` whose `data` is this port) is only
/// signalled with `queue` locked and not closed, so a settle never touches a closed handle.
struct Port {
  env: usize,
  uv: &'static Uv,
  handle: usize,
  /// calls of this port not settled yet (JS thread only): the handle is referenced while > 0
  pending: AtomicUsize,
  queue: Mutex<Queue>,
  /// the async context (`napi_async_init`) and the reference to its resource object, of the
  /// settles' callback scopes
  async_context: usize,
  resource: usize,
  /// the async cleanup hook closing the handle
  cleanup: AtomicUsize,
}

thread_local! {
  /// The port of the environment on this JS thread.
  static PORT: RefCell<Option<Arc<Port>>> = const { RefCell::new(None) };
}

/// libuv's functions (exported by the Node.js process).
struct Uv {
  uv_handle_size: unsafe extern "C" fn(c_int) -> usize,
  uv_async_init: unsafe extern "C" fn(*mut sys::uv_loop_s, *mut c_void, unsafe extern "C" fn(*mut c_void)) -> c_int,
  uv_async_send: unsafe extern "C" fn(*mut c_void) -> c_int,
  uv_close: unsafe extern "C" fn(*mut c_void, unsafe extern "C" fn(*mut c_void)),
  uv_ref: unsafe extern "C" fn(*mut c_void),
  uv_unref: unsafe extern "C" fn(*mut c_void),
}

/// libuv's `UV_ASYNC` (`uv_handle_type`).
const UV_ASYNC: c_int = 1;

fn uv() -> Option<&'static Uv> {
  static UV: OnceLock<Option<Uv>> = OnceLock::new();
  UV.get_or_init(|| {
    #[cfg(not(any(unix, windows)))]
    return None;
    #[cfg(unix)]
    let host = libloading::os::unix::Library::this();
    #[cfg(windows)]
    let host = libloading::os::windows::Library::this().ok()?;
    // SAFETY: the names are libuv's functions with these signatures; the process keeps them loaded
    unsafe {
      let uv = Uv {
        uv_handle_size: *host.get(b"uv_handle_size\0").ok()?,
        uv_async_init: *host.get(b"uv_async_init\0").ok()?,
        uv_async_send: *host.get(b"uv_async_send\0").ok()?,
        uv_close: *host.get(b"uv_close\0").ok()?,
        uv_ref: *host.get(b"uv_ref\0").ok()?,
        uv_unref: *host.get(b"uv_unref\0").ok()?,
      };
      std::mem::forget(host);
      Some(uv)
    }
  })
  .as_ref()
}

fn check(status: sys::napi_status) -> Result<()> {
  if status == sys::Status::napi_ok {
    Ok(())
  } else {
    Err(Error::new(Status::GenericFailure, format!("settle port: napi status {status}")))
  }
}

/// The port of `env` (`None`: the host has no libuv, or no loop for this environment).
fn port_of(env: sys::napi_env) -> Result<Option<Arc<Port>>> {
  PORT.with(|cell| {
    let mut slot = cell.borrow_mut();
    if let Some(port) = slot.as_ref() {
      if port.env == env as usize {
        return Ok(Some(port.clone()));
      }
    }
    let port = open(env)?;
    if let Some(port) = &port {
      *slot = Some(port.clone());
    }
    Ok(port)
  })
}

fn handle_layout(uv: &Uv) -> std::alloc::Layout {
  let size = unsafe { (uv.uv_handle_size)(UV_ASYNC) };
  std::alloc::Layout::from_size_align(size, 16).expect("uv_async_t layout")
}

/// The port of `env`: its handle on the environment's loop (unreferenced), its async context and
/// the async cleanup hook that closes the handle when the environment tears down.
fn open(env: sys::napi_env) -> Result<Option<Arc<Port>>> {
  let Some(uv) = uv() else {
    return Ok(None);
  };
  let mut event_loop = ptr::null_mut();
  if unsafe { sys::napi_get_uv_event_loop(env, &mut event_loop) } != sys::Status::napi_ok || event_loop.is_null() {
    return Ok(None);
  }
  let mut resource = ptr::null_mut();
  check(unsafe { sys::napi_create_object(env, &mut resource) })?;
  let mut name = ptr::null_mut();
  let label = "payloadEngineSettle";
  check(unsafe { sys::napi_create_string_utf8(env, label.as_ptr().cast(), label.len() as isize, &mut name) })?;
  let mut async_context = ptr::null_mut();
  check(unsafe { sys::napi_async_init(env, resource, name, &mut async_context) })?;
  let mut resource_ref = ptr::null_mut();
  check(unsafe { sys::napi_create_reference(env, resource, 1, &mut resource_ref) })?;
  let layout = handle_layout(uv);
  // a uv_async_t; its first field (`data`) is the port
  let handle = unsafe { std::alloc::alloc_zeroed(layout) };
  if handle.is_null() {
    std::alloc::handle_alloc_error(layout);
  }
  let port = Arc::new(Port {
    env: env as usize,
    uv,
    handle: handle as usize,
    pending: AtomicUsize::new(0),
    queue: Mutex::new(Queue { items: Vec::new(), is_closed: false }),
    async_context: async_context as usize,
    resource: resource_ref as usize,
    cleanup: AtomicUsize::new(0),
  });
  if unsafe { (uv.uv_async_init)(event_loop, handle.cast(), on_wake) } != 0 {
    unsafe { std::alloc::dealloc(handle, layout) };
    return Err(Error::new(Status::GenericFailure, "settle port: uv_async_init failed"));
  }
  // owned by the handle until it closes
  unsafe { *handle.cast::<*const Port>() = Arc::into_raw(port.clone()) };
  unsafe { (uv.uv_unref)(handle.cast()) };
  let mut cleanup = ptr::null_mut();
  check(unsafe { sys::napi_add_async_cleanup_hook(env, Some(on_teardown), handle.cast(), &mut cleanup) })?;
  port.cleanup.store(cleanup as usize, Ordering::Relaxed);
  Ok(Some(port))
}

/// The JS thread's wake-up: settles the calls queued now, each in its own callback scope.
unsafe extern "C" fn on_wake(handle: *mut c_void) {
  let port = unsafe { &**handle.cast::<*const Port>() };
  let items = std::mem::take(&mut port.queue.lock().expect("settle port lock").items);
  let env = port.env as sys::napi_env;
  for Item { deferred, settle } in items {
    if port.pending.fetch_sub(1, Ordering::Relaxed) == 1 {
      unsafe { (port.uv.uv_unref)(handle) };
    }
    unsafe { settle_in_scope(port, env, deferred as sys::napi_deferred, settle) };
  }
}

unsafe fn settle_in_scope(port: &Port, env: sys::napi_env, deferred: sys::napi_deferred, settle: Settle) {
  let mut handle_scope = ptr::null_mut();
  if unsafe { sys::napi_open_handle_scope(env, &mut handle_scope) } != sys::Status::napi_ok {
    return;
  }
  let mut resource = ptr::null_mut();
  let mut scope = ptr::null_mut();
  let is_scoped = unsafe {
    sys::napi_get_reference_value(env, port.resource as sys::napi_ref, &mut resource) == sys::Status::napi_ok
      && sys::napi_open_callback_scope(env, resource, port.async_context as sys::napi_async_context, &mut scope)
        == sys::Status::napi_ok
  };
  if is_scoped {
    match settle(env) {
      Ok(value) => unsafe {
        sys::napi_resolve_deferred(env, deferred, value);
      },
      Err(error) => unsafe {
        sys::napi_reject_deferred(env, deferred, JsError::from(error).into_value(env));
      },
    }
    // the ticks and microtasks of this settle run here
    unsafe { sys::napi_close_callback_scope(env, scope) };
  }
  unsafe { sys::napi_close_handle_scope(env, handle_scope) };
}

/// The environment tears down: settles queued from now on are dropped, and the handle closes (the
/// environment waits for it: an async cleanup hook).
unsafe extern "C" fn on_teardown(_cleanup: sys::napi_async_cleanup_hook_handle, handle: *mut c_void) {
  let port = unsafe { &**handle.cast::<*const Port>() };
  {
    let mut queue = port.queue.lock().expect("settle port lock");
    queue.is_closed = true;
    queue.items.clear();
  }
  let env = port.env;
  let _ = PORT.try_with(|cell| {
    if let Ok(mut slot) = cell.try_borrow_mut() {
      if slot.as_ref().is_some_and(|current| current.env == env) {
        *slot = None;
      }
    }
  });
  unsafe { (port.uv.uv_close)(handle, on_closed) };
}

unsafe extern "C" fn on_closed(handle: *mut c_void) {
  let port = unsafe { Arc::from_raw(*handle.cast::<*const Port>()) };
  let cleanup = port.cleanup.load(Ordering::Relaxed);
  unsafe { std::alloc::dealloc(handle.cast(), handle_layout(port.uv)) };
  unsafe { sys::napi_remove_async_cleanup_hook(cleanup as sys::napi_async_cleanup_hook_handle) };
}
