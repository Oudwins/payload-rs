# Fused read lanes: contract (Rust core ⇄ backends ⇄ TS dispatch)

Binding interface of the fused read lanes (RUST_PERF_PLAN.md S1, work package A):

| part                           | where                                                          |
| ------------------------------ | -------------------------------------------------------------- |
| core (backend-agnostic)        | `crates/payload-fuse`                                          |
| population (dataloader)        | `crates/payload-fuse/src/populate.rs`, `src/fuse/populate.ts`  |
| SQLite backend                 | `crates/payload-fuse-sqlite`                                   |
| MongoDB backend                | `crates/payload-fuse-mongo`, `src/fuse/mongo.ts`               |
| napi binding                   | `crates/payload-node/src/fuse.rs` (`fuseBinding()`)            |
| TS dispatch, plans, guards     | `packages/engine-rs/src/fuse/`, called from `src/ops/index.ts` |
| SQLite target lookup (adapter) | `getFusedSqliteTarget` in `packages/engine-rs/src/adapter`     |
| MongoDB target lookup          | `registerFusedMongoTarget`, called by the driver lane          |

A backend implements [`FusedBackend`](#6-the-fusedbackend-trait) and a TS target lookup;
everything else is shared. Breaking changes are written here first.

## 1. What a fused call is

A read operation (`find`, `findByID`, `count`) whose whole path contains no user JS runs as one
synchronous native call: the core builds the `payload.db.<method>` arguments the exact lane would
pass, runs them on the backend, applies upstream's `afterRead` field traversal (hidden fields,
select, locale hoisting, default values, depth-0 relationship normalization, rich text) and the
operation's own result shaping in Rust, and returns the final result as JSON text in upstream's
key order. JS materializes it with one `JSON.parse`.

The **exact lane** (the tick-exact Rust engine, `crates/payload-core-ops`) stays the fallback for
everything else and is the authority on errors: a fused call only has to be right on success. Any
anomaly (an error from the database, a value the core cannot reproduce, a branch the core does not
implement) is a **bail**: the fused result is discarded and the operation runs on the exact lane
with the caller's untouched arguments. Reads are idempotent, so a bail only costs the second read.

