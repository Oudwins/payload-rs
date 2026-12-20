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
import type { FusedRead } from './index.js'

import { buildAfterOperation } from '../../../payload/src/collections/operations/utilities/buildAfterOperation.js'
import { buildBeforeOperation } from '../../../payload/src/collections/operations/utilities/buildBeforeOperation.js'
import { callUserFunction } from '../../../payload/src/utilities/callUserFunction.js'
import { sanitizeSelect } from '../../../payload/src/utilities/sanitizeSelect.js'
import { skipCompilation } from '../../../payload/src/utilities/skipCompilation.js'
import { isCompileRefused } from '../compile/compileFunction.js'
import { compileGuardsInstalled } from '../compile/guard.js'
import { hookedAfterRead } from './hookedAfterRead.js'
import {
  fuseMode,
  hookedRequestBuilders,
  isAcceptedRequest,
  isServedTransaction,
  runFusedNative,
} from './index.js'
import { isPlainObject } from './inert.js'
import { getHookedCollectionPlan } from './plan.js'
import { canonical, firstDifference } from './shadow.js'
import { count, recordDiff, stats } from './stats.js'
import { getFusedTarget } from './targets.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

type Op = 'count' | 'find' | 'findByID'

const isOff = process.env.PAYLOAD_RS_FUSE_HOOKED === 'off'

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
  if (isOff || fuseMode === 'off' || !isCandidate(args)) {
    return undefined
  }
  if (isTrimmed && args.collection.config?.hooks?.beforeOperation?.length) {
    // the request is built from what the hooks return (a call its guards refuse continues on the
    // exact lane after them), so it is not built from the caller's arguments as well
    return withBeforeOperation(op, args, continueExact)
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
const isCandidate = (args: Any) => {
  if (!isPlainObject(args)) {
    return false
  }
  const collection: Any = args.collection
  const req: Any = args.req
  if (
    typeof collection !== 'object' ||
    collection === null ||
    (!args.overrideAccess && isReadAccessRefused(collection)) ||
    !isAcceptedRequest(req)
  ) {
    return false
  }
  const payload = req.payload
  if (typeof payload !== 'object' || payload === null) {
    return false
  }
  const plan = getHookedCollectionPlan(collection, payload)
  if (!plan.eligible || plan.hooked === undefined) {
    return false
  }
  const target = getFusedTarget(payload.db)
  // a transaction user code may share stays on the exact lane (a Rust-owned one is served)
  return typeof target !== 'string' && isServedTransaction(req, target)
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
): Promise<Any> => {
  const read = await (fuseMode === 'shadow' ? shadowRead(fused, args) : nativeRead(fused))
  if (read === undefined) {
    return continueExact(args)
  }
  count(stats.hits, `${op}:hooked`)
  if (fused.txn !== undefined) {
    count(stats.transactions, `${op}:hooked`)
  }
  fused.replayJoins?.(args.joins)
  const fullWhere = fused.hooked!.fullWhere
  if (op === 'find') {
    return findTail(args, read, fullWhere)
  }
  if (op === 'findByID') {
    return findByIDTail(args, read, fullWhere)
  }
  return buildAfterOperation({
    args,
    collection: args.collection.config,
    operation: 'count',
    overrideAccess: args.overrideAccess,
    result: read,
  })
}

/** The native read's result, or `undefined` when it bailed. */
const nativeRead = async (fused: FusedRead) => {
  const text = await runFusedNative(fused)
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
  const { hooked, op, request, target } = fused
  const text = await runFusedNative(fused)
  if (text.charCodeAt(0) === 33 /* ! */) {
    count(stats.bails, `hooked:${text.slice(1)}`)
    return undefined
  }
  const payload = args.req.payload
  const { method } = hooked!.db
  const requestArgs: Any = hooked!.db.args
  // the operation's `payload.db` call reads in `req`'s transaction (its session)
  const dbArgs =
    fused.txn === undefined
      ? requestArgs
      : { ...requestArgs, req: { ...requestArgs.req, transactionID: args.req.transactionID } }
  const report = (difference: Record<string, unknown>) =>
    recordDiff({ ...difference, lane: 'hooked', op, request })
  const reference = target.shadowExact
    ? await target.shadowExact(
        fused.payload,
        () => payload.db[method](dbArgs),
        report,
        fused.txn !== undefined,
      )
    : await payload.db[method](dbArgs)
  const config = args.collection.config
  const expected =
    config.auth && method === 'find'
      ? {
          ...reference,
          docs: reference.docs.map((doc: Any) => ({ ...doc, collection: config.slug })),
        }
      : config.auth && method === 'findOne' && reference
        ? { ...reference, collection: config.slug }
        : reference
  const exactText = canonical(expected)
  const fusedText = canonical(JSON.parse(text))
  if (exactText !== fusedText) {
    report({ kind: 'result', ...firstDifference(exactText, fusedText) })
  }
  return expected ?? undefined
}

/** `findOperation` from its `beforeRead` hooks on (packages/payload/src/collections/operations/find.ts). */
const findTail = async (args: Any, result: Any, fullWhere: Any) => {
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
  const select = sanitizeSelect({
    fields: collectionConfig.flattenedFields,
    select: incomingSelect,
  })

  // beforeRead - Collection
  if (collectionConfig?.hooks?.beforeRead?.length) {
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
const findByIDTail = async (args: Any, doc: Any, query: Any) => {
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
  const select = sanitizeSelect({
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
