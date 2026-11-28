# Proposal: two database-side levers for MongoDB writes (WP-AG)

Status: **both approved (owner decisions D11 and D12, RUST_PERF_PLAN.md §0) and on by default
since WP-AI (2026-11-28).** The switches below now turn them off. Lever 1's post-commit gap is
closed: a result read that bails after the commit runs upstream's result path on the committed
documents (FUSED_WRITES.md section 13, "The result read beside the commit"). Lever 2's index is
created at connect (src/mongo-driver/versionsIndex.ts): MongoDB builds it without blocking the
collection, connect waits for it at most 10 s and then lets it finish in the background, and a
failure is logged at debug level without failing init. Connect waits because a transaction that
writes a collection while its index build commits fails with MongoDB's "catalog changes" error;
a build that did not wait hit that in test/__rs/mongo-driver/lane.int.spec.ts. Once the index
exists, `createIndexes` is a no-op. The rest of this document is WP-AG's prototype and
measurement as written then (switches `=on`, off by default).

| lever                                                                         | switch (off)                              | perf engine variant     |
| ----------------------------------------------------------------------------- | ----------------------------------------- | ----------------------- |
| 1. result read (population) outside the transaction, beside the commit        | `PAYLOAD_RS_FUSE_WRITES_OVERLAP_READ=off` | `rs-overlap-read-off`   |
| 2. `{ parent: 1, updatedAt: -1, createdAt: -1 }` on every versions collection | `PAYLOAD_RS_MONGO_VERSIONS_INDEX=off`     | `rs-versions-index-off` |

Both off: `rs-levers-off`.

## Bottom line

- **Lever 1 is worth building, but not as prototyped.** It makes typical-shape fused writes
  1.1-1.3x faster (Local update, partial update and create; REST partial update; +8% throughput).
  That moves ts/rs for Local update from 2.1x to 2.5x and for partial update from 1.8x to 2.3x.
  However, a result read that bails _after_ the commit can no longer be rerun on the exact lane.
  Such bails are common:
  - D5's guard-mode verification bails by design. That happened 26 times in one perf run, and
    twice the write returned a 500.
  - Data-dependent bails (`value:undefined`) broke 37 upstream tests in `test/fields` and
    `test/relationships`.

  A correct version needs a post-commit exact `afterRead` ("Lever 1: what a production version
  needs"). Decision needed: whether the observable change under concurrency (below) is
  acceptable.

- **Lever 2 is only worth it for collections with many versions per document.** The gain is
  1.35x [1.20-1.53] on a Rust updateByID at 1000 versions per document and 1.06x [1.01-1.11] at 100. TS gains 1.20x at 1000 versions. At 10 versions, and on the perf suite (whose documents hold
  few versions), it is within noise. The cost: about 2% of data size, 110-120 ms to build, and no
  measurable write overhead. No other versions query shape got slower. It is a database tuning
  lever that helps TS the same way, not an engine speedup.
- **Lever 3**: nothing else found with a large gain (see "Other DB-side candidates").

## Method

- Release addon, mongod 8.2 rs0 on :27058 (`maxNumActiveUserIndexBuilds` 64). Every client and
  bench was pinned to CPUs 16-31. The machine's mongods share one encrypted disk, so commit
  (journal) latency varies from round to round.
- **Perf suite** (test/__rs/perf, packed install verified file by file, MongoDB, 1k posts,
  `--processes 4`, `--cpus 16-31`, interleaved per scenario, shuffled order). Categories were
  create, update, partial-update, delete and throughput (run B also had versions), filtered to
  writes with `--scenarios`.
  - Run A: `ts`, `rs`, `rs-overlap-read`.
  - Run B: the four engines `ts`, `rs`, `rs-overlap-read` and `rs-versions-index`, after the
    unserved-path fix (below).
  - Ratios: per round, the geometric mean over a category's scenarios of base median / variant
    median (throughput: variant req/s / base req/s). Then the geometric mean over the rounds with a
    95% t interval. Above 1 means the variant is faster. The analysis script is
    `.rs-runs/wpag/analyze.mjs` (uncommitted).
  - Run B was noisier than run A. Its third round was slow for every Rust variant, and ts/rs itself
    spreads from 1.0x to 2.6x per round.
- **Driver micro-bench** (Node driver, `.rs-runs/wpag/versionsBench.mjs`, uncommitted):
  - Collections are copies of the same versions collection with Payload's own indexes (`parent`,
    `createdAt`, `updatedAt`, `latest`, two `version.*`): 50 documents × N versions, about 2 KB per
    version.
  - Variants: no extra index, `{ parent, updatedAt }` and `{ parent, updatedAt, createdAt }`.
  - The variants are interleaved per iteration, 300-600 iterations after 30 warm-up.
