/**
 * The hooked read lane (FUSE_CONTRACT.md section 11): `find`, `findByID` and `count` of a
 * collection whose read path holds user hooks (collection `beforeOperation`, `beforeRead`,
 * `afterRead`, `afterOperation`, field `afterRead`, rich text editor hooks). The hooks run in JS,
 * where upstream runs them and with upstream's arguments, by upstream's own code
 * (`buildBeforeOperation`, `buildAfterOperation`, the hook loops of the operations) and
 * `hookedAfterRead`; the database read in between runs as one fused native call (driver I/O,
 * decode, transform and the result JSON in Rust, materialized with one `JSON.parse`), instead of
 * the query building, the driver lane and the field traversal on the exact lane.
 *
 * The lane is taken only when the fused lanes refused the call for its hooks and the caller's
 * arguments pass the lane's guards up to the database call (the same guards as the fused lanes,
 * without the `afterRead` ones). After the `beforeOperation` hooks ran, anything the lane does not serve (a
 * guard on the arguments they returned, a native bail) continues on the exact lane after the
 * `beforeOperation` hooks (`continueExact`), so every hook runs once.
 *
 * `PAYLOAD_RS_FUSE_HOOKED=off` turns the lane off (the calls run on the exact lane); it is also off
 * with the fused lanes (`PAYLOAD_RS_FUSE=off`).
 *
 * Shadow mode (`PAYLOAD_RS_FUSE=shadow`): the lane runs, and its native read is compared with the
 * adapter's `payload.db` call of the same arguments (and, on MongoDB, the driver operations it
 * sends), whose result the lane then continues with.
 */
import type { FusedRead, HookedResolved } from './index.js'

import { executeAccess } from '../../../payload/src/auth/executeAccess.js'
import { buildAfterOperation } from '../../../payload/src/collections/operations/utilities/buildAfterOperation.js'
import { buildBeforeOperation } from '../../../payload/src/collections/operations/utilities/buildBeforeOperation.js'
import { sanitizeSortQuery } from '../../../payload/src/collections/operations/utilities/sanitizeSortQuery.js'
import { validateQueryPaths } from '../../../payload/src/database/queryValidation/validateQueryPaths.js'
import { validateSortQuery } from '../../../payload/src/database/queryValidation/validateSortQuery.js'
import { NotFound } from '../../../payload/src/errors/index.js'
import { callUserFunction } from '../../../payload/src/utilities/callUserFunction.js'
import { hasDraftsEnabled } from '../../../payload/src/utilities/getVersionsConfig.js'
import { resolveSelect } from '../../../payload/src/utilities/resolveSelect.js'
import { sanitizeSelect } from '../../../payload/src/utilities/sanitizeSelect.js'
import { skipCompilation } from '../../../payload/src/utilities/skipCompilation.js'
import { isCompileRefused } from '../compile/compileFunction.js'
import { compileGuardsInstalled } from '../compile/guard.js'
import { hookedAfterRead } from './hookedAfterRead.js'
import {
  afterReadDepth,
  fuseMode,
  hookedRequestBuilders,
  isAcceptedRequest,
  isServedTransaction,
  runFusedNative,
} from './index.js'
import { isPlainObject } from './inert.js'
import { hasJoins } from './joins.js'
import { getHookedCollectionPlan } from './plan.js'
import { canonical, firstDifference } from './shadow.js'
import { count, recordDiff, stats } from './stats.js'
import { getFusedTarget } from './targets.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

type Op = 'count' | 'find' | 'findByID'

const isOff = process.env.PAYLOAD_RS_FUSE_HOOKED === 'off'

/**
 * `PAYLOAD_RS_FUSE_HOOKED_NATIVE=off` turns off the native `afterRead` of the lane's finds
 * (`nativeAfterRead`): their documents get the `beforeRead` hooks and the `afterRead` field
 * traversal in JS, and a find whose read access the compiler refused runs on the exact lane.
 */
const isNativeOff = process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE === 'off'

/**
 * `PAYLOAD_RS_FUSE_HOOKED_TRIM=off` (a measurement switch): the request is also built from the
 * caller's arguments before the `beforeOperation` hooks, as a guard (WP-AN's order).
 */
const isTrimmed = process.env.PAYLOAD_RS_FUSE_HOOKED_TRIM !== 'off'

/** The exact lane after the `beforeOperation` hooks, on the arguments they returned. */
type ContinueExact = (args: Any) => Promise<Any>