Owner decisions this relies on (RUST_PERF_PLAN.md section 0): D1 (a fused call settles after a
different number of microtask ticks; results, errors, database effects and the order of everything
inside the operation are unchanged), D2 (argument mutations are replayed; the v1 lanes only run
when the exact lane would not mutate the caller's arguments, see guards).

## 2. Eligibility (decided once per collection config object, re-verified per call)

`fuse/plan.ts` builds a **collection plan** the first time a collection is read, cached in a
`WeakMap` keyed by `collection.config`. A plan is either `ineligible` (with a reason, for the stats)
or eligible with:

- `volatile`: `[object, key, expected]` triples of every config property the decision depends on
  (hook arrays and their lengths, `access.read`, editor hooks, ...). The per-call guard compares
  them (`object[key] === expected`), so a hook pushed or replaced at runtime sends the call to the
  exact lane and rebuilds the plan.
- `fields`: the field plan (JSON) registered once in the native registry (`registerPlan`), id in
  the request.

A collection is eligible for reads when:

- no collection hooks on the read path: `beforeOperation`, `beforeRead`, `afterRead`,
  `afterOperation` are empty;
- no field `hooks.afterRead`, no string `virtual` (also nothing `sanitizeWhereQuery` /
  `sanitizeSelect` would rewrite), no function `defaultValue` other than the array row `id`
  default of sanitization (applied only to rows without an `id`: the core bails then);
- field `access.read` functions are recorded in the plan (`fieldAccess`, once per function; a
  field's `ra` is its index); see the access item below for calls without `overrideAccess`;
- `richText` fields use lexical whose `afterRead` editor hook is recognised by its marker
  (`Symbol.for('payload.engine-rs.lexicalAfterRead')`, set by `@payloadcms/richtext-lexical`) and
  has no feature-level `afterRead` hooks; the node types with node hooks or sub fields are listed in
  the plan, and a document holding one of them bails (custom features fall off the lane);
- join fields (a join of one collection, not polymorphic) only on the MongoDB backend (section 8:
  its join aggregation; any other adapter: `joins`), no drafts (`versions.drafts`, v1), no
  `select` config function;
- without `overrideAccess` the collection read access must be compiled by the function compiler
  (FN_COMPILE_CONTRACT.md): it runs in the lane only while call-site guards are installed (payload's
  `init` installs sampled guards with the Rust core) and `fnIrLaneShouldVerify` does not ask for
  the call (`compile/index.ts` `evaluateOnLane`, also used by the REST byte lanes'
  `fusedResponse`); its result is `true` (no constraint) or a where constraint combined like
  `executeAccess`' result; falsy, a bail or a de-optimised function run the exact lane. `where`
  paths are then `id` only and no `sort` (field permission checks).
- **Compiled user functions: field `access.read`** without `overrideAccess` (find / findByID;
  count runs no afterRead): every function of `plan.fieldAccess` (and of the related plans
  population can reach, section 9) must be compiled, with guards installed and active
  (`laneFieldAccess`, `compile/index.ts` `laneFunction`). The request carries their `FnId`s
  (`fieldAccess: [id]`, per plan) and `req` as the compiled functions see it (`accessReq`:
  `snapshotRequest(req)` as `encodeSnapshot` JSON, `payload_fn_ir::lanes::from_typed`). Guard
  sampling happens where the core first calls a function in the operation (`after_read::lane_call`:
  one lane call per function and operation; `lane_should_verify` true, i.e. the first 32 checked
  calls and then 1 in 256 lane calls, bails with `access:field:verify` and the exact lane runs,
  where the call-site guard verifies the JS results of the calls it samples). Functions the
  operation never calls (a related collection nothing loads) do not count. The core's afterRead (`after_read.rs`) evaluates each
  function where upstream calls it, per document and per field occurrence (array rows, blocks,
  locales), with upstream's argument object `{ id: doc.id, blockData, collection, data: doc,
  doc, req, siblingData, skipCompilation }` built from the document as it is at that moment
  (`collection` is the partial `{ slug }`; raw leaves are opaque); a function reading nothing but
  `req` (`argKeys`) is evaluated once per afterRead. Falsy removes the field and skips its default.
  Upstream resumes the rest of such a field (the removal, its default, its relationship's load,
  its sub fields) one microtask tick after the call: the core queues that work for the next tick
  (FIFO per tick, every document of a find per tick in order), so key order, population load order
  and the documents the later calls see stay upstream's; a function whose JS call would take more
  than one tick (an `await` in it, an adopted promise: `payload_fn_ir::evaluate_ticks`) bails, as
  does any evaluation bail (`access:field:*`). The nested finds of population see
  `req.query.depth` set to their depth (`createPayloadRequest`); population without
  `overrideAccess` needs `req.user` set (with its `collection`) and `req.headers` (else
  `populate:access:req`). The SQLite fast afterRead does not apply field access: such reads use
  the core's generic path.
- collection and field read hooks (`beforeOperation`, `beforeRead`, `afterRead`,
  `afterOperation`, rich text editor hooks lexical's marker does not cover) keep a collection off
  these lanes, compiled or not; such reads take the hooked read lane (section 11).
- **Upload collections (WP-AP, WP-AS).** Sanitization gives them Payload's own functions, registered
  in `payloadOwnFunctions`: the collection `beforeRead` hook (`withLegacyCloudUploadFileData`), the
  `url` / `original.url` / `variants.<size>.url` `afterRead` hooks and `thumbnailURL`'s. Without
  `upload.fileOperations` the plan is eligible. The `beforeRead` hook is then
  `withLegacyUploadFileData`, ported in the core (`after_read::legacy_file_data`): the find
  operations (find / findByID, `"beforeRead": true` in the request, and population's nested finds)
  give a stored local file without an original its `original` (`{ ...doc, original }`, after the
  auth `collection` key, before `afterRead`), when its `filename` / `url` / `filesize` / `mimeType`
  have the types upstream checks, the `url` is the relative URL of the filename (`lf`: the text
  around the encoded filename, probed with `generateFilePathOrURL` and `withLegacyUploadFileData`
  themselves; none when `disableLocalStorage` or `adapter` make the hook a no-op) and the filename
  is a safe storage key; a write operation's result read runs no `beforeRead`. The field hooks are
  planned as `uh` / `uk` / `uu` (crates/payload-fuse/src/plan.rs): the URL hooks'
  `generateFilePathOrURL({ relative: false })` of the `filename` of the object at `uk` (`[]`,
  `['original']`, `['variants', size]`) is the text the plan probes around
  `encodeURIComponent(filename)` (the closure's config, `NEXT_BASE_PATH` / `NEXT_TRAILING_SLASH`
  and `req.payload.config.serverURL` are watched); a truthy value that is not a local path or under
  `serverURL` is kept, no filename gives `null`. `thumbnailURL` without `adminThumbnail` is always
  `null`; with a string `adminThumbnail` it is the same hook of `variants[adminThumbnail]`, whose
  `url` it passes (`uh: 'thumbnail'`); a function `adminThumbnail` is ineligible. The core calls
  the hook where upstream does (before access, defaults and sub fields) and runs the assignment and
  the rest of the field one tick later. A hidden, localized or field-access field with such a hook
  bails; the SQLite fast afterRead leaves such plans, and reads running the `beforeRead` hook, to
  the generic path. `PAYLOAD_RS_FUSE_UPLOADS=off` (measurements) keeps the find operations of such
  collections on the exact lane, as before WP-AS.

## 3. Guards (per call)

- the arguments are inert: `args`, `req`, `where`, `sort`, `select`, `populate`, `joins` are plain
  objects / arrays (`req` may also be a `PayloadRequest` built from a web `Request`: a plain
  `Request` whose `locale`, `fallbackLocale`, `payload`, `payloadAPI`, `transactionID`, `user`,
  `query` are absent or own data properties) (prototype `Object.prototype`, `Array.prototype` or `null`, no accessors, no
  symbol keys, no proxies: `util.types.isProxy`), values are JSON-like (strings, finite numbers,
  booleans, null; `Date`s only where the encoder accepts them);
- no `req.transactionID`, or one whose `payload.db.sessions` entry is a transaction the backend owns
  (WP-BJ, below); a transaction user code may share stays on the exact lane;
- **reads inside a Rust-owned transaction** (WP-BJ, 2026-12-01). A `req.transactionID` (a string or
  number, not a pending promise) whose session is a live `RustSession` on the target's client
  (mongo-driver/rustTxn.ts: the hooked write lane's, FUSED_WRITES.md section 16, or the D4
  prototype's; the target's `transaction`) is served: no user code can share that transaction
  (owner decision D3 / D4), so reads in it run fused like any other. The native call gets the
  transaction (`fuseRunMongo(..., txn)`) and runs its statements in that session, as the driver
  lane's reads in it do (MONGO_DRIVER_CONTRACT.md): the operation's reads one at a time (the count
  before the find, the aggregation before its count), population's nested reads and joins there
  too; the relationship sub-queries outside it (upstream's `buildQuery` passes no session), and a
  paginated read's estimated count outside it beside the find (mongoose-paginate-v2's and
  `aggregatePaginate`'s `estimatedDocumentCount()` take no session); `payload.db.count`'s estimated
  count (`estimatedDocumentCount({ session })`, an error in a transaction) bails
  (`mongo:txn:estimated`) and the exact lane throws upstream's error. The reads see the
  transaction's own writes and nothing of it once it is aborted. Mongoose-owned transactions
  (`initTransaction` outside the hooked write lane, a `beforeOperation` that shared it), a pending
  `transactionID`, ended sessions and other backends guard `transaction`; so do the read of a
  write operation's own result (`isOperationResult`: the fused writes own their transaction) and
  the text / GraphQL byte lanes (they serve requests outside transactions). Population keeps
  upstream's request state (section 9: the keys carry the id, the nested finds set it again). The
  hooked read lane (section 11) serves them the same way. Counters: `transactions[op]` (a subset of
  `hits`). `PAYLOAD_RS_FUSE_TXN=off` restores the guard (measurements; perf variant
  `rs-txn-reads-off`);
- `payload.db` is the backend's adapter and the backend says a call made now would run on it
  (SQLite: `getFusedSqliteTarget`: the engine-backed data methods are installed and pristine, no
  replaced internal adapter property, the drizzle session has a no-op logger and the Rust client
  with its original `execute`, the live schema was accepted);
- the `where` is accepted by the conservative validator (`fuse/where.ts`): every path resolves to
  a non-hidden, non-virtual field through groups, tabs, arrays and one string relationship hop,
  operators are valid, `like` / `contains` values are not objects; anything else (the exact lane
  would throw a `QueryError` or rewrite the query) runs on the exact lane;
- `draft` with drafts without `overrideAccess` (WP-AL): the draft read's `validateQueryPaths` of
  the version paths (findByID always, find for a `where` with a path) runs `getEntityPermissions({
  fetchData: false, operations: ['read'] })`, i.e. calls the collection's `access.read` (`{ id,
  slug, data, req, skipCompilation }`) and the field `access.read` functions (`{ id, collection,
  data, doc, req }`), no document, `req` as `getAccessOperationRequest({ operation: 'read' })`
  makes it. Without `overrideAccess` the lanes accept `id` paths only, whose version path `parent`
  reads none of the computed permissions, so the read depends only on these calls not throwing:
  `draftReadPermissions` (src/fuse/access.ts) evaluates the collection's and the read plan's
  `fieldAccess` functions on those arguments through `evaluateOnLane` (guard sampling; a sampled,
  uncompiled or bailing function guards `draft:access:*`). `PAYLOAD_RS_FUSE_DRAFT_ACCESS=off`
  keeps the `draft:access` guard (a measurement switch). Population's nested finds with `draft`
  still need `overrideAccess`;
- options the core does not implement send the call to the exact lane: `includeLockStatus`,
  `draft` on a backend without
  `encode` (SQLite, `draft`), `joins` with values, `data` (findByID), `disableErrors` misses, `locale`
  `'all'` with localized blocks; a join query (section 8) whose `where` the validator refuses, or
  with a sort without `overrideAccess`;
- `req` is a plain object, a web `Request` carrying Payload's properties, or Payload's own
  `isolateObjectProperty` proxy of either (the proxies are recorded in a `globalThis` `WeakMap`,
  `Symbol.for('payload.isolateObjectProperty')`);
- population (`depth && currentDepth <= depth` with relationship fields in the plan) only with
  `req.i18n` set, no `transactionID` (or a Rust-owned one), a fresh payload dataloader and, with localization, one locale
  and a fallback the nested finds' `createPayloadRequest` keeps (section 9); without
  `overrideAccess` every collection the levels can load must have compiled read access (its `FnId`
  goes to the request; the core evaluates it like the nested find's `executeAccess({ slug,
  disableErrors: true, req })` when the nested find runs: `true` reads, `false` returns no
  documents without a read, on MongoDB a where constraint predicted for the operation's `req` is
  combined into the nested reads (section 8; a different result bails `populate:access:changed`),
  anything else bails `populate:access:*`), compiled field read access only (section 2), compiled
  read access of the collections their joins read (section 8) and no `defaultSort` (sort path
  validation checks field permissions), else `populate:access`; the text lane
  (`fusedOperationText`) does not populate (it guards `populate:text` before building the
  population request). The keys of the operation's own loads carry its
  `afterRead` `overrideAccess` (findByID's default `false`).
- a write operation's own result read (`fusedFindByIDRequest`, src/fuse-write) does not check the
  collection's read access (the operations do not); its field read access and population follow
  the operation's `overrideAccess` like any read.

## 4. Request (JS → native)

Repeated query shapes reuse their statements: `crates/payload-fuse-sqlite/src/templates.rs` keys
the `payload.db` arguments with `where` leaf values of safe classes as slots, builds the template
from sentinels once, verifies that every sentinel comes back as one whole bound parameter, and
binds the call's values (`PAYLOAD_RS_FUSE_TEMPLATES=off` disables it).

`fuseBinding().run(backend, conn, requestJson) → string` (synchronous for SQLite).

```jsonc
{
  "op": "find" | "findByID" | "count",
  "plan": 3,                 // registerPlan id
  "db": { ... },             // the payload.db.<method> args the exact lane passes, in the
                             // serializeForEngine tree format, req reduced to
                             // { fallbackLocale, locale, payloadAPI }
  "method": "find" | "findOne" | "count",
  "depth": 0, "currentDepth": 1,
  "locale": "en" | null, "fallbackLocale": ... , "localization": false | { "locales": [...] },
  "showHiddenFields": false, "overrideAccess": true, "flattenLocales": true,
  "select": { ... } | null,  // sanitized select (upstream's sanitizeSelect / resolveSelect)
  "selectMode": "include" | "exclude" | null,
  "auth": false,             // auth collection: `{ ...doc, collection: slug }`
  "fieldAccess": [true],     // without overrideAccess: field access.read results (section 2)
  "slug": "posts",
  "context": { "blocksAsJSON": false, "limitedBoundParameters": false } // adapter flags at call time
}
```

## 5. Result (native → JS)

- success: JSON text of the operation's result (`find`: the paginated result, `findByID`: the
  document, `count`: `{ totalDocs }`), key order as upstream produces it. JS returns
  `Promise.resolve(JSON.parse(text))` (a native promise; tick count differs, D1).
- bail: text starting with `!` followed by the reason (`!populate`, `!db:DrizzleQueryError`,
  `!value:undefined`, ...). JS counts it and runs the exact lane.

**Materialization rules** (bail when violated): every value is representable in JSON and comes
back from `JSON.parse` identical to what upstream returns: no own `undefined` properties, no
`NaN` / `Infinity`, no `bigint`, no `Date` objects, no `__proto__` keys. `-0` is written as `-0`.
Integer-like keys are fine (JSON.parse orders them like any JS object).

### Text results (RUST_HTTP_LANES.md 3.1 / 3.2)

`fusedOperationText({ operation, operationArgs })` (exported from `src/fuse` and the `ops`
entry) runs the same guards and core with `"canonical": true` in the request and returns the
result text instead of materializing it, or `undefined` (nothing observable ran; the caller runs
the exact operation). Canonical text is `JSON.stringify(JSON.parse(text))` byte for byte: `-0` is
written as `0`, an integer-like key bails (JS would order it first), spliced json / rich text
values must already be canonical (`scan::is_canonical`). In shadow mode it checks that invariant
and returns `undefined`. `findGlobal` is not fused yet (`undefined`). On MongoDB the text comes
as its UTF-8 bytes (`runBytes`). A populated canonical result (only the REST write byte lanes
send one, RUST_HTTP_LANES.md section 6) is `#{"n":[depth...],"r":result}`: the result written
whole and the nested finds' depths, no dataloader entries.

## 6. The FusedBackend trait

```rust
// crates/payload-fuse/src/backend.rs
pub trait FusedBackend {
  /// "sqlite", "mongodb": stats and bail reasons.
  fn name(&self) -> &'static str;
  /// Runs `job` with a read session on the backend connection `conn` (the id the TS target
  /// lookup returned) and returns its result. Blocks until the job finished. All reads of one
  /// fused operation run in that one job, in order.
  fn run(&self, conn: u32, job: Job) -> FuseResult<String>;
}

pub type Job = Box<dyn FnOnce(&mut dyn ReadSession) -> FuseResult<String> + Send>;

pub trait ReadSession {
  /// `payload.db.find(args)`: the paginated result exactly as the TS adapter returns it.
  fn find(&mut self, args: &JsVal) -> FuseResult<JsVal>;
  /// `payload.db.findOne(args)`: the document or `null`.
  fn find_one(&mut self, args: &JsVal) -> FuseResult<JsVal>;
  /// `payload.db.count(args)`: `{ totalDocs }`.
  fn count(&mut self, args: &JsVal) -> FuseResult<JsVal>;
  /// Optional: `find` / `findOne` plus the operation's per-document work (auth `collection` key,
  /// `afterRead` of `read`) written directly as the result JSON; `None` = not available for this
  /// call (the core then runs `find` / `find_one` and its own `afterRead` on the `JsVal` trees).
  fn find_json(&mut self, args: &JsVal, one: bool, read: &DirectRead<'_>) -> Option<FuseResult<String>> { None }
}
```

The core entry is `payload_fuse::run(backend: &dyn FusedBackend, conn, request_json) -> String`
(result JSON or `!<reason>`); `payload_fuse::register_plan(json)` registers collection plans.

The SQLite backend implements `find_json` for collections whose fields the drizzle read transform
maps one to one (`crates/payload-fuse-sqlite/src/fast.rs`: no localized fields, blocks, joins,
points, hasMany text / number / select): the engine's own statements (same SQL, same order, cached
prepared statements), rows decoded straight into the document shape (`tplan.rs`: the transform
compiled once per `flattenedFields`), the plan's `afterRead` rules applied to that tree, json /
rich text values validated (`scan.rs`, `JSON.parse` grammar plus lexical's node traversal) and
spliced as stored. `PAYLOAD_RS_FUSE_SQLITE_FAST=off` forces the generic path (engine methods plus
the core's `afterRead`).

- `args` is the argument object the exact lane passes to `payload.db.<method>`, decoded from the
  `serializeForEngine` tree format (`payload_engine::js::decode_graph_typed`), `req` reduced as in
  section 4. Results are `JsVal` trees equal to what the TS adapter method returns (same keys, key
  order, values); typed values (`JsVal::date`, bigint, BSON) are allowed and make the core bail
  at materialization unless the core can write them.
- Any database error is `Err(Bail::Db(name))`: the exact lane reruns the operation and throws the
  adapter's real error.
- A backend must not call JS. SQLite: the job runs inside one `payload-sqlite` queue job on the
  connection's worker (statements in queue order with every JS client statement, no interleaving
  inside the operation: a valid serialization of the stepped engine's interleaving).
- An async backend (MongoDB on tokio) may run `payload_fuse::run` on its own thread and resolve a
  promise instead; the JS dispatch accepts `string | Promise<string>` from `run`.

## 7. Lane-shadow mode

`PAYLOAD_RS_FUSE=shadow` (verification only): every call that passes the guards runs the fused
lane, then the exact lane on the real arguments (whose result is returned to the caller), and
compares:

- the results serialized with key order, own `undefined`, `-0`, `NaN`, `Date`s, class names and
  shared identities (`fuse/shadow.ts` `canonical`);
- the caller's arguments after the exact lane against a snapshot taken before both lanes (the
  fused lane performs no mutation, so they must be equal; v1 runs only where upstream does not
  mutate).

Inside a Rust-owned transaction (section 3) both lanes read in it, so they see the same snapshot.
The MongoDB command comparison (section 8, `shadowExact`) leaves out what the exact lane cannot
trace there: a read with an estimated count runs on the mongoose lane, whose calls in the
transaction go through the Rust client (mongo-driver/rustTxn.ts), so only its calls without a
session (the sub-queries and the estimated count) are compared; the results always are.

Counters (`PAYLOAD_RS_FUSE_STATS_DIR=<dir>`: `fuse-<pid>.json`, throttled + at exit):
`hits[op]` (fused results returned or compared), `bails[reason]`, `ineligible[reason]`,
`guards[reason]`, `diffs` (shadow, with the first differing path per case written to
`fuse-diffs-<pid>.jsonl`). A suite run proves the lane ran by non-zero `hits` per file that
reads. `PAYLOAD_RS_FUSE=off` disables the lanes; unset (or `on`) is the default.

## 8. The MongoDB backend

`registerFusedMongoTarget` (src/fuse/mongo.ts) runs when the driver lane is installed
(MONGO_DRIVER_CONTRACT.md); per call its lookup requires the adapter's read methods to still be
the driver lane's, a driver client, no tracing / lane verify mode, no mongoose setting the lane
refuses. The target's `encode` turns the `payload.db.find` / `findOne` / `count` args into the
reads the driver lane would send, without mongoose:

- upstream's planning: `buildSortParam` (no relationship sort: `sortAggregation` stays empty),
  `buildProjectionFromSelect`, `sanitizeQueryValue`, and `parseParams` / `buildAndOrConditions` /
  `buildSearchParam` re-stated synchronously (join hops, more than one relationship hop, nested
  relationship queries, `near` / geo / `all` / `not_like` run the exact lane);
- a one-hop relationship path (`'author.name': { like }`, also hasMany relationships, paths in
  groups / arrays, inside `and` / `or`): `buildSearchParam`'s sub-query, `SubModel.buildQuery` of
  `{ [subPath]: { [operator]: val } }` on the related collection, cast like any filter, with
  mongoose's projection of `.select({ _id: true })`. The reads carry the sub-queries
  (`subqueries: [{ collection, filter, projection, path }]`, in upstream's order); the count's and
  the find's filters hold an empty `$in` array at `path` (keys and array indices), the one array
  the parse produced for that sub-query, on a field whose cast keeps ObjectIds as they are. The
  native call runs the sub-queries one after the other (upstream awaits each inside `buildQuery`,
  before the count and the find), puts each one's `_id`s at its `path`, then the reads. Related
  collections with custom ids and documents whose `_id` is not an ObjectId run the exact lane;
  the fused writes' own reads (inside their transaction) take no sub-queries;
- mongoose's casting (`cast.js`) re-stated for the cases where it is the identity (a string on a
  String path, a finite number on a Number path, an ObjectId on an ObjectId path, a valid Date on
  a Date path, a boolean on a Boolean path, `null` / `undefined`, Mixed paths, prefix paths of
  sub-schemas and arrays) or converts 24-digit hex strings on ObjectId paths; setters other than
  `_id`'s `resetId`, embedded discriminators in a path, `strictQuery` and anything else run the
  exact lane. The projection mongoose executes with (`_optionsForExec`: schema-level projections,
  embedded discriminator keys) is computed by mongoose once per model and projection (a query
  that is never executed) and cached;
- mongoose-paginate-v2's count / find decisions (estimated count for an empty filter, custom
  counts, `skip` / `limit`, collation) and result `meta`.