- **End-to-end** (`.rs-runs/wpag/e2eVersions.mjs` in the perf app, uncommitted):
  - Copies of the perf suite's typical `posts` with `versions: { maxPerDoc: N }`, 20 documents
    each holding N versions (steady state checked after the run).
  - Without the index (`v<N>`) and with it (`x<N>`), in one process, alternating per call.
  - 300 `payload.update` calls each (depth 2). Four processes per engine (`PAYLOAD_ENGINE` unset /
    `ts`).
  - Rust ran fused (`updateByID` hits, 0 bails).

## Lever 1: the result read beside the commit

### What the prototype does

Today a fused write runs its statements, then its result read (`afterRead` and population finds)
inside the Rust-owned transaction, then the commit
(crates/payload-fuse-write `read_then_finish`). With the switch:

- The result read is spawned on the driver runtime **without a session**, and the commit is sent at
  the same time (crates/payload-fuse-mongo `Overlap`, `Gate`).
- Nested reads of a collection the write changed wait for the commit's outcome, then read without a
  session. Those collections are the document's own collection, its versions, the locks and the
  preferences. Every aggregation waits too, since join stages may read a changed collection. If the
  commit fails, the read stops.
- Outcome rules:
  - **A failed commit returns the commit's error** (`!!`, upstream's error path), whatever the read
    did. No partially populated success is ever returned.
  - A read that succeeded and a commit that succeeded give the result.
  - A read that bailed while the commit succeeded cannot go to the exact lane: the write is already
    committed. The read runs once more, without a session. If it bails again, the prototype throws.
    That is the gap described below.
- In the write lane-shadow (`--fuse-writes shadow`), the read runs outside the transaction beside
  the shadow's state reads. Gated reads run in the transaction before the abort, so the lane-shadow
  compares the out-of-transaction read with the exact lane.
- **The unserved-path check moves earlier.** Before the commit, the result documents are checked for
  values at relationships to collections the read does not serve. updateByID already checked its
  stored document. update-many never did; with the switch its entries now carry the paths
  (src/fuse-write/mongo.ts `prepareBulk`).

Proof that it runs (mongod profiler, one typical `payload.update`, depth 2):

| statement                                           | switch off                                                          | switch on      |
| --------------------------------------------------- | ------------------------------------------------------------------- | -------------- |
| `posts` find, findAndModify, `_posts_versions` find | txn 4                                                               | txn 4          |
| `bulkWrite` (lock delete, version insert)           | in the transaction (its per-op profile entries carry no txn number) | same           |
| `authors` find, `categories` find (population)      | **txn 4**                                                           | **no session** |

### Measured gain

Run A (`rs` / `rs-overlap-read`, typical, 1k posts, 4 rounds):

| surface    | create           | update           | partial-update   | delete           |
| ---------- | ---------------- | ---------------- | ---------------- | ---------------- |
| local      | 1.21 [1.12-1.30] | 1.20 [1.08-1.33] | 1.26 [1.17-1.36] | 1.03 [0.77-1.37] |
| rest       | 1.06 [0.90-1.25] | 1.18 [0.78-1.79] | 1.31 [1.22-1.40] | 1.14 [0.97-1.35] |
| graphql    | 1.13 [1.00-1.28] | -                | 1.03 [0.91-1.17] | 0.96 [0.45-2.06] |
| throughput | 1.08 [1.06-1.10] |                  |                  |                  |

Run B (same, noisier):

| surface    | create           | update           | partial-update   | delete           |
| ---------- | ---------------- | ---------------- | ---------------- | ---------------- |
| local      | 1.15 [1.00-1.33] | 1.11 [0.92-1.34] | 1.14 [1.03-1.26] | 1.14 [0.93-1.40] |
| rest       | 1.06 [0.98-1.16] | 1.24 [0.94-1.65] | 1.00 [0.83-1.20] | 1.13 [0.98-1.30] |
| graphql    | 1.10 [0.68-1.77] | -                | 1.06 [0.83-1.34] | 1.00 [0.82-1.22] |
| throughput | 1.08 [1.05-1.11] |                  |                  |                  |

