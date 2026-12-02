# Payload → Rust engine port

Goal: move Payload's engine into Rust while every user-facing TypeScript API
(`buildConfig`, `getPayload`, the Local API, REST, GraphQL, adapters like
`sqliteAdapter(...)`, hooks, access functions, `payload.db.drizzle`) keeps
working exactly as it does upstream.

Upstream base: see `UPSTREAM.md`.

## Status (2026-11-22, linux x64, Node 24.22.2, MongoDB 8.2.11, PostgreSQL 17.11)

**The Rust engine is the default** (`PAYLOAD_ENGINE` unset; `ts` selects upstream). Install the
packages built from this tree in place of upstream's; nothing else changes.

| part                                                        | state                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MongoDB adapter (`@payloadcms/db-mongodb`)                  | every `payload.db.*` method, model building, queries, joins, transforms, versions / drafts, localization, transactions: Rust on the live JS objects (mongoose stays the driver: `payload.db.collections` / `connection` are public API)                                                                                                                                |
| MongoDB driver lane (WP B)                                  | reads outside transactions on a Rust `mongodb` client (`crates/payload-mongo-driver`, `packages/engine-rs/MONGO_DRIVER_CONTRACT.md`): upstream planning and mongoose casting in JS, I/O + BSON decode + read transform in Rust, one `JSON.parse`; mongoose opened next to the Rust client (`PAYLOAD_MONGO_DRIVER=lazy`: on first touch); transactions stay on mongoose |
| SQLite adapter (`@payloadcms/db-sqlite`)                    | Rust SQL engine on Rust libSQL connections                                                                                                                                                                                                                                                                                                                             |
| core (operations, field hooks, validators, query utilities) | Rust for every database, Postgres included (db-postgres itself is upstream TS)                                                                                                                                                                                                                                                                                         |
| Postgres SQL engine                                         | not ported (`RUST_POSTGRES_PLAN.md`)                                                                                                                                                                                                                                                                                                                                   |
| prebuilt addons                                             | linux-x64-gnu built and verified here; CI workflow for the other platforms written, not yet run. A local build links against the build machine's glibc (here 2.44, nix): release addons must come from the workflow (ubuntu-22.04, glibc 2.35)                                                                                                                         |
| stage-1 MongoDB JSON engine                                 | removed (the live engine is the only one); release addon 15.0 -> 13.0 MB; MongoDB suite after the removal: 3330 / 164 / 422, equal to the TS baseline                                                                                                                                                                                                                  |

Verified on this machine (per test, against TS baselines recorded here with `PAYLOAD_ENGINE=ts`):

| check                                                                                      | result                                                                                                                                                                |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MongoDB TS baseline (135 files)                                                            | 3330 / 164 / 422 (failures: storage emulators, import-export localstack, next's agent upgrade gate in test/hmr, 2 uploads paste-url network tests)                    |
| MongoDB `PAYLOAD_ENGINE=rs`, committed tree before the default flip                        | every file equal to the baseline except load errors identical to it; cli / schedules-autocron first-run flakes, solo reruns clean                                     |
| MongoDB shadow (serial, 76,806 calls)                                                      | 38 divergences, all the server's `$clusterTime` / `operationTime` copied onto write-conflict errors (normalised now); rerun of those files: **0 divergences**         |
| MongoDB flag unset (default = Rust)                                                        | equal to the baseline (cli first-run flake, solo rerun clean); create-payload-app 11/11 after adding engine-rs to the publish list                                    |
| MongoDB glue self-tests, parity goldens on Rust                                            | 26/26, 503/503                                                                                                                                                        |
| MongoDB `cosmosdb` variant (no join aggregations, no transactions, bigint ids), flag unset | equal to its TS baseline (one race test of plugin-ecommerce on the non-transactional adapter: solo rerun clean)                                                       |
| SQLite flag unset                                                                          | **135/135 files identical** to the TS baseline, 52,668 engine calls                                                                                                   |
| PostgreSQL flag unset (Rust core, upstream adapter)                                        | equal to the TS baseline (one cli test failed in the TS run only; a TS rerun passes it)                                                                               |
| packaging (`test/__rs/packaging/run.mjs`, release addon)                                   | OK: clean install from tarballs, platform package addon, default and `rs` runs equal to `ts` runs for sqlite and mongodb, sqlite-only install loads no MongoDB module |
| Next.js (`nextDev.mjs`, dev and `--prod`, sqlite and mongodb)                              | OK: 0 mismatches, nothing of engine-rs in `.next`                                                                                                                     |
| `default-path/check.mjs --upstream ec35164`, `--self-test`, `switch.int.spec.ts`           | OK, OK, 9/9                                                                                                                                                           |

Performance (test/__rs/perf, full matrix: 4 config shapes x 100 / 1k / 10k posts x 3 databases,
startup with up to 200 collections; geometric mean of TS median / Rust median, > 1 = Rust faster):

| database                    | Local API | REST  | GraphQL | startup (typical / wide-200) |
| --------------------------- | --------- | ----- | ------- | ---------------------------- |
| MongoDB                     | 0.69x     | 0.72x | 0.75x   | 0.93x / 0.86x                |
| SQLite                      | 0.94x     | 1.03x | 0.91x   | 0.93x / 0.80x                |
| PostgreSQL (Rust core only) | 0.87x     | 0.94x | 0.92x   | 0.96x / 0.96x                |

The Rust engine is not faster than upstream yet. MongoDB attribution (typical / 1k, `--engines
ts,rs,db-rs,core-rs`): the live Mongo engine alone 0.75x, the Rust core alone 0.94x. The cost is
per returned document and field, independent of the collection size (`find limit 100`: 4.3 ms TS,
12.2 ms with the Rust Mongo engine, at every size): the live transform crosses Node-API once per
field in both directions (JS `fields.some(native.traverseField)` -> Rust -> JS `get` / `forIn` /
`forOf` helpers -> Rust callbacks), about 40% of the CPU profile. Single-document SQLite operations
are faster (findByID 1.4-1.8x, findGlobal 2.2x); multi-document reads are slower on every database.

Read path, phase K (2026-11-23, release addon, 13th-gen Intel E-cores 16-31 shared with other
jobs; 1000 posts, shapes typical / complex / hooks, categories read / locale / versions / globals,
TS and Rust cells of the same run; geometric means of TS median / Rust median):

| database                                         | read before | read after | globals | locale | versions |
| ------------------------------------------------ | ----------- | ---------- | ------- | ------ | -------- |
| PostgreSQL (Rust core, upstream db-postgres)     | 0.76x       | 0.98x      | 0.96x   | 0.97x  | 0.95x    |
| MongoDB, Rust core on the TS adapter (`core-rs`) | 0.94x (doc) | 0.99x      | 0.91x   | 0.99x  | 0.95x    |
| MongoDB, default (Rust adapter + Rust core)      | 0.46x       | 0.52x      | 0.81x   | 0.55x  | 0.67x    |

Multi-document reads are now faster than TS (PostgreSQL typical `find limit 100` 1.13x, `limit 200`
1.15x, hooks shape 1.08x, REST / GraphQL lists 1.05-1.10x; MongoDB `core-rs` `find limit 100`
1.25x); single-document operations are 0.84-1.01x (per-operation Node-API overhead of the ported
operation and query-validation code, ~25-70 µs). What changed: afterRead runs from Rust-decoded
plans in the host (RUST_CORE_DESIGN.md "afterRead: plan traversal"), the per-document arrows of the
read operations run in the host (RUST_OPS_DESIGN.md section 2), cheaper string slots, and a V8
artifact that had made db-postgres's own `payload.db.find` 25% slower in Rust-engine processes
(the `{ id }` literal shape of drizzle's documents falling out of the transition tree, see
`reservedLiteralShapes` in packages/engine-rs/src/runtime/index.ts). The database layer bounds what
the core can gain: TS `payload.db.find` of 100 typical posts is ~6.0 ms of a ~9.2 ms `payload.find`
on PostgreSQL, so even a zero-cost core would be ~1.5x there.

Write path (2026-11-23; write categories, typical / complex / hooks at 1k posts, TS median / Rust
median, geometric means, before -> after the validation merge elision and the JS field
traversals of RUST_CORE_DESIGN.md section 3): PostgreSQL 0.89x -> 0.93x (validation 0.63x ->
0.97x, create 0.89x -> 0.95x, update 0.89x -> 0.95x), MongoDB 0.72x -> 0.75x (validation 0.67x ->
0.94x; the Rust core alone on the TS adapter, `--engines ts,core-rs`: 0.98x). The core is about
10-15% of a write's CPU time in TS; the rest is the database adapter and I/O, which bounds what
any core change can gain end to end.

Optimization round 1 (2026-11-23: Mongo transform fast path, afterRead plans, write-path merge
elision and JS traversals; see the read / write path paragraphs above) merged and verified on all
three databases: MongoDB suite 3330 / 164 / 422 (= baseline), SQLite 134/135 identical (the other
file: create-payload-app failed -> passed), PostgreSQL = baseline, shadow 0 divergences over 22,508
calls, packaging OK. Open: the MongoDB parity goldens' bulk-update trace steps fail in about 2 of 3
runs (interleaving of upstream's concurrent per-document work; to be settled against TS runs).
Next: RUST_PERF_PLAN.md (fused lanes, Rust drivers, compiled functions) with the owner decisions in
its section 0.

MongoDB driver lane (WP B, 2026-11-23; `packages/engine-rs/MONGO_DRIVER_CONTRACT.md`): reads
outside transactions run on a Rust `mongodb` client and mongoose is lazy. MongoDB, typical /
complex / hooks at 1k posts, TS and Rust cells of the same run, TS median / Rust median, geometric
means before (round 1) -> after: all 0.93x -> 1.21x (`--reuse` rerun 1.15x), read 0.95x -> 1.37x,
globals 0.84x -> 1.22x, versions 0.86x -> 1.30x, create / update / partial-update / delete
unchanged (0.94x / 0.94x / 0.97x / 0.89x: writes run in mongoose transactions; the Rust core on
the TS adapter, `core-rs`, is 1.05x / 1.04x / 1.02x / 0.99x there). Typical: find limit 100 1.41x ->
1.91x (2.44 ms), find limit 10 0.98x -> 1.68x, findByID depth 0 0.82x -> 2.90x (0.134 ms), count
0.68x -> 1.41x, `GET /posts/:id` 0.78x -> 1.55x; hooks shape multi-document reads 1.23x -> 1.53-1.74x.
`getPayload` (typical) 55.5 -> 41.0 ms (mongoose not connected at startup). Verified: MongoDB suite
equal to the baseline (130/135 files clean; the others: cli's test title embeds the checkout path,
hmr, storage / import-export emulators), shadow over fields / relationships / localization /
versions / joins / hooks / auth 21,756 calls 0 divergences (the lane reports its driver operations
to the shadow trace), cosmosdb variant over fields / relationships / joins / versions equal to TS,
glue self-tests 33/33, parity goldens 503/503 in 3 of 3 runs (TS: 2 of 3, the bulk-update steps).

Optimization round 2 (2026-11-23), merged and verified together: WP-B's driver lane (mongoose
now opens at `connect` next to the Rust client by default; lazy mongoose is opt-in with
`PAYLOAD_MONGO_DRIVER=lazy`, because `connection.db`, `getClient()` and `readyState` are missing
until mongoose has opened), WP-C's HTTP lanes (`RUST_HTTP_LANES.md`: GraphQL handler built once per
schema, cached parse / specified-rule validation, synchronous HS256 check for Payload-issued
tokens with jose as the authority, cached endpoint path matchers; shared code, so TS gains as
much as Rust), WP-D's function compiler (`packages/engine-rs/FN_COMPILE_CONTRACT.md`; every user
function is called through `callUserFunction`, gets `skipCompilation` as its opt-out; compiled
functions are only verified so far, used once the fused lanes land), WP-E's lazy imports of
modules a production start does not use and SQLite results as JSON with patches, and the perf
suite's throughput scenarios. Verification on the merged tree: MongoDB suite 3330 / 164 / 422 (=
baseline), SQLite 134/135 identical, PostgreSQL 131/135 clean (= baseline), shadow 8/8 files
22,519 calls 0 divergences (after fixing the driver lane's transaction check, which had delayed
`queryDrafts`' synchronous sort mutation by a tick), parity goldens 503/503 in 3 of 3 runs, glue
33/33, driver lane 4/4, HTTP lanes 11/11, fn-compile corpus and call sites 39/39, packaging and
default-path check OK. Perf (`.rs-runs/perf/round2`, typical / complex / hooks at 1k posts, every
surface; TS median / Rust median, geometric means): MongoDB 1.11x (throughput 2.23x), SQLite
1.10x (REST 1.22x, globals 1.53x, multi-document reads 0.96x), PostgreSQL 1.04x. Against the TS
engine of pass 1 (before the shared HTTP gains): MongoDB GraphQL 1.52x, REST 1.21x, SQLite REST
1.40x.

Optimization round 3 (2026-11-24), WP-A's fused read lanes for SQLite
(`packages/engine-rs/FUSE_CONTRACT.md`, crates `payload-fuse` / `payload-fuse-sqlite`): `find`,
`findByID` and `count` of a collection whose read path holds no user JS run as one native call
whose result text is parsed once (`fusedOperationText`), with statement templates and a direct
request decoder; anything ineligible stays on the exact lane, `PAYLOAD_RS_FUSE=shadow` compares
every fused call with it. Perf (SQLite, typical at 1k posts): Local 3.10x geomean, `findByID` 9.7x,
`find` where-equals 10.1x, `find` limit 10 6.2x, limit 100 3.2x, REST 1.40x, GraphQL 1.29x;
complex / hooks shapes stay about 1.0x (mostly ineligible: population, user hooks). Verification
on the merged tree: MongoDB 3330 / 164 / 422 (= baseline), SQLite 134/135 identical with the fused
lanes on and under `--fuse shadow` (2,195 fused hits, 0 lane differences), PostgreSQL 131/135 (=
baseline), shadow 8/8 files 22,519 calls 0 divergences, parity goldens 503/503 in 7 of 8 runs (the
known `update many over several docs` ordering race: upstream processes the documents with
`Promise.all`, TS flakes on it too), glue 33/33, driver lane 4/4, HTTP lanes 11/11, fn-compile 39/39,
packaging and default-path check OK. The fused lanes made the core read operations import
`native.ts`, which set the engine-loaded marker db-sqlite's `connect` reads; the marker now lives in
the sqlite adapter module (`switch.int.spec.ts` 9/9). Next: the fused lanes on MongoDB (over
`payload-mongo-driver`), fused population, Mongo write overhead.

Optimization round 4 (2026-11-24/25, MongoDB focus), all merged and verified together.

What was merged:

- **Fused MongoDB reads** (WP-A, `crates/payload-fuse-mongo`, FUSE_CONTRACT.md §8-9):
  - `find` / `findByID` / `count` as one native call on the Rust driver, with no mongoose query.
  - Population that reproduces upstream's dataloader.
  - Compiled read access and field read access that reads only `req` (WP-C).
  - Raw json / rich text subtrees converted in parallel on the driver's threads.
- **Write path on the mongoose-backed lane** (WP-G):
  - In-transaction reads stay on the driver lane.
  - Collection writes use upstream's db-mongodb methods.
  - The max-versions check is skipped after a create with a generated id.
  - A registry of Payload's own field functions.
- **Fused MongoDB writes, on by default** (WP-G executor, WP-I write-side library, WP-H / WP-J / WP-K drivers; FUSED_WRITES.md):
  - create, updateByID, deleteByID, update-many and delete-many run in Rust: beforeValidate, validation, beforeChange, the db-mongodb transform, mongoose casting, the version write.
  - They run inside a Rust-owned transaction (D4), and the result goes through the fused read.
  - A write lane-shadow replays clock and ObjectId readings and compares raw BSON, results, errors and the caller's data.
  - GraphQL writes reach the lane (WP-C).
- **Exact-lane afterRead plan kinds** for localized fields, tabs, blocks and localized containers (WP-C).
- **Auth compile guards:** they no longer snapshot arguments past a compiled function's parameters (WP-A). Auth went from 0.68x to 1.06x.
- **Fixes:**
  - The JWT verify cache.
  - The engine-loaded marker moved to the sqlite adapter module.
  - The perf runner's `--fuse` option.
- **Parity spec:** its concurrent bulk-update steps now require the golden's entries in any order (owner decision, RUST_PERF_PLAN.md §0).

Perf, MongoDB typical shape at 1k posts, Local API, ts / rs medians, fused writes off -> on:

| write          | off   | on    |
| -------------- | ----- | ----- |
| create         | 1.14x | 1.70x |
| update         | 0.98x | 2.00x |
| partial update | 0.97x | 2.24x |
| delete         | 0.97x | 1.66x |
| update many    | 0.99x | 2.33x |
| delete many    | 1.00x | 1.50x |

- GraphQL writes: 1.5-1.9x.
- Complex reads: `find` limit 10 1.84x, limit 200 2.56x.
- Reads: complex `findByID` 4.6x, typical depth 1 2.4x.
- Overall MongoDB geomeans before fused writes (WP-A): Local 1.21x, REST 1.21x, GraphQL 1.18x.
- The full pass on this tree is in `.rs-runs/perf/round9`.

Verification on the merged tree (round 9):

| check                                                 | result                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| MongoDB                                               | 3330 / 164 / 422, = baseline (6,715 fused read hits); the same with read and write lane-shadow, 0 differences |
| SQLite                                                | 134/135 identical, with the fused lanes and under `--fuse shadow`                                             |
| PostgreSQL                                            | 131/135, = baseline                                                                                           |
| shadow                                                | 8/8 files, 22,511 calls, 0 divergences                                                                        |
| parity                                                | 503/503 in 3 of 3 runs                                                                                        |
| fused-write corpus                                    | 12/12                                                                                                         |
| fused lane suites                                     | 41/41                                                                                                         |
| glue / driver lane / HTTP lanes / fn-compile / switch | 33/33, 4/4, 18/18, 39/39, 9/9                                                                                 |
| packaging and default-path check                      | OK                                                                                                            |

Round 4, continued (2026-11-26), verified as round 10:

- **Drafts (WP-L):** fused writes cover drafts for published creates, `draft: true` creates and updates, publishing over a latest draft, a per-locale `_status`, and deletes.
- **Per-document field access (WP-M):** compiled field read access that reads the document runs per document inside the fused afterRead, with upstream's tick order. This clears the REST depth-2 write guard on `users.sessions`.
- **Verification:** MongoDB = baseline, with and without both lane-shadows. SQLite and PostgreSQL = baselines. Shadow and parity 3/3 clean. Corpus 14/14, lane suites 64/64. The only failures were load flakes that pass on rerun: a cloud-storage timeout, plugin-ecommerce's 500 ms settlement, and auth's 1 s `waitFor` under serial shadow.

Not built (owner decision D10): auxiliary MongoDB indexes (`AUX_INDEXES_PROPOSAL.md`).

Still ineligible for fused writes:

- drafts and autosave;
- REST writes at the default depth 2 (document-reading field access on `users.sessions`);
- user hooks (the hooks shape);
- uploads, json fields, timezone dates.

WP-N (2026-11-26), the slowest MongoDB scenarios of round 9:

- **Causes found.**
  - payload's JS `executeAccess` was the Rust port. For its JS callers (entity permissions,
    llm instructions) the crossings and engine task cost far more than the TS function: auth
    (JWT) and `GET /access`.
  - The compile guard decided sampling with two addon calls per guarded call.
  - Every Rust-to-JS call of the engine's own helpers, and every await of the executor, went
    through the guard trampoline (an argument array built through Node-API, a JS frame, a WeakMap
    lookup).
  - The global, jobs and upsert writes and `findDistinct` ran on their live ports.
  - In a transaction, `findGlobal` and the counts fell back to their live ports (the session was
    in the cast query's options): every global update read the current global through the live
    `findGlobal`.
- **Fixed.**
  - JS `executeAccess` is upstream's.
  - The guard's sampling policy runs in JS.
  - `js::call_unguarded` is used for the engine's helpers; user functions and adapter methods
    still go through the guard.
  - `upstreamMethods` (was `upstreamWriteMethods`) adds those writes and `findDistinct`; the glue
    spec asserts it.
  - The lane takes the session for those reads like it does for `findOne` / `find`.
- **Measured, not kept.**
  - Upstream's `getBuildQueryPlugin` for the `Model.buildQuery` statics: neutral.
  - Upstream's TS operations for the ineligible (exact-lane) writes: neutral.
  - TS traversals under the Rust operations: neutral.
  - The exact lane's remaining cost is spread thin; no single part of it dominates.
- **Perf**: MongoDB, 1k posts, `ts / rs` medians of 3 processes per engine, interleaved (5 for
  hooks), round 9 tree -> this tree:
  - typical:
    - auth (JWT) 0.80 -> 1.06, `GET /access` 0.86 -> 1.15;
    - updateGlobal 0.91 -> 0.98, `POST /globals/settings` 0.88 -> 0.98, `updateSetting` 0.91 -> 0.99;
    - jobs queue 0.90 -> 0.96, findDistinct 0.90 -> 0.92, duplicate 1.00 -> 1.03;
    - delete by id 1.76 -> 2.05, `DELETE /posts/:id` 1.67.
  - complex:
    - auth 0.76 -> 1.24, `/access` 1.00 -> 1.25;
    - delete 0.90 -> 1.01, `DELETE` 0.90 -> 1.00;
    - updateGlobal 0.97 -> 1.09, `POST /globals` 0.93 -> 1.09, `updateSetting` 0.94 -> 1.13;
    - partial updates 1.00-1.11 -> 1.09-1.19, logout 0.89 -> 1.09, duplicate 1.03 -> 1.10;
    - countVersions 1.48, findByID draft 1.48, findByID depth 2 1.18.
  - hooks:
    - auth 0.83 -> 1.19;
    - writes 0.91-0.98 -> 0.97-1.00.
- **Still below TS.**
  - `find where and/or + relationship path`: typical 0.85, hooks 0.81. The fused read lane
    guards `mongo:where:relationship-path` (a Rust sub-query would be needed).
  - typical logout 0.88, findDistinct 0.92-0.95 (upstream's method, the Rust core operation
    around it).

WP-Q (2026-11-26), the read scenarios WP-N left below TS:

- **Relationship paths on the fused MongoDB read lane.**
  - Upstream's `buildSearchParam` resolves a one-hop relationship path with a sub-query:
    `SubModel.find(SubModel.buildQuery(...)).lean().select({ _id: true })`, then `$in` of the
    ids. It uses no lookup.
  - The fused encoder now re-states that branch. The reads carry the cast sub-queries and the
    path of the `$in` array each one fills. The native call runs them one after the other, before
    the count and the find, as upstream does.
  - Covered: hasMany, paths in groups and arrays, `and` / `or`, several operators on one path.
  - Still on the exact lane: two or more hops, joins, related collections with custom ids, and
    the fused writes' own reads. Polymorphic relationships have no hop (`related.value`) and stay
    behind the `where` guard.
  - Shadow mode traces the Node driver calls too, so the exact lane's sub-queries are compared.
  - The fused lane's array casts read mongoose 9's `embeddedSchemaType`. `caster` no longer
    exists, so every hasMany cast had been refused as `mongo:error`.
- **findDistinct on the driver lane.** Upstream's statements, with its two `Model.aggregate`
  calls on the Rust client (`mongoDriverAggregateRaw`, driver API 2). The documents are decoded
  by the driver's js-bson.
- **Harness counters**, `--fuse shadow --fuse-writes shadow`:
  - `mongo:where:relationship-path` 24 -> 0 (1 `...:custom-id`);
  - `mongo:error` 19 -> 0;
  - fused read hits 7,768 -> 7,809;
  - 0 lane-shadow differences.
- **Perf**: MongoDB, 1k posts, `ts / rs`, rust-engine-port HEAD -> this tree. Medians of 3
  interleaved processes (5 for hooks).
  - `find where and/or + relationship path`: typical 0.86 -> 1.37, complex 0.91 -> 1.34, hooks
    0.89 -> 0.87. The hooks shape has collection hooks, so it is not fused-eligible.
  - `findDistinct`: typical 0.97 -> 1.18, complex 0.96 -> 1.45, hooks 0.96 -> 1.17.
  - logout and jobs queue (5 rounds): typical 0.96 -> 1.00 and 0.98 -> 0.98, complex 0.95 ->
    0.97 and 1.17 -> 0.98, hooks 0.93 -> 0.95 and 0.93 -> 0.93, all within noise.
    `jobs.queue` is one upstream `payload.db.create` plus `jobAfterRead`, and no single part of
    either profile stands out.
- **Verification:**
  - MongoDB `--engine default` = baseline. Two 90 s timeouts under machine load (cli
    `migrate:reset --help`, file-versioning PDFs and videos) passed when rerun alone.
  - The same run with read and write lane-shadow: 3330 / 164 / 422, 0 differences.
  - Shadow 8/8 files, 0 divergences. Parity 503/503 in 3 of 3 runs.
  - SQLite `--fuse shadow` = baseline, 0 lane differences.
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 39/39, 9/9.
  - Corpus 21/21; lane suites 75/75 with and without `--fuse shadow`.
  - Packaging and the default-path check: OK.

WP-Y (2026-11-27), JS-thread time per request under concurrent load (MongoDB throughput
scenarios):

- **Causes found** (`--cpu-prof`-style inspector profiles of the timed window, x64):
  - Fused create: the Rust prepare (`fuseWritePrepare`) ran on the JS thread and decoded the
    whole write plan from JSON per call: about 0.9 of 1.3 ms.
  - Compiled functions on lanes (`evaluateOnLane`) crossed their argument snapshot object by
    object through Node-API: 20-60 µs per call. Every collection access is a `withBaseAccess`
    wrapper whose spread makes the snapshot copy the whole argument (a create's `data`, the
    request's user).
  - Guard sampling: each compiled function of an operation sampled on its own lane counter, so
    REST writes (about a dozen compiled access functions) ran about 5% of their operations on the
    exact lane, and the call-site guard did not even verify the call the lane left to it.
  - Fused writes built their result read twice (guards, then run); fused Mongo calls decoded
    their BSON requests on the JS thread.
- **Fixed**:
  - Creates run `prepare_create` in the driver, inside the fused write (the plan registered once).
  - `fnIrEvaluateText`: the snapshot as one typed JSON text, read by a one-pass parser
    (`lanes::from_typed_text`, tested equal to `from_typed`).
  - payload's `withBaseAccess` registers its wrappers (internal `WeakMap` on `globalThis`); lanes
    evaluate the wrapped access function on `{ ...args, slug }` when there is no `baseAccess`,
    for wrappers verified on their first calls.
  - Lane samples mark the function due and the call-site guard verifies that call
    (`fnIrTakeVerify`); functions halfway due are verified on any JS call, so one operation's
    functions are sampled together (each still verified at least once per 256 lane calls).
  - The guards' result read is reused (by id; creates take the ObjectId in the guards outside the
    shadow); requests are decoded on the driver runtime.
- **Perf** (`--surfaces throughput`, 1k posts, 3 interleaved rounds, Rust req/s / TS req/s,
  cores 22-31; tput-writes report -> this tree; JS-thread ms per request rs at x64):

| scenario                 | typical x8   | typical x64  | complex x64 | rs JS ms x64 (typical) |
| ------------------------ | ------------ | ------------ | ----------- | ---------------------- |
| findByID                 | 6.27 -> 7.25 | 6.66 -> 6.83 | 6.84        | 0.079 -> 0.057         |
| find limit 10            | 6.61 -> 6.28 | 5.89 -> 6.23 | 5.54        | 0.175 -> 0.131         |
| REST GET /posts limit 10 | 4.52 -> 6.01 | 3.86 -> 5.65 | 5.89        | 0.617 -> 0.379         |
| create (Local)           | 3.86 -> 8.84 | 2.92 -> 9.69 | 10.03       | 1.629 -> 0.366         |
| update scalar field      | 5.21 -> 6.71 | 7.06 -> 7.41 | 5.46        | 0.452 -> 0.278         |
| REST POST /posts         | 2.14 -> 5.85 | 2.15 -> 5.73 | 6.21        | 2.833 -> 0.882         |
| REST PATCH /posts/:id    | 3.70 -> 5.61 | 4.71 -> 6.91 | 6.03        | 1.541 -> 0.869         |

Typical geomean 6.70x [6.60-6.79]; cores 24-29 give the same picture (5.4-8.9x).

- **Not JS-bound any more**: find, findByID and update run below an event-loop utilization of 1;
  the driver runtime's 2 worker threads (`PAYLOAD_MONGO_DRIVER_THREADS`) are saturated. With 4
  threads (same tree, one process, x64): find limit 10 4,701 -> 8,463 req/s, update 1,581 ->
  2,834, findByID 16,393 -> 20,180, create 2,323 -> 3,025 (about 11x, 14x, 9x and 12x TS).
- Single-request latency (local / rest / graphql surfaces, this tree vs the base app, rs, 2
  alternating rounds): typical 1.08x / 1.09x / 1.31x, complex 1.13x / 1.10x / 1.13x faster;
  scenarios slower in both rounds were within noise in 4-6-round reruns.
- **Verification**:
  - MongoDB `--engine default` = baseline (3330 / 164 / 422; cli path, emulators, hmr), 8,701
    fused read hits.
  - The same with `--fuse shadow --fuse-writes shadow`: one write lane-shadow record (the exact
    lane's transaction aborted by the server during collections-rest's load-time hook
    timeouts); collections-rest alone: clean, 0 differences. auth's locking tests and
    create-payload-app timed out under load and passed solo.
  - Shadow 8/8 files, 22,527 calls, 0 divergences. Parity 503/503 in 3 of 3 runs.
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 39/39, 9/9.
  - Corpus 37/37; lane suites 101/101 with and without `--fuse shadow --fuse-writes shadow`.
  - SQLite `--fuse shadow`: 134/135 identical, 0 lane differences (create-payload-app: failed ->
    passed, as before). PostgreSQL 131/135 (= baseline). Packaging and default-path check: OK.

Status 2026-11-27 (verified as rounds 19-22), MongoDB throughput.

Driver runtime (WP-X, WP-Z, MONGO_DRIVER_CONTRACT.md):

- Driver runtime workers default to `clamp(cpus / 3 + 1, 2, 6)` of the CPUs the process may use (affinity mask and cgroup quota).
- 2-3 workers on up to 8 CPUs, 6 from 15 CPUs.

Throughput under concurrent load, Rust / TS requests per second at x64:

| scenario (16 CPUs)                    | Rust / TS                                                        |
| ------------------------------------- | ---------------------------------------------------------------- |
| geomean of the 7 throughput scenarios | about 9x                                                         |
| update                                | 12.8-16.8x                                                       |
| find limit 10                         | 10.8-11.9x                                                       |
| create                                | 10-11.4x                                                         |
| findByID                              | 7.9-12.3x                                                        |
| REST                                  | about 5.6-6.9x (JS-thread bound: 0.38-0.88 ms of JS per request) |

- Fused writes, with the prepare in the driver (WP-Y), use 0.3-0.4 ms of JS-thread time per write, against 4-6 ms on TS.
- Single-request latency is still database-bound: about 1.3-1.5x geomean over the perf suite (interleaved multi-process rounds, `test/__rs/perf/README.md`).

WP-AA (2026-11-27), REST JS-thread time and the create x8 collapse (MongoDB, typical, 1k posts,
cores 16-31):

- **Profiles** (inspector, timed window, x64, µs of JS thread per request):
  - REST GET /posts limit 10 (343): the bench client's `response.json()` 66 (TS pays it too);
    the JWT user lookup (`findByID`) 49, a third of it the read's encoding; the byte-lane find 36;
    `new Response(text)` 33 (the text encoded to bytes); request building 35 (qs 9, JWT 9);
    the access pre-decision 13; GC and `(program)` 29.
  - REST POST (875): the fused create 290 (its result read 124: the request snapshot for the
    population's access 31, the encoding 27; the prepare 85; `structuredClone` of data and
    context 28); the user lookup 64; `Response.json` 39 and the populated result's
    materialization 36; request building and routing 75; the bench client 69. The exact lane ran
    1.8-2.6% of the REST writes (verification samples), about 100 µs per request on PATCH.
  - REST PATCH (840): the same parts; its exact-lane samples 124 under `processTicksAndRejections`.
- **Landed**:
  - A lane sample marks every other function halfway due (`guard::mark_halfway_due`): the
    operations running concurrently with a sampled one no longer each send its other functions
    to the exact lane. REST PATCH exact-lane operations 137 -> 96 per 5.3k.
  - Fused Mongo reads reuse their encodings (FUSE_CONTRACT.md section 8): by-id `findOne` from a
    sentinel-id template (the user lookup, `findByID`, the writes' result reads: 23 -> 9 µs),
    any other read from its repeated argument tree. Shadow mode compares each reused encoding.
  - Fused creates with the Rust prepare work on `data` and `req.context` uncopied.
- **Throughput** (base app vs this tree's app, one fresh process each, alternating, 4 rounds;
  rs req/s new / base with the 95% interval, JS-thread ms per request, rs / ts):

| scenario                 | x8 new/base      | x64 new/base     | JS ms x64     | x64 rs/ts   |
| ------------------------ | ---------------- | ---------------- | ------------- | ----------- |
| find limit 10            | 1.02 [0.97-1.07] | 1.04 [0.98-1.10] | 0.123 > 0.117 | 11.5 > 12.0 |
| findByID                 | 1.18 [1.16-1.20] | 1.26 [1.20-1.34] | 0.060 > 0.049 | 8.1 > 10.2  |
| REST GET /posts limit 10 | 0.99 [0.89-1.10] | 1.06 [1.03-1.09] | 0.388 > 0.375 | 5.7 > 6.0   |
| create                   | 0.99 [0.94-1.05] | 1.18 [1.12-1.26] | 0.404 > 0.335 | 10.9 > 12.9 |
| update scalar field      | 1.06 [0.92-1.22] | 1.07 (3 rounds)  | 0.296 > 0.259 | 15.5 > 16.6 |
| REST POST /posts         | 1.07 [0.96-1.19] | 1.12 [1.01-1.24] | 0.947 > 0.844 | 5.7 > 6.4   |
| REST PATCH /posts/:id    | 1.05 [0.97-1.13] | 1.16 [1.04-1.28] | 0.904 > 0.809 | 7.2 > 8.3   |

Geomean new/base 1.07 over the 14 scenarios. Update x64 had one round on a slow journal (see
below; 1,387 req/s at the same JS time); the other three rounds give 1.07. The x8 scenarios are
latency-bound (event-loop utilization 0.3-0.75), so JS-thread time moves them less.

- Single-request latency (local / rest / graphql, 2 alternating rounds, new / base): 1.086 /
  1.155 / 1.128; the scenarios under 0.95 there were at or above 1.0 in a 6-round rerun.
- **The create x8 collapse** is the server's journal: a commit waits for its journal sync, the
  syncs run one at a time, and in the collapsed windows one took 1.8-5.3 ms instead of 0.6 ms.
  Every mongod here shares one encrypted disk; synced writes on it (`dd oflag=dsync`) reproduce
  the collapse. Not in the engine (MONGO_DRIVER_CONTRACT.md, "Driver runtime workers").
- **Not done**: byte lanes for write responses (the populated result's text would have to come
  from the core canonical, with its dataloader priming skipped only where no user code can
  observe it); `new Response` from bytes instead of a string (about 15 µs on REST GET).
- **Verification** (final tree, cores 16-31):
  - MongoDB `--engine default` = baseline (3330 / 164 / 422; cli path, emulators, hmr), 8,709
    fused read hits. The first run caught a stale reused encoding: test/database sets
    `payload.db.collation` between two finds, so the adapter's runtime settings are now part of
    every key.
  - The same with `--fuse shadow --fuse-writes shadow`: 3330 / 164 / 422, 0 lane differences.
  - Shadow 8/8 files, 22,519 calls, 0 divergences. Parity 503/503.
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 39/39, 9/9.
  - Corpus 37/37; lane suites 101/101 with and without `--fuse shadow --fuse-writes shadow`.
  - SQLite `--fuse shadow`: 134/135 identical, 0 lane differences (create-payload-app: failed ->
    passed, as before). PostgreSQL 131/135 (= baseline). Packaging and default-path check: OK.

WP-AB (2026-11-27), REST write byte lanes and byte bodies (MongoDB, typical, 1k posts, cores
16-31):

- **Landed** (RUST_HTTP_LANES.md section 6):
  - The default REST `create` / `updateByID` handlers send `{ doc, message }` with the document as
    the UTF-8 bytes of the fused write's canonical result read (`fusedWriteResponse`,
    ops-write `fusedWriteResult`): no materialization of the populated result, no
    `Response.json` stringify. A canonical populated result is `#{"n":[...],"r":...}`; the
    nested finds' `req` mutations are replayed, the dataloader is not primed and a create's
    `req.data` keeps the request body (no code reads either after a REST write).
  - Fused Mongo reads and writes give byte-lane text as a `Buffer` (`asBytes`): the read byte
    lanes' responses are built from bytes too.
  - The write lane-shadow's state reads are built only in the shadow (about 9 µs per fused
    create or by-id write).
  - Shadows: the write lane-shadow compares the bytes with `JSON.stringify` of the exact result
    (`compareBytes`); the HTTP shadow checks every response built from bytes against
    `Response.json` of the parsed document (`bytes:hit:write`).
