# Compiled user functions: contract for the fused lanes

Work package D (RUST_PERF_PLAN.md S6): users' access functions, hooks and validators compiled to an
IR evaluated in Rust, so a fused lane (FUSE_CONTRACT.md, work package A) can run an operation whose
only user JS is such functions.

| part                                   | where                                                               |
| -------------------------------------- | ------------------------------------------------------------------- |
| parser, IR, interpreter, registry      | `crates/payload-fn-ir` (`compile.rs`, `ir.rs`, `interp.rs`)         |
| lane helpers (inputs, argument shapes) | `crates/payload-fn-ir/src/lanes.rs`                                 |
| guard counters / policy                | `crates/payload-fn-ir/src/guard.rs`                                 |
| napi binding                           | `crates/payload-node/src/fn_ir.rs` (`fnIr*` exports)                |
| JS side: compile, scopes, snapshots    | `packages/engine-rs/src/compile/` (`@payloadcms/engine-rs/compile`) |
| opt-out argument                       | `packages/payload/src/utilities/skipCompilation.ts`                 |
| differential corpus, reports           | `test/__rs/fn-compile/`                                             |

## 1. Compiling (JS, at config init or on demand)

```ts
import { compileFunction, getCompiledFunction, isCompiled } from '@payloadcms/engine-rs/compile'

const compiled = compileFunction(collection.config.access.read, 'collections.posts.access.read')
// { ok: true, id, isAsync, argKeys } | { ok: false, reason }
```

- Memoized per function object (`WeakMap`); `getCompiledFunction(fn)` looks up without compiling,
  `isCompiled(fn)` also checks the function was not de-optimised.
- Identity is the guard: a lane must look the function up from the config **at call time**
  (`collection.config.access.read`). A spy or a replaced function is a different object and is not
  compiled (until compiled itself). Guard mode never touches the config (section 3).
- `id` is the `FnId` Rust evaluates. `argKeys[i]`: the top-level keys the function reads of
  argument `i` (`['req']` for `({ req: { user } }) => ...`), `null` when it may read any.
- `reqReads[i]` (WP-AM): what the function reads of argument `i`'s `req`, as a capture spec
  (`compile::req_capture`, `Analysis::req_reads`): the analysis follows the parameter through
  destructuring, locals bound to its members and static member chains; a use as a whole value
  (passed on, spread, compared, returned, a rest element, a computed member) reads all of it, a
  test of its truthiness (`if`, `?:`, `!`, `Boolean(...)`, the left of `&&`) reads only its
  presence. `{}` for `() => true`, `{ user: {} }` for `({ req: { user } }) => Boolean(user)`,
  `{ user: { id: true } }` for `({ doc, req: { user } }) => user?.id === doc?.id`, every captured
  part when a parameter has a default. Below a captured leaf a spec object is a partial snapshot of
  a plain object's own data properties (any other value is copied whole). Lanes snapshot only
  this part of `req` (`argsSnapshotText(..., reqReads)`, `laneRequestSpec` for the fused
  `afterRead`'s shared `accessReq`; a `withBaseAccess` wrapper reads `payload.config.baseAccess`
  plus its access function's part). Exactness does not rest on the analysis: the snapshot is
  partial, so a read of anything it leaves out bails (the corpus checks every case evaluates on
  its part exactly as on the whole snapshot).
- `argReads[i]` (WP-BL): what the function reads of argument `i` itself, by the same rules and from
  the same read paths (`Analysis::arg_reads`, `compile::arg_capture`): `true` when it may read any
  of it, else the members it reads, each `true` or its own spec (`{}`: only its presence is
  tested). `[{ collection: {}, context: true, data: { createdBy: true }, operation: true, ... }]`
  for Payload's `setCreatedBy`, which tests `collection` and passes `context` / `req` to helpers.
  Every snapshot of arguments (`snapshotArgs` / `argsSnapshotText`: the call-site guard's
  verification, `evaluateOnLane`, `evaluateCompiled`) holds only that part: a member the function
  does not read is left out, a destructured or non-destructured args object becomes partial when
  something is left out, and below a member a spec object is a partial snapshot of a plain
  object's own data properties (any other value copied whole), as for `req`. The fused writes'
  prepare request carries the union of its functions' `reqReads` (`WritePlanResult.requestSpec`).
  As for `req`, exactness does not rest on the analysis: a read outside the snapshot bails (the
  corpus evaluates every case on its reported part and on the whole snapshot, and requires that
  dropping any one read of a report fails it). `PAYLOAD_RS_FN_ARG_READS=off` copies every argument
  whole (the guard also `req`; perf variant `rs-arg-reads-off`).
- Collection / global access in a sanitized config is Payload's `withBaseAccess` wrapper (async,
  reads `req.payload.config.baseAccess`); it compiles together with the user's function it wraps.
  Inherited `readVersions` wrappers (`createInheritedReadVersionsAccess`) do not compile (`delete`
  of a symbol key).