Complex shape (its writes are mostly not fused, so it is the control): run A 0.96-1.14, every
interval includes 1. In run B, complex local delete is 1.13 [1.02-1.25] and REST delete 1.09
[1.04-1.14] (its fused deleteByID). Throughput is 1.00.

Per scenario, run A, typical (latencies are rs → rs-overlap-read medians):

- Local:
  - `create`: 5.45 → 3.87 ms, 1.45 [1.29-1.64]
  - `create depth 1`: 1.35 [1.08-1.69]
  - `update by id (whole document)`: 7.35 → 5.59 ms, 1.27 [1.09-1.49]
  - `update array (replace rows)`: 1.36
  - `update hasMany relationship`: 1.37
  - `update many (10 by where)`: 21.3 → 17.7 ms, 1.16 [1.09-1.23]
- REST:
  - `PATCH /posts/:id (one field)`: 8.58 → 6.59 ms, 1.31 [1.22-1.40]
- Throughput:
  - `create x8` +30% [26-34]
  - `update scalar field x8` +41% [18-68]
  - REST PATCH x8 +12%
  - every x64 level 0.97-1.05. At 64 callers the server is the bottleneck, and overlapping a
    request's own statements does not add capacity.
- Unchanged:
  - `create (title only)`: no relationship, so nothing to overlap.
  - `duplicate`, REST bulk delete: not fused, or no population.

ts/rs (upstream TS / Rust) on typical, without → with the switch:

| run | local update | local partial-update | local create | local delete | REST partial-update | REST update | throughput |
| --- | ------------ | -------------------- | ------------ | ------------ | ------------------- | ----------- | ---------- |
| A   | 2.09 → 2.50  | 1.81 → 2.28          | 1.40 → 1.70  | 1.24 → 1.27  | 1.53 → 2.00         | 1.33 → 2.04 | 8.6 → 9.3  |
| B   | 2.30 → 2.55  | 2.01 → 2.29          | 1.71 → 1.96  | 1.49 → 1.69  | 2.01 → 2.01         | 1.29 → 1.95 | 8.4 → 9.1  |

The saving is about the time of the population finds, 0.5-1.7 ms at depth 2 (an `authors` and a
`categories` find). The commit (1-1.4 ms) now hides them instead of following them. Writes with
nothing to populate gain nothing.

### What becomes observable

**Under concurrency the populated documents come from a newer state.** Today every populated
document comes from the transaction's snapshot. That snapshot is taken at the write's first
statement, so it shows the related documents as they were at the start of the write. With the
switch, they are the latest committed state on the primary when each population find runs, during
the commit, with the read concern of a session-less read (`local`, the client default). Concretely:

- If another client changes or deletes a related document (an author, a category) between the
  write's first statement and its population find, upstream returns the old author or category.
  The switch returns the new one, or the bare id when it was deleted.
- If a related document is created by another client in that window and referenced by this write's
  data, upstream returns the bare id and the switch returns it populated.
- The written document itself is unaffected: it is in memory. So are reads of collections the
  write changed (the gate makes them wait for the commit). Those reads also see what other writers
  committed in the meantime.
- Each population find is its own read, so two finds of one result can see different moments: an
  author from before a concurrent commit and a category from after it. Upstream's snapshot makes
  them consistent with each other.
- With `local` read concern, a population find can see another client's write that was
  acknowledged but not yet majority-committed. That write can be rolled back on a failover. A
  production version should send the transaction's read concern (`majority` if configured) on these
  reads.
- Without concurrent writers the result is byte-identical. The write lane-shadow on the lane suites
  shows that: 101/101 tests, 0 differences.
- One more connection per write is in use during the commit. The pool default is 100, and x64
  throughput did not move.

Errors keep upstream's semantics in the prototype: a commit error wins, so a failed commit never
returns a populated result.

### Why the prototype is not shippable: reads that bail after the commit

A fused result read bails by design whenever a compiled user function needs JS verification
(D5 guard mode). That happens on the first 32 calls of each function, and every 256th call after
(`payload-fn-ir` `guard::lane_should_verify`, reasons `access:field:verify` and
`populate:access:verify`). Today that bail aborts the transaction, and the exact lane runs the call
with the real JS function.

