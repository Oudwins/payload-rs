import { types } from 'node:util'

/**
 * Fused read lanes (packages/engine-rs/FUSE_CONTRACT.md): `find`, `findByID` and `count` of a
 * collection whose read path holds no user JS run as one native call (crates/payload-fuse) and
 * are materialized with one `JSON.parse`. Called by the read operation drop-ins of
 * `../ops/index.ts`: each entry returns the operation's promise, or `undefined` when the call
 * must run on the exact lane (a guard failed, or the native lane bailed).
 *
 * `PAYLOAD_RS_FUSE`: unset / `on` (default), `off`, `shadow` (every fused call is compared with
 * the exact lane, whose result is returned).
 */
import type { RequestText } from '../compile/index.js'
import type { CollectionPlan } from './plan.js'
import type { FusedTarget } from './targets.js'

import { sanitizeSortQuery } from '../../../payload/src/collections/operations/utilities/sanitizeSortQuery.js'
import { combineQueries } from '../../../payload/src/database/combineQueries.js'
import { appendNonTrashedFilter } from '../../../payload/src/utilities/appendNonTrashedFilter.js'
import { getSelectMode } from '../../../payload/src/utilities/getSelectMode.js'
import { hasDraftsEnabled } from '../../../payload/src/utilities/getVersionsConfig.js'
import { sanitizeFallbackLocale } from '../../../payload/src/utilities/sanitizeFallbackLocale.js'
import { sanitizeSelect } from '../../../payload/src/utilities/sanitizeSelect.js'
import { appendVersionToQueryKey } from '../../../payload/src/versions/drafts/appendVersionToQueryKey.js'
import { getQueryDraftsSelect } from '../../../payload/src/versions/drafts/getQueryDraftsSelect.js'
import { getQueryDraftsSort } from '../../../payload/src/versions/drafts/getQueryDraftsSort.js'
import { laneRequestSpec, requestSnapshotText } from '../compile/index.js'
import { getNativeEngine } from '../native.js'
import { createFunctionRegistry, serializeForEngine } from '../serialize.js'
import { compiledAccess, draftReadPermissions, laneFieldAccess } from './access.js'
import {
  type GraphQLRelations,
  graphQLRelationsRequest,
  settleGraphQLRelations,
} from './graphqlRelations.js'
import { hasDataProperties, isInertTree, isPlainDataObject, isPlainObject } from './inert.js'
import { fusedJoinQuery, hasJoins, noteAccessWhere, noteAccessWhereBail } from './joins.js'
import { getCollectionPlan, getGlobalPlan, getHookedCollectionPlan, isUploadsOff } from './plan.js'
import {
  comparePopulated,
  materializePopulated,
  populatedResult,
  type PopulationContext,
  populationRequest,
  settleCanonical,
} from './populate.js'
import { canonical, firstDifference } from './shadow.js'
import { count, recordDiff, stats } from './stats.js'
import { getFusedTarget } from './targets.js'
import { isAcceptedWhere } from './where.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

export { canonicalResult } from './populate.js'
export { getFusedCallCount, stats as fuseStats } from './stats.js'
export { registerFusedTarget } from './targets.js'

type FuseMode = 'off' | 'on' | 'shadow'

const mode: FuseMode =
  process.env.PAYLOAD_RS_FUSE === 'off'
    ? 'off'
    : process.env.PAYLOAD_RS_FUSE === 'shadow'
      ? 'shadow'
      : 'on'

type Exact = () => Promise<Any>
type Op = 'count' | 'find' | 'findByID' | 'findGlobal'

/**
 * A call the fused lane serves: its request (FUSE_CONTRACT.md section 4), its backend and what
 * the backend's `run` takes besides the request.
 */
type Fused = {
  /**
   * The compiled functions the request may evaluate (`FnId`s: field read access, population's
   * access), set for the reads of a write's result (a fused write decides with them whether its
   * result read may run beside the commit, crates/payload-fuse-write `read_then_finish`).
   */
  functions?: number[]
  /**
   * The hooked read lane (`./hooked.ts`): the operation's `payload.db` call (the request reads
   * it, `raw`) and the `fullWhere` its hooks receive as `query`.
   */
  hooked?: {
    db: { args: Record<string, unknown>; method: 'count' | 'find' | 'findOne' }
    fullWhere: unknown
    /**
     * The request also runs the collection's `beforeRead` (its own upload one) and the `afterRead`
     * field traversal natively (`HookedResolved.nativeAfterRead`): its documents are the ones the
     * collection `afterRead` hooks receive.
     */
    native?: boolean
  }
  op: Op
  payload: unknown
  /** set when the operation populates relationships */
  population?: PopulationContext
  /** the result documents' keys the request writes (a GraphQL read, section 12) */
  project?: readonly string[]
  /** upstream's changes to the caller's `joins` (`sanitizeJoinQuery`), applied after success */
  replayJoins?: (joins: unknown) => void
  request: string
  target: FusedTarget
  /**
   * The Rust-owned transaction `req` runs in (the target's `transaction`): the reads run in it
   * (FUSE_CONTRACT.md section 3).
   */
  txn?: number
}

type NativeFuse = { fuseRegisterPlan: (json: string) => number }

/**
 * The hooked read lane's results of upstream's steps it ran in JS before the request is built
 * (`./hooked.ts`): `select`, the collection's `select` function resolved (`resolveSelect`, then
 * `sanitizeSelect`); `access`, the result of upstream's `executeAccess` of the collection's read
 * access (without `overrideAccess`); `validated`, upstream's `validateSortQuery` /
 * `validateQueryPaths` of the sort and `where` ran (the request then needs the `where` shape
 * only, not `id` paths).
 */
export type HookedResolved = {
  access?: { value: unknown }
  /**
   * The read runs the collection's `beforeRead` and the `afterRead` field traversal natively: the
   * plan's traversal holds every function it runs (`hookedFieldsNative`) and nothing populates
   * (`./hooked.ts` checks both before any step runs in JS).
   */
  nativeAfterRead?: boolean
  select: unknown
  validated?: boolean
}

/** Keys of the operation args each drop-in destructures (all must be data properties). */
const argKeys: Record<Op, readonly string[]> = {
  count: ['collection', 'disableErrors', 'overrideAccess', 'req', 'trash', 'where'],
  find: [
    'collection',
    'currentDepth',
    'depth',
    'disableErrors',
    'draft',
    'includeLockStatus',
    'joins',
    'limit',
    'overrideAccess',
    'page',
    'pagination',
    'populate',
    'req',
    'select',
    'showHiddenFields',
    'sort',
    'trash',
    'where',
  ],
  findByID: [
    'collection',
    'currentDepth',
    'data',
    'depth',
    'disableErrors',
    'draft',
    'flattenLocales',
    'id',
    'includeLockStatus',
    'joins',
    'overrideAccess',
    'populate',
    'req',
    'select',
    'showHiddenFields',
    'trash',
  ],
  findGlobal: [
    'data',
    'depth',
    'disableErrors',
    'draft',
    'flattenLocales',
    'globalConfig',
    'includeLockStatus',
    'overrideAccess',
    'populate',
    'req',
    'select',
    'showHiddenFields',
    'slug',
  ],
}

/** `req` properties the lanes read. */
const reqKeys = ['fallbackLocale', 'locale', 'payload', 'payloadAPI', 'transactionID'] as const

/**
 * A `PayloadRequest` built from a web `Request` (`createPayloadRequestFromWebRequest`): a real
 * `Request` (not a subclass, not a proxy) whose Payload properties the lanes and the HTTP handlers
 * read are own data properties (RUST_HTTP_LANES.md 3.2). Reading them runs no code.
 */
const isPayloadWebRequest = (req: unknown): boolean =>
  typeof Request === 'function' &&
  req instanceof Request &&
  Object.getPrototypeOf(req) === Request.prototype &&
  !types.isProxy(req) &&
  hasOwnDataProperties(req, [
    'locale',
    'fallbackLocale',
    'payload',
    'payloadAPI',
    'transactionID',
    'user',
    'query',
  ])

/** What `isolateObjectProperty` (payload) recorded for each proxy it created. */
const isolatedObjects = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('payload.isolateObjectProperty')
] ??= new WeakMap()) as WeakMap<object, { delegate: object; keys: PropertyKey[]; target: object }>