/**
 * The operation's promise when the hooked lane serves the call, else `undefined` (nothing ran).
 * Called after the fused lane returned `undefined`.
 */
export const hookedRead = (
  op: Op,
  args: Any,
  continueExact: ContinueExact,
): Promise<Any> | undefined => {
  if (isOff || fuseMode === 'off' || !isCandidate(op, args)) {
    return undefined
  }
  if (isTrimmed && args.collection.config?.hooks?.beforeOperation?.length) {
    // the request is built from what the hooks return (a call its guards refuse continues on the
    // exact lane after them), so it is not built from the caller's arguments as well
    return withBeforeOperation(op, args, continueExact)
  }
  if (isTrimmed && isResolvedInJS(op, args) && isNativeAfterRead(op, args)) {
    // the request reads what the `select` function and the read access return (no
    // `beforeOperation` hooks: the exact lane after them is the whole operation)
    return resolveAndRead(op, args, continueExact)
  }
  if (needsJSSteps(op, args)) {
    // only a native `afterRead` read runs them in JS: the exact lane runs the whole operation
    return undefined
  }
  // the guards on the caller's arguments: a call they refuse runs on the exact lane whole
  const fused = hookedRequestBuilders[op](args)
  if (!fused?.hooked) {
    return undefined
  }
  return args.collection.config?.hooks?.beforeOperation?.length
    ? withBeforeOperation(op, args, continueExact)
    : readAndFinish(op, args, fused, continueExact)
}

/** The call's collection has hooks on its read path and could be read on a fused target now. */
const isCandidate = (op: Op, args: Any) => {
  if (!isPlainObject(args)) {
    return false
  }
  const collection: Any = args.collection
  const req: Any = args.req
  if (typeof collection !== 'object' || collection === null || !isAcceptedRequest(req)) {
    return false
  }
  const payload = req.payload
  if (typeof payload !== 'object' || payload === null) {
    return false
  }
  // a read access the compiler refused: only a find the lane can read with its native
  // `afterRead` (decided again after the `beforeOperation` hooks, before any other step)
  const isAccessRefused = !args.overrideAccess && isReadAccessRefused(collection)
  // the same for a `select` function (only the native `afterRead` read resolves it in JS)
  const isSelectFunction = op !== 'count' && typeof collection.config?.select === 'function'
  const needsNative = isAccessRefused || isSelectFunction
  if (needsNative && (op !== 'find' || isNativeOff || neverNative.has(collection))) {
    return false
  }
  // a small population batch, or a call that populates with the caller's arguments
  // (`beforeOperation` hooks rarely change the depth), runs on the exact lane whole: no plan
  // lookup, no hooks in JS before it
  if (needsNative && isSmallBatch(args)) {
    return false
  }
  const isPopulating = needsNative && populatesAtDepth(args, payload)
  if (isPopulating && hasRelations.get(collection) === true) {
    return false
  }
  const plan = getHookedCollectionPlan(collection, payload)
  if (needsNative && plan.eligible) {
    hasRelations.set(collection, (plan as Any).hasRelations)
    if (isPopulating && (plan as Any).hasRelations) {
      return false
    }
  }
  if (!plan.eligible) {
    count(stats.ineligible, `hooked:${plan.reason}`)
    return false
  }
  if (plan.hooked === undefined) {
    return false
  }
  if ((isAccessRefused || isSelectFunction) && !hasNativeFields(plan, args)) {
    // without `overrideAccess` that holds for every call until the config changes; a change that
    // would make it native only goes unnoticed (the exact lane serves the calls)
    neverNative.add(collection)
    return false
  }
  const target = getFusedTarget(payload.db)
  if (typeof target === 'string') {
    count(stats.guards, `hooked:${target}`)
    return false
  }
  // a transaction user code may share stays on the exact lane (a Rust-owned one is served)
  if (!isServedTransaction(req, target)) {
    count(stats.guards, 'hooked:transaction')
    return false
  }
  return true
}

/**
 * The call runs steps of upstream in JS before the request is built: the collection of a `find` /
 * `findByID` has a `select` function (`resolveSelect` calls it), or the read access runs
 * (`executeAccess`, without `overrideAccess`).
 */
const isResolvedInJS = (op: Op, args: Any) =>
  !args?.overrideAccess ||
  (op !== 'count' && typeof args?.collection?.config?.select === 'function')

