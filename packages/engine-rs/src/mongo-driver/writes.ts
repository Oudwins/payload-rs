/**
 * The write methods of the driver lane (MONGO_DRIVER_CONTRACT.md "Write methods"), for the
 * collections Payload itself writes at the database level: the jobs queue (`payload-jobs`:
 * `create`, `updateJobs`, `deleteMany`), the preferences (`payload-preferences`: `updateOne`,
 * the `upsert` of the preferences endpoint, and `deleteMany`) and the document locks
 * (`payload-locked-documents`: the `deleteMany` of `checkDocumentLockStatus`). Each is upstream's
 * db-mongodb method (packages/db-mongodb/src/<method>.ts) statement by statement, with upstream's
 * own query planning and transforms; only the mongoose statement's I/O moves: mongoose builds and
 * casts it exactly as its own `_findOneAndUpdate` / `_deleteMany` / `$save` would (the `Query` the
 * method builds, its casts and helpers; for an insert `new Model(data)`, `$validate()` and the
 * object `$__handleSave` inserts), the Rust client sends the command the Node driver would send for
 * it, and the result document comes back transformed by the lane's Rust read transform.
 *
 * A call stays on the mongoose lane (the method installed before, `fallback`), decided before the
 * method changes anything, when the collection is another one, the call runs in a transaction
 * (`req.transactionID`), a trace or the lane differential is on, mongoose or the model would apply
 * something the lane does not reproduce (mongooseBlocksLane, a replaced static or collection
 * method, user middleware, a write concern, schema `toObject` options), or the call takes a branch
 * the lane does not serve (updateJobs without `id` / `limit: 1`, `returning: false` updates, custom
 * ids). Inside a served call, a statement the lane cannot send (a cast error, an empty update,
 * options beyond the known ones) and a statement the server refused run as mongoose's own
 * statement (nothing was written), which produces upstream's result or error.
 */
import { createRequire } from 'node:module'

import { buildQuery } from '../../../db-mongodb/src/queries/buildQuery.js'
import { buildSortParam } from '../../../db-mongodb/src/queries/buildSortParam.js'
import { buildProjectionFromSelect } from '../../../db-mongodb/src/utilities/buildProjectionFromSelect.js'
import { getCollection } from '../../../db-mongodb/src/utilities/getEntity.js'
import { getSession } from '../../../db-mongodb/src/utilities/getSession.js'
import { handleError } from '../../../db-mongodb/src/utilities/handleError.js'
import { transform } from '../../../db-mongodb/src/utilities/transform.js'
import { isTracing } from '../shadow-mongo/trace.js'
import {
  type DriverLane,
  Fallback,
  fallbackTo,
  isPristineModel,
  laneStats,
  mongooseBlocksLane,
  planFor,
} from './lane.js'
import { verifyMode } from './verify.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- mirrors untyped upstream code */
type Any = any

export type WriteMethod = 'create' | 'deleteMany' | 'updateJobs' | 'updateOne'

export const writeMethods: readonly WriteMethod[] = [
  'create',
  'deleteMany',
  'updateJobs',
  'updateOne',
]

const jobsSlug = 'payload-jobs'
const preferencesSlug = 'payload-preferences'
const lockedDocumentsSlug = 'payload-locked-documents'

/** The collections each write method serves. */
const laneCollections: Record<WriteMethod, ReadonlySet<string>> = {
  create: new Set([jobsSlug]),
  // `PAYLOAD_MONGO_DRIVER_LOCKS=off` (a measurement switch): the document locks' on mongoose
  deleteMany: new Set(
    process.env.PAYLOAD_MONGO_DRIVER_LOCKS === 'off'
      ? [jobsSlug, preferencesSlug]
      : [jobsSlug, lockedDocumentsSlug, preferencesSlug],
  ),
  updateJobs: new Set([jobsSlug]),
  updateOne: new Set([preferencesSlug]),
}

/** `WriteResult` of crates/payload-mongo-driver `write`. */
const writeResult = { counts: 0, inserted: 2, value: 1 } as const

