/**
 * The read methods of the driver lane (MONGO_DRIVER_CONTRACT.md "Read methods"): each is
 * upstream's db-mongodb method (packages/db-mongodb/src/<method>.ts) statement by statement, with
 * upstream's own query planning (`buildQuery`, `buildSortParam`, `buildProjectionFromSelect`,
 * `buildJoinAggregation`, ...) and mongoose's own casting (the very `Query` mongoose-paginate-v2 /
 * the method would build, cast with `_castConditions` and read with `_optionsForExec`), and with
 * the I/O step (`Model.paginate` / `Model.findOne` / `Model.countDocuments` /
 * `Model.estimatedDocumentCount`) plus the read `transform` served by the Rust driver: the
 * transformed documents come back as JSON text and are materialized with one `JSON.parse`. Inside
 * a mongoose transaction (`req.transactionID`: sessions belong to mongoose) the I/O runs on the
 * Node driver in that session (`raw: true`) and the documents go through the same Rust transform.
 *
 * A call stays on the mongoose lane (the live engine's method, `fallback`) when:
 *
 * - it runs inside a transaction and `PAYLOAD_MONGO_DRIVER_SESSION_IO=false`, or it needs an
 *   estimated count there (the `count` command is not allowed in a transaction),
 * - the model is not pristine (a spied / replaced `paginate`, `find`, `findOne`, `countDocuments`,
 *   `estimatedDocumentCount` or `aggregate`, query middleware, patched collection methods),
 * - mongoose would apply something the lane does not reproduce (debug mode, global `maxTimeMS` /
 *   `allowDiskUse`, a `transactionAsyncLocalStorage` session, options beyond the known keys, a cast
 *   error: mongoose throws it),
 * - the entity's transform plan is ineligible, or the method needs joins (aggregation pipelines,
 *   `resolveJoins`) or a `$near` sort the lane does not run yet,
 * - the driver bails on a document (a value `JSON.parse` cannot carry, malformed data) or fails
 *   (server error, network): the read is re-run on the mongoose lane, which produces upstream's
 *   result or error (reads are idempotent).
 */
import { buildQuery } from '../../../db-mongodb/src/queries/buildQuery.js'
import { buildSortParam } from '../../../db-mongodb/src/queries/buildSortParam.js'
import { subQueriesForbidden } from '../../../db-mongodb/src/queries/subQueries.js'
import { buildJoinAggregation } from '../../../db-mongodb/src/utilities/buildJoinAggregation.js'
import { buildProjectionFromSelect } from '../../../db-mongodb/src/utilities/buildProjectionFromSelect.js'
import { getCollection, getGlobal } from '../../../db-mongodb/src/utilities/getEntity.js'
import { getSession } from '../../../db-mongodb/src/utilities/getSession.js'
import { combineQueries } from '../../../payload/src/database/combineQueries.js'
import { flattenWhereToOperators } from '../../../payload/src/database/flattenWhereToOperators.js'
import { flattenAllFields } from '../../../payload/src/utilities/flattenAllFields.js'
import { getFieldByPath } from '../../../payload/src/utilities/getFieldByPath.js'
import { buildVersionCollectionFields } from '../../../payload/src/versions/buildCollectionFields.js'
import { buildVersionGlobalFields } from '../../../payload/src/versions/buildGlobalFields.js'
import { isTracing, traceDriverOperation, untraced } from '../shadow-mongo/trace.js'
import {
  argsKey,
  cloneArgs,
  objectsOf,
  prototypesIntact,
  sameObjects,
  settingsKey,
} from './argsKey.js'
import { type DriverBinding } from './binding.js'
import { buildTransformPlan } from './plan.js'
import { type ReadCache, readCollections, readKey, type ReadMethod } from './readCache.js'
import { RustSession } from './rustTxn.js'
import { type Speculation } from './speculate.js'
import { verifyMode, verifyResult } from './verify.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- mirrors untyped upstream code */
type Any = any

/** Lane state of one adapter (created by `connect`, MONGO_DRIVER_CONTRACT.md "Clients"). */
export type DriverLane = {
  binding: DriverBinding
  BSON: Any
  /** The raw-args memo's record of the call's read (set only for its fills and private runs). */
  capture?: Capture
  clientID: number
  /** A private run of the raw-args memo: its read is recorded, not sent (`DryRun`). */
  dryRun?: boolean
  mongoose: Any
  paginate: Any
  /** `entity key -> plan id | null`, per kind. */
  plans: Map<string, WeakMap<object, null | number>>
  /** The adapter's read cache (readCache.ts), when configured. */
  readCache?: ReadCache
  /** The client's read preference mode (Node driver spelling, `primary` when none is set). */
  readPreference: string
  /** The replica set the client's topology names (`null`: none, transactions off). */
  replicaSet: null | string
  /** The request of the call (set only with `speculation`). */
  req?: Any
  /**
   * The mongoose transaction session of the call: its I/O runs on the Node driver in that session
   * (`raw: true` documents, transformed in Rust) instead of on the Rust client.
   */
  session?: Any
  /** The adapter's speculative reads (speculate.ts), when configured. */
  speculation?: Speculation
  /** The Rust-owned transaction the call's reads run in (rustTxn.ts, prototype). */
  txn?: number
  /** The adapter for the lane's own calls of upstream helpers (lazy.ts `createAdapterView`). */
  view: Any
}

/**
 * Whether upstream's transactions on `adapter` read from the primary, like the Rust-owned ones do:
 * the Node driver's `startTransaction` takes the transaction options' read preference, else the
 * client's (and rejects reads in a transaction with any other).
 */
export const isPrimaryTransaction = ({ adapter, lane }: { adapter: Any; lane: DriverLane }) => {
  const readPreference = adapter.transactionOptions?.readPreference
  const mode = typeof readPreference === 'string' ? readPreference : readPreference?.mode
  return (mode ?? lane.readPreference) === 'primary'
}

export type LaneMethod =
  | 'count'
  | 'countGlobalVersions'
  | 'countVersions'
  | 'find'
  | 'findDistinct'
  | 'findGlobal'
  | 'findGlobalVersions'
  | 'findOne'
  | 'findVersions'
  | 'queryDrafts'

export const laneMethods: readonly LaneMethod[] = [
  'count',
  'countGlobalVersions',
  'countVersions',
  'find',
  'findDistinct',
  'findGlobal',
  'findGlobalVersions',
  'findOne',
  'findVersions',
  'queryDrafts',
]

/** Per method: calls served by the driver, and calls handed to the mongoose lane per reason. */
export const laneStats = {
  fallback: {} as Record<string, Record<string, number>>,
  /** Calls served inside a mongoose transaction (Node driver I/O in its session). */
  inTransaction: {} as Record<string, number>,
  served: {} as Record<string, number>,
}

export const fallbackTo = (method: string, reason: string) => {
  const reasons = (laneStats.fallback[method] ??= {})
  reasons[reason] = (reasons[reason] ?? 0) + 1
}

/** A call that must run on the mongoose lane. */
export class Fallback extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

const queryModelMethods = [
  'aggregate',
  'countDocuments',
  'estimatedDocumentCount',
  'find',
  'findOne',
] as const
const collectionMethods = [
  'aggregate',
  'countDocuments',
  'estimatedDocumentCount',
  'find',
  'findOne',
]
const queryOps = ['countDocuments', 'estimatedDocumentCount', 'find', 'findOne']

const pristineModels = new WeakMap<object, { hooks: unknown; middleware: unknown }>()

const isEmptyKareem = (kareem: Any, names: readonly string[]) =>
  kareem == null ||
  names.every(
    (name) => !(kareem._pres?.get(name)?.length > 0) && !(kareem._posts?.get(name)?.length > 0),
  )

/**
 * Whether `Model` behaves like the model upstream's code would call: mongoose's own statics (no
 * own property shadows them: `vi.spyOn(Model, 'findOne')` defines one), mongoose-paginate-v2's
 * `paginate`, no query / aggregate middleware, no patched collection methods.
 */
export const isPristineModel = (lane: DriverLane, Model: Any): boolean => {
  if (!Model || typeof Model !== 'function') {
    return false
  }
  const MongooseModel = lane.mongoose.Model
  for (const name of queryModelMethods) {
    if (Object.hasOwn(Model, name) || Model[name] !== MongooseModel[name]) {
      return false
    }
  }
  if (Object.hasOwn(Model, 'paginate') && Model.paginate !== lane.paginate) {
    return false
  }
  const collection = Model.collection
  if (!collection || collectionMethods.some((name) => Object.hasOwn(collection, name))) {
    return false
  }
  const middleware = Model.Query?.prototype?._queryMiddleware
  const hooks = Model.hooks
  const known = pristineModels.get(Model)
  if (known && known.hooks === hooks && known.middleware === middleware) {
    return true
  }
  if (!isEmptyKareem(middleware, queryOps) || !isEmptyKareem(hooks, ['aggregate', ...queryOps])) {
    return false
  }
  pristineModels.set(Model, { hooks, middleware })
  return true
}

/** mongoose settings the lane does not reproduce (checked per call: they can change at runtime). */
export const mongooseBlocksLane = (lane: DriverLane, Model: Any): string | undefined => {
  const base = Model.base ?? lane.mongoose
  if (base.get?.('debug')) {
    return 'mongoose debug'
  }
  const dbOptions = Model.db?.options ?? {}
  const baseOptions = base.options ?? {}
  if (dbOptions.maxTimeMS != null || baseOptions.maxTimeMS != null) {
    return 'global maxTimeMS'
  }
  if (dbOptions.allowDiskUse != null || baseOptions.allowDiskUse != null) {
    return 'global allowDiskUse'
  }
  if (base.transactionAsyncLocalStorage?.getStore?.()?.session != null) {
    return 'transactionAsyncLocalStorage session'
  }
  return undefined
}

export const findOptionKeys = new Set([
  'collation',
  'hint',
  'limit',
  'projection',
  'session',
  'skip',
  'sort',
])
const countOptionKeys = new Set(['collation', 'hint', 'session'])

/** Per mongoose schema: whether `hasSchemaLevelProjections` found one (computed once). */
const schemaLevelProjections = new WeakMap<object, boolean>()

/**
 * Whether mongoose's `applyPaths` (queryHelpers.js, run by `_optionsForExec`) can find a
 * schema-level projection in `schema`: a path, or a primitive array's element, with a boolean
 * `selected` (`select: true / false`, `_id` included), or a map path with `select: false`. It walks
 * exactly the schemas its `analyzeSchema` walks. Payload's schemas have none, and then `applyPaths`
 * changes nothing but `+` / `-` projection keys, after walking every path of the schema tree on
 * every query. Like the lane's transform plans, the answer is kept per schema: schemas are not
 * changed after their models are compiled.
 */