The encoded reads are reused (WP-AA): the encoding is a function of the arguments, the model and
the adapter settings users may change at runtime (`collation`, `useJoinAggregations`,
`allowAdditionalKeys`, part of every key), so per model

- a `findOne` whose `where` is one `id` equal to a 24-hex id (bare or as `combineQueries`' one
  `and` clause), without `select` or joins arguments, takes the encoding of the same call with a
  sentinel id, given the call's id in the sentinel's bytes (`src/fuse/idTemplate.ts`, the fused
  writes' by-id statement templates). Keyed by the other arguments the encoding reads;
- any other call whose argument tree was seen before takes that encoding. The key
  (`encodingKey`) tells apart scalar types and values, key order, absent and `undefined`
  properties; trees with anything else (dates, ObjectIds, regexps, class instances, accessors,
  `-0`, non-finite numbers) are encoded per call. At most 128 per model. The `find` arguments
  the read lane builds itself (`buildFindRequest`'s `findArgs`, `encode(..., isFindLiteral)`)
  are keyed from their values (`findArgsKey`: the same key, without reading the literal's
  descriptors; WP-BE, `PAYLOAD_RS_FUSE_LITERAL_KEY=off`).

`entity`'s checks (pristine model, the transform plan) still run per call. Shadow mode encodes
every call and records a lane difference when a reused encoding is not the same bytes, or when
`findArgsKey` differs from `encodingKey` (`find:argsKey`).

The reads (js-bson, the driver lane's `ReadArgs` plus `op` and `meta`) and the request go to
`fuseRunMongo(client, transformPlan, requestJson, reads) -> Promise<string>`: on the driver
runtime it runs the count and find (both in flight), decodes and transforms the documents (the
driver crate's `transform_read`) into the core's values and runs the core (`afterRead`,
population, result JSON). Documents are converted in chunks of 32 on the runtime's workers while
the cursor still yields, like the driver lane's transform. Guided by the collection plan, a raw
(still undecoded) json value or rich text without node types that have `afterRead` work is not
converted: it becomes a raw leaf (`payload_fuse::RawLeaves`, an empty object identified by its
address in the job's table, written as the driver lane's JSON text of the subtree). The traversal
never reaches into one, because only plan leaves become raw. Canonical text converts everything.
The spawned task boxes the core's future when a worker first polls it (WP-BE): spawning moves a
task's future into its cell on the calling (JS) thread, and the core's future is large
(`PAYLOAD_RS_FUSE_SPAWN_BOXED=off` spawns it whole).
A find whose documents populate nothing runs their `afterRead` traversals on several threads
(contiguous runs of documents, joined in document order: no state crosses documents there), and
the result JSON writes a large array of its top levels (a page's documents) the same way; a
result with many documents is freed on a background thread after its text is written. From 64
documents, one thread per 32, at most `PAYLOAD_RS_FUSE_PAR_THREADS` (default a third of the
cores, 1 to 4; `1`: all on the calling thread); `PAYLOAD_RS_FUSE_PAR_MIN=<n>` lowers the
threshold (from `n`, one thread per `n / 2`) so the lane suites' small results take that path.
Shadow mode also runs the exact lane traced and compares its driver
operations (filter, sort, projection, skip, limit, hint, collation as js-bson serializes them)
with the fused reads. The exact lane's sub-queries run on mongoose, so shadow mode also traces
the Node driver's `Collection` calls; the ids at a sub-query's `path` are taken from the exact
lane's command (they must be ObjectIds: what the same sub-query returned there; the results are
compared on their own).

Joins (WP-S, WP-U, 2026-11-26): a collection with join fields (no polymorphic joins) is read
through db-mongodb's `aggregatePaginate` with `buildJoinAggregation`'s stages, re-stated by
`joinStages` (src/fuse/mongo.ts): one collection per join, the main documents (not `versions`),
not `locale: 'all'` (`joins:allLocales`), `useJoinAggregations` (else `resolveJoins`). A joined
collection with drafts read with `draftsEnabled` (or from `queryDrafts`) joins its `latest`
versions: the versions model, `buildQuery` of `combineQueries(appendVersionToQueryKey(where), {
latest: true })` on its version fields, `getQueryDraftsSort`, `foreignField` under `version.`, the
documents' `parent`s; inside `queryDrafts` (`versions`) the join's value is at `version.<path>`,
matched on `parent`.

- **The join query** is payload's `sanitizeJoinQuery`, re-stated by `fusedJoinQuery`
  (src/fuse/joins.ts) on a copy of the operation's `joins`: per join (in `collectionConfig.joins`
  order) the joined collection's read access (without `overrideAccess`: compiled, `true`, `false`
  or a plain JSON where; anything else guards `joins:access:*`), `false` drops the join, a where is
  `sanitizeWhereQuery`'d and combined (`combineQueries`) after the field's `where`. The join's
  `where` must pass the conservative validator (`isAcceptedWhere` on the joined collection, `id`
  paths only without `overrideAccess`: `joins:where`); without `overrideAccess` a join sort
  (`sort || field.defaultSort || defaultSort`) guards `joins:access:sort` (`validateSortQuery`
  checks field access). The operation's own read evaluates the access through `evaluateOnLane`
  (guard sampling: a sampled call runs the exact lane). Upstream changes the caller's `joins`
  object in place: after a fused success the same changes are applied to it with the recorded
  access results (`replayJoins`; shadow mode compares them with the exact lane's). GraphQL
  sanitizes too (its access calls run) and passes `joins: false`.
- **Per join**: `$lookup` (`as: '<path>[.<locale>].docs'`, the locale suffix for a localized join
  field, `foreignField` from `on` / `getForeignPath({ locale })`, `localField: '_id'`, pipeline
  `[{ $match }, { $sort }, { $skip }?, { $limit: limit + 1 }?]`; `$match` is
  `JoinModel.buildQuery` of the join's `where`, the uncast `buildFilter` on the joined collection,
  no relationship sub-queries), the `$addFields` mapping `docs` to `_id`s with `hasNextPage`, with
  `count` the `totalDocs` `$lookup` / `$addFields`, then the `$slice`. Join query values: `limit`
  (finite number, default `defaultLimit ?? 10`), `page`, `count` (boolean), `sort`, `where`;
  anything else `joins:values`.
- **Served reads**: `findOne` (`[{ $match: query }, { $limit: 1 }, ...stages, { $project }?]`),
  `find` (`aggregatePaginate`: `[{ $match: query }, { $sort }, { $skip }, { $limit }?, ...stages,
  { $project }?]` beside its count, `estimatedDocumentCount` for an empty query, else
  `countDocuments` of the cast query; no collation, no sub-queries; the result meta in
  `aggregatePaginate`'s order and arithmetic: `totalPages` without `|| 1`, `pagingCounter`, ...,
  `payload_fuse_mongo::aggregate_page_result`) and population's nested finds (section 9:
  `related.backend.pipeline`, the stages after `$match` as hex of js-bson `{ stages }`: `$sort`,
  `$skip: 0`, the join stages, `$project`; natively `[{ $match: <the id filter> }, ...stages]`, in
  the fused write's transaction when there is one), all read as raw documents (no `leanWithId`).
  Aggregation pipelines are not cast by mongoose: the stages are sent as built.
- **Nested finds without `overrideAccess`** (population): `relatedEntry` (src/fuse/populate.ts)
  sanitizes the nested find's `joins: undefined` with the access results predicted for the
  operation's `req` (`evaluateCompiled`, no sampling) and builds the stages from them; the request
  carries them (`related[slug].joinAccess: [{ id, slug, result }]`) and the core evaluates each
  function where the nested find runs (after its own access, only when that read; `lane_call`:
  guard sampling at the real call), with the nested `req` (`req.query.depth`), bailing
  `populate:joins:access:changed` when a result differs from the prediction.
- **Collection read access returning a where** in a nested find (the perf suite's complex posts,
  loaded as a join's `docs` with a `maxDepth` above the default 1): predicted the same way
  (`predictedAccessWhere`; only for functions seen returning a where, on a lane or through the
  core's `populate:access:where:<slug>` bail, since a prediction costs a JS evaluation per call),
  the nested reads
  hold `combineQueries({ id: { in } }, where)`'s `buildQuery`: `{ $and: [<ids>, <where's query>] }`
  (`related.backend.accessFilter`, cast by mongoose for `Model.find`, or `accessMatch`, uncast, for
  the aggregation); the request carries the prediction (`related[slug].accessResult`) and the core
  checks the evaluated result against it (`populate:access:changed`). Only backends with
  `relatedBackend` (MongoDB) receive it; elsewhere a where result still bails
  `populate:access:result`.

Draft reads (WP-AK, 2026-11-29; without `overrideAccess` since WP-AL, section 3): `find` /
`findByID` with `draft` on a collection with drafts read db-mongodb's `queryDrafts`, re-stated by `queryDraftsReads`: the
versions model, the version fields (`buildQuery` without a collection slug of `combineQueries({
latest: { equals: true } }, appendVersionToQueryKey(fullWhere))`, `buildSortParam` with `versions`
of `getQueryDraftsSort`, the projection of `getQueryDraftsSelect`), `Model.paginate` or, with join
stages, `aggregatePaginate` (find.ts passes `pagination: usePagination`, queryDrafts sets `limit`
only when positive). The reads carry `versions: true`: after the versions plan's transform each
document becomes `doc.version ?? {}` with `id = doc.parent` (a `version` that is not an object or
a `parent` that is not a string bails `mongo:drafts:*`). findByID (`shouldQueryDrafts`) is
`findOneDrafts`: the latest version (`limit: 1`, `pagination: false`, its first document: `one`);
when there is none, `orElse`: `queryDrafts` of any latest version of the id (`select: { parent:
true }`, without access or trash; one found leaves no document: `findByID:notFound`, the exact
lane throws) and then the document's `findOne` (the `dbSelect` adds `createdAt` / `updatedAt` to
an include select), each with its own transform plan. Reused encodings (by-id template,
repeated arguments) take the versions plan of the first read; shadow mode compares the plan too.
Shadow mode compares the traced reads of the chain as far as the exact lane ran them.

Shadow mode compares the traced `aggregate` (its pipeline, before the count of a `find`) with
the fused one. The core populates a join's `docs` like `relationshipPopulationPromise` (every
truthy entry, its `id` when truthy, into `docs[index]`; no `null` filtering; `maxDepth` applies).

## 9. Population (depth >= 1)

Upstream populates through the request dataloader (`relationshipPopulationPromise`,
`batchAndLoadDocs`): the loads of one level form one batch in load order (a repeated key is served
from the cache: the same object), grouped by everything in the key but the id (first appearance
order) into one nested `payload.find({ where: { id: { in } }, pagination: false })` each, one after
the other, each nested find populating the next level before it returns. The core reproduces it
(`populate.rs`): `afterRead` records the loads (paths of the slots, the dataloader keys), the
batches run depth first through `ReadSession::populate_find` (SQLite: the engine's `find`; MongoDB:
the cast `{ $and: [{ _id: { $in } }] }` with the collection's sort and projection), the nested
documents get their own `afterRead`, documents are matched to keys by id, missing ones keep the
id, trashed ones become `null`, hasMany arrays drop `null`s. A nested find with `draft` on a
collection with drafts (MongoDB, `overrideAccess`; otherwise the collection is not served) reads
`queryDrafts` (section 8): `related.backend.drafts` is its reads built with a sentinel id, `ids`
the path of the `$in` array that held it, which the native call fills with the batch's ids.

The request carries `"pop": { draft, joins, locale, req, related: { [slug]: { plan, select,
selectMode, sort, trash, numberID, auth, backend, access, accessResult, fieldAccess, joinAccess }
} }` for the collections the levels can reach (an unlisted one bails; `access` / `fieldAccess`:
their compiled read access and field read access without `overrideAccess`, section 3 and 2,
evaluated with the request's `accessReq`; `accessResult` / `joinAccess`: the predicted where of
`access` and the read access of the collections their joins read, section 8). A populated result is `#` plus `{ r, x, p, k, n }`: the result with each
document written once (`p`: the other paths that hold the same object), documents only the
dataloader holds (`x`, e.g. trashed ones), the dataloader entries in cache insertion order (`k`:
`[slug, id, depth, currentDepth, path | null]`) and the nested finds (`n`: their depth). JS
(`fuse/populate.ts`) restores the shared objects, primes `req.payloadDataLoader` with
`createDataloaderCacheKey` keys and those objects (the cache upstream leaves: same keys, same
order, same objects), and replays the nested finds' `req` mutations (`req.transactionID = null`, or
the Rust-owned transaction's id the keys carry when the read runs in one,
`createPayloadRequest({ depth, ... })`). Shadow mode compares the keys, the cached objects' places
in the result and the `req` state with what the exact lane left.

## 10. Globals (WP-AO, 2026-11-29)

`findGlobal` (globals/operations/findOne.ts) is fused like `findByID` (`fuseFindGlobal`, called by
the `globalFindOne` drop-in of `src/ops-global`): the **global plan** (`getGlobalPlan`, the
collection plan's rules on the sanitized global config: no `beforeOperation` / `beforeRead` /
`afterRead` hooks, no `select` function, eligible fields), keyed by the global config.

- Guards: the collection reads' request and value guards, `args.slug === globalConfig.slug`, no
  `data`, no `includeLockStatus`, no `draft` on a global with drafts (`global:draft`:
  `replaceWithDraftIfAvailable`); without `overrideAccess` the global's compiled read access
  (`executeAccess({ slug, req })`'s arguments) and no field read access functions
  (`global:access:field`: the core passes them a collection's arguments); `disableErrors` with an
  access result other than `true` (`global:disableErrors`: upstream returns `null` for a missing
  document); a backend with `encode` (MongoDB).
- Reads (`encode('findGlobal', { slug, locale, select, where })`, src/fuse/mongo.ts
  `findGlobalReads`): db-mongodb `findGlobal`, `buildQuery({ globalSlug })` of
  `combineQueries({ globalType: { equals: slug } }, where)` with the global's fields, then
  `Model.findOne(query, {}, { lean, select, session })` on the globals model, cast by mongoose
  itself (`castQuery`: the discriminator schemas), the driver lane's `global` transform plan.
  Relationship sub-queries are not fused for globals.
- The core (`"op": "findGlobal"`): `hasDoc` is a non-empty object; without one the result is `{}`
  when the request says `"missing": "empty"` (no `overrideAccess` and an access result other than
  `true`), else `afterRead` runs on `{}` (default values); `"dropGlobalType"`: the sanitized select
  removes `globalType` (include without it, exclude with `globalType: false`); then `afterRead`
  and population as findByID's (`currentDepth` 1, the request's `flattenLocales`).
- Not fused: `findGlobalVersions`, `findGlobalVersionByID`, `countGlobalVersions` (the exact lane
  on the driver lane), draft reads of globals, the text lane (`fusedOperationText('findGlobal')`).

Lane suite: test/__rs/fuse-globals (also passes on the TS engine).

## 11. The hooked read lane (WP-AN, 2026-11-29)

`find`, `findByID` and `count` of a collection whose read path holds user hooks (`src/fuse/hooked.ts`,
`src/fuse/hookedAfterRead.ts`). The hooks stay JS functions, uncompiled: they read and change the
documents while `afterRead` walks them (`data`, `siblingData`, `originalDoc` are the live objects)
and have side effects, so the documents live on the JS heap from the database read on, and every
hook runs where upstream runs it.

- **Taken** when the fused lanes refused the call (`ops/index.ts`: first the fused lane, then this
  one) and the hooked plan (`getHookedCollectionPlan`: the section 2 plan with the read hooks
  recorded in `hooked` instead of ineligible) is eligible with hooks, `req` is accepted, no
  `transactionID` (or a Rust-owned one, section 3), and a fused target serves the adapter. Without `beforeOperation` hooks the
  request of step 2 must be built from the caller's arguments (a call the guards refuse runs on the
  exact lane whole, before any hook ran) and is the one read; with them it is built once, from what
  the hooks returned (WP-BF: a call its guards refuse continues on the exact lane after them).
  `PAYLOAD_RS_FUSE_HOOKED=off` (and `PAYLOAD_RS_FUSE=off`) turns it off;
  `PAYLOAD_RS_FUSE_HOOKED_TRIM=off` (a measurement switch) also builds it from the caller's
  arguments first and splits every hook's path segments, as before WP-BF.
- **Order of a call**, upstream's statements in upstream's order:
  1. `buildBeforeOperation` (upstream's own function) on the caller's arguments;
  2. the request of section 4 built from the arguments the hooks returned, with every guard of
     sections 2 and 3 that applies before the database call (compiled collection access, the where
     validator, `includeLockStatus`, drafts: `hooked:draft`, ...), with `"raw": true` and without the
     `afterRead` parts (population and field access run in JS);
  3. one native read. `raw` makes the core return the `payload.db.find` / `findOne` / `count`
     result itself, plus the auth `collection` key (`{ ...doc, collection }`); on MongoDB each
     document without that key is written as one raw leaf of the driver lane's JSON (what the
     driver lane's `payload.db.find` would have parsed);
  4. `replayJoins` (section 8), then the operation's rest: the `beforeRead` loops, `afterRead` per
     document, the `afterRead` loops, `buildAfterOperation`, as `find.ts` / `findByID.ts` /
     `count.ts` write them (`query` is the operation's `fullWhere`).
- **Steps run in JS** (round 2): a collection `select` function (the hooked plan records it like a
  hook, `select:function`) is called by upstream's `resolveSelect` (then `sanitizeSelect`) after
  `beforeOperation`, where `find.ts` / `findByID.ts` call it; the request reads the select it
  resolved (`isSelectTree`, else the exact lane). Without `overrideAccess` the collection's read
  access runs as upstream's `executeAccess({ slug, disableErrors, req })` (findByID: with `id`)
  at upstream's call point, uncompiled functions included: `false` (`disableErrors`) returns
  upstream's empty result, a falsy result without `disableErrors` throws its `Forbidden`, a where
  constraint must be inert (`access:where`) and is combined into the request like upstream
  combines it. Then, without joins in the call (their `sanitizeJoinQuery` runs between them
  upstream), upstream's `validateSortQuery` / `validateQueryPaths` run on the sort and the
  `where` the hooks returned (find: one `policies` object, count: the `where` only; a
  `QueryError` is upstream's), which may rewrite the `where` before the request is built from it;
  the request then needs only a `where` shape the validator accepts (not `id` paths) and allows
  a sort. Once such a step ran, a native bail is served by
  the operation's own `payload.db` call of the request's arguments (`adapterRead`) instead of the
  exact lane; a guard refusing the request after them continues on the exact lane, which runs them
  again (`guards['hooked:after-js']`). The lane's silent refusals are counted:
  `ineligible['hooked:<reason>']`, `guards['hooked:transaction' | 'hooked:<target>']`.
  Before any of these steps the lane builds the request once as if they returned the call's own
  `select`, `true` and the unchanged `where` (`isServedBeforeJS`): a call refused then continues on
  the exact lane after `beforeOperation` only (`guards['hooked:before-js']`), so only a step's own
  result (a non-inert access constraint, a select that is not a tree, a rewritten `where`) can
  still lead to `hooked:after-js`.
- **Native `afterRead`** (round 5, `PAYLOAD_RS_FUSE_HOOKED_NATIVE=off` turns it off): a find whose
  hooked plan records only operation-level read hooks (collection `beforeOperation` / `afterRead` /
  `afterOperation`, a `select` function: `hookedFieldsNative`; a user `beforeRead` or any field
  hook, rich text hook or field read access without `overrideAccess` keeps the JS traversal) and
  that populates nothing (`depth && currentDepth <= depth` false after `beforeOperation`, or no
  relationship fields) reads with the fused request of section 2 without `raw`: the collection's
  own `beforeRead` (upload legacy file data) and the `afterRead` field traversal run natively,
  and the documents go straight to the collection `afterRead` hooks, then `afterOperation`. No
  user function runs between the read access and those hooks, so the order of everything inside
  the operation is upstream's (D1 covers the fewer ticks). A collection read access the compiler
  refused makes a find a candidate only for this mode; the decision (depth, `isServedBeforeJS`)
  is taken after `beforeOperation` and before the access runs, else the exact lane continues. A
  native bail reads with `adapterRead` and runs the `beforeRead` hooks and the JS traversal. In
  shadow mode the adapter's documents always take that JS path, are compared with the native ones
  (`lane: 'hooked-native'`) and are the ones returned. Hits: `hits['find:hooked-native']`. A find
  that would need the lane's JS steps (a `select` function, a refused read access) and does not
  qualify runs on the exact lane whole, decided before any hook runs where possible: a population
  batch (`where: { id: { in } }`) of fewer than `PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS` (default 64)
  IDs, or a call that populates with the caller's arguments (performance only: the native read's
  fixed cost outweighs the traversal it saves on small batches).
- **Read cache**: the lane's reads go to the backend from Rust (`run`), past the MongoDB driver
  lane's cross-request read cache (`readCache`). With a cache, a read outside a transaction goes
  through it instead (`FusedTarget.runCached`, cache method `fused`): keyed by the request JSON
  and the encoded reads, invalidated by the collections those reads touch (`find` / `findOne` /
  `count` reads without sub-queries; others run uncached). The lane's requests read only what
  they encode (no population, no field access) and the native core reads nothing else but the
  request and the database, so a hit is the text a miss would return; bails are never kept. A hit
  settles through the settle port like a miss. `test/__rs/fuse-hooks/nativeReadCache.int.spec.ts`
  checks calls and results against an instance without the cache, also after writes.
- **Speculative reads**: with the adapter's `speculativeReads` (mongo-driver/speculate.ts), the
  same reads (those `runCached` would cache) are recorded and sent early like the driver lane's
  reads, under the same key as the cache's (method `fused`, request JSON and encoded reads), with
  the same rules: a byte-equal key, the write generations of the collections they touch, settling
  as a lane read, errors and bails never surfacing (the real read runs), nothing outside a REST
  `GET` or in a transaction. `test/__rs/fuse-hooks/nativeSpeculate.int.spec.ts`.
- **After the `beforeOperation` hooks ran**, a refused guard or a native bail (`bails['hooked:*']`)
  continues on the exact lane without running them again: the core ops' `find` / `findByID` /
  `count` take a second argument `afterBeforeOperation` (`true`: the arguments are what the hooks
  returned, the operation starts after them; binding `API_VERSION` 4).
- **`hookedAfterRead`** is upstream's `afterRead` traversal (`index.ts`, `traverseFields.ts`,
  `promise.ts`) with the same statements, `await`s and promises: a field that can reach an `await`
  (hooks, field read access without `overrideAccess`, a default value, rich text) runs upstream's
  `promise()` body as an `async` function; any other field runs it synchronously and pushes a
  fulfilled promise. What it leaves out is config work only (the per-field argument literal, the
  path strings of named fields built from a per-level prefix, path segments only for a hook: a
  named field's are fresh copies of its level's split prefix plus its name, WP-BF).
  Microtask ticks inside the traversal are upstream's, so the order of hook calls across fields,
  rows and documents is upstream's.
- **Shadow mode**: the lane runs, its native read is compared with the adapter's `payload.db`
  call of the same arguments (on MongoDB through `shadowExact`, which also compares the driver
  operations), and the operation continues with the adapter's result.
- **Counters**: `hits['find:hooked' | 'findByID:hooked' | 'count:hooked']`, `bails['hooked:*']`.
- **Proof**: `test/__rs/fuse-hooks` calls every hook kind (synchronous and async collection and
  field hooks, field access, defaults, hidden fields, arrays, blocks, named and unnamed tabs, rows,
  population with the related collection's hooks, auth collections, a `beforeOperation` returning
  new arguments, a missing document) and compares the hook calls, their order, their arguments and
  the results with a golden recorded on the TS engine (`PAYLOAD_ENGINE=ts RECORD_GOLDEN=1`); it
  passes on `ts`, the default, `PAYLOAD_RS_FUSE=shadow` and `off`, and an extra `await` in the
  traversal fails it.

## 12. GraphQL read projections (WP-BD, 2026-12-01)

GraphQL's read resolvers (`packages/graphql`: `Posts` / `Post` find and findByID, a global's
`findOne`) call the operation with `depth: 0` and, without the `select` argument, no `select`:
upstream returns every field of every document, and graphql-js reads only the selected ones. The
fused lanes write only the top-level keys GraphQL reads; JS parses nothing else.

- **What GraphQL reads** (`packages/graphql/src/utilities/readProjection.ts`): per document, each
  selected field's GraphQL name and its config field's name (`extensions.field.name`: a name
  `formatName` changes), through aliases, named and inline fragments (on the paginated type too:
  the `docs` fields' selections), `@include` / `@skip` ignored (a superset), and always `id` and
  `_id` (the group, named tab and join resolvers read them). A selected field keeps its whole
  value: nested resolvers (groups, tabs, arrays, blocks' `resolveType` on `blockType`,
  relationships, joins) read it as upstream returns it. A selected rich text field keeps the whole
  document (its editor's `graphQLPopulationPromises`, feature code, receive it as `siblingDoc`).
  Kept per (cached) field node of the root field and schema.
- **Only where nothing else sees the result.** The resolver registers the projection for its
  operation argument object (a `WeakMap` on `globalThis`,
  `Symbol.for('payload.graphql.readProjections')`) only when it runs as the root field it is
  installed on (`info.path.prev` undefined and `info.parentType.getFields()[info.fieldName].resolve`
  is the resolver itself: a custom query calling it, or a field overriding it, gets the whole
  documents), with the Rust engine, `PAYLOAD_RS_GRAPHQL` not `off` and
  `PAYLOAD_RS_GRAPHQL_PROJECT` not `off` (perf variant `rs-graphql-project-off`). The result goes
  to graphql-js only: no dataloader entry (the relationship resolvers' loads are separate
  operations, never projected), no `req` state. `fuseFind` / `fuseFindByID` / `fuseFindGlobal`
  apply it (`withProjection`); the text lanes, the hooked read lane (user hooks see the whole
  document: section 11), the fused writes' result reads and populated results (`depth` > 0, the
  documents are dataloader entries) never do.
- **Unchanged operation.** The request carries `"project": [keys]`; the core applies it after
  `afterRead` (compiled field access evaluated on the whole document, defaults, hidden fields,
  rich text) and population, right before writing the result JSON (`find`: each page document,
  `findByID` / `findGlobal`: the document; key order kept), so every observable step of the
  operation (access calls and their sampling, database reads, `req` mutations) is the one it is
  without projection. A value the writer would bail on in an unselected field no longer bails
  (graphql-js never reads it). The SQLite fast path (`find_json`) writes whole documents (a
  superset).
- **Shadow mode** compares the fused result and the exact lane's restricted to the same keys
  (`projectResult`): a difference in any selected key is a lane difference, a key the core kept
  beyond the projection is not (the exact lane's whole result is returned).
- **Counters**: `projected[op]` (a subset of `hits`).
- **Proof**: test/\_\_rs/graphql-lane (`should project GraphQL reads like upstream`: 17 selection
  shapes through the projected path and upstream's, bodies and the user code's observations equal:
  the related collection's access calls, the read hooks' document keys, a custom query reading the
  built-in resolver's whole result; `should write only the projected keys of fused documents`).
  Dropping `id`, the resolver identity check or a selected key in the core fails it; the last one
  also in shadow mode (lane differences).

## 13. The GraphQL byte lane (WP-BG, 2026-12-01)

A GraphQL request whose whole response is one fused read is answered with the response body the
core writes: the bytes graphql-http would send (`JSON.stringify` of graphql-js' execution result),
without graphql-js executing it and without the result reaching the JS heap.

- **Where** (Rust engine, `PAYLOAD_RS_GRAPHQL` not `off`, `PAYLOAD_RS_GRAPHQL_BYTES` not `off`):
  the GraphQL route's graphql-http handler (packages/next/src/routes/graphql/handler.ts) parses,
  validates and answers every request as before; its `execute` step asks the lane first
  (`graphQLByteLane`, packages/graphql/src/utilities/byteLane.ts). A served request's `execute`
  returns a stand-in result without errors (`{ data: null }`), so graphql-http's own
  `makeResponse` gives the status (200), status text and content type (the accepted media type),
  and its body is replaced with the lane's bytes (`bytesBody`, RUST_HTTP_LANES.md section 7). Not
  with `payload.extensions` set (it receives graphql-js' result).
- **Eligibility**, decided once per (schema, document, operation name) and cached on the document
  (the document cache keeps one object per query string):
  - a `query` without directives anywhere (`@include` / `@skip` depend on the variables; v1);
  - root selection: `__typename` entries and exactly one field, whose `resolve` is one of
    Payload's root read resolvers (`find`, `findByID`, a global's `findOne`), recognised by
    identity in a registry the resolvers register themselves in (`payloadResolvers`): a custom
    query, a wrapped or replaced resolver is not served;
  - every selected field: graphql-js' default resolver or Payload's own renaming resolver
    (`parent[field.name]`, `formatName`d fields) or group / named tab resolver
    (`{ ...parent[name], _id }`), registered the same way. Relationships, uploads, joins, rich
    text (their resolvers load, populate or call the editor), blocks (a union), unions and
    interfaces, objects with `isTypeOf`, and keys `Object.prototype` has are not served;
  - output types: `String`, `Int`, `Float`, `Boolean`, `ID`, Payload's `JSON` and `DateTime`
    scalars (by identity), enums whose values are strings (`EmailAddress` and other scalars: not
    served), lists, non-null, object types; fragments (named, inline) only on the object type
    itself, a named fragment spread once per selection set (graphql-js' `collectFields`).
    The plan (`gql`, JSON) is the response prefix and suffix around the root field's value and its
    type tree; reasons for ineligible documents count as `ineligible['graphql:<reason>']`.
- **Per request** (`bails['graphql:<reason>']`, nothing observable ran): variables coerced with
  graphql-js' `getVariableValues` (any error: `variables`), the root field's arguments with
  `getArgumentValues` (a throw: `arguments`), the `select: true` argument (`select`: its select
  reads the resolve info). Then the resolver's own code builds the operation's arguments
  (`operationArgs`, registered with the resolver; it runs on a copy of the GraphQL context, and
  its changes to `req` are the ones the resolver makes again when graphql-js runs it after a
  bail: `isolateObjectProperty`, `req.query.draft`, idempotent).
- **Access.** For a collection read, payload's REST byte lane rules decide the collection's read
  access without user code (`isAccessFusable` / `isAccessGranted`, RUST_HTTP_LANES.md section 4
  and 7): when nothing else of `overrideAccess: false` has an effect (no field read access, `where`
  and sort on plain top-level fields) and the collection has no join field (`sanitizeJoinQuery`
  evaluates the joined collections' access), the read runs with `overrideAccess: true` and its
  body is kept only when the access is `true` (Payload's `defaultAccess`, or a compiled function's
  IR result outside guard mode's sampled calls; else `bails['graphql:access']`). Taken for
  Payload's default access (decided without the compiler) and where the fused lane's own access
  path would not serve the read (a `where` path other than `id`, a sort); otherwise the fused
  lane's own compiled access applies (section 2), which costs less per request than the REST
  rules' IR evaluation (about 26 against 32 µs, profiled). Globals: section 10.
- **The native call** is the text lane's request (`fusedGraphQLBytes`, src/fuse/index.ts: the
  same builders and guards, no population: GraphQL reads with `depth: 0`) with `"canonical": true`
  and `"gql": <plan>`. The core (`crates/payload-fuse/src/graphql.rs`) runs the read and its
  `afterRead` as for any fused read, then writes the plan's prefix, the root field's value
  completed like graphql-js' `completeValue`, and the suffix:
  - field order of the selection, response keys (aliases), `__typename` as the type's name;
  - missing or `null` values as `null`; a non-null field without a value bails (graphql-js
    reports an error);
  - `String` (strings, booleans as `"true"` / `"false"`, finite numbers as `Number::toString`),
    `Int` (integers in the 32-bit range, booleans as `1` / `0`), `Float` (finite numbers, booleans),
    `Boolean` (booleans, finite numbers as `!== 0`), `ID` (strings, integer numbers as strings);
    numbers written as `JSON.stringify` does (`-0` as `0`); anything else bails;
  - `JSON`: the value as `JSON.stringify` writes it (canonical text);
  - `DateTime`: graphql-scalars parses the string and `JSON.stringify` writes the `Date`'s
    `toISOString()`: a string already in that form (`YYYY-MM-DDTHH:MM:SS.sssZ`, valid date and
    time) is written as is, any other value bails;
  - enums: the name of the value (`GraphQLEnumType`'s value lookup, the last of equal values);
    a value without a name bails;
  - a group or named tab: an object whatever the value; its fields read the value's own keys when
    it is a plain object.
    A served request counts `hits['<op>:graphql']` (the native call) and `hits['graphql:served']`
    (its body answered the request).
- **Shadow** (`PAYLOAD_RS_GRAPHQL_BYTES=shadow`): the lane runs and its body is kept aside,
  graphql-js answers, and the handler compares the body graphql-http built (and its status 200)
  with the lane's byte for byte (`hits['graphql:shadow']`; a difference is a lane difference,
  `diffs` with `kind: graphql-bytes`). With `PAYLOAD_RS_FUSE=shadow` or `off` the lane serves
  nothing.
- **Proof**: test/\_\_rs/graphql-lane `should answer from the byte lane like upstream` (36 requests,
  each through the lane, the fast path without it and upstream's path; status, header list and
  body equal; per request whether the lane served it).

## 14. The GraphQL byte lane's relationship fields (WP-BK, 2026-12-02)

The byte lane (section 13) also serves selected relationship and upload fields whose resolver is
Payload's own (packages/graphql `schema/fieldToSchemaMap.ts`, registered as `kind:
'relationship'`; a polymorphic field's union `resolveType` as `kind: 'relationshipUnion'`). It
does not use the operation's `depth` population (section 9): GraphQL reads with `depth: 0`, and
each relationship field resolves itself.

- **What the resolver does** (upstream, per field and parent): `parent[field.name]`'s ids are
  loaded with `context.req.payloadDataLoader.load(createDataloaderCacheKey({ depth: 0,
  currentDepth: 0, overrideAccess: false, showHiddenFields: false, select: undefined, draft:
  Boolean(args.draft ?? req.query?.draft), locale: args.locale || req.locale, fallbackLocale:
  args.fallbackLocale || req.fallbackLocale, transactionID }))`. A single field returns the
  document, `null` for a falsy id, a missing or denied document, or a polymorphic value whose
  collection GraphQL does not serve; a polymorphic one `{ relationTo, value: { ...doc,
  collection } }` (the union's type is `value.collection`'s); a hasMany field pushes each found
  document when its load settles, `null`s left out.
- **The request state.** `context.req` is the root resolver's `isolateObjectProperty` proxy (its
  own `locale`, `fallbackLocale`, `transactionID`); the dataloader's `batchAndLoadDocs` runs with
  the request the dataloader was made for (the proxy's target), and each nested `payload.find`'s
  `createPayloadRequest` changes that request (`locale`, `fallbackLocale` sanitized,
  `transactionID = null`, `query.depth = 0`, `context`). The keys, read through the proxy, never
  see those changes. JS replays them on the target from the core's result.
- **Batches.** The loads of one level form one batch: level 1 loads while graphql-js completes
  the root result synchronously (walk order: selection order, list order, depth first); a level's
  nested finds run before the next level's resolvers (dataloader 2.2.3 dispatches after the
  microtask queue drains). `batchAndLoadDocs` groups a batch's new keys by everything but the id
  (first appearance) and runs one `payload.find({ where: { id: { in } }, pagination: false,
  disableErrors: true, trash: true when the collection has trash })` per group, one after the
  other; documents are matched to keys by id.
- **hasMany order.** A load whose key is new to the batch settles with the batch (keys in batch
  order); a cache hit (`load` of a key seen before, in this batch or an earlier one) is a promise
  resolved with the cached one, two microtask ticks later. So a hasMany field's documents are
  its fresh loads in item order, then its cache hits in item order. Past the first level, a key
  first loaded by several resolvers of one batch makes the order depend on the order the parents
  settled (single, hasMany and polymorphic resolvers take different tick counts): a hasMany field
  with two or more found documents and such a key bails (`graphql:rel:order`). A batch past the
  first level whose groups leave the request with different `fallbackLocale`s also bails
  (`graphql:rel:fallback-order`: the last nested find's sanitized value stays on the request).
- **Eligibility** (per plan, `utilities/byteLane.ts`): every relationship field's resolver
  registered; a union only as a relationship's `value`, completed per member type (fragments on
  the union or the member apply, fragments on another member are skipped); the field name not an
  `Object.prototype` key. `PAYLOAD_RS_GRAPHQL_RELATIONS=off` makes them ineligible (perf variant
  `rs-graphql-relations-off`).
- **Per request** (TS, before any read): the relationship fields' arguments coerced by
  graphql-js' `getArgumentValues` on their first node (`arguments` bail); the root read's access
  decided before the read when it runs with `overrideAccess` (`isAccessGranted`: a denied read
  runs no loads). Then (src/fuse/graphqlRelations.ts, guards `graphql:rel:*`): the operation's
  `req` an `isolateObjectProperty` proxy of `locale` / `fallbackLocale`, no transaction, the
  dataloader unused (`isFreshDataLoader`), `req.user` / `headers` as the nested finds keep them,
  one locale (every `locale` argument equal to the request's: the nested finds read at it), and
  each related collection one the population lane serves without `overrideAccess` (`relatedEntry`:
  fused plan, no hooks, no `defaultSort`, compiled or default read access, compiled field access,
  compiled read access of its join fields' collections, the config passing the join query checks
  of section 8; the keys' `select` is `undefined`, never `defaultPopulate`). The joined
  collections' access is not predicted (`fusedJoinQuery({ predict: 'unused' })`): the nested finds
  pass `joins: false` to the database, so its result changes nothing the read returns; the core
  evaluates it where each nested find runs (guard sampling) with any result accepted.
- **The request** adds `"gpop"` (section 9's `related` entries with `drafts`, the nested finds'
  `req` / `locale`, `joins: false`, and an `accessReq` snapshot for the related access functions)
  and `"grel"`: `{ s: [[draft, fallbackLocale argument (JSON) | null], ...] (per field node), f:
  req.fallbackLocale (JSON), t: [[fallbackLocale JSON, sanitized JSON], ...] }` (with
  localization: `sanitizeFallbackLocale` of every value a key can hold, at the request's locale).
- **The core** (`graphql::write_response`) writes the response with a hole per relationship field
  and parent, keeps a dataloader of the call (keys: slug, id, `fallbackLocale`, `draft`; an id
  `isValidID` rejects resolves to nothing), and per level runs the batch's nested finds like
  section 9's (`nested_args`, the compiled read access with `req.query.depth = 0`, the sanitized
  `fallbackLocale` and `transactionID: null`, the join access, `populate_find`, the auth
  `collection` key, the upload `beforeRead` data, `afterRead` with the sanitized fallback, no
  hidden fields, `depth: 0`), then fills the holes with the resolvers' values completed for their
  selection (whose relationship fields are the next level's). A draft load of a collection with
  drafts bails (`graphql:rel:draft`: `queryDrafts` without `overrideAccess`), an id of the wrong
  type (`graphql:rel:id`), a `relationTo` outside the union (`graphql:rel:relationTo`). With
  nested finds, the text is `#[fallbackLocale, ...]\n` + body: JS replays each nested find
  (`req.transactionID = null`, `createPayloadRequest({ depth: 0, fallbackLocale, locale, req })`)
  on the dataloader's request and sends the body. The dataloader is not primed: nothing reads it
  after the response. In shadow mode (`PAYLOAD_RS_GRAPHQL_BYTES=shadow`) nothing is replayed:
  graphql-js then runs the request from the request as it was (a replayed `fallbackLocale` would
  reach its root read through the root resolver's proxy).
- **Proof**: test/\_\_rs/graphql-lane `should answer relationship selections from the byte lane
  like upstream` (30 requests through the lane, the fast path without it and upstream's path:
  status, headers and body equal; the related collections' recorded access calls equal; per
  request whether the lane served it), in every mode (default, `PAYLOAD_RS_GRAPHQL_BYTES=shadow` /
  `off`, `PAYLOAD_RS_FUSE=shadow` / `off`, `PAYLOAD_ENGINE=ts`). Mutants fail it: hasMany in item
  order, cache hits dropped, a missing document as its id, the union's first member for every
  value, the read access ignored, the nested finds' `afterRead` with the operation's fallback, the
  loads' `draft` without `req.query.draft`, the replay in shadow mode.