- **Profile** (REST POST x64, µs of JS thread per request, base -> this tree): the response
  (`Response.json` 53 -> bytes response 32), the result's materialization (38 -> canonical
  settle 15), the caller-data replay (29 -> 0), the shadow state reads (9.5 -> 0). The rest is
  unchanged: the fused create's guards and result-read request (173, of which the request
  snapshot of `req` for population's access 42), the Rust prepare's JS side (95), request
  building and the JWT lookup (about 90).
- **Throughput** (rs req/s new / base, base and new apps alternating, 2 x 3 rounds each; a third
  new run under another session's load, load average 8, is left out: every scenario and TS were
  slower in it; JS-thread ms per request; rs / ts):

| scenario                 | x64 new/base     | JS ms x64     | x64 rs/ts   | x8 new/base      |
| ------------------------ | ---------------- | ------------- | ----------- | ---------------- |
| find limit 10            | 1.01 [0.94-1.09] | 0.109 > 0.106 | 12.0 > 12.2 | 1.04 [0.97-1.11] |
| findByID                 | 1.05 [0.95-1.15] | 0.044 > 0.041 | 10.1 > 10.5 | 1.06 [0.98-1.14] |
| REST GET /posts limit 10 | 0.97 [0.92-1.02] | 0.346 > 0.360 | 6.0 > 5.9   | 1.01 [0.94-1.10] |
| create                   | 1.07 [1.00-1.14] | 0.304 > 0.283 | 13.2 > 14.0 | 1.09 [0.99-1.19] |
| update scalar field      | 1.08 [0.98-1.18] | 0.258 > 0.238 | 16.6 > 17.5 | 0.90 [0.78-1.04] |
| REST POST /posts         | 1.12 [1.08-1.17] | 0.817 > 0.727 | 6.4 > 7.1   | 1.13 [1.02-1.25] |
| REST PATCH /posts/:id    | 1.10 [1.03-1.17] | 0.730 > 0.669 | 8.4 > 9.1   | 1.10 [1.00-1.20] |

Geomean new/base 1.05 over the 14 scenarios. REST GET's bytes body saves about 15 µs in the
profile, below the run-to-run spread here.

- Single-request latency (local / rest / graphql, rs, 2 alternating rounds, base median / new
  median): 1.068 / 1.119 / 1.083; the 7 scenarios under 0.95 in both rounds were 0.99 / 0.99 /
  1.06 in a 3-round rerun with none slower in every round.
- **Not done**: REST stays JS-thread bound (0.36-0.73 ms per request). The largest parts left are
  the fused writes' JS guards and request building (the `req` snapshot, the population request,
  the Rust prepare's request text), the JWT user lookup and undici's `Request` / `Response`.
  Bulk `PATCH ?where`, deletes and globals have no byte lane.