/** mongoose's own statics and collection methods the lane's statements stand in for. */
const writeStatics = ['create', 'deleteMany', 'findOneAndUpdate', 'insertMany', 'updateOne']
const writeCollectionMethods = ['deleteMany', 'findOneAndUpdate', 'insertMany', 'insertOne']
/** The query / document middleware of those statements: only mongoose's built-in ones run. */
const writeQueryOps = ['deleteMany', 'findOneAndUpdate']
const writeDocumentOps = ['save', 'validate', 'init']

let mongooseInternals:
  | {
      builtInMiddleware: symbol
      decorateUpdateWithVersionKey: (update: Any, options: Any, versionKey: Any) => void
      saveToObjectOptions: Any
      setDefaultsOnInsert: (...args: Any[]) => Any
    }
  | undefined

/** mongoose helpers its own statements call (the mongoose db-mongodb resolves). */
const internals = () => {
  if (!mongooseInternals) {
    const requireFromDbMongodb = createRequire(
      new URL('../../../db-mongodb/package.json', import.meta.url),
    )
    mongooseInternals = {
      builtInMiddleware: requireFromDbMongodb('mongoose/lib/schema/symbols.js').builtInMiddleware,
      decorateUpdateWithVersionKey: requireFromDbMongodb(
        'mongoose/lib/helpers/update/decorateUpdateWithVersionKey.js',
      ),
      // model.js `saveToObjectOptions`
      saveToObjectOptions: {
        ...requireFromDbMongodb('mongoose/lib/options.js').internalToObjectOptions,
        bson: true,
      },
      setDefaultsOnInsert: requireFromDbMongodb('mongoose/lib/helpers/setDefaultsOnInsert.js'),
    }
  }
  return mongooseInternals
}

const isBuiltInOnly = (kareem: Any, names: readonly string[]) => {
  if (kareem == null) {
    return true
  }
  const { builtInMiddleware } = internals()
  return names.every((name) =>
    [kareem._pres?.get(name), kareem._posts?.get(name)].every(
      (hooks) => !hooks || hooks.every((hook: Any) => hook?.fn?.[builtInMiddleware] === true),
    ),
  )
}

const writeModels = new WeakMap<object, { hooks: unknown; middleware: unknown }>()

/** Why the lane must not write through `Model`, or `undefined`. */
const writeModelReason = (lane: DriverLane, Model: Any): string | undefined => {
  if (!isPristineModel(lane, Model)) {
    return 'model not pristine'
  }
  const MongooseModel = lane.mongoose.Model
  for (const name of writeStatics) {
    if (Object.hasOwn(Model, name) || Model[name] !== MongooseModel[name]) {
      return 'model not pristine'
    }
  }
  const collection = Model.collection
  if (writeCollectionMethods.some((name) => Object.hasOwn(collection, name))) {
    return 'model not pristine'
  }
  const schemaOptions = Model.schema.options
  if (
    schemaOptions.writeConcern != null ||
    schemaOptions.toObject != null ||
    lane.mongoose.get?.('toObject') != null ||
    lane.mongoose.options?.writeConcern != null
  ) {
    return 'schema options'
  }
  // the Node driver sends the collection's write concern (the connection string's `w`, ...)
  const writeConcern = collection.collection?.writeConcern
  if (writeConcern && Object.values(writeConcern).some((value) => value !== undefined)) {
    return 'write concern'
  }
  if (Model.schema.childSchemas.some((child: Any) => child.schema.options.timestamps)) {
    // `applyTimestampsToChildren` would stamp their rows
    return 'child timestamps'
  }
  const middleware = Model.Query?.prototype?._queryMiddleware
  const hooks = Model.hooks
  const known = writeModels.get(Model)
  if (known && known.hooks === hooks && known.middleware === middleware) {
    return undefined
  }
  if (!isBuiltInOnly(middleware, writeQueryOps) || !isBuiltInOnly(hooks, writeDocumentOps)) {
    return 'middleware'
  }
  writeModels.set(Model, { hooks, middleware })
  return undefined
}