const hasSchemaLevelProjections = (schema: Any): boolean => {
  let has = schemaLevelProjections.get(schema)
  if (has === undefined) {
    const seen = new Set<object>()
    const walk = (s: Any): boolean => {
      if (seen.has(s)) {
        return false
      }
      seen.add(s)
      for (const path of Object.keys(s.paths)) {
        const type = s.paths[path]
        if (type.$isSchemaMap || path.endsWith('.$*')) {
          if (type.options?.select === false) {
            return true
          }
          continue
        }
        if (
          typeof type.selected === 'boolean' ||
          typeof type.embeddedSchemaType?.selected === 'boolean' ||
          (type.schema && walk(type.schema))
        ) {
          return true
        }
      }
      return false
    }
    has = walk(schema)
    schemaLevelProjections.set(schema, has)
  }
  return has
}

/**
 * Per mongoose schema with schema-level projections: the projection `applyPaths` leaves, by the
 * projection it was given (`appliedPathsKey`); `null` when it leaves it unchanged. `applyPaths`
 * (queryHelpers.js) reads nothing but the projection, the schema (not changed after its models are
 * compiled) and `sanitizeProjection` (unset for every cached call), and changes nothing but the
 * projection, which holds primitives only before and after. At most `appliedPathsLimit` per schema.
 */
const appliedPaths = new WeakMap<object, Map<string, [string, unknown][] | null>>()
const appliedPathsLimit = 64

const isPrimitiveProjectionValue = (value: unknown) =>
  typeof value === 'number'
    ? Number.isFinite(value) && !Object.is(value, -0)
    : typeof value === 'boolean' || typeof value === 'string'

const setsSanitizeProjection = (options: Any) =>
  options != null && typeof options === 'object' && 'sanitizeProjection' in options

/**
 * The key of `mq`'s projection in `appliedPaths` (its JSON: keys in order, values typed), or
 * `undefined` when `applyPaths` must run: no populate, `sanitizeProjection` unset (query, connection
 * and mongoose options), a plain projection of primitive values without `+` / `-` keys.
 */
const appliedPathsKey = (mq: Any): string | undefined => {
  if (
    mq._mongooseOptions.populate != null ||
    mq._mongooseOptions.sanitizeProjection !== undefined ||
    setsSanitizeProjection(mq.model.db?.options) ||
    setsSanitizeProjection(mq.model.base?.options)
  ) {
    return undefined
  }
  const fields = mq._fields ?? {}
  if (Object.getPrototypeOf(fields) !== Object.prototype) {
    return undefined
  }
  for (const key of Object.keys(fields)) {
    if (key[0] === '+' || key[0] === '-' || !isPrimitiveProjectionValue(fields[key])) {
      return undefined
    }
  }
  return JSON.stringify(fields)
}

/**
 * mongoose's `_applyPaths` (`this._fields || {}`, `applyPaths` on it in place) for a query without
 * populate, its `applyPaths` result taken from `appliedPaths` after the first call with the same
 * projection on the schema.
 */
const applyPathsOnce = (mq: Any, key: string) => {
  const schema = mq.model.schema
  let bySchema = appliedPaths.get(schema)
  if (!bySchema) {
    bySchema = new Map()
    appliedPaths.set(schema, bySchema)
  }
  const applied = bySchema.get(key)
  if (applied === undefined) {
    mq._applyPaths()
    const entries = Object.entries(mq._fields)
    if (
      bySchema.size < appliedPathsLimit &&
      entries.every(([, value]) => isPrimitiveProjectionValue(value))
    ) {
      bySchema.set(key, JSON.stringify(mq._fields) === key ? null : entries)
    }
    return
  }
  const fields = (mq._fields = mq._fields || {})
  if (applied === null) {
    return
  }
  for (const name of Object.keys(fields)) {
    delete fields[name]
  }
  for (const [name, value] of applied) {
    fields[name] = value
  }
}

/**
 * The filter and driver options mongoose would send for the query `mq` (what `_find` /
 * `_findOne` / `_countDocuments` / `_estimatedDocumentCount` pass to the collection).
 */
export const castQuery = (mq: Any, allowed: Set<string>, isEstimated = false) => {
  if (!isEstimated) {
    mq._applyTranslateAliases()
    mq._castConditions()
  }
  if (mq.error() != null) {
    // mongoose throws the cast error; the mongoose lane reproduces it
    throw new Fallback('cast error')
  }
  // `applyPaths` would leave the projection as it is, or its result is known (`applyPathsOnce`):
  // skipped (`schemaLevelProjections(false)` only skips that call), and the query's own option
  // restored right after
  let skipsApplyPaths = false
  if (mq.model != null && mq._mongooseOptions.schemaLevelProjections === undefined) {
    if (!hasSchemaLevelProjections(mq.model.schema)) {
      skipsApplyPaths = !Object.keys(mq._fields ?? {}).some(
        (key) => key[0] === '+' || key[0] === '-',
      )
    } else {
      const key = appliedPathsKey(mq)
      if (key !== undefined) {
        applyPathsOnce(mq, key)
        skipsApplyPaths = true
      }
    }
  }
  if (skipsApplyPaths) {
    mq._mongooseOptions.schemaLevelProjections = false
  }
  let options
  try {
    options = mq._optionsForExec()
  } finally {
    if (skipsApplyPaths) {
      delete mq._mongooseOptions.schemaLevelProjections
    }
  }
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {
      throw new Fallback(`query option ${key}`)
    }
  }
  if (options.session != null) {
    throw new Fallback('session')
  }
  return { filter: isEstimated ? undefined : mq._conditions, options }
}

/**
 * Per model: the find queries cast before, by the `shapeKey` of what they were built from besides
 * the filter. Each keeps the driver options `castQuery` produced and a fresh, uncast query built
 * from the same arguments, whose conditions are replaced on every later find with the same key. A
 * query's options, projection, sort and mongoose options are set by those arguments alone, and
 * `_optionsForExec` reads nothing else but the model's schema (not changed after the model is
 * compiled), the query's own `session` option (kept only when set: no async local storage session
 * is read) and `sanitizeProjection` (checked on every call), so its result is the same for every
 * filter. At most `findCastLimit` per model.
 */
const findCasts = new WeakMap<
  object,
  Map<string, { options: Record<string, unknown>; Query: unknown; template: Any }>
>()
const findCastLimit = 64

/**
 * A key of `value` that tells apart every value it admits (key order, `undefined`, number vs
 * string), or `undefined` for anything but primitives and plain objects of them.
 */
const shapeKey = (value: unknown): string | undefined => {
  switch (typeof value) {
    case 'boolean':
      return value ? 't' : 'f'
    case 'number':
      return Object.is(value, -0) ? undefined : `n${value}`
    case 'object': {
      if (value === null) {
        return 'null'
      }
      if (Object.getPrototypeOf(value) !== Object.prototype) {
        return undefined
      }
      let key = '{'
      for (const name of Object.keys(value)) {
        const inner = shapeKey((value as Record<string, unknown>)[name])
        if (inner === undefined) {
          return undefined
        }
        key += `${JSON.stringify(name)}:${inner},`
      }
      return `${key}}`
    }
    case 'string':
      return JSON.stringify(value)
    case 'undefined':
      return 'u'
  }
  return undefined
}

/** Driver options of primitives and plain objects of primitives, copied for each find. */
const copyOptions = (options: Record<string, unknown>) => {
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(options)) {
    const value = options[key]
    copy[key] = value !== null && typeof value === 'object' ? { ...value } : value
  }
  return copy
}

const isPlainOptions = (options: Record<string, unknown>) =>
  Object.getPrototypeOf(options) === Object.prototype &&
  Object.values(options).every(
    (value) =>
      value === null ||
      typeof value !== 'object' ||
      (Object.getPrototypeOf(value) === Object.prototype &&
        Object.values(value).every((inner) => inner === null || typeof inner !== 'object')),
  )

/**
 * `castQuery(build(), findOptionKeys)` for the find query `build` makes from `query` and the
 * arguments `key` stands for: after the first call with `key` on `Model`, the kept query takes
 * `query` like `Model.find` does (`find`, from empty conditions) and mongoose casts it
 * (`_applyTranslateAliases`, `_castConditions`: every value is still cast, its cast errors still
 * fall back), and the kept options are copied.
 */
const castFind = (Model: Any, query: Any, key: string | undefined, build: () => Any) => {
  const discriminatorMapping = Model.schema?.discriminatorMapping
  if (
    key === undefined ||
    // `Model.find`'s first `find({})` adds a discriminator's key ahead of the filter's
    (discriminatorMapping != null && !discriminatorMapping.isRoot) ||
    setsSanitizeProjection(Model.db?.options) ||
    setsSanitizeProjection(Model.base?.options)
  ) {
    return castQuery(build(), findOptionKeys)
  }
  let byModel = findCasts.get(Model)
  if (!byModel) {
    byModel = new Map()
    findCasts.set(Model, byModel)
  }
  const kept = byModel.get(key)
  if (kept && kept.Query === Model.Query) {
    const mq = kept.template
    mq._conditions = {}
    mq.find(query)
    mq._applyTranslateAliases()
    mq._castConditions()
    if (mq.error() != null) {
      byModel.delete(key)
      // mongoose throws the cast error; the mongoose lane reproduces it
      throw new Fallback('cast error')
    }
    return { filter: mq._conditions, options: copyOptions(kept.options) }
  }
  const cast = castQuery(build(), findOptionKeys)
  if (byModel.size < findCastLimit && isPlainOptions(cast.options)) {
    const template = build()
    if (
      template.error() == null &&
      template._mongooseOptions.populate == null &&
      Object.hasOwn(template.options, 'session')
    ) {
      byModel.set(key, { options: copyOptions(cast.options), Query: Model.Query, template })
    }
  }
  return cast
}

export const findSpec = ({ filter, options }: { filter: Any; options: Any }) => {
  const spec: Record<string, unknown> = { filter }
  for (const key of ['collation', 'hint', 'limit', 'projection', 'skip', 'sort']) {
    if (options[key] !== undefined) {
      spec[key] = options[key]
    }
  }
  return spec
}

const countSpec = ({ filter, options }: { filter: Any; options: Any }) => {
  const spec: Record<string, unknown> = { filter }
  if (options.hint !== undefined) {
    spec.hint = options.hint
  }
  if (options.collation !== undefined) {
    spec.collation = options.collation
  }
  return spec
}

