/**
 * Backend targets of the fused writes: a database adapter that can serve fused writes registers a
 * lookup for itself (the MongoDB driver lane, fuse-write/mongo.ts); the lookup says, per call, how
 * a fused write made now would run on it, or why it would not. On `globalThis` so every copy of
 * this module (source and dist entries of one process) shares one registry. Imports nothing:
 * loading it never loads a database driver.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- operation arguments are untyped here */
type Any = any

/**
 * A prepared create: its generated id, the native request, the shadow's state reads (built when
 * the shadow asks).
 */
export type PreparedCreate = {
  /** A duplicate's: ends the transaction its source read began, when `run` will not run. */
  abort?: () => Promise<unknown>
  id: string
  op: Uint8Array
  /**
   * After a successful `run` (its result texts): assigns the prepare's `req.context` writes to the
   * context copy and returns the copy of the caller's `data` after `beforeValidate` (the mutations
   * to replay); with `isDataUnread` the `data` it was given (the caller's data is read by no one
   * after the operation: the REST write byte lanes).
   */
  settle: (result: WriteResult, isDataUnread?: boolean) => Any
  state: () => Uint8Array
  /** A duplicate's: the Rust-owned transaction its source read began, which `run` continues. */
  txn?: number
}

/**
 * The source of a `duplicate` (getDuplicateDocumentData): its id, the fused `findByID` request
 * whose `findOne` reads it (the read access combined into it) and, when that access is a where
 * constraint, the constraint (with drafts the latest version's read combines it too).
 */
export type DuplicateSource = {
  accessWhere?: unknown
  id: string
  read: { payload: unknown; request: string }
}

/**
 * The texts of a fused write (`run`): the result text first (with `runBytes` its UTF-8 bytes when
 * it is not a bail), then the operation's other outputs.
 */
export type WriteResult = [string | Uint8Array<ArrayBuffer>, ...string[]]

/**
 * A prepared `updateByID` / `deleteByID`: the native request, the shadow's state reads (built when
 * the shadow asks).
 */
export type PreparedByID = {
  op: Uint8Array
  state: () => Uint8Array
}

/** What `runRestore` needs of the result read (the fused `findByID` request of the parent). */
export type RestoreRead = {
  functions?: number[]
  payload: unknown
  population?: { unserved: string[] }
  request: string
}

/**
 * The hooked write lane's backend part (hooked.ts): the operation's transaction is a Rust-owned
 * one, registered as the `payload.db.sessions` entry of `req.transactionID` (Payload's own reads
 * inside the operation run in it, its commit and rollback are upstream's), and the database step of
 * the operation runs as one native call.
 */
export type HookedTarget = {
  /**
   * create's database step (`payload.db.create` and saveVersion) of `data` (beforeChange's
   * result) in `req`'s transaction: `payload.db.create`'s result; `upstream` runs upstream's step
   * when the native one does not run (the write lane-shadow runs both and returns upstream's).
   */
  create: (req: Any, collection: Any, data: Any, upstream: () => Promise<Any>) => Promise<Any>
  /**
   * deleteByID's database steps (`deleteCollectionVersions`, `payload.db.deleteOne` without a
   * select, `deleteUserPreferences`): `deleteOne`'s result, as `create`.
   */
  delete: (req: Any, collection: Any, id: unknown, upstream: () => Promise<Any>) => Promise<Any>
  /**
   * Replaces `req`'s Rust-owned transaction, in which nothing was written, by an upstream
   * (mongoose) one under the same id: the rest of the operation may run user code that could
   * share it.
   */
  demote: (req: Any) => Promise<void>
  /** Begins a Rust-owned transaction as `req`'s (`req.transactionID = id`). */
  open: (req: Any, id: string) => void
  /**
   * Replaces upstream's mongoose transaction of `req` by a Rust-owned one under the same id, when
   * no statement ran in it (`false`: it is left as it is).
   */
  swap: (req: Any) => Promise<boolean>
  /**
   * updateByID's database step (`payload.db.updateOne` and saveVersion) of `data`
   * (`dataToUpdate`): saveVersion's result (without versions `updateOne`'s), as `create`.
   */
  update: (
    req: Any,
    collection: Any,
    id: unknown,
    data: Any,
    upstream: () => Promise<Any>,
  ) => Promise<Any>
}

