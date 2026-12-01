/**
 * The MongoDB part of the hooked write lane (hooked.ts, FUSED_WRITES.md section 16):
 *
 * - the operation's Rust-owned transaction as the `payload.db.sessions` entry of
 *   `req.transactionID` (mongo-driver/rustTxn.ts `RustSession`: the driver lane's reads of a `req`
 *   carrying it run in it, db-mongodb's `commitTransaction` / `rollbackTransaction` end it, and
 *   mongoose calls carrying it as their session send their command in it);
 * - the operation's database step as one native call in it (crates/payload-fuse-write `hooked`):
 *   create's `payload.db.create` and saveVersion, updateByID's `payload.db.updateOne` and
 *   saveVersion, from WP-I's prepare of the data (`st`: the write transform and mongoose's
 *   casting; statements-only plan, writePlan.ts). The clock readings and ObjectIds are taken here
 *   in upstream's order, and the result document goes through db-mongodb's own read transform.
 *   When the step does not run (a prepare bail, a statement the server refused) its transaction
 *   was aborted: the lane begins a new one under the same id and runs upstream's step there
 *   (nothing else was written in the aborted one: the operations' earlier statements are reads).
 *
 * Write lane-shadow (`PAYLOAD_RS_FUSE_WRITES=shadow`): the native step runs in a transaction of its
 * own, reads the touched documents and aborts; then upstream's step runs in the operation's
 * transaction with the native step's readings replayed, and its result and the documents it left
 * (read in that transaction) are compared. The operation continues with upstream's result.
 *
 * `PAYLOAD_RS_FUSE_HOOKED_WRITES_STEP=upstream` (a measurement switch) runs upstream's step always.
 */
import type { DriverLane } from '../mongo-driver/lane.js'
import type { HookedTarget } from './targets.js'

import { getCollection } from '../../../db-mongodb/src/utilities/getEntity.js'
import { transform } from '../../../db-mongodb/src/utilities/transform.js'
import { preferencesCollectionSlug } from '../../../payload/src/preferences/config.js'
import { loadCoreRuntimeAddon } from '../addon.js'
import { busyPoll } from '../busyPoll.js'
import { withID } from '../fuse/idTemplate.js'
import { canonical, firstDifference } from '../fuse/shadow.js'
import { Fallback, planFor } from '../mongo-driver/lane.js'
import { patchCollections, RustSession } from '../mongo-driver/rustTxn.js'
import { createReplayTapes, installObjectIdReplay, installReplay } from '../shadow-mongo/replay.js'
import { count, recordDiff, stats } from './stats.js'
import { buildWritePlan, type WritePlanResult } from './writePlan.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- mirrors untyped upstream code */
type Any = any

type HookedAddon = {
  fuseWriteMongoHooked?: (
    client: number,
    txn: number,
    op: Uint8Array,
    state?: Uint8Array,
  ) => Promise<string[]>
  fuseWriteMongoState?: (client: number, state: Uint8Array, txn?: number) => Promise<string>
}

const isShadow = process.env.PAYLOAD_RS_FUSE_WRITES === 'shadow'

const isUpstreamStep = process.env.PAYLOAD_RS_FUSE_HOOKED_WRITES_STEP === 'upstream'

/**
 * `PAYLOAD_RS_FUSE_HOOKED_TRIM=off` (a measurement switch): the result document goes through
 * js-bson and db-mongodb's JS read transform, as before WP-BF.
 */
const isTrimmed = process.env.PAYLOAD_RS_FUSE_HOOKED_TRIM !== 'off'

const objectIDHex = /^[0-9a-f]{24}$/

/** The fused write target's helpers the lane uses (mongo.ts, which imports this module). */
export type MongoHelpers = {
  byIDTemplate: (lane: DriverLane, slug: string, Model: Any) => Promise<Any>
  documentState: (lane: DriverLane, Model: Any, VersionModel: Any, id: Any) => Uint8Array
  encodeTree: (value: unknown) => unknown
  entity: (lane: DriverLane, slug: string) => Any
  writePlanID: (plan: WritePlanResult, json: string) => number | undefined
}

const targets = new WeakMap<DriverLane, HookedTarget>()