With the switch the commit has already happened, so:

- A **sampled** verification bail retries successfully (the lane count was reset). Verification
  then never runs for that sample. It is lost, and the function is verified at its next JS call.
- A **warm-up** verification bail bails again: only the exact lane's JS call counts a verification,
  so the function never leaves warm-up. The prototype throws. In run B this was `PATCH /posts?where`
  over REST. That is a 500 in 2 of 4 rounds, for compiled read access of the populated collections.

Counted in run B: 24 reads bailed once and were retried, all verification bails (6 field access,
18 population access). 2 bailed twice and threw.

**Data-dependent bails happen after the commit too.** A result read also bails on values it cannot
carry (`value:undefined`: an `undefined` in the populated or stored data). Upstream's tests hit
this often (next section): 28 writes bailed twice with `value:undefined`. Each became a thrown
error after a committed write.

### What a production version needs

Both of these, plus forwarding the transaction's read concern:

1. **Decide before the commit** (for verification bails). The dispatcher knows the compiled functions the result read can
   call: its field read access, and the populated collections' read access. If any of them is in
   warm-up or due for a sample, it uses today's in-transaction read for that call. A small race
   remains, where another call samples the same function in between; the post-commit retry already
   absorbs it, because the lane count was reset. This keeps the gain in steady state. Each function
   still costs its 32 warm-up calls on the slow path.
2. **A post-commit exact afterRead.** On "committed, result read bailed", JS runs upstream's own
   `afterRead`, with population and Payload's own `afterChange` field hooks, on the committed
   document in the operation's `req`. It never reruns the write. This also covers data and driver
   bails, which (1) cannot predict. It is more code, and its own lane-shadow must prove it equal.

(2) is required: `value:undefined` and other data bails cannot be predicted before the read.
(1) keeps D5's verification from going through (2) on every warm-up call. Estimated effort is
medium: (2) is a new JS path, with its own lane-shadow, from the committed document to upstream's
`afterRead` and `afterChange` field traversal. Recommended only if the owner accepts the concurrency
semantics above.

## Lever 2: a versions index for `enforceMaxVersions`

Each update of a versioned collection runs these statements in TS and in Rust:

- `enforceMaxVersions`' find: `{ parent }`, sort `{ updatedAt: -1, createdAt: -1 }` (the
  `-updatedAt` sort plus db-mongodb's `-createdAt` fallback), `skip: maxPerDoc`, `limit: 1`.
- Its `deleteVersions`: `parent` plus `updatedAt <= x`.
- With drafts, also `getLatestCollectionVersion`'s find: `{ parent, latest: true }`, same sort,
  `limit: 1`.

Payload only creates the single-field indexes `parent`, `updatedAt`, `createdAt` and `latest`. The
switch makes our connect create the compound index on every versions collection
(src/mongo-driver/versionsIndex.ts, named `payload_aux_parent_updatedAt_createdAt`). Payload 4
turns versions on by default (`maxPerDoc: 100`), so every collection that does not opt out has a
versions collection and runs the max-versions find on each update.

### Plans (explain, 50 documents × N versions)

| statement   | no extra index                                  | `{ parent, updatedAt }`       | `{ parent, updatedAt, createdAt }`    |
| ----------- | ----------------------------------------------- | ----------------------------- | ------------------------------------- |
| max find    | `parent` IXSCAN, FETCH N docs, SORT, SKIP       | **not chosen** (same as none) | IXSCAN N keys, SKIP, FETCH **0 docs** |
| latest find | `latest` IXSCAN, FETCH one doc per parent, SORT | not chosen                    | IXSCAN **1 key**, FETCH 1             |

`createdAt` is needed: without it the index cannot provide the full sort and the planner keeps
`parent` plus an in-memory sort. Without the index, the latest find's cost grows with the number of
_documents_ in the collection (one `latest` version each), not with N.

### Gain

Driver statements, medians (ms), none → `{ parent, updatedAt, createdAt }`:

| versions per document | max find           | latest find (drafts) | version part of an update in a txn (insert, max find, delete, commit) |
| --------------------- | ------------------ | -------------------- | --------------------------------------------------------------------- |
| 10                    | 0.37 → 0.31        | 0.37 → 0.32          | 2.22 → 2.14 (1.04x)                                                   |
| 100                   | 0.89 → 0.59        | 1.50 → 0.56          | 4.05 → 3.59 (1.13x)                                                   |
| 1000                  | 2.73 → 0.84 (3.3x) | 2.08 → 0.47 (4.4x)   | 6.65 → 3.23 (**2.06x**)                                               |

