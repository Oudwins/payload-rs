/**
 * Fused writes (packages/engine-rs/FUSED_WRITES.md): an eligible collection `create`,
 * `updateByID`, `deleteByID`, `update` (many) or `delete` (many) runs fully in Rust, its statements in a transaction the Rust driver
 * owns (D4), the result's `afterRead` / population through the fused read core, then the commit,
 * with no JS between the statements. Called by the write operation drop-ins of `../ops-write`:
 * `fuseWrite` returns the operation's promise, or `undefined` when the call runs on the exact lane
 * (a guard failed or the collection is ineligible; nothing observable ran).
 *
 * `PAYLOAD_RS_FUSE_WRITES`: `on` (unset: the default), `off`,
 * `shadow` (write lane-shadow, section 9: the fused lane runs in its transaction and reads the
 * touched collections before aborting, then the exact lane runs with the fused lane's clock and
 * ObjectId readings replayed and its result is returned; results, raw BSON state, the caller's
 * `data` and `req.context` are compared).
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

import type { FusedRead } from '../fuse/index.js'
import type { RecordedReadings } from '../shadow-mongo/replay.js'
import type { DuplicateSource, FusedWriteTarget, WriteResult } from './targets.js'
import type { UploadCreate } from './upload.js'

import { applyUserReadAccess } from '../../../payload/src/auth/applyUserReadAccess.js'
import { sessionsFieldConfig } from '../../../payload/src/auth/baseFields/sessions.js'
import { getFieldsToSign } from '../../../payload/src/auth/getFieldsToSign.js'
import { jwtSign } from '../../../payload/src/auth/jwt.js'
import { generatePasswordSaltHash } from '../../../payload/src/auth/strategies/local/generatePasswordSaltHash.js'
import { sanitizeSortQuery } from '../../../payload/src/collections/operations/utilities/sanitizeSortQuery.js'
import { combineQueries } from '../../../payload/src/database/combineQueries.js'
import { sanitizeWhereQuery } from '../../../payload/src/database/sanitizeWhereQuery.js'
import { payloadOwnFunctions } from '../../../payload/src/fields/config/payloadOwnFunctions.js'
import { appendNonTrashedFilter } from '../../../payload/src/utilities/appendNonTrashedFilter.js'
import { hasDraftsEnabled } from '../../../payload/src/utilities/getVersionsConfig.js'
import { getRestoredStatusesToAuthorize } from '../../../payload/src/versions/getRestoredStatusesToAuthorize.js'
import { isCompiled } from '../compile/index.js'
import { requestTextMemo } from '../compile/snapshot.js'
import {
  canonicalRead,
  canonicalResult,
  evaluateCompiledAccess,
  fusedFindByIDRequest,
  fusedGlobalResultRequest,
  fusedPageRequest,
  fusedResultValue,
  isAcceptedRequest,
  materializeFusedResult,
  settleFusedBytes,
} from '../fuse/index.js'
import { hasDataProperties, isInertTree, isPlainObject } from '../fuse/inert.js'
import { getCollectionPlan, isUploadsOff } from '../fuse/plan.js'
import { comparePopulated } from '../fuse/populate.js'
import { canonical, firstDifference } from '../fuse/shadow.js'
import { isAcceptedWhere } from '../fuse/where.js'
import {
  createReplayTapes,
  installBsonObjectIdReplay,
  installObjectIdReplay,
  installRandomBytesReplay,
  installReplay,
} from '../shadow-mongo/replay.js'
import { committedResult } from './committed.js'
import { getWritePlan } from './plan.js'
import { count, recordDiff, stats } from './stats.js'
import { getFusedWriteTarget } from './targets.js'
import {
  cleanUpDeletedFiles,
  completeUploadScope,
  expectedStoredFiles,
  removeStaged,
  stageUploadFiles,
  uploadCreateGuard,
  uploadDeleteGuard,
  uploadFileData,
  UpstreamError,
} from './upload.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

export { stats as fuseWriteStats } from './stats.js'
export { registerFusedWriteTarget } from './targets.js'

type Mode = 'off' | 'on' | 'shadow'

const mode: Mode =
  process.env.PAYLOAD_RS_FUSE_WRITES === 'off'
    ? 'off'
    : process.env.PAYLOAD_RS_FUSE_WRITES === 'shadow'
      ? 'shadow'
      : 'on'

/** `PAYLOAD_RS_FUSE_RESTORE=off`: restores run the exact lane (a measurement switch). */
const isRestoreFused = process.env.PAYLOAD_RS_FUSE_RESTORE !== 'off'

type Exact = () => Promise<Any>

/** Keys of the `create` operation args (all must be data properties). */
const createArgKeys = [
  'autosave',
  'collection',
  'data',
  'depth',
  'disableTransaction',
  'disableVerificationEmail',
  'draft',
  'duplicateFromID',
  'overrideAccess',
  'overwriteExistingFiles',
  'populate',
  'publishAllLocales',
  'req',
  'select',
  'selectedLocales',
  'showHiddenFields',
]

/** Keys of the `duplicate` operation args (all must be data properties). */
const duplicateArgKeys = [
  ...createArgKeys.filter((key) => key !== 'data' && key !== 'duplicateFromID'),
  'data',
  'id',
]

const guard = (reason: string) => {
  count(stats.guards, reason)
  return undefined
}

/** Keys of the `updateByID` operation args (all must be data properties). */
const updateArgKeys = [
  'autosave',
  'collection',
  'data',
  'depth',
  'disableTransaction',
  'draft',
  'id',
  'overrideAccess',
  'overrideLock',
  'overwriteExistingFiles',
  'populate',
  'publishAllLocales',
  'req',
  'select',
  'showHiddenFields',
  'trash',
  'unpublishAllLocales',
]

/** Keys of the `deleteByID` operation args (all must be data properties). */
const deleteArgKeys = [
  'collection',
  'depth',
  'disableTransaction',
  'id',
  'overrideAccess',
  'overrideLock',
  'populate',
  'req',
  'select',
  'showHiddenFields',
  'trash',
]

/** The ids of collections without a custom ID type, as `ObjectId#toHexString` writes them. */
const objectIDHex = /^[0-9a-f]{24}$/

/**
 * The fused lane of operation `name`, or `undefined` (run the exact lane). `asBytes` (create and
 * updateByID, `fuseWriteBytes`): the promise resolves with `{ bytes }` when the fused lane served
 * the call, else with `{ doc }`, `exact`'s result.
 */
export const fuseWrite = (name: string, args: Any, exact: Exact, asBytes = false) => {
  if (mode === 'off') {
    return undefined
  }
  if (name === 'updateByID' || name === 'deleteByID') {
    return fuseByID(name, args, exact, asBytes)
  }
  if (name === 'update' || name === 'delete') {
    return fuseBulk(name, args, exact)
  }
  if (name === 'duplicate') {
    return isDuplicateOff ? undefined : fuseDuplicate(args, exact)
  }
  if (name === 'restoreVersion') {
    return isRestoreFused ? fuseRestore(args, exact) : undefined
  }
  if (name !== 'create') {
    return undefined
  }
  if (!isPlainObject(args)) {
    return guard('args')
  }
  let checked: ReturnType<typeof checkCreate>
  try {
    checked = checkCreate(args)
  } catch {
    return guard('error')
  }
  if (!checked) {
    return undefined
  }
  return mode === 'shadow'
    ? shadowCreate(checked, args, exact, asBytes)
    : runCreate(checked, args, asBytes ? exactAsDoc(exact) : exact, asBytes)
}

/** `PAYLOAD_RS_FUSE_DUPLICATE=off`: duplicates run on the exact lane (the other writes do not change). */
const isDuplicateOff = process.env.PAYLOAD_RS_FUSE_DUPLICATE === 'off'

/**
 * `duplicate` (collections/operations/duplicate.ts): the create of `{ ...args, data: args.data ||
 * {}, duplicateFromID: id }` with its source read in the same Rust-owned transaction
 * (`DuplicateSource`, FUSED_WRITES.md section 13 "duplicate"); `exact` runs the duplicate itself.
 */
const fuseDuplicate = (args: Any, exact: Exact) => {
  if (!isPlainObject(args) || !hasDataProperties(args, duplicateArgKeys)) {
    return guard('args')
  }
  const { id, ...rest } = args
  const createArgs = { ...rest, data: args.data || {}, duplicateFromID: id }
  let checked: ReturnType<typeof checkCreate>
  try {
    checked = checkCreate(createArgs, true)
  } catch {
    return guard('error')
  }
  if (!checked) {
    return undefined
  }
  // a `data` the caller did not pass is the operation's own `{}`, which no one reads afterwards
  const duplicate = { ...checked, isDataUnread: createArgs.data !== args.data }
  return mode === 'shadow'
    ? shadowCreate(duplicate, createArgs, exact, false)
    : runCreate(duplicate, createArgs, exact, false)
}

/**
 * A REST create / updateByID of upstream's default handlers (the write byte lanes,
 * RUST_HTTP_LANES.md section 6): `{ bytes }`, the UTF-8 bytes of `JSON.stringify(result)`, when the
 * fused lane served the call, else `{ doc }`, the result of `exact` (the exact lane). Served calls
 * leave `req.context` and `req` as the materialized lane does, except for what only `req` holds
 * and no code reads after the operation (the callers' guarantee): the request dataloader is not
 * primed with the result's populated documents, and the creates' `data` (`req.data`) does not
 * get upstream's in-place `beforeValidate` changes.
 */
export const fuseWriteBytes = (name: 'create' | 'updateByID', args: Any, exact: Exact) =>
  fuseWrite(name, args, exact, true) ?? exactAsDoc(exact)()

const exactAsDoc = (exact: Exact) => () => exact().then((doc) => ({ doc }))

/** A native result that is a bail (`!<reason>`; a result as bytes never is). */
const isBail = (text: string | Uint8Array | undefined): text is `!${string}` =>
  typeof text === 'string' && text.charCodeAt(0) === 33 /* ! */

/**
 * A native result of a write that committed while its result read, beside the commit, bailed
 * (`?<reason>`, crates/payload-fuse-write `read_then_finish`; never bytes): the fifth text holds
 * the committed documents, on which `committedResult` runs upstream's result path.
 */
const isCommitted = (text: string | Uint8Array | undefined): text is `?${string}` =>
  typeof text === 'string' && text.charCodeAt(0) === 63 /* ? */

/**
 * The write lane-shadow of a `?<reason>` result: after the exact lane committed the same state
 * (compared), upstream's result path on the fused lane's committed documents (`committedResult`),
 * whose result the caller compares with the exact lane's (`kind: 'committed-result'`). Only the
 * result is compared: the shadow runs one document's calls one at a time and the suites have no
 * concurrent writers, so there is no other snapshot to see; the population it runs on `req` is
 * the shadow's own. `undefined`: it threw (reported).
 */
const shadowCommitted = async (
  checked: Checked,
  name: 'create' | 'delete' | 'deleteByID' | 'restoreVersion' | 'update' | 'updateByID',
  args: Any,
  { committedText, reason }: { committedText: string; reason: string },
  report: (difference: Record<string, unknown>) => void,
) => {
  count(stats.committed, reason)
  const committed = checked.target.committed(committedText, args.collection.config.slug)
  try {
    return { value: await committedResult({ name, args, committed }) }
  } catch (error) {
    report({ kind: 'committed-threw', message: errorSummary(error) })
    return undefined
  }
}

/** `kind: 'committed-result'` when the result path's `fallback` is not the exact lane's result. */
const compareCommitted = (
  exactResult: unknown,
  fallback: { value: unknown } | undefined,
  report: (difference: Record<string, unknown>) => void,
) => {
  if (!fallback) {
    return
  }
  const exactText = canonical(exactResult)
  const fallbackText = canonical(fallback.value)
  if (exactText !== fallbackText) {
    report({ kind: 'committed-result', ...firstDifference(exactText, fallbackText) })
  }
}

/**
 * The lane-shadow's check of a byte-lane result (`bytes`, canonical, crates/payload-fuse
 * `write_result`) against the exact lane's `result`, which the response body must hold as
 * `JSON.stringify` writes it, and against the `req` state the exact lane's nested finds left.
 */
const compareBytes = (bytes: Uint8Array<ArrayBuffer>, result: Any, req: Any) => {
  const { depths, result: resultBytes } = canonicalResult(bytes)
  const fusedJSON = new TextDecoder().decode(resultBytes)
  const exactJSON = JSON.stringify(result)
  if (fusedJSON !== exactJSON) {
    return { kind: 'bytes', ...firstDifference(exactJSON, fusedJSON) }
  }
  const depth = depths.at(-1)
  if (depth !== undefined && req.query?.depth !== depth) {
    return { exact: req.query?.depth, fused: depth, kind: 'req-state' }
  }
  return undefined
}

type Checked = { payload: Any; target: FusedWriteTarget }

/**
 * A create past its guards; `documentID` / `read`: the document's ObjectId and its result read;
 * `requestText`: the `req` snapshot texts the guards took, for the prepare (nothing that runs
 * between the guards and the prepare's synchronous start changes `req`, unless `copyMutable`'s
 * copies ran, after which it is not used); `upload`: an upload collection's create (its file
 * steps, upload.ts).
 */
type CheckedCreate = {
  documentID?: Any
  /** The hit counted: `duplicate` for a duplicate's create. */
  hit: 'create' | 'duplicate'
  /** A duplicate's `data` that only the operation reads (the write lane-shadow does not compare it). */
  isDataUnread?: boolean
  /** An auth collection with the local strategy: the create hashes `data.password` (section 17). */
  isRegistering?: boolean
  read: FusedRead
  requestText: (req: unknown) => string
  /** A duplicate's source (its read runs in the write's transaction). */
  source?: DuplicateSource
  upload?: UploadCreate
} & Checked