/** The plan id of `fields` for `key` (an immutable config object), built once. */
export const planFor = (
  lane: DriverLane,
  kind: string,
  key: object,
  config: Any,
  fields: () => Any[],
): number => {
  let plans = lane.plans.get(kind)
  if (!plans) {
    plans = new WeakMap()
    lane.plans.set(kind, plans)
  }
  let id = plans.get(key)
  if (id === undefined) {
    const raw = fields()
    const { plan } = buildTransformPlan({
      config,
      fields: raw,
      flattened: flattenAllFields({ cache: true, fields: raw }),
    })
    id = plan ? lane.binding.registerPlan(JSON.stringify(plan)) : null
    plans.set(key, id)
  }
  if (id === null) {
    throw new Fallback('ineligible transform plan')
  }
  return id
}

/**
 * The lane arguments as js-bson bytes, serialized like the Node driver serializes commands
 * (`ignoreUndefined: false`: an `undefined` value is sent as `null`, e.g. `{ $eq: undefined }`).
 */
const serializeArgs = (lane: DriverLane, args: Record<string, unknown>) =>
  lane.BSON.serialize(lane.txn === undefined ? args : { ...args, txn: lane.txn }, {
    ignoreUndefined: false,
  })

/**
 * The lane read `method` with `args` on the Rust client, through the read cache when the adapter
 * has one and the read runs outside any transaction (readCache.ts), and from an early read of the
 * request when the adapter speculates (speculate.ts).
 */
const driverRead = <Method extends ReadMethod>(
  lane: DriverLane,
  method: Method,
  plan: number,
  args: Record<string, unknown>,
): ReturnType<DriverBinding[Method]> => {
  const bytes = serializeArgs(lane, args)
  const capture = lane.capture
  if (capture !== undefined) {
    capture.reads++
    capture.method = method
    capture.bytes = bytes
    capture.collections = readCollections(args)
    if (lane.dryRun) {
      throw new DryRun()
    }
    capture.onRead?.(capture)
  }
  return sendRead(lane, method, plan, bytes, () => readCollections(args))
}

/**
 * `driverRead` with the arguments as bytes (`collections`: the collections the read touches,
 * `key`: its `readKey`, when the caller has it).
 */
const sendRead = <Method extends ReadMethod>(
  lane: DriverLane,
  method: Method,
  plan: number,
  bytes: Uint8Array,
  collectionsOf: () => null | string[],
  key?: string,
): ReturnType<DriverBinding[Method]> => {
  // `after`: the read cache's causal fill fence (readCache.ts)
  const call = (after?: bigint): Any =>
    method === 'count' || method === 'aggregateRaw'
      ? lane.binding[method as 'count'](lane.clientID, bytes, after)
      : lane.binding[method as 'paginate'](lane.clientID, plan, bytes, after)
  const cache = lane.readCache
  if (lane.txn !== undefined || lane.session) {
    // (a response produced with a transaction's reads is not kept: readCache.ts `noteRead`)
    cache?.noteRead(null, true)
    return call()
  }
  if (lane.speculation && lane.req) {
    const collections = collectionsOf()
    return lane.speculation.read(lane.req, method, plan, bytes, collections, (key) =>
      cache === undefined ? call() : cache.read(method, plan, bytes, collections, call, key),
    ) as Any
  }
  if (cache === undefined) {
    return call()
  }
  return cache.read(method, plan, bytes, collectionsOf(), call, key) as Any
}

/**
 * Reads inside a mongoose transaction stay on the lane, with Node driver I/O in the session
 * (`PAYLOAD_MONGO_DRIVER_SESSION_IO=false`: they run on the mongoose lane instead).
 */
const isSessionIoEnabled = process.env.PAYLOAD_MONGO_DRIVER_SESSION_IO !== 'false'

/**
 * The Rust-owned transaction of `req` (rustTxn.ts: the prototype's, or the hooked write lane's), if
 * any.
 */
const rustSessionOf = (lane: DriverLane, req: Any) => {
  const transactionID = req?.transactionID
  if (!transactionID || transactionID instanceof Promise) {
    return undefined
  }
  const session = lane.view.sessions[transactionID]
  return session instanceof RustSession ? session : undefined
}

/**
 * The Node driver `Collection` calls of a count (shadow / parity traces, `traceDriverOperation`):
 * `estimatedDocumentCount(options)`, or `countDocuments(filter, options)` and the `aggregate` it
 * runs (driver collection.js `countDocuments`).
 */
const traceCount = (collection: string, cast: Any) => {
  if (cast.filter === undefined) {
    traceDriverOperation(collection, 'estimatedDocumentCount', [cast.options])
    return
  }
  traceDriverOperation(collection, 'countDocuments', [cast.filter, cast.options])
  const pipeline: Any[] = [{ $match: cast.filter }]
  if (typeof cast.options.skip === 'number') {
    pipeline.push({ $skip: cast.options.skip })
  }
  if (typeof cast.options.limit === 'number') {
    pipeline.push({ $limit: cast.options.limit })
  }
  pipeline.push({ $group: { _id: 1, n: { $sum: 1 } } })
  traceDriverOperation(collection, 'aggregate', [pipeline, cast.options])
}

const outcome = (text: string) => {
  if (text.charCodeAt(0) === 33 /* ! */) {
    throw new Fallback(text.slice(1))
  }
  return JSON.parse(text)
}

/**
 * The I/O of a read inside a mongoose transaction: the mongoose collection calls the replaced
 * mongoose query would make (the same cast filter and options, plus the transaction's session),
 * with `raw: true` documents transformed by the lane's Rust transform. Results are the text the
 * Rust client's calls resolve with.
 */
const transformedDocs = (
  lane: DriverLane,
  plan: number,
  docs: Uint8Array[],
  args: Any,
  isLeanWithId: boolean,
) => {
  const text = lane.binding.transform(
    plan,
    Buffer.concat(docs),
    isLeanWithId,
    Boolean(args.allowAdditionalKeys),
  )
  if (text.charCodeAt(0) === 33 /* ! */) {
    throw new Fallback(text.slice(1))
  }
  return text
}

/**
 * A cast query's options as the mongoose lane passes them to the driver inside the transaction
 * (its `session` set in place, so the traces of the call site report what mongoose would send).
 */
const withSession = (lane: DriverLane, cast: Any) => {
  cast.options.session = lane.session
  return cast.options
}

/**
 * Starts `operations` in order inside the session: concurrently like upstream, except while the
 * transaction is starting (no command answered yet), when each waits for the previous one (two
 * first commands would both carry `startTransaction`, which the server rejects). The driver calls
 * are not traced (the call sites report the mongoose-shaped calls).
 */
const inSession = async (lane: DriverLane, operations: (() => Any | Promise<Any>)[]) => {
  const pending = startingSessions.get(lane.session)
  if (pending) {
    await pending.catch(() => {})
  }
  if (!lane.session.transaction?.isStarting) {
    return Promise.all(operations.map((operation) => untraced(operation)))
  }
  const run = (async () => {
    const results: Any[] = []
    for (const operation of operations) {
      results.push(await untraced(operation))
    }
    return results
  })()
  startingSessions.set(lane.session, run)
  try {
    return await run
  } finally {
    if (startingSessions.get(lane.session) === run) {
      startingSessions.delete(lane.session)
    }
  }
}

/** The session I/O in flight while its transaction is starting. */
const startingSessions = new WeakMap<object, Promise<Any>>()

const sessionCount = (lane: DriverLane, Model: Any, count: Any, countCast: Any) => {
  if (count === 'estimated') {
    // the `count` command is not allowed in a transaction: the mongoose lane reproduces upstream
    throw new Fallback('estimated count in a transaction')
  }
  const options = withSession(lane, countCast)
  return () => Model.collection.countDocuments(countCast.filter, options)
}

const sessionPaginate = async (
  lane: DriverLane,
  Model: Any,
  plan: number,
  args: Any,
  countCast: Any,
  findCast: Any,
) => {
  const count =
    args.count === undefined ? () => null : sessionCount(lane, Model, args.count, countCast)
  const find = args.find
    ? () =>
        Model.collection
          .find(findCast.filter, { ...withSession(lane, findCast), raw: true })
          .toArray()
    : () => []
  const [total, docs] = await inSession(lane, [count, find])
  return `[${total ?? 'null'},[${transformedDocs(lane, plan, docs, args, true)}]]`
}

const sessionAggregate = async (
  lane: DriverLane,
  Model: Any,
  plan: number,
  args: Any,
  countCast: Any,
) => {
  const aggregate = () =>
    Model.collection
      .aggregate(args.pipeline, { collation: args.collation, raw: true, session: lane.session })
      .toArray()
  const count =
    args.count === undefined ? () => null : sessionCount(lane, Model, args.count, countCast)
  const [docs, total] = await inSession(lane, [aggregate, count])
  return `[${total ?? 'null'},[${transformedDocs(lane, plan, docs, args, false)}]]`
}

const sessionFindOne = async (lane: DriverLane, Model: Any, plan: number, args: Any, cast: Any) => {
  const options = { ...withSession(lane, cast), raw: true }
  const [doc] = await inSession(lane, [() => Model.collection.findOne(cast.filter, options)])
  return doc ? transformedDocs(lane, plan, [doc], args, false) : 'null'
}

export const hasNear = (where: Any) => {
  if (!where) {
    return false
  }
  const constraints = flattenWhereToOperators(where)
  return constraints.some((prop: Any) => Object.keys(prop).some((key) => key === 'near'))
}

export const localeCollation = (adapter: Any, locale: Any) => {
  const localizationConfig = adapter.payload.config.localization
  const defaultLocale =
    (typeof localizationConfig === 'object' && localizationConfig?.defaultLocale) || 'en'

  return {
    locale: locale && locale !== 'all' && locale !== '*' ? locale : defaultLocale,
    ...adapter.collation,
  }
}

/**
 * mongoose-paginate-v2's `paginate(query, options)` (src/index.js) for the options db-mongodb
 * builds: the count and find queries it would create (cast by mongoose), run by the driver
 * (count first, both in flight), `leanWithId`, transform, and its result object.
 */