End-to-end `payload.update` (depth 2, typical fields, non-drafts), ratio without / with the index,
geometric mean of 4 processes, [95% t interval]:

| versions per document | rs                   | ts                   | rs medians (ms), without → with |
| --------------------- | -------------------- | -------------------- | ------------------------------- |
| 10                    | 1.02 [1.00-1.05]     | 1.00 [1.00-1.01]     | 4.1-7.9 → 3.9-7.8               |
| 100                   | 1.06 [1.01-1.11]     | 1.02 [0.96-1.08]     | 5.3-7.3 → 4.9-6.7               |
| 1000                  | **1.35 [1.20-1.53]** | **1.20 [1.18-1.22]** | 7.0-10.4 → 5.0-7.7              |

The saving in ms is the same for both engines: about 2 ms at 1000 versions. The ratio is larger
for Rust because its update is shorter. With drafts the latest find adds about 1 ms more at 100
and 1000 versions. That was measured on the driver only, since draft saves run on the exact lane.

Perf suite, run B (`rs` / `rs-versions-index`): every category 0.88-1.16 with intervals including
1, on typical and complex, including the versions category. The suite's documents hold only a few
versions (seed: 1; complex `maxPerDoc: 10`), so this is the expected null result, and it doubles
as the write-cost check below.

### Cost

| cost                              | 1k versions                                         | 10k versions                                            |
| --------------------------------- | --------------------------------------------------- | ------------------------------------------------------- |
| storage                           | 4 KB reported (below WiredTiger's first checkpoint) | 414 KB: 2.0% of data (21.1 MB), +19% of the index total |
| build on a populated collection   | 110-113 ms                                          | 117-123 ms (the fixed cost dominates)                   |
| `insertOne` w:majority, p50 / p90 | 1.25 → 1.31 / 2.08 → 2.18 ms (noise)                | 1.32 → 1.21 / 2.24 → 2.15 ms (noise)                    |
| `insertMany` 1000 versions        | 33-41 → 38-44 ms                                    | 37 → 33-39 ms                                           |

The perf suite's create, update and delete categories with the index are 0.92-1.04 (intervals
include 1). That is one more B-tree insert per version insert, hidden in the noise of a 3-10 ms
write.

**Other query shapes on a versions collection** (explain and 200 timed runs, 50 × 100 versions):

| shape                                            | without                            | with                             |
| ------------------------------------------------ | ---------------------------------- | -------------------------------- |
| queryDrafts default (`latest`, `-createdAt`, 10) | `latest_1`, SORT, 1.12 ms          | same plan, 1.22 ms (noise)       |
| queryDrafts with a `version.title` filter        | `latest_1`, SORT, 0.95 ms          | same, 0.93 ms                    |
| findVersions of a parent (`-updatedAt`, 10)      | `parent_1` 100 docs, SORT, 0.92 ms | new index, 10 docs, 0.64 ms      |
| versions of a parent, `latest: false`            | `parent_1`, SORT, 0.92 ms          | new index, 11 docs, 0.68 ms      |
| findVersions of all (`-updatedAt`, 10)           | COLLSCAN + SORT, 4.7 ms            | same (the index needs `parent`)  |
| `parent $in` of five (bulk deleteVersions), sort | `parent_1`, SORT, 10.0 ms          | new index, SORT, 10.4 ms (noise) |

No shape became slower, unlike D10's indexes: every shape that can use this index has `parent` as
its leading equality.

### What becomes observable

- The index shows up in `listIndexes`, `collStats`, `Model.diffIndexes()`, Compass and Atlas.
- mongoose `syncIndexes()` drops it, because it is not in the schema. The switch recreates it at
  the next connect.
- No result changes. The index only changes plans, and for these shapes the sort is fully
  determined, as `-createdAt` is the tie-breaker either way.

### Proposal

If approved, create `{ parent: 1, updatedAt: -1, createdAt: -1 }` on every versions collection
from our own connect, named in our own namespace (`payload_aux_*`). Possibly only above a
`maxPerDoc` (or observed version count) of about 100, since below that it buys nothing
measurable. The same index belongs upstream in db-mongodb's version schema
(`buildVersionCompoundIndexes`): there it helps TS by the same milliseconds. As with D10 it is
database tuning, not an engine speedup.