export type FusedWriteTarget = {
  backend: 'mongodb'
  /** The caller's `data` after `beforeValidate` an `updateGlobal` result carries (`run`'s fourth text). */
  callerData: (text: string) => Any
  /**
   * The committed documents of a write whose result read bailed after the commit (`run`'s fifth
   * text with a `?<reason>` result; collection `slug`): as db-mongodb's read transform leaves them
   * (the `afterRead` input of upstream's operation), with an update's `afterChange` inputs per
   * document (`data` after `beforeValidate`, `originalDoc`).
   */
  committed: (text: string, slug: string) => { afterChange?: [Any, Any][]; docs: Any[] }
  /** The `req.context` writes an `updateByID` result carries (`run`'s third text). */
  contextWrites: (text: string) => [string, unknown][]
  /** Commits or aborts the Rust-owned transaction `txn`: the commit's error JSON, or empty. */
  endTransaction: (txn: number, shouldCommit: boolean) => Promise<string>
  /** The hooked write lane's transactions and statements (hooked.ts, FUSED_WRITES.md section 16). */
  hooked: HookedTarget
  /** The bson `ObjectId` class the adapter generates ids with (shadow replay). */
  objectIdClass: unknown
  /**
   * Prepares an `updateByID` / `deleteByID` of `args`: the clock readings and ids upstream would
   * take (update), the cast filters of its statements; the stored-document read and WP-I's
   * prepare run inside `run`. A string is a bail (nothing ran). `unserved`: the collections the
   * result read's population does not serve (a stored document referencing one bails before any
   * statement). `accessWhere`: the update / delete access result when it is a where constraint
   * (with drafts the latest version's read combines it too; the main read is the result read's).
   */
  prepareByID: (
    name: 'deleteByID' | 'updateByID',
    args: Any,
    unserved?: string[],
    accessWhere?: unknown,
    auth?: AuthHash,
  ) => Promise<PreparedByID | string>
  /**
   * Prepares a create of `args` on `data` and `context` (copies of the caller's data and
   * `req.context`, which upstream mutates in place: the dispatch replays that): the clock readings and
   * ids in upstream's order, the statements' documents. A string is a bail (nothing ran that the
   * caller can observe); a thrown error is the error the operation throws. `documentID`: the
   * document's ObjectId when the dispatch took it already (as upstream's next ObjectId).
   * `requestText`: the dispatch's memo of `req`'s snapshot text (nothing changed `req` since).
   * `source`: the create is a `duplicate`'s (its source is read in the transaction `run` then
   * continues).
   * `isSplit`: the prepare runs before the promise settles and the op carries its documents (an
   * upload create stages its file between the prepare and `run`, upload.ts); else it runs inside
   * `run`.
   * `auth`: an auth collection's hashed password (FUSED_WRITES.md section 16).
   */
  prepareCreate: (
    args: Any,
    data: Any,
    context: Any,
    documentID?: unknown,
    requestText?: (req: unknown) => string,
    source?: DuplicateSource,
    isSplit?: boolean,
    auth?: AuthHash,
  ) => Promise<PreparedCreate | string>
  /**
   * Prepares an `updateGlobal` of `args` (FUSED_WRITES.md section 14), like `prepareByID`'s
   * update: the readings upstream would take, the cast filters of its statements; `unserved` as
   * for `prepareByID`.
   */
  prepareGlobalUpdate: (args: Any, unserved?: string[]) => Promise<PreparedByID | string>
  /**
   * Prepares the session update of a `refresh` (`extend`) or `logout` (`remove`, `removeAll`) of
   * the user `id` of `args.collection` (FUSED_WRITES.md section 15): the cast filter, the storage
   * plan, the clock readings upstream takes (`extendSession`'s `Date.now()`, its
   * `removeExpiredSessions`' `new Date()`, mongoose's `now` of the `updateOne`). A string is a
   * bail (nothing ran).
   */
  prepareSessions: (
    args: Any,
    change: { id: string; kind: 'extend' | 'remove' | 'removeAll'; sid?: string },
  ) => Promise<PreparedByID | string>
  /** The touched collections' state outside any transaction (shadow, after the exact lane). */
  readState: (state: Uint8Array) => Promise<string>
  /** payload's `bson-objectid` class (array / block row ids; shadow replay). */
  rowIdClass: unknown
  /**
   * Runs one prepared operation in a new Rust-owned transaction with its result read (`read`:
   * the fused `findByID` request of the result), then commits; with `state` reads the touched
   * collections inside the transaction and aborts. `[text]` / `[text, state]`; `updateByID` /
   * `deleteByID`: `[text, state | '', contextWrites | '']`.
   */
  run: (input: {
    op: Uint8Array
    read: { functions?: number[]; payload: unknown; request: string }
    state?: Uint8Array
    /** The transaction to continue (a duplicate's, `PreparedCreate.txn`) instead of a new one. */
    txn?: number
  }) => Promise<[string, ...string[]]>
  /**
   * Runs a bulk update / delete (`args` the operation's) in a new Rust-owned transaction: the
   * document read of `read` (the fused `find` request of `payload.db.find` and of the results'
   * `afterRead`), the per-document statements prepared for the documents it found, the results'
   * `afterRead` and the commit; with `isShadow` reads the touched collections inside the
   * transaction and aborts. `result`: `[text, state | '', '']`; a string is a bail (the
   * transaction was aborted, nothing was written).
   */
  runBulk: (input: {
    args: Any
    isShadow: boolean
    name: 'delete' | 'update'
    read: {
      functions?: number[]
      payload: unknown
      population?: { unserved: string[] }
      request: string
    }
  }) => Promise<{ result: string[]; state: Uint8Array } | string>
  /**
   * `run` for the REST write byte lanes (`read` a canonical request, RUST_HTTP_LANES.md section
   * 7): the result text, unless it is a bail, as its UTF-8 bytes (the response body's document).
   */
  runBytes: (input: {
    op: Uint8Array
    read: { functions?: number[]; payload: unknown; request: string }
    state?: Uint8Array
  }) => Promise<WriteResult>
  /**
   * Runs a `restoreVersion` of `args` in a new Rust-owned transaction, in two native calls: the
   * version read; then, with what `authorize` decides from the version's `parent` and `_status`
   * (the update access where to combine into the main document's read, and the result read of the
   * parent), the main document's read, the prepare, the writes, the result read and the commit;
   * with `isShadow` the touched collections are read inside the transaction, which is aborted. A
   * string is a bail (the transaction was aborted, nothing was written).
   */
  runRestore: <TRead extends RestoreRead>(input: {
    args: Any
    authorize: (parent: string, status: unknown) => { accessWhere?: unknown; read: TRead } | string
    isShadow: boolean
  }) => Promise<{ read: TRead; result: [string, ...string[]]; state: Uint8Array } | string>
  /**
   * Runs a prepared session update in a new Rust-owned transaction (`txn`): `[text, state | '']`,
   * `text` the user document (`extend`, the transaction left open for `endTransaction`) or `true`
   * (committed), `!<reason>` a bail (aborted), `!!<error JSON>` a failed commit.
   */
  runSessions: (input: { op: Uint8Array; state?: Uint8Array }) => {
    result: Promise<string[]>
    txn: number
  }
  /** The state reads of a session update's user document (`readState`'s input). */
  sessionsState: (slug: string, id: string) => Uint8Array
}

/**
 * An auth write's password, hashed where upstream hashes it (`generatePasswordSaltHash`,
 * FUSED_WRITES.md section 16); `sid`: an update with sessions keeps the session of `req.user`
 * when it is the updated user.
 */
export type AuthHash = { hash: string; salt: string; sid?: string }

export type FusedWriteTargetLookup = (adapter: object) => FusedWriteTarget | string

const registryKey = Symbol.for('@payloadcms/engine-rs/fuse-write-targets')

const registry = ((globalThis as Record<symbol, unknown>)[registryKey] ??= new WeakMap<
  object,
  FusedWriteTargetLookup
>()) as WeakMap<object, FusedWriteTargetLookup>

export const registerFusedWriteTarget = (adapter: object, lookup: FusedWriteTargetLookup) => {
  registry.set(adapter, lookup)
}

export const getFusedWriteTarget = (adapter: unknown): FusedWriteTarget | string => {
  if (typeof adapter !== 'object' || adapter === null) {
    return 'adapter:none'
  }
  const lookup = registry.get(adapter)
  return lookup ? lookup(adapter) : 'adapter:no-fused-write-backend'
}