- Cost: about 0.1-1 ms per function (parse + inspector scope reads), paid once.

## 2. Evaluating (Rust, no JS)

```rust
use payload_fn_ir::{evaluate, guard, lanes, registry, Value};

let req = lanes::request(&lanes::RequestSnapshot {
  user: Value::from_js_val(&user),          // the authenticated user document (or Value::Null)
  locale: Value::str("en"),
  fallback_locale: Value::str("en"),
  base_access: Value::Undefined,            // req.payload.config.baseAccess (constant)
  ..Default::default()
});
let args = lanes::collection_access_args(Value::Undefined, "posts", Value::Undefined, req);
if registry::is_active(id) && !guard::lane_should_verify(id) {
  match evaluate(id, &[args]) {
    Ok(result) => { /* see below */ }
    Err(_bail) => { /* run the exact lane */ }
  }
}
```

- `evaluate(id, args) -> Result<Value, Bail>`: `args` are the JS arguments (`[accessArgs]`,
  `[hookArgs]`, `[value, validateOptions]`). For an async function (and `withBaseAccess` is one) the
  value is the promise's resolution; the exact lane awaits these calls, the lane may take the value.
- A `Bail` is never a wrong answer, only "ask JS": the JS function throws here (`Bail::Throw`), an
  input outside the snapshot was read (`Unknown`), an opaque value was looked into (`Opaque`),
  unsupported semantics for these inputs (`Unsupported`), limits, or a de-optimised / missing id
  (`NotCompiled`). Errors are always produced by the exact lane.
- Results: `Value::truthy()` for access booleans; an object (`Value::Object`) is a where constraint
  in upstream's key order (`to_js_val()` / `to_json()` give `JsVal` / JSON; `None` when it holds
  something JSON / `JsVal` cannot carry, which is a bail). Access result handling stays upstream's:
  falsy -> the exact lane throws `Forbidden` (bail), `true` -> no constraint, object -> where.
- Inputs: documents and `req.user` as closed values (`Value::from_js_val` / `from_json`); `req` only
  through `lanes::request` (a partial object: reading any property other than `user`, `locale`,
  `fallbackLocale`, `context`, `query`, `headers`, `method`, `operation`,
  `payload.config.baseAccess`, `payload.config.admin.user` bails). Typed `JsVal`s (dates, bigints,
  BSON) are opaque: comparing or reading them bails. From JS (`snapshotRequest`) these properties
  are read as own data properties, the pristine Fetch `Request` getters, or through Payload's own
  `isolateObjectProperty` proxies (the GraphQL resolvers' `req`: isolated keys from the
  delegate, the rest from the target); anything else is left out (reading it bails).
- `req.headers` is a read-only snapshot (`lanes::headers(pairs)`: lower-case names, values of one
  name combined with `, ` like the Fetch `Headers` iterator): only `get(name)` (string or `null`)
  and `has(name)`, case-insensitive; an invalid header name throws in JS (bail), any other member
  bails.
- Argument shapes (`lanes.rs`) are upstream's object literals in key order, including
  `skipCompilation` (an opaque function): `collection_access_args` (`executeAccess`),
  `field_read_access_args` (afterRead field `access.read`, collection fields). The IR never sees
  `this`.