const lanePaginate = async (
  lane: DriverLane,
  Model: Any,
  query: Any,
  paginationOptions: Any,
  plan: number,
  adapter: Any,
) => {
  if (lane.paginate.options !== undefined) {
    throw new Fallback('global paginate options')
  }
  const options = {
    collation: {},
    lean: false,
    leanWithId: true,
    limit: 10,
    options: {},
    pagination: true,
    projection: {},
    select: '',
    useCustomCountFn: false,
    useEstimatedCount: false,
    ...paginationOptions,
  }
  query = query || {}
  const { collation, lean, leanWithId, pagination, projection, select, sort, useEstimatedCount } =
    options
  if (!lean || !leanWithId) {
    throw new Fallback('paginate without lean')
  }

  let limit = 10
  if (pagination && !isNaN(Number(options.limit))) {
    limit = parseInt(options.limit, 10) > 0 ? parseInt(options.limit, 10) : 0
  }
  const findOptions = options.options
  const queryOptions =
    Object.keys(collation).length > 0 ? { ...findOptions, collation } : findOptions
  const { limit: _l, skip: _s, ...countOptions } = queryOptions || {}

  let offset: number | undefined
  let page: Any
  let skip: number
  if (Object.hasOwn(options, 'offset')) {
    offset = parseInt(options.offset, 10)
    skip = offset
  } else if (Object.hasOwn(options, 'page')) {
    page = parseInt(options.page, 10) > 0 ? parseInt(options.page, 10) : 1
    skip = (page - 1) * limit
  } else {
    offset = 0
    page = 1
    skip = offset
  }
  if (!pagination) {
    page = 1
  }

  let count: Any = null
  let countCast: Any = null
  if (pagination) {
    if (useEstimatedCount === true) {
      countCast = castQuery(Model.estimatedDocumentCount(), countOptionKeys, true)
      count = 'estimated'
    } else if (paginationOptions.customCount) {
      countCast = castQuery(
        Model.countDocuments(query, paginationOptions.customCount),
        countOptionKeys,
      )
      count = countSpec(countCast)
    } else if (!query || Object.keys(query).length === 0) {
      countCast = castQuery(Model.estimatedDocumentCount(), countOptionKeys, true)
      count = 'estimated'
    } else {
      countCast = castQuery(Model.countDocuments(query, countOptions), countOptionKeys)
      count = countSpec(countCast)
    }
  }

  let find: Any = null
  let findCast: Any = null
  if (limit) {
    const build = () => {
      const mQuery = Model.find(query, projection, queryOptions)
      mQuery.select(select)
      mQuery.sort(sort)
      mQuery.lean(lean)
      if (pagination) {
        mQuery.skip(skip)
        mQuery.limit(limit)
      }
      return mQuery
    }
    const key = shapeKey({ lean, limit, pagination, projection, queryOptions, select, skip, sort })
    findCast = castFind(Model, query, key, build)
    find = findSpec(findCast)
  }

  const args: Record<string, unknown> = {
    collection: Model.collection.collectionName,
    find,
  }
  if (count !== null) {
    args.count = count
  }
  if (adapter.allowAdditionalKeys) {
    args.allowAdditionalKeys = true
  }
  const pageParams = { limit, offset, page, pagination }
  if (lane.capture !== undefined) {
    lane.capture.finish = 'paginate'
    lane.capture.params = pageParams
  }
  const trace = isTracing()
  const result = outcome(
    lane.session
      ? await sessionPaginate(lane, Model, plan, args, countCast, findCast)
      : await driverRead(lane, 'paginate', plan, args),
  )
  if (trace) {
    if (countCast) {
      traceCount(args.collection as string, countCast)
    }
    if (findCast) {
      traceDriverOperation(args.collection, 'find', [findCast.filter, findCast.options])
    }
  }

  return paginateResult(result, pageParams)
}

/** The result object of `lanePaginate` for the driver's `[count, docs]` and its page parameters. */
const paginateResult = (
  [rawCount, docs]: [Any, Any[]],
  {
    limit,
    offset,
    page,
    pagination,
  }: { limit: number; offset?: number; page: Any; pagination: Any },
) => {
  const total = pagination !== true ? docs.length : rawCount
  const meta: Record<string, unknown> = { totalDocs: total }
  if (typeof offset !== 'undefined') {
    meta.offset = offset
    page = Math.ceil((offset + 1) / limit)
  }
  const pages = limit > 0 ? Math.ceil(total / limit) || 1 : null
  meta.limit = total
  meta.totalPages = 1
  meta.page = page
  meta.pagingCounter = (page - 1) * limit + 1
  meta.hasPrevPage = false
  meta.hasNextPage = false
  meta.prevPage = null
  meta.nextPage = null
  if (pagination) {
    meta.limit = limit
    meta.totalPages = pages
    if (page > 1) {
      meta.hasPrevPage = true
      meta.prevPage = page - 1
    } else if (page == 1 && typeof offset !== 'undefined' && offset !== 0) {
      meta.hasPrevPage = true
      meta.prevPage = 1
    }
    if (page < (pages as number)) {
      meta.hasNextPage = true
      meta.nextPage = page + 1
    }
  }
  delete meta['false']
  if (limit == 0) {
    meta.limit = 0
    meta.totalPages = 1
    meta.page = 1
    meta.pagingCounter = 1
    meta.prevPage = null
    meta.nextPage = null
    meta.hasPrevPage = false
    meta.hasNextPage = false
  }
  return { docs, ...meta }
}

/**
 * db-mongodb's `aggregatePaginate` (utilities/aggregatePaginate.ts): the pipeline it builds and the
 * count it starts, run by the driver (`Model.aggregate` first, both in flight), plus transform and
 * its result object. Aggregation pipelines are not cast by mongoose.
 */
const laneAggregatePaginate = async ({
  adapter,
  collation,
  joinAggregation,
  lane,
  limit,
  Model,
  page,
  pagination,
  plan,
  projection,
  query,
  sort,
  sortAggregation,
  useEstimatedCount,
}: {
  adapter: Any
  collation?: Any
  joinAggregation?: Any[]
  lane: DriverLane
  limit?: number
  Model: Any
  page?: number
  pagination?: boolean
  plan: number
  projection?: Any
  query: Any
  sort?: Any
  sortAggregation?: Any[]
  useEstimatedCount?: boolean
}) => {
  const aggregation: Any[] = [{ $match: query }]
  if (sortAggregation && sortAggregation.length > 0) {
    for (const stage of sortAggregation) {
      aggregation.push(stage)
    }
  }
  if (sort) {
    const $sort: Record<string, -1 | 1> = {}
    Object.entries(sort).forEach(([key, value]) => {
      $sort[key] = value === 'desc' ? -1 : 1
    })
    aggregation.push({ $sort })
  }
  if (page) {
    aggregation.push({ $skip: (page - 1) * (limit ?? 0) })
  }
  if (limit) {
    aggregation.push({ $limit: limit })
  }
  if (joinAggregation) {
    for (const stage of joinAggregation) {
      aggregation.push(stage)
    }
  }
  if (projection) {
    aggregation.push({ $project: projection })
  }

  let count: Any = null
  let countCast: Any = null
  if (pagination !== false && limit) {
    if (useEstimatedCount) {
      // upstream passes the query as the options of `estimatedDocumentCount`
      countCast = castQuery(Model.estimatedDocumentCount(query), countOptionKeys, true)
      count = 'estimated'
    } else {
      const hint =
        adapter.disableIndexHints !== true && Object.keys(query).length === 0
          ? { _id: 1 }
          : undefined
      countCast = castQuery(
        Model.countDocuments(query, { collation, session: undefined, ...(hint ? { hint } : {}) }),
        countOptionKeys,
      )
      count = countSpec(countCast)
    }
  }

  if (Model.schema?.discriminatorMapping || Model.discriminators) {
    // mongoose's `prepareDiscriminatorPipeline` would add a stage
    throw new Fallback('aggregate on a discriminator model')
  }
  const args: Record<string, unknown> = {
    collection: Model.collection.collectionName,
    pipeline: aggregation,
  }
  if (collation !== undefined) {
    args.collation = collation
  }
  if (count !== null) {
    args.count = count
  }
  if (adapter.allowAdditionalKeys) {
    args.allowAdditionalKeys = true
  }
  if (lane.capture !== undefined) {
    lane.capture.aggregate = true
  }
  const trace = isTracing()
  const [countResult, docs] = outcome(
    lane.session
      ? await sessionAggregate(lane, Model, plan, args, countCast)
      : await driverRead(lane, 'aggregate', plan, args),
  )
  if (trace) {
    traceDriverOperation(args.collection, 'aggregate', [
      aggregation,
      { collation, session: lane.session },
    ])
    if (countCast) {
      traceCount(args.collection as string, countCast)
    }
  }

  const total = countResult === null ? docs.length : countResult
  const totalPages =
    pagination !== false && typeof limit === 'number' && limit !== 0 ? Math.ceil(total / limit) : 1
  const hasPrevPage = typeof page === 'number' && pagination !== false && page > 1
  const hasNextPage = typeof page === 'number' && pagination !== false && totalPages > page
  const pagingCounter =
    typeof page === 'number' && pagination !== false && typeof limit === 'number'
      ? (page - 1) * limit + 1
      : 1

  return {
    docs,
    hasNextPage,
    hasPrevPage,
    limit: limit ?? 0,
    nextPage: hasNextPage ? (page as number) + 1 : null,
    page,
    pagingCounter,
    prevPage: hasPrevPage ? (page as number) - 1 : null,
    totalDocs: total,
    totalPages,
  }
}

/**
 * The `paginationOptions` count part of find / findVersions / findGlobalVersions:
 * `useCustomCountFn` becomes `customCount` (the options of its `Model.countDocuments` call).
 */
export const customCountOptions = (
  adapter: Any,
  query: Any,
  useEstimatedCount: boolean,
  collation: Any,
) => {
  if (!useEstimatedCount && Object.keys(query).length === 0 && adapter.disableIndexHints !== true) {
    return { collation, hint: { _id: 1 }, session: undefined }
  }
  if (!useEstimatedCount && adapter.collation) {
    return { collation, session: undefined }
  }
  return undefined
}

/**
 * Raw-args memo: `find`, `findOne` and `count` build the read they send (upstream's
 * `buildSortParam` / `buildQuery` / `buildProjectionFromSelect` / `buildJoinAggregation`,
 * mongoose's cast, the args BSON) from their arguments, the adapter's settings and the entity's
 * config alone. A call whose arguments (`argsKey`: plain data, compared by value) and settings
 * (`envKey`) equal an earlier call's sends that call's read again, without building it.
 *
 * Why the kept read is the one the call would build:
 *
 * - The pipeline is deterministic in what the key covers: the arguments' values (the walk reads
 *   plain data properties only: no accessor or Proxy runs, see argsKey.ts), the adapter and
 *   mongoose settings it reads (`envKey`), the config and mongoose schema (not changed after init,
 *   like every plan of the lane; `Model.Query` is checked), no prototype pollution
 *   (`prototypesIntact`), and no database state: a read whose `buildQuery` needs a sub-query is
 *   never kept (the private run below may not read).
 * - A key is kept only from a private run on the lane's own copy of the arguments (`cloneArgs`,
 *   held by nothing else: no concurrent code can change it while `buildQuery` awaits), started
 *   at the read of the second call with the key and checked equal to that call's own read.
 * - Upstream's pipeline writes to its arguments: `buildSortParam` pushes the fallback sort into
 *   the `sort` array, `buildProjectionFromSelect` and `sanitizeQueryValue` can set properties. A
 *   key is kept only when that call's pipeline left its arguments as they were (same text, same
 *   objects) apart from the pushed sort, and a hit pushes that sort (in the same synchronous part
 *   of the call as upstream's push). Every write the pipeline could make to plain data either
 *   shows there or has no effect, so a hit leaves the arguments as the pipeline would.
 * - What a hit skips runs no user code: the pipeline's reads of plain data, its awaits (no I/O
 *   without sub-queries) and `getSession` (only for calls without `req.transactionID`).
 *
 * Calls in a transaction, with tracing, or with any other value pass through. One kept read in
 * 256 (every one with `PAYLOAD_MONGO_DRIVER_VERIFY`) is built again privately and compared; a
 * difference drops the key and the call runs on the mongoose lane. `PAYLOAD_MONGO_ARGS_MEMO=false`
 * turns the memo off.
 */