/** Why a call must run on the mongoose lane, decided before upstream's method changes anything. */
const blockedReason = (lane: DriverLane, method: WriteMethod, slug: string, args: Any) => {
  if (!lane.binding.write) {
    return 'no write binding'
  }
  if (isTracing()) {
    return 'trace'
  }
  if (verifyMode() !== 'off') {
    return 'verify'
  }
  if (args?.req?.transactionID) {
    return 'transaction'
  }
  const blocked = mongooseBlocksLane(lane, lane.mongoose)
  if (blocked) {
    return blocked
  }
  const adapter = lane.view
  if (!adapter.payload.collections[slug]) {
    return 'collection'
  }
  const { customIDType, Model } = getCollection({ adapter, collectionSlug: slug })
  switch (method) {
    case 'create':
      if (
        customIDType ||
        args.customID !== undefined ||
        (adapter.allowIDOnCreate && args.data?.id)
      ) {
        return 'custom id'
      }
      break
    case 'updateJobs':
      if (!args.id && args.limit !== 1) {
        return 'many'
      }
      if (args.id && args.returning === false) {
        return 'returning false'
      }
      break
    case 'updateOne':
      if (args.returning === false) {
        return 'returning false'
      }
      if (args.options && Object.keys(args.options).some((key) => key !== 'upsert')) {
        return 'options'
      }
      break
    default:
      break
  }
  return writeModelReason(lane, Model)
}

/**
 * The adapter method `method` with the lane in front of `fallback` (the method installed before);
 * the calls the lane does not serve reach `fallback` synchronously, in the same tick.
 */
export const createWriteMethod = ({
  fallback,
  lane: laneOf,
  method,
}: {
  fallback: (this: Any, args: Any) => Promise<Any>
  lane: (adapter: Any) => DriverLane | undefined
  method: WriteMethod
}) => {
  const implementation = implementations[method]
  const collections = laneCollections[method]
  const write = function (this: Any, args: Any) {
    const slug = method === 'updateJobs' ? jobsSlug : args?.collection
    if (!collections.has(slug)) {
      return fallback.call(this, args)
    }
    const lane = laneOf(this)
    const reason = lane ? blockedReason(lane, method, slug, args) : 'no driver client'
    if (reason) {
      fallbackTo(method, reason)
      return fallback.call(this, args)
    }
    laneStats.served[method] = (laneStats.served[method] ?? 0) + 1
    return implementation.call(lane!.view, lane!, args)
  }
  // upstream's `name` / `length`, as the adapter's own method has them
  Object.defineProperties(write, {
    name: { value: fallback.name },
    length: { value: fallback.length },
  })
  return write
}

// ------------------------------------------------------------------------------------------
// statements

/** The transform plan of `slug`'s documents, or `undefined` (JS transforms them). */
const collectionPlan = (lane: DriverLane, adapter: Any, collectionConfig: Any) => {
  try {
    return planFor(
      lane,
      'collection',
      collectionConfig,
      adapter.payload.config,
      () => collectionConfig.fields,
    )
  } catch (error) {
    if (error instanceof Fallback) {
      return undefined
    }
    throw error
  }
}

type Sent =
  /** The server refused the statement: nothing was written. */
  { refused: true } | { refused?: undefined; text: string }

/** One command on the Rust client; throws what the Node driver would for an unknown outcome. */
const send = async (
  lane: DriverLane,
  command: Record<string, unknown>,
  plan: number | undefined,
  result: (typeof writeResult)[keyof typeof writeResult],
  adapter: Any,
): Promise<Sent> => {
  const text = await lane.binding.write!(
    lane.clientID,
    null,
    lane.BSON.serialize(command, { ignoreUndefined: false }),
    plan ?? null,
    result,
    Boolean(adapter.allowAdditionalKeys),
  )
  const first = text.charCodeAt(0)
  if (first === 33 /* ! */) {
    const error = JSON.parse(text.slice(1))
    if (error.unsent || (error.code !== undefined && error.code !== null)) {
      return { refused: true }
    }
    throw new Error(error.message)
  }
  if (first === 63 /* ? */) {
    // the write happened; the Node driver throws its write concern error
    throw new lane.mongoose.mongo.MongoWriteConcernError(
      lane.BSON.EJSON.parse(text.slice(1), { relaxed: true }),
    )
  }
  return { text }
}

/** A result document: the Rust transform's JSON, or (`#hex`) the stored BSON for upstream's. */
const documentOf = (lane: DriverLane, text: string) =>
  text.charCodeAt(0) === 35 /* # */
    ? { doc: lane.BSON.deserialize(Buffer.from(text.slice(1), 'hex')), isTransformed: false }
    : { doc: JSON.parse(text), isTransformed: true }

