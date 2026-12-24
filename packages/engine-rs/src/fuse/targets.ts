/**
 * Backend targets of the fused lanes (FUSE_CONTRACT.md section 6): a database adapter that can
 * serve fused reads registers a lookup for itself; the lookup says, per call, how a fused call
 * made now would run on it, or why it would not. Kept on `globalThis` so every copy of this
 * module (source and dist entries of one process) shares one registry. This module imports
 * nothing: loading it never loads a database driver.
 */
export type FusedTarget = {
  /** `"sqlite"`, `"mongodb"` */
  backend: string
  /**
   * The `db` part of a request for `payload.db[method](args)` and what `run` needs besides the
   * request, or the reason the call cannot be fused. Without it the `db` part is the args
   * serialized for the engine. `isWriteRead`: the read of a fused write (src/fuse-write).
   * `queryDrafts`: `payload.db.queryDrafts(args)`; `findOneDrafts`: findByID's reads with `draft`
   * on a collection with drafts (`{ collection, drafts, exists, findOne }`: the args of its two
   * `queryDrafts` and its `findOne`). Only targets with `encode` serve these two.
   * `isFindLiteral`: `args` of a `find` are the object `buildFindRequest` built (its keys, their
   * order and plain data properties known), which a target may read without its descriptors.
   */
  encode?: (
    method: 'count' | 'find' | 'findGlobal' | 'findOne' | 'findOneDrafts' | 'queryDrafts',
    args: Record<string, unknown>,
    isWriteRead: boolean,
    isFindLiteral?: boolean,
  ) => { db: string; payload: unknown } | string
  /**
   * Population: what the backend's nested finds of collection `slug` need besides their args
   * (`Related.backend` natively), or the reason they cannot run fused.
   */
  relatedBackend?: (
    slug: string,
    args: {
      /**
       * the where constraint the nested finds' read access returns (sanitized), combined with
       * their ids (`combineQueries`); `undefined`: none
       */
      accessWhere: unknown
      /** the nested finds' `draft` (`draftsEnabled` of their `payload.db.find`) */
      draft: unknown
      /**
       * the nested finds' sanitized `joins` of their `payload.db.find` (`false` for GraphQL; `{}`
       * for a collection without joins)
       */
      joins: unknown
      locale: unknown
      select: unknown
      sort: unknown
    },
  ) => { backend: unknown } | string
  /**
   * Runs one fused request (JSON), returning the result JSON or `!<reason>`; `txn`: inside that
   * transaction of the backend (`transaction`).
   */
  run: (requestJson: string, payload?: unknown, txn?: number) => Promise<string> | string
  /**
   * `run` for the byte lanes (a canonical request, RUST_HTTP_LANES.md section 6): the result JSON
   * as its UTF-8 bytes, a bail as `!<reason>`. Without it the byte lanes take `run`'s text.
   */
  runBytes?: (requestJson: string, payload?: unknown) => Promise<string | Uint8Array<ArrayBuffer>>
  /**
   * `run` outside a transaction for a request that reads only what `payload` encodes (the hooked
   * lane's: no population, no field access), through the backend's cross-request read cache
   * (MongoDB: the adapter's `readCache`, which serves the exact lane's reads): the result of the
   * same request and reads, kept while none of the collections they read changed; with `req` (the
   * call's request), an early read of it when the backend speculates (MongoDB: the adapter's
   * `speculativeReads`). `undefined`: the reads are not cacheable (`run` serves the call).
   */
  runCached?: (requestJson: string, payload?: unknown, req?: object) => Promise<string> | undefined
  /**
   * Shadow mode: runs the exact lane (`exact`) and checks what the backend sees of it against
   * `payload` (e.g. the database commands), reporting differences through `report`.
   * `isInTransaction`: the call runs in the backend's transaction (`transaction`).
   */
  shadowExact?: <T>(
    payload: unknown,
    exact: () => Promise<T>,
    report: (difference: Record<string, unknown>) => void,
    isInTransaction?: boolean,
  ) => Promise<T>
  /**
   * The backend's own transaction behind `payload.db.sessions[transactionID]` (a Rust-owned one,
   * RUST_PERF_PLAN.md D4: no user code can share it), as `run`'s `txn`; `undefined` for any other
   * (a mongoose session user code may share, an ended one, none): such calls stay on the exact
   * lane (FUSE_CONTRACT.md section 3).
   */
  transaction?: (transactionID: number | string) => number | undefined
}

/** A target, or the reason a fused call cannot run on the adapter now. */
export type FusedTargetLookup = (adapter: object) => FusedTarget | string

const registryKey = Symbol.for('@payloadcms/engine-rs/fuse-targets')

const registry = ((globalThis as Record<symbol, unknown>)[registryKey] ??= new WeakMap<
  object,
  FusedTargetLookup
>()) as WeakMap<object, FusedTargetLookup>

export const registerFusedTarget = (adapter: object, lookup: FusedTargetLookup): void => {
  registry.set(adapter, lookup)
}

export const getFusedTarget = (adapter: unknown): FusedTarget | string => {
  if (typeof adapter !== 'object' || adapter === null) {
    return 'adapter:none'
  }
  const lookup = registry.get(adapter) ?? registry.get(Object.getPrototypeOf(adapter))
  return lookup ? lookup(adapter) : 'adapter:no-fused-backend'
}