/**
 * A by-id write past its guards; `accessWhere`: the update / delete access result when it is a
 * where constraint (upstream combines it into the stored-document read); `read`: the result read
 * the guards built (`resultRead`); `isUploadDelete`: a deleteByID of an upload collection (its
 * stored files are cleaned up after the commit, upload.ts).
 */
type CheckedByID = {
  accessWhere?: unknown
  isUploadDelete?: boolean
  /** An auth collection's update that hashes `data.password` (section 17; `sid`: the session kept). */
  password?: { sid?: string; value: string }
  read: FusedRead
} & Checked

/** `isDuplicate`: `args` are a duplicate's create arguments (`duplicateFromID` set). */
const checkCreate = (args: Any, isDuplicate = false) => {
  if (!hasDataProperties(args, createArgKeys)) {
    return guard('args')
  }
  const { collection, data, req } = args
  if (typeof collection !== 'object' || collection === null || !isAcceptedRequest(req)) {
    return guard('args:req')
  }
  if (req.transactionID) {
    return guard('transaction')
  }
  if (args.disableTransaction) {
    return guard('disableTransaction')
  }
  // `draft` (with drafts `isSavingDraft`) is the prepare's; `autosave` runs updateLatestVersion
  if (
    args.autosave ||
    (!isDuplicate && args.duplicateFromID !== undefined) ||
    args.publishAllLocales !== undefined ||
    args.selectedLocales !== undefined
  ) {
    return guard('args:options')
  }
  if (isTSPrepare && isLocalizedPublish(args)) {
    return guard('drafts:localizedPublish')
  }
  if (args.select !== undefined && args.select !== null) {
    return guard('select')
  }
  if (!isPlainObject(data) || !isInertTree(data, false)) {
    return guard('data')
  }
  if ('id' in data || '_id' in data) {
    return guard('data:id')
  }
  const payload = req.payload
  const plan = getWritePlan(collection, payload)
  if (!plan.eligible) {
    count(stats.ineligible, plan.reason)
    return undefined
  }
  if (plan.auth) {
    // an auth collection's create (section 17): registerLocalStrategy hashes `data.password`
    if (isDuplicate || plan.uploadKeys) {
      count(stats.ineligible, isDuplicate ? 'auth:duplicate' : 'auth:upload')
      return undefined
    }
    if (isTSPrepare) {
      return guard('auth:tsPrepare')
    }
    if (plan.auth.isLocal && typeof data.password !== 'string') {
      // upstream's password validation or pbkdf2 throws
      return guard('auth:password')
    }
  }
  // an upload create's file steps run in JS around the Rust prepare (upload.ts); `upload.data`:
  // the data after `sanitizeUploadData`, which access and the file steps see
  let upload: undefined | UploadCreate
  if (plan.uploadKeys && (isDuplicate || isUploadsOff)) {
    // generateFileData of a duplicate (`isDuplicating`, the source's file) stays upstream's
    count(stats.ineligible, 'upload:create')
    return undefined
  }
  if (plan.uploadKeys) {
    const guarded = uploadCreateGuard(args)
    if (typeof guarded === 'string') {
      return guard(guarded)
    }
    upload = guarded
  } else if (req.file !== undefined) {
    return guard('file')
  }
  const readPlan = getCollectionPlan(collection, payload)
  if (!readPlan.eligible) {
    count(stats.ineligible, `read:${readPlan.reason}`)
    return undefined
  }
  const requestText = requestTextMemo()
  let source: DuplicateSource | undefined
  if (isDuplicate) {
    // getDuplicateDocumentData's read access and source read come before the create access
    const checkedSource = duplicateSource(args, requestText)
    if (typeof checkedSource === 'string') {
      return guard(checkedSource)
    }
    source = checkedSource
  }
  if (!args.overrideAccess) {
    const evaluated = evaluateCompiledAccess(
      plan.access.create,
      {
        id: undefined,
        collectionConfig: collection.config,
        data: upload ? upload.data : data,
        req,
      },
      requestText,
    )
    if (evaluated.reason !== undefined) {
      return guard(evaluated.reason)
    }
  }
  const target = getFusedWriteTarget(payload.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  // a data value the result read would populate from an unserved collection, known from an
  // earlier read of the same shape: before building this call's read
  const shape = readShape(args)
  const knownUnserved = shape === undefined ? undefined : unservedByShape.get(readPlan)?.get(shape)
  if (knownUnserved) {
    if (referencesCollections(collection.config.fields, data, knownUnserved)) {
      return guard('populate:unserved')
    }
    if (knownUnserved.length > 0 && isBackingOff(populateBackoff, collection)) {
      return guard('backoff:populate:related')
    }
  }
  // the result read's guards (population's access without `overrideAccess`, ...) depend on the
  // call, not on the document: checked before the prepare. Outside the shadow (whose tapes record
  // the document's ObjectId inside the fused run) and the TS prepare, the document's id is taken
  // here, in the synchronous run that reaches the prepare's other readings (the ObjectId is
  // upstream's next one: no other ObjectId is generated in between), so this read is the result
  // read
  const documentID =
    mode === 'shadow' || isTSPrepare ? undefined : new (target.objectIdClass as Any)()
  const read = resultRead(
    args,
    documentID ? documentID.toHexString() : placeholderID,
    undefined,
    requestText,
  )
  if (!read) {
    return guard('read')
  }
  if (shape !== undefined && read.population) {
    rememberUnserved(readPlan, shape, read.population.unserved)
  }
  if (read.population?.reachesUnserved) {
    if (referencesCollections(collection.config.fields, data, read.population.unserved)) {
      // the result read would load an unserved collection (a bail after the statements)
      return guard('populate:unserved')
    }
    if (!knownUnserved && isBackingOff(populateBackoff, collection)) {
      return guard('backoff:populate:related')
    }
  }
  return {
    documentID,
    hit: isDuplicate ? ('duplicate' as const) : ('create' as const),
    isRegistering: Boolean(plan.auth?.isLocal),
    payload,
    read,
    requestText,
    source,
    target,
    upload,
  }
}

/**
 * A duplicate's source (getDuplicateDocumentData): `executeAccess` of the read access (compiled;
 * a where constraint is combined into the read), then the fused `findByID` request whose `findOne`
 * is `getLatestCollectionVersion`'s (`combineQueries({ id: { equals } }, accessResults)`, no trash
 * filter: collections with trash stay on the exact lane). A string: the guard reason.
 */
const duplicateSource = (args: Any, requestText: (req: unknown) => string) => {
  const { collection, duplicateFromID: id, req } = args
  const config = collection.config
  if (config.disableDuplicate === true) {
    // upstream throws its APIError
    return 'duplicate:disabled'
  }
  if (typeof id !== 'string' || !objectIDHex.test(id)) {
    return 'id'
  }
  if (config.trash) {
    return 'duplicate:trash'
  }
  let accessWhere: unknown
  if (!args.overrideAccess) {
    const evaluated = evaluateCompiledAccess(
      config.access?.read,
      { id, collectionConfig: config, data: undefined, req },
      requestText,
    )
    if (evaluated.reason !== undefined) {
      return evaluated.reason
    }
    if (evaluated.value !== true) {
      accessWhere = evaluated.value
    }
  }
  const read = fusedFindByIDRequest(
    { id, collection, depth: 0, overrideAccess: true, req, showHiddenFields: true },
    accessWhere ?? true,
    requestText,
  )
  if (!read) {
    return 'duplicate:read'
  }
  return { id, accessWhere, read }
}

/**
 * The collections a result read of one shape leaves unserved (`populationRequest`'s `unserved`),
 * per read plan of the written collection and shape (`readShape`): a create whose data references
 * one is guarded before its read is built. A stale entry only sends calls to the exact lane.
 */
const unservedByShape = new WeakMap<object, Map<string, string[]>>()

/** The arguments `populationRequest`'s unserved collections depend on (`undefined`: not cached). */
const readShape = (args: Any) => {
  const { req } = args
  if (
    args.populate !== undefined ||
    typeof req.locale === 'object' ||
    typeof req.fallbackLocale === 'object'
  ) {
    return undefined
  }
  return JSON.stringify([
    args.depth ?? null,
    Boolean(args.draft),
    Boolean(args.overrideAccess),
    req.payloadAPI ?? null,
    req.locale ?? null,
    req.fallbackLocale ?? null,
  ])
}

const rememberUnserved = (readPlan: object, shape: string, unserved: string[]) => {
  let byShape = unservedByShape.get(readPlan)
  if (!byShape) {
    byShape = new Map()
    unservedByShape.set(readPlan, byShape)
  }
  if (!byShape.has(shape)) {
    byShape.set(shape, unserved)
  }
}

/** A relationship value beforeValidate keeps (its `''` / `'none'` / `'null'` become `null`). */
const isRelationshipValue = (value: unknown) =>
  value !== undefined && value !== null && value !== '' && value !== 'none' && value !== 'null'

/**
 * Whether `data` holds a relationship / upload value of one of `slugs` (in `fields`' traversal:
 * groups, rows, collapsibles, tabs, array and block rows): a create whose result read populates
 * it loads that collection.
 */
const referencesCollections = (fields: Any[], data: Any, slugs: string[]): boolean => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return false
  }
  for (const field of fields) {
    if (field.type === 'relationship' || field.type === 'upload') {
      const values = Array.isArray(data[field.name]) ? data[field.name] : [data[field.name]]
      for (const value of values) {
        if (!isRelationshipValue(value)) {
          continue
        }
        const isPolymorphic = typeof field.relationTo !== 'string'
        if (
          isPolymorphic
            ? typeof value !== 'object' || slugs.includes(value.relationTo)
            : slugs.includes(field.relationTo)
        ) {
          return true
        }
      }
      continue
    }
    if (field.type === 'array' || field.type === 'blocks') {
      const rows = data[field.name]
      for (const row of Array.isArray(rows) ? rows : []) {
        const rowFields =
          field.type === 'array'
            ? field.fields
            : field.blocks?.find((block: Any) => block.slug === row?.blockType)?.fields
        if (Array.isArray(rowFields) && referencesCollections(rowFields, row, slugs)) {
          return true
        }
      }
      continue
    }
    if (field.type === 'tabs') {
      for (const tab of field.tabs) {
        if (referencesCollections(tab.fields, 'name' in tab ? data[tab.name] : data, slugs)) {
          return true
        }
      }
      continue
    }
    if (Array.isArray(field.fields)) {
      if (referencesCollections(field.fields, 'name' in field ? data[field.name] : data, slugs)) {
        return true
      }
    }
  }
  return false
}

/**
 * Bails the drivers can only take after the statements ran (the transaction is aborted and the
 * exact lane reruns the call), which tend to repeat for a collection: a result read reaching a
 * collection the fused reads do not serve (`populate:related`, only for reads whose population
 * can reach one: `reachesUnserved`; e.g. the perf suite's `authors` with a join field, whenever
 * a document holds a value of the relationship). After one, the run lanes back off for that kind
 * of call per collection: the next 1, 2, 4, ... up to 64 such calls
 * run the exact lane directly (`backoff:<reason>`); such a call the lane runs through resets it.
 * A performance decision only: both lanes give upstream's result. The shadow lanes do not back
 * off.
 */
type Backoff = WeakMap<object, { next: number; skip: number }>

const populateBackoff: Backoff = new WeakMap()

const isBackingOff = (backoff: Backoff, collection: Any) => {
  const state = backoff.get(collection)
  if (!state || state.skip === 0) {
    return false
  }
  state.skip--
  return true
}

const backOff = (backoff: Backoff, collection: Any) => {
  const state = backoff.get(collection) ?? { next: 1, skip: 0 }
  state.skip = state.next
  state.next = Math.min(state.next * 2, 64)
  backoff.set(collection, state)
}

/** Records a run lane's native result (`text`) of an operation that reads `read`. */
const noteRun = (collection: Any, read: FusedRead, text: string | Uint8Array) => {
  const isDone = !isBail(text)
  if (read.population?.reachesUnserved) {
    if (text === '!populate:related') {
      backOff(populateBackoff, collection)
    } else if (isDone) {
      populateBackoff.delete(collection)
    }
  }
}

/** A well-formed ObjectId for the create's result read checked before the document id exists. */
const placeholderID = '000000000000000000000000'

/** The fused `findByID` request of the created document (create's `afterRead`). */
const resultRead = (
  args: Any,
  id: string,
  storedAccess?: unknown,
  requestText?: (req: unknown) => string,
) =>
  fusedFindByIDRequest(
    {
      id,
      collection: args.collection,
      depth: args.depth,
      draft: args.draft,
      // the operation's own afterRead: field read access and population's nested finds follow
      // `overrideAccess` (the collection's read access is not checked, `fusedFindByIDRequest`)
      overrideAccess: args.overrideAccess,
      populate: args.populate,
      req: args.req,
      showHiddenFields: args.showHiddenFields,
    },
    storedAccess,
    requestText,
  )

/** The temporary TS prepare (`PAYLOAD_RS_FUSE_WRITES_PREPARE=ts`, creates only, never a default). */
const isTSPrepare = process.env.PAYLOAD_RS_FUSE_WRITES_PREPARE === 'ts'