/**
 * The steps between `beforeOperation` and the read the lane runs in JS only for a native
 * `afterRead` read (`resolveAndRead`): a `select` function, a read access the compiler refused.
 * Other calls that need them run on the exact lane, like before the lane ran them.
 */
const needsJSSteps = (op: Op, args: Any) =>
  (op !== 'count' && typeof args?.collection?.config?.select === 'function') ||
  (!args?.overrideAccess && isReadAccessRefused(args?.collection))

/**
 * Collections whose read access the compiler refused and whose hooked plan has no native
 * `afterRead` without `overrideAccess` (`hasNativeFields`): their calls skip the plan lookup.
 */
const neverNative = new WeakSet<object>()

/**
 * The plan's `afterRead` field traversal runs natively for this call: the plan holds every
 * function of it (`hookedFieldsNative`), and without `overrideAccess` no field read access is
 * needed.
 */
const hasNativeFields = (plan: Any, args: Any) =>
  plan.eligible &&
  plan.hookedFieldsNative === true &&
  (Boolean(args.overrideAccess) || plan.fieldAccess.length === 0)

/**
 * A find whose documents the native read returns after the collection's `beforeRead` and the
 * `afterRead` field traversal (`HookedResolved.nativeAfterRead`): `hasNativeFields` and nothing to
 * populate (`depth && currentDepth <= depth` false, or no relationship fields), on the arguments
 * the `beforeOperation` hooks returned.
 */
const isNativeAfterRead = (op: Op, args: Any) => {
  if (op !== 'find' || isNativeOff) {
    return false
  }
  const payload = args.req.payload
  const plan = getHookedCollectionPlan(args.collection, payload)
  if (!hasNativeFields(plan, args)) {
    return false
  }
  return !(plan as Any).hasRelations || !populatesAtDepth(args, payload)
}

/**
 * `afterRead` would populate relationship fields with these arguments (`depth &&
 * currentDepth <= depth`), or the depth is not a number the request accepts.
 */
const populatesAtDepth = (args: Any, payload: Any) => {
  const depth = afterReadDepth(args.depth, payload.config)
  const currentDepth = args.currentDepth || 1
  return (
    typeof currentDepth !== 'number' ||
    !Number.isFinite(depth) ||
    Boolean(depth && currentDepth <= depth)
  )
}

/**
 * A population batch (`where: { id: { in } }`) of fewer IDs than
 * `PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS` (default 64): the native read's fixed cost (two request
 * builds, the fused read's own decode) outweighs the JS traversal it saves, so it runs on the exact
 * lane whole (measured on the bench's replay shapes: #001 back to the exact lane's CPU, the heavy
 * shapes unchanged or faster). Read per call (tests set it).
 */
const isSmallBatch = (args: Any) => {
  const ids = args.where?.id?.in
  return (
    Array.isArray(ids) &&
    ids.length < Number(process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS ?? 64)
  )
}

/** `hasRelations` of a collection's hooked plan when last built (a stale value only costs speed). */
const hasRelations = new WeakMap<object, boolean>()

/**
 * The request's guards accept the call with the arguments the `beforeOperation` hooks returned,
 * before any step runs in JS (a refusal after them would run those steps again on the exact
 * lane): the request built as if `select` were the call's own, the read access returned `true`
 * and the paths were validated.
 */
const isServedBeforeJS = (op: Op, args: Any, nativeAfterRead: boolean) => {
  try {
    const config = args.collection.config
    const hooked = hookedRequestBuilders[op](args, {
      access: args.overrideAccess ? undefined : { value: true },
      nativeAfterRead,
      select:
        op === 'count'
          ? undefined
          : sanitizeSelect({ fields: config.flattenedFields, select: args.select }),
      validated: !args.overrideAccess,
    })?.hooked
    return hooked !== undefined && Boolean(hooked.native) === nativeAfterRead
  } catch {
    return false
  }
}

/** The operation's result when the read access returned `false` (`disableErrors`). */
const deniedResult = (op: Op, args: Any) =>
  op === 'find'
    ? {
        docs: [],
        hasNextPage: false,
        hasPrevPage: false,
        limit: args.limit,
        nextPage: null,
        page: 1,
        pagingCounter: 1,
        prevPage: null,
        totalDocs: 0,
        totalPages: 1,
      }
    : op === 'findByID'
      ? null
      : { totalDocs: 0 }