- **Verification** (final tree, cores 16-31):
  - MongoDB `--engine default` = baseline (3330 / 164 / 422; cli path, emulators, hmr), 8,699
    fused read hits.
  - The same with `--fuse shadow --fuse-writes shadow`: 3330 / 164 / 422, 0 lane differences, 0
    fused-write differences (4,355 creates, 541 updateByID compared; 236 REST creates through the
    byte lane). The perf suite's REST POST / PATCH scenarios under the write shadow: 102 creates
    and 87 updateByID through the byte lane, 0 differences. The HTTP shadow over
    collections-rest: 236 `bytes:hit:write`, 0 divergences.
  - Shadow 8/8 files, 22,519 calls, 0 divergences. Parity 503/503 in 3 of 3 runs.
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 39/39, 9/9.
  - Corpus 37/37; lane suites 101/101 with and without `--fuse shadow --fuse-writes shadow`.
  - SQLite `--fuse shadow`: 133/135 identical, 0 lane differences (test/cli by the worktree path;
    create-payload-app: failed -> passed, as before). PostgreSQL 131/135 (= baseline). The
    SQLite / PostgreSQL baselines key files by absolute path: in a worktree they need the
    paths rewritten (else every file is "missing"). Packaging and default-path check: OK.

WP-AH (2026-11-28), REST JS-thread time, validate with user hooks, conditions on the fused writes
(MongoDB, typical / hooks, 1k posts, cores 0-15):