const findOneAndUpdateKeys = new Set(['projection', 'returnDocument', 'session', 'sort', 'upsert'])

/**
 * `Model.findOneAndUpdate(query, update, options)` (lean): mongoose's `_findOneAndUpdate` up to
 * its collection call, then the Node driver's `findAndModify`. `doc` is `null` or the document,
 * `isTransformed` when the Rust read transform already ran on it.
 */
const findOneAndUpdate = async (
  lane: DriverLane,
  adapter: Any,
  Model: Any,
  plan: number | undefined,
  query: Any,
  update: Any,
  options: Any,
) => {
  const viaMongoose = async (reason: string) => {
    fallbackTo('findOneAndUpdate', reason)
    return { doc: await Model.findOneAndUpdate(query, update, options), isTransformed: false }
  }
  const mq = Model.findOneAndUpdate(query, update, options)
  mq._applyTranslateAliases()
  mq._castConditions()
  if (mq.error() != null) {
    return viaMongoose('cast error')
  }
  if (mq.options.requireFilter || mq.options.arrayFilters) {
    return viaMongoose('options')
  }
  const execOptions = mq._optionsForExec(Model)
  if (
    Object.keys(execOptions).some((key) => !findOneAndUpdateKeys.has(key)) ||
    execOptions.session != null ||
    execOptions.returnDocument !== 'after' ||
    mq._mongooseOptions.runValidators ||
    Model.base.options.runValidators
  ) {
    return viaMongoose('options')
  }
  const { decorateUpdateWithVersionKey, setDefaultsOnInsert } = internals()
  let cast = mq._castUpdate(mq._update)
  decorateUpdateWithVersionKey(cast, execOptions, mq.schema.options.versionKey)
  cast = setDefaultsOnInsert(
    mq._conditions,
    Model.schema,
    cast,
    execOptions,
    mq._mongooseOptions,
    mq,
  )
  if (!cast || cast instanceof Error || Object.keys(cast).length === 0) {
    return viaMongoose('update')
  }
  if (cast.$set && Object.keys(cast.$set).length === 0) {
    delete cast.$set
  }
  if (typeof cast.toBSON === 'function') {
    cast = cast.toBSON()
  }
  // the Node driver's FindOneAndUpdateOperation (its key order: the command name comes first)
  /* oxlint-disable perfectionist/sort-objects */
  const command: Record<string, unknown> = {
    findAndModify: Model.collection.collectionName,
    query: mq._conditions,
    remove: false,
    new: true,
    upsert: execOptions.upsert === true,
  }
  /* oxlint-enable perfectionist/sort-objects */
  if (execOptions.sort && Object.keys(execOptions.sort).length > 0) {
    command.sort = execOptions.sort
  }
  if (execOptions.projection) {
    command.fields = execOptions.projection
  }
  command.update = cast
  const sent = await send(lane, command, plan, writeResult.value, adapter)
  if (sent.refused) {
    return viaMongoose('refused')
  }
  return sent.text === 'null' ? { doc: null, isTransformed: true } : documentOf(lane, sent.text)
}

// ------------------------------------------------------------------------------------------
// methods (`this`: the adapter view)