let isArgsMemoEnabled = process.env.PAYLOAD_MONGO_ARGS_MEMO !== 'false'

/** Turns the raw-args memo on or off (tests, A/B runs). */
export const setArgsMemo = (enabled: boolean) => {
  isArgsMemoEnabled = enabled
}

type ReadFinish = 'count' | 'findOne' | 'paginate'

/** The read a call's pipeline built, recorded at `driverRead`. */
type Capture = {
  aggregate?: boolean
  bytes?: Uint8Array
  collections?: null | string[]
  finish?: ReadFinish
  method?: ReadMethod
  /** Called at the read (a fill's real run). */
  onRead?: (capture: Capture) => void
  params?: Any
  reads: number
  /** The fallback sort the private run's pipeline pushed. */
  sortPush?: unknown
}

type MemoEntry = {
  bytes: Uint8Array
  collections: null | string[]
  finish: ReadFinish
  key: string
  method: ReadMethod
  params: Any
  Query: unknown
  sortPush: unknown
}

/** Seen once (the second call fills); never kept (the pipeline wrote to the arguments...). */
const PENDING = 0
const NEVER = 1
type MemoSlot = MemoEntry | typeof NEVER | typeof PENDING

/** Per model: kept reads by `method \0 plan \0 envKey \0 argsKey`, least recently used first. */
const argsMemos = new WeakMap<object, Map<string, MemoSlot>>()
const argsMemoLimit = 256
let argsMemoCalls = 0

export const argsMemoStats = {
  fills: 0,
  hits: 0,
  mismatches: 0,
  skipped: {} as Record<string, number>,
  verified: 0,
}

const skipMemo = (reason: string) => {
  argsMemoStats.skipped[reason] = (argsMemoStats.skipped[reason] ?? 0) + 1
}

/** Thrown at the read of a private run. */
class DryRun extends Error {}

const keepSlot = (memo: Map<string, MemoSlot>, key: string, slot: MemoSlot) => {
  memo.delete(key)
  if (memo.size >= argsMemoLimit) {
    memo.delete(memo.keys().next().value!)
  }
  memo.set(key, slot)
}

/** The settings of the adapter and mongoose the pipeline reads (they can change at runtime). */
const envKey = (lane: DriverLane, adapter: Any, Model: Any, classes: readonly unknown[]) => {
  const settings = [
    adapter.disableFallbackSort,
    adapter.disableIndexHints,
    adapter.allowAdditionalKeys,
    adapter.useJoinAggregations,
    adapter.collation,
    lane.paginate.options,
    Model.base?.options,
    Model.db?.options,
  ]
  let key = ''
  for (const setting of settings) {
    const text = settingsKey(setting, classes)
    if (text === undefined) {
      return undefined
    }
    key += `${text}|`
  }
  return key
}

const sameRead = (a: Capture | MemoEntry, b: Capture) =>
  a.method === b.method &&
  a.finish === b.finish &&
  Buffer.compare(a.bytes!, b.bytes!) === 0 &&
  argsKey(a.collections, []) === argsKey(b.collections, []) &&
  argsKey(a.params, []) === argsKey(b.params, []) &&
  a.sortPush === b.sortPush

/**
 * The read `run` builds for `copy` (the lane's own arguments), recorded and not sent, with
 * sub-queries forbidden; `undefined` when it does not reach one read (a fallback, an error, a
 * sub-query...).
 */
const privateRead = (
  lane: DriverLane,
  copy: Record<string, unknown>,
  run: (lane: DriverLane, args: Record<string, unknown>) => Promise<unknown>,
): Promise<Capture | undefined> => {
  const capture: Capture = { reads: 0 }
  const sort = copy.sort
  const sortLength = Array.isArray(sort) ? sort.length : -1
  const dry = { ...lane, capture, dryRun: true }
  return subQueriesForbidden
    .run(true, () => run(dry, copy))
    .then(
      () => undefined,
      (error) => {
        if (!(error instanceof DryRun) || capture.reads !== 1) {
          return undefined
        }
        if (sortLength >= 0 && (sort as unknown[]).length === sortLength + 1) {
          capture.sortPush = (sort as unknown[])[sortLength]
        } else if (Array.isArray(sort) && sort.length !== sortLength) {
          return undefined
        }
        return capture
      },
    )
}

const finishRead = (finish: ReadFinish, params: Any, result: Any) =>
  finish === 'paginate'
    ? paginateResult(result, params)
    : finish === 'count'
      ? { totalDocs: result }
      : result

const memoRead = async (lane: DriverLane, plan: number, entry: MemoEntry) =>
  finishRead(
    entry.finish,
    entry.params,
    outcome(
      await sendRead(lane, entry.method, plan, entry.bytes, () => entry.collections, entry.key),
    ),
  )

const verifiedRead = async (
  lane: DriverLane,
  plan: number,
  memo: Map<string, MemoSlot>,
  key: string,
  entry: MemoEntry,
  copy: Record<string, unknown>,
  run: (lane: DriverLane, args: Record<string, unknown>) => Promise<unknown>,
) => {
  const read = await privateRead(lane, copy, run)
  argsMemoStats.verified++
  if (read === undefined || !sameRead(entry, read)) {
    argsMemoStats.mismatches++
    keepSlot(memo, key, NEVER)
    if (verifyMode() === 'strict') {
      throw new Error(`driver lane args memo: the kept read of ${key.slice(0, 200)} differs`)
    }
    // the mongoose lane runs upstream's method (the arguments are as upstream's pipeline leaves them)
    throw new Fallback('args memo mismatch')
  }
  return memoRead(lane, plan, entry)
}

/**
 * The raw-args memo for a call of `kind` with the arguments `locals` (the method's own reads of
 * `args`, `sort` resolved): `undefined` to run the method as is, a lane to run it with (its read is
 * recorded: a fill), or the call's result (a kept read). `run` runs the method with other
 * arguments (the private runs).
 */
const argsMemo = (
  lane: DriverLane,
  adapter: Any,
  Model: Any,
  kind: 'count' | 'find' | 'findOne',
  plan: number,
  req: Any,
  locals: Record<string, unknown>,
  run: (lane: DriverLane, args: Record<string, unknown>) => Promise<unknown>,
): DriverLane | Promise<Any> | undefined => {
  if (
    !isArgsMemoEnabled ||
    lane.capture !== undefined ||
    lane.session ||
    lane.txn !== undefined ||
    req?.transactionID ||
    isTracing()
  ) {
    return undefined
  }
  const classes = [lane.mongoose?.Types?.ObjectId, lane.BSON?.ObjectId]
  const argsText = argsKey(locals, classes)
  if (argsText === undefined) {
    skipMemo('arguments')
    return undefined
  }
  const env = envKey(lane, adapter, Model, classes)
  if (env === undefined || !prototypesIntact()) {
    skipMemo('settings')
    return undefined
  }
  const key = `${kind}\u0000${plan}\u0000${env}\u0000${argsText}`
  let memo = argsMemos.get(Model)
  if (!memo) {
    memo = new Map()
    argsMemos.set(Model, memo)
  }
  const slot = memo.get(key)
  if (slot === undefined) {
    keepSlot(memo, key, PENDING)
    return undefined
  }
  if (slot === NEVER) {
    return undefined
  }
  if (slot === PENDING) {
    return fillLane(lane, memo, key, Model, plan, argsText, locals, classes, run)
  }
  if (slot.Query !== Model.Query) {
    memo.delete(key)
    return undefined
  }
  // most recently used last
  memo.delete(key)
  memo.set(key, slot)
  argsMemoStats.hits++
  const copy =
    verifyMode() !== 'off' || (++argsMemoCalls & 255) === 0
      ? (cloneArgs(locals, classes) as Record<string, unknown>)
      : undefined
  if (slot.sortPush !== undefined) {
    // upstream's `buildSortParam`: `sort.push(fallbackSort)`
    ;(locals.sort as unknown[]).push(slot.sortPush)
  }
  return copy === undefined
    ? memoRead(lane, plan, slot)
    : verifiedRead(lane, plan, memo, key, slot, copy, run)
}

/**
 * The lane of the second call with `key`: at its read, if its pipeline left the arguments as
 * they were (but a pushed sort), the same read is built privately from a copy of them and kept
 * when both are equal.
 */
const fillLane = (
  lane: DriverLane,
  memo: Map<string, MemoSlot>,
  key: string,
  Model: Any,
  plan: number,
  argsText: string,
  locals: Record<string, unknown>,
  classes: readonly unknown[],
  run: (lane: DriverLane, args: Record<string, unknown>) => Promise<unknown>,
): DriverLane | undefined => {
  const copy = cloneArgs(locals, classes) as Record<string, unknown>
  if (argsKey(copy, classes) !== argsText) {
    skipMemo('copy')
    keepSlot(memo, key, NEVER)
    return undefined
  }
  const objects = objectsOf(locals)
  const sort = locals.sort
  const sortLength = Array.isArray(sort) ? sort.length : -1
  const onRead = (capture: Capture) => {
    let after = locals
    let sortPush: unknown
    if (sortLength >= 0 && (sort as unknown[]).length === sortLength + 1) {
      sortPush = (sort as unknown[])[sortLength]
      after = { ...locals, sort: (sort as unknown[]).slice(0, sortLength) }
    }
    if (
      capture.reads !== 1 ||
      capture.aggregate ||
      capture.finish === undefined ||
      argsKey(after, classes) !== argsText ||
      !sameObjects(objectsOf(locals), objects)
    ) {
      skipMemo(capture.aggregate ? 'aggregate' : 'pipeline')
      keepSlot(memo, key, NEVER)
      return
    }
    const real: Capture = { ...capture, sortPush }
    void privateRead(lane, copy, run).then((read) => {
      if (memo.get(key) !== PENDING) {
        return
      }
      if (read === undefined || !sameRead(real, read)) {
        skipMemo('private run')
        keepSlot(memo, key, NEVER)
        return
      }
      argsMemoStats.fills++
      keepSlot(memo, key, {
        bytes: read.bytes!,
        collections: read.collections!,
        finish: read.finish!,
        key: readKey(read.method!, plan, read.bytes!),
        method: read.method!,
        params: read.params,
        Query: Model.Query,
        sortPush: read.sortPush,
      })
    })
  }
  return { ...lane, capture: { onRead, reads: 0 } }
}