- **Profile** (REST POST x64, inspector at 100 µs, JS-thread µs per request): the fused create's
  guards and result-read request about 105 (the `req` snapshot of population's access 25-30,
  population request 26, compiled access through `evaluateOnLane` 20, the config re-checks of the
  read / write plans' `volatile` lists about 25), the Rust prepare's JS side about 55, the byte
  response 20. The `volatile` checks stay: a generated checker per plan (monomorphic loads) was
  measured as slow as the loop (the config objects are dictionary-mode), and caching the
  population request would skip config reads the plans do not watch.
- **Landed**:
  - `requestSnapshotText` / `argsSnapshotText` (compile/snapshot.ts) write the typed snapshot
    JSON in one pass (tested equal to `JSON.stringify(encodeSnapshot(...))`); a fused create's or
    by-id write's guards and its prepare share the `req` text (`requestTextMemo`) when nothing ran
    in between (not after `copyMutable`'s `structuredClone`).
  - `evaluateOnLane` makes one Node-API call (`fnIrLaneEvaluateText`: activity, lane guard,
    evaluation, result) instead of four.
  - Guard mode: a user function the compiler rejected gets a Node-API type tag and the Rust core's
    `js::call` calls it without the JS guard (which only called it). Hooks-shape `validate`
    (every field has user hooks): 1.15x faster than the base tree, 1.01x -> 1.10x of TS.
  - Fused writes evaluate compiled `admin.condition` functions (FUSED_WRITES.md 12.7):
    `plan:field:condition` (75 in the harness) is gone; those writes now stop at other bails
    (`fn:warmup` 133, `plan:field:ui` 38, `plan:field:code` 33). Corpus: 14 condition cases equal
    and one bail (a throwing condition) on creates, 5 equal on updates.
- **Throughput** (base app and this tree's app alternating, 3 rounds, rs req/s new / base with the
  95% interval, rs JS-thread ms per request, rs / ts):

| scenario                 | x64 new/base     | JS ms x64     | x64 rs/ts   | x8 new/base      | JS ms x8      |
| ------------------------ | ---------------- | ------------- | ----------- | ---------------- | ------------- |
| find limit 10            | 1.02 [0.87-1.20] | 0.076 > 0.074 | 10.7 > 11.4 | 0.99 [0.91-1.08] | 0.072 > 0.075 |
| findByID                 | 0.87 [0.62-1.21] | 0.020 > 0.023 | 14.2 > 12.5 | 0.99 [0.94-1.05] | 0.024 > 0.025 |
| REST GET /posts limit 10 | 1.08 [0.71-1.66] | 0.200 > 0.185 | 7.0 > 7.5   | 0.99 [0.89-1.10] | 0.234 > 0.239 |
| create                   | 0.98 [0.87-1.11] | 0.220 > 0.223 | 11.3 > 10.6 | 1.02 [1.00-1.04] | 0.230 > 0.228 |
| update scalar field      | 1.00 [0.92-1.08] | 0.179 > 0.183 | 12.4 > 12.6 | 1.03 [0.81-1.31] | 0.159 > 0.157 |
| REST POST /posts         | 1.12 [0.97-1.28] | 0.482 > 0.432 | 6.8 > 7.6   | 1.08 [0.65-1.81] | 0.608 > 0.556 |
| REST PATCH /posts/:id    | 1.09 [0.80-1.50] | 0.492 > 0.448 | 7.9 > 8.6   | 1.16 [0.61-2.21] | 0.670 > 0.600 |

REST POST / PATCH use about 10% less JS-thread time; the Local scenarios are unchanged (findByID
x64's interval is one slow round).

- Single-request REST latency (rs, base / this tree alternating, 2 rounds, 31 scenarios): geomean
  new / base 1.065, rs / ts 1.44 -> 1.53. Of the 6 scenarios under 0.95 a 3-round rerun had
  `GET /posts limit 100` at 0.92 again (0.93 before; not explained: its byte lane builds no `req`
  snapshot) and the others at 0.93-1.32.
- **Not done**: REST stays JS-thread bound (0.19-0.45 ms per request on these cores). Left: the
  `req` snapshot (a compiled function reads `req.user`, but the snapshot carries every captured
  key: reading only what the functions read needs `req` paths from the compiler), the plans'
  `volatile` re-checks, the population request, undici's `Request` / `Response`. `ui` and `code`
  fields on the fused writes.
- **Verification** (final tree, cores 0-15):
  - MongoDB `--engine default` = baseline (3330 / 164 / 422; cli path, emulators, hmr), 8,726
    fused read hits.
  - The same with `--fuse shadow --fuse-writes shadow`: 3330 / 164 / 422, 0 lane differences, 0
    fused-write differences (4,358 creates, 541 updateByID, 236 REST creates through the byte lane).
  - Shadow 8/8 files, 22,511 calls, 0 divergences. Parity 503/503 in 2 of 2 runs.
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 40/40, 9/9.
  - Corpus 39/39; lane suites 102/102 with and without `--fuse shadow --fuse-writes shadow`.
  - SQLite `--fuse shadow`: 134/135 identical, 0 lane differences (create-payload-app: failed ->
    passed, as before). PostgreSQL 131/135 (= baseline). Packaging and default-path check: OK.

WP-AM (2026-11-29), the `req` snapshot from the compiler's read paths (MongoDB, typical, 1k posts,
cores 16-31; every perf run inside a `/tmp/rs-heavy.sh` slot, load average 3-16):

- **Landed** (FN_COMPILE_CONTRACT.md section 1, `reqReads`):
  - The compiler reports per parameter what a function reads of the argument's `req`
    (`Analysis::req_reads`, as a capture spec `compile::req_capture`): through destructuring,
    locals bound to its members and static member chains. A whole-value use reads all of it, a
    truthiness test (`if`, `?:`, `!`, `Boolean(...)`, the left of `&&`) only its presence, and
    below a captured leaf the members read: `{ user: { id: true } }` for the auth `sessions`
    field's read access, `{ user: {} }` for `({ req: { user } }) => Boolean(user)`, `{}` for
    `() => true`.
  - Lanes snapshot only that part (`argsSnapshotText(..., reqReads)`; `laneRequestSpec`, the union
    over the functions of a fused `afterRead`'s shared `accessReq`; a `withBaseAccess` wrapper
    reads `payload.config.baseAccess` plus its access function's part). Below a captured leaf a
    spec object is a partial snapshot of a plain object's own data properties.
  - Exactness does not rest on the analysis: the snapshot stays partial, so a read of anything it
    leaves out bails to the exact lane. The corpus evaluates every case on its reported part and
    on the whole snapshot and requires the same value or a bail on both.
- **Profile** (inspector at 100 µs, x64, µs of JS thread per request under the profiler, base ->
  this tree): `requestSnapshotText` 49 -> 7 (REST POST) and 50 -> 7 (REST PATCH), the result
  read's `readRequest` 54 -> 15 / 53 -> 14. REST GET builds no `req` snapshot (unchanged). The
  REST costs left are spread thin (this tree, same profiles): the JWT user lookup's `findByID`
  52-56 (its native `fuseRunMongo` call about 18, its request building about 25),
  `createPayloadRequestFromWebRequest` 44-49, undici `Response` 36-41 (the byte lane's inner
  `Response`, mostly the body stream's extraction) and the bench's `Request` 32, the population
  request 40 (mostly its `JSON.stringify`), the fused create's guards 132 and prepare 108.
- **Throughput** (base app and this tree's app back to back, 3 rounds, rs req/s new / base with the
  95% interval, rs JS-thread ms per request, rs / ts):

| scenario                 | x64 new/base     | JS ms x64     | x64 rs/ts   | x8 new/base      | JS ms x8      |
| ------------------------ | ---------------- | ------------- | ----------- | ---------------- | ------------- |
| find limit 10            | 1.01 [0.95-1.06] | 0.116 > 0.116 | 12.3 > 12.4 | 1.04 [0.77-1.40] | 0.139 > 0.132 |
| findByID                 | 1.03 [0.94-1.12] | 0.047 > 0.046 | 10.8 > 11.1 | 1.03 [0.84-1.26] | 0.054 > 0.053 |
| REST GET /posts limit 10 | 1.02 [0.94-1.11] | 0.405 > 0.397 | 5.7 > 5.8   | 1.00 [0.86-1.16] | 0.429 > 0.428 |
| create                   | 0.98 [0.82-1.17] | 0.332 > 0.338 | 13.2 > 12.6 | 1.02 [0.91-1.15] | 0.414 > 0.402 |
| update scalar field      | 1.03 [0.96-1.10] | 0.337 > 0.328 | 14.8 > 15.4 | 1.03 [0.93-1.13] | 0.531 > 0.527 |
| REST POST /posts         | 1.09 [1.00-1.19] | 0.796 > 0.732 | 7.0 > 7.7   | 1.04 [1.02-1.06] | 1.039 > 1.000 |
| REST PATCH /posts/:id    | 1.10 [0.98-1.25] | 0.767 > 0.694 | 8.9 > 9.4   | 1.17 [1.05-1.30] | 1.251 > 1.082 |

REST POST / PATCH use 8-10% less JS-thread time; the others are unchanged. Update x8 is a
separate 3-round rerun (the first had one round on a slow journal: 670 req/s at the same JS
time). JS-thread times are higher than WP-AH's (cores 0-15) on these cores for both trees.

- Single-request REST latency (rs, base / this tree back to back, 3 rounds, 31 scenarios): geomean
  new / base 1.068, rs / ts 1.67 -> 1.73. `GET /access` was 0.91 there; a focused 4-round rerun
  has it at 1.08 (rs median 1.657 -> 1.539 ms).
- **Not done**: REST stays JS-thread bound (0.40-0.73 ms per request at x64 on these cores);
  what is left is listed under Profile. Speculative auth (RUST_HTTP_LANES.md 3.4) would cut REST
  latency, not JS-thread time.
- **Verification** (final tree, cores 16-31):
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 41/41, 9/9. Parity
    503/503 in 2 of 2 runs.
  - Corpus 41/41 and lane suites 112/112 with and without `--fuse shadow --fuse-writes shadow`
    (one test timed out in each at load average 350 and passed rerun alone). Default-path check:
    OK.
  - MongoDB `--engine default` = baseline (3330 / 164 / 422) once the known differences are
    counted: test/cli by the worktree path, three files flaky under load and clean on their rerun,
    create-payload-app timed out at load average 200+ and passed alone (11/11); 8,937 fused read
    hits.
  - The same with `--fuse shadow --fuse-writes shadow`: 0 lane differences, 0 fused-write
    differences (4,732 creates, 578 updateByID, 246 deleteByID, 216 deleteMany, 236 REST creates
    through the byte lane); joins, tanstack and create-payload-app failed to load under load and
    were clean on their rerun.
  - Shadow 8/8 files, 22,519 calls, 0 divergences. SQLite `--fuse shadow`: 134/135 identical, 0
    lane differences (create-payload-app: failed -> passed, as before). PostgreSQL 130/135: test/cli
    by the worktree path and one trash hook timeout that was clean on its rerun (= baseline).
    Packaging: OK.

WP-AU (2026-11-30), the REST request envelope (MongoDB, typical, 1k posts, cores 16-31, load
average 7-350 over the runs):

- **Landed:** `createPayloadRequestFromWebRequest` parses a flat query string (`?name=value&...`,
  names and values of `[\w.,~-]`, distinct names, none an `Object.prototype` property) without qs:
  qs gives exactly `{ name: value }` in query order for those; every other query goes through qs
  with the same options. Differential fuzz against qs-esm: 200,009 queries (10,462 on the fast
  path), 0 differences. A few µs per REST read with a query string.
- **Measured, not landed: one threadsafe function for every driver-runtime promise.** napi-rs
  `create_deferred` builds a threadsafe function per call (async resource, `uv_async_t`, cleanup
  hook) and closes it on settle. Settling plain `napi_deferred`s through one per-environment
  function (patch kept outside the tree) cut the JS-thread time of one async native call at x64
  from 9.2 to 5.5 µs and a sequential round trip from 28 to 17 µs (microbenchmark), and REST GET
  x64 JS-thread time 0.389 -> 0.364 ms (3 rounds). It was dropped: under REST POST x64 some request
  stalled about 1 s in every round (max latency 160-200 -> 990-1,030 ms), which let REST PATCH x64
  requests reach a post another request was still writing (500, `WriteConflict` /
  `TransientTransactionError`), and Local `update` x64 lost 7%. Not explained yet: a settle that
  lands late. Worth a second look: two async calls per REST read and three or more per write pay
  this cost.
- **Profile** (inspector at 100 µs, REST GET x64, µs of JS thread per request, WP-AM's base, 405 µs
  in all): the bench client's `response.json()` 76 and `Request` 30, the byte lane `fusedResponse`
  60 plus its synchronous request building 48 (`encodingKey` 11), the JWT user lookup's
  `findByID` 50 (request building 30, the `fuseRunMongo` call 17), `createPayloadRequestFromWebRequest`
  44 (qs 12, the `Object.assign` onto the `Request` 8, `createPayloadRequest` 5), undici `Response`
  41 (the body stream and its copy of the bytes), `(program)` 27. `formatAdminURL` (3 calls, two
  `process.env` reads each, 0.2 µs per read) and `headersWithCors` are small. The envelope parts
  left are spread thin; the larger levers are inside the fused lanes (the user lookup's request
  building, `encodingKey`) and the native call cost above.
- **Throughput** (rs only, base = HEAD + WP-AM and this tree back to back, 3 rounds, req/s new /
  base with the 95% interval, JS-thread ms per request base > new; the upstream process aborted on a
  `TransientTransactionError` of a concurrent create at load average 230-310, in both trees, so
  rs / ts ratios are not from this run): REST GET x64 1.13 [0.88-1.44], 0.457 > 0.403; REST GET x8
  1.11 [0.92-1.33]; REST POST x64 1.11 [0.72-1.69]; REST PATCH x64 0.89 [0.27-2.90]; the Local
  scenarios 1.09-1.17 at x64 with the same spread. Load moved between 7 and 122 within the rounds:
  every interval contains 1, as expected for a cut of a few µs.
- Single-request REST latency (base / this tree alternating, 3 rounds, 31 scenarios, both
  engines): geomean new / base 0.964, rs / ts 1.64 -> 1.70 (the engines of a round are measured
  seconds apart; the trees minutes apart, at load average 11-28).
- **Verification** (final tree with 72baaeb3 cherry-picked, cores 16-31):
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 41/41, 9/9. Parity
    503/503 in 2 of 2 runs. Corpus 42/42; lane suites (`fuse-globals` included) 136/136 with and
    without `--fuse shadow --fuse-writes shadow`. Default-path check: OK.
  - MongoDB `--engine default`: 130/135 clean, the five being the absent emulators (import-export,
    azure, gcs), hmr, and create-payload-app timed out under load and clean on its rerun; 9,046
    fused read hits, 0 lane-shadow differences.
  - The same with `--fuse shadow --fuse-writes shadow`: 3330 / 164 / 422 (= baseline), 0 lane
    differences, 0 fused-write differences (4,423 creates, 578 updateByID, 242 deleteByID, 216
    deleteMany, 6 updateMany, 17 updateGlobal, 236 REST writes through the byte lane).
  - Shadow 8/8 files, 22,519 calls, 0 divergences. SQLite `--fuse shadow`: 133/135, 0 lane
    differences (create-payload-app failed -> passed as before; plugin-mcp timed out under load and
    was identical on its rerun alone). PostgreSQL 131/135. Packaging: OK (one SQLite candidate
    killed by its timeout under load; OK when rerun alone).

WP-AZ (2026-11-30), one wake-up handle for the engine's promises (MongoDB, typical, 1k posts,
cores 16-31, every perf run in a `/tmp/rs-heavy.sh` slot, load average 5-365 over the runs):

- **Root cause of WP-AU's stall.** WP-AU settled every driver-runtime promise through one shared
  threadsafe function. Node's dispatch of a threadsafe function keeps popping its queue, calls
  queued while it runs included, for up to 1000 calls before it returns to the event loop. Under
  concurrent calls the queue never drains (each continuation starts the next native call, which
  settles while the dispatch still runs), so each dispatch ran 1000 settles and their
  continuations back to back while timers, immediates and sockets waited: a request that needed
  one of those waited a whole dispatch (about 1 s of JS for REST writes). PATCH x64 then reached a
  post another request was still writing (`WriteConflict`). Microbenchmark (64 concurrent driver
  calls, 100 µs of JS per continuation): worst timer lag 112-119 ms with the shared function
  (1000 x 113 µs), 7-13 ms with per-call functions or the fix; 18-102 event-loop turns per 2 s
  against 274-7,416.
- **Landed** (crates/payload-node/src/settle.rs): the fused reads / writes and the driver lane
  calls settle through one `uv_async_t` per environment (libuv's functions resolved from the
  process; napi-rs' per-call deferreds where they are missing or with `PAYLOAD_RS_SETTLE_PORT=off`,
  the perf suite's `rs-settle-port-off`). A wake-up settles the calls queued when it starts, each
  in its own handle scope and callback scope (ticks and microtasks drained between settles); a
  call settled meanwhile waits for the next loop turn, as with a per-call handle. Settle
  semantics checked against per-call: 2,000 concurrent calls (resolves and rejects mixed) each
  settle once with their own outcome and error shape, every continuation's ticks and microtasks
  run before the next continuation, a pending call keeps the process alive and an idle port does
  not, a worker terminated with calls pending exits cleanly.
- **Repro** (x64, 3 interleaved rounds, one addon with the three settle modes): REST POST max
  latency shared function 1,048 ms, this port 197 ms, per-call 199 ms; REST PATCH: the shared
  function's run failed (500), port max 279 ms, per-call 298 ms.
- **Async-call microbenchmark** (WP-AU's, 3 rounds): JS-thread time per call at x64 base 9.2-11.1
  µs, this tree 5.9-6.1 µs (port off 9.5-10.7); sequential round trip 30-64 -> 18-21 µs.
- **Throughput**, port / per-call path in the same processes (3 rounds; the writes 9 rounds),
  req/s ratio with the 95% interval and the max latency of either side: findByID x64 1.14
  [1.13-1.16], REST GET x64 1.06 [0.87-1.29] and x8 1.06 [0.93-1.20], find x64 1.09 [0.91-1.32],
  create x8 1.09 [0.99-1.20], update x64 1.02 [0.98-1.06], REST POST x64 1.00 [0.97-1.03] (max
  latency 210 / 225 ms), REST PATCH x64 max 352 / 362 ms, update x8 0.91 [0.69-1.19]; no errors.
  Two measuring windows froze for 11-18 s, one in each variant (`create x64` on the port, `PATCH
  x64` on the per-call path, so their ratios are uninformative); mongod logged its own `hello`
  taking 60-132 s across both.
- Against the base addon (ceb185fb, runs alternating, 3 pairs, two at load 5-8 and one at
  260-360): every interval contains 1 but REST PATCH x8's, 1.10 [1.06-1.14]. rs / ts (3
  interleaved rounds, load 7): REST GET 5.6, REST POST 7.3 / 6.4 (x64 / x8), REST PATCH 9.9 /
  7.6, find 13.1, findByID 11.9, create 12.7, update 17.1 (x64).
- Single-request REST (typical / complex / hooks, 3 rounds, ts, rs, port off interleaved):
  per-call / port 1.012 [0.940-1.090], 1.003 [0.971-1.036], 1.020 [0.945-1.101]; rs / ts 1.98,
  1.70, 1.55. Auth REST (6 rounds): 0.980 [0.942-1.020], no errors (1,743 refresh-token requests
  on the port; one had answered 500 in the 3-shape run at load average 200-360, next to upstream
  500s in the same round).
- **Verification** (final tree, cores 16-31, load average 5-365):
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 41/41, 9/9 (glue and
    driver lane each had one test time out at load average 300, clean on their rerun; the driver
    lane also 4/4 in 2 of 2 runs with the port off). Parity 503/503 in 2 of 2 runs. Corpus 48/48;
    lane suites (`fuse-auth` and `fuse-hooks` included) 168/168 with and without `--fuse shadow
    --fuse-writes shadow`. Default-path check: OK.
  - MongoDB `--engine default` = baseline: test/cli by the worktree path, create-payload-app
    timed out at load average 200+ and passed alone (11/11), queues/cli and relationships flaky
    and clean on their rerun; 9,853 fused read hits, 0 lane-shadow differences.
  - The same with `--fuse shadow --fuse-writes shadow`: 0 fused-write differences, one fused
    read difference: test/queues `should ignore task results from a timed-out worker`, whose
    worker writes the job concurrently with the test's polling `findByID`; the exact read saw a
    later `updatedAt` (+12 ms) than the fused one. Six reruns of the file (port on / off
    alternating): 0 differences (one test timed out in one run of each). Every other difference
    timed out at load average 200-300 and was clean on its rerun.
  - Shadow: 0 divergences in every file that ran (fields, hooks, joins, localization,
    relationships, validate, auth clean; versions 152/1 with one timeout). One rerun of versions at
    load average 320 had both engines abort the same timed-out test's transaction (the two
    divergences are the txnNumber in that error); two more at 240-260 timed out in `beforeAll`
    while mongod logged 36-213 s on its own `hello`, session and transaction-table commands; at
    load average 17 versions was clean: 153/0/0, 8,193 shadowed calls, 0 divergences.
  - SQLite `--fuse shadow`: 132/135 identical, 0 lane differences; test/cli clean on its rerun,
    create-payload-app a load error with 0 engine calls (baseline 0/11, as in earlier rounds),
    file-versioning's PDF / video test timed out twice (it times out in other runs, upstream TS
    included). PostgreSQL 125/135: the three absent emulators and seven hook timeouts at load
    average 300, all clean on their rerun alone (test/cli failed -> passed). Packaging: OK.

WP-BB (2026-11-30), the GraphQL request path (MongoDB, 1k posts, cores 16-31; perf runs in a
`/tmp/rs-heavy.sh` slot, load average 5-300 over the runs):

- **Landed** (packages/next/src/routes/graphql/handler.ts, packages/graphql/src/utilities/
  payloadRulesCache.ts; Rust engine only: `PAYLOAD_RS_GRAPHQL=off` and the TS engine keep
  upstream's path, perf variant `rs-graphql-off`):
  - **Payload's own validation rules decided from a remembered outcome.** Without
    `config.graphQL.validationRules`, the rule list holds only the query complexity rule and the
    production introspection rule. Their outcome is remembered per (schema, document, maximum
    complexity, NODE_ENV check, variable classes) when the schema has no complexity functions and
    only scalars that parse without user code. Per request the variables are still coerced
    against each operation (any coercion error, a throw or an invalid outcome validates as
    before); a variable's class is missing / null / true / false / other, which is all the
    complexity rule reads of it (`@include` / `@skip`, argument null checks; field complexities do
    not read argument values). A document that passes WP-C's memoized default rules and these is
    not visited at all. Custom rules, `maxComplexity` that throws, and everything undecided run
    every rule as before.
  - **The response built once**: graphql-http's core handler returns its response tuple and the
    route builds one `Response` from it (the fetch adapter's request object, error handling and
    implicit content type reproduced), instead of a `Response` whose body stream the route wraps
    into a second one.
  - Not landed: `JSON.stringify` without graphql-http's error replacer for results without JSON
    leaves (about 3 µs for 10 small documents); the `request.clone()` and second body parse (the
    shared variables object would alias `req.data`).
- **Proof:** test/\_\_rs/graphql-lane (9 tests, part of the lane suites): ~60 requests per config
  state through both paths, twice on the fast one; status, header list and body text (errors and
  their order) equal. Variables (valid, missing, null, wrong type, defaults), fragments, aliases,
  operation names, `@include` / `@skip`, JSON and input-object variables, introspection under
  NODE_ENV production, invalid documents, mutations, Accept / Content-Type / body errors,
  `maxComplexity` 8 and 0, custom rules (one throws), `payload.extensions` (sees the same request
  object). Mutations of the classes (booleans or null merged, the NODE_ENV check dropped, the
  request key order) fail it. `test/__rs/http-lanes/documentCache.spec.ts` adds a differential of
  the remembered outcomes (3,240 cases, two orders); the http-lanes shadow wrapper checks every
  `isValidForPayloadRules` decision (collections-graphql, graphql, graphql-lane: 329 decided, 0
  divergences). Upstream test/graphql (both files), collections-graphql, fields and select
  graphql-select pass unchanged.
- **Profile** (inspector at 100 µs, GraphQL `Posts` limit 10 x64, typical, µs of JS thread per
  request, `rs-graphql-off` -> this tree): 545 -> 467. `validateWithCache` 53 -> 4 (the remembered
  outcomes 2.5, the default-rule memo 1.4), the fetch adapter's `handleRequest` 29 -> 12
  (`handleRawRequest`), graphql 72 -> 31. Left on the path: the fused find 147 (its `JSON.parse` of
  whole documents 68: the resolver selects no fields, a projection of the fused text to the
  selected fields is the next lever), compiled access 30, graphql-js execution ~25,
  `makeResponse` 12, undici / web streams 75 (half the bench client).
- **Measured** (3 interleaved rounds of ts / rs / rs-graphql-off, `.rs-runs/perf/wpbb`; ratio
  with the 95% interval over rounds):

| shape   | single requests rs / off | throughput rs / off | GraphQL rs / ts (off / ts) | throughput rs / ts (off / ts) |
| ------- | ------------------------ | ------------------- | -------------------------- | ----------------------------- |
| typical | 1.06 [0.98-1.13]         | 1.17 [1.16-1.18]    | 1.79 (1.70)                | 3.95 (3.38)                   |
| complex | 1.08 [1.03-1.13]         | 1.14 [1.11-1.17]    | 1.84 (1.70)                | 4.44 (3.91)                   |
| hooks   | 1.04 [0.92-1.18]         | 1.13 [1.05-1.21]    | 1.39 (1.33)                | 2.79 (2.47)                   |

Small reads gain most (typical `Post by id` 1.15 [1.09-1.23], `Setting` 1.15 [1.04-1.27]);
`Posts limit 100` and writes are unchanged within their intervals. JS-thread ms per request
(typical, off -> rs): `Posts` limit 10 x64 0.653 -> 0.539, `Post by id` x64 0.618 -> 0.541. New
throughput scenarios: GraphQL `Posts` limit 10 and `Post` by id, x8 / x64.

- **Verification** (final tree, cores 16-31, load average 5-340):
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 19/19, 41/41, 9/9. Parity
    503/503 in 2 of 2 runs. Corpus 48/48. Lane suites with graphql-lane 177/177 with and without
    `--fuse shadow --fuse-writes shadow` (the first pass at load average 300 had fuse-populate
    drafts, fuse-access and fuse-writes-lane uploads time out after 200-1,000 s; each clean alone,
    then the whole set clean at low load). Default-path check: OK. tsc: no new errors.
  - MongoDB `--engine default`: 130/135 clean, the five being test/cli (the worktree path), hmr
    and the absent emulators (import-export, azure, gcs); 9,873 fused read hits.
  - The same with `--fuse shadow --fuse-writes shadow`: 129/135, 0 lane differences; the sixth,
    test/fields, had a hook time out under load and is clean alone (233/0/1, 0 lane and 0
    fused-write differences). Its timed-out run recorded the only fused-write difference of the
    pass: the exact lane's shadow create threw `MongoClientClosedError` after the suite closed the
    client. Fused writes: 4,568 creates, 576 updateByID, 316 deleteByID, 216 deleteMany.
  - SQLite `--fuse shadow`: 133/135 identical by repo-relative path (test/cli by the path,
    create-payload-app failed -> passed as before), 0 lane differences.
  - PostgreSQL: 122/135 at load average 200-300; the seven files with timeouts or flaky failures
    outside the emulators (plugin-cloud-storage versioning, plugin-form-builder, four queues files,
    storage-s3 client-uploads) are equal to the baseline rerun alone, leaving test/cli (the path)
    and the emulator suites (azure x3, gcs, import-export).
  - Shadow 8/8 files, 22,519 calls, 0 divergences. Packaging: OK.

WP-BC (2026-12-01), the REST byte lanes' glue and the JWT user lookup (MongoDB, typical, 1k posts,
cores 16-31, every perf run in a `/tmp/rs-heavy.sh` slot; load average 200-270 for the first
profiles, 2-11 for the measurements):

- **Landed** (RUST_HTTP_LANES.md section 7):
  - the byte lanes' response body is the stream undici builds for bytes, without its two copies
    of them (`bytesBody`: the bytes' own buffer as the one chunk, closed a microtask later);
  - the default handlers' response headers come from `corsHeaders(req)`; the byte lanes build
    `Response.json`'s headers once per CORS setting when `headersWithCors` cannot depend on the
    request (unset, `'*'`, the default empty list);
  - `isAccessGranted` decides `withBaseAccess(defaultAccess)` (every collection without its own
    read access) with `defaultAccess({ req })` instead of the compiler;
  - fused read request building: `encodingKey` one descriptor at a time, the MongoDB target built
    once per lane, `adapterSettingsKey` / `withID` without allocations, a web request's keys
    checked once in `prepare`, `canonicalResult`'s depths read directly.
- **Profile** (inspector at 100 µs, x64, µs of JS thread per request under the profiler, base
  aef9026a -> this tree; the base profile ran at load average ~270, this tree's at ~5):

| part                                | GET base | GET new | POST base | POST new | PATCH base | PATCH new |
| ----------------------------------- | -------- | ------- | --------- | -------- | ---------- | --------- |
| all                                 | 439      | 322     | 929       | 780      | 1,000      | 693       |
| byte lane `fusedResponse`           | 119      | 65      |           |          |            |           |
| its request building + native call  | 48       | 33      |           |          |            |           |
| its read access decision            | 15       | 13      |           |          |            |           |
| response headers                    | 10       | 1       | 12        | 2        | 12         | 1         |
| undici `Response` (inner and outer) | 47       | 14      | 47        | 21       | 55         | 20        |
| `bytesWriteResponse`                |          |         | 66        | 36       | 74         | 32        |
| `settleCanonical`                   |          |         | 17        | 9        | 23         | 11        |
| JWT user lookup (`findByIDLocal`)   | 52       | 40      | 63        | 49       | 68         | 48        |
| its request building                | 31       | 25      |           |          |            |           |
| its native call                     | 16       | 11      | 15        | 12       | 20         | 14        |

The posts' read access in the perf config is a compiled `() => true` (the lane still evaluates
it, 13 µs); the shortcut serves collections with Payload's default access. Left in the REST GET
profile: the bench client 98 (fixed), the user lookup 40 (request building 25, the native call
11), the byte lane's request building and native call 33, the access evaluation 13,
`createPayloadRequestFromWebRequest` ~30.

- **Throughput** (base app and this tree's app alternating, 3 rounds; rs req/s new / base with the
  95% interval, rs JS-thread ms per request base > new, rs / ts base > new):

| scenario                 | x64 new/base     | JS ms x64     | rs/ts x64   | x8 new/base      | JS ms x8      | rs/ts x8    |
| ------------------------ | ---------------- | ------------- | ----------- | ---------------- | ------------- | ----------- |
| REST GET /posts limit 10 | 1.23 [1.14-1.33] | 0.364 > 0.298 | 6.0 > 7.2   | 1.18 [1.03-1.36] | 0.377 > 0.324 | 5.8 > 6.8   |
| REST POST /posts         | 1.08 [0.96-1.22] | 0.721 > 0.661 | 7.4 > 7.9   | 1.03 [0.91-1.17] | 1.075 > 1.023 | 6.4 > 6.6   |
| REST PATCH /posts/:id    | 1.10 [1.08-1.12] | 0.695 > 0.630 | 9.0 > 9.8   | 0.97 [0.92-1.03] | 0.950 > 0.985 | 8.3 > 8.1   |
| find limit 10            | 1.13 [1.01-1.27] | 0.103 > 0.092 | 13.2 > 15.0 | 1.04 [0.97-1.12] | 0.117 > 0.110 | 11.6 > 11.9 |
| findByID                 | 1.04 [0.92-1.18] | 0.040 > 0.038 | 11.7 > 12.2 | 1.03 [1.00-1.06] | 0.047 > 0.045 | 9.9 > 10.0  |
| create                   | 1.06 [0.84-1.32] | 0.309 > 0.302 | 12.6 > 13.2 | 1.01 [0.93-1.10] | 0.359 > 0.365 | 12.4 > 12.8 |
| update scalar field      | 1.16 [0.75-1.79] | 0.295 > 0.274 | 14.9 > 17.1 | 1.06 [0.95-1.19] | 0.522 > 0.507 | 9.6 > 10.5  |

The REST POST / PATCH x8 and update x8 rows are a second 3-round run of the write scenarios
alone: in the first, one window of each tree stalled on I/O (event-loop utilization 0.3-0.8,
REST POST x8 new 457 req/s, update x8 base 371-404 req/s). The REST PATCH x64 of that second run
is 1.02 [0.96-1.07] (JS 0.677 > 0.650). Max latency is unchanged: REST GET x64 rs 33-41 ms new
against 42-54 base, REST POST x64 164-175 against 178-185, REST PATCH x64 243-258 against
262-276.

- **Single-request REST** (typical / complex / hooks, 3 rounds, both engines interleaved): rs
  median base / new per shape divided by the same ratio of the TS engine (whose code the change
  does not reach; the new tree's first two rounds ran at load 9-11, the base's at 3) 0.996
  [0.974-1.019], 0.975 [0.898-1.058], 0.960 [0.750-1.229]; rs / ts 2.00 > 1.99, 1.81 > 1.76,
  1.63 > 1.57. The 20-110 µs of JS per request saved are within the noise of 1.5-10 ms latencies.
- **Measured, not done: folding the user lookup into the read's native call.** What it can save is
  the user lookup's own native crossing (11-14 µs of profiled JS per request, about 4% of REST
  GET) and one round trip of latency; it needs the route, `parseParams` and the operation's
  request predicted before the strategy runs (the read must stay unobservable until the strategy
  has returned the same user), so it was not built.
- **Verification** (final tree 71edc943, cores 16-31, load average 3-11):
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 18/18, 41/41, 9/9. Parity
    503/503 in 2 of 2 runs. Corpus 49/49; lane suites (with the new
    test/__rs/fuse-access/rest.int.spec.ts) 182/182 with and without `--fuse shadow
    --fuse-writes shadow`. Default-path check: OK. tsc: only the known errors in src/.
  - MongoDB `--engine default`: 3330 / 164 / 422 (= baseline), 130/135 clean: test/cli by the
    worktree path, hmr and the absent emulators (import-export, azure, gcs); 10,090 fused read
    hits, 0 lane-shadow differences.
  - The same with `--fuse shadow --fuse-writes shadow`: 3330 / 164 / 422, the same five files, 0
    lane differences, 0 fused-write differences (4,775 creates, 580 updateByID, 355 deleteByID,
    216 deleteMany, 236 REST writes through the byte lane).
  - HTTP byte shadow over twelve REST-heavy upstream files on MongoDB: 247 served responses
    (236 writes, 8 findByID, 3 count), 0 divergences.
  - Shadow 8/8 files, 22,519 calls, 0 divergences. SQLite `--fuse shadow`: 134/135 identical, 0
    lane differences (create-payload-app failed -> passed, as before). PostgreSQL 130/135: test/cli
    by the worktree path, the three absent emulators, create-payload-app timed out in its hook and
    was clean alone (11/11). Packaging: OK.

WP-BD (2026-12-01), GraphQL reads parse only what the query selects (MongoDB, 1k posts, cores
16-31; perf runs in a `/tmp/rs-heavy.sh` slot, load average 10-12):

- **Landed** (packages/graphql/src/utilities/readProjection.ts and the find / findByID / global
  findOne resolvers, src/fuse/index.ts `withProjection`, crates/payload-fuse `project`;
  FUSE_CONTRACT.md section 12; `PAYLOAD_RS_GRAPHQL_PROJECT=off`, perf variant
  `rs-graphql-project-off`):
  - The read resolvers register, for their operation's argument object, the top-level document
    keys graphql-js reads (each selected field's GraphQL and config name, through aliases and
    fragments, plus `id` / `_id`). Registered only when the resolver runs as the root field it is
    installed on (a custom query calling it gets whole documents), and never when a selected field
    is rich text (lexical's GraphQL population receives the whole document).
  - The fused lanes write only those keys of each result document, after `afterRead` and before
    the result JSON. Access calls, reads, `req` state and the dataloader are those of the
    unprojected operation. Never projected: hooked reads, populated results (dataloader entries),
    the text / byte lanes, the fused writes' result reads, and the relationship resolvers'
    dataloader loads. Shadow mode compares both lanes restricted to the projection.
  - **Alternatives measured** (bounded microbenchmark, the JS-thread materialization of a 10-post
    page read as `{ id title views }`): whole `JSON.parse` 42 µs typical / 90 µs complex;
    (a) the projected text 3.4 / 3.6 µs; (b) a lazy parse (getters over the whole text, offsets
    from the producer) 72 / 84 µs, since `defineProperty` per key costs more than the parse it
    saves. (a) landed.
  - Hits and bails: `projected[op]` (subset of `hits`). There are no new bails: the core's projection cannot fail. Full
    harness under `--fuse shadow`: 156 projected reads (find 153, findByID 3), 0 lane
    differences. The upstream GraphQL suites project rarely: their few requests are mostly
    guard-mode verified access calls. test/__rs/graphql-lane: find 595, findByID 91, findGlobal 76.
- **Proof**: test/__rs/graphql-lane, 11 tests (2 new). 17 selection shapes run through the
  projected path and upstream's, 8 rounds after warm-up, with equal bodies and equal
  observations by user code:
  - shapes: aliases, a `formatName`d field, `__typename`, named and inline fragments (on the
    paginated type too), groups, named / unnamed tabs, collapsible / row, arrays, blocks, rich
    text, a join, relationships at depths, unselected relationships, `select: true`, one response
    key from two fields, `@skip` / `@include`, `Post(id)`, a global;
  - observations: the related collection's access calls, the read hooks' document keys, and a
    custom query reading the built-in resolver's whole result;
  - per-shape expectation of whether it projected, plus a direct check of the core's written keys.

  Passes on the default engine, `PAYLOAD_RS_FUSE=shadow`, `off`, `PAYLOAD_RS_GRAPHQL_PROJECT=off`
  and `PAYLOAD_ENGINE=ts`. Mutants fail it: without `id`, the join comes back empty; without the
  resolver identity check, the custom query sees two keys; with the core dropping a selected key,
  10 tests fail, and in shadow mode there are 475 lane differences. Upstream test/graphql (both
  files), collections-graphql, fields and select graphql-select pass unchanged.

- **Profile** (inspector at 100 µs, GraphQL `Posts` limit 10 x64, µs of JS thread per request,
  `rs-graphql-project-off` -> this tree):
  - typical: 487 -> 462; the fused settle (its `JSON.parse`) 66 -> 12.5. The projection's own
    work is 4 µs (`registerReadProjection` 3.1, `withProjection` 1.1).
  - complex: 666 -> 555; settle 137 -> 14.
  - Left: compiled access `evaluateOnLane` 17-24, the mongo target's `run` 20-24 and its
    `encodingKey` 14-21, graphql-http `makeResponse` 13, undici / web streams (the bench client).
- **Measured** (3 interleaved rounds of ts / rs / rs-graphql-project-off, `.rs-runs/perf/wpbd`;
  ratio with the 95% interval over rounds):

| shape   | GraphQL single rs / off | throughput rs / off | GraphQL rs / ts (off / ts) | throughput rs / ts (off / ts) |
| ------- | ----------------------- | ------------------- | -------------------------- | ----------------------------- |
| typical | 1.04 [0.95-1.13]        | 1.07 [1.00-1.15]    | 1.84 (1.77)                | 4.42 (4.11)                   |
| complex | 1.08 [1.04-1.12]        | 1.16 [1.13-1.20]    | 1.95 (1.81)                | 4.66 (4.02)                   |
| hooks   | 1.00 [0.96-1.05]        | 0.99 [0.96-1.02]    | 1.62 (1.62)                | 2.79 (2.82)                   |

`Posts` limit 10 throughput, rs / off:

| shape   | x8               | x64              |
| ------- | ---------------- | ---------------- |
| typical | 1.14 [1.11-1.17] | 1.12 [0.97-1.30] |
| complex | 1.30 [1.17-1.43] | 1.27 [1.21-1.33] |

Against ts, the same scenarios are 5.11 and 5.48 for typical (4.49 and 4.89 before), and 6.67 and 6.89
for complex (5.14 and 5.41 before). `Posts limit 100` single requests: 1.32 [1.11-1.55] typical, 1.34
[1.25-1.45] complex. `Post` by id throughput: 1.02-1.06, whose documents are small. The hooks shape takes
the hooked lane, which is never projected, and is unchanged. Its `query Setting` at 0.89 [0.85-0.94]
in the main run was 1.00 [0.83-1.20] in a focused 5-round A/B (`meUser` 1.05, `Post by id`
0.99).

- **Verification** (final tree, cores 16-31):
  - Glue / driver lane / HTTP lanes / fn-compile / switch / corpus: 33/33, 4/4, 19/19, 41/41, 9/9,
    49/49. Parity 503/503 in 2 of 2 runs. Lane suites (fuse-writes-lane, fuse-access,
    fuse-populate, fuse-globals, fuse-auth, fuse-hooks, fuse-hooked-writes, graphql-lane) 191/191
    with and without `--fuse shadow --fuse-writes shadow`. Default-path check: OK. tsc: no new
    errors.
  - MongoDB `--engine default`: 130/135 clean. The five are test/cli (the worktree path), hmr and
    the absent emulators (import-export, azure, gcs). 10,138 fused read hits.
  - The same with `--fuse shadow --fuse-writes shadow`: 130/135, the same five. There are 0 lane
    differences and 0 fused-write differences, with 156 projected reads compared.
  - SQLite `--fuse shadow`: 133/135 identical by repo-relative path. The two are test/cli (the
    path) and create-payload-app (failed -> passed, load-sensitive). 0 lane differences.
  - PostgreSQL: 131/135 clean. The four are test/cli (the path) and the absent emulators.
  - Shadow: 8/8 files, 22,519 calls, 0 divergences. Packaging: OK.

WP-BE (2026-12-01), the fused read lane's fixed per-call JS (MongoDB, 1k posts, cores 16-31, every
perf run in a `/tmp/rs-heavy.sh` slot, mongod cache 2G; load average 3-10):

- **Landed** (perf variant `rs-wpbe-off` turns all four off; each has its own switch):
  - **Known results of argument-free compiled functions** (FN_COMPILE_CONTRACT.md section 2,
    `PAYLOAD_RS_FN_CONSTANT=off`). The IR evaluates on the values its free variables had at
    compile time plus what it reads of its arguments. A call that reads none of them and calls no
    compiled helper (`isConstantCall`, `callsHelpers`) therefore always evaluates to the same
    value. `evaluateOnLane` keeps the value of the function's first lane evaluation and returns a
    fresh copy per call. Before that it makes one integer crossing, `fnIrLaneCheck`: the evaluation
    crossing's activity check, lane guard (sampling counts) and evaluated-function activity check,
    in the same order. Microbenchmark, µs per lane call: `() => true` 1.85 -> 0.32,
    `withBaseAccess(() => true)` 3.27 -> 1.13, `withBaseAccess(() => where)` 5.02 -> 1.25. Calls
    that read `req` are unchanged (6.1-6.4).
  - **The `withBaseAccess` unwrap through Payload's `isolateObjectProperty` proxy**
    (`PAYLOAD_RS_FN_ISOLATED_UNWRAP=off`). The GraphQL resolvers' `req` is that proxy. Before, the
    wrapper was evaluated itself on the whole captured `req`: 26 µs of profiled JS per GraphQL read,
    now 5.
  - **`find` argument keys from their values** (FUSE_CONTRACT.md section 8,
    `PAYLOAD_RS_FUSE_LITERAL_KEY=off`). `buildFindRequest`'s own `findArgs` are keyed without
    reading the literal's descriptors, giving the same key. Shadow mode checks it against
    `encodingKey` (`find:argsKey`). Microbenchmark: 4.2 -> 1.6 µs per typical find.
  - **Boxed fused read futures** (crates/payload-node `fuse_run_mongo`,
    `PAYLOAD_RS_FUSE_SPAWN_BOXED=off`). perf showed tokio's `bind_new_task` memmove of the spawned
    future on the JS thread at 5.7% of all samples: spawning moves the whole future, including the
    core's large state machine, into the task cell. The worker now boxes it on first poll.
    Microbenchmark (`fuseRunMongo` answering `!mongo:args`, JS-thread µs per call): sequential
    11.2 -> 9.5, x64 within noise (12-15 both).
- **Measured, not done:**
  - Folding the access check into the read's native call. With known results the access costs one
    0.15 µs integer crossing, so there is nothing left to save.
  - A generic `encodingKey` over `Object.getOwnPropertyDescriptors` (2x slower) or a `WeakSet` of
    lane literals (no faster).
  - The rest of the per-call JS is spread thin (profiled µs per read):
    - `prepare`'s guards: 4-5;
    - `encodeByID`: 4-7;
    - `createPayloadRequest`: 6;
    - the native call: 5-6 per call, mostly napi, malloc, the request's UTF-8 conversion and the
      settle;
    - Local `find`'s `JSON.parse` of the documents: 54-56 of 97.
  - The fused writes' spawns (crates/payload-node `fuse_write.rs`) move their futures the same way.
    Not touched: they are the write lanes' code.
- **Profile** (inspector at 100 µs, x64, typical, µs of JS thread per request under the profiler,
  `rs-wpbe-off` -> this tree, back to back):

| part                                    | find        | findByID  | REST GET    | GraphQL `Posts` |
| --------------------------------------- | ----------- | --------- | ----------- | --------------- |
| all                                     | 97 / 98     | 41 / 42   | 286 / 271   | 373 / 340       |
| access (`evaluateOnLane`)               |             |           | 11.0 / 4.3  | 25.9 / 5.2      |
| fused find request building             | 17.8 / 15.8 |           | 20.7 / 18.5 | 55.8 / 31.8     |
| its key (`encodingKey` / `findArgsKey`) | 3.9 / 1.6   |           | 4.2 / 1.7   | 5.7 / 4.4       |
| native calls (`run` / `runBytes`)       | 6.2 / 5.0   | 6.9 / 5.8 | 19.4 / 15.1 | 19.7 / 16.3     |

The Local profiles' totals are within their noise; the throughput below is the measure.

- **Throughput** (3 interleaved rounds of ts / rs / rs-wpbe-off in the same processes,
  `/tmp/wpbe/ab-tp`; rs / rs-wpbe-off req/s with the 95% interval, JS ms per request
  off > rs, rs / ts with rs-wpbe-off / ts in parentheses):

| scenario                 | typical x64      | typical x8       | complex x64      | rs/ts typical x64 |
| ------------------------ | ---------------- | ---------------- | ---------------- | ----------------- |
| find limit 10            | 1.06 [1.03-1.10] | 1.01 [0.97-1.05] | 1.04 [0.99-1.08] | 16.0 (15.1)       |
| findByID                 | 1.05 [1.03-1.06] | 1.02 [0.99-1.06] | 1.06 [0.98-1.14] | 12.2 (11.7)       |
| REST GET /posts limit 10 | 1.05 [0.97-1.13] | 1.03 [0.91-1.15] | 1.06 [0.93-1.19] | 7.6 (7.3)         |
| GraphQL Posts limit 10   | 1.10 [1.06-1.15] | 1.08 [1.04-1.13] | 1.07 [1.03-1.11] | 6.5 (5.9)         |
| GraphQL Post by id       | 1.13 [1.08-1.19] | 1.09 [1.05-1.12] | 1.12 [1.10-1.14] | 5.0 (4.4)         |

JS ms per request, x64 typical (off > rs): find 0.091 > 0.085, findByID 0.039 > 0.037, REST GET
0.290 > 0.279, GraphQL `Posts` 0.383 > 0.349, `Post` 0.425 > 0.385. The writes (create, update,
REST POST / PATCH) have every interval containing 1, as expected: the changes reach their
`findByID` user lookups only. Over all 18 throughput scenarios the geomean is 1.025
[0.992-1.059] for typical and 1.028 [0.973-1.086] for complex.

- **Single requests** (read scenarios of the local / rest / graphql surfaces, typical / complex /
  hooks, 3 interleaved rounds, `/tmp/wpbe/ab-single`; rs / rs-wpbe-off geomean with the 95%
  interval):

| shape   | local            | rest             | graphql          |
| ------- | ---------------- | ---------------- | ---------------- |
| typical | 1.01 [0.98-1.04] | 1.00 [0.96-1.04] | 1.05 [0.94-1.18] |
| complex | 1.03 [0.97-1.10] | 1.03 [0.87-1.23] | 1.06 [0.90-1.25] |
| hooks   | 1.03 [1.00-1.06] | 1.02 [0.96-1.08] | 1.08 [1.06-1.11] |

rs / ts: typical local 1.98, rest 1.98, graphql 2.01 (off: 1.97, 1.99, 1.91); complex 1.91,
1.60, 1.94; hooks 1.58, 1.50, 1.66 (off: graphql 1.54). `Post by id` gains most:
1.12-1.21 on every shape.

- **Proof** (test/__rs/fuse-access/constant.int.spec.ts, 6 tests; fn-compile corpus, 5 new cases
  and a constant-call test):
  - The known value serves the reads after the warm-up, and sampled calls are still verified on
    the exact lane (`verified` > 32).
  - Each caller gets its own copy of a where.
  - Access that reads `req` is never a known value.
  - A captured object changed after compiling (D5 broken on purpose) is caught by a sampled
    verification and de-optimises the function; every later call is Forbidden.
  - A replaced access function (HMR) gets no known value.
  - A GraphQL `isolateObjectProperty` request is unwrapped.
  - The corpus shows every constant call gives one value or one bail over all argument sets, and
    that a helper call or a read parameter is not constant.
  - The suite passes on the default engine, `PAYLOAD_RS_FUSE=shadow`, `off`,
    `PAYLOAD_RS_FN_CONSTANT=off` and `PAYLOAD_ENGINE=ts`.
  - Mutants fail it:
    - no per-call lane check: the sampling and de-optimisation tests fail;
    - no copy: the copy test fails;
    - argument keys ignored: the per-call test fails;
    - one value for every function: three tests fail;
    - no isolated unwrap: the GraphQL proxy test fails.
- **Verification** (final tree, cores 16-31):
  - Glue / driver lane / HTTP lanes / fn-compile / switch: 33/33, 4/4, 19/19, 47/47, 9/9. Corpus
    49/49. Parity 503/503 in 2 of 2 runs.
  - Lane suites 199/199 with and without `--fuse shadow --fuse-writes shadow`. Default-path check:
    OK. tsc: only the known errors in src/.
  - MongoDB `--engine default`: 3330 / 164 / 422 (= baseline). 130/135 clean: test/cli (the
    worktree path), hmr and the absent emulators (import-export, azure, gcs). 10,130 fused read
    hits.
  - The same with `--fuse shadow --fuse-writes shadow`: 3330 / 164 / 422, the same five files.
    0 lane differences (no `find:argsKey`) and 0 fused-write differences (4,775 creates,
    580 updateByID, 355 deleteByID, 216 deleteMany).
  - Shadow 8/8 files, 22,519 calls, 0 divergences.
  - SQLite `--fuse shadow`: 133/135 identical by repo-relative path. The two are test/cli (the
    path) and create-payload-app (failed -> passed, as before). 0 lane differences.
  - PostgreSQL 131/135: test/cli (the path) and the three absent emulators.
  - Packaging: OK.
  - The S3 / Vercel Blob emulators (:4566, :3100) refused connections during these runs. Their
    failures equal the baselines'.

WP-BG (2026-12-01), the GraphQL byte lane (MongoDB, 1k posts, cores 16-31; perf runs in a
`/tmp/rs-heavy.sh` slot):

- **Landed** (FUSE_CONTRACT.md section 13, RUST_HTTP_LANES.md section 8;
  `PAYLOAD_RS_GRAPHQL_BYTES=off|shadow`, perf variant `rs-graphql-bytes-off`):
  - packages/graphql `utilities/byteLane.ts`: per (schema, document, operation name) the plan of a
    query whose one root field is Payload's `find` / `findByID` / global `findOne` resolver and
    whose selection graphql-js completes without user code; per request graphql-js' own
    `getVariableValues` / `getArgumentValues` and the resolver's own argument code
    (`operationArgs`, registered with the resolvers in `utilities/payloadResolvers.ts`, as are the
    renaming and group / named tab field resolvers);
  - packages/next GraphQL route: graphql-http's `execute` option asks the lane first; a served
    request's stand-in result gives graphql-http's status and headers, and its body is the lane's
    bytes (`bytesBody`);
  - src/fuse `fusedGraphQLBytes` (the text lane's builders with `"gql"`), crates/payload-fuse
    `graphql.rs` (graphql-js' `completeValue` and scalar serialization written natively);
  - collection read access as the REST byte lanes decide it (`isAccessFusable` /
    `isAccessGranted`, now exported by `payload/internal` with `bytesBody` and
    `isDefaultReadAccess`) for default access and for `where` / sort the fused lane would not
    serve without `overrideAccess`; otherwise the fused lane's compiled access.
  - Hook points in shared files: `payload/internal` exports (above), `registerPayloadResolver`
    calls in fieldToSchemaMap and the three read resolvers (their argument code moved into a
    registered function the resolver calls), `globalThis` registration of the engine entry in
    src/ops/index.ts.
  - Not served (graphql-js runs): relationships, uploads, joins, rich text, blocks, directives,
    several root fields, `select: true`, mutations, collections with read hooks (the hooks shape),
    `payload.extensions`, errors (not found, access denied, non-null violations).
- **Proof**: test/\_\_rs/graphql-lane, 12 tests (1 new, 36 requests: aliases, fragments,
  `__typename`, variables valid / defaults / missing / null / wrong type, nulls, nested groups /
  arrays / named tabs, dates, integers / floats / `1e21` / `-0` / `2^53+2` / 32-bit limits, enums,
  JSON, `where` / sort / `limit` / `page`, locale and fallback locale, drafts, a global, default
  and compiled access, access denied, not found), each through the lane, the fast path without it
  and upstream's path: status, header list and body equal, and per request whether the lane
  served it. Passes on the default engine, `PAYLOAD_RS_GRAPHQL_BYTES=shadow` / `off`,
  `PAYLOAD_RS_FUSE=shadow` / `off`, `PAYLOAD_ENGINE=ts`. Mutants fail it: entries in reverse
  order, the field name instead of the alias, `Float` written with Rust's `{}`.
- **Upstream GraphQL suites** (test/graphql both files, collections-graphql, fields and select
  graphql-select) pass with the lane on and in shadow mode; and the 24 upstream files that use
  GraphQL in shadow mode: 0 differences vs the baseline, 14 requests served and compared, 0
  divergences, 10 access bails (guard mode's verified calls). Ineligible there: several root fields
  (102), mutations (62), other root resolvers (25), relationships, blocks, rich text.
- **Profile** (inspector at 100 µs, typical, GraphQL `Posts` limit 10 x64, µs of JS thread per
  request, both taken back to back): 365 (`rs-graphql-bytes-off`) -> 298. Gone: graphql-js
  execution and completion (83 including the fused find's 68), the fused result's `JSON.parse` 12,
  `makeResponse`'s `JSON.stringify` 13 (2 left for the stand-in). The lane is 72, of which the
  fused request building and native call 64 (compiled access 26, the Mongo encoding 19: WP-BE's).
- **Measured** (3 interleaved rounds of ts / rs / rs-graphql-bytes-off, `--warmup 40`,
  `.rs-runs/perf/wpbg2`; ratio with the 95% interval over rounds):

| shape   | GraphQL single rs / off | throughput rs / off | GraphQL single rs / ts (off / ts) | throughput rs / ts (off / ts) |
| ------- | ----------------------- | ------------------- | --------------------------------- | ----------------------------- |
| typical | 1.05                    | 1.06                | 2.12 (2.02)                       | 4.95 (4.65)                   |
| complex | 1.01                    | 1.08                | 2.00 (1.98)                       | 5.25 (4.88)                   |
| hooks   | 1.00                    | 1.01                | 1.64 (1.64)                       | 2.83 (2.80)                   |

`Posts` limit 10 throughput rs / off: typical x8 1.14 [1.07-1.21], x64 1.16 [1.04-1.29]; complex
x8 1.15 [0.96-1.38], x64 1.13 [1.06-1.21]; against ts typical 6.06 / 6.53, complex 7.91 / 8.09.
`Posts where + sort` single typical 1.45 [1.13-1.87] (served through the REST access rules).
`Post by id` (selects `author { name }`, a relationship) and the hooks shape (read hooks) are not
served: unchanged. A first run (before default access skipped the compiler) gave the same
picture: `Posts` limit 10 x8 / x64 1.16 / 1.14 typical, 1.13 / 1.13 complex.

- **Verification** (final tree, cores 16-31):
  - Glue / driver lane / HTTP lanes / fn-compile / switch / corpus: 33/33, 4/4, 19/19, 41/41, 9/9,
    49/49. Parity 503/503 in 2 of 2 runs. Lane suites (fuse-writes-lane, fuse-access,
    fuse-populate, fuse-globals, fuse-auth, fuse-hooks, fuse-hooked-writes, graphql-lane) 194/194
    with and without `--fuse shadow --fuse-writes shadow`. Default-path check: OK. tsc: only the
    known errors in src/.
  - MongoDB `--engine default`: 3330 / 164 / 422 (= baseline), 130/135 clean: test/cli (the
    worktree path), hmr and the absent emulators (import-export, azure, gcs); 10,113 fused read
    hits.
  - The same with `--fuse shadow --fuse-writes shadow`: 130/135, the same five, 0 lane
    differences.
  - SQLite `--fuse shadow`: 133/135 identical by repo-relative path (test/cli by the path,
    create-payload-app failed -> passed), 0 lane differences. PostgreSQL: 131/135 clean (test/cli
    and the absent emulators).
  - Shadow 8/8 files, 22,515 calls, 0 divergences. Packaging: OK.
- **Next lever**: relationships (`Post by id`, `Posts with author`). The core's population could
  serve them where its nested finds equal the GraphQL relationship resolver's dataloader loads
  (`depth: 0`, `overrideAccess: false`, `select` of the resolve info, `draft` of the request,
  missing documents as `null`, no `maxDepth`, no `defaultPopulate`), needing a population
  request with the operation's own `depth: 0` read; not built.

WP-BF (2026-12-01), the hooks shape's throughput: where its JS time goes, the Amdahl bound, and the
exact cuts (MongoDB, 1k posts, cores 16-31, `--warmup 40`, runs in a `/tmp/rs-heavy.sh` slot):

- **Amdahl bound.** At x64 both engines run their JS thread at 100% (event loop utilization 1.0),
  so req/s is the inverse of JS time per request. Profiles (inspector at 200 µs over each
  throughput scenario's timed window, both engines) split the rs JS time into:
  - (a) the user hook bodies (configs.mjs), from the profile;
  - (a)+(b), the floor: a bounded microbenchmark of upstream's hook-calling skeleton with the perf
    suite's own hooks on documents shaped like the seeded posts. It keeps the per-field `async`
    promise with one `await` per hook, upstream's argument objects, `callUserFunction`,
    `Promise.all` per round, the population promises, the collection hook loops and
    `beforeOperation` / `afterOperation`, and nothing else;
  - (c), the rest.

  µs of JS thread per request, this tree:

| x64 scenario       | ts   | rs   | (a) | (a)+(b) | (c)  | ts/rs now | bound, (c) = 0 | bound, (c) = materialize + serialize |
| ------------------ | ---- | ---- | --- | ------- | ---- | --------- | -------------- | ------------------------------------ |
| find limit 10      | 1425 | 427  | 4   | 108     | 319  | 3.3       | 13.2           | 8.9 (+ `JSON.parse` 53)              |
| findByID           | 468  | 86   | 0.5 | 10      | 76   | 5.5       | 47             | 26 (+ 8)                             |
| REST GET limit 10  | 2189 | 774  | 4   | 108     | 666  | 2.8       | 20             | 10.8 (+ 57, response JSON 37)        |
| GraphQL Posts      | 2297 | 816  | 3   | 108     | 708  | 2.8       | 21             | 9.6 (+ 62, graphql-js 69)            |
| GraphQL Post by id | 1763 | 452  | 0.4 | 10      | 442  | 3.9       | 176            | 23 (+ 11, graphql-js 54)             |
| create             | 3889 | 1428 | 10  | 31      | 1397 | 2.7       | 125            | > 90                                 |
| update scalar      | 4779 | 1613 | 3   | 36      | 1577 | 3.0       | 133            | > 90                                 |
| REST POST          | 5334 | 2001 | 10  | 31      | 1970 | 2.7       | 172            | > 90                                 |
| REST PATCH         | 6435 | 2322 | 5   | 36      | 2286 | 2.8       | 179            | > 90                                 |

The REST / GraphQL rows include about 50 µs of the bench client's own `Request` /
`response.json()` on both engines. The user hook bodies are 0.4-10 µs. Upstream's hook
structure, (b), is 10 µs per document. 10x is reachable on this shape only if (c) goes almost
entirely. On the 10-post pages, the JS that stays while hooks are JS functions on live
documents already caps the ratio near 10x: the documents' `JSON.parse` onto the heap, plus the
response JSON (REST) or graphql-js (GraphQL). That leaves 8.9x local, 10.8x REST and 9.6x
GraphQL. Going past that means running the hooks in Rust (D5 compilation; these hooks write a
shared counter, so they do not compile). Writes and by-id reads have 25-180x of headroom.

- **Where (c) is** (rs, x64, this tree, µs per request):
  - `find limit 10`, 319: hookedAfterRead's own work besides the floor (`before`, levels, paths,
    the async machinery) is about 110. The native read's `JSON.parse` is 53, building the request
    and checking plans and guards on the hooked and fused attempts about 50, V8 runtime 49, the D5
    compile guard's `guardCall` 12, and GC 17.
  - `update scalar`, 1577:
    - the core runtime's write traversals, 530: the Rust executor's crossings for every field hook
      plus the merge elision's `isInertValue`, which is re-walked after each hook;
    - reads inside the Rust-owned transaction on the driver lane, 308: the stored document (mongoose
      query building, js-bson) and the depth-2 population of the result through the dataloader and
      the exact lane, which the fused read lane refuses because of the `transactionID`;
    - the hooked operation's own JS, 272: its async bodies, plus `isCurrent` of the write plans,
      called three times per write (35);
    - the compile guard, 105; busy polling, 66; V8, 92.
- **Landed** (`PAYLOAD_RS_FUSE_HOOKED_TRIM=off` and `PAYLOAD_MONGO_DRIVER_LOCKS=off` measure the
  before; perf variant `rs-hooked-trim-off`). Each cut is exact:
  - Hooked reads with `beforeOperation` hooks build the native read's request once, from what the
    hooks returned (FUSE_CONTRACT.md section 11). They used to build it from the caller's
    arguments first as well, as a guard. A call the guards refuse continues on the exact lane
    after the hooks, as it already did for refused post-hook arguments. Eligible calls run the same
    statements and `await`s.
  - hookedAfterRead builds a named field's hook `path` / `schemaPath` segments as fresh copies of
    its level's split prefix plus the name, instead of three `split`s per field. The arrays are
    equal and new per call; names holding a `.` still split.
  - The document locks' `deleteMany` (`checkDocumentLockStatus`, before every update or delete,
    outside any transaction) runs on the driver lane's write method, like the jobs' and
    preferences', instead of mongoose plus the Node driver (MONGO_DRIVER_CONTRACT.md "Write
    methods"). mongoose still builds and casts the statement. This also applies on the exact lane.
  - The hooked write step's result document goes through the driver lane's Rust read transform and
    one `JSON.parse` (FUSED_WRITES.md section 16) instead of js-bson and db-mongodb's JS
    transform, which remain the fallback.
- **Measured and not landed:**
  - The hooked write lane on upstream's TS write traversals instead of the core runtime's was
    slower: update x64 JS 2.45 vs 2.22 ms per request, because of the `deepmerge` per validated
    field.
  - Upstream's `beforeChange` index on the generated JS traversal (with the merge elision), and
    upstream's TS `beforeValidate` / `afterChange`, each or all together, were within ±5% of the
    core runtime's (1 round).
- **Profiles** (rs, x64, before -> after, µs of JS per request):
  - find limit 10: 455 -> 427; the segments 39 -> 19.
  - findByID: 98 -> 86.
  - update scalar: 2141 -> 1613; the Node driver's lock `deleteMany` (mongodb/lib, sessions,
    socket writes) and the step result's js-bson (about 35) are gone.
  - REST PATCH: 2949 -> 2322.
- **Measured.** Interleaved rounds of ts / rs-hooked-trim-off / rs, 95% interval over rounds, are
  in `/tmp/bf-perf/final-hooks` (3 rounds, every surface) and `/tmp/bf-perf/final-hooks-tp` (5
  rounds, throughput). In the 3-round run, one rs round of `findByID` / `REST GET` x64 fell to a
  fifth (a load spike), which is why the throughput rerun used 5 rounds.

| hooks, ts/engine        | before (`off`)   | after (`rs`)     | rs / off         |
| ----------------------- | ---------------- | ---------------- | ---------------- |
| local (66 scenarios)    | 1.46 [1.44-1.48] | 1.51 [1.49-1.53] | 1.03 [1.03-1.03] |
| REST (32)               | 1.55 [1.47-1.64] | 1.59 [1.43-1.77] | 1.02 [0.96-1.09] |
| GraphQL (13)            | 1.58 [1.50-1.66] | 1.66 [1.60-1.73] | 1.05 [1.01-1.10] |
| throughput (18, 5 rnds) | 2.73 [2.65-2.80] | 3.00 [2.90-3.11] | 1.10 [1.09-1.11] |

Throughput x64, ts/rs (before): find limit 10 3.44 (3.16), findByID 4.76 (4.29), REST GET 2.85
(2.62), GraphQL Posts 2.73 (2.57), GraphQL Post by id 3.36 (3.07), create 2.81 (2.75), update
scalar 2.73 (2.16), REST POST 2.44 (2.29), REST PATCH 2.64 (2.15). The largest rs / off gains are
update scalar x64 1.26 [1.23-1.30], REST PATCH x64 1.23 [1.17-1.28] and x8 1.20 [1.10-1.31].
Among single requests, local partial-update gains 1.11 [1.02-1.19] and GraphQL partial-update
1.15 [1.14-1.15].

Typical and complex (3 rounds, `/tmp/bf-perf/final-tc`), rs / off by surface:

- typical: local 1.01 [0.98-1.04], REST 1.01 [0.96-1.06], GraphQL 1.02 [0.95-1.10], throughput
  1.01 [0.97-1.05];
- complex: local 1.00 [0.99-1.01], REST 0.98 [0.92-1.04], GraphQL 0.99 [0.99-1.00], throughput
  1.01 [0.97-1.04].

The few scenarios whose interval lies below 1 (0.89-0.99: `POST /users/logout`, `find page 2`,
`find in de`, the count endpoint, hooks `find uploads` 0.98) take no path these changes touch.

- **Next levers** (outside the hooked files, so left to their owners, with this tree's shares of
  update scalar x64):
  - fused reads inside a Rust-owned transaction, so the stored read and the population run as one
    native call each (src/fuse/index.ts guards and the native read entry), about 300 µs of 1613;
  - a cheaper executor crossing for field hooks in the core runtime's write traversals, about 530;
  - one plan check per write instead of three (hookedPlan `isCurrent`), 35;
  - the compile guard's per-call lookups on uncompiled functions, 10-105.
- **Verification** (final tree, my mongod with a 256M cache, `--jobs 2`):
  - Glue / driver lane (+ driver writes) / HTTP lanes / fn-compile / switch / corpus: 33/33,
    6/6, 19/19, 41/41, 9/9, 49/49. The glue's live engine spec now accepts the locks'
    `deleteMany` on the driver lane: the live write binding still serves none. Parity 503/503 in
    3 of 3 runs.
  - Lane suites (fuse-writes-lane, fuse-access, fuse-populate, fuse-globals, fuse-hooks,
    fuse-auth, fuse-hooked-writes, graphql-lane): 193/193, both with and without
    `--fuse shadow --fuse-writes shadow`. Default-path check: OK. tsc: no new errors.
  - MongoDB `--engine default`: 130/135 clean. The five are test/cli (the worktree path), hmr and
    the absent emulators (import-export, azure, gcs). The S3 and blob emulators are absent too, but
    those files equal the baseline.
  - The same with `--fuse shadow --fuse-writes shadow`: 130/135, the same five. There are 0 read
    and 0 write lane differences; the hooked lanes ran find 232, findByID 211, count 17, create
    12, updateByID 35 and deleteByID 3 times, with 11 hooked steps compared.
  - SQLite `--fuse shadow`: 133/135 identical by repo-relative path. The two are test/cli (the
    path) and create-payload-app (load-sensitive). 0 lane differences.
  - PostgreSQL: 130/135. The five are test/cli (the path), the three absent emulators, and
    create-payload-app (a hook timeout under load, clean when rerun alone).
  - Shadow: 8/8 files, 22,515 calls, 0 divergences. Packaging: OK.

WP-BJ (2026-12-01), fused reads inside Rust-owned transactions (MongoDB, 1k posts, cores 16-31,
`--warmup 40`, runs in a `/tmp/rs-heavy.sh` slot):

- **Problem.** The fused and hooked read lanes refused every call with a `req.transactionID`, so
  each read inside a write's transaction ran on the exact lane and the driver lane. That covered
  population of a hooked write's result through the dataloader, validators' and hooks' finds with
  the operation's `req`, and any other read with that `req`. On the hooks shape's
  `update scalar field x64` this cost about 300 µs of JS per request, out of 1,613 (WP-BF).
- **Landed** (FUSE_CONTRACT.md section 3; `PAYLOAD_RS_FUSE_TXN=off` and the perf variant
  `rs-txn-reads-off` give the before):
  - A `transactionID` whose `payload.db.sessions` entry is a live `RustSession` on the target's
    client is served. That covers the hooked write lane's transactions and the D4 prototype's; no
    user code can share them (D3 / D4). The target's `transaction` decides, before any other
    guard. Mongoose-owned transactions, a pending `transactionID` and ended sessions guard
    `transaction`. So do the read of a write's own result and the text / GraphQL byte lanes.
  - `fuseRunMongo(..., txn)` and `payload_fuse_mongo::run(..., txn)` run the reads in the
    transaction's session (`txn_session`, the driver lane's), one statement at a time, in the
    driver lane's in-transaction order. Population's nested reads and joins run there too
    (`MongoBackend.txn`).
  - Some reads run outside the session, as upstream's do: relationship sub-queries (`buildQuery`
    passes no session) and a paginated read's estimated count (mongoose-paginate-v2's and
    `aggregatePaginate`'s `estimatedDocumentCount()`). `payload.db.count`'s estimated count is an
    error in a transaction upstream: it bails `mongo:txn:estimated`, and the exact lane throws.
  - Population keeps upstream's request state. The dataloader keys carry the transaction id, and
    the nested finds' replay sets `req.transactionID` back to it, not `null`.
  - The hooked read lane serves such reads the same way. Its shadow reference call reads in the
    transaction.
  - Lane shadow compares results inside transactions. The MongoDB command comparison leaves out
    the exact lane's untraceable in-transaction mongoose calls: estimated-count reads fall back to
    mongoose there, and its collection calls go through the Rust client.
  - Counter: `transactions[op]`.
- **Lane cases** (test/__rs/fuse-populate/transaction.int.spec.ts): a hooked `notes` update whose
  `afterChange` reads with the operation's `req`. The cases cover:
  - findByID / count / find see the uncommitted update, while a read outside still sees the old
    value;
  - depth-2 population sees a category created and linked inside the transaction, with the
    dataloader keys carrying the id, `req.transactionID` kept and `req.query.depth` 2;
  - after an abort (the hook throws), neither the note update nor the created category is
    visible;
  - a hooked collection's find and `findGlobal` (with population) inside the transaction;
  - an `initTransaction` (mongoose) transaction stays on the exact lane (`guards.transaction`, no
    `transactions`).

  The spec passes on `ts`, the default, `PAYLOAD_RS_FUSE=shadow PAYLOAD_RS_FUSE_WRITES=shadow`
  (0 differences) and `PAYLOAD_RS_FUSE_TXN=off`. Passing the transaction to the native call, and
  keeping the id in the replay, are each checked by these cases.

- **Profiles** (rs, hooks, x64, inspector at 200 µs, before (`rs-txn-reads-off`) -> after, µs of JS
  per request, sum of self time):
  - update scalar: about 1,790 -> 1,320. The driver lane falls from 256 to 82. Those 82 are the
    stored document's `payload.db.findOne` (62, still mongoose query building and js-bson) and the
    locks' `deleteMany`. The exact lane's find operations, mongoose casting and js-bson of the
    population reads are gone.
  - create: about 1,490 -> 1,090. Almost no driver-lane reads are left (6).
  - The same profiling pass measured req/s from rs-txn-reads-off to rs: create 674 -> 916, update
    scalar 560 -> 757, REST POST 438 -> 674, REST PATCH 414 -> 550.
- **Measured.** Interleaved rounds of `ts` / `rs-txn-reads-off` / `rs` (categories create, update,
  partial-update, delete, throughput; `/tmp/bj-perf/{hooks,tc,hooks-tp}`), 95% t interval over
  rounds:

| shape, surface                  | ts/off             | ts/rs              | rs / off           |
| ------------------------------- | ------------------ | ------------------ | ------------------ |
| hooks local (16, 3 rounds)      | 1.63 [1.29-2.08]   | 1.71 [1.21-2.43]   | 1.05 [0.94-1.17]   |
| hooks REST (7)                  | 1.37 [1.27-1.48]   | 1.43 [1.33-1.55]   | 1.05 [0.95-1.15]   |
| hooks GraphQL (4)               | 1.61 [1.39-1.85]   | 1.70 [1.44-2.02]   | 1.06 [0.96-1.17]   |
| hooks throughput (18, 5 rounds) | 3.02 [2.95-3.09]   | 3.33 [3.22-3.44]   | 1.10 [1.08-1.12]   |
| typical local / REST / GraphQL  | 2.73 / 2.48 / 2.09 | 2.74 / 2.49 / 2.14 | 1.01 / 1.01 / 1.02 |
| typical throughput              |                    |                    | 1.03 [1.00-1.06]   |
| complex local / REST / GraphQL  | 2.18 / 2.00 / 2.21 | 2.24 / 2.02 / 2.16 | 1.03 / 1.01 / 0.98 |
| complex throughput              |                    |                    | 1.01 [1.00-1.02]   |

Hooks write throughput, 5 rounds, ts/rs (ts/off), rs / off:

| scenario      | x64         | rs / off x64     | x8          | rs / off x8      |
| ------------- | ----------- | ---------------- | ----------- | ---------------- |
| create        | 3.46 (2.69) | 1.29 [1.19-1.39] | 3.35 (2.68) | 1.25 [1.15-1.36] |
| update scalar | 3.38 (2.68) | 1.26 [1.20-1.32] | 3.50 (2.95) | 1.19 [1.13-1.25] |
| REST POST     | 3.31 (2.58) | 1.28 [1.24-1.32] | 3.11 (2.71) | 1.15 [0.84-1.57] |
| REST PATCH    | 3.34 (2.65) | 1.26 [1.21-1.31] | 3.05 (2.46) | 1.24 [1.16-1.32] |

- The hooks reads in the throughput set are 0.98-1.03.
- Among single requests (3 rounds), the hooks writes that populate their result gained most:
  local `update by id depth 1` 1.14 [1.06-1.21], `create depth 1` 1.12 [1.02-1.22],
  `update group sub-field` 1.15 [1.03-1.29], and REST POST 1.18 [0.94-1.49].
- Typical and complex run no read inside a Rust-owned transaction: their fused writes own
  theirs, and their other writes are mongoose's. Their scenarios are within noise. The few
  intervals below 1 (typical `PATCH /posts/:id (whole document)` 0.95, `delete by id` 0.95) take
  no path this change touches.
- **Next levers** (update scalar x64, after):
  - the stored document's `payload.db.findOne` on the driver lane inside the transaction, 62 µs of
    1,320; a db-level fused read there needs upstream's argument semantics of `findOne`;
  - the core runtime's write traversals (`isInertValue` 116, the generated `promise` 67: WP-BI);
  - `hookedPlan.isCurrent`, 34.
- **Verification** (final tree, my mongod with a 256M cache, `--jobs 2`):
  - Glue / driver lane (+ driver writes) / HTTP lanes / fn-compile / switch / corpus: 33/33, 6/6,
    19/19, 47/47, 9/9, 49/49. Parity 503/503 in 3 of 3 runs. Default-path check: OK. tsc: no new
    errors.
  - Lane suites (fuse-writes-lane, fuse-access, fuse-populate, fuse-globals, fuse-hooks, fuse-auth,
    fuse-hooked-writes, graphql-lane): 206/206 without and with
    `--fuse shadow --fuse-writes shadow`.
  - MongoDB `--engine default`: 130/135 clean. The five are test/cli (the worktree path), hmr and
    the absent emulators (import-export, azure, gcs).
  - The same with `--fuse shadow --fuse-writes shadow`: 130/135, the same five, 0 read and 0 write
    lane differences.
    - The upstream suite runs no read inside a Rust-owned transaction. Its 3,824 `transaction`
      guards are mongoose transactions, and the hooked write lane served 50 writes whose results
      read nothing in theirs. The lane cases above are the coverage.
  - SQLite `--fuse shadow`: 133/135 identical by repo-relative path. The two are test/cli (the
    path) and create-payload-app (load-sensitive). 0 lane differences.
  - PostgreSQL: 131/135. The four are test/cli (the path) and the three absent emulators.
  - Shadow: 8/8 files, 0 divergences. Versions, relationships and validate timed out under load
    in the 8-file run and were clean rerun alone (153, 74 and 112 tests).
  - Packaging: OK.

WP-BI (2026-12-01), the write traversals' cost per hook (MongoDB, hooks shape, 1k posts, cores
16-31, `--warmup 40`, `/tmp/rs-heavy.sh` slots, against `b0c2dfb9`):

- **Where WP-BF's 530 µs went** (update scalar x64, µs of JS per request, inspector at 200 µs;
  `perf` with call graphs for the native part). About 106 of them are not the traversals: the
  native frames under `awaitValue` are the Rust tasks of the reads in the Rust-owned transaction
  (population, `findAfterReadAll`, guarded access calls). Of the rest, the Rust executor's own
  work is small (the hooks crates are under 1% of the JS thread in `perf`): in the default build
  beforeChange and afterChange already traverse in JS, and beforeValidate only ports its
  container fields. What cost was JS: the merge elision's `isInertValue` (122), upstream's
  `promise()` bodies, `getFieldPaths` and validators (187), the three Rust entries' synchronous
  parts (56: destructuring, `Ctx::new`, references), payload's `deepCopyObjectSimple` (41) and
  `awaitValue` (26).
- **Landed** (each exact; `rs-hooked-traversals-off` turns all three off):
  - The merge elision's four checks of one validation share one cache
    (`PAYLOAD_RS_INERT_CALL_CACHE=off`). After its hooks a field validates in its own microtask,
    outside `withInertCache`, and walked `doc`, `data`, `siblingDoc` and `siblingData` each,
    though the sibling graphs are the root ones at the top level: 88 walks per update became 56.
    A walk that finds a graph not inert clears the cache. Walks cannot be shared across fields:
    between two fields' continuations other microtasks may run, and no JS API can tell (measured
    and dropped: caching every inert object a walk visits, +8% per walk for 4 hits per update).
  - The hooked write lane runs its field traversals in JS (`PAYLOAD_RS_FUSE_HOOKED_TRAVERSALS=core`
    measures the before): upstream's own `beforeValidate` and `afterChange`, and upstream's
    `beforeChange` (`runtime/beforeChange/generated/index.ts`, cut from payload's index.ts by
    `generateBeforeChange.mjs`) on the generated traversal with the elision. The same code as the
    TS engine's, so the same calls, arguments and ticks. Bounded microbenchmark of the three
    traversals of an update (64 concurrent): 486-490 µs on the core runtime's, 462-466 with
    upstream's beforeValidate / afterChange, 440-445 with the generated beforeChange entry too.
    On the typical and complex shapes the JS traversals were equal or faster as well; the exact
    lane keeps the core runtime's.
  - `runtime/deepCopy.ts`: payload's `deepCopyObjectSimple` step for step without its
    `setClonedValue({ key, target, value })` call per property (an inherited key or `__proto__`
    gets the same `defineProperty`; any other key the assignment that `Reflect.set` makes there),
    2.6x faster (10.5 -> 4.0 µs per stored post). The hooked lane's stored-document copy, the
    generated beforeChange's data copy and the core runtime host use it
    (`PAYLOAD_RS_DEEP_COPY=upstream` measures the before).