/**
 * How a `req` can be read without running unknown code: a plain object, a web `Request` carrying
 * Payload's properties, or Payload's own `isolateObjectProperty` proxy of such a request (its
 * handler reads the isolated keys from a plain delegate and the rest from the target).
 */
const acceptedRequest = (req: unknown, depth: number): 'isolated' | 'plain' | 'web' | undefined => {
  if (isPlainObject(req)) {
    return 'plain'
  }
  if (isPayloadWebRequest(req)) {
    return 'web'
  }
  const isolated = typeof req === 'object' && req !== null ? isolatedObjects.get(req) : undefined
  if (!isolated || depth > 4 || !isPlainDataObject(isolated.delegate)) {
    return undefined
  }
  const inner = acceptedRequest(isolated.target, depth + 1)
  if (inner === undefined) {
    return undefined
  }
  const forwarded = reqKeys.filter((key) => !isolated.keys.includes(key))
  if (inner !== 'isolated' && !hasDataProperties(isolated.target, forwarded)) {
    return undefined
  }
  return 'isolated'
}

/** Each key is absent or an own data property (no accessor anywhere on the prototype chain). */
const hasOwnDataProperties = (object: object, keys: readonly string[]): boolean => {
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key)
    if (descriptor ? !('value' in descriptor) : key in object) {
      return false
    }
  }
  return true
}

/** `PAYLOAD_RS_FUSE_DRAFT_ACCESS=off`: draft reads without `overrideAccess` run the exact lane. */
const isDraftAccessFused = process.env.PAYLOAD_RS_FUSE_DRAFT_ACCESS !== 'off'

/**
 * A draft read without `overrideAccess` whose `validateQueryPaths` computes the collection's read
 * permissions: the guard reason, or `undefined` (`draftReadPermissions`; the lanes accept `id`
 * paths only without `overrideAccess`).
 */
const draftAccess = (config: Any, plan: { fieldAccess: Any[] }, req: Any) =>
  isDraftAccessFused ? draftReadPermissions(config, plan.fieldAccess, req) : 'draft:access'

/** Whether `validateQueryPaths` of `where` validates a path (`and` / `or` lists descended). */
const hasQueryPath = (where: unknown): boolean =>
  typeof where === 'object' &&
  where !== null &&
  Object.entries(where).some(([key, value]) =>
    ['and', 'or'].includes(key.toLowerCase()) && Array.isArray(value)
      ? value.some(hasQueryPath)
      : true,
  )

const guard = (reason: string): undefined => {
  count(stats.guards, reason)
  return undefined
}

/**
 * `PAYLOAD_RS_FUSE_TXN=off`: every call whose `req` has a `transactionID` runs the exact lane, as
 * before WP-BJ (measurements; perf variant `rs-txn-reads-off`).
 */
const isTransactionOff = process.env.PAYLOAD_RS_FUSE_TXN === 'off'

/**
 * The transaction a call with `req` on `target` runs in (FUSE_CONTRACT.md section 3): `undefined`
 * without a `transactionID`, the target's transaction when `payload.db.sessions[transactionID]` is
 * one the backend owns (a Rust-owned one, RUST_PERF_PLAN.md D4), else the guard reason: a
 * transaction user code may share (mongoose's), a pending `transactionID` (a promise).
 */
const requestTransaction = (req: Any, target: FusedTarget) => {
  const transactionID = req.transactionID
  if (!transactionID) {
    return undefined
  }
  if (
    isTransactionOff ||
    !target.transaction ||
    (typeof transactionID !== 'string' && typeof transactionID !== 'number')
  ) {
    return 'transaction'
  }
  return target.transaction(transactionID) ?? 'transaction'
}

/** Whether a call with `req` on `target` may run fused as far as its transaction goes. */
export const isServedTransaction = (req: Any, target: FusedTarget) =>
  typeof requestTransaction(req, target) !== 'string'

/**
 * The target and transaction of a call whose `req` has a `transactionID`, decided before anything
 * else, or the guard reason: `transaction` for one the lanes do not serve, and for the read of a
 * write operation's own result (the fused writes own their transaction, not `req`'s).
 */
const servedTransaction = (req: Any, payload: Any, isOperationResult: boolean) => {
  if (isOperationResult || isTransactionOff) {
    return 'transaction'
  }
  const target = getFusedTarget(payload.db)
  if (typeof target === 'string') {
    return 'transaction'
  }
  const txn = requestTransaction(req, target)
  return typeof txn === 'number' ? { target, txn } : 'transaction'
}

type Prepared = {
  /** The collection read access result (`undefined` with `overrideAccess`). */
  accessResult: unknown
  config: Any
  overrideAccess: boolean
  payload: Any
  plan: { eligible: true } & CollectionPlan
  planID: number
  req: Any
  target: FusedTarget
  /** the Rust-owned transaction `req` runs in (`requestTransaction`) */
  txn: number | undefined
}

/**
 * `isOperationResult`: the read of a write operation's result (its own `afterRead`), whose
 * collection read access the operation does not check; field read access and population follow
 * `args.overrideAccess` as in any read.
 */