export const hookedTarget = (lane: DriverLane, helpers: MongoHelpers) => {
  let target = targets.get(lane)
  if (!target) {
    target = createHookedTarget(lane, helpers)
    targets.set(lane, target)
  }
  return target
}

const statementsPlans = new WeakMap<object, WritePlanResult>()

/** The statements-only write plan of `collection` (writePlan.ts `isStatementsOnly`). */
const statementsPlanOf = (collection: Any, payload: Any) => {
  let plan = statementsPlans.get(collection)
  if (!plan || plan.volatile.some(([object, key, expected]) => object[key] !== expected)) {
    plan = buildWritePlan({ collection, isStatementsOnly: true, isStorageOnly: true, payload })
    statementsPlans.set(collection, plan)
  }
  return plan
}

/** A native step's request, built (its readings taken) right before the call. */
type Step = { id: unknown; op: Uint8Array } | string

const createHookedTarget = (
  lane: DriverLane,
  { byIDTemplate, documentState, encodeTree, entity, writePlanID }: MongoHelpers,
): HookedTarget => {
  const addon = loadCoreRuntimeAddon() as HookedAddon
  const { ObjectId } = lane.mongoose.Types

  const open = (req: Any, id: string) => {
    // a mongoose fallback inside the transaction (a driver lane read the lane does not serve,
    // upstream's write methods) sends its command in it
    patchCollections(lane)
    lane.view.sessions[id] = new RustSession(lane, lane.binding.txnBegin(lane.clientID))
    req.transactionID = id
  }

  const sessionOf = (req: Any) => {
    const session = lane.view.sessions[req.transactionID]
    return session instanceof RustSession && session.inTransaction() ? session : undefined
  }

  /**
   * The step `build` describes, natively in `req`'s transaction; upstream's (`upstream`) when it
   * does not run. `slug`: the collection whose read transform the result gets.
   */
  const step = async (
    req: Any,
    slug: string,
    build: () => Step,
    stateOf: (id: unknown) => Uint8Array,
    upstream: () => Promise<Any>,
  ) => {
    const session = sessionOf(req)
    if (isUpstreamStep || !session || typeof addon.fuseWriteMongoHooked !== 'function') {
      return upstream()
    }
    if (isShadow) {
      return shadowStep(req, slug, build, stateOf, upstream)
    }
    const built = build()
    if (typeof built === 'string') {
      count(stats.bails, `hooked:${built}`)
      return upstream()
    }
    const [text] = await busyPoll(addon.fuseWriteMongoHooked(lane.clientID, session.txn, built.op))
    if (text!.charCodeAt(0) === 33 /* ! */) {
      // the native side aborted the transaction: upstream's step in a new one
      session.hasEnded = true
      count(stats.bails, `hooked:${text!.slice(1)}`)
      open(req, req.transactionID)
      return upstream()
    }
    return readTransformed(slug, text!)
  }

  /**
   * The result document as db-mongodb's read transform leaves it: the driver lane's Rust read
   * transform of the collection (what its writes return for db-mongodb's `create` /
   * `findOneAndUpdate` results, mongo-driver/writes.ts), materialized with one `JSON.parse`;
   * js-bson and db-mongodb's JS transform when the plan is ineligible or the transform bails.
   */
  const readTransformed = (slug: string, text: string) => {
    const { collectionConfig } = getCollection({ adapter: lane.view, collectionSlug: slug })
    const bytes = Buffer.from(text, 'hex')
    if (isTrimmed) {
      const json = rustTransformed(collectionConfig, bytes)
      if (json !== undefined) {
        return JSON.parse(json)
      }
    }
    const doc = lane.BSON.deserialize(bytes)
    transform({ adapter: lane.view, data: doc, fields: collectionConfig.fields, operation: 'read' })
    return doc
  }

  /** The Rust read transform's JSON of one BSON document, `undefined` when it does not apply. */
  const rustTransformed = (collectionConfig: Any, bytes: Uint8Array) => {
    let plan: number
    try {
      plan = planFor(
        lane,
        'collection',
        collectionConfig,
        lane.view.payload.config,
        () => collectionConfig.fields,
      )
    } catch (error) {
      if (error instanceof Fallback) {
        return undefined
      }
      throw error
    }
    const json = lane.binding.transform(plan, bytes, false, Boolean(lane.view.allowAdditionalKeys))
    return json.charCodeAt(0) === 33 /* ! */ ? undefined : json
  }

  const shadowStep = async (
    req: Any,
    slug: string,
    build: () => Step,
    stateOf: (id: unknown) => Uint8Array,
    upstream: () => Promise<Any>,
  ) => {
    installReplay()
    installObjectIdReplay(ObjectId)
    const tapes = createReplayTapes()
    const native = await tapes.reference(async () => {
      const built = build()
      if (typeof built === 'string') {
        return built
      }
      const state = stateOf(built.id)
      const txn = lane.binding.txnBegin(lane.clientID)
      const [text, stateText] = await busyPoll(
        addon.fuseWriteMongoHooked!(lane.clientID, txn, built.op, state),
      )
      return text!.charCodeAt(0) === 33 ? text!.slice(1) : { id: built.id, state, stateText, text }
    })
    const reference = await tapes.candidate(upstream)
    if (typeof native === 'string') {
      count(stats.bails, `hooked:${native}`)
      return reference
    }
    count(stats.hits, 'hooked:step')
    const report = (difference: Record<string, unknown>) =>
      recordDiff({ ...difference, collection: slug, lane: 'hooked-write' })
    const expected = canonical(reference)
    const actual = canonical(readTransformed(slug, native.text!))
    if (expected !== actual) {
      report({ kind: 'result', ...firstDifference(expected, actual) })
    }
    const session = sessionOf(req)
    const exactState = session
      ? await busyPoll(addon.fuseWriteMongoState!(lane.clientID, native.state, session.txn))
      : '!shadow:session'
    if (exactState !== native.stateText) {
      report({ kind: 'state', ...firstDifference(exactState, native.stateText ?? '') })
    }
    const unmatched = tapes.unmatched()
    if (Object.keys(unmatched).length > 0) {
      report({ kind: 'readings', unmatched })
    }
    return reference
  }

  return {
    demote: async (req) => {
      const id = req.transactionID
      const sessions = lane.view.sessions
      const session = sessions[id]
      if (!(session instanceof RustSession)) {
        return
      }
      delete sessions[id]
      await session.end(false)
      // db-mongodb `beginTransaction` under the same id
      const adapter = lane.view
      sessions[id] = adapter.connection.getClient().startSession()
      sessions[id].startTransaction(adapter.transactionOptions)
    },
    open,
    swap: async (req) => {
      const id = req.transactionID
      const sessions = lane.view.sessions
      const session = typeof id === 'string' ? sessions[id] : undefined
      if (!session || session instanceof RustSession || !session.transaction?.isStarting) {
        return false
      }
      // no statement ran in it: ending it sends nothing to the server
      delete sessions[id]
      await session.abortTransaction()
      await session.endSession()
      open(req, id)
      return true
    },

    create: (req, collection, data, upstream) => {
      const slug = collection.config.slug
      return step(
        req,
        slug,
        () => {
          const resolved = entity(lane, slug)
          if (typeof resolved === 'string') {
            return `mongo:${resolved}`
          }
          const { Model, VersionModel } = resolved
          const plan = statementsPlanOf(collection, req.payload)
          if (plan.json === undefined) {
            return `plan:${plan.reason}`
          }
          const planID = writePlanID(plan, plan.json)
          if (planID === undefined) {
            return 'prepare:addon'
          }
          let encoded: unknown
          try {
            encoded = encodeTree(data)
          } catch {
            return 'prepare:encode'
          }
          // db-mongodb `create`'s `createdAt`, the write transform's `updatedAt`, mongoose's `_id`,
          // with versions saveVersion's `now` and the version's `_id`
          const clock: number[] = []
          if (!data.createdAt) {
            clock.push(Date.now())
          }
          if (data.updatedAt === undefined) {
            clock.push(Date.now())
          }
          const documentID = new ObjectId()
          const ids: [string, string][] = [['document', documentID.toHexString()]]
          if (VersionModel) {
            clock.push(Date.now())
            ids.push(['version', new ObjectId().toHexString()])
          }
          const request = JSON.stringify({ clock, data: encoded, ids, op: 'create', st: true })
          return {
            id: documentID,
            op: lane.BSON.serialize({
              c: Model.collection.collectionName,
              op: 'create',
              p: request,
              ub: 'hooked',
              ...(VersionModel ? { vc: VersionModel.collection.collectionName } : {}),
              wp: planID,
            }),
          }
        },
        (id) => stateOf(slug, id),
        upstream,
      )
    },

    delete: async (req, collection, id, upstream) => {
      const slug = collection.config.slug
      const resolved = entity(lane, slug)
      const hexID = typeof id === 'string' && objectIDHex.test(id) ? id : undefined
      const template =
        typeof resolved === 'string' || hexID === undefined
          ? undefined
          : await byIDTemplate(lane, slug, resolved.Model)
      return step(
        req,
        slug,
        () => {
          if (typeof resolved === 'string') {
            return `mongo:${resolved}`
          }
          if (typeof template !== 'object' || hexID === undefined) {
            return typeof template === 'string' ? `mongo:${template}` : 'id'
          }
          const { Model, VersionModel } = resolved
          const preferences = req.payload.collections[preferencesCollectionSlug]
          const PreferencesModel = preferences
            ? getCollection({ adapter: lane.view, collectionSlug: preferencesCollectionSlug }).Model
            : undefined
          return {
            id,
            op: lane.BSON.serialize({
              c: Model.collection.collectionName,
              op: 'deleteByID',
              t: withID(template, hexID),
              ...(VersionModel ? { vc: VersionModel.collection.collectionName } : {}),
              ...(PreferencesModel ? { pc: PreferencesModel.collection.collectionName } : {}),
            }),
          }
        },
        (documentID) => stateOf(slug, new ObjectId(String(documentID))),
        upstream,
      )
    },

    update: async (req, collection, id, data, upstream) => {
      const slug = collection.config.slug
      const resolved = entity(lane, slug)
      const hexID = typeof id === 'string' && objectIDHex.test(id) ? id : undefined
      const template =
        typeof resolved === 'string' || hexID === undefined
          ? undefined
          : await byIDTemplate(lane, slug, resolved.Model)
      return step(
        req,
        slug,
        () => {
          if (typeof resolved === 'string') {
            return `mongo:${resolved}`
          }
          if (typeof template !== 'object' || hexID === undefined) {
            return typeof template === 'string' ? `mongo:${template}` : 'id'
          }
          const { Model, VersionModel } = resolved
          const plan = statementsPlanOf(collection, req.payload)
          if (plan.json === undefined) {
            return `plan:${plan.reason}`
          }
          const planID = writePlanID(plan, plan.json)
          if (planID === undefined) {
            return 'prepare:addon'
          }
          const timestamps = Model.schema.options.timestamps
          if (
            typeof timestamps === 'object' &&
            timestamps !== null &&
            'currentTime' in timestamps
          ) {
            return 'mongo:currentTime'
          }
          let encoded: unknown
          try {
            encoded = encodeTree(data)
          } catch {
            return 'prepare:encode'
          }
          // mongoose's `now` of the `findOneAndUpdate` (unused: `timestamps: false`), with
          // versions saveVersion's `now` and the version's `_id`
          if (timestamps) {
            Date.now()
          }
          const clock: number[] = []
          const ids: [string, string][] = []
          if (VersionModel) {
            clock.push(Date.now())
            ids.push(['version', new ObjectId().toHexString()])
          }
          const request = JSON.stringify({ clock, data: encoded, ids, op: 'update', st: true })
          return {
            id,
            op: lane.BSON.serialize({
              c: Model.collection.collectionName,
              op: 'updateByID',
              p: request,
              t: withID(template, hexID),
              ...(VersionModel ? { vc: VersionModel.collection.collectionName } : {}),
              wp: planID,
            }),
          }
        },
        (documentID) => stateOf(slug, new ObjectId(String(documentID))),
        upstream,
      )
    },
  }

  /** The shadow's reads of a document's state: the document and its versions. */
  function stateOf(slug: string, id: unknown) {
    const resolved = entity(lane, slug)
    const { Model, VersionModel } =
      typeof resolved === 'string'
        ? {
            Model: getCollection({ adapter: lane.view, collectionSlug: slug }).Model,
            VersionModel: undefined,
          }
        : resolved
    return documentState(lane, Model, VersionModel, id)
  }
}