- **Measured and not landed**: the validate options `{ ...field, ... }` spread (26 µs per update)
  as a per-field prototype is 2x faster in a microbenchmark but needs every built-in validator to
  read its options only through `[[Get]]`; skipping `isInertValue` when a hook returns its value
  or a primitive is not exact (the hook got `data`, `siblingData` and `originalDoc` and may have
  added a getter: the new golden does exactly that).
- **Profiles** (update scalar x64, µs of JS per request, before -> after): total 1700 -> 1567;
  traversals without the read tasks 432 -> 312 (merge elision 122 -> 95, entries 56 -> 1, deep
  copies 41 -> 13, `awaitValue` 26 -> 21, upstream's bodies 187 -> 182). Create x64, the first
  two cuts on and off back to back: 1635 -> 1462 (traversals 536 -> 421).
- **Measured.** ts / rs-hooked-traversals-off / rs, 95% interval over rounds
  (`/tmp/bi-perf/final-hooks`, 3 rounds, every surface; `final-hooks-tp`, 5 rounds, throughput;
  `final-tc`, 3 rounds, typical and complex):

| hooks                   | ts/off           | ts/rs            | rs / off         |
| ----------------------- | ---------------- | ---------------- | ---------------- |
| local (66 scenarios)    | 1.58 [1.53-1.64] | 1.58 [1.51-1.65] | 1.00 [0.99-1.01] |
| REST (32)               | 1.63 [1.55-1.72] | 1.62 [1.48-1.78] | 1.00 [0.96-1.04] |
| GraphQL (13)            | 1.76 [1.59-1.94] | 1.80 [1.68-1.93] | 1.02 [1.00-1.06] |
| throughput (18, 3 rnds) | 3.08 [2.90-3.27] | 3.17 [2.96-3.40] | 1.03 [1.02-1.05] |
| throughput (18, 5 rnds) | 3.08 [2.98-3.17] | 3.13 [3.02-3.24] | 1.02 [1.00-1.03] |

Writes at x64, rs / off (3 rounds; 5 rounds): create 1.15 [0.92-1.44]; 1.02 [0.99-1.06], update
scalar 1.08 [1.00-1.17]; 1.03 [0.93-1.15], REST POST 1.09 [1.03-1.16]; 1.03 [0.99-1.08], REST
PATCH 1.08 [0.92-1.27]; 1.08 [1.04-1.13]; at x8 update scalar 1.06 [1.04-1.08]. JS thread per
request, off -> rs (5 rounds): update x64 1747 -> 1682 µs, x8 2038 -> 1918; create x8 1680 ->
1574; REST PATCH x64 2430 -> 2184. Single requests wait on MongoDB and do not move. Typical and
complex, rs / off: typical 1.01 [0.99-1.02] (throughput 1.02 [1.00-1.04]), complex 1.00
[0.97-1.02]. Of the three scenarios whose interval lay below 1 (typical `findByID depth 2`, `find
limit 100`, complex `update in fr`), a 5-round rerun (`/tmp/bi-perf/recheck`) left complex `find
limit 100` at 0.97 [0.94-1.00], a read these changes do not reach.

- **Next levers** (update scalar x64):
  - The compile guard's sampled verification of Payload's authorship hooks (`setCreatedBy`): its
    arguments include the sanitized `collection`, so each verification snapshots and converts the
    whole collection config (7.8 ms per `fnIrEvaluate`), about 30 µs per write at 1 in 256 plus
    the snapshot copy. The fn-ir analysis already has per-parameter read tries (it uses them only
    for `req`): partial snapshots of the other destructured keys would make it about free.
  - The merge elision's remaining walks (95 µs): two whole-document walks per validated field.
  - Upstream's `promise()` bodies (182 µs), within which the validate options spread (26).
- **Verification** (final tree, my mongod with a 256M cache, `--jobs 2`):
  - fuse-hooked-writes (both goldens): default, `PAYLOAD_RS_FUSE_WRITES=shadow`,
    `PAYLOAD_RS_FUSE_HOOKED_WRITES=off`, `PAYLOAD_RS_FUSE_HOOKED_WRITES_STEP=upstream`, the three
    switches off, and `PAYLOAD_ENGINE=ts`: 2/2 each. core-hooks-before-change (all eight specs,
    the elision ones included): 8/8.
  - Glue / driver lane (+ writes) / HTTP lanes / fn-compile / switch / corpus: 33/33, 6/6, 19/19,
    47/47, 9/9, 49/49. Parity 503/503 in 3 of 3 runs. Lane suites: 202/202, with and without
    `--fuse shadow --fuse-writes shadow`. Default-path check: OK. tsc: no new errors.
  - MongoDB `--engine default`: 130/135 clean, the same five as WP-BF (test/cli by path, hmr,
    import-export, azure, gcs). With `--fuse shadow --fuse-writes shadow`: 130/135, the same
    five, 0 read and 0 write lane differences; the hooked lanes ran create 12, updateByID 35,
    deleteByID 3 times with 11 hooked steps compared.
  - SQLite `--fuse shadow`: 133/135 identical by repo-relative path (test/cli, create-payload-app),
    0 lane differences. PostgreSQL: 131/135 (test/cli by path, the three absent emulators).
  - Shadow: 8/8 files, 22,516 calls, 0 divergences. Packaging: OK.

WP-BL (2026-12-02), snapshots of what compiled functions read of every argument (MongoDB, 1k posts,
cores 16-31, `--warmup 40`, `/tmp/rs-heavy.sh` slots, mongod cache 2G for perf, against `7eb9289d`):

- **Landed** (FN_COMPILE_CONTRACT.md section 1, `argReads`):
  - The compiler's per-parameter read tries, which WP-AM used only for `req`, are reported for every
    argument (`Analysis::arg_reads`, `compile::arg_capture`): `true` for a whole-value use, the
    members read otherwise (`{}`: presence only), through destructuring, locals and static member
    chains. A parameter passed to a helper is a whole-value use.
  - `snapshotArgs` / `argsSnapshotText` copy only that part, so the call-site guard's sampled
    verification, `evaluateOnLane` and `evaluateCompiled` (the joins' predictions) no longer copy
    and convert unread arguments. A member left out makes the args object partial, and below a
    member a spec object is a partial snapshot of a plain object's own data properties. Reading
    anything outside the snapshot bails, so the analysis only decides how much is copied.
  - The fused writes' prepare request carries the union of its functions' `reqReads` (and a
    condition's `user` reads) instead of the whole captured `req` (`WritePlanResult.requestSpec`).
    The field-access requests already went through `evaluateOnLane` with WP-AM's `reqReads`.
  - `PAYLOAD_RS_FN_ARG_READS=off` copies every argument whole, as before (perf variant
    `rs-arg-reads-off`).
- **Where the snapshots cost** (per-function probe: every compiled config function's JS calls during
  40 creates and 40 updates, old and new snapshot plus `fnIrEvaluate` timed at the call, release
  addon, medians in µs). Typical has no compiled function called in JS on its writes; the others:

| function (shape)                 | guard check before | after   | lane text before | after   |
| -------------------------------- | ------------------ | ------- | ---------------- | ------- |
| `setCreatedBy` (hooks)           | 11,670             | 146     | 9,342            | 122     |
| `setCreatedBy` (complex)         | 25,814             | 177     | 20,298           | 150     |
| `setUpdatedBy` (hooks)           | 183                | 98      | 143              | 69      |
| `setUpdatedBy` (complex)         | 283                | 108     | 219              | 73      |
| the user validators (complex, 4) | 3.7-4.3            | 3.0-4.0 | 3.3-5.3          | 2.8-3.8 |

`setCreatedBy`'s cost was its `collection` argument (the sanitized config, copied and converted
whole only to be tested for presence); its snapshot alone went from 4,296 to 42 µs (hooks).
`setUpdatedBy` still captures the whole `req`, which it passes to a helper (`userToRelation`).

- **Proof:** the corpus evaluates every case on its reported part and on the whole snapshot (same
  value, or a bail on the part only where the whole snapshot bails too; the part's value equals JS)
  for every parameter, and checks the one-pass text against the two-step encoding for argument
  specs. New cases: `setCreatedBy`'s shape with a sanitized collection config (also one with an
  accessor, and class instances), deep `collection` / `field` / `data` paths, destructured,
  nested-destructured and non-destructured parameters, a local bound through destructuring,
  parameters passed whole to helpers, validator options. Spec mutants (each report with one read
  dropped, or a whole use made presence-only) must fail a case: none survives. Analysis mutants in
  `compile.rs` (a truthiness test recording nothing, a whole use recorded as presence, nested
  patterns not tracked, specs cut below the first level, destructured locals not tracked) each fail
  the corpus.
- **Measured** (`/tmp/bl-perf/all`, ts / `rs-arg-reads-off` / rs, 3 interleaved rounds, every
  surface; rs vs off, 95% interval over rounds):

| shape   | all              | local            | REST             | GraphQL          | throughput       |
| ------- | ---------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| hooks   | 0.99 [0.95-1.03] | 0.98 [0.93-1.03] | 1.00 [0.96-1.04] | 1.00 [0.91-1.09] | 1.02 [0.98-1.06] |
| typical | 1.01 [0.98-1.03] | 1.01 [0.99-1.03] | 1.00 [0.96-1.05] | 1.00 [0.99-1.01] | 1.00 [1.00-1.01] |
| complex | 1.00 [0.98-1.02] | 1.01 [0.98-1.04] | 1.00 [0.97-1.02] | 1.00 [0.97-1.03] | 1.00 [0.98-1.03] |

Hooks writes, rs vs off req/s and JS-thread µs per request off > rs: update scalar x64 1.06
[1.04-1.07], 1325 > 1247; create x64 1.09 [0.83-1.44], 1005 > 925; REST POST x64 1.04
[1.00-1.07], 1602 > 1567; REST PATCH x64 1.02 [1.01-1.04], 1768 > 1733; at x8 create 1325 > 1237,
update 1775 > 1693. Typical and complex writes do not move (their writes call no compiled
function with a large argument in JS). ts / rs throughput: hooks 3.72, typical 9.30, complex 9.23.
Scenarios whose interval lay below 1 (typical `count where` 0.87 [0.78-0.97], complex
`countVersions` 0.92 [0.85-0.99], three others at 0.95-0.99) are reads this change does not reach.

- **Not done:** the prepare's own argument objects (crates/payload-fuse-write `user_fn.rs`) still
  export whole `data` / `siblingData` / `originalDoc` for a compiled hook or validator that reads
  them. No function of the perf shapes reads them, so it was not measured. `setUpdatedBy`'s `req`
  (whole, through a helper) would need the helpers' reads followed across calls: about 0.3 µs per
  write at 1 in 256.
- **Verification** (final tree, mongod 27068, cache 256M, `--jobs 2`):
  - Glue / driver lane / HTTP lanes / fn-compile / switch / corpus: 33/33, 6/6, 19/19, 57/57, 9/9,
    49/49. Parity 503/503 in 3 of 3 runs. Lane suites 207/207, with and without
    `--fuse shadow --fuse-writes shadow`. Default-path check: OK. tsc: no new errors in src/.
  - MongoDB `--engine default`: 3330 / 164 / 422 (= baseline), 130/135 clean, the same five as WP-BI
    (test/cli by path, hmr, import-export, azure, gcs). With `--fuse shadow --fuse-writes shadow`:
    the same, 0 read lane differences, 0 fused-write differences (4,776 creates, 580 updateByID,
    355 deleteByID, 216 deleteMany, 17 updateGlobal; hooked lanes 12 creates, 35 updateByID, 3
    deleteByID, 11 hooked steps, 0 differences).
  - Shadow: 8/8 files, 22,519 calls, 0 divergences. SQLite `--fuse shadow`: 134/135 identical by
    repo-relative path (create-payload-app failed -> passed, as before; file-versioning timed out
    once under load and was identical on its rerun alone), 0 lane differences. PostgreSQL 131/135
    (test/cli by path, the three absent emulators). Packaging: OK.

WP-BK (2026-12-02), the GraphQL byte lane's relationship and upload fields (MongoDB, 1k posts,
cores 16-31, `--warmup 40`, runs in `/tmp/rs-heavy.sh` slots, on `7eb9289d`):

- **Landed** (FUSE_CONTRACT.md section 14, RUST_HTTP_LANES.md section 8;
  `PAYLOAD_RS_GRAPHQL_RELATIONS=off`, perf variant `rs-graphql-relations-off`):
  - packages/graphql: the relationship and upload resolvers (and a polymorphic field's union
    `resolveType`) register themselves in `payloadResolvers`; `byteLane.ts` plans them (`"r"`
    entries, `"u"` unions completed per member type, fragments on the union or a member) and
    coerces their arguments per request with graphql-js' `getArgumentValues`.
  - src/fuse/graphqlRelations.ts: the related collections (`relatedEntry` without
    `overrideAccess`, keys without `select`), the per-request key inputs (`draft`, the
    `fallbackLocale` arguments, their sanitized values) and the replay of the nested finds'
    request mutations on the dataloader's request (the root resolver's `isolateObjectProperty`
    target); hook in src/fuse/index.ts: `fusedGraphQLBytes` takes `relations`, appends the request
    parts and settles the body (about 15 lines); `noteAccessWhereBail` on its bails.
  - crates/payload-fuse `graphql.rs`: the response with a hole per relationship, a dataloader of
    the call, one batch per level run like `batchAndLoadDocs` (section 9's nested finds without
    population, `afterRead` with the sanitized fallback), hasMany in the order the loads settle
    (fresh keys of the batch in item order, then cache hits), polymorphic `{ relationTo, value }`.
  - Join fields of related collections: their access is not predicted in TS for these loads
    (`fusedJoinQuery({ predict: 'unused' })`, `JoinAccess.expected` optional in the core): the
    loads pass `joins: false`, the core evaluates the function where each nested find runs. A
    first measurement predicted it per request (about 150 µs of JS: complex `Post by id` x64 was
    0.87x of `off`); without the prediction it is 1.15x.
  - Found while proving it: the resolvers' keys read the root resolver's proxy, the nested finds
    change the proxy's target, so the keys never see the nested finds' `fallbackLocale`; and in
    shadow mode a replay would reach graphql-js' root read, so it is skipped there. Both have
    cases in the spec that fail without the fix.