/** db-mongodb `create`. */
async function create(
  this: Any,
  lane: DriverLane,
  { collection: collectionSlug, data, req, returning }: Any,
) {
  const { collectionConfig, Model } = getCollection({ adapter: this, collectionSlug })

  let doc

  if (!data.createdAt) {
    data.createdAt = new Date().toISOString()
  }

  transform({
    adapter: this,
    data,
    fields: collectionConfig.fields,
    operation: 'write',
  })

  const options = {
    session: await getSession(this, req),
    // Timestamps are manually added by the write transform
    timestamps: false,
  }

  let text: string | undefined
  try {
    // `Model.create([data], options)`: `new Model(data)`, `$save` (validation, then the insert of
    // the object `$__handleSave` serializes)
    doc = new Model(data)
    let isValid = true
    try {
      await doc.$validate()
    } catch {
      isValid = false
    }
    const { saveToObjectOptions } = internals()
    const obj = isValid
      ? doc.$__hasOnlyPrimitiveValues()
        ? doc.$__toObjectShallow()
        : doc.toObject(saveToObjectOptions)
      : undefined
    if (obj?._id === undefined) {
      // mongoose's ValidationError (or its missing-_id error): its own statement reports it
      fallbackTo('create', 'invalid')
      ;[doc] = await Model.create([data], options)
    } else {
      doc.$__version(true, obj)
      const sent = await send(
        lane,
        /* oxlint-disable-next-line perfectionist/sort-objects -- the command name comes first */
        { insert: Model.collection.collectionName, documents: [obj], ordered: true },
        returning === false ? undefined : collectionPlan(lane, this, collectionConfig),
        writeResult.inserted,
        this,
      )
      if (sent.refused) {
        fallbackTo('create', 'refused')
        ;[doc] = await Model.create([data], options)
      } else {
        text = sent.text
      }
    }
  } catch (error) {
    handleError({ collection: collectionSlug, error, req })
  }
  if (returning === false) {
    return null
  }

  if (text !== undefined && text.charCodeAt(0) !== 35 /* # */) {
    return JSON.parse(text)
  }

  doc = doc.toObject()

  transform({
    adapter: this,
    data: doc,
    fields: collectionConfig.fields,
    operation: 'read',
  })

  return doc
}

/** db-mongodb `deleteMany`. */
async function deleteMany(
  this: Any,
  lane: DriverLane,
  { collection: collectionSlug, req, where }: Any,
) {
  const { collectionConfig, Model } = getCollection({ adapter: this, collectionSlug })

  const query = await buildQuery({
    adapter: this,
    collectionSlug,
    fields: collectionConfig.flattenedFields,
    where,
  })

  const options = {
    session: await getSession(this, req),
  }

  // `Model.deleteMany(query, options)`: mongoose's `_deleteMany`, then the Node driver's `delete`
  const mq: Any = Model.deleteMany(query, options)
  mq._applyTranslateAliases()
  mq._castConditions()
  const execOptions = mq._optionsForExec()
  if (
    mq.error() != null ||
    mq.options.requireFilter ||
    Object.keys(execOptions).some((key) => key !== 'session') ||
    execOptions.session != null
  ) {
    fallbackTo('deleteMany', 'statement')
    await Model.deleteMany(query, options)
    return
  }
  const sent = await send(
    lane,
    /* oxlint-disable perfectionist/sort-objects -- the Node driver's key order */
    {
      delete: Model.collection.collectionName,
      deletes: [{ q: mq._conditions, limit: 0 }],
      ordered: true,
    },
    /* oxlint-enable perfectionist/sort-objects */
    undefined,
    writeResult.counts,
    this,
  )
  if (sent.refused) {
    fallbackTo('deleteMany', 'refused')
    await Model.deleteMany(query, options)
  }
}