/**
 * Whether a create / update of a collection with drafts on a localized config publishes all
 * locales (`config.localization && hasDraftsEnabled && publishAllLocales`, `publishAllLocales`
 * without the argument: `!draft && !(localizeStatus && locale !== 'all')`): upstream then runs
 * `validateLocalWithLocaleKeyedData`, which the Rust prepare models (section 12.4) and the TS
 * prepare does not (guarded).
 */
const isLocalizedPublish = (args: Any) => {
  const drafts = args.collection.config.versions?.drafts
  return Boolean(
    drafts &&
    args.req.payload.config.localization &&
    !args.draft &&
    !(drafts.localizeStatus && args.req.locale !== 'all'),
  )
}

/** Applies the state of `source` to `target` in place (upstream's in-place `beforeValidate`). */
const replayInto = (target: Any, source: Any) => {
  if (Array.isArray(target)) {
    target.length = source.length
  } else {
    for (const key of Object.keys(target)) {
      if (!(key in source)) {
        delete target[key]
      }
    }
  }
  for (const key of Object.keys(source)) {
    const from = source[key]
    const into = target[key]
    if (
      (isPlainObject(from) && isPlainObject(into)) ||
      (Array.isArray(from) && Array.isArray(into))
    ) {
      replayInto(into, from)
    } else if (into !== from || !(key in target)) {
      target[key] = from
    }
  }
  if (!Array.isArray(target)) {
    // upstream deletes and re-adds keys in place (field access, `delete siblingData[name]` then
    // the fallback value): the key order must be the source's too
    const order = Object.keys(source)
    const current = Object.keys(target)
    if (order.some((key, index) => current[index] !== key)) {
      for (const key of order) {
        const value = target[key]
        delete target[key]
        target[key] = value
      }
    }
  }
}

/**
 * What preparing and running a fused create produced (`bail`: bailed before any statement;
 * `files`: the files an upload create staged). An `UpstreamError` holds the error an upload
 * create's file steps threw, after upstream's cleanup: the operation throws it.
 */
const fusedCreate = async (
  {
    documentID,
    isRegistering,
    read: checkedRead,
    requestText,
    source,
    target,
    upload,
  }: CheckedCreate,
  args: Any,
  copies: { context: Any; data: Any },
  isShadow: boolean,
  asBytes: boolean,
) => {
  if (upload) {
    // upload.ts: generateFileData, the prepare, the staging, the statements
    const fileData = await uploadFileData(args, upload)
    if ('thrown' in fileData) {
      throw new UpstreamError(fileData.thrown.error)
    }
    // without a file (and with `overrideAccess`) the file data is the caller's `data`, which
    // beforeValidate mutates; else a new object nobody reads after the operation
    const isCallerData = fileData.data === args.data
    let prepared: Awaited<ReturnType<typeof target.prepareCreate>>
    try {
      prepared = await target.prepareCreate(
        args,
        isCallerData ? copies.data : fileData.data,
        copies.context,
        documentID,
        copies.context === args.req.context ? requestText : undefined,
        undefined,
        true,
      )
    } catch (error) {
      await fileData.restore()
      throw error
    }
    const read =
      typeof prepared === 'string'
        ? undefined
        : documentID
          ? checkedRead
          : resultRead(args, prepared.id)
    if (typeof prepared === 'string' || !read) {
      await fileData.restore()
      return { bail: typeof prepared === 'string' ? prepared : 'read' }
    }
    const staging = await stageUploadFiles(args, fileData)
    if (!staging) {
      await fileData.restore()
      return { bail: 'upload:uploadFiles' }
    }
    if (staging.thrown) {
      throw new UpstreamError(staging.thrown.error)
    }
    const input = { op: prepared.op, read, state: isShadow ? prepared.state() : undefined }
    let result: WriteResult
    try {
      result = asBytes
        ? await target.runBytes({ ...input, read: canonicalRead(read) })
        : await target.run(input)
    } catch (error) {
      await removeStaged(args.req, staging.staged)
      await fileData.restore()
      throw error
    }
    const text = result[0]
    if (isBail(text) && text.charCodeAt(1) === 33) {
      // the commit failed: upstream's rollback removes the staged files and aborts the scope
      await removeStaged(args.req, staging.staged)
      await fileData.abort()
    } else if (isBail(text) || isShadow) {
      // nothing committed (the shadow aborted): the exact lane writes its own files
      await removeStaged(args.req, staging.staged)
      await fileData.restore()
    } else {
      await completeUploadScope(args.req)
    }
    const settled = isBail(text)
      ? undefined
      : prepared.settle(result, !isCallerData || (asBytes && !isShadow && !isCommitted(text)))
    return {
      data: isCallerData ? settled : args.data,
      files: fileData.files,
      read,
      result,
      state: prepared.state,
    }
  }
  // registerLocalStrategy's hash of `data.password` (beforeValidate leaves it as given)
  const auth = isRegistering ? await hashPassword(args, args.data.password) : undefined
  if (typeof auth === 'string') {
    return { bail: auth }
  }
  const prepared = await target.prepareCreate(
    args,
    copies.data,
    copies.context,
    documentID,
    // after the copies' `structuredClone` (which runs getters) `req` is read again
    copies.context === args.req.context ? requestText : undefined,
    source,
    false,
    auth,
  )
  if (typeof prepared === 'string') {
    return { bail: prepared }
  }
  const read = documentID ? checkedRead : resultRead(args, prepared.id)
  if (!read) {
    await prepared.abort?.()
    return { bail: 'read' }
  }
  const input = {
    op: prepared.op,
    read,
    state: isShadow ? prepared.state() : undefined,
    txn: prepared.txn,
  }
  const result: WriteResult = asBytes
    ? await target.runBytes({ ...input, read: canonicalRead(read) })
    : await target.run(input)
  // the REST write byte lanes' `data` is `req.data`, which no code reads after the operation
  // (`fuseWriteBytes`): its `beforeValidate` mutations are not replayed outside the shadow
  const data = isBail(result[0])
    ? undefined
    : prepared.settle(result, asBytes && !isShadow && !isCommitted(result[0]))
  return { data, read, result, state: prepared.state }
}

/**
 * `generatePasswordSaltHash` of the operation's password (auth/strategies/local), as upstream's
 * registerLocalStrategy / writeDocument call it: its password validation, `randomBytes` salt and
 * pbkdf2 hash (FUSED_WRITES.md section 17). A string: it threw (the exact lane throws upstream's
 * error, after the operation's earlier steps).
 */
const hashPassword = async (args: Any, password: string) => {
  try {
    return await generatePasswordSaltHash({
      collection: args.collection.config,
      password,
      req: args.req,
    })
  } catch {
    return 'auth:password'
  }
}

/**
 * Copies of what upstream's create mutates in place (`args.data` in beforeValidate, `req.context`
 * in Payload's own field hooks): the fused lane works on them, so a bail leaves the arguments
 * untouched, and a success replays their final state. `undefined`: not copyable (e.g. functions in
 * the context).
 */
const copyMutable = (args: Any) => {
  try {
    return { context: structuredClone(args.req.context), data: structuredClone(args.data) }
  } catch {
    return undefined
  }
}

/**
 * What the fused create works on: with the Rust prepare `args.data` and `req.context` themselves
 * when the context is a plain object (the prepare only reads them, as one JSON text, and the
 * context writes of Payload's own hooks are assigned after a successful write, `settle`), else
 * `copyMutable`'s copies.
 */
const createInputs = (args: Any) =>
  !isTSPrepare && isPlainObject(args.req.context)
    ? { context: args.req.context, data: args.data }
    : copyMutable(args)

const runCreate = async (checked: CheckedCreate, args: Any, exact: Exact, asBytes: boolean) => {
  const copies = createInputs(args)
  if (!copies) {
    count(stats.guards, 'context')
    return exact()
  }
  let outcome: Awaited<ReturnType<typeof fusedCreate>>
  try {
    outcome = await fusedCreate(checked, args, copies, false, asBytes)
  } catch (error) {
    if (error instanceof UpstreamError) {
      count(stats.hits, 'create:threw')
      throw error.error
    }
    // a prepare step threw (e.g. a ValidationError): the exact lane throws upstream's error
    count(stats.bails, 'prepare:threw')
    return exact()
  }
  if (outcome.bail !== undefined) {
    count(stats.bails, outcome.bail)
    return exact()
  }
  const text = outcome.result[0]
  noteRun(args.collection, outcome.read, text)
  if (isBail(text)) {
    if (text.charCodeAt(1) === 33) {
      // the commit failed after the statements were sent: its outcome is unknown, like upstream's
      count(stats.bails, 'commit')
      throw new Error(safeMessage(text.slice(2)))
    }
    count(stats.bails, text.slice(1))
    return exact()
  }
  count(stats.hits, checked.hit)
  if (typeof text !== 'string') {
    count(stats.bytes, 'create')
  }
  if (outcome.data !== args.data) {
    replayInto(args.data, outcome.data)
  }
  if (isPlainObject(args.req.context) && copies.context !== args.req.context) {
    replayInto(args.req.context, copies.context)
  }
  if (isCommitted(text)) {
    count(stats.committed, text.slice(1))
    const committed = checked.target.committed(outcome.result[4]!, args.collection.config.slug)
    const doc = await committedResult({ name: 'create', args, committed })
    return asBytes ? { doc } : doc
  }
  const result =
    typeof text === 'string'
      ? materializeFusedResult(withLoadTransaction(outcome.read, randomUUID()), text)
      : { bytes: settleFusedBytes(outcome.read, text) }
  // upstream's `commitTransaction` deletes the id `initTransaction` set (after the nested finds)
  delete args.req.transactionID
  return result
}

/**
 * Upstream populates a write's result inside the operation's transaction: the dataloader keys it
 * leaves carry that transaction's id (db-mongodb `beginTransaction`: a v4 uuid), which no later
 * call on the request matches.
 */
const withLoadTransaction = (read: FusedRead, loadTransactionID: unknown) => ({
  ...read,
  population: read.population && { ...read.population, loadTransactionID },
})

const safeMessage = (json: string) => {
  try {
    return String(JSON.parse(json).message)
  } catch {
    return json
  }
}

const errorSummary = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/** The transaction id the exact lane's population keys carry (the first element of each key). */
const exactLoadTransaction = (req: Any) => {
  const keys = req.payloadDataLoader?._cacheMap?.keys?.()
  const first = keys?.next?.().value
  try {
    return typeof first === 'string' ? JSON.parse(first)[0] : undefined
  } catch {
    return undefined
  }
}

const shadowCreate = async (checked: CheckedCreate, args: Any, exact: Exact, asBytes: boolean) => {
  const exactResult = asBytes ? exactAsDoc(exact) : exact
  const copies = copyMutable(args)
  if (!copies) {
    count(stats.guards, 'context')
    return exactResult()
  }
  installReplay()
  installObjectIdReplay(checked.target.objectIdClass)
  installBsonObjectIdReplay(checked.target.rowIdClass)
  installRandomBytesReplay()
  // an auth create's salt (`crypto.randomBytes`) is replayed too
  const tapes = createReplayTapes({ isRandomReplayed: Boolean(checked.isRegistering) })
  const dataBefore = structuredClone(args.data)
  const contextBefore = structuredClone(args.req.context)
  let outcome: Awaited<ReturnType<typeof fusedCreate>> | undefined
  let fusedError: unknown
  try {
    outcome = await tapes.reference(() => fusedCreate(checked, args, copies, true, asBytes))
  } catch (error) {
    fusedError = error
  }
  if (fusedError instanceof UpstreamError) {
    // an upload create's file steps threw upstream's error (compared with the exact lane's)
    fusedError = fusedError.error
  }
  const slug = args.collection.config.slug
  const report = (difference: Record<string, unknown>) =>
    recordDiff({ ...difference, collection: slug, op: checked.hit })
  if (outcome?.bail !== undefined) {
    count(stats.bails, outcome.bail)
    return exactResult()
  }
  const text = outcome?.result[0]
  if (isBail(text)) {
    count(stats.bails, text.slice(1))
    return exactResult()
  }
  let result: Any
  try {
    result = await tapes.candidate(exact)
  } catch (error) {
    if (fusedError === undefined) {
      report({ kind: 'exact-threw', message: errorSummary(error) })
    } else if (errorSummary(fusedError) === errorSummary(error)) {
      count(stats.sameError, checked.hit)
    } else {
      report({ exact: errorSummary(error), fused: errorSummary(fusedError), kind: 'error' })
    }
    throw error
  }
  if (fusedError !== undefined || !outcome || text === undefined) {
    report({ fused: errorSummary(fusedError), kind: 'fused-threw' })
    return asBytes ? { doc: result } : result
  }
  count(stats.hits, checked.hit)
  if (typeof text !== 'string') {
    count(stats.bytes, 'create')
  }
  const unmatched = Object.fromEntries(
    // the exact lane's transaction id (db-mongodb `beginTransaction`: `uuid()`) has no fused
    // counterpart (D4: the Rust driver owns the session)
    Object.entries(tapes.unmatched()).filter(
      ([channel, reads]) => channel !== 'uuids' || reads.recorded > 0,
    ),
  )
  if (Object.keys(unmatched).length > 0) {
    report({ kind: 'readings', unmatched })
  }
  const exactState = await checked.target.readState(outcome.state())
  const fusedState = outcome.result[1]!
  if (exactState !== fusedState) {
    report({ kind: 'state', ...firstDifference(exactState, fusedState) })
  }
  // an upload create: the files the fused lane staged (then removed) are those the exact lane
  // wrote
  for (const file of outcome.files ?? []) {
    let written: Buffer | undefined
    try {
      written = readFileSync(file.path)
    } catch {
      written = undefined
    }
    const expected = 'buffer' in file ? file.buffer : readFileSync(file.sourcePath)
    if (!written || !written.equals(expected)) {
      report({ kind: 'files', path: file.path })
    }
  }
  if (typeof text !== 'string') {
    const difference = compareBytes(text, result, args.req)
    if (difference) {
      report(difference)
    }
  } else if (!isCommitted(text)) {
    const exactText = canonical(result)
    const fusedText = canonical(fusedResultValue(text))
    if (exactText !== fusedText) {
      report({ kind: 'result', ...firstDifference(exactText, fusedText) })
    }
    if (text.charCodeAt(0) === 35 /* # */) {
      const read = withLoadTransaction(outcome.read, exactLoadTransaction(args.req))
      const difference = await comparePopulated(text, read.population!, result)
      if (difference) {
        report({ ...difference })
      }
    }
  }
  // the fused lane's copies replayed onto the state before the call must equal what the exact
  // lane left in the arguments
  for (const [kind, before, copy, after] of [
    ...(checked.isDataUnread ? [] : [['data', dataBefore, outcome.data, args.data]]),
    ['context', contextBefore, copies.context, args.req.context],
  ]) {
    replayInto(before, copy)
    const exactAfter = canonical(after)
    if (canonical(before) !== exactAfter) {
      report({ kind, ...firstDifference(exactAfter, canonical(before)) })
    }
  }
  if (isCommitted(text)) {
    compareCommitted(
      result,
      await shadowCommitted(
        checked,
        'create',
        args,
        { committedText: outcome.result[4]!, reason: text.slice(1) },
        report,
      ),
      report,
    )
  }
  return asBytes ? { doc: result } : result
}