- **Not served** (graphql-js runs, nothing observable before): related collections with hooks,
  uncompiled access (recorded user access), `defaultSort`, custom ID types (MongoDB), drafts read
  with `draft`, a load at another locale, a hasMany past the first level sharing a key new to its
  batch with another field (`graphql:rel:order`), a join field selected on the related type, a
  `relationTo` outside the union, ids of the wrong type, and section 13's exclusions.
- **Proof**: test/\_\_rs/graphql-lane, 13 tests (1 new: 30 requests through the lane, the fast
  path without it and upstream's path; status, headers and body equal; the recorded access calls
  equal; per request whether the lane served it): single and hasMany (duplicates, a deleted id,
  none), four levels, a cycle, a group's relationship, a global's, aliases, the same field twice,
  named and inline fragments, polymorphic single and hasMany with `__typename` and fragments on
  members and the union, read access as a where / denied / default (anonymous and authenticated)
  / denied in German, compiled field access, recorded access (bails), locales (the request's, an
  equal argument, another locale, `fallbackLocale: none` at the root and per field, through
  variables), uploads, drafts (`draft: true` and the root's `draft: true` read as `draft` by the
  loads), a related collection with a join field. All 13 pass on the default engine,
  `PAYLOAD_RS_GRAPHQL_BYTES=shadow` / `off`, `PAYLOAD_RS_FUSE=shadow` / `off` and
  `PAYLOAD_ENGINE=ts`. Mutants fail it: hasMany in item order, cache hits dropped, a missing
  document as its id, the union's first member for every value, the read access ignored, the
  nested finds' `afterRead` with the operation's fallback, the loads' `draft` without
  `req.query.draft`, the replay in shadow mode.