/**
 * Upstream's steps between the `beforeOperation` hooks and the database call the lane runs in JS
 * (`resolveSelect`, `executeAccess`, `validateSortQuery` / `validateQueryPaths`), on the
 * arguments the hooks returned, then the read. A call the request's
 * guards refuse continues on the exact lane (which runs those steps again, `hooked:after-js`);
 * one the lanes can never serve does so before them.
 */
const resolveAndRead = async (op: Op, args: Any, continueExact: ContinueExact): Promise<Any> => {
  const config = args?.collection?.config
  const req: Any = args?.req
  const incomingSelect: Any = args?.select
  const { id, disableErrors, overrideAccess, sort, where }: Any = args ?? {}
  if (!isPlainObject(args) || typeof config !== 'object' || config === null) {
    // the request's guards refuse it
    count(stats.guards, 'args:object')
    return continueExact(args)
  }
  if (args.includeLockStatus) {
    count(stats.guards, 'includeLockStatus')
    return continueExact(args)
  }
  if (args.draft && hasDraftsEnabled(config)) {
    count(stats.guards, 'hooked:draft')
    return continueExact(args)
  }
  const nativeAfterRead = isNativeAfterRead(op, args) && isServedBeforeJS(op, args, true)
  if (!nativeAfterRead) {
    if (needsJSSteps(op, args)) {
      // the steps run on the exact lane (nothing ran in JS but the `beforeOperation` hooks)
      count(stats.guards, 'hooked:before-js')
      return continueExact(args)
    }
    return readRaw(op, args, continueExact)
  }
  const resolved: HookedResolved = {
    nativeAfterRead,
    select:
      op === 'count'
        ? undefined
        : sanitizeSelect({
            fields: config.flattenedFields,
            select: resolveSelect({
              config: config.select,
              operation: 'read',
              req,
              select: incomingSelect,
            }),
          }),
  }
  if (!overrideAccess) {
    const value = await executeAccess(
      op === 'findByID'
        ? { id, slug: config.slug, disableErrors, req }
        : { slug: config.slug, disableErrors, req },
      config.access.read,
    )
    // If errors are disabled, and access returns false, return empty results
    if (value === false) {
      return deniedResult(op, args)
    }
    resolved.access = { value }
    // `validateSortQuery` / `validateQueryPaths` (which may rewrite `where`, e.g. join paths and
    // the read access of related collections), before the request is built from what they leave;
    // a collection with joins keeps upstream's order of `sanitizeJoinQuery` in between: guarded
    if (op !== 'findByID' && !(hasJoins(config) && args.joins !== false)) {
      if (op === 'find') {
        const policies = { collections: {}, globals: {} }
        await validateSortQuery({
          collectionConfig: config,
          overrideAccess,
          policies,
          req,
          sort: sanitizeSortQuery({
            fields: config.flattenedFields,
            sort: sort || config.defaultSort,
          }),
        })
        await validateQueryPaths({
          collectionConfig: config,
          overrideAccess,
          policies,
          req,
          where,
        })
      } else {
        await validateQueryPaths({
          collectionConfig: config,
          overrideAccess,
          req,
          where,
        })
      }
      resolved.validated = true
    }
  }
  let fused: FusedRead | undefined
  try {
    fused = hookedRequestBuilders[op](args, resolved)
  } catch {
    fused = undefined
  }
  if (!fused?.hooked) {
    count(stats.guards, 'hooked:after-js')
    return continueExact(args)
  }
  return readAndFinish(op, args, fused, continueExact, resolved)
}

/**
 * Without `overrideAccess`, the lane serves a call only with the collection's read access
 * compiled (`prepare`'s `compiledAccess`, after the `beforeOperation` hooks): known before the
 * plan's checks when the function is one the compiler refused (final) or no compile guards are
 * installed. The call then runs on the exact lane whole (its `beforeOperation` hooks included).
 */
const isReadAccessRefused = (collection: Any) => {
  const read = collection.config?.access?.read
  return typeof read !== 'function' || !compileGuardsInstalled() || isCompileRefused(read)
}