const find = async function find(this: Any, lane: DriverLane, args: Any) {
  const {
    collection: collectionSlug,
    draftsEnabled,
    joins = {},
    limit = 0,
    locale,
    page,
    pagination,
    projection,
    req,
    select,
    sort: sortArg,
    where = {},
  } = args
  const { collectionConfig, Model } = getCollection({ adapter: this, collectionSlug })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  if (!this.useJoinAggregations && joins && Object.keys(joins).length > 0) {
    throw new Fallback('resolveJoins')
  }
  const plan = planFor(
    lane,
    'collection',
    collectionConfig,
    this.payload.config,
    () => collectionConfig.fields,
  )
  const memo = argsMemo(
    lane,
    this,
    Model,
    'find',
    plan,
    req,
    {
      draftsEnabled,
      joins,
      limit,
      locale,
      page,
      pagination,
      projection,
      select,
      sort: sortArg || collectionConfig.defaultSort,
      where,
    },
    (lane, copy) => find.call(this, lane, { ...copy, collection: collectionSlug }),
  )
  if (memo instanceof Promise) {
    return memo
  }
  if (memo !== undefined) {
    lane = memo
  }

  const hasNearConstraint = hasNear(where)
  const sortAggregation: Any[] = []
  let sort
  if (!hasNearConstraint) {
    sort = buildSortParam({
      adapter: this,
      config: this.payload.config,
      fields: collectionConfig.flattenedFields,
      locale,
      sort: sortArg || collectionConfig.defaultSort,
      sortAggregation,
      timestamps: collectionConfig.timestamps || false,
    })
  }
  const query = await buildQuery({
    adapter: this,
    collectionSlug,
    fields: collectionConfig.flattenedFields,
    locale,
    where,
  })
  await getSession(this, req)

  const useEstimatedCount = hasNearConstraint || !query || Object.keys(query).length === 0
  const paginationOptions: Any = {
    lean: true,
    leanWithId: true,
    options: { session: undefined },
    page,
    pagination,
    projection,
    sort,
    useEstimatedCount,
  }
  if (select) {
    paginationOptions.projection = buildProjectionFromSelect({
      adapter: this,
      fields: collectionConfig.flattenedFields,
      select,
    })
  }
  if (this.collation) {
    paginationOptions.collation = localeCollation(this, locale)
  }
  const customCount = customCountOptions(
    this,
    query,
    useEstimatedCount,
    paginationOptions.collation,
  )
  if (customCount) {
    paginationOptions.customCount = customCount
  }
  if (limit >= 0) {
    paginationOptions.limit = limit
    paginationOptions.options.limit = limit
    if (limit === 0) {
      paginationOptions.pagination = false
    }
  }

  const aggregate = await buildJoinAggregation({
    adapter: this,
    collection: collectionSlug,
    collectionConfig,
    draftsEnabled,
    joins,
    locale,
    projection: paginationOptions.projection,
    query,
  })
  if (aggregate.length > 0 || sortAggregation.length > 0) {
    return laneAggregatePaginate({
      adapter: this,
      collation: paginationOptions.collation,
      joinAggregation: aggregate,
      lane,
      limit: paginationOptions.limit,
      Model,
      page: paginationOptions.page,
      pagination: paginationOptions.pagination,
      plan,
      projection: paginationOptions.projection,
      query,
      sort: paginationOptions.sort,
      sortAggregation,
      useEstimatedCount: paginationOptions.useEstimatedCount,
    })
  }
  return lanePaginate(lane, Model, query, paginationOptions, plan, this)
}

const findOne = async function findOne(this: Any, lane: DriverLane, args: Any) {
  const { collection: collectionSlug, draftsEnabled, joins, locale, req, select, where = {} } = args
  const { collectionConfig, Model } = getCollection({ adapter: this, collectionSlug })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  if (!this.useJoinAggregations && joins && Object.keys(joins).length > 0) {
    throw new Fallback('resolveJoins')
  }
  const plan = planFor(
    lane,
    'collection',
    collectionConfig,
    this.payload.config,
    () => collectionConfig.fields,
  )
  const memo = argsMemo(
    lane,
    this,
    Model,
    'findOne',
    plan,
    req,
    { draftsEnabled, joins, locale, select, where },
    (lane, copy) => findOne.call(this, lane, { ...copy, collection: collectionSlug }),
  )
  if (memo instanceof Promise) {
    return memo
  }
  if (memo !== undefined) {
    lane = memo
  }

  const query = await buildQuery({
    adapter: this,
    collectionSlug,
    fields: collectionConfig.flattenedFields,
    locale,
    where,
  })
  const projection = buildProjectionFromSelect({
    adapter: this,
    fields: collectionConfig.flattenedFields,
    select,
  })
  const aggregate = await buildJoinAggregation({
    adapter: this,
    collection: collectionSlug,
    collectionConfig,
    draftsEnabled,
    joins,
    locale,
    projection,
    query,
  })
  await getSession(this, req)
  if (aggregate.length > 0) {
    const { docs } = await laneAggregatePaginate({
      adapter: this,
      joinAggregation: aggregate,
      lane,
      limit: 1,
      Model,
      pagination: false,
      plan,
      projection,
      query,
    })
    return docs[0] ?? null
  }
  const options: Any = { lean: true, session: undefined }
  options.projection = projection
  const cast = castQuery(Model.findOne(query, {}, options), findOptionKeys)
  return laneFindOne(lane, Model, cast, plan, this)
}

const laneFindOne = async (lane: DriverLane, Model: Any, cast: Any, plan: number, adapter: Any) => {
  const args: Record<string, unknown> = {
    collection: Model.collection.collectionName,
    find: findSpec(cast),
  }
  if (adapter.allowAdditionalKeys) {
    args.allowAdditionalKeys = true
  }
  if (lane.capture !== undefined) {
    lane.capture.finish = 'findOne'
  }
  const trace = isTracing()
  const result = outcome(
    lane.session
      ? await sessionFindOne(lane, Model, plan, args, cast)
      : await driverRead(lane, 'findOne', plan, args),
  )
  if (trace) {
    traceDriverOperation(args.collection, 'findOne', [cast.filter, cast.options])
    traceDriverOperation(args.collection, 'find', [
      cast.filter,
      { ...cast.options, singleBatch: true },
    ])
  }
  return result
}

/** count / countVersions / countGlobalVersions after `buildQuery`. */
const laneCount = async ({
  adapter,
  hasNearConstraint,
  lane,
  locale,
  Model,
  query,
  req,
}: {
  adapter: Any
  hasNearConstraint: boolean
  lane: DriverLane
  locale: Any
  Model: Any
  query: Any
  req: Any
}) => {
  const useEstimatedCount = hasNearConstraint || !query || Object.keys(query).length === 0
  await getSession(adapter, req)
  // in a transaction the session I/O carries the session (`sessionCount`)
  const options: Any = { session: undefined }
  if (adapter.collation) {
    options.collation = localeCollation(adapter, locale)
  }
  if (!useEstimatedCount && Object.keys(query).length === 0 && adapter.disableIndexHints !== true) {
    options.hint = { _id: 1 }
  }
  let count: Any
  let countCast: Any
  if (useEstimatedCount) {
    countCast = castQuery(
      Model.estimatedDocumentCount({ session: options.session }),
      countOptionKeys,
      true,
    )
    count = 'estimated'
  } else {
    countCast = castQuery(Model.countDocuments(query, options), countOptionKeys)
    count = countSpec(countCast)
  }
  const args = { collection: Model.collection.collectionName, count }
  if (lane.session) {
    const [totalDocs] = await inSession(lane, [sessionCount(lane, Model, count, countCast)])
    if (isTracing()) {
      traceCount(args.collection, countCast)
    }
    return { totalDocs }
  }
  if (lane.txn !== undefined && count === 'estimated') {
    // the `count` command is not allowed in a transaction: the mongoose lane reproduces upstream
    throw new Fallback('estimated count in a transaction')
  }
  if (isTracing()) {
    traceCount(args.collection, countCast)
  }
  if (lane.capture !== undefined) {
    lane.capture.finish = 'count'
  }
  const totalDocs = outcome(await driverRead(lane, 'count', -1, args))
  return { totalDocs }
}

const count = async function count(this: Any, lane: DriverLane, args: Any) {
  const { collection: collectionSlug, locale, req, where = {} } = args
  const { collectionConfig, Model } = getCollection({ adapter: this, collectionSlug })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  const memo = argsMemo(lane, this, Model, 'count', -1, req, { locale, where }, (lane, copy) =>
    count.call(this, lane, { ...copy, collection: collectionSlug }),
  )
  if (memo instanceof Promise) {
    return memo
  }
  if (memo !== undefined) {
    lane = memo
  }
  const hasNearConstraint = hasNear(where)
  const query = await buildQuery({
    adapter: this,
    collectionSlug,
    fields: collectionConfig.flattenedFields,
    locale,
    where,
  })
  return laneCount({ adapter: this, hasNearConstraint, lane, locale, Model, query, req })
}

/** `sanitizeGroupID` of db-mongodb findDistinct.ts (module-private there). */
const sanitizeGroupID = (id: any) => {
  if (id && typeof id === 'object' && '_field' in id) {
    return id._field
  }
  return id
}

/** `getSortAggregation` of db-mongodb findDistinct.ts (module-private there). */
const getSortAggregation = ({
  fieldPath,
  hasSortAggregationAndHasMany,
  sortDirection,
  sortProperty,
}: {
  fieldPath: string
  hasSortAggregationAndHasMany: boolean
  sortDirection: -1 | 1
  sortProperty: string
}): Record<string, -1 | 1> => {
  let resolvedSortProperty: string
  if (hasSortAggregationAndHasMany) {
    if (sortProperty === fieldPath) {
      resolvedSortProperty = `_id._field`
    } else {
      resolvedSortProperty = `_id._sort`
    }
  } else {
    resolvedSortProperty = sortProperty === fieldPath ? '_id' : '_sort'
  }
  return { [`${resolvedSortProperty}`]: sortDirection }
}