- **Upstream GraphQL files in shadow** (`PAYLOAD_RS_GRAPHQL_BYTES=shadow`, the 23 files that use
  GraphQL incl. test/graphql, collections-graphql, fields / select graphql-select, dataloader;
  test/relationships uses none): 22/23 clean (plugin-import-export: the absent emulator), 13
  requests served and compared, 0 divergences. Most of their queries stay ineligible for other
  reasons (several root fields 102, mutations 61, other root resolvers 25, join resolvers,
  blocks, rich text); relationship bails: `graphql:rel:draft` 2, `graphql:rel:unserved` 1.
- **Profiles** (inspector at 100 µs, `GraphQL Post by id` x64, µs of JS thread per request,
  `rs-graphql-relations-off` -> rs): typical 434 -> 347, complex 541 -> 462. Gone: graphql-js
  execution (56 / 123 µs), the dataloader's nested `payload.find` through the fused lane (38 / 56)
  and `findLocal`; added: `graphQLRelationsRequest` (21 / 31). Left on complex: the root read's
  MongoDB encoding (71).
- **Measured** (3 interleaved rounds of ts / rs / rs-graphql-relations-off in one perf run,
  `.rs-runs/perf/wpbk2`, ratio with the 95% interval over rounds; `rs-graphql-relations-off` is
  `7eb9289d`'s behaviour: relationship fields ineligible when the plan is built):

| scenario                       | typical rs / off | complex rs / off | typical ts / rs | complex ts / rs |
| ------------------------------ | ---------------- | ---------------- | --------------- | --------------- |
| GraphQL Post by id x8          | 1.22 [1.16-1.28] | 1.16 [1.11-1.22] | 4.99 (off 4.10) | 4.23 (off 3.64) |
| GraphQL Post by id x64         | 1.20 [1.10-1.32] | 1.15 [1.08-1.23] | 5.77 (off 4.80) | 4.84 (off 4.20) |
| query Posts with author        | 1.10 [1.08-1.11] | 1.10 [1.05-1.15] | 2.33 (off 2.13) | 2.40 (off 2.19) |
| query Post by id               | 1.02 [0.99-1.05] | 0.98 [0.92-1.05] | 2.30 (off 2.25) | 1.99 (off 2.02) |
| throughput geomean (4)         | 1.10 [1.06-1.14] | 1.08 [1.03-1.11] | 6.20 (off 5.62) | 6.36 (off 5.93) |
| GraphQL geomean (13 / 15)      | 1.00 [0.95-1.04] | 1.02 [1.00-1.03] | 2.21 (off 2.22) | 2.04 (off 2.01) |

The hooks shape is unchanged (rs / off throughput 1.00 [0.94-1.06], GraphQL 0.99 [0.97-1.02]):
its posts have read hooks, so the root read is not served. A single `Post by id` stays where it
was: its two reads are sequential either way, and the JS saved per request is about a tenth of
its latency.

- **Next lever**: the complex shape's root read encodes its MongoDB request for 71 µs of the 462
  (WP-BE's area); a single `Post by id` waits for two sequential reads, which only a combined
  read (the root and its relationships in one round trip) would shorten.
- **Verification** (final tree, my mongod with a 256M cache, `--jobs 2`, cores 16-31):
  - Glue / driver lane / HTTP lanes / fn-compile / switch / corpus: 33/33, 6/6, 19/19, 47/47,
    9/9, 49/49. Parity 503/503 in 3 of 3 runs. Lane suites (fuse-writes-lane, fuse-access,
    fuse-populate, fuse-globals, fuse-hooks, fuse-auth, fuse-hooked-writes, graphql-lane):
    208/208, with and without `--fuse shadow --fuse-writes shadow`. Default-path check: OK. tsc:
    only the known errors in src/.
  - MongoDB `--engine default`: 130/135 clean: test/cli (the worktree path), hmr and the absent
    emulators (import-export, azure, gcs); create-payload-app clean on its solo rerun; 10,153 fused
    read hits.
  - The same with `--fuse shadow --fuse-writes shadow`: 130/135, the same five, 0 lane
    differences.
  - SQLite `--engine default` and `--fuse shadow`: 133/135 identical by repo-relative path each
    (test/cli by the path, create-payload-app failed -> passed), 0 lane differences. PostgreSQL:
    131/135 clean (test/cli and the absent emulators).
  - Shadow 8/8 files, 22,519 calls, 0 divergences. Packaging: OK.

Remaining: making the engine faster than upstream (above); Postgres SQL engine; prebuilt addons for
the other platforms (needs the CI workflow to run); the upstream JS helpers the Rust core still
calls (`RUST_OPS_DESIGN.md` section 7).

Measured state (2026-12-01, `34b5a4ea`): the full perf matrix on MongoDB, shapes typical / complex /
hooks at 1k posts, 3 processes, `--warmup 40` (steady state: past guard sampling's first 32 calls
per compiled function, on both engines), cores 16-31 (`/tmp/rs-perf-r37`). Values are ts/rs
(geometric means).

| measure               | typical | complex | hooks |
| --------------------- | ------- | ------- | ----- |
| throughput, Local API | 12.3    | 11.1    | 3.1   |
| throughput, REST      | 8.0     | 6.9     | 2.5   |
| throughput, GraphQL   | 4.3     | 4.5     | 2.9   |

- Single requests, all 419 scenarios: 2.07 (Local API 1.76, REST 1.82, GraphQL 1.82). They wait on
  MongoDB round trips; the slowest are pbkdf2-bound auth (login, resetPassword ~1.0) and the
  operations still on the exact lane (unlock, forgotPassword, restoreGlobalVersion, jobs runByID,
  bulk updates and deletes of the hooks shape: 0.85-1.0).
- Throughput, all 54 scenarios: 5.71; the Local API of the typical and complex shapes is past 10x
  (up to 18.8x for scalar updates at x64).
- The hooks shape runs user JS hooks with side effects on every field, which both engines run in
  upstream's order (tick-exact): its throughput is bounded by that JS (WP-BF measures the bound).
- Open levers: the GraphQL execution path (WP-BG, a GraphQL byte lane), the per-read JS around the
  fused call (WP-BE), the hooks shape's non-hook JS (WP-BF).

Measured state (2026-12-02, `eaa186e5`), the same matrix and settings as above (`/tmp/rs-perf-r45`):

| throughput (ts/rs)   | typical      | complex      | hooks       |
| -------------------- | ------------ | ------------ | ----------- |
| Local API            | 12.4 (12.3)  | 12.2 (11.1)  | 4.2 (3.1)   |
| REST                 | 7.7 (8.0)    | 7.1 (6.9)    | 3.8 (2.5)   |
| GraphQL              | 5.4 (4.3)    | 5.5 (4.5)    | 3.2 (2.9)   |

(in parentheses: `34b5a4ea`). All 54 throughput scenarios: 6.58 (5.71); single requests, all 419
scenarios: 2.16 (2.07). Single requests still at or below 1.0: `unlock` (0.82-0.99),
`restoreGlobalVersion` (0.92), `forgotPassword` (0.97-1.00), the hooks shape's bulk update /
delete, duplicate and `updateGlobal` (0.96-1.03; all on the exact lane), and the pbkdf2-bound
login / resetPassword (1.00). Open levers: those (WP-BN), the hooks shape's page reads (WP-BO; WP-BF's
bound 9-11x, now 2.8-3.5x).

## Layout

```
Cargo.toml                 cargo workspace
crates/payload-engine      pure Rust engine (no Node dependency)
crates/payload-node        napi-rs bindings (cdylib → .node addon)
packages/engine-rs         TS glue: loads the addon, serializes the sanitized
                           config, JS function registry for callbacks
test/__rs                  port-specific verification suites
```

The TypeScript packages keep their public surface and delegate internals to
the addon. `PAYLOAD_ENGINE` selects the implementation while porting:

| value    | behaviour                                                       |
| -------- | --------------------------------------------------------------- |
| `ts`     | upstream TypeScript implementation (the reference)              |
| `rs`     | Rust implementation (the default: also selected when unset)     |
| `shadow` | run both, return TS result, record every divergence (diff mode) |

## Porting order

1. **SQL database engine** (`@payloadcms/drizzle` + `@payloadcms/db-sqlite`):
   raw schema building, where → SQL, read/write transforms, upsert, all
   adapter operations. Pure data in / data out, so it is verified with:
   - `test/__rs/schema.int.spec.ts`: Rust raw schema deep-equals the TS raw
     schema for every test config in `test/*/config.ts`.
   - `shadow` mode: every `payload.db.*` call in the whole int suite is run
     against both engines (separate database files) and results are diffed.
   - the upstream int suite run with `PAYLOAD_ENGINE=rs`.
2. **Query/field utilities** (sanitize/validate where, select, sort, default
   validators, field paths).
3. **Field traversals and operations** (beforeValidate/beforeChange/
   afterChange/afterRead, collection/global operations) calling back into JS
   for hooks and access functions.

## Integration contract (binding for all modules)

- **No in-band markers.** Internal values (raw SQL, raw constraints, distinct
  symbol, `$inc` expressions) are typed Rust values (enum variants), never
  JSON objects or magic strings that user data could forge. JSON encodings
  with `$`-keys exist only at the TS↔Rust serialization boundary
  (`serializeForEngine` format: `$fn`, `$ref`, `$undefined`, `$num`, `$obj`
  escape), and are decoded into typed values immediately.
- **One Rust type per shape.** `RowToInsert` lives in `payload-sql-write` and
  is consumed directly by `payload-sql-upsert`; the find crate's
  `QueryBuilder` is implemented on top of `payload-sql-query`; read/find/upsert
  share `RawSchema` from `payload-engine`. No module re-defines another's type.
- **One decoded config graph per adapter instance.** The engine decodes the
  serialized config once at init and keeps it (and the `RawSchema` built from
  it) alive for the adapter's lifetime; identity-keyed side tables
  (`block_table_name_index`) are only valid against that graph. Never
  re-decode the config per call.
- **One connection model.** All engine SQL runs on `payload-sqlite` worker
  connections (by `ConnId`), the same connections that back the TS
  `createClient` used by `payload.db.drizzle`, so ordering and transactions are
  shared. Calls must preserve libsql's observable ordering, including across
  a client connection and its transaction connections.
- **Process TZ.** Date handling must match V8 in the process time zone; tests
  record and set `TZ` explicitly.

## Verification

Upstream int tests are assertion based: they check selected properties, not
full outputs, so they cannot prove a 1:1 port alone. The port therefore adds
differential checks (exact deep equality against the TS reference) on top of
the upstream suite. Baseline results for the TS engine live in
`.rs-baseline/` (generated, git-ignored).

Run (Node 24, see `.nvmrc`):

Build requirements: Rust, cmake, libclang (`LIBCLANG_PATH`); MongoDB 8.2 replica set `rs0` on
:27018 (test/__rs/README-mongo.md), PostgreSQL 17 + PostGIS + pgvector on :5433
(test/__rs/pg-harness/README.md).

```sh
pnpm --filter @payloadcms/engine-rs build:native   # build the addon (debug; build:native:release)
pnpm build:core
pnpm test:int:sqlite <suite>                       # the default: Rust
PAYLOAD_ENGINE=ts pnpm test:int:sqlite <suite>     # upstream TS
PAYLOAD_ENGINE=shadow pnpm test:int:sqlite <suite>
# whole suite against a TS baseline (per test)
node test/__rs/mongo-harness/runSuites.mjs --engine ts --write-baseline .rs-baseline/mongodb-all.json
node test/__rs/mongo-harness/runSuites.mjs --engine default --rerun-failed --baseline .rs-baseline/mongodb-all.json
node test/__rs/mongo-harness/runSuites.mjs --shadow --candidate rs --baseline .rs-baseline/mongodb-all.json
```

## SQLite build: the `libsqlite3-sys` patch

Every SQLite connection of the port (`crates/payload-sqlite` and the engine crates'
`rusqlite` code, which run on the same handles) must behave like the reference runtime,
`@libsql/client@0.14.0` -> `libsql@0.4.7` -> libsql rev `20147731` (feature `encryption`), i.e.
the libSQL 3.45.1 amalgamation compiled through SQLite3 Multiple Ciphers 1.8.1. The root
`Cargo.toml` therefore has

```toml
[patch.crates-io]
libsqlite3-sys = { path = "crates/payload-sqlite/libsqlite3-sys" }
```

`crates/payload-sqlite/libsqlite3-sys` is a stand-in that keeps libsqlite3-sys 0.35's API
(`src/error.rs` copied verbatim, `SQLITE_STATIC` / `SQLITE_TRANSIENT`, two redeclared
auto-extension functions) on top of `libsql-ffi = "=0.4.1"` with `multiple-ciphers`, which
builds exactly that amalgamation.

What this means for maintenance:

- **It applies to the whole workspace, silently.** Every `rusqlite = { features = ["bundled"] }`
  (payload-sqlite, payload-sql-find, payload-sql-query, payload-sql-upsert) links libsql-ffi, not
  the SQLite that `bundled` normally builds. A new crate that depends on `rusqlite` or
  `libsqlite3-sys` gets it too. Do not add another SQLite (a second `links = "sqlite3"` crate
  fails to resolve).
- **Build requirements.** Every build, including the napi release builds for every target
  platform, needs `cmake` and libclang (bindgen 0.66, run by libsql-ffi's build script), plus a
  crates.io download of libsql-ffi 0.4.1 and bindgen. So far it has only been built and tested
  on macOS (arm64). Linux and Windows release targets, cross-compilation and CI images must be
  verified before shipping the addon.
- **Pinned versions.** The shim claims version `0.35.0` and mirrors 0.35's feature list with
  no-op features, because `rusqlite` 0.37 requires exactly that. Upgrading `rusqlite` (which
  moves to another libsqlite3-sys) will fail resolution or bind against mismatched declarations
  until the shim is updated: bump its version, re-copy `error.rs` from the new libsqlite3-sys,
  and add any API the new rusqlite uses. Changing the reference (`@libsql/client` / `libsql`
  version) means moving `libsql-ffi` to the version that libsql revision uses, and checking its
  cmake options against the reference build.
- **Verification after any change.** `cargo test -p payload-sqlite` (includes a test that the
  reference build is linked: `sqlite_version()`, the libSQL source id and
  `sqlite3mc_version()`), and the differential suite against `@libsql/client`
  (`test/__rs/sqlite/client.int.spec.ts`: compile options, function and module lists, extension
  functions, encryption). `PRAGMA compile_options` differs from the reference only in its
  `COMPILER=` entry.

## Packaging

The Rust engine is the default. A Payload project gets it by installing these packages instead of
upstream's (same names, versions and public TS API); nothing else changes.

### Engine selection

`packages/payload/src/utilities/engineSelection.ts` (exported from `payload/internal`) is the one
rule every dispatch site uses (payload's operations / field hooks / validators, richtext-lexical's
hooks, db-sqlite, db-mongodb; `withPayload` inlines the same rule):

| `PAYLOAD_ENGINE` | database adapters (sqlite, mongodb) | core (operations, hooks, validators) |
| ---------------- | ----------------------------------- | ------------------------------------ |
| unset (default)  | Rust                                | Rust                                 |
| `rs`             | Rust                                | Rust                                 |
| `ts`             | upstream TS                         | upstream TS                          |
| `shadow`         | sqlite differential mode            | upstream TS                          |

`PAYLOAD_CORE_ENGINE=rs|ts` overrides the core's selection (`PAYLOAD_OPS_GLOBAL_ENGINE` the global /
auth operations'). Outside Node.js (the browser bundle of `fields/validations.ts`, edge runtimes) the
default is `ts`: there is no addon to load. db-postgres has no Rust SQL engine yet: with the default it
runs upstream's adapter under the Rust core.

Every harness reference in `test/__rs` sets `PAYLOAD_ENGINE=ts` explicitly (unset is Rust); the
differential specs that build their reference through the public factories fail unless it is set
(`test/__rs/requireTsEngine.ts`). The runners take `--engine ts|rs|default` (`default`: the flag
unset, checked like `rs`).

### How engine-rs is loaded

- `@payloadcms/engine-rs` is a regular dependency of payload, db-sqlite, db-mongodb and
  richtext-lexical (`test/__rs/default-path/check.mjs` requires exactly that set, and that no package
  has it as a peer / optional / dev dependency).
- No package imports it statically: every dispatch site loads it, when the selection is Rust, by a
  runtime `import()` of a computed specifier carrying `/* @vite-ignore */ /* webpackIgnore: true */`,
  so bundlers neither trace nor bundle it or its addon, and `PAYLOAD_ENGINE=ts` evaluates nothing of
  it. Resolution is package-local (`createRequire(<package.json>).resolve(...)`): from where the
  dispatching package is installed, located from `import.meta.url` only when the nearest package.json
  above it is that package's, otherwise in `node_modules` from the working directory up (bundled
  Next.js chunks).
- The addon is located and loaded in exactly one place, `packages/engine-rs/addon.cjs` (plain
  CommonJS, the same file from src, dist and payload's synchronous `require` in
  `fields/validations.ts` through `@payloadcms/engine-rs/addon`), so a process has one addon instance:
  1. `PAYLOAD_ENGINE_ADDON` (a path, relative to the working directory); core bindings honour
     `PAYLOAD_CORE_RUNTIME_ADDON` first (standalone crate builds, mutants);
  2. `payload-engine.node` next to `addon.cjs` (a local `build:native`);
  3. `@payloadcms/engine-rs-<platform>` (napi-rs suffixes: `linux-x64-gnu`, `linux-arm64-gnu`,
     `linux-x64-musl`, `linux-arm64-musl`, `darwin-arm64`, `darwin-x64`, `win32-x64-msvc`), an
     optional dependency of the published engine-rs selected by npm's `os` / `cpu` / `libc`.
     An unsupported platform throws at the first Rust call with the platform package name and the
     `PAYLOAD_ENGINE=ts` escape hatch.
- `config.db.init` is synchronous and the engine module asynchronous: once the module has loaded,
  the adapter object's `init` is exactly `withRustEngine(obj).init` / `withRustMongoEngine(obj).init`;
  before that, the built adapter's `init` installs the engine when payload awaits it (before
  `connect` and any data method); a consumer wrapper of `init` is kept
  (`test/__rs/default-path/switch.int.spec.ts`).