- Snapshots taken in JS for a lane that evaluates in Rust (the fused afterRead's `req`) travel as
  JSON: `encodeSnapshot` (`compile/snapshot.ts`) and `lanes::from_typed` (tagged values for
  `undefined`, non-finite numbers, `-0`, partial / null-prototype objects, headers, opaque values).
  `Value::from_js_val_with` converts core documents with extra opaque values (a lane's raw leaves).
  `requestSnapshotText(req)` / `argsSnapshotText(args, argKeys)` write that JSON in one pass
  (equal to `JSON.stringify(encodeSnapshot(...))`, tested in the fn-compile corpus); a fused
  write's guards and its prepare share the `req` text (`requestTextMemo`) within the synchronous
  run between them. `evaluateOnLane` makes one crossing (`fnIrLaneEvaluateText`: activity, the
  lane guard, the evaluation and the result's conversion).
- **Constant results** (WP-BE). The IR evaluates on the values its free variables had when it
  compiled and on what it reads of its arguments. A call that reads none of them
  (`isConstantCall`: every parameter an object pattern without keys, or none, its argument an
  object; the IR calls no compiled helper, `callsHelpers`, whose activity its evaluation also
  depends on) evaluates to the same value or bail every time. `evaluateOnLane` keeps the value
  of its first lane evaluation per evaluated function (`constantResults`, a `WeakMap`: a function
  of another config is another key; only primitives, dense arrays and plain objects) and serves
  later calls with a fresh copy of it after `fnIrLaneCheck(laneID, evalID)`, the crossing's checks
  without the evaluation in its order: the lane function not active (`deoptimized`), the lane
  guard (`lane_should_verify`, counting the lane call: `verify`), the evaluated function not
  active (`bail:not compiled`). Guard sampling, verification and de-optimisation are those of an
  evaluated call. `() => true` and `() => ({ stage: { not_equals: 'archived' } })` (and Payload's
  `withBaseAccess` wrappers of them) cost 0.3-1.2 µs per lane call instead of 1.9-5.0 µs.
  `PAYLOAD_RS_FN_CONSTANT=off` (perf variant `rs-fn-constant-off`) evaluates every call. The
  `withBaseAccess` unwrap reads `req.payload` also through Payload's own `isolateObjectProperty`
  proxy (the GraphQL resolvers' `req`), so GraphQL reads evaluate the wrapped function too
  (`PAYLOAD_RS_FN_ISOLATED_UNWRAP=off` evaluates the wrapper, on the whole captured `req`).
- `evaluate_unawaited(id, args)`: the call expression's own value (an async function's promise
  stays a promise), for call sites that do not await (`Boolean(field.admin.condition(...))`).
- Ticks: `evaluate_ticks(id, args)` also says whether `await fn(...args)` in JS resumes after
  exactly one microtask tick (no `await` evaluated, no promise adopted by an async function); a
  lane that orders work by ticks (the fused afterRead) bails otherwise.
- Thread safety: `evaluate` can run on any thread (the IR is immutable in a lock-free,
  append-only registry; values are `Arc`ed; each thread reuses its own interpreter).
- Speed (release, `cargo run --release -p payload-fn-ir --example bench`, one shared core):
  `() => true` 48 ns, `({ req: { user } }) => Boolean(user)` 188 ns, `authenticatedOrPublished`
  204 ns, an inline role check plus owner constraint 1.1 us. Build the argument values once per
  request (`req` is shared by every access call of the request).

## 3. Guard mode

The real function is the authority. Two places verify:

- **Call sites** (`installCompileGuards(config)`, `compile/guard.ts`): the config is not modified.
  Payload calls every access function, hook and validator through `callUserFunction(fn, this,
  args, expr)` (payload `utilities/callUserFunction.ts`, the JS call sites of both engines), and the
  Rust core calls every JS function through `js::call`. With guards installed
  (`setUserFunctionGuard` / `fnIrSetCallGuard`) both route through `guardCall(fn, this, args)`,
  which looks `fn` up by identity: for a compiled function and the calls the policy selects
  (counted in JS per function, so an unverified call does not cross into the addon; `fnIrIsActive`
  is asked only for the selected calls) it evaluates the IR on a snapshot of the arguments taken before the call, calls the real
  function (same `this`, arguments, returned value / promise, errors) and compares (structural,
  key order, `-0`, `NaN`). A mismatch de-optimises the id permanently (`registry::is_active`
  becomes false) and is logged; bails are counted per function with their reason. Without guards,
  `callUserFunction` is `Reflect.apply` (with V8's `x is not a function` message for a
  non-function) and `js::call` checks one thread-local. A function whose compilation failed (final:
  compiling is memoized) is marked with a Node-API type tag (`fnIrMarkUnguarded`, invisible to
  JS); `js::call` calls tagged functions without the guard, which would only call them. Field
  conditions (`admin.condition`) are config functions too (WP-AH). Installed by payload's `init` when
  `PAYLOAD_FN_COMPILE_GUARD=all` (every call) or `=sample` (first 32 calls, then 1 in 256);
  counters to `PAYLOAD_FN_COMPILE_STATS=<dir>`. Payload's `init` installs them lazily
  (`installCompileGuards(config, { isLazy: true })`): each config function compiles on its first
  use, its first guarded call or a lane's `getCompiledFunction` lookup, both before any compiled
  evaluation of it, so verification still covers its first calls (WP-AD: compiling every function
  at init was 145 ms of `getPayload` on the typical shape and 2.5 s with 200 collections). With
  `PAYLOAD_FN_COMPILE_STATS` set every function compiles at install, so the report lists them all.
- **Lanes**: `guard::lane_should_verify(id)` is true until the function has had `Policy::first`
  verified (or bailed) calls, then once `Policy::sample_every` lane calls have passed since its
  last verification. On true, run the exact lane for this call: the function is marked due, and
  the call-site guard verifies its next JS call (`guard::take_verify`, `fnIrTakeVerify`). The
  call-site guard also verifies a JS call of a function halfway due (half of `sample_every` lane
  calls since its last verification), so the functions one operation uses are verified together
  in the operations that one of them sent to the exact lane, instead of each sending operations
  of its own. A verification restarts the lane count. When a lane call is sampled, every other
  active function halfway due is marked due at once and its lane count restarted
  (`guard::mark_halfway_due`, WP-AA): the sampled operation's exact lane verifies the ones it
  calls, and the operations running concurrently with it no longer each send its other functions
  (which reach their own sample there before the exact lane calls them) to the exact lane. A
  marked function the exact lane does not call is verified at its next JS call, or samples again
  after `sample_every` more lane calls. A lane may only use a compiled function
  when guards are installed and `lane_should_verify` says false. The call-site guard asks
  `fnIrTakeVerify` only for a function whose byte in `fnIrDueFlags()` (`guard::due_flags`, a
  `Uint8Array` over the addon's memory, one byte per function id below `DUE_CAPACITY`, created
  once per process) is not 0 (WP-AQ): the lanes set it whenever they make the function due (a
  sample, `mark_halfway_due`, half of `sample_every` lane calls), `set_policy` sets every byte,
  and only `take_verify` clears it, after re-reading what made it due. Without the flags (another
  isolate of the process, external buffers not allowed, an id beyond the capacity,
  `PAYLOAD_RS_FN_DUE_FLAGS=off`) every call asks.
  On `/access` (getAccessResults' access functions and field access functions, several hundred
  calls per request on the perf suite's typical shape) the crossing was 17% of its JS time.
- On the exact lane compiled functions are only verified, never substituted: tick counts there stay
  upstream's.
- The fused writes' prepare (FUSED_WRITES.md section 12.7) evaluates compiled field validators
  and field `beforeValidate` / `beforeChange` hooks; it asks `lane_should_verify` on a function's
  first use in a prepare call and bails on true.

## 4. Opt-out

Payload passes a no-op `skipCompilation` in the arguments of every access function (collection,
global, field), collection / global / field hook (`args.skipCompilation`) and validator
(`options.skipCompilation`). A function whose source mentions the name is never compiled. The
property is optional in the types (`skipCompilation?: () => void`): `args.skipCompilation?.()`.

## 5. Open points

- `new Date()` / `Date.now()` are rejected (the guard cannot compare a clock); hooks stamping dates
  stay JS.
- Captured `let` bindings that are reassigned later, and captured objects mutated later, are the
  stated assumption (D5); the guard catches them only on verified calls.