type ByIDName = 'deleteByID' | 'updateByID'

const fuseByID = (name: ByIDName, args: Any, exact: Exact, asBytes: boolean) => {
  // read before `isPlainObject` narrows `args` to unknown values
  const collection = args?.collection
  if (!isPlainObject(args)) {
    return guard('args')
  }
  let checked: ReturnType<typeof checkByID>
  try {
    checked = checkByID(name, args)
  } catch {
    return guard('error')
  }
  if (!checked) {
    return undefined
  }
  return mode === 'shadow'
    ? serializedPerDocument(`${collection.config.slug}:${String(args.id)}`, () =>
        shadowByID(checked, name, args, exact, asBytes, () =>
          fusedByID(checked, name, args, true, asBytes),
        ),
      )
    : runByID(checked, name, args, asBytes ? exactAsDoc(exact) : exact, asBytes, () =>
        fusedByID(checked, name, args, false, asBytes),
      )
}

/** Keys of the `restoreVersion` operation args (all must be data properties). */
const restoreArgKeys = [
  'collection',
  'currentDepth',
  'depth',
  'disableErrors',
  'disableTransaction',
  'draft',
  'id',
  'overrideAccess',
  'populate',
  'req',
  'select',
  'showHiddenFields',
]

/**
 * A fused `restoreVersion` (FUSED_WRITES.md section 13, "Restores"): the by-id drivers' two-step
 * form, the version read first (its `parent` and `_status` decide the access calls and the
 * document read), then the restore's prepare and updateByID's statements. Run and shadowed like
 * the by-id writes.
 */
const fuseRestore = (args: Any, exact: Exact) => {
  // read before `isPlainObject` narrows `args` to unknown values
  const collection = args?.collection
  if (!isPlainObject(args)) {
    return guard('args')
  }
  let checked: ReturnType<typeof checkRestore>
  try {
    checked = checkRestore(args)
  } catch {
    return guard('error')
  }
  if (!checked) {
    return undefined
  }
  const fused = (isShadow: boolean) => () => fusedRestore(checked, args, isShadow)
  return mode === 'shadow'
    ? serializedPerDocument(`${collection.config.slug}:version:${String(args.id)}`, () =>
        shadowByID(checked, 'restoreVersion', args, exact, false, fused(true)),
      )
    : runByID(checked, 'restoreVersion', args, exact, false, fused(false))
}

/**
 * The guards of a fused `restoreVersion`: the by-id ones that apply (no `transactionID` /
 * `disableTransaction` / `select`, an ObjectId id, a plain `req.context`), no validation request
 * (`assertNoValidationWrite`), a collection with versions and without trash (`deletedAt` makes
 * upstream throw), `draft` only with drafts.
 */