- `withPayload` (packages/next) keeps the server-only Payload packages external in production too
  unless `PAYLOAD_ENGINE=ts`, so the engine (loaded by Node) shares payload's / drizzle's module
  instances with the app.
- engine-rs has no dependency on a workspace package: `payload` is a peer, `@payloadcms/drizzle`
  (sqlite only), `@payloadcms/db-mongodb` (mongodb only) and `@libsql/client` optional peers, `jose`
  its only dependency. pnpm reports the cyclic workspace peer db-mongodb <-> engine-rs as a warning.
- It is in the releaser's publish list (`tools/releaser/src/lib/publishList.ts`, before payload), so
  every local-tarball flow (`pnpm script:pack`, test/create-payload-app, `test/setupProd.ts`) packs it.

### engine-rs in an install

- `pnpm --filter @payloadcms/engine-rs build` (`scripts/buildDist.mjs`; also `prepack`, so
  `pnpm pack` runs it) compiles `src` to `dist`. In the monorepo the glue imports payload and
  drizzle internals by relative path into their `src`; the build rewrites each to the same compiled
  file of the installed peer, reached as a sibling package (`<up>/../../payload/dist/<p>.js`,
  `<up>/../drizzle/dist/<p>.js`, `<up>/../db-mongodb/dist/<p>.js`). Node resolves that to the real
  path payload's own imports load, so error classes, symbols and module state are shared, without
  `./internal/*` exports. payload's `jose` file becomes `jose/jwt/decode` (same pinned version), a
  `<package>/package.json` URL becomes `import.meta.resolve('<name>')`. Any other escape fails the
  build.
- The tarball ships `addon.cjs`, `dist/` and (from a plain `pnpm pack`) the local
  `payload-engine.node`, no `src/`; `publishConfig` points `main` / `exports` at `dist`; no `types`.
  The addon is built by `build:native` (honours `CARGO_TARGET_DIR`; `build:native:release` for an
  optimized build), not by `build`; `build` (and so `pack`) **fails** when the addon is missing,
  older than any Rust input (`crates/**` .rs / .toml / .c / .h / .js helpers, `Cargo.toml`,
  `Cargo.lock`), or lacks an export the glue calls. `--allow-stale-addon` only warns (glue-only
  iteration; never for a pack).
- Addon API check: `src/native.ts` `engineAddonExports` lists every addon export some engine-rs
  loader (or payload's `validations.ts`) calls; `assertEngineAddon` (run by `getNativeEngine()`
  and by buildDist on the emitted dist) throws "does not match @payloadcms/engine-rs: it lacks
  ..." for an addon built from an older tree. Each binding additionally checks its own
  `apiVersion`; the live MongoDB glue requires every `mongoLive*Binding` (no stage-1 fallback).

### Release (prebuilt addons)

- `.github/workflows/engine-rs-prebuild.yml`: builds `cargo build -p payload-node --release`
  natively per platform (linux x64 / arm64 gnu on ubuntu-22.04, x64 / arm64 musl in
  `node:24-alpine`, darwin arm64 / x64, win32 x64), smoke-loads each addon, then packs every
  tarball with the release packer. Publishing is not part of it.
- `node packages/engine-rs/scripts/release/packRelease.mjs --addons <dir> [--out dir]
  [--packages a,b]` (`<dir>/<platform>/payload-engine.node`): one `@payloadcms/engine-rs-<platform>`
  tarball per addon (`os` / `cpu` / `libc`, the addon only), engine-rs packed with its addon
  removed and the platform packages as exact-version `optionalDependencies`, and every package of
  the publish list as `pnpm pack` produces it; `release.json` lists them.
- Requirements for every build: Rust (edition 2024), cmake and libclang (libsql-ffi's build script,
  see the libsqlite3-sys section).

### Verification

- `node test/__rs/packaging/run.mjs [--addon file] [--keep]`: packs translations, payload,
  drizzle, db-sqlite, db-mongodb, ui and richtext-lexical with `pnpm pack`, and engine-rs plus this
  platform's package with the release packer (`--addon`: the addon the platform package ships), and
  installs them into an app under `.rs-runs/packaging/work` that depends on payload, the adapters and
  richtext-lexical only (engine-rs arrives as their dependency, the addon as its optional
  dependency; modules resolved from the monorepo are failures). Every dispatching package must
  resolve one engine-rs copy, which must resolve the platform package. The scenario runs twice per
  database with `PAYLOAD_ENGINE=ts` (references: nothing of engine-rs may resolve, no stats), twice
  with the flag unset and once with `PAYLOAD_ENGINE=rs` (candidates: equal to every reference, the
  engine-rs dist entries of the adapter and the platform package's addon resolved, Rust calls in
  every part). A second app without db-mongodb runs the sqlite scenario with the flag unset and
  must load no MongoDB module.
- `node test/__rs/packaging/nextDev.mjs [--database sqlite|mongodb] [--prod]` (after `run.mjs
  --keep`): the same install under `next dev` (Turbopack), or `next build` + `next start` with
  `--prod`: two runs with `PAYLOAD_ENGINE=ts`, one unset; outputs compared, Rust calls required
  (including `afterReadTraverseFields` forwarded by the bundled richtext-lexical), no engine-rs
  code or `.node` file in `.next`, and every Rust run must see one payload instance.
- test/create-payload-app (upstream suite): packs the publish list (engine-rs included) and installs
  it into fresh Next.js / TanStack projects, which then build.
- `node test/__rs/default-path/check.mjs --upstream ec35164` and `--self-test` (see above);
  `node test/__rs/packaging/lockfileCheck.mjs [--self-test]`.

### Not covered yet

- The prebuild workflow has not run (it needs a push); only linux-x64-gnu has been built and
  verified (this machine). macOS arm64 was verified for the debug addon before the default flip.
- npm / yarn layouts have not been run (pnpm only).
- A consumer that replaces the adapter's `init` without calling the previous one, before the
  engine module has loaded, gets the upstream adapter (the engine is installed through that
  function); once loaded, `init` is synchronous and this cannot happen.