/**
 * db-mongodb's findDistinct.ts statement by statement, with `Model.aggregate(pipeline, { session })`
 * on the Rust driver (the documents come back as BSON and are decoded by the driver's js-bson, as
 * the Node driver decodes them for mongoose). Inside a transaction the call runs on the mongoose
 * lane (upstream's method).
 */
const findDistinct = async function findDistinct(this: Any, lane: DriverLane, args: Any) {
  if (lane.session || lane.txn !== undefined) {
    throw new Fallback('findDistinct in a transaction')
  }
  const { collectionConfig, Model } = getCollection({
    adapter: this,
    collectionSlug: args.collection,
  })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  if (isDiscriminatorModel(Model)) {
    // mongoose's `prepareDiscriminatorPipeline` would add a stage
    throw new Fallback('aggregate on a discriminator model')
  }

  const { where = {} } = args

  let sortAggregation: Any[] = []

  const sort = buildSortParam({
    adapter: this,
    config: this.payload.config,
    fields: collectionConfig.flattenedFields,
    locale: args.locale,
    sort: args.sort ?? args.field,
    sortAggregation,
    timestamps: true,
  })

  const query = await buildQuery({
    adapter: this,
    collectionSlug: args.collection,
    fields: collectionConfig.flattenedFields,
    locale: args.locale,
    where,
  })

  const fieldPathResult = getFieldByPath({
    config: this.payload.config,
    fields: collectionConfig.flattenedFields,
    includeRelationships: true,
    path: args.field,
  })
  let fieldPath = args.field
  if (fieldPathResult?.pathHasLocalized && args.locale) {
    fieldPath = fieldPathResult.localizedPath.replace('<locale>', args.locale)
  }

  const page = args.page || 1

  let sortProperty = Object.keys(sort)[0]!
  const sortDirection = sort[sortProperty] === 'asc' ? 1 : -1

  let currentFields = collectionConfig.flattenedFields
  let foundField: Any = null

  let rels: {
    fieldPath: string
    relationTo: string
  }[] = []

  let tempPath = ''
  let insideRelation = false

  const segments = args.field.split('.')

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    const field = currentFields.find((e: Any) => e.name === segment)
    if (rels.length) {
      insideRelation = true
    }

    if (!field) {
      break
    }

    if (tempPath) {
      tempPath = `${tempPath}.${field.name}`
    } else {
      tempPath = field.name
    }

    if ('flattenedFields' in field) {
      currentFields = field.flattenedFields
      continue
    }

    if (
      (field.type === 'relationship' || field.type === 'upload') &&
      typeof field.relationTo === 'string'
    ) {
      if (i === segments.length - 2 && segments[i + 1] === 'id') {
        foundField = field
        fieldPath = tempPath
        break
      }
      rels.push({ fieldPath: tempPath, relationTo: field.relationTo })
      currentFields = this.payload.collections[field.relationTo]?.config.flattenedFields
      continue
    }
    foundField = field
  }

  const resolvedField = foundField || fieldPathResult?.field
  const isHasManyValue = resolvedField && 'hasMany' in resolvedField && resolvedField

  let relationLookup: Any[] | null = null

  if (!insideRelation) {
    rels = []
  }

  if (rels.length) {
    if (sortProperty.startsWith('_')) {
      const sortWithoutRelationPrefix = sortProperty.replace(/^_+/, '')
      const lastFieldPath = rels.at(-1)?.fieldPath as string
      if (sortWithoutRelationPrefix.startsWith(lastFieldPath)) {
        sortProperty = sortWithoutRelationPrefix
      }
    }
    relationLookup = []
    for (const { fieldPath, relationTo } of rels) {
      sortAggregation = sortAggregation.filter((each) => {
        if ('$lookup' in each && each.$lookup.as.replace(/^_+/, '') === fieldPath) {
          return false
        }

        return true
      })
      const { collectionConfig: foreignCollectionConfig, Model: foreignModel } = getCollection({
        adapter: this,
        collectionSlug: relationTo,
      })
      const relatedAccess = args.relatedAccess?.[fieldPath]
      const relatedAccessQuery = relatedAccess
        ? await buildQuery({
            adapter: this,
            collectionSlug: relationTo,
            fields: foreignCollectionConfig.flattenedFields,
            locale: args.locale,
            where: relatedAccess,
          })
        : null

      relationLookup.push({
        $lookup: {
          as: fieldPath,
          from: foreignModel.collection.name,
          ...(relatedAccessQuery
            ? {
                let: { relatedIDs: `$${fieldPath}` },
                pipeline: [
                  {
                    $match: {
                      $and: [
                        {
                          $expr: {
                            $cond: {
                              else: { $eq: ['$_id', '$$relatedIDs'] },
                              if: { $isArray: '$$relatedIDs' },
                              then: { $in: ['$_id', '$$relatedIDs'] },
                            },
                          },
                        },
                        relatedAccessQuery,
                      ],
                    },
                  },
                ],
              }
            : {
                foreignField: '_id',
                localField: fieldPath,
              }),
        },
      })
      relationLookup.push({ $unwind: `$${fieldPath}` })
    }
  }

  let $unwind: any = ''
  let $group: any = null
  if (
    isHasManyValue &&
    sortAggregation.length &&
    sortAggregation[0] &&
    '$lookup' in sortAggregation[0]
  ) {
    $unwind = { path: `$${sortAggregation[0].$lookup.as}`, preserveNullAndEmptyArrays: true }
    $group = {
      _id: {
        _field: `$${sortAggregation[0].$lookup.as}._id`,
        _sort: `$${sortProperty}`,
      },
    }
  } else if (isHasManyValue) {
    $unwind = { path: `$${args.field}`, preserveNullAndEmptyArrays: true }
  }

  if (!$group) {
    $group = {
      _id: `$${fieldPath}`,
      ...(sortProperty === fieldPath
        ? {}
        : {
            _sort: { $max: `$${sortProperty}` },
          }),
    }
  }

  const pipeline: Any[] = [
    {
      $match: query,
    },
    ...(sortAggregation.length > 0 ? sortAggregation : []),
    ...(relationLookup?.length ? relationLookup : []),
    ...($unwind
      ? [
          {
            $unwind,
          },
        ]
      : []),
    {
      $group,
    },
    {
      $sort: getSortAggregation({
        fieldPath,
        hasSortAggregationAndHasMany: Boolean(isHasManyValue) && Boolean(sortAggregation.length),
        sortDirection,
        sortProperty,
      }),
    },
  ]

  // upstream's `getSession(this, args.req)`: no session outside a transaction (checked above)
  const aggregate = (stages: Any[]) => driverAggregate(lane, Model, stages)

  const getValues = async () => {
    return aggregate(pipeline).then((res: Any[]) =>
      res.map((each) => ({
        [args.field]: JSON.parse(JSON.stringify(sanitizeGroupID(each._id))),
      })),
    )
  }

  if (args.limit) {
    pipeline.push({
      $skip: (page - 1) * args.limit,
    })
    pipeline.push({ $limit: args.limit })

    const countPipeline: Any[] = [
      {
        $match: query,
      },
      ...(sortAggregation.length > 0 ? sortAggregation : []),
      ...(relationLookup?.length ? relationLookup : []),
      ...($unwind
        ? [
            {
              $unwind,
            },
          ]
        : []),
      {
        $group,
      },
      { $count: 'count' },
    ]

    const totalDocs = await aggregate(countPipeline).then((res: Any[]) => res[0]?.count ?? 0)
    const totalPages = Math.ceil(totalDocs / args.limit)
    const hasPrevPage = page > 1
    const hasNextPage = totalPages > page
    const pagingCounter = (page - 1) * args.limit + 1

    return {
      hasNextPage,
      hasPrevPage,
      limit: args.limit,
      nextPage: hasNextPage ? page + 1 : null,
      page,
      pagingCounter,
      prevPage: hasPrevPage ? page - 1 : null,
      totalDocs,
      totalPages,
      values: await getValues(),
    }
  }

  const values = await getValues()

  return {
    hasNextPage: false,
    hasPrevPage: false,
    limit: 0,
    page: 1,
    pagingCounter: 1,
    totalDocs: values.length,
    totalPages: 1,
    values,
  }
}

const isDiscriminatorModel = (Model: Any) =>
  Boolean(Model.schema?.discriminatorMapping || Model.discriminators)

/**
 * `Model.aggregate(stages, { session: undefined })` outside a transaction (mongoose sends the
 * Node driver's `aggregate(stages, { session: undefined })`), on the Rust driver: the documents,
 * decoded by js-bson with the Node driver's defaults.
 */
const driverAggregate = async (lane: DriverLane, Model: Any, stages: Any[]) => {
  const collection = Model.collection.collectionName
  const bytes = await driverRead(lane, 'aggregateRaw', -1, {
    collection,
    pipeline: stages,
  }).catch((error: Error) => {
    throw new Fallback(`driver: ${error.message}`)
  })
  if (isTracing()) {
    traceDriverOperation(collection, 'aggregate', [stages, { session: undefined }])
  }
  return lane.BSON.deserialize(bytes).docs
}

const countVersions = async function countVersions(this: Any, lane: DriverLane, args: Any) {
  const { collection: collectionSlug, locale, req, where = {} } = args
  const { collectionConfig, Model } = getCollection({
    adapter: this,
    collectionSlug,
    versions: true,
  })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  const hasNearConstraint = hasNear(where)
  const query = await buildQuery({
    adapter: this,
    fields: buildVersionCollectionFields(this.payload.config, collectionConfig, true),
    locale,
    where,
  })
  return laneCount({ adapter: this, hasNearConstraint, lane, locale, Model, query, req })
}

const countGlobalVersions = async function countGlobalVersions(
  this: Any,
  lane: DriverLane,
  args: Any,
) {
  const { global: globalSlug, locale, req, where = {} } = args
  const { globalConfig, Model } = getGlobal({ adapter: this, globalSlug, versions: true })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  const hasNearConstraint = hasNear(where)
  const query = await buildQuery({
    adapter: this,
    fields: buildVersionGlobalFields(this.payload.config, globalConfig, true),
    locale,
    where,
  })
  return laneCount({ adapter: this, hasNearConstraint, lane, locale, Model, query, req })
}