/** The `beforeOperation` hooks, then the read of what they returned (or the exact lane). */
const withBeforeOperation = async (
  op: Op,
  incomingArgs: Any,
  continueExact: ContinueExact,
): Promise<Any> => {
  // beforeOperation - Collection
  const args: Any =
    op === 'count'
      ? await buildBeforeOperation({
          args: incomingArgs,
          collection: incomingArgs.collection.config,
          operation: 'count',
          overrideAccess: incomingArgs.overrideAccess!,
        })
      : await buildBeforeOperation({
          args: incomingArgs,
          collection: incomingArgs.collection.config,
          operation: 'read',
          overrideAccess: incomingArgs.overrideAccess!,
        })

  if (isResolvedInJS(op, args) && isNativeAfterRead(op, args)) {
    return resolveAndRead(op, args, continueExact)
  }
  if (needsJSSteps(op, args)) {
    count(stats.guards, 'hooked:before-js')
    return continueExact(args)
  }
  return readRaw(op, args, continueExact)
}

/** The read of the arguments as they are (no step in JS), or the exact lane after them. */
const readRaw = (op: Op, args: Any, continueExact: ContinueExact): Promise<Any> => {
  let fused: FusedRead | undefined
  try {
    fused = hookedRequestBuilders[op](args)
  } catch {
    fused = undefined
  }
  if (!fused?.hooked) {
    return continueExact(args)
  }
  return readAndFinish(op, args, fused, continueExact)
}

/** The native read, then the operation's rest in JS (`continueExact` when the read bailed). */
const readAndFinish = async (
  op: Op,
  args: Any,
  fused: FusedRead,
  continueExact: ContinueExact,
  resolved?: HookedResolved,
): Promise<Any> => {
  if (fused.hooked!.native) {
    return readNativeAndFinish(args, fused, resolved!)
  }
  let read = await (fuseMode === 'shadow' ? shadowRead(fused, args) : nativeRead(fused, args.req))
  if (read === undefined) {
    if (!resolved) {
      return continueExact(args)
    }
    // the steps the lane ran in JS are not run again: the operation's own database call
    read = await adapterRead(fused, args)
  }
  count(stats.hits, `${op}:hooked`)
  if (fused.txn !== undefined) {
    count(stats.transactions, `${op}:hooked`)
  }
  fused.replayJoins?.(args.joins)
  const fullWhere = fused.hooked!.fullWhere
  if (op === 'find') {
    return findTail(args, read, fullWhere, resolved)
  }
  if (op === 'findByID') {
    return findByIDTail(args, read, fullWhere, resolved)
  }
  return buildAfterOperation({
    args,
    collection: args.collection.config,
    operation: 'count',
    overrideAccess: args.overrideAccess,
    result: read,
  })
}

/**
 * A find read with its native `afterRead` (`hooked.native`): the documents go to the collection
 * `afterRead` hooks. A native bail reads with the operation's own database call and runs the
 * `beforeRead` hooks and the field traversal in JS. Shadow mode runs that JS path on the adapter's
 * result too, compares the documents with the native ones and continues with its own.
 */
const readNativeAndFinish = async (args: Any, fused: FusedRead, resolved: HookedResolved) => {
  const fullWhere = fused.hooked!.fullWhere
  const text = await runHookedNative(fused, args.req)
  const bailed = text.charCodeAt(0) === 33 /* ! */
  if (bailed) {
    count(stats.bails, `hooked:${text.slice(1)}`)
  }
  if (bailed || fuseMode === 'shadow') {
    const { op, request, target } = fused
    const report = (difference: Record<string, unknown>) =>
      recordDiff({ ...difference, lane: 'hooked-native', op, request })
    const read = await adapterRead(
      fused,
      args,
      bailed
        ? undefined
        : (call) =>
            target.shadowExact
              ? target.shadowExact(fused.payload, call, report, fused.txn !== undefined)
              : call(),
    )
    count(stats.hits, bailed ? 'find:hooked' : 'find:hooked-native')
    fused.replayJoins?.(args.joins)
    return findTail(args, read, fullWhere, resolved, {
      compare: bailed
        ? undefined
        : (result: Any) => {
            const exactText = canonical(result)
            const fusedText = canonical(JSON.parse(text))
            if (exactText !== fusedText) {
              report({ kind: 'result', ...firstDifference(exactText, fusedText) })
            }
          },
      isAfterRead: false,
    })
  }
  count(stats.hits, 'find:hooked-native')
  if (fused.txn !== undefined) {
    count(stats.transactions, 'find:hooked-native')
  }
  fused.replayJoins?.(args.joins)
  return findTail(args, JSON.parse(text), fullWhere, resolved, { isAfterRead: true })
}