const prepare = (
  op: Op,
  args: Any,
  isOperationResult = false,
  isHooked = false,
  resolved?: HookedResolved,
): Prepared | undefined => {
  if (!isPlainObject(args)) {
    return guard('args:object')
  }
  if (!hasDataProperties(args, argKeys[op])) {
    return guard('args:accessor')
  }
  const collection: Any = args.collection
  const req: Any = args.req
  if (typeof collection !== 'object' || collection === null) {
    return guard('args:collection')
  }
  const requestKind = acceptedRequest(req, 0)
  if (requestKind === undefined) {
    return guard('req:object')
  }
  // a web request's `reqKeys` are among the data properties `isPayloadWebRequest` checked
  if (requestKind === 'plain' && !hasDataProperties(req, reqKeys)) {
    return guard('req')
  }
  const payload: Any = req.payload
  if (typeof payload !== 'object' || payload === null) {
    return guard('payload')
  }
  const transaction = req.transactionID
    ? servedTransaction(req, payload, isOperationResult)
    : undefined
  if (typeof transaction === 'string') {
    return guard(transaction)
  }
  const plan = isHooked
    ? getHookedCollectionPlan(collection, payload)
    : getCollectionPlan(collection, payload)
  if (!plan.eligible) {
    // the hooked lane runs after the fused lane counted it
    if (!isHooked) {
      count(stats.ineligible, plan.reason)
    }
    return undefined
  }
  // the hooked lane reads with the select the collection's `select` function resolved
  if (isHooked && !resolved && op !== 'count' && typeof config(collection).select === 'function') {
    return guard('hooked:select:function')
  }
  if (isUploadsOff && plan.beforeRead && !isOperationResult && op !== 'count') {
    count(stats.ineligible, 'hooks:beforeRead')
    return undefined
  }
  const overrideAccess = Boolean(args.overrideAccess)
  let accessResult: unknown
  if (isOperationResult) {
    accessResult = true
  } else if (!overrideAccess && resolved?.access) {
    // `executeAccess` ran in JS: `true`, a where constraint, or (`disableErrors`) a falsy result
    // other than `false`, combined like upstream combines it
    const value = resolved.access.value
    if (typeof value === 'object' && value !== null) {
      if (!isInertTree(value, true)) {
        return guard('access:where')
      }
      noteAccessWhere(plan.access)
    }
    accessResult = value
  } else if (!overrideAccess) {
    const evaluated = compiledAccess(
      plan.access,
      op === 'findByID' ? args.id : undefined,
      config(collection),
      req,
    )
    if (evaluated.reason !== undefined) {
      return guard(evaluated.reason)
    }
    accessResult = evaluated.value
  }
  const target = transaction?.target ?? getFusedTarget(payload.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  if (plan.id === undefined) {
    plan.id = (getNativeEngine() as unknown as NativeFuse).fuseRegisterPlan(plan.json)
  }
  return {
    accessResult,
    config: collection.config,
    overrideAccess,
    payload,
    plan,
    planID: plan.id,
    req,
    target,
    txn: transaction?.txn,
  }
}

const config = (collection: Any): Any => collection.config

/**
 * The `field.access.read` functions of a find / findByID (afterRead's `overrideAccess ? true :
 * await field.access.read({ id, blockData, collection, data, doc, req, siblingData,
 * skipCompilation })`, falsy: the field is removed and gets no default) as `FnId`s, one per
 * function of `plan.fieldAccess`, or the guard reason; `undefined` with `overrideAccess` or
 * without such functions. The core evaluates them where upstream calls them, after every other
 * guard passed (`laneFieldAccess`: guard sampling as for collection access).
 */
const compiledFieldAccess = (
  { overrideAccess, plan }: Pick<Prepared, 'overrideAccess' | 'plan'>,
  fieldAccessIDs: Map<unknown, number>,
) => {
  if (overrideAccess || plan.fieldAccess.length === 0) {
    return undefined
  }
  return laneFieldAccess(plan.fieldAccess, fieldAccessIDs)
}

/** `afterRead`'s `depth` (`parseInt(String(depth))`, `defaultDepth`, capped at `maxDepth`). */
export const afterReadDepth = (incomingDepth: unknown, config: Any): number => {
  let depth =
    incomingDepth || incomingDepth === 0 ? parseInt(String(incomingDepth), 10) : config.defaultDepth
  if (depth > config.maxDepth) {
    depth = config.maxDepth
  }
  return depth
}

const isOptionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean'
const isOptionalNumber = (value: unknown) =>
  value === undefined || value === null || (typeof value === 'number' && Number.isFinite(value))

const isSort = (sort: unknown) =>
  sort === undefined ||
  sort === null ||
  sort === '' ||
  typeof sort === 'string' ||
  (Array.isArray(sort) &&
    Object.getPrototypeOf(sort) === Array.prototype &&
    sort.every((item) => typeof item === 'string'))

/** A select tree: plain objects whose values are booleans or such trees. */
const isSelectTree = (select: unknown, depth = 16): boolean => {
  if (!isPlainObject(select) || depth === 0) {
    return false
  }
  for (const key in select) {
    const value = select[key]
    if (typeof value !== 'boolean' && !isSelectTree(value, depth - 1)) {
      return false
    }
  }
  return isInertTree(select, false)
}

/**
 * The `afterRead` part of a request: everything after `"db":<tree>`. With compiled functions to
 * evaluate natively (field read access, population's access: `fieldAccessIDs`) `accessReq` is
 * `req` as they see it (`requestSnapshotText`).
 */
const readRequest = ({
  beforeRead,
  currentDepth,
  depth,
  fallbackLocale,
  fieldAccess,
  fieldAccessIDs,
  flattenLocales,
  payload,
  plan,
  req,
  requestText = requestSnapshotText,
  select,
  showHiddenFields,
}: {
  /**
   * A find / findByID operation: it runs the collection's `beforeRead` hooks (the plan's upload
   * legacy file data, crates/payload-fuse `legacy_file_data`), a write's result read does not.
   */
  beforeRead?: boolean
  currentDepth: number
  depth: number
  /** `afterRead`'s `fallbackLocale` when it is not the request's (a global update's: `null`) */
  fallbackLocale?: unknown
  fieldAccess: number[] | undefined
  fieldAccessIDs: Map<unknown, number>
  flattenLocales: boolean
  payload: Any
  plan: { eligible: true } & CollectionPlan
  req: Any
  /** `requestSnapshotText`, or a memo of it for a request nothing mutated since */
  requestText?: RequestText
  select: unknown
  showHiddenFields: boolean
}): string => {
  const accessReq =
    fieldAccessIDs.size > 0 ? requestText(req, laneRequestSpec(fieldAccessIDs.keys())) : undefined
  const rest = JSON.stringify({
    auth: plan.auth,
    beforeRead: beforeRead || undefined,
    currentDepth,
    depth,
    fallbackLocale: fallbackLocale === undefined ? req.fallbackLocale : fallbackLocale,
    fieldAccess,
    flattenLocales,
    locale: req.locale,
    localization: Boolean(payload.config.localization),
    select: select ?? null,
    selectMode: select ? getSelectMode(select as never) : null,
    showHiddenFields,
  }).slice(1)
  return accessReq === undefined ? rest : `"accessReq":${accessReq},${rest}`
}

/** `serializeForEngine` of the `payload.db.*` args; `undefined` if they hold functions. */
const serializeDbArgs = (args: unknown): string | undefined => {
  const registry = createFunctionRegistry()
  const json = serializeForEngine(args, registry)
  return registry.functions.length === 0 ? json : undefined
}

/**
 * The `db` part of a request for `payload.db[method](args)` on `target`, or a guard reason.
 * `isWriteRead`: a fused write's read (its stored documents, inside its transaction).
 */
const encodeDb = (
  target: FusedTarget,
  method: 'count' | 'find' | 'findGlobal' | 'findOne' | 'findOneDrafts' | 'queryDrafts',
  args: Record<string, unknown>,
  isWriteRead = false,
  isFindLiteral = false,
): { db: string; payload: unknown } | string => {
  if (target.encode) {
    return target.encode(method, args, isWriteRead, isFindLiteral && !isLiteralKeyOff)
  }
  if (method === 'findOneDrafts' || method === 'queryDrafts') {
    return 'draft'
  }
  if (method === 'findGlobal') {
    return 'global:backend'
  }
  const db = serializeDbArgs(args)
  return db === undefined ? 'db:functions' : { db, payload: undefined }
}

/**
 * `PAYLOAD_RS_FUSE_LITERAL_KEY=off`: the targets key `buildFindRequest`'s `find` arguments like
 * any arguments (measurements; perf variant `rs-literal-key-off`).
 */
const isLiteralKeyOff = process.env.PAYLOAD_RS_FUSE_LITERAL_KEY === 'off'

const isRequestValue = (value: unknown) =>
  value === undefined ||
  value === null ||
  typeof value === 'string' ||
  value === false ||
  (Array.isArray(value) && value.every((item) => typeof item === 'string'))

/**
 * `isText`: the text lane's call (`fusedOperationText`), which does not populate. `isHooked`: the
 * hooked read lane's call (`raw`: the `payload.db.find` result, `afterRead` runs in JS).
 */
const buildFindRequest = (
  args: Any,
  isText = false,
  isHooked = false,
  resolved?: HookedResolved,
): Fused | undefined => {
  const prepared = prepare('find', args, false, isHooked, resolved)
  if (!prepared) {
    return undefined
  }
  const { accessResult, config, overrideAccess, payload, plan, planID, req, target, txn } = prepared
  const {
    currentDepth: incomingCurrentDepth,
    depth: incomingDepth,
    draft,
    includeLockStatus,
    joins,
    limit,
    page,
    pagination = true,
    select: argsSelect,
    showHiddenFields,
    sort: incomingSort,
    trash = false,
    where,
  } = args
  const select: Any = resolved ? resolved.select : argsSelect
  if (includeLockStatus) {
    return guard('includeLockStatus')
  }
  const isDrafts = Boolean(draft) && hasDraftsEnabled(config)
  if (isDrafts && isHooked) {
    return guard('hooked:draft')
  }
  // without `overrideAccess` the draft read's `validateQueryPaths` of the version paths reads the
  // collection's permissions (`getEntityPermissions`: every read access function) for a query path
  const draftDenied =
    isDrafts && !overrideAccess && hasQueryPath(where) ? draftAccess(config, plan, req) : undefined
  if (draftDenied) {
    return guard(draftDenied)
  }
  if (
    !isOptionalBoolean(showHiddenFields) ||
    !isOptionalNumber(limit) ||
    !isOptionalNumber(page) ||
    !isOptionalBoolean(pagination) ||
    // the dataloader's nested finds pass the `draft` of their JSON cache key: `null` for none
    !(draft === null || isOptionalBoolean(draft)) ||
    !isOptionalBoolean(trash) ||
    !isRequestValue(req.locale) ||
    !isRequestValue(req.fallbackLocale)
  ) {
    return guard('args:values')
  }
  if (select !== undefined && select !== null && !isSelectTree(select)) {
    return guard('select')
  }
  if (joins !== undefined && joins !== false && joins !== null && !isInertTree(joins, false)) {
    return guard('joins')
  }
  const rawSort = incomingSort || config.defaultSort
  if (!isSort(rawSort)) {
    return guard('sort')
  }
  // without overrideAccess `validateSortQuery` / `validateQueryPaths` check field permissions
  // (more access calls): only queries they do not check
  if (!overrideAccess && rawSort && !resolved?.validated) {
    return guard('access:sort')
  }
  if (
    !isAcceptedWhere({
      fields: config.flattenedFields,
      idOnly: !overrideAccess && !resolved?.validated,
      payload,
      where,
    })
  ) {
    return guard('where')
  }
  const depth = afterReadDepth(incomingDepth, payload.config)
  const currentDepth = incomingCurrentDepth || 1
  if (!Number.isFinite(depth) || typeof currentDepth !== 'number') {
    return guard('depth')
  }
  // the hooked lane populates in JS (its `afterRead`)
  const isPopulated = Boolean(depth && currentDepth <= depth && plan.hasRelations) && !isHooked
  if (isPopulated && isText) {
    // the dataloader / request state of a populated result needs its objects
    return guard('populate:text')
  }
  const fieldAccessIDs = new Map<unknown, number>()
  const population = isPopulated
    ? populationRequest({
        args,
        currentDepth,
        depth,
        draft,
        fieldAccessIDs,
        payload,
        plan,
        req,
        target,
        txn,
      })
    : undefined
  if (typeof population === 'string') {
    return guard(population)
  }

  const joinQuery = operationJoins({ args, config, overrideAccess, payload, req })
  if (typeof joinQuery === 'string') {
    return guard(joinQuery)
  }

  const usePagination = pagination && limit !== 0
  const fullWhere = appendNonTrashedFilter({
    enableTrash: config.trash,
    trash,
    where: combineQueries(where, accessResult as never),
  })
  const sort = sanitizeSortQuery({ fields: config.flattenedFields, sort: rawSort })
  const dbReq = {
    fallbackLocale: req.fallbackLocale,
    locale: req.locale,
    payloadAPI: req.payloadAPI,
  }
  // its keys and their order are what the targets' `isFindLiteral` key reads (mongo.ts
  // `findArgsKey`, checked in shadow mode)
  const findArgs = {
    collection: config.slug,
    draftsEnabled: draft,
    joins: joinQuery.joins,
    limit: limit ?? (usePagination ? 10 : 0),
    locale: req.locale,
    page: page || 1,
    pagination,
    req: dbReq,
    select,
    sort,
    where: fullWhere,
  }
  const db = isDrafts
    ? encodeDb(target, 'queryDrafts', {
        collection: config.slug,
        joins: joinQuery.joins,
        limit: limit ?? (usePagination ? 10 : 0),
        locale: req.locale,
        page: page || 1,
        pagination: usePagination,
        req: dbReq,
        select: getQueryDraftsSelect({ select }),
        sort: getQueryDraftsSort({ collectionConfig: config, sort }),
        where: appendVersionToQueryKey(fullWhere),
      })
    : encodeDb(target, 'find', findArgs, false, true)
  if (typeof db === 'string') {
    return guard(db)
  }
  if (isHooked && !resolved?.nativeAfterRead) {
    return {
      hooked: { db: { args: findArgs, method: 'find' }, fullWhere },
      op: 'find',
      payload: db.payload,
      replayJoins: joinQuery.replay,
      request: `{"op":"find","plan":${planID},"db":${db.db},"auth":${plan.auth},"raw":true}`,
      target,
      txn,
    }
  }
  if (
    isHooked &&
    (!plan.hookedFieldsNative || (depth && currentDepth <= depth && plan.hasRelations))
  ) {
    return guard('hooked:native')
  }
  const fieldAccess = compiledFieldAccess(prepared, fieldAccessIDs)
  if (typeof fieldAccess === 'string') {
    return guard(fieldAccess)
  }
  const request = `{"op":"find","plan":${planID},"db":${db.db},${readRequest({
    beforeRead: true,
    currentDepth,
    depth,
    fieldAccess,
    fieldAccessIDs,
    flattenLocales: true,
    payload,
    plan,
    req,
    select,
    showHiddenFields: Boolean(showHiddenFields),
  }).slice(0, -1)}${population ? `,"pop":${population.json}` : ''}}`
  if (isHooked) {
    return {
      hooked: { db: { args: findArgs, method: 'find' }, fullWhere, native: true },
      op: 'find',
      payload: db.payload,
      replayJoins: joinQuery.replay,
      request,
      target,
      txn,
    }
  }
  return {
    op: 'find',
    payload: db.payload,
    population: population?.context,
    replayJoins: joinQuery.replay,
    request,
    target,
    txn,
  }
}

/**
 * The `joins` of the operation's `payload.db` call (`sanitizeJoinQuery`, then `false` for
 * GraphQL) and the replay of its changes to `args.joins`, or the guard reason. A write
 * operation's own result read passes no joins query (its collection has none: the fused writes'
 * plan).
 */
const operationJoins = ({
  args,
  config,
  overrideAccess,
  payload,
  req,
}: {
  args: Any
  config: Any
  overrideAccess: boolean
  payload: Any
  req: Any
}) => {
  const { joins } = args
  if (!hasJoins(config)) {
    return {
      joins: req.payloadAPI === 'GraphQL' ? false : joins === false ? false : joins || {},
      replay: undefined,
    }
  }
  const joinQuery = fusedJoinQuery({
    collectionConfig: config,
    joins,
    overrideAccess,
    payload,
    predict: false,
    req,
  })
  if (typeof joinQuery === 'string') {
    return joinQuery
  }
  return {
    joins: req.payloadAPI === 'GraphQL' ? false : joinQuery.joins,
    replay: isPlainObject(joins) ? joinQuery.replay : undefined,
  }
}

export const fuseFind = (args: Any, exact: Exact): Promise<Any> | undefined => {
  if (mode === 'off') {
    return undefined
  }
  const fused = buildFindRequest(args)
  return fused && runFused(withProjection(fused, args), args, exact)
}

/**
 * `storedAccess`: a fused write's update / delete access result (a where constraint) combined into
 * the `findOne` (the write's stored-document read, `getLatestCollectionVersion` / deleteByID's
 * `findOne` of `combineQueries({ id: { equals } }, accessResults)`); the result's `afterRead` runs
 * on the written document and does not read with it.
 */
const buildFindByIDRequest = (
  args: Any,
  isOperationResult = false,
  isText = false,
  storedAccess?: unknown,
  requestText?: RequestText,
  isHooked = false,
  resolved?: HookedResolved,
): Fused | undefined => {
  const prepared = prepare('findByID', args, isOperationResult, isHooked, resolved)
  if (!prepared) {
    return undefined
  }
  const { accessResult, config, overrideAccess, payload, plan, planID, req, target, txn } = prepared
  const {
    id,
    currentDepth: incomingCurrentDepth,
    data,
    depth: incomingDepth,
    draft: replaceWithVersion = false,
    flattenLocales,
    includeLockStatus,
    joins,
    select: argsSelect,
    showHiddenFields,
    trash = false,
  } = args
  const select: Any = resolved ? resolved.select : argsSelect
  if (data !== undefined) {
    return guard('data')
  }
  if (includeLockStatus) {
    return guard('includeLockStatus')
  }
  // a write operation's own `afterRead` runs on the document it wrote: `draft` only reaches the
  // population (and the stored-document read of the fused writes never passes it)
  const isDrafts = Boolean(replaceWithVersion) && hasDraftsEnabled(config) && !isOperationResult
  // also upstream's `replaceWithDraftIfAvailable` (the hooked lane runs the operation in JS)
  if (isHooked && replaceWithVersion && hasDraftsEnabled(config)) {
    return guard('hooked:draft')
  }
  // `validateQueryPaths` of the version paths (here always `parent`): see `buildFindRequest`
  const draftDenied = isDrafts && !overrideAccess ? draftAccess(config, plan, req) : undefined
  if (draftDenied) {
    return guard(draftDenied)
  }
  const isValidID =
    (typeof id === 'string' && id.length > 0) || (typeof id === 'number' && Number.isFinite(id))
  if (!isValidID) {
    return guard('id')
  }
  if (
    !isOptionalBoolean(showHiddenFields) ||
    !isOptionalBoolean(flattenLocales) ||
    !isOptionalBoolean(replaceWithVersion) ||
    !isOptionalBoolean(trash) ||
    !isRequestValue(req.locale) ||
    !isRequestValue(req.fallbackLocale)
  ) {
    return guard('args:values')
  }
  if (select !== undefined && select !== null && !isSelectTree(select)) {
    return guard('select')
  }
  if (joins !== undefined && joins !== false && joins !== null && !isInertTree(joins, false)) {
    return guard('joins')
  }
  const depth = afterReadDepth(incomingDepth, payload.config)
  const currentDepth = incomingCurrentDepth || 1
  if (!Number.isFinite(depth) || typeof currentDepth !== 'number') {
    return guard('depth')
  }
  const isPopulated = Boolean(depth && currentDepth <= depth && plan.hasRelations) && !isHooked
  if (isPopulated && isText) {
    return guard('populate:text')
  }
  const fieldAccessIDs = new Map<unknown, number>()
  const population = isPopulated
    ? populationRequest({
        args,
        currentDepth,
        depth,
        draft: replaceWithVersion,
        fieldAccessIDs,
        // findByID destructures `overrideAccess = false`
        ownOverrideAccess:
          isOperationResult || args.overrideAccess !== undefined ? args.overrideAccess : false,
        payload,
        plan,
        req,
        target,
        txn,
      })
    : undefined
  if (typeof population === 'string') {
    return guard(population)
  }
  const joinQuery = operationJoins({ args, config, overrideAccess, payload, req })
  if (typeof joinQuery === 'string') {
    return guard(joinQuery)
  }
  const fullWhere = appendNonTrashedFilter({
    enableTrash: config.trash,
    trash,
    where: combineQueries(
      { id: { equals: id } },
      (storedAccess ?? (overrideAccess ? true : accessResult)) as never,
    ),
  })
  const findOneArgs = {
    collection: config.slug,
    draftsEnabled: replaceWithVersion,
    joins: joinQuery.joins,
    locale: req.locale,
    req: { fallbackLocale: undefined, locale: undefined, payloadAPI: undefined },
    select,
    where: fullWhere,
  }
  const db = isDrafts
    ? encodeDb(target, 'findOneDrafts', {
        collection: config.slug,
        // `queryDrafts` of the latest version, then of any version of the id
        drafts: {
          collection: config.slug,
          joins: joinQuery.joins,
          limit: 1,
          locale: req.locale,
          pagination: false,
          req: findOneArgs.req,
          select: getQueryDraftsSelect({ select }),
          where: appendVersionToQueryKey(fullWhere),
        },
        exists: {
          collection: config.slug,
          limit: 1,
          locale: req.locale,
          pagination: false,
          req: findOneArgs.req,
          select: { parent: true },
          where: appendVersionToQueryKey({ id: { equals: id } }),
        },
        // the `dbSelect` of a draft read: an include select gets the timestamps
        findOne: {
          ...findOneArgs,
          select:
            select && getSelectMode(select) === 'include'
              ? { ...select, createdAt: true, updatedAt: true }
              : select,
        },
      })
    : encodeDb(target, 'findOne', findOneArgs, isOperationResult)
  if (typeof db === 'string') {
    return guard(db)
  }
  if (isHooked) {
    return {
      hooked: { db: { args: findOneArgs, method: 'findOne' }, fullWhere },
      op: 'findByID',
      payload: db.payload,
      replayJoins: joinQuery.replay,
      request: `{"op":"findByID","plan":${planID},"db":${db.db},"auth":${plan.auth},"raw":true}`,
      target,
      txn,
    }
  }
  const fieldAccess = compiledFieldAccess(prepared, fieldAccessIDs)
  if (typeof fieldAccess === 'string') {
    return guard(fieldAccess)
  }
  const request = `{"op":"findByID","plan":${planID},"db":${db.db},${readRequest({
    beforeRead: !isOperationResult,
    currentDepth,
    depth,
    fieldAccess,
    fieldAccessIDs,
    flattenLocales: flattenLocales === undefined ? true : flattenLocales,
    payload,
    plan,
    req,
    requestText,
    select,
    showHiddenFields: Boolean(showHiddenFields),
  }).slice(0, -1)}${population ? `,"pop":${population.json}` : ''}}`
  return {
    functions: isOperationResult ? [...fieldAccessIDs.values()] : undefined,
    op: 'findByID',
    payload: db.payload,
    population: population?.context,
    replayJoins: joinQuery.replay,
    request,
    target,
    txn,
  }
}

export const fuseFindByID = (args: Any, exact: Exact): Promise<Any> | undefined => {
  if (mode === 'off') {
    return undefined
  }
  const fused = buildFindByIDRequest(args)
  return fused && runFused(withProjection(fused, args), args, exact)
}

const buildCountRequest = (
  args: Any,
  isHooked = false,
  resolved?: HookedResolved,
): Fused | undefined => {
  const prepared = prepare('count', args, false, isHooked, resolved)
  if (!prepared) {
    return undefined
  }
  const { accessResult, config, overrideAccess, payload, plan, planID, req, target, txn } = prepared
  const { trash = false, where } = args
  if (!isOptionalBoolean(trash) || !isRequestValue(req.locale)) {
    return guard('args:values')
  }
  if (
    !isAcceptedWhere({
      fields: config.flattenedFields,
      idOnly: !overrideAccess && !resolved?.validated,
      payload,
      where,
    })
  ) {
    return guard('where')
  }
  const fullWhere = appendNonTrashedFilter({
    enableTrash: config.trash,
    trash,
    where: combineQueries(where, accessResult as never),
  })
  const countArgs = {
    collection: config.slug,
    locale: req.locale || undefined,
    req: { fallbackLocale: req.fallbackLocale, locale: req.locale, payloadAPI: req.payloadAPI },
    where: fullWhere,
  }
  const db = encodeDb(target, 'count', countArgs)
  if (typeof db === 'string') {
    return guard(db)
  }
  void plan
  const request = `{"op":"count","plan":${planID},"db":${db.db}}`
  return {
    hooked: isHooked ? { db: { args: countArgs, method: 'count' }, fullWhere } : undefined,
    op: 'count',
    payload: db.payload,
    request,
    target,
    txn,
  }
}

export const fuseCount = (args: Any, exact: Exact): Promise<Any> | undefined => {
  if (mode === 'off') {
    return undefined
  }
  const fused = buildCountRequest(args)
  return fused && runFused(fused, args, exact)
}

/**
 * globals/operations/findOne.ts (FUSE_CONTRACT.md section 10): `payload.db.findGlobal` of the
 * global's document and its `afterRead`, for a global whose read path holds no user JS (the
 * global plan), with `overrideAccess` or a compiled read access. `isOperationResult`: the result
 * read of a global update (src/fuse-write): its `afterRead` (`fallbackLocale: null`) on the
 * document the write stored, whose `findGlobal` (no select, no where) is the update's stored read;
 * the request carries the `fallbackLocale` of the update's `originalDoc`.
 */
const buildFindGlobalRequest = (args: Any, isOperationResult = false): Fused | undefined => {
  if (!isPlainObject(args)) {
    return guard('global:args:object')
  }
  if (!hasDataProperties(args, argKeys.findGlobal)) {
    return guard('global:args:accessor')
  }
  const globalConfig: Any = args.globalConfig
  const req: Any = args.req
  if (typeof globalConfig !== 'object' || globalConfig === null) {
    return guard('global:args:global')
  }
  const requestKind = acceptedRequest(req, 0)
  if (requestKind === undefined) {
    return guard('req:object')
  }
  if (requestKind !== 'isolated' && !hasDataProperties(req, reqKeys)) {
    return guard('req')
  }
  const payload: Any = req.payload
  if (typeof payload !== 'object' || payload === null) {
    return guard('payload')
  }
  const transaction = req.transactionID
    ? servedTransaction(req, payload, isOperationResult)
    : undefined
  if (typeof transaction === 'string') {
    return guard(transaction)
  }
  const plan = getGlobalPlan(globalConfig, payload)
  if (!plan.eligible) {
    count(stats.ineligible, `global:${plan.reason}`)
    return undefined
  }
  const {
    slug,
    data,
    depth: incomingDepth,
    disableErrors,
    draft = false,
    flattenLocales,
    includeLockStatus,
    overrideAccess = false,
    showHiddenFields,
  } = args
  const incomingSelect: Any = args.select
  if (typeof slug !== 'string' || slug !== globalConfig.slug) {
    return guard('global:slug')
  }
  if (data !== undefined && !isOperationResult) {
    return guard('data')
  }
  if (includeLockStatus) {
    return guard('includeLockStatus')
  }
  if (draft && hasDraftsEnabled(globalConfig)) {
    // replaceWithDraftIfAvailable
    return guard('global:draft')
  }
  if (
    !isOptionalBoolean(showHiddenFields) ||
    !isOptionalBoolean(flattenLocales) ||
    !isOptionalBoolean(draft) ||
    !isOptionalBoolean(overrideAccess) ||
    !isRequestValue(req.locale) ||
    !isRequestValue(req.fallbackLocale)
  ) {
    return guard('args:values')
  }
  if (incomingSelect !== undefined && incomingSelect !== null && !isSelectTree(incomingSelect)) {
    return guard('select')
  }
  let accessResult: unknown
  if (!overrideAccess) {
    if (plan.fieldAccess.length > 0) {
      // the core passes field access functions a collection's arguments
      return guard('global:access:field')
    }
  }
  if (!overrideAccess && !isOperationResult) {
    const evaluated = compiledAccess(plan.access, undefined, globalConfig, req)
    if (evaluated.reason !== undefined) {
      return guard(evaluated.reason)
    }
    accessResult = evaluated.value
  }
  const isEmptyIfMissing = !overrideAccess && accessResult !== true
  if (isEmptyIfMissing && disableErrors) {
    return guard('global:disableErrors')
  }
  const target = transaction?.target ?? getFusedTarget(payload.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  const txn = transaction?.txn
  if (plan.id === undefined) {
    plan.id = (getNativeEngine() as unknown as NativeFuse).fuseRegisterPlan(plan.json)
  }
  // `resolveSelect` without a `select` config function (the plan) returns the caller's select
  const select = sanitizeSelect({ fields: globalConfig.flattenedFields, select: incomingSelect })
  const depth = afterReadDepth(incomingDepth, payload.config)
  if (!Number.isFinite(depth)) {
    return guard('depth')
  }
  const fieldAccessIDs = new Map<unknown, number>()
  const population =
    depth && 1 <= depth && plan.hasRelations
      ? populationRequest({
          args,
          currentDepth: 1,
          depth,
          // updateGlobal's afterRead gets its `draft` as given (findOne's defaults to `false`)
          draft: isOperationResult ? args.draft : draft,
          fieldAccessIDs,
          // updateGlobal passes its `overrideAccess` as given
          ownOverrideAccess: isOperationResult ? args.overrideAccess : overrideAccess,
          payload,
          plan,
          req,
          target,
          txn,
        })
      : undefined
  if (typeof population === 'string') {
    return guard(population)
  }
  if (population && isOperationResult) {
    // a global update's `afterRead` gets `fallbackLocale: null`: its loads' keys hold `null`, and
    // their nested finds' `createPayloadRequest` sanitizes it, which must give the request's
    const localization = payload.config.localization
    if (
      localization &&
      JSON.stringify([
        sanitizeFallbackLocale({ fallbackLocale: null, locale: req.locale, localization }),
      ]) !== JSON.stringify([req.fallbackLocale])
    ) {
      return guard('global:populate:fallbackLocale')
    }
    population.context.ownFallbackLocale = null
  }
  const db = encodeDb(
    target,
    'findGlobal',
    {
      slug,
      locale: req.locale,
      select,
      where: overrideAccess || isOperationResult ? undefined : accessResult,
    },
    isOperationResult,
  )
  if (typeof db === 'string') {
    return guard(db)
  }
  const selectMode = select ? getSelectMode(select) : undefined
  const dropGlobalType = Boolean(
    select &&
    ((selectMode === 'include' && !select.globalType) ||
      (selectMode === 'exclude' && select.globalType === false)),
  )
  const read = readRequest({
    currentDepth: 1,
    depth,
    fallbackLocale: isOperationResult ? null : req.fallbackLocale,
    fieldAccess: undefined,
    fieldAccessIDs,
    flattenLocales: flattenLocales === undefined ? true : flattenLocales,
    payload,
    plan,
    req,
    select,
    showHiddenFields: Boolean(showHiddenFields),
  }).slice(0, -1)
  const missing = isEmptyIfMissing ? 'empty' : 'read'
  const original = isOperationResult
    ? `"originalFallbackLocale":${JSON.stringify(req.fallbackLocale ?? null)},`
    : ''
  const request = `{"op":"findGlobal","plan":${plan.id},"db":${db.db},"missing":"${missing}","dropGlobalType":${dropGlobalType},${original}${read}${population ? `,"pop":${population.json}` : ''}}`
  return {
    functions: isOperationResult ? [...fieldAccessIDs.values()] : undefined,
    op: 'findGlobal',
    payload: db.payload,
    population: population?.context,
    request,
    target,
    txn,
  }
}

/** `PAYLOAD_RS_FUSE_GLOBALS=off`: globals stay on the exact lane (measurements). */
const isGlobalsOff = process.env.PAYLOAD_RS_FUSE_GLOBALS === 'off'

export const fuseFindGlobal = (args: Any, exact: Exact): Promise<Any> | undefined => {
  if (mode === 'off' || isGlobalsOff) {
    return undefined
  }
  const fused = buildFindGlobalRequest(args)
  return fused && runFused(withProjection(fused, args), args, exact, args.globalConfig)
}

/**
 * GraphQL read projections (FUSE_CONTRACT.md section 12): the top-level keys GraphQL reads of
 * each result document, registered by @payloadcms/graphql's read resolvers for the operation's
 * argument object (a `WeakMap` on `globalThis`, shared with every copy of that module).
 */
const readProjectionsKey = Symbol.for('payload.graphql.readProjections')
const readProjections: WeakMap<object, readonly string[]> =
  Reflect.get(globalThis, readProjectionsKey) ?? new WeakMap()
Reflect.set(globalThis, readProjectionsKey, readProjections)

const projectionTexts = new WeakMap<readonly string[], string>()

/** `fused` writing only the projected keys of its documents (not with population). */
const withProjection = (fused: Fused, args: Any): Fused => {
  const project = readProjections.get(args)
  if (!project || fused.population) {
    return fused
  }
  let text = projectionTexts.get(project)
  if (!text) {
    text = JSON.stringify(project)
    projectionTexts.set(project, text)
  }
  return { ...fused, project, request: `${fused.request.slice(0, -1)},"project":${text}}` }
}

/** An operation result restricted to the projected keys of its documents (shadow comparisons). */
const projectResult = (op: Op, result: Any, project: readonly string[]) => {
  const pick = (doc: Any) => {
    if (!isPlainObject(doc)) {
      return doc
    }
    const picked: Record<string, unknown> = {}
    for (const key of Object.keys(doc)) {
      if (project.includes(key)) {
        picked[key] = doc[key]
      }
    }
    return picked
  }
  if (op !== 'find') {
    return pick(result)
  }
  return isPlainObject(result) && Array.isArray(result.docs)
    ? { ...result, docs: result.docs.map(pick) }
    : result
}

const runNative = ({
  payload,
  request,
  target,
  txn,
}: {
  payload: unknown
  request: string
  target: FusedTarget
  txn?: number
}): Promise<string> | string => {
  try {
    return target.run(request, payload, txn)
  } catch {
    return '!native:error'
  }
}

/** `owner`: the collection (or global config) the populate backoff is kept for. */
const runFused = (
  fused: Fused,
  args: Any,
  exact: Exact,
  owner: object = args.collection,
): Promise<Any> | undefined => {
  if (mode === 'shadow') {
    return shadow(fused, args, exact)
  }
  const backoffKey = populateBackoffKey(fused, args)
  if (backoffKey && isBackingOff(owner, backoffKey)) {
    return guard('backoff:populate:related')
  }
  const text = runNative(fused)
  if (typeof text !== 'string') {
    // an asynchronous backend: a bail continues on the exact lane
    return text.then((resolved) => {
      if (backoffKey) {
        notePopulated(owner, backoffKey, resolved)
      }
      return settle(fused, resolved, args) ?? exact()
    })
  }
  if (backoffKey) {
    notePopulated(owner, backoffKey, text)
  }
  return settle(fused, text, args)
}

/**
 * `populate:related` is a bail the native lane can only take after its reads ran (a loaded
 * relationship points to a collection the nested finds do not serve, e.g. one with a join
 * field), and it repeats for the same kind of call whenever the documents hold such values. After
 * one, the calls of that kind (collection, operation, depth, the related collections the request
 * serves) back off: the next 1, 2, 4, ... up to 64 run the exact lane directly
 * (`backoff:populate:related`); a call the lane serves resets it. A performance decision only:
 * both lanes give upstream's result. Shadow mode does not back off. The fused writes keep their
 * own per-collection backoff (src/fuse-write).
 */
type Backoff = { next: number; skip: number }

const populateBackoff = new WeakMap<object, Map<string, Backoff>>()

const populateBackoffKey = ({ op, population }: Fused, args: Any) =>
  population &&
  `${op}:${String(args.depth)}:${population.topCurrentDepth}:${Object.keys(population.selects).join(',')}`

const isBackingOff = (collection: object, key: string) => {
  const state = populateBackoff.get(collection)?.get(key)
  if (!state || state.skip === 0) {
    return false
  }
  state.skip--
  return true
}

const notePopulated = (collection: object, key: string, text: string) => {
  const states = populateBackoff.get(collection)
  if (text === '!populate:related') {
    const state = states?.get(key) ?? { next: 1, skip: 0 }
    state.skip = state.next
    state.next = Math.min(state.next * 2, 64)
    if (states) {
      states.set(key, state)
    } else {
      populateBackoff.set(collection, new Map([[key, state]]))
    }
  } else if (text.charCodeAt(0) !== 33 /* ! */) {
    states?.delete(key)
  }
}

const settle = (
  { op, population, project, replayJoins, txn }: Fused,
  text: string,
  args: Any,
): Promise<Any> | undefined => {
  if (text.charCodeAt(0) === 33 /* ! */) {
    count(stats.bails, text.slice(1))
    noteAccessWhereBail(population?.payload, text)
    return undefined
  }
  count(stats.hits, op)
  if (project) {
    count(stats.projected, op)
  }
  if (txn !== undefined) {
    count(stats.transactions, op)
  }
  replayJoins?.(args.joins)
  if (text.charCodeAt(0) === 35 /* # */) {
    count(stats.populated, op)
    return Promise.resolve(materializePopulated(text, population!))
  }
  return Promise.resolve(JSON.parse(text))
}

/** The result of a fused text without its side effects (shadow mode). */
const parseResult = (text: string) =>
  text.charCodeAt(0) === 35 /* # */ ? populatedResult(text) : JSON.parse(text)

/** The caller-provided parts of the args (what the exact lane could mutate). */
const argsSnapshot = (args: Any) =>
  canonical([args.where, args.sort, args.select, args.joins, args.populate, args.id])

const shadow = async (fused: Fused, args: Any, exact: Exact): Promise<Any> => {
  const { op, project, replayJoins, request } = fused
  const before = argsSnapshot(args)
  // a projected read is compared on what GraphQL reads: both results restricted to the projection
  const comparable = (value: Any) => (project ? projectResult(op, value, project) : value)
  // the caller's `joins` with the changes the fused lane replays (compared with the exact lane's)
  const replayed = replayJoins && structuredClone(args.joins)
  const text = await runNative(fused)
  const isBail = text.charCodeAt(0) === 33
  if (isBail) {
    count(stats.bails, text.slice(1))
    noteAccessWhereBail(fused.population?.payload, text)
  } else {
    count(stats.hits, op)
    if (project) {
      count(stats.projected, op)
    }
    if (fused.txn !== undefined) {
      count(stats.transactions, op)
    }
  }
  let result: Any
  try {
    const { payload, target } = fused
    result = await (target.shadowExact && !isBail
      ? target.shadowExact(
          payload,
          exact,
          (difference) => recordDiff({ ...difference, op, request }),
          fused.txn !== undefined,
        )
      : exact())
  } catch (error) {
    if (!isBail) {
      recordDiff({ kind: 'exact-threw', message: String((error as Error)?.message), op, request })
    }
    throw error
  }
  if (!isBail) {
    const exactText = canonical(comparable(result))
    const fusedText = canonical(comparable(parseResult(text)))
    if (text.charCodeAt(0) === 35 /* # */) {
      count(stats.populated, op)
      const difference = await comparePopulated(text, fused.population!, result)
      if (difference) {
        recordDiff({ ...difference, op, request })
      }
    }
    if (exactText !== fusedText) {
      // a concurrent write between the two reads: compare with a fused read made now
      const again = await runNative(fused)
      if (again.charCodeAt(0) === 33 || canonical(comparable(parseResult(again))) !== exactText) {
        recordDiff({ kind: 'result', op, request, ...firstDifference(exactText, fusedText) })
      } else {
        count(stats.bails, 'shadow:unstable')
      }
    }
    const after = argsSnapshot(args)
    replayJoins?.(replayed)
    const expected = replayJoins ? argsSnapshot({ ...args, joins: replayed }) : before
    if (after !== expected) {
      recordDiff({ kind: 'mutation', op, request, ...firstDifference(after, expected) })
    }
  }
  return result
}

/**
 * The fused writes (src/fuse-write): the `findByID` request a write's result is read with (its
 * `afterRead` and population on the document the write stored, crates/payload-fuse-mongo
 * `run_document`), the accepted request kinds, compiled access, and the result's
 * materialization (with population's dataloader priming) or plain value (shadow mode).
 */
export const fusedGlobalResultRequest = (args: Any) => buildFindGlobalRequest(args, true)
export const fusedFindByIDRequest = (
  args: Any,
  storedAccess?: unknown,
  requestText?: RequestText,
) => buildFindByIDRequest(args, true, false, storedAccess, requestText)
export const isAcceptedRequest = (req: unknown) => {
  const kind = acceptedRequest(req, 0)
  return kind !== undefined && (kind === 'isolated' || hasDataProperties(req as object, reqKeys))
}
export const evaluateCompiledAccess = (
  access: unknown,
  {
    id,
    collectionConfig,
    data,
    req,
  }: { collectionConfig: Any; data: unknown; id: unknown; req: Any },
  requestText?: RequestText,
) => compiledAccess(access, id, collectionConfig, req, data, requestText)
export const materializeFusedResult = (
  { population }: { population?: PopulationContext },
  text: string,
) =>
  text.charCodeAt(0) === 35 /* # */ ? materializePopulated(text, population!) : JSON.parse(text)
export { parseResult as fusedResultValue }
export type { Fused as FusedRead }
export type { FusedTarget, FusedTargetLookup } from './targets.js'

/** `read` asking for canonical text (the byte lanes, RUST_HTTP_LANES.md sections 3.1 and 6). */
export const canonicalRead = (read: Fused): Fused => ({
  ...read,
  request: `${read.request.slice(0, -1)},"canonical":true}`,
})

/** The response bytes of a canonical `read`'s result, its nested finds' `req` mutations replayed. */
export const settleFusedBytes = (
  { population }: { population?: PopulationContext },
  bytes: Uint8Array<ArrayBuffer>,
) => settleCanonical(bytes, population)

/**
 * The fused writes' bulk update / delete (src/fuse-write): a `find` request whose reads are
 * `payload.db.find(dbArgs)` (the operation's document read) and whose `afterRead` is the one the
 * operation runs on each result document (`depth`, `populate`, `showHiddenFields`, `draft`, the
 * request's locales; no select: the fused writes guard it), run on the result documents together
 * (crates/payload-fuse-mongo `run_documents`). `args` holds the operation's `collection`, `depth`,
 * `overrideAccess`, `populate`, `req`, `showHiddenFields`; field read access and population follow
 * `overrideAccess` as in the by-id writes' result reads (the operation checks no collection read
 * access). A string: the guard reason.
 */
export const fusedPageRequest = (
  args: Any,
  { db: dbArgs, draft }: { db: Record<string, unknown>; draft: unknown },
): Fused | string => {
  const prepared = prepare('find', args, true)
  if (!prepared) {
    return 'page:prepare'
  }
  const { payload, plan, planID, req, target } = prepared
  if (!isRequestValue(req.locale) || !isRequestValue(req.fallbackLocale)) {
    return 'page:args:values'
  }
  const depth = afterReadDepth(args.depth, payload.config)
  if (!Number.isFinite(depth)) {
    return 'page:depth'
  }
  const fieldAccessIDs = new Map<unknown, number>()
  const population =
    depth && 1 <= depth && plan.hasRelations
      ? populationRequest({
          args,
          currentDepth: 1,
          depth,
          draft,
          fieldAccessIDs,
          payload,
          plan,
          req,
          target,
        })
      : undefined
  if (typeof population === 'string') {
    return population
  }
  const db = encodeDb(target, 'find', dbArgs, true)
  if (typeof db === 'string') {
    return db
  }
  const fieldAccess = compiledFieldAccess(prepared, fieldAccessIDs)
  if (typeof fieldAccess === 'string') {
    return fieldAccess
  }
  const request = `{"op":"find","plan":${planID},"db":${db.db},${readRequest({
    currentDepth: 1,
    depth,
    fieldAccess,
    fieldAccessIDs,
    flattenLocales: true,
    payload,
    plan,
    req,
    select: undefined,
    showHiddenFields: Boolean(args.showHiddenFields),
  }).slice(0, -1)}${population ? `,"pop":${population.json}` : ''}}`
  return {
    functions: [...fieldAccessIDs.values()],
    op: 'find',
    payload: db.payload,
    population: population?.context,
    request,
    target,
  }
}

/**
 * The hooked read lane (`./hooked.ts`): the request of `op` on the arguments the
 * `beforeOperation` hooks returned and what the lane resolved in JS (`undefined`: a guard
 * failed), the native call and the mode.
 */
export const hookedRequestBuilders: Record<
  Exclude<Op, 'findGlobal'>,
  (args: Any, resolved?: HookedResolved) => Fused | undefined
> = {
  count: (args, resolved) => buildCountRequest(args, true, resolved),
  find: (args, resolved) => buildFindRequest(args, false, true, resolved),
  findByID: (args, resolved) =>
    buildFindByIDRequest(args, false, false, undefined, undefined, true, resolved),
}
export { mode as fuseMode, runNative as runFusedNative }

const textRequestBuilders: Record<Exclude<Op, 'findGlobal'>, (args: Any) => Fused | undefined> = {
  count: buildCountRequest,
  find: (args) => buildFindRequest(args, true),
  findByID: (args) => buildFindByIDRequest(args, false, true),
}

/**
 * The final JSON text of the operation's result when the fused lane serves the call, else
 * `undefined` (RUST_HTTP_LANES.md 3.2): the same guards and core as the materialized lane, with
 * the text canonical (`text === JSON.stringify(JSON.parse(text))`, section 3.1) so a response can
 * send it as its body. `undefined` has run nothing observable; the caller then runs the exact
 * operation. In shadow mode the text is checked against `JSON.stringify(JSON.parse(text))` and
 * `undefined` is returned (the exact operation serves the call; the materialized lane's shadow
 * compares the core's results with the exact lane).
 */
export const fusedOperationText = ({
  operation,
  operationArgs,
}: {
  operation: 'count' | 'find' | 'findByID' | 'findGlobal'
  operationArgs: Any
}): Promise<string | Uint8Array<ArrayBuffer> | undefined> | string | undefined => {
  if (mode === 'off' || operation === 'findGlobal') {
    return undefined
  }
  let fused: Fused | undefined
  try {
    fused = textRequestBuilders[operation](operationArgs)
  } catch {
    return guard('error')
  }
  if (!fused) {
    return undefined
  }
  if (fused.txn !== undefined) {
    // the byte lanes serve requests outside transactions
    return guard('transaction')
  }
  if (fused.population) {
    // the dataloader / request state of a populated result needs its objects
    return guard('populate:text')
  }
  const request = `${fused.request.slice(0, -1)},"canonical":true}`
  const { replayJoins } = fused
  const finish = <T extends string | Uint8Array<ArrayBuffer>>(result: T) => {
    if (typeof result === 'string' && result.charCodeAt(0) === 33 /* ! */) {
      count(stats.bails, result.slice(1))
      return undefined
    }
    count(stats.hits, `${operation}:text`)
    if (mode === 'shadow') {
      const text = typeof result === 'string' ? result : new TextDecoder().decode(result)
      if (JSON.stringify(JSON.parse(text)) !== text) {
        recordDiff({
          kind: 'text',
          op: operation,
          request,
          ...firstDifference(JSON.stringify(JSON.parse(text)), text),
        })
      }
      return undefined
    }
    replayJoins?.(operationArgs.joins)
    return result
  }
  // the asynchronous backends give the text as the response body's bytes (`runBytes`)
  const { runBytes } = fused.target
  if (!runBytes) {
    const text = runNative({ ...fused, request })
    return typeof text === 'string' ? finish(text) : text.then(finish)
  }
  let pending: Promise<string | Uint8Array<ArrayBuffer>>
  try {
    pending = runBytes(request, fused.payload)
  } catch {
    return finish('!native:error')
  }
  return pending.then(finish)
}

const graphQLRequestBuilders: Record<Exclude<Op, 'count'>, (args: Any) => Fused | undefined> = {
  find: (args) => buildFindRequest(args, true),
  findByID: (args) => buildFindByIDRequest(args, false, true),
  findGlobal: (args) => (isGlobalsOff ? undefined : buildFindGlobalRequest(args)),
}

/**
 * The GraphQL byte lane (FUSE_CONTRACT.md section 13): the response body graphql-http would send
 * for a request whose one root field is Payload's read resolver calling `operation` with
 * `operationArgs`, written by the core from the fused result with `gql` (the response plan of
 * @payloadcms/graphql's `utilities/byteLane.ts`, JSON). `undefined` when the lane does not serve
 * the call (a guard, a bail, the lanes off or in shadow mode): nothing observable ran, and the
 * request runs on graphql-js. The text lane's guards (no population: GraphQL reads with
 * `depth: 0`). `relations`: the plan's relationship fields (section 14, `./graphqlRelations.ts`).
 */
export const fusedGraphQLBytes = ({
  gql,
  operation,
  operationArgs,
  relations,
}: {
  gql: string
  operation: Exclude<Op, 'count'>
  operationArgs: Any
  relations?: GraphQLRelations
}):
  | Promise<string | Uint8Array<ArrayBuffer> | undefined>
  | string
  | Uint8Array<ArrayBuffer>
  | undefined => {
  if (mode !== 'on') {
    return undefined
  }
  let fused: Fused | undefined
  try {
    fused = graphQLRequestBuilders[operation](operationArgs)
  } catch {
    return guard('error')
  }
  if (!fused) {
    return undefined
  }
  if (fused.txn !== undefined) {
    return guard('transaction')
  }
  if (fused.population) {
    return guard('populate:text')
  }
  let loads: ReturnType<typeof graphQLRelationsRequest> | undefined
  try {
    loads = relations && graphQLRelationsRequest({ operationArgs, relations, target: fused.target })
  } catch {
    return guard('error')
  }
  if (typeof loads === 'string') {
    return guard(loads)
  }
  const request = `${fused.request.slice(0, -1)},"canonical":true,"gql":${gql}${loads?.text ?? ''}}`
  const { replayJoins } = fused
  const finish = <T extends string | Uint8Array<ArrayBuffer>>(result: T) => {
    if (typeof result === 'string' && result.charCodeAt(0) === 33 /* ! */) {
      count(stats.bails, result.slice(1))
      noteAccessWhereBail(operationArgs.req?.payload, result)
      return undefined
    }
    count(stats.hits, `${operation}:graphql`)
    replayJoins?.(operationArgs.joins)
    return loads ? settleGraphQLRelations(result, loads.context) : result
  }
  const { runBytes } = fused.target
  if (!runBytes) {
    const text = runNative({ ...fused, request })
    return typeof text === 'string' ? finish(text) : text.then(finish)
  }
  let pending: Promise<string | Uint8Array<ArrayBuffer>>
  try {
    pending = runBytes(request, fused.payload)
  } catch {
    return finish('!native:error')
  }
  return pending.then(finish)
}