/** db-mongodb `updateJobs`, for its `findOneAndUpdate` branches (`id`, `limit: 1`: the only calls served). */
async function updateJobs(
  this: Any,
  lane: DriverLane,
  { id, data, req, returning, sort: sortArg, where: whereArg }: Any,
) {
  if (!data?.log?.length && !(data.log && typeof data.log === 'object' && '$push' in data.log)) {
    delete data.log
  }

  const where = id ? { id: { equals: id } } : whereArg

  const { collectionConfig, Model } = getCollection({
    adapter: this,
    collectionSlug: jobsSlug,
  })

  const sort: Record<string, unknown> | undefined = buildSortParam({
    adapter: this,
    config: this.payload.config,
    fields: collectionConfig.flattenedFields,
    sort: sortArg || collectionConfig.defaultSort,
    timestamps: true,
  })

  const query = await buildQuery({
    adapter: this,
    collectionSlug: collectionConfig.slug,
    fields: collectionConfig.flattenedFields,
    where,
  })

  let updateData: Any = data

  const $inc: Record<string, number> = {}
  const $push: Record<string, Any> = {}
  const $addToSet: Record<string, Any> = {}
  const $pull: Record<string, Any> = {}

  transform({
    $addToSet,
    $inc,
    $pull,
    $push,
    adapter: this,
    data,
    fields: collectionConfig.fields,
    operation: 'write',
  })

  const updateOps: Any = {}

  if (Object.keys($inc).length) {
    updateOps.$inc = $inc
  }
  if (Object.keys($push).length) {
    updateOps.$push = $push
  }
  if (Object.keys($addToSet).length) {
    updateOps.$addToSet = $addToSet
  }
  if (Object.keys($pull).length) {
    updateOps.$pull = $pull
  }
  if (Object.keys(updateOps).length) {
    updateOps.$set = updateData
    updateData = updateOps
  }

  const baseOptions = {
    session: await getSession(this, req),
    // Timestamps are manually added by the write transform
    timestamps: false,
  }

  const findOptions: Any = {
    ...baseOptions,
    lean: true,
    returnDocument: 'after',
  }

  const plan = collectionPlan(lane, this, collectionConfig)
  let result: Any[] = []
  let isTransformed = false

  try {
    // (`id` with `returning: false` and the many-documents branches stay on the mongoose lane)
    const updated = id
      ? await findOneAndUpdate(lane, this, Model, plan, query, updateData, findOptions)
      : await findOneAndUpdate(lane, this, Model, plan, query, updateData, {
          ...findOptions,
          projection: returning === false ? { _id: 1 } : undefined,
          sort,
        })
    if (!id && returning === false) {
      return null
    }
    result = updated.doc ? [updated.doc] : []
    isTransformed = updated.isTransformed
  } catch (error) {
    handleError({ collection: collectionConfig.slug, error, req })
  }

  if (!isTransformed) {
    transform({
      adapter: this,
      data: result,
      fields: collectionConfig.fields,
      operation: 'read',
    })
  }

  return result
}

/** db-mongodb `updateOne` (its `findOneAndUpdate` branch; `upsert` calls it). */
async function updateOne(
  this: Any,
  lane: DriverLane,
  {
    id,
    collection: collectionSlug,
    data,
    locale,
    options: optionsArgs = {},
    req,
    select,
    where: whereArg = {},
  }: Any,
) {
  const { collectionConfig, Model } = getCollection({ adapter: this, collectionSlug })
  const where = id ? { id: { equals: id } } : whereArg
  const fields = collectionConfig.fields

  const query = await buildQuery({
    adapter: this,
    collectionSlug,
    fields: collectionConfig.flattenedFields,
    locale,
    where,
  })

  let result: Any

  let updateData: Any = data

  const $inc: Record<string, number> = {}
  const $push: Record<string, Any> = {}
  const $addToSet: Record<string, Any> = {}
  const $pull: Record<string, Any> = {}

  transform({
    $addToSet,
    $inc,
    $pull,
    $push,
    adapter: this,
    data,
    fields,
    operation: 'write',
  })

  const updateOps: Any = {}

  if (Object.keys($inc).length) {
    updateOps.$inc = $inc
  }
  if (Object.keys($push).length) {
    updateOps.$push = $push
  }
  if (Object.keys($addToSet).length) {
    updateOps.$addToSet = $addToSet
  }
  if (Object.keys($pull).length) {
    updateOps.$pull = $pull
  }
  if (Object.keys(updateOps).length) {
    updateOps.$set = updateData
    updateData = updateOps
  }

  const baseOptions = {
    ...optionsArgs,
    session: await getSession(this, req),
    // Timestamps are manually added by the write transform
    timestamps: false,
  }

  const findOptions: Any = {
    ...baseOptions,
    lean: true,
    projection: buildProjectionFromSelect({
      adapter: this,
      fields: collectionConfig.flattenedFields,
      select,
    }),
    returnDocument: 'after',
  }

  let isTransformed = false
  try {
    // (`returning: false` stays on the mongoose lane)
    const updated = await findOneAndUpdate(
      lane,
      this,
      Model,
      collectionPlan(lane, this, collectionConfig),
      query,
      updateData,
      findOptions,
    )
    result = updated.doc
    isTransformed = updated.isTransformed
  } catch (error) {
    handleError({ collection: collectionSlug, error, req })
  }

  if (!result) {
    return null
  }

  if (!isTransformed) {
    transform({ adapter: this, data: result, fields, operation: 'read' })
  }

  return result
}

const implementations: Record<
  WriteMethod,
  (this: Any, lane: DriverLane, args: Any) => Promise<Any>
> = { create, deleteMany, updateJobs, updateOne }