/** findVersions / findGlobalVersions after the entity lookup. */
const laneFindVersions = async ({
  adapter,
  args,
  fields,
  lane,
  Model,
  plan,
}: {
  adapter: Any
  args: Any
  fields: Any[]
  lane: DriverLane
  Model: Any
  plan: number
}) => {
  const { limit = 0, locale, page, pagination, req, select, sort: sortArg, where = {} } = args
  const hasNearConstraint = hasNear(where)
  let sort
  if (!hasNearConstraint) {
    sort = buildSortParam({
      adapter,
      config: adapter.payload.config,
      fields,
      locale,
      sort: sortArg || '-updatedAt',
      timestamps: true,
    })
  }
  const query = await buildQuery({ adapter, fields, locale, where })
  await getSession(adapter, req)
  const skip = typeof page === 'number' && page > 1 ? (page - 1) * (limit || 0) : undefined
  const options: Any = { limit, session: undefined, skip }
  const useEstimatedCount = hasNearConstraint || !query || Object.keys(query).length === 0
  const paginationOptions: Any = {
    lean: true,
    leanWithId: true,
    limit,
    options,
    page,
    pagination,
    projection: buildProjectionFromSelect({ adapter, fields, select }),
    sort,
    useEstimatedCount,
  }
  if (adapter.collation) {
    paginationOptions.collation = localeCollation(adapter, locale)
  }
  const customCount = customCountOptions(
    adapter,
    query,
    useEstimatedCount,
    paginationOptions.collation,
  )
  if (customCount) {
    paginationOptions.customCount = customCount
  }
  if (limit >= 0) {
    paginationOptions.limit = limit
    paginationOptions.options.limit = limit
    if (limit === 0) {
      paginationOptions.pagination = false
    }
  }
  return lanePaginate(lane, Model, query, paginationOptions, plan, adapter)
}

const findVersions = async function findVersions(this: Any, lane: DriverLane, args: Any) {
  const { collectionConfig, Model } = getCollection({
    adapter: this,
    collectionSlug: args.collection,
    versions: true,
  })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  const config = this.payload.config
  const plan = planFor(lane, 'versions', collectionConfig, config, () =>
    buildVersionCollectionFields(config, collectionConfig),
  )
  return laneFindVersions({
    adapter: this,
    args,
    fields: buildVersionCollectionFields(config, collectionConfig, true),
    lane,
    Model,
    plan,
  })
}

const findGlobalVersions = async function findGlobalVersions(
  this: Any,
  lane: DriverLane,
  args: Any,
) {
  const { globalConfig, Model } = getGlobal({
    adapter: this,
    globalSlug: args.global,
    versions: true,
  })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  const config = this.payload.config
  const plan = planFor(lane, 'globalVersions', globalConfig, config, () =>
    buildVersionGlobalFields(config, globalConfig),
  )
  return laneFindVersions({
    adapter: this,
    args,
    fields: buildVersionGlobalFields(config, globalConfig, true),
    lane,
    Model,
    plan,
  })
}

const findGlobal = async function findGlobal(this: Any, lane: DriverLane, args: Any) {
  const { slug: globalSlug, locale, req, select, where = {} } = args
  const { globalConfig, Model } = getGlobal({ adapter: this, globalSlug })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  const plan = planFor(lane, 'global', globalConfig, this.payload.config, () => globalConfig.fields)
  const fields = globalConfig.flattenedFields
  const query = await buildQuery({
    adapter: this,
    fields,
    globalSlug,
    locale,
    where: combineQueries({ globalType: { equals: globalSlug } }, where),
  })
  const projection = buildProjectionFromSelect({ adapter: this, fields, select })
  await getSession(this, req)
  // in a transaction the session I/O carries the session (`laneFindOne`)
  const options: Any = { lean: true, select: projection, session: undefined }
  const cast = castQuery(Model.findOne(query, {}, options), findOptionKeys)
  return laneFindOne(lane, Model, cast, plan, this)
}

const queryDrafts = async function queryDrafts(this: Any, lane: DriverLane, args: Any) {
  const {
    collection: collectionSlug,
    joins,
    limit,
    locale,
    page,
    pagination,
    req,
    select,
    sort: sortArg,
    where = {},
  } = args
  const { collectionConfig, Model } = getCollection({
    adapter: this,
    collectionSlug,
    versions: true,
  })
  if (!isPristineModel(lane, Model)) {
    throw new Fallback('model not pristine')
  }
  if (!this.useJoinAggregations && joins && Object.keys(joins).length > 0) {
    throw new Fallback('resolveJoins')
  }
  const config = this.payload.config
  const plan = planFor(lane, 'versions', collectionConfig, config, () =>
    buildVersionCollectionFields(config, collectionConfig),
  )

  let hasNearConstraint
  let sort
  if (where) {
    hasNearConstraint = hasNear(where)
  }
  const fields = buildVersionCollectionFields(config, collectionConfig, true)
  const sortAggregation: Any[] = []
  if (!hasNearConstraint) {
    sort = buildSortParam({
      adapter: this,
      config,
      fields,
      locale,
      sort: sortArg || collectionConfig.defaultSort,
      sortAggregation,
      timestamps: true,
      versions: true,
    })
  }
  const combinedWhere = combineQueries({ latest: { equals: true } }, where)
  const versionQuery = await buildQuery({ adapter: this, fields, locale, where: combinedWhere })
  const projection = buildProjectionFromSelect({ adapter: this, fields, select })
  await getSession(this, req)
  const options: Any = { session: undefined }
  const useEstimatedCount =
    hasNearConstraint || !versionQuery || Object.keys(versionQuery).length === 0
  const paginationOptions: Any = {
    lean: true,
    leanWithId: true,
    options,
    page,
    pagination,
    projection,
    sort,
    useEstimatedCount,
  }
  if (this.collation) {
    paginationOptions.collation = localeCollation(this, locale)
  }
  if (
    !useEstimatedCount &&
    Object.keys(versionQuery).length === 0 &&
    this.disableIndexHints !== true
  ) {
    paginationOptions.customCount = {
      collation: paginationOptions.collation,
      hint: { _id: 1 },
      session: undefined,
    }
  }
  if (limit && limit > 0) {
    paginationOptions.limit = limit
    paginationOptions.options.limit = limit
  }

  let result
  const aggregate = await buildJoinAggregation({
    adapter: this,
    collection: collectionSlug,
    collectionConfig,
    joins,
    locale,
    projection,
    query: versionQuery,
    versions: true,
  })
  if (aggregate.length > 0 || sortAggregation.length > 0) {
    result = await laneAggregatePaginate({
      adapter: this,
      collation: paginationOptions.collation,
      joinAggregation: aggregate,
      lane,
      limit: paginationOptions.limit,
      Model,
      page: paginationOptions.page,
      pagination: paginationOptions.pagination,
      plan,
      projection: paginationOptions.projection,
      query: versionQuery,
      sort: paginationOptions.sort,
      sortAggregation,
      useEstimatedCount: paginationOptions.useEstimatedCount,
    })
  } else {
    result = await lanePaginate(lane, Model, versionQuery, paginationOptions, plan, this)
  }
  for (let i = 0; i < result.docs.length; i++) {
    const id = result.docs[i].parent
    result.docs[i] = result.docs[i].version ?? {}
    result.docs[i].id = id
  }
  return result
}

const implementations: Record<
  LaneMethod,
  (this: Any, lane: DriverLane, args: Any) => Promise<Any>
> = {
  count,
  countGlobalVersions,
  countVersions,
  find,
  findDistinct,
  findGlobal,
  findGlobalVersions,
  findOne,
  findVersions,
  queryDrafts,
}

/**
 * The adapter method `method` on the driver lane: `lane(adapter)` gives the adapter's lane (or
 * `undefined`), `fallback` is the method of the mongoose lane (called with the same `this` and
 * arguments whenever the call cannot be served by the driver).
 */
/** Whether `req` runs in a transaction with a live session; a promise only for a pending `transactionID`. */
const hasTransactionSession = (lane: DriverLane, req: Any) => {
  const transactionID = req?.transactionID
  if (!transactionID) {
    return false
  }
  if (transactionID instanceof Promise) {
    return getSession(lane.view, req).then(Boolean)
  }
  return Boolean(lane.view.sessions[transactionID]?.inTransaction())
}

export const createLaneMethod = ({
  fallback,
  lane: laneOf,
  method,
}: {
  fallback: (this: Any, args: Any) => Promise<Any>
  lane: (adapter: Any) => DriverLane | undefined
  method: LaneMethod
}) => {
  const implementation = implementations[method]
  return async function (this: Any, args: Any) {
    const lane = laneOf(this)
    if (!lane) {
      fallbackTo(method, 'no driver client')
      return fallback.call(this, args)
    }
    // the prototype's (rustTxn.ts) and the hooked write lane's (src/fuse-write/hooked.ts)
    const rustSession = rustSessionOf(lane, args?.req)
    if (rustSession) {
      try {
        const result = await implementation.call(lane.view, { ...lane, txn: rustSession.txn }, args)
        laneStats.served[method] = (laneStats.served[method] ?? 0) + 1
        return result
      } catch (error) {
        if (error instanceof Fallback) {
          // the mongoose lane runs in the same transaction (its session is the stand-in)
          fallbackTo(method, `rust transaction: ${error.reason}`)
          return fallback.call(this, args)
        }
        throw error
      }
    }
    // a session (mongoose's) exists only inside a transaction; a promise `transactionID` resolving
    // to null (transactions disabled) is none: upstream's getSession decides, like upstream's call.
    // A settled `transactionID` is decided synchronously, so the method's synchronous prefix (its
    // argument mutations before the first await) runs in the same tick as upstream's.
    const inTransaction = hasTransactionSession(lane, args?.req)
    let session: Any
    if (inTransaction instanceof Promise ? await inTransaction : inTransaction) {
      if (!isSessionIoEnabled) {
        fallbackTo(method, 'transaction')
        return fallback.call(this, args)
      }
      // a settled `transactionID` is read synchronously (the method's synchronous prefix runs in
      // the same tick as upstream's)
      const transactionID = args.req.transactionID
      session =
        transactionID instanceof Promise
          ? await getSession(lane.view, args.req)
          : lane.view.sessions[transactionID]
    }
    const blocked = mongooseBlocksLane(lane, lane.mongoose)
    if (blocked) {
      fallbackTo(method, blocked)
      return fallback.call(this, args)
    }
    try {
      const result = await implementation.call(
        lane.view,
        session
          ? { ...lane, session }
          : lane.speculation && args?.req
            ? { ...lane, req: args.req }
            : lane,
        args,
      )
      laneStats.served[method] = (laneStats.served[method] ?? 0) + 1
      if (session) {
        laneStats.inTransaction[method] = (laneStats.inTransaction[method] ?? 0) + 1
      }
      if (verifyMode() !== 'off') {
        await verifyResult({
          lane: result,
          method,
          reference: await fallback.call(this, args),
          rerun: () => implementation.call(lane.view, lane, args),
        })
      }
      return result
    } catch (error) {
      if (error instanceof Fallback) {
        fallbackTo(method, error.reason.startsWith('driver:') ? 'driver error' : error.reason)
        return fallback.call(this, args)
      }
      throw error
    }
  }
}