/**
 * The lane's native read (`runFusedNative`), outside a transaction through the backend's read cache
 * when it has one (`runCached`: the lane's requests read only what their payload encodes), so a
 * request read before is served without its I/O while none of its collections changed, as the
 * exact lane's reads are; and from an early read of `req` when the backend speculates.
 */
const runHookedNative = (fused: FusedRead, req: object): Promise<string> | string => {
  if (fused.txn === undefined && fused.target.runCached) {
    try {
      const cached = fused.target.runCached(fused.request, fused.payload, req)
      if (cached !== undefined) {
        return cached
      }
    } catch {
      return '!native:error'
    }
  }
  return runFusedNative(fused)
}

/** The native read's result, or `undefined` when it bailed. */
const nativeRead = async (fused: FusedRead, req: object) => {
  const text = await runHookedNative(fused, req)
  if (text.charCodeAt(0) === 33 /* ! */) {
    count(stats.bails, `hooked:${text.slice(1)}`)
    return undefined
  }
  return JSON.parse(text)
}

/**
 * Shadow mode: the native read, then the adapter's call (traced on MongoDB, its driver operations
 * compared with the fused reads); the adapter's result (with the auth `collection` key the
 * operation adds) is returned, `undefined` (the exact lane runs) when the native read bailed.
 */
const shadowRead = async (fused: FusedRead, args: Any) => {
  const { op, request, target } = fused
  const text = await runHookedNative(fused, args.req)
  if (text.charCodeAt(0) === 33 /* ! */) {
    count(stats.bails, `hooked:${text.slice(1)}`)
    return undefined
  }
  const report = (difference: Record<string, unknown>) =>
    recordDiff({ ...difference, lane: 'hooked', op, request })
  const expected = await adapterRead(fused, args, (call) =>
    target.shadowExact
      ? target.shadowExact(fused.payload, call, report, fused.txn !== undefined)
      : call(),
  )
  const exactText = canonical(expected)
  const fusedText = canonical(JSON.parse(text))
  if (exactText !== fusedText) {
    report({ kind: 'result', ...firstDifference(exactText, fusedText) })
  }
  return expected ?? undefined
}

/**
 * The operation's `payload.db` call of the request's arguments (`run`: how it is called), with the
 * auth `collection` key the operation adds: the result the native read returns.
 */
const adapterRead = async (
  fused: FusedRead,
  args: Any,
  run: (call: () => Promise<Any>) => Promise<Any> = (call) => call(),
) => {
  const payload = args.req.payload
  const { method } = fused.hooked!.db
  const requestArgs: Any = fused.hooked!.db.args
  // the operation's `payload.db` call reads in `req`'s transaction (its session)
  const dbArgs =
    fused.txn === undefined
      ? requestArgs
      : { ...requestArgs, req: { ...requestArgs.req, transactionID: args.req.transactionID } }
  const reference = await run(() => payload.db[method](dbArgs))
  const config = args.collection.config
  return config.auth && method === 'find'
    ? {
        ...reference,
        docs: reference.docs.map((doc: Any) => ({ ...doc, collection: config.slug })),
      }
    : config.auth && method === 'findOne' && reference
      ? { ...reference, collection: config.slug }
      : reference
}