const checkRestore = (args: Any) => {
  if (!hasDataProperties(args, restoreArgKeys)) {
    return guard('args')
  }
  const { id, collection, req } = args
  if (typeof collection !== 'object' || collection === null || !isAcceptedRequest(req)) {
    return guard('args:req')
  }
  if (req.transactionID) {
    return guard('transaction')
  }
  if (args.disableTransaction) {
    return guard('disableTransaction')
  }
  if (req.operation === 'validate') {
    return guard('validate')
  }
  if (typeof id !== 'string' || !objectIDHex.test(id)) {
    return guard('id')
  }
  if (args.select !== undefined && args.select !== null) {
    return guard('select')
  }
  if (!isPlainObject(req.context)) {
    return guard('context')
  }
  const config = collection.config
  if (!config.versions) {
    return guard('restore:versions')
  }
  if (config.trash) {
    return guard('trash')
  }
  if (args.draft && !hasDraftsEnabled(config)) {
    return guard('restore:draft')
  }
  const payload = req.payload
  const plan = getWritePlan(collection, payload)
  if (!plan.eligible) {
    count(stats.ineligible, plan.reason)
    return undefined
  }
  if (plan.uploadKeys) {
    // restoreVersion's stored-file restore (`runStoredFileRestore`) stays upstream's
    count(stats.ineligible, 'upload:restore')
    return undefined
  }
  if (plan.auth) {
    // auth collections are eligible for creates and updateByID only (section 17)
    count(stats.ineligible, 'auth:restore')
    return undefined
  }
  const readPlan = getCollectionPlan(collection, payload)
  if (!readPlan.eligible) {
    count(stats.ineligible, `read:${readPlan.reason}`)
    return undefined
  }
  const target = getFusedWriteTarget(payload.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  return { access: plan.access.update, payload, target }
}

type CheckedRestore = { access: unknown } & Checked

/**
 * A fused restore's run (`target.runRestore`). Its `authorize`, given the version's `parent` and
 * `_status`: restoreVersion.ts's access calls without `overrideAccess` (`access.update` once per
 * restored status, `data: { _status }`, compiled; the where constraints, which the main document's
 * read combines with the parent's id) and the result read of the parent (its
 * `afterRead`: `draft: undefined`).
 */
const fusedRestore = async ({ access, target }: CheckedRestore, args: Any, isShadow: boolean) => {
  const { collection, req } = args
  const config = collection.config
  const requestText = requestTextMemo()
  const authorize = (parent: string, status: unknown) => {
    let accessWhere: unknown
    if (!args.overrideAccess) {
      const localeCodes = req.payload.config.localization?.localeCodes
      if (
        localeCodes &&
        isPlainObject(status) &&
        Object.keys(status).some((locale) => !localeCodes.includes(locale))
      ) {
        // the read transform may drop such keys: the statuses upstream authorizes could differ
        return 'restore:status:locales'
      }
      const statuses = args.draft ? ['draft'] : getRestoredStatusesToAuthorize(status)
      const wheres: unknown[] = []
      for (const restored of statuses.length > 0 ? statuses : [undefined]) {
        const evaluated = evaluateCompiledAccess(
          access,
          { id: parent, collectionConfig: config, data: { _status: restored }, req },
          requestText,
        )
        if (evaluated.reason !== undefined) {
          return evaluated.reason
        }
        if (evaluated.value !== true) {
          wheres.push(evaluated.value)
        }
      }
      // upstream reduces the results with `combineQueries` onto the parent's id (`true` adds
      // nothing): the same documents as the id combined with all of them
      accessWhere = wheres.length > 1 ? { and: wheres } : wheres[0]
      if (
        accessWhere !== undefined &&
        req.payload.config.localization &&
        hasLocalizedPath(config.flattenedFields, accessWhere)
      ) {
        // upstream reads the document with `locale: 'all'`, the result read with `req.locale`
        return 'restore:access:localized'
      }
    }
    const built = fusedFindByIDRequest(
      {
        id: parent,
        collection,
        depth: args.depth,
        overrideAccess: args.overrideAccess,
        populate: args.populate,
        req,
        showHiddenFields: args.showHiddenFields,
      },
      accessWhere,
      requestText,
    )
    if (!built) {
      return 'read'
    }
    // restoreVersion's afterRead passes `draft: undefined` (its dataloader keys hold `null`)
    const read = built.population
      ? { ...built, population: { ...built.population, draft: undefined } }
      : built
    if (read.population?.reachesUnserved && isBackingOff(populateBackoff, collection)) {
      return 'backoff:populate:related'
    }
    return { accessWhere, read }
  }
  const outcome = await target.runRestore({ args, authorize, isShadow })
  if (typeof outcome === 'string') {
    return { bail: outcome }
  }
  return { read: outcome.read, result: outcome.result as WriteResult, state: () => outcome.state }
}

/**
 * Whether a path of `where` names a localized field, or one this does not resolve (dotted paths):
 * `buildQuery` reads those differently per locale.
 */
const hasLocalizedPath = (fields: Any[], where: Any): boolean =>
  Object.entries(where ?? {}).some(([key, value]) => {
    if (key === 'and' || key === 'or') {
      return !Array.isArray(value) || value.some((item) => hasLocalizedPath(fields, item))
    }
    const field = fields.find((candidate) => candidate.name === key)
    return !field || Boolean(field.localized) || 'fields' in field || 'blocks' in field
  })

/**
 * The write lane-shadow of one by-id call compares the fused run, the exact run and a state read
 * made one after the other, which holds only while no other call writes the same document in
 * between: concurrent shadowed writes of one document (e.g. test/versions' parallel draft saves)
 * run one at a time, in call order. Shadow mode only; upstream's own write conflicts between
 * concurrent transactions are an interleaving outcome, not a lane difference.
 */
const documentQueues = new Map<string, Promise<unknown>>()

const serializedPerDocument = <T>(key: string, run: () => Promise<T>): Promise<T> => {
  const previous = documentQueues.get(key) ?? Promise.resolve()
  const current = previous.then(run, run)
  const settled = current.then(
    () => undefined,
    () => undefined,
  )
  documentQueues.set(key, settled)
  void settled.then(() => {
    if (documentQueues.get(key) === settled) {
      documentQueues.delete(key)
    }
  })
  return current
}

/**
 * The guards of a fused `updateByID` / `deleteByID` (FUSED_WRITES.md section 13): besides the
 * create's, an ObjectId id, no `trash` (trashed documents and restores), and without
 * `overrideAccess` a compiled update / delete access that grants (`true`, or a where constraint,
 * which the stored-document read combines with the id as upstream's does).
 */
/**
 * Why an upload collection's updateByID stays on the exact lane, if it does. Without a file,
 * `overrideAccess` (no `sanitizeUploadData` / `mergeUploadDataWithDocument`), no `uploadEdits` in
 * `req.query` and none of the upload fields in `data`, upstream's file steps change nothing:
 * `generateFileData` returns `data` and no files (no reupload: no crop, resize or focal point
 * edit), `deleteAssociatedFiles` / `uploadFiles` get no files, `runLocalFileUpdate` finds no local
 * file change (the next document keeps the stored file fields) and `unlinkTempFiles` has no temp
 * files.
 */
const uploadUpdateGuard = (args: Any, uploadKeys: Set<string>) => {
  const { data, req } = args
  if (!args.overrideAccess) {
    return 'upload:access'
  }
  if (req.query?.uploadEdits) {
    return 'upload:edits'
  }
  if (req.files !== undefined && req.files !== null && Object.keys(req.files).length > 0) {
    return 'file'
  }
  for (const key of Object.keys(data)) {
    if (uploadKeys.has(key)) {
      return 'upload:data'
    }
  }
  return undefined
}

const checkByID = (name: ByIDName, args: Any) => {
  const isUpdate = name === 'updateByID'
  if (!hasDataProperties(args, isUpdate ? updateArgKeys : deleteArgKeys)) {
    return guard('args')
  }
  const { id, collection, data, req } = args
  if (typeof collection !== 'object' || collection === null || !isAcceptedRequest(req)) {
    return guard('args:req')
  }
  if (req.transactionID) {
    return guard('transaction')
  }
  if (args.disableTransaction) {
    return guard('disableTransaction')
  }
  if (typeof id !== 'string' || !objectIDHex.test(id)) {
    return guard('id')
  }
  if (args.select !== undefined && args.select !== null) {
    return guard('select')
  }
  if (args.trash) {
    return guard('trash')
  }
  if (!isPlainObject(req.context)) {
    return guard('context')
  }
  if (isUpdate) {
    if (req.file !== undefined) {
      return guard('file')
    }
    if (args.autosave || args.publishAllLocales !== undefined || args.unpublishAllLocales) {
      return guard('args:options')
    }
    if (!isPlainObject(data) || !isInertTree(data, false)) {
      return guard('data')
    }
    if ('id' in data || '_id' in data) {
      return guard('data:id')
    }
    if (collection.config.trash && 'deletedAt' in data) {
      return guard('trash')
    }
  }
  const payload = req.payload
  const plan = getWritePlan(collection, payload)
  if (!plan.eligible) {
    count(stats.ineligible, plan.reason)
    return undefined
  }
  if (plan.uploadKeys && !isUpdate && isUploadsOff) {
    count(stats.ineligible, 'upload:delete')
    return undefined
  }
  // an auth collection (section 17): updates only; one with a password hashes it
  let password: CheckedByID['password']
  if (plan.auth) {
    if (!isUpdate || plan.uploadKeys) {
      count(stats.ineligible, isUpdate ? 'auth:upload' : 'auth:delete')
      return undefined
    }
    const isSavingDraft = Boolean(
      args.draft && hasDraftsEnabled(collection.config) && data._status !== 'published',
    )
    // utilities/update.ts `shouldSavePassword` (beforeValidate leaves `data.password` as given)
    if (plan.auth.isLocal && !isSavingDraft && data.password) {
      if (typeof data.password !== 'string') {
        return guard('auth:password')
      }
      const user = req.user
      const sid =
        plan.auth.useSessions &&
        user?.collection === collection.config.slug &&
        String(user.id) === String(id)
          ? user._sid
          : undefined
      if (sid !== undefined && typeof sid !== 'string') {
        return guard('auth:sid')
      }
      password = { sid, value: data.password }
    }
  }
  if (plan.uploadKeys) {
    const reason = isUpdate ? uploadUpdateGuard(args, plan.uploadKeys) : uploadDeleteGuard(args)
    if (reason !== undefined) {
      return guard(reason)
    }
  }
  if (!isUpdate && plan.hasScheduledPublish) {
    // deleteByID's deleteScheduledPublishJobs (the jobs collection)
    return guard('drafts:schedulePublish')
  }
  const readPlan = getCollectionPlan(collection, payload)
  if (!readPlan.eligible) {
    count(stats.ineligible, `read:${readPlan.reason}`)
    return undefined
  }
  let accessWhere: unknown
  const requestText = requestTextMemo()
  if (!args.overrideAccess) {
    const evaluated = evaluateCompiledAccess(
      isUpdate ? plan.access.update : plan.access.delete,
      {
        id,
        collectionConfig: collection.config,
        data: isUpdate ? data : undefined,
        req,
      },
      requestText,
    )
    if (evaluated.reason !== undefined) {
      return guard(evaluated.reason)
    }
    if (evaluated.value !== true) {
      accessWhere = evaluated.value
    }
  }
  const target = getFusedWriteTarget(payload.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  // what an earlier result read of this shape left unserved: decided before building this one
  const shape = readShape(args)
  const knownUnserved = shape === undefined ? undefined : unservedByShape.get(readPlan)?.get(shape)
  if (knownUnserved) {
    if (isUpdate && referencesCollections(collection.config.fields, data, knownUnserved)) {
      return guard('populate:unserved')
    }
    if (knownUnserved.length > 0 && isBackingOff(populateBackoff, collection)) {
      return guard('backoff:populate:related')
    }
  }
  const read = resultRead(args, id, accessWhere, requestText)
  if (!read) {
    return guard('read')
  }
  if (shape !== undefined && read.population) {
    rememberUnserved(readPlan, shape, read.population.unserved)
  }
  if (
    !knownUnserved &&
    read.population?.reachesUnserved &&
    isBackingOff(populateBackoff, collection)
  ) {
    return guard('backoff:populate:related')
  }
  return {
    accessWhere,
    isUploadDelete: !isUpdate && Boolean(plan.uploadKeys),
    password,
    payload,
    read,
    target,
  }
}

/** What preparing and running a fused updateByID / deleteByID produced (a string: a bail). */
const fusedByID = async (
  { accessWhere, password, read: checkedRead, target }: CheckedByID,
  name: ByIDName,
  args: Any,
  isShadow: boolean,
  asBytes: boolean,
) => {
  // the result read's `findOne` is also the stored-document read (with the access constraint);
  // outside the shadow nothing ran since the guards built it on the same arguments (the shadow
  // runs one document's calls one after the other, later)
  const fused = isShadow ? resultRead(args, args.id, accessWhere) : checkedRead
  if (!fused) {
    return { bail: 'read' }
  }
  const unserved = fused.population?.unserved
  if (name === 'updateByID' && unserved?.length) {
    if (referencesCollections(args.collection.config.fields, args.data, unserved)) {
      return { bail: 'populate:unserved' }
    }
  }
  // writeDocument's hash of the new password (taken before the native call: it does not depend on
  // the stored document)
  const hashed = password ? await hashPassword(args, password.value) : undefined
  if (typeof hashed === 'string') {
    return { bail: hashed }
  }
  const auth = hashed && { ...hashed, sid: password?.sid }
  const prepared = await target.prepareByID(name, args, unserved, accessWhere, auth)
  if (typeof prepared === 'string') {
    return { bail: prepared }
  }
  // deleteByID's afterRead passes `draft: undefined` (its dataloader keys hold `null`)
  const read =
    name === 'deleteByID' && fused.population
      ? { ...fused, population: { ...fused.population, draft: undefined } }
      : fused
  const input = { op: prepared.op, read, state: isShadow ? prepared.state() : undefined }
  const result: WriteResult = asBytes
    ? await target.runBytes({ ...input, read: canonicalRead(read) })
    : await target.run(input)
  return { read, result, state: prepared.state }
}

/** What a by-id write's fused run produced (`fusedByID`, `fusedRestore`). */
type FusedByIDOutcome = Awaited<ReturnType<typeof fusedByID>>

const runByID = async (
  checked: Checked & Pick<CheckedByID, 'isUploadDelete' | 'password'>,
  name: 'restoreVersion' | ByIDName,
  args: Any,
  exact: Exact,
  asBytes: boolean,
  fused: () => Promise<FusedByIDOutcome>,
) => {
  let outcome: FusedByIDOutcome
  try {
    outcome = await fused()
  } catch {
    count(stats.bails, 'prepare:threw')
    return exact()
  }
  if (outcome.bail !== undefined) {
    count(stats.bails, outcome.bail)
    return exact()
  }
  const [text, , contextWrites] = outcome.result
  noteRun(args.collection, outcome.read, text)
  if (isBail(text)) {
    if (text.charCodeAt(1) === 33) {
      count(stats.bails, 'commit')
      throw new Error(safeMessage(text.slice(2)))
    }
    count(stats.bails, text.slice(1))
    return exact()
  }
  count(stats.hits, name)
  if (typeof text !== 'string') {
    count(stats.bytes, name)
  }
  if (name === 'restoreVersion') {
    // set before beforeValidate, the prepare's own writes follow
    args.req.context.isRestoringVersion = true
  }
  if (checked.isUploadDelete) {
    // deleteByID's third text: the deleted document's stored files
    await cleanUpDeletedFiles(args, contextWrites ? JSON.parse(contextWrites) : [])
  } else if (contextWrites) {
    for (const [key, value] of checked.target.contextWrites(contextWrites)) {
      args.req.context[key] = value
    }
  }
  if (isCommitted(text)) {
    count(stats.committed, text.slice(1))
    const committed = checked.target.committed(outcome.result[4]!, args.collection.config.slug)
    const doc = await committedResult({ name, args, committed })
    return asBytes ? { doc } : doc
  }
  const result =
    typeof text === 'string'
      ? materializeFusedResult(withLoadTransaction(outcome.read, randomUUID()), text)
      : { bytes: settleFusedBytes(outcome.read, text) }
  // upstream's `commitTransaction` deletes the id `initTransaction` set (after the nested finds)
  delete args.req.transactionID
  return result
}

const shadowByID = async (
  checked: Checked & Pick<CheckedByID, 'isUploadDelete' | 'password'>,
  name: 'restoreVersion' | ByIDName,
  args: Any,
  exact: Exact,
  asBytes: boolean,
  fused: () => Promise<FusedByIDOutcome>,
) => {
  const exactResult = asBytes ? exactAsDoc(exact) : exact
  installReplay()
  installObjectIdReplay(checked.target.objectIdClass)
  installBsonObjectIdReplay(checked.target.rowIdClass)
  installRandomBytesReplay()
  // a password update's salt (`crypto.randomBytes`) is replayed too
  const tapes = createReplayTapes({ isRandomReplayed: Boolean(checked.password) })
  const dataBefore = args.data === undefined ? undefined : structuredClone(args.data)
  let contextBefore: Any
  try {
    contextBefore = structuredClone(args.req.context)
  } catch {
    count(stats.guards, 'context')
    return exactResult()
  }
  // an upload delete: upstream's stored files of the document, read before the fused lane runs
  const expectedFiles = checked.isUploadDelete ? await expectedStoredFiles(args) : undefined
  let outcome: Awaited<ReturnType<typeof fusedByID>> | undefined
  let fusedError: unknown
  try {
    outcome = await tapes.reference(fused)
  } catch (error) {
    fusedError = error
  }
  const slug = args.collection.config.slug
  const report = (difference: Record<string, unknown>) =>
    recordDiff({ ...difference, collection: slug, op: name })
  if (outcome?.bail !== undefined) {
    count(stats.bails, outcome.bail)
    return exactResult()
  }
  const text = outcome?.result[0]
  if (isBail(text)) {
    count(stats.bails, text.slice(1))
    return exactResult()
  }
  let result: Any
  try {
    result = await tapes.candidate(exact)
  } catch (error) {
    if (fusedError === undefined) {
      report({ kind: 'exact-threw', message: errorSummary(error) })
    } else if (errorSummary(fusedError) === errorSummary(error)) {
      count(stats.sameError, name)
    } else {
      report({ exact: errorSummary(error), fused: errorSummary(fusedError), kind: 'error' })
    }
    throw error
  }
  if (fusedError !== undefined || !outcome || text === undefined) {
    report({ fused: errorSummary(fusedError), kind: 'fused-threw' })
    return asBytes ? { doc: result } : result
  }
  count(stats.hits, name)
  if (typeof text !== 'string') {
    count(stats.bytes, name)
  }
  const unmatched = Object.fromEntries(
    Object.entries(tapes.unmatched()).filter(
      ([channel, reads]) => channel !== 'uuids' || reads.recorded > 0,
    ),
  )
  if (Object.keys(unmatched).length > 0) {
    report({ kind: 'readings', unmatched })
  }
  const exactState = await checked.target.readState(outcome.state())
  const fusedState = outcome.result[1] ?? ''
  if (exactState !== fusedState) {
    report({ kind: 'state', ...firstDifference(exactState, fusedState) })
  }
  if (typeof text !== 'string') {
    const difference = compareBytes(text, result, args.req)
    if (difference) {
      report(difference)
    }
  } else if (!isCommitted(text)) {
    const exactText = canonical(result)
    const fusedText = canonical(fusedResultValue(text))
    if (exactText !== fusedText) {
      report({ kind: 'result', ...firstDifference(exactText, fusedText) })
    }
    const loaded = withLoadTransaction(outcome.read, exactLoadTransaction(args.req))
    if (text.charCodeAt(0) === 35 /* # */ && loaded.population) {
      const difference = await comparePopulated(text, loaded.population, result)
      if (difference) {
        report({ ...difference })
      }
    }
  }
  // updateByID works on a deep copy of `data`: the exact lane leaves the caller's untouched
  if (canonical(dataBefore) !== canonical(args.data)) {
    report({ kind: 'data', ...firstDifference(canonical(args.data), canonical(dataBefore)) })
  }
  if (expectedFiles) {
    const fusedFiles = outcome.result[2] || undefined
    const expected = expectedFiles.threw ? 'threw' : JSON.stringify(expectedFiles.files)
    if (fusedFiles !== expected) {
      report({ exact: expected, fused: fusedFiles, kind: 'files' })
    }
  }
  // the fused lane's context writes replayed onto the context before the call must equal what
  // the exact lane left
  const contextWrites = checked.isUploadDelete ? undefined : outcome.result[2]
  if (name === 'restoreVersion') {
    contextBefore.isRestoringVersion = true
  }
  if (contextWrites) {
    for (const [key, value] of checked.target.contextWrites(contextWrites)) {
      contextBefore[key] = value
    }
  }
  const contextAfter = canonical(args.req.context)
  if (canonical(contextBefore) !== contextAfter) {
    report({ kind: 'context', ...firstDifference(contextAfter, canonical(contextBefore)) })
  }
  if (isCommitted(text)) {
    compareCommitted(
      result,
      await shadowCommitted(
        checked,
        name,
        args,
        { committedText: outcome.result[4]!, reason: text.slice(1) },
        report,
      ),
      report,
    )
  }
  return asBytes ? { doc: result } : result
}

type BulkName = 'delete' | 'update'

/** Keys of the `update` operation args (all must be data properties). */
const updateManyArgKeys = [
  'autosave',
  'collection',
  'data',
  'depth',
  'disableTransaction',
  'disableVerificationEmail',
  'draft',
  'limit',
  'overrideAccess',
  'overrideLock',
  'overwriteExistingFiles',
  'populate',
  'publishAllLocales',
  'req',
  'select',
  'showHiddenFields',
  'sort',
  'trash',
  'unpublishAllLocales',
  'where',
]

/** Keys of the `delete` operation args (all must be data properties). */
const deleteManyArgKeys = [
  'collection',
  'depth',
  'disableTransaction',
  'overrideAccess',
  'overrideLock',
  'populate',
  'req',
  'select',
  'showHiddenFields',
  'trash',
  'where',
]

const bulkHit = (name: BulkName) => (name === 'update' ? 'updateMany' : 'deleteMany')

const fuseBulk = (name: BulkName, args: Any, exact: Exact) => {
  if (!isPlainObject(args)) {
    return guard('args')
  }
  let checked: ReturnType<typeof checkBulk>
  try {
    checked = checkBulk(name, args)
  } catch {
    return guard('error')
  }
  if (!checked) {
    return undefined
  }
  return mode === 'shadow'
    ? shadowBulk(checked, name, args, exact)
    : runBulk(checked, name, args, exact)
}

/**
 * The guards of a fused update-many / delete-many (FUSED_WRITES.md section 13): the by-id ones,
 * plus a `where` the fused reads accept, no `bulkOperationsSingleTransaction` (a transaction per
 * document), no `select`; update: no row ids in `data` (`copyDataWithFreshRowIDs` keeps a row id
 * only when the document has it) and no relationship to the collection itself when the results
 * populate (upstream's concurrent documents would read each other in an order that depends on
 * the interleaving). Then the fused read of the operation's documents and results
 * (`fusedPageRequest`).
 */
const checkBulk = (name: BulkName, args: Any) => {
  const isUpdate = name === 'update'
  if (!hasDataProperties(args, isUpdate ? updateManyArgKeys : deleteManyArgKeys)) {
    return guard('args')
  }
  const { collection, data, req, where } = args
  if (typeof collection !== 'object' || collection === null || !isAcceptedRequest(req)) {
    return guard('args:req')
  }
  if (req.transactionID) {
    return guard('transaction')
  }
  if (args.disableTransaction) {
    return guard('disableTransaction')
  }
  if (req.operation === 'validate') {
    return guard('validate')
  }
  const payload = req.payload
  if (payload.db.bulkOperationsSingleTransaction) {
    return guard('bulkSingleTransaction')
  }
  if (args.select !== undefined && args.select !== null) {
    return guard('select')
  }
  if (args.trash) {
    return guard('trash')
  }
  if (!isPlainObject(req.context) || '_payloadManagedDeletedUploads' in req.context) {
    return guard('context')
  }
  const config = collection.config
  if (
    !isPlainObject(where) ||
    !isAcceptedWhere({
      fields: config.flattenedFields,
      idOnly: !args.overrideAccess,
      payload,
      where,
    })
  ) {
    return guard('where')
  }
  if (isUpdate) {
    if (req.file !== undefined) {
      return guard('file')
    }
    if (
      args.draft ||
      args.autosave ||
      args.publishAllLocales !== undefined ||
      args.unpublishAllLocales
    ) {
      return guard('args:options')
    }
    if (!isPlainObject(data) || !isInertTree(data, false)) {
      return guard('data')
    }
    if ('id' in data || '_id' in data) {
      return guard('data:id')
    }
    if (config.trash && 'deletedAt' in data) {
      return guard('trash')
    }
    if (config.disableBulkEdit && !args.overrideAccess) {
      return guard('disableBulkEdit')
    }
    if (hasRowIDs(config.fields, data)) {
      return guard('data:rowIDs')
    }
    if (
      args.limit !== undefined &&
      args.limit !== null &&
      !(typeof args.limit === 'number' && Number.isFinite(args.limit))
    ) {
      return guard('limit')
    }
    const sort = args.sort || config.defaultSort
    if (!isBulkSort(sort) || (!args.overrideAccess && sort)) {
      return guard('sort')
    }
  }
  const plan = getWritePlan(collection, payload)
  if (!plan.eligible) {
    count(stats.ineligible, plan.reason)
    return undefined
  }
  if (plan.uploadKeys) {
    count(stats.ineligible, isUpdate ? 'upload:updateMany' : 'upload:delete')
    return undefined
  }
  if (plan.auth) {
    count(stats.ineligible, 'auth:bulk')
    return undefined
  }
  if (!isUpdate && plan.hasScheduledPublish) {
    // delete.ts's deleteScheduledPublishJobs (the jobs collection)
    return guard('drafts:schedulePublish')
  }
  const readPlan = getCollectionPlan(collection, payload)
  if (!readPlan.eligible) {
    count(stats.ineligible, `read:${readPlan.reason}`)
    return undefined
  }
  if (!isUpdate && config.disableBulkDelete && !args.overrideAccess) {
    // delete.ts throws its APIError before anything else
    return guard('disableBulkDelete')
  }
  let accessResult: unknown = true
  if (!args.overrideAccess) {
    // field write access is evaluated per call in each document's prepare (`fieldAccessRequest`),
    // the results' field read access and population access in the result read (as the by-id
    // writes' result reads)
    const evaluated = evaluateCompiledAccess(isUpdate ? plan.access.update : plan.access.delete, {
      id: undefined,
      collectionConfig: config,
      data: isUpdate ? data : undefined,
      req,
    })
    if (evaluated.reason !== undefined) {
      return guard(evaluated.reason)
    }
    accessResult = evaluated.value
    if (accessResult !== true && sanitizeRewrites(config, payload, accessResult)) {
      // upstream's `sanitizeWhereQuery` of the combined where would rewrite (and mutate) it
      return guard('access:where:sanitize')
    }
  }
  if (isUpdate && readPlan.hasRelations && readPlan.relations.includes(config.slug)) {
    return guard('populate:self')
  }
  const target = getFusedWriteTarget(payload.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  // update.ts / delete.ts `payload.db.find` of `combineQueries(where, accessResult)`
  const fullWhere = appendNonTrashedFilter({
    enableTrash: config.trash,
    trash: false,
    where: combineQueries(args.where, accessResult as never),
  })
  const db: Record<string, unknown> = isUpdate
    ? {
        collection: config.slug,
        // update.ts destructures `limit = 0` (a `null` stays)
        limit: args.limit === undefined ? 0 : args.limit,
        locale: req.locale,
        pagination: false,
        req,
        sort: sanitizeSortQuery({
          fields: config.flattenedFields,
          sort: args.sort || config.defaultSort,
        }),
        where: fullWhere,
      }
    : { collection: config.slug, locale: req.locale, req, select: undefined, where: fullWhere }
  const read = fusedPageRequest(
    {
      collection,
      depth: args.depth,
      overrideAccess: args.overrideAccess,
      populate: args.populate,
      req,
      showHiddenFields: args.showHiddenFields,
    },
    // update's `afterRead` passes `draft: false`, delete's `draft: undefined`
    { db, draft: isUpdate ? false : undefined },
  )
  if (typeof read === 'string') {
    return guard(read)
  }
  if (read.population?.reachesUnserved && isBackingOff(populateBackoff, collection)) {
    return guard('backoff:populate:related')
  }
  return { payload, read, target }
}

/** Whether `sanitizeWhereQuery` would change `where` (virtual paths: upstream rewrites in place). */
const sanitizeRewrites = (config: Any, payload: Any, where: unknown) => {
  const copy = structuredClone(where)
  sanitizeWhereQuery({ fields: config.flattenedFields, payload, where: copy as never })
  return canonical(copy) !== canonical(where)
}

const isBulkSort = (sort: unknown) =>
  sort === undefined ||
  sort === null ||
  typeof sort === 'string' ||
  (Array.isArray(sort) &&
    Object.getPrototypeOf(sort) === Array.prototype &&
    sort.every((item) => typeof item === 'string'))

/** Whether `data` holds an array or block row with an `id` (in `fields`' traversal). */
const hasRowIDs = (fields: Any[], data: Any): boolean => {
  if (typeof data !== 'object' || data === null) {
    return false
  }
  for (const field of fields) {
    if (field.type === 'array' || field.type === 'blocks') {
      const rows = data[field.name]
      if (rows !== undefined && rows !== null && !Array.isArray(rows)) {
        // localized rows (`{ [locale]: rows }`) or an invalid value: not modelled here
        return true
      }
      for (const row of rows ?? []) {
        if (typeof row !== 'object' || row === null || 'id' in row) {
          return true
        }
        const rowFields =
          field.type === 'array'
            ? field.fields
            : field.blocks?.find((block: Any) => block.slug === row.blockType)?.fields
        if (!Array.isArray(rowFields) || hasRowIDs(rowFields, row)) {
          return true
        }
      }
      continue
    }
    if (field.type === 'tabs') {
      for (const tab of field.tabs) {
        if (hasRowIDs(tab.fields, 'name' in tab ? data[tab.name] : data)) {
          return true
        }
      }
      continue
    }
    if (Array.isArray(field.fields)) {
      if (hasRowIDs(field.fields, 'name' in field ? data[field.name] : data)) {
        return true
      }
    }
  }
  return false
}

type CheckedBulk = { payload: Any; read: FusedRead; target: FusedWriteTarget }

const runBulk = async (checked: CheckedBulk, name: BulkName, args: Any, exact: Exact) => {
  let outcome: Awaited<ReturnType<FusedWriteTarget['runBulk']>>
  try {
    outcome = await checked.target.runBulk({ name, args, isShadow: false, read: checked.read })
  } catch {
    count(stats.bails, 'prepare:threw')
    return exact()
  }
  if (typeof outcome === 'string') {
    count(stats.bails, outcome)
    return exact()
  }
  const [text = '!result', , contextWrites] = outcome.result
  noteRun(args.collection, checked.read, text)
  if (text.charCodeAt(0) === 33 /* ! */) {
    if (text.charCodeAt(1) === 33) {
      count(stats.bails, 'commit')
      throw new Error(safeMessage(text.slice(2)))
    }
    count(stats.bails, text.slice(1))
    return exact()
  }
  count(stats.hits, bulkHit(name))
  if (contextWrites) {
    for (const [key, value] of checked.target.contextWrites(contextWrites)) {
      args.req.context[key] = value
    }
  }
  if (isCommitted(text)) {
    count(stats.committed, text.slice(1))
    const committed = checked.target.committed(outcome.result[4]!, args.collection.config.slug)
    return committedResult({ name, args, committed })
  }
  const page = materializeFusedResult(withLoadTransaction(checked.read, randomUUID()), text)
  // upstream's `commitTransaction` deletes the id `initTransaction` set (after the nested finds)
  delete args.req.transactionID
  return { docs: page.docs, errors: [] }
}

/**
 * `value` with every value a reading of the tapes generated replaced by its kind: clock readings
 * (ISO strings, extended JSON dates), ObjectIds made of a clock reading's second and a taped
 * counter, `bson-objectid` row ids. Upstream processes a bulk update's documents concurrently,
 * so which document receives which reading follows the interleaving (owner decision D1); the
 * write lane-shadow then compares the documents' effects up to that assignment.
 */
const withoutReadings = (value: unknown, recorded: RecordedReadings): unknown => {
  const clock = new Set(recorded.clock)
  const iso = new Set(recorded.clock.map((ms) => new Date(ms).toISOString()))
  const seconds = new Set(recorded.clock.map((ms) => Math.floor(ms / 1000)))
  const incs = new Set(recorded.incs.map((inc) => inc % 0xffffff))
  // `bson-objectid`'s `generate` returns the 12 bytes as a binary string
  const rows = new Set(
    recorded.objectIds.map((id) =>
      id.length === 12 ? Buffer.from(id, 'latin1').toString('hex') : id,
    ),
  )
  const hex = (text: string) => {
    if (rows.has(text)) {
      return '<row>'
    }
    if (
      /^[0-9a-f]{24}$/.test(text) &&
      seconds.has(parseInt(text.slice(0, 8), 16)) &&
      incs.has(parseInt(text.slice(18), 16))
    ) {
      return '<oid>'
    }
    return undefined
  }
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') {
      return iso.has(item) ? '<clock>' : (hex(item) ?? item)
    }
    if (Array.isArray(item)) {
      return item.map(walk)
    }
    if (typeof item !== 'object' || item === null) {
      return item
    }
    const record = item as Record<string, Any>
    const keys = Object.keys(record)
    if (keys.length === 1 && keys[0] === '$date' && typeof record.$date?.$numberLong === 'string') {
      return clock.has(Number(record.$date.$numberLong)) ? '<clock>' : item
    }
    if (keys.length === 1 && keys[0] === '$oid' && typeof record.$oid === 'string') {
      return hex(record.$oid) ?? item
    }
    return Object.fromEntries(keys.map((key) => [key, walk(record[key])]))
  }
  return walk(value)
}

/** The state's groups with each group's documents in a canonical order. */
const sortedGroups = (state: unknown) =>
  Array.isArray(state)
    ? state.map((group) =>
        Array.isArray(group) ? group.map((doc) => canonical(doc)).sort() : group,
      )
    : state

const shadowBulk = async (checked: CheckedBulk, name: BulkName, args: Any, exact: Exact) => {
  installReplay()
  installObjectIdReplay(checked.target.objectIdClass)
  installBsonObjectIdReplay(checked.target.rowIdClass)
  const tapes = createReplayTapes()
  let dataBefore: Any
  let contextBefore: Any
  try {
    dataBefore = args.data === undefined ? undefined : structuredClone(args.data)
    contextBefore = structuredClone(args.req.context)
  } catch {
    count(stats.guards, 'context')
    return exact()
  }
  const op = bulkHit(name)
  const report = (difference: Record<string, unknown>) =>
    recordDiff({ ...difference, collection: args.collection.config.slug, op })
  let outcome: Awaited<ReturnType<FusedWriteTarget['runBulk']>> | undefined
  let fusedError: unknown
  try {
    outcome = await tapes.reference(() =>
      checked.target.runBulk({ name, args, isShadow: true, read: checked.read }),
    )
  } catch (error) {
    fusedError = error
  }
  if (typeof outcome === 'string') {
    count(stats.bails, outcome)
    return exact()
  }
  const text = outcome?.result[0]
  if (text !== undefined && text.charCodeAt(0) === 33) {
    count(stats.bails, text.slice(1))
    return exact()
  }
  let result: Any
  try {
    result = await tapes.candidate(exact)
  } catch (error) {
    if (fusedError === undefined) {
      report({ kind: 'exact-threw', message: errorSummary(error) })
    } else if (errorSummary(fusedError) === errorSummary(error)) {
      count(stats.sameError, op)
    } else {
      report({ exact: errorSummary(error), fused: errorSummary(fusedError), kind: 'error' })
    }
    throw error
  }
  if (fusedError !== undefined || !outcome || text === undefined) {
    report({ fused: errorSummary(fusedError), kind: 'fused-threw' })
    return result
  }
  count(stats.hits, op)
  const unmatched = Object.fromEntries(
    Object.entries(tapes.unmatched()).filter(
      ([channel, reads]) => channel !== 'uuids' || reads.recorded > 0,
    ),
  )
  if (Object.keys(unmatched).length > 0) {
    report({ kind: 'readings', unmatched })
  }
  const recorded = tapes.recorded()
  const compare = (kind: string, exactValue: unknown, fusedValue: unknown, isGrouped: boolean) => {
    if (canonical(exactValue) === canonical(fusedValue)) {
      return
    }
    const normalize = (value: unknown) => {
      const normalized = withoutReadings(value, recorded)
      return canonical(isGrouped ? sortedGroups(normalized) : normalized)
    }
    const exactNormalized = normalize(exactValue)
    const fusedNormalized = normalize(fusedValue)
    if (exactNormalized === fusedNormalized) {
      // the same effects, the readings assigned to the documents in another order (D1)
      count(stats.hits, `${op}:interleaved`)
      return
    }
    report({ kind, ...firstDifference(exactNormalized, fusedNormalized) })
  }
  const exactState = await checked.target.readState(outcome.state)
  const fusedState = outcome.result[1] ?? ''
  try {
    compare('state', JSON.parse(exactState), JSON.parse(fusedState), true)
  } catch {
    report({ kind: 'state', ...firstDifference(exactState, fusedState) })
  }
  const page = isCommitted(text) ? undefined : fusedResultValue(text)
  if (page) {
    compare('result', result, { docs: page.docs, errors: [] }, false)
  }
  if (page && text.charCodeAt(0) === 35 /* # */ && checked.read.population) {
    const loaded = withLoadTransaction(checked.read, exactLoadTransaction(args.req))
    const difference = await comparePopulated(text, loaded.population!, {
      ...page,
      docs: result.docs,
    })
    if (difference) {
      report({ ...difference })
    }
  }
  const contextWrites = outcome.result[2]
  if (contextWrites) {
    for (const [key, value] of checked.target.contextWrites(contextWrites)) {
      contextBefore[key] = value
    }
  }
  // both operations work on copies of `data`; delete adds and removes its upload marker
  if (canonical(dataBefore) !== canonical(args.data)) {
    report({ kind: 'data', ...firstDifference(canonical(args.data), canonical(dataBefore)) })
  }
  if (canonical(contextBefore) !== canonical(args.req.context)) {
    report({
      kind: 'context',
      ...firstDifference(canonical(args.req.context), canonical(contextBefore)),
    })
  }
  if (isCommitted(text)) {
    const fallback = await shadowCommitted(
      checked,
      name,
      args,
      { committedText: outcome.result[4]!, reason: text.slice(1) },
      report,
    )
    if (fallback) {
      compare('committed-result', result, fallback.value, false)
    }
  }
  return result
}

/** Keys of the global `update` operation args (all must be data properties). */
const globalUpdateArgKeys = [
  'autosave',
  'data',
  'depth',
  'disableTransaction',
  'draft',
  'globalConfig',
  'overrideAccess',
  'overrideLock',
  'populate',
  'publishAllLocales',
  'req',
  'select',
  'showHiddenFields',
  'slug',
  'unpublishAllLocales',
]

/**
 * The fused `updateGlobal` (globals/operations/update.ts, FUSED_WRITES.md section 14): called first
 * by the `globalUpdate` drop-in of src/ops-global; `undefined` when the call runs on the exact lane.
 */
/** `PAYLOAD_RS_FUSE_GLOBALS=off`: globals stay on the exact lane (measurements). */
const isGlobalsOff = process.env.PAYLOAD_RS_FUSE_GLOBALS === 'off'

export const fuseGlobalUpdate = (args: Any, exact: Exact) => {
  if (mode === 'off' || isGlobalsOff) {
    return undefined
  }
  if (!isPlainObject(args)) {
    return guard('global:args')
  }
  let checked: ReturnType<typeof checkGlobalUpdate>
  try {
    checked = checkGlobalUpdate(args)
  } catch {
    return guard('error')
  }
  if (!checked) {
    return undefined
  }
  return mode === 'shadow'
    ? serializedPerDocument(`global:${String(args.slug)}`, () =>
        shadowGlobalUpdate(checked, args, exact),
      )
    : runGlobalUpdate(checked, args, exact)
}

/** The args of a global update's result read (its `afterRead`, `fusedGlobalResultRequest`). */
const globalResultRead = (args: Any) =>
  fusedGlobalResultRequest({
    slug: args.slug,
    data: args.data,
    depth: args.depth,
    draft: args.draft,
    globalConfig: args.globalConfig,
    overrideAccess: args.overrideAccess,
    populate: args.populate,
    req: args.req,
    showHiddenFields: args.showHiddenFields,
  })

/**
 * The guards of a fused `updateGlobal`: the by-id update's (inert data, accepted `req`, no
 * transaction, no `select`, no `autosave` / `publishAllLocales` / `unpublishAllLocales`), no drafts
 * (`getLatestGlobalVersion` reads the latest version, saveVersion's draft saves), no `id` /
 * `globalType` in the data, and without `overrideAccess` a compiled update access that returns
 * `true` (a where constraint reads the global twice and may throw `Forbidden`).
 */
const checkGlobalUpdate = (args: Any) => {
  if (!hasDataProperties(args, globalUpdateArgKeys)) {
    return guard('args')
  }
  const { data, globalConfig, req } = args
  if (typeof globalConfig !== 'object' || globalConfig === null || !isAcceptedRequest(req)) {
    return guard('args:req')
  }
  if (args.slug !== globalConfig.slug) {
    return guard('global:slug')
  }
  if (req.transactionID) {
    return guard('transaction')
  }
  if (args.disableTransaction) {
    return guard('disableTransaction')
  }
  if (args.select !== undefined && args.select !== null) {
    return guard('select')
  }
  if (!isPlainObject(req.context)) {
    return guard('context')
  }
  // without drafts `publishAllLocales` (REST passes `false`) only sets `getLatestGlobalVersion`'s
  // locale to `'all'`, which its `findGlobal` of `{ globalType }` does not read
  if (
    args.autosave ||
    args.unpublishAllLocales ||
    (args.publishAllLocales !== undefined && typeof args.publishAllLocales !== 'boolean')
  ) {
    return guard('args:options')
  }
  if (hasDraftsEnabled(globalConfig)) {
    return guard('global:drafts')
  }
  if (!isPlainObject(data) || !isInertTree(data, false)) {
    return guard('data')
  }
  if ('id' in data || '_id' in data || 'globalType' in data) {
    return guard('data:id')
  }
  const payload = req.payload
  if (!args.overrideAccess) {
    const evaluated = evaluateCompiledAccess(
      globalConfig.access?.update,
      { id: undefined, collectionConfig: globalConfig, data, req },
      requestTextMemo(),
    )
    if (evaluated.reason !== undefined) {
      return guard(evaluated.reason)
    }
    if (evaluated.value !== true) {
      return guard('global:access:where')
    }
  }
  const target = getFusedWriteTarget(payload.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  const read = globalResultRead(args)
  if (!read) {
    return guard('read')
  }
  // the result read would load a collection its population does not serve: it bails after the
  // statements (a stored value of such a relationship bails before them, `up`)
  const unserved = read.population?.unserved
  if (unserved?.length && referencesCollections(globalConfig.fields, data, unserved)) {
    return guard('populate:unserved')
  }
  return { payload, read, target }
}

type CheckedGlobal = { read: FusedRead } & Checked

/** What preparing and running a fused updateGlobal produced (a string: a bail). */
const fusedGlobalUpdate = async (
  { read: checkedRead, target }: CheckedGlobal,
  args: Any,
  isShadow: boolean,
) => {
  // outside the shadow nothing ran since the guards built the read on the same arguments
  const read = isShadow ? globalResultRead(args) : checkedRead
  if (!read) {
    return { bail: 'read' }
  }
  const prepared = await target.prepareGlobalUpdate(args, read.population?.unserved)
  if (typeof prepared === 'string') {
    return { bail: prepared }
  }
  const result = await target.run({
    op: prepared.op,
    read,
    state: isShadow ? prepared.state() : undefined,
  })
  return { read, result, state: prepared.state }
}

/**
 * The value of a global update's fused result: saveVersion's version has `id = result.parent`,
 * `undefined` for a global (the native result holds `""` in its place).
 */
const globalResultValue = (value: Any, args: Any) => {
  if (args.globalConfig.versions && typeof value === 'object' && value !== null) {
    value.id = undefined
  }
  return value
}

const runGlobalUpdate = async (checked: CheckedGlobal, args: Any, exact: Exact) => {
  let outcome: Awaited<ReturnType<typeof fusedGlobalUpdate>>
  try {
    outcome = await fusedGlobalUpdate(checked, args, false)
  } catch {
    count(stats.bails, 'prepare:threw')
    return exact()
  }
  if (outcome.bail !== undefined) {
    count(stats.bails, outcome.bail)
    return exact()
  }
  const [text, , contextWrites, callerData] = outcome.result
  if (isBail(text)) {
    if (text.charCodeAt(1) === 33) {
      // the commit failed after the statements were sent: its outcome is unknown, like upstream's
      count(stats.bails, 'commit')
      throw new Error(safeMessage(text.slice(2)))
    }
    count(stats.bails, text.slice(1))
    return exact()
  }
  count(stats.hits, 'updateGlobal')
  if (contextWrites) {
    for (const [key, value] of checked.target.contextWrites(contextWrites)) {
      args.req.context[key] = value
    }
  }
  if (callerData) {
    // upstream's beforeValidate works on the caller's `data` itself
    replayInto(args.data, checked.target.callerData(callerData))
  }
  const result = globalResultValue(
    materializeFusedResult(withLoadTransaction(outcome.read, randomUUID()), text),
    args,
  )
  // upstream's `commitTransaction` deletes the id `initTransaction` set (after the nested finds)
  delete args.req.transactionID
  return result
}

const shadowGlobalUpdate = async (checked: CheckedGlobal, args: Any, exact: Exact) => {
  installReplay()
  installObjectIdReplay(checked.target.objectIdClass)
  installBsonObjectIdReplay(checked.target.rowIdClass)
  const tapes = createReplayTapes()
  let dataBefore: Any
  let contextBefore: Any
  try {
    dataBefore = structuredClone(args.data)
    contextBefore = structuredClone(args.req.context)
  } catch {
    count(stats.guards, 'context')
    return exact()
  }
  let outcome: Awaited<ReturnType<typeof fusedGlobalUpdate>> | undefined
  let fusedError: unknown
  try {
    outcome = await tapes.reference(() => fusedGlobalUpdate(checked, args, true))
  } catch (error) {
    fusedError = error
  }
  const report = (difference: Record<string, unknown>) =>
    recordDiff({ ...difference, collection: `global:${String(args.slug)}`, op: 'updateGlobal' })
  if (outcome?.bail !== undefined) {
    count(stats.bails, outcome.bail)
    return exact()
  }
  const text = outcome?.result[0]
  if (isBail(text)) {
    count(stats.bails, text.slice(1))
    return exact()
  }
  let result: Any
  try {
    result = await tapes.candidate(exact)
  } catch (error) {
    if (fusedError === undefined) {
      report({ kind: 'exact-threw', message: errorSummary(error) })
    } else if (errorSummary(fusedError) === errorSummary(error)) {
      count(stats.sameError, 'updateGlobal')
    } else {
      report({ exact: errorSummary(error), fused: errorSummary(fusedError), kind: 'error' })
    }
    throw error
  }
  if (fusedError !== undefined || !outcome || typeof text !== 'string') {
    report({ fused: errorSummary(fusedError), kind: 'fused-threw' })
    return result
  }
  count(stats.hits, 'updateGlobal')
  const unmatched = Object.fromEntries(
    Object.entries(tapes.unmatched()).filter(
      ([channel, reads]) => channel !== 'uuids' || reads.recorded > 0,
    ),
  )
  if (Object.keys(unmatched).length > 0) {
    report({ kind: 'readings', unmatched })
  }
  const exactState = await checked.target.readState(outcome.state())
  const fusedState = outcome.result[1] ?? ''
  if (exactState !== fusedState) {
    report({ kind: 'state', ...firstDifference(exactState, fusedState) })
  }
  const exactText = canonical(result)
  const fusedText = canonical(globalResultValue(fusedResultValue(text), args))
  if (exactText !== fusedText) {
    report({ kind: 'result', ...firstDifference(exactText, fusedText) })
  }
  const loaded = withLoadTransaction(outcome.read, exactLoadTransaction(args.req))
  if (text.charCodeAt(0) === 35 /* # */ && loaded.population) {
    const difference = await comparePopulated(text, loaded.population, result)
    if (difference) {
      report({ ...difference })
    }
  }
  // the fused lane's data and context writes replayed onto the state before the call must equal
  // what the exact lane left
  const callerData = outcome.result[3]
  if (callerData) {
    replayInto(dataBefore, checked.target.callerData(callerData))
  }
  if (canonical(dataBefore) !== canonical(args.data)) {
    report({ kind: 'data', ...firstDifference(canonical(args.data), canonical(dataBefore)) })
  }
  const contextWrites = outcome.result[2]
  if (contextWrites) {
    for (const [key, value] of checked.target.contextWrites(contextWrites)) {
      contextBefore[key] = value
    }
  }
  const contextAfter = canonical(args.req.context)
  if (canonical(contextBefore) !== contextAfter) {
    report({ kind: 'context', ...firstDifference(contextAfter, canonical(contextBefore)) })
  }
  return result
}

// ------------------------------------------------------------------------------------------
// auth: the session updates of refresh and logout (FUSED_WRITES.md section 15)

const isAuthOff = process.env.PAYLOAD_RS_FUSE_AUTH === 'off'

/** The functions of Payload's own `sessions` field (its read access, a row's `createdAt` default). */
const sessionsOwnFunctions = new Set<unknown>(
  [
    sessionsFieldConfig.access?.read,
    ...sessionsFieldConfig.fields.map((field) =>
      'defaultValue' in field ? field.defaultValue : undefined,
    ),
  ].filter((fn) => typeof fn === 'function'),
)

/**
 * Why `applyUserReadAccess` (afterRead) could run a user function or read the database on
 * `fields`, if it could: then it could see that upstream's transaction is not there. Payload's
 * own functions (the `sessions` field's, row ids) run on both lanes alike, and so do compiled
 * field read access functions (FN_COMPILE_CONTRACT.md: what compiles reads no database and calls
 * nothing; `applyUserReadAccess` still calls the function itself).
 */
const afterReadUserCode = (fields: Any[], isPopulating: boolean): string | undefined => {
  for (const field of fields) {
    if (typeof field !== 'object' || field === null) {
      return 'auth:afterRead:field'
    }
    if (field.hooks?.afterRead?.length) {
      return 'auth:afterRead:hooks'
    }
    const read = field.access?.read
    if (
      read !== undefined &&
      !sessionsOwnFunctions.has(read) &&
      !(typeof read === 'function' && isCompiled(read))
    ) {
      return 'auth:afterRead:access'
    }
    const defaultValue = field.defaultValue
    if (
      typeof defaultValue === 'function' &&
      !sessionsOwnFunctions.has(defaultValue) &&
      !payloadOwnFunctions.has(defaultValue)
    ) {
      return 'auth:afterRead:defaultValue'
    }
    if (field.virtual) {
      return 'auth:afterRead:virtual'
    }
    if (field.type === 'richText' || field.type === 'join' || field.blockReferences) {
      return `auth:afterRead:${field.type}`
    }
    if ((field.type === 'relationship' || field.type === 'upload') && isPopulating) {
      return 'auth:afterRead:populate'
    }
    const nested = [
      ...(Array.isArray(field.fields) ? [field.fields] : []),
      ...(Array.isArray(field.tabs) ? [field.tabs] : []),
      ...(Array.isArray(field.blocks) ? field.blocks.map((block: Any) => block?.fields ?? []) : []),
    ]
    for (const list of nested) {
      const reason = afterReadUserCode(list, isPopulating)
      if (reason) {
        return reason
      }
    }
  }
  return undefined
}

/** Plain operation arguments whose `keys` are data properties (no narrowing of `args`). */
const isPlainArgs = (args: Any, keys: string[]) =>
  isPlainObject(args) && hasDataProperties(args, keys)

type CheckedSessions = {
  depth: unknown
  id: string
  sid?: string
  slug: string
  target: FusedWriteTarget
}

/**
 * The guards both session updates share: an auth collection with sessions and the local
 * strategy, no trash, `req.user` of the collection with an ObjectId id, no transaction, no
 * validation request (upstream throws), a fused write target.
 */
const checkSessions = (args: Any, argKeys: string[], hookNames: string[]) => {
  if (!isPlainArgs(args, argKeys)) {
    return guard('auth:args')
  }
  const { collection, req } = args
  const config = collection?.config
  if (typeof config !== 'object' || config === null || !config.auth || !isAcceptedRequest(req)) {
    return guard('auth:args:req')
  }
  if (req.operation === 'validate') {
    return guard('auth:validate')
  }
  if (req.transactionID) {
    return guard('transaction')
  }
  const hooks = config.hooks
  if (hookNames.some((name) => hooks?.[name]?.length)) {
    return guard('auth:hooks')
  }
  if (!config.auth.useSessions || config.auth.disableLocalStrategy) {
    return guard('auth:sessions')
  }
  if (config.trash) {
    return guard('auth:trash')
  }
  const user = req.user
  if (!user || user.collection !== config.slug) {
    return guard('auth:user')
  }
  if (typeof user.id !== 'string' || !objectIDHex.test(user.id)) {
    return guard('auth:id')
  }
  const target = getFusedWriteTarget(req.payload?.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  return { config, req, target, user }
}

/**
 * The guards of a fused `refresh`: besides `checkSessions`', a session id and an afterRead
 * without user code.
 */
const checkRefresh = (args: Any): CheckedSessions | undefined => {
  const checked = checkSessions(
    args,
    ['collection', 'req'],
    ['beforeOperation', 'refresh', 'afterRead', 'afterRefresh', 'afterOperation'],
  )
  if (!checked) {
    return undefined
  }
  const { config, req, target, user } = checked
  if (typeof user._sid !== 'string' || user._sid === '') {
    return guard('auth:sid')
  }
  if (typeof config.auth.tokenExpiration !== 'number') {
    return guard('auth:tokenExpiration')
  }
  let isGraphQL: boolean
  try {
    isGraphQL = new URL(req.url).pathname === req.payload.config.routes.graphQL
  } catch {
    return guard('auth:url')
  }
  const depth = isGraphQL ? 0 : config.auth.depth
  const reason = afterReadUserCode(config.fields, Boolean(depth))
  if (reason) {
    return guard(reason)
  }
  return { id: user.id, slug: config.slug, depth, sid: user._sid, target }
}

/** The guards of a fused `logout`: besides `checkSessions`', a session id unless `allSessions`. */
const checkLogout = (args: Any): CheckedSessions | undefined => {
  const checked = checkSessions(args, ['allSessions', 'collection', 'req'], ['afterLogout'])
  if (!checked) {
    return undefined
  }
  const { config, target, user } = checked
  if (!args.allSessions && typeof user._sid !== 'string') {
    return guard('auth:sid')
  }
  return {
    id: user.id,
    slug: config.slug,
    depth: undefined,
    sid: args.allSessions ? undefined : user._sid,
    target,
  }
}

type SessionsOutcome = { bail: string } | { bail?: undefined; state: string; value: Any }

/**
 * refresh.ts after `extendSession` and the second `findOne` (the native call's user document):
 * the token, `applyUserReadAccess`, then the commit (upstream's order; `isShadow`: the native call
 * aborted the transaction already).
 */
const fusedRefresh = async (
  { id, depth, sid, target }: CheckedSessions,
  args: Any,
  isShadow: boolean,
): Promise<SessionsOutcome> => {
  const prepared = await target.prepareSessions(args, { id, kind: 'extend', sid })
  if (typeof prepared === 'string') {
    return { bail: prepared }
  }
  const { result, txn } = target.runSessions({
    op: prepared.op,
    state: isShadow ? prepared.state() : undefined,
  })
  const [text, state] = await result
  if (isBail(text)) {
    return { bail: text.slice(1) }
  }
  let value: Any
  try {
    const {
      collection: { config: collectionConfig },
      req,
    } = args
    const user = JSON.parse(text!)
    user.collection = req.user.collection
    user._strategy = req.user._strategy
    const fieldsToSign = getFieldsToSign({
      collectionConfig,
      email: user?.email,
      sid,
      user: req.user,
    })
    const { exp, token: refreshedToken } = await jwtSign({
      fieldsToSign,
      secret: req.payload.secret,
      tokenExpiration: collectionConfig.auth.tokenExpiration,
    })
    value = { exp, refreshedToken, setCookie: true, user }
    value.user = await applyUserReadAccess({
      collection: collectionConfig,
      depth: depth as number,
      overrideAccess: false,
      req,
      showHiddenFields: false,
      user: value.user,
    })
  } catch (error) {
    if (!isShadow) {
      await target.endTransaction(txn, false)
    }
    throw error
  }
  if (!isShadow) {
    const error = await target.endTransaction(txn, true)
    if (error) {
      // the commit failed after the statements were sent: its outcome is unknown, like upstream's
      count(stats.bails, 'commit')
      throw new Error(safeMessage(error))
    }
  }
  return { state: state ?? '', value }
}

/** logout.ts's `findOne`, the session removal's `updateOne` and the commit, in one native call. */
const fusedLogout = async (
  { id, sid, target }: CheckedSessions,
  args: Any,
  isShadow: boolean,
): Promise<SessionsOutcome> => {
  const prepared = await target.prepareSessions(args, {
    id,
    kind: args.allSessions ? 'removeAll' : 'remove',
    sid,
  })
  if (typeof prepared === 'string') {
    return { bail: prepared }
  }
  const [text, state] = await target.runSessions({
    op: prepared.op,
    state: isShadow ? prepared.state() : undefined,
  }).result
  if (isBail(text)) {
    if (text.charCodeAt(1) === 33) {
      count(stats.bails, 'commit')
      throw new Error(safeMessage(text.slice(2)))
    }
    return { bail: text.slice(1) }
  }
  return { state: state ?? '', value: true }
}

type FusedSessions = (
  checked: CheckedSessions,
  args: Any,
  isShadow: boolean,
) => Promise<SessionsOutcome>

const runSessions = async (
  name: 'logout' | 'refresh',
  fused: FusedSessions,
  checked: CheckedSessions,
  args: Any,
  exact: Exact,
) => {
  let outcome: SessionsOutcome
  try {
    outcome = await fused(checked, args, false)
  } catch (error) {
    // upstream's `killTransaction` deletes the id `initTransaction` set
    delete args.req.transactionID
    throw error
  }
  if (outcome.bail !== undefined) {
    count(stats.bails, outcome.bail)
    return exact()
  }
  count(stats.hits, name)
  // upstream's `commitTransaction` deletes the id `initTransaction` set
  delete args.req.transactionID
  return outcome.value
}

const shadowSessions = async (
  name: 'logout' | 'refresh',
  fused: FusedSessions,
  checked: CheckedSessions,
  args: Any,
  exact: Exact,
) => {
  installReplay()
  installObjectIdReplay(checked.target.objectIdClass)
  installBsonObjectIdReplay(checked.target.rowIdClass)
  const tapes = createReplayTapes()
  let outcome: SessionsOutcome | undefined
  let fusedError: unknown
  try {
    outcome = await tapes.reference(() => fused(checked, args, true))
  } catch (error) {
    fusedError = error
  }
  const report = (difference: Record<string, unknown>) =>
    recordDiff({ ...difference, collection: checked.slug, op: name })
  if (outcome?.bail !== undefined) {
    count(stats.bails, outcome.bail)
    return exact()
  }
  let result: Any
  try {
    result = await tapes.candidate(exact)
  } catch (error) {
    if (fusedError === undefined) {
      report({ kind: 'exact-threw', message: errorSummary(error) })
    } else if (errorSummary(fusedError) === errorSummary(error)) {
      count(stats.sameError, name)
    } else {
      report({ exact: errorSummary(error), fused: errorSummary(fusedError), kind: 'error' })
    }
    throw error
  }
  if (fusedError !== undefined || !outcome) {
    report({ fused: errorSummary(fusedError), kind: 'fused-threw' })
    return result
  }
  count(stats.hits, name)
  const unmatched = Object.fromEntries(
    Object.entries(tapes.unmatched()).filter(
      ([channel, reads]) => channel !== 'uuids' || reads.recorded > 0,
    ),
  )
  if (Object.keys(unmatched).length > 0) {
    report({ kind: 'readings', unmatched })
  }
  const exactState = await checked.target.readState(
    checked.target.sessionsState(checked.slug, checked.id),
  )
  if (exactState !== outcome.state) {
    report({ kind: 'state', ...firstDifference(exactState, outcome.state) })
  }
  const exactText = canonical(result)
  const fusedText = canonical(outcome.value)
  if (exactText !== fusedText) {
    report({ kind: 'result', ...firstDifference(exactText, fusedText) })
  }
  return result
}

const fuseSessions =
  (
    name: 'logout' | 'refresh',
    check: (args: Any) => CheckedSessions | undefined,
    fused: FusedSessions,
  ) =>
  (args: Any, exact: Exact) => {
    if (mode === 'off' || isAuthOff) {
      return undefined
    }
    let checked: CheckedSessions | undefined
    try {
      checked = check(args)
    } catch {
      return guard('error')
    }
    if (!checked) {
      return undefined
    }
    const sessions = checked
    return mode === 'shadow'
      ? serializedPerDocument(`auth:${sessions.slug}:${sessions.id}`, () =>
          shadowSessions(name, fused, sessions, args, exact),
        )
      : runSessions(name, fused, sessions, args, exact)
  }

/** `refreshOperation` (auth/operations/refresh.ts) with its session update fused. */
export const fuseRefresh = fuseSessions('refresh', checkRefresh, fusedRefresh)

/** `logoutOperation` (auth/operations/logout.ts) with its session update fused. */
export const fuseLogout = fuseSessions('logout', checkLogout, fusedLogout)