## Other DB-side candidates looked at

- **Locks**: `payload-locked-documents` indexes `document` as a whole (a Mixed path), so
  checkDocumentLockStatus' `document.relationTo` / `document.value` find and delete scan the
  collection. They are free while the collection is empty (the perf suite) and grow with open
  edit locks. Not measured as a lever. A `{ 'document.value': 1 }` index would matter only with
  many concurrent editors.
- **findGlobalVersions / an all-parents versions list**: the sort `{ updatedAt: -1, createdAt: -1 }`
  without a filter has no index that provides both keys (COLLSCAN plus SORT, 4.7 ms at 5k
  versions). The admin's all-versions list and globals' `enforceMaxVersions` (over a global's
  versions, few documents) would gain from `{ updatedAt: -1, createdAt: -1 }`. That is small for
  the write path, so it was not pursued.
- **The commit** (1-1.4 ms) is the journal sync of a `majority` commit on this disk. Lowering it
  means changing write concern or server configuration, which is the user's durability choice.
  Out of scope.

## Which upstream tests notice

Targeted MongoDB harness (`runSuites.mjs --engine default --rerun-failed`, against
`.rs-baseline/mongodb-all.json`; test/versions, relationships, joins, fields, hooks: 10 files),
with one switch on:

| switch                                   | result                                                                                                                                                                  |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PAYLOAD_RS_MONGO_VERSIONS_INDEX=on`     | **10/10 files clean**, 598 passed / 0 failed / 47 skipped. The index was present on 49 of 60 versions collections polled; the missing ones are globals' (not targeted). |
| `PAYLOAD_RS_FUSE_WRITES_OVERLAP_READ=on` | **8/10 files clean**, 561 / 37 / 47. Both failing files reproduced alone. versions, hooks and joins are clean.                                                          |

With the overlap switch on, these upstream tests fail:

- **test/relationships/int.spec.ts**, 12 tests. Every one throws "fused write committed but its
  result read bailed (!value:undefined)":
  - Querying: tabs-blocks-tabs, hasMany select, 4x deep, two levels deep
  - Writing with passing an object: create, update
  - Polymorphic: REST querying, REST all, object syntax, hasMany object syntax, localized object
    syntax, hasMany localized object syntax
- **test/fields/int.spec.ts**, 25 tests, all in "slug field" and "slug field autosave drafts".
  - 2 tests throw the same error: the localized slug that collides within a locale, and the same
    localized draft slug across locales.
  - The other 23 follow from it. They fail with NotFound, a slug counter at `-3` instead of `-1`,
    or a slug ValidationError, because the earlier writes were committed although they threw.

None of these would notice the concurrency semantics. They notice the missing post-commit
fallback: the gap that the production design's (2) closes.

## Bars

### Switches off: nothing changes

Release addon, mongod :27058, CPUs 16-31:

- the lane suites (test/__rs/fuse-writes-lane, fuse-populate, fuse-access) 101/101, both default
  and with `--fuse-writes shadow`, 0 lane-shadow differences
- the corpus (test/__rs/fuse-writes) 30/30
- the driver lane 4/4
- parity 503/503
- glue (mongo-adapter live and required, mongo-harness shadow) 23/33. The same 10 tests fail
  identically on an unmodified `rust-engine-port` checkout (a5de4024, built the same way, same
  server), so they come from this environment and not from this change:
  - the stub addon lacks `validateBinding` (7 tests)
  - `count` is not counted as live- or driver-served (1)
  - `liveInit` is 2 instead of 1 (1)
  - the TS-vs-TS shadow times out at 90 s on this disk (1)

### Each switch on, write lane-shadow on the lane suites

| switch                                   | lane suites, `--fuse-writes shadow` |
| ---------------------------------------- | ----------------------------------- |
| `PAYLOAD_RS_FUSE_WRITES_OVERLAP_READ=on` | 101/101, 0 lane-shadow differences  |
| `PAYLOAD_RS_MONGO_VERSIONS_INDEX=on`     | 101/101, 0 lane-shadow differences  |

Under the overlap switch the lane-shadow compares the out-of-transaction read with the exact
lane's in-transaction read. With no concurrent writers they are equal.