/** `findOperation` from its `beforeRead` hooks on (packages/payload/src/collections/operations/find.ts). */
const findTail = async (
  args: Any,
  result: Any,
  fullWhere: Any,
  resolved: HookedResolved | undefined,
  native?: {
    /** shadow mode: compares the result after the field traversal with the native one */
    compare?: (result: Any) => void
    /** the read ran the `beforeRead` hooks and the `afterRead` field traversal natively */
    isAfterRead: boolean
  },
) => {
  const {
    collection: { config: collectionConfig },
    currentDepth,
    depth,
    draft: draftsEnabled,
    overrideAccess,
    populate,
    select: incomingSelect,
    showHiddenFields,
  } = args
  const req = args.req!
  const { fallbackLocale, locale } = req
  const select = resolved
    ? resolved.select
    : sanitizeSelect({
        fields: collectionConfig.flattenedFields,
        select: incomingSelect,
      })

  // beforeRead - Collection
  if (!native?.isAfterRead && collectionConfig?.hooks?.beforeRead?.length) {
    result.docs = await Promise.all(
      result.docs.map(async (doc: Any) => {
        let docRef = doc

        for (const hook of collectionConfig.hooks.beforeRead) {
          docRef =
            (await callUserFunction(
              hook,
              undefined,
              [
                {
                  collection: collectionConfig,
                  context: req.context,
                  doc: docRef,
                  overrideAccess: overrideAccess!,
                  query: fullWhere,
                  req,
                  skipCompilation,
                },
              ],
              'hook',
            )) || docRef
        }

        return docRef
      }),
    )
  }

  // afterRead - Fields
  if (!native?.isAfterRead) {
    result.docs = await Promise.all(
      result.docs.map(async (doc: Any) =>
        hookedAfterRead({
          collection: collectionConfig,
          context: req.context,
          currentDepth,
          depth: depth!,
          doc,
          draft: draftsEnabled!,
          fallbackLocale: fallbackLocale!,
          findMany: true,
          global: null,
          locale: locale!,
          overrideAccess: overrideAccess!,
          populate,
          req,
          select,
          showHiddenFields: showHiddenFields!,
        }),
      ),
    )
  }
  native?.compare?.(result)

  // afterRead - Collection
  if (collectionConfig?.hooks?.afterRead?.length) {
    result.docs = await Promise.all(
      result.docs.map(async (doc: Any) => {
        let docRef = doc

        for (const hook of collectionConfig.hooks.afterRead) {
          docRef =
            (await callUserFunction(
              hook,
              undefined,
              [
                {
                  collection: collectionConfig,
                  context: req.context,
                  doc: docRef,
                  findMany: true,
                  overrideAccess: overrideAccess!,
                  query: fullWhere,
                  req,
                  skipCompilation,
                },
              ],
              'hook',
            )) || docRef
        }

        return docRef
      }),
    )
  }

  // afterOperation - Collection
  return buildAfterOperation({
    args,
    collection: collectionConfig,
    operation: 'find',
    overrideAccess: overrideAccess!,
    result,
  })
}

/**
 * `findByIDOperation` from its `beforeRead` hooks on
 * (packages/payload/src/collections/operations/findByID.ts).
 */
const findByIDTail = async (
  args: Any,
  doc: Any,
  query: Any,
  resolved: HookedResolved | undefined,
) => {
  const {
    collection: { config: collectionConfig },
    currentDepth,
    depth,
    draft: replaceWithVersion = false,
    flattenLocales,
    overrideAccess = false,
    populate,
    req: { fallbackLocale, locale },
    req,
    select: incomingSelect,
    showHiddenFields,
  } = args
  // only a read served by the adapter (`adapterRead`) finds no document (a native read bails)
  if (!doc) {
    if (!args.disableErrors) {
      throw new NotFound(req.t)
    }
    return null
  }
  const select = resolved
    ? resolved.select
    : sanitizeSelect({
        fields: collectionConfig.flattenedFields,
        select: incomingSelect,
      })
  let result = doc

  // beforeRead - Collection
  if (collectionConfig.hooks?.beforeRead?.length) {
    for (const hook of collectionConfig.hooks.beforeRead) {
      result =
        (await callUserFunction(
          hook,
          undefined,
          [
            {
              collection: collectionConfig,
              context: req.context,
              doc: result,
              overrideAccess,
              query,
              req,
              skipCompilation,
            },
          ],
          'hook',
        )) || result
    }
  }

  // afterRead - Fields
  result = await hookedAfterRead({
    collection: collectionConfig,
    context: req.context,
    currentDepth,
    depth: depth!,
    doc: result,
    draft: replaceWithVersion,
    fallbackLocale: fallbackLocale!,
    flattenLocales,
    global: null,
    locale: locale!,
    overrideAccess,
    populate,
    req,
    select,
    showHiddenFields: showHiddenFields!,
  })

  // afterRead - Collection
  if (collectionConfig.hooks?.afterRead?.length) {
    for (const hook of collectionConfig.hooks.afterRead) {
      result =
        (await callUserFunction(
          hook,
          undefined,
          [
            {
              collection: collectionConfig,
              context: req.context,
              doc: result,
              overrideAccess,
              query,
              req,
              skipCompilation,
            },
          ],
          'hook',
        )) || result
    }
  }

  // afterOperation - Collection
  return buildAfterOperation({
    args,
    collection: collectionConfig,
    operation: 'findByID',
    overrideAccess,
    result,
  })
}
