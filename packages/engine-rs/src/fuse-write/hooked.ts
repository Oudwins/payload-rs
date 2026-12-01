/**
 * The hooked write lane (FUSED_WRITES.md section 16): `create` and `updateByID` of a collection
 * whose write path holds user hooks. The operation runs here as upstream's code
 * (collections/operations/create.ts, updateByID.ts, utilities/update.ts) statement by statement,
 * for the configurations the lane serves (hookedPlan.ts: no auth, upload, localization, drafts,
 * trash, custom IDs or joins), so every hook runs where upstream runs it, with upstream's
 * arguments, on the live objects. What changes is the transaction and the database step:
 *
 * - the operation's transaction is a Rust-owned one (D4, hookedMongo.ts), registered as the
 *   `payload.db.sessions` entry of `req.transactionID`: Payload's own reads inside the operation
 *   (population, validators) run in it on the driver lane, its commit and rollback are upstream's
 *   (`commitTransaction` / `killTransaction`). User functions that run while it is open cannot
 *   reach `req` (hookedPlan.ts), so no user code shares it. `beforeOperation` hooks that could
 *   run in upstream's mongoose transaction (`initTransaction`), which is swapped for a Rust-owned
 *   one afterwards when they sent nothing in it;
 * - the database step (`payload.db.create` / `updateOne` and `saveVersion`) runs as upstream's
 *   adapter calls inside the Rust-owned transaction.
 *
 * Nothing runs here unless the lane serves the call (`undefined`: the exact lane runs it whole).
 * After the `beforeOperation` hooks ran, arguments the lane does not serve continue on the exact
 * lane after them (`continueExact`, the core write operations' `afterBeforeOperation`), in the
 * operation's transaction, which the lane then commits.
 *
 * `PAYLOAD_RS_FUSE_HOOKED_WRITES=off` (and `PAYLOAD_RS_FUSE_WRITES=off`) turns the lane off.
 */
import { randomUUID } from 'node:crypto'

import { executeAccess } from '../../../payload/src/auth/executeAccess.js'
import { hasWhereAccessResult } from '../../../payload/src/auth/types.js'
import { buildAfterOperation } from '../../../payload/src/collections/operations/utilities/buildAfterOperation.js'
import { buildBeforeOperation } from '../../../payload/src/collections/operations/utilities/buildBeforeOperation.js'
import { combineQueries } from '../../../payload/src/database/combineQueries.js'
import { APIError, Forbidden, NotFound } from '../../../payload/src/errors/index.js'
import {
  afterChange as coreAfterChange,
  upstreamAfterChange,
} from '../../../payload/src/fields/hooks/afterChange/index.js'
import { beforeChange as coreBeforeChange } from '../../../payload/src/fields/hooks/beforeChange/index.js'
import {
  beforeValidate as coreBeforeValidate,
  upstreamBeforeValidate,
} from '../../../payload/src/fields/hooks/beforeValidate/index.js'
import { deleteUserPreferences } from '../../../payload/src/preferences/deleteUserPreferences.js'
import { deleteAssociatedFiles } from '../../../payload/src/uploads/deleteAssociatedFiles.js'
import { generateFileData } from '../../../payload/src/uploads/generateFileData.js'
import { unlinkTempFiles } from '../../../payload/src/uploads/unlinkTempFiles.js'
import { uploadFiles } from '../../../payload/src/uploads/uploadFiles.js'
import { appendNonTrashedFilter } from '../../../payload/src/utilities/appendNonTrashedFilter.js'
import { assertNoValidationWrite } from '../../../payload/src/utilities/assertNoValidationWrite.js'
import { callUserFunction } from '../../../payload/src/utilities/callUserFunction.js'
import { checkDocumentLockStatus } from '../../../payload/src/utilities/checkDocumentLockStatus.js'
import { commitTransaction } from '../../../payload/src/utilities/commitTransaction.js'
import { httpStatus } from '../../../payload/src/utilities/httpStatus.js'
import { initTransaction } from '../../../payload/src/utilities/initTransaction.js'
import { killTransaction } from '../../../payload/src/utilities/killTransaction.js'
import { resolveSelect } from '../../../payload/src/utilities/resolveSelect.js'
import { sanitizeInternalFields } from '../../../payload/src/utilities/sanitizeInternalFields.js'
import { sanitizeSelect } from '../../../payload/src/utilities/sanitizeSelect.js'
import { skipCompilation } from '../../../payload/src/utilities/skipCompilation.js'
import { validateAllLocalesPublicationFlags } from '../../../payload/src/versions/allLocalesPublicationStatus.js'
import { deleteCollectionVersions } from '../../../payload/src/versions/deleteCollectionVersions.js'
import { getLatestCollectionVersion } from '../../../payload/src/versions/getLatestCollectionVersion.js'
import { saveVersion } from '../../../payload/src/versions/saveVersion.js'
import { hookedAfterRead } from '../fuse/hookedAfterRead.js'
import { isAcceptedRequest } from '../fuse/index.js'
import { hasDataProperties, isPlainObject } from '../fuse/inert.js'
import { beforeChange as generatedBeforeChange } from '../runtime/beforeChange/generated/index.js'
import { deepCopyObjectSimple } from '../runtime/deepCopy.js'
import { getHookedWritePlan } from './hookedPlan.js'
import { getWritePlan } from './plan.js'
import { count, stats } from './stats.js'
import { getFusedWriteTarget, type HookedTarget } from './targets.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

type Name = 'create' | 'deleteByID' | 'updateByID'

/** The exact lane after the `beforeOperation` hooks, on the arguments they returned. */
type ContinueExact = (args: Any) => Promise<Any>

const isOff =
  process.env.PAYLOAD_RS_FUSE_HOOKED_WRITES === 'off' ||
  process.env.PAYLOAD_RS_FUSE_WRITES === 'off'

/**
 * The field traversals: upstream's own `beforeValidate` and `afterChange`, and upstream's
 * `beforeChange` on the generated traversal with the validation merge elision
 * (runtime/beforeChange/generated). The hooks are JS functions here, so the traversals run in JS
 * without the core runtime's entries and crossings (measured cheaper). The same code as the TS
 * engine's, so the same calls, arguments and ticks. `PAYLOAD_RS_FUSE_HOOKED_TRAVERSALS=core`: the
 * core runtime's (payload's dispatch), as before (measurement).
 */
const isCoreTraversals = process.env.PAYLOAD_RS_FUSE_HOOKED_TRAVERSALS === 'core'
const beforeValidate = isCoreTraversals ? coreBeforeValidate : upstreamBeforeValidate
const beforeChange = isCoreTraversals ? coreBeforeChange : generatedBeforeChange
const afterChange = isCoreTraversals ? coreAfterChange : upstreamAfterChange

/** Argument keys the lane serves (all must be data properties). */
const argKeys: Record<Name, string[]> = {
  create: [
    'collection',
    'data',
    'depth',
    'disableVerificationEmail',
    'draft',
    'overrideAccess',
    'overwriteExistingFiles',
    'populate',
    'req',
    'select',
    'showHiddenFields',
  ],
  deleteByID: [
    'collection',
    'depth',
    'id',
    'overrideAccess',
    'overrideLock',
    'populate',
    'req',
    'select',
    'showHiddenFields',
  ],
  updateByID: [
    'collection',
    'data',
    'depth',
    'draft',
    'id',
    'overrideAccess',
    'overrideLock',
    'overwriteExistingFiles',
    // the Local API's (unread: the operation reads `req.payload`)
    'payload',
    'populate',
    'req',
    'select',
    'showHiddenFields',
  ],
}

/** Other argument keys the lane serves with these values (upstream's defaults). */
const defaultArgs: Record<string, unknown[]> = {
  autosave: [false],
  disableTransaction: [false],
  duplicateFromID: [null],
  trash: [false],
  unpublishAllLocales: [false],
}

const guard = (reason: string) => {
  count(stats.guards, `hooked:${reason}`)
  return undefined
}

/** Every key of `args` is one the lane serves, or `undefined` / upstream's default. */
const hasServedKeys = (name: Name, args: Any) => {
  const keys = Object.keys(args)
  if (!hasDataProperties(args, keys)) {
    return false
  }
  const served = argKeys[name]
  for (const key of keys) {
    const value = args[key]
    if (value !== undefined && !served.includes(key) && !defaultArgs[key]?.includes(value)) {
      return false
    }
  }
  return true
}

/** Why the lane does not serve these arguments of `name` (`undefined`: it does). */
const refusal = (name: Name, args: Any) => {
  if (!isPlainObject(args) || !hasServedKeys(name, args)) {
    return 'args'
  }
  const { collection, data } = args
  const req: Any = args.req
  if (typeof collection !== 'object' || collection === null || !isAcceptedRequest(req)) {
    return 'args:req'
  }
  if (name !== 'deleteByID' && !isPlainObject(data)) {
    return 'data'
  }
  if (req.file !== undefined) {
    return 'file'
  }
  return undefined
}

/**
 * The lane's promise of `name`, or `undefined` (nothing ran: the exact lane runs the call). Called
 * after the fused lane returned `undefined`.
 */
export const hookedWrite = (name: string, args: Any, continueExact: ContinueExact) => {
  if (isOff || (name !== 'create' && name !== 'updateByID' && name !== 'deleteByID')) {
    return undefined
  }
  const collection: Any = isPlainObject(args) ? args.collection : undefined
  if (typeof collection !== 'object' || collection === null) {
    return undefined
  }
  const req: Any = args.req
  const payload = req?.payload
  if (typeof payload !== 'object' || payload === null) {
    return undefined
  }
  // the fused lane's collections are its own (it hands a call it does not serve to the exact
  // lane, in the write lane-shadow as its reference)
  if (getWritePlan(collection, payload).eligible) {
    return undefined
  }
  const plan = getHookedWritePlan(collection, payload, planOperation(name))
  if (!plan.eligible) {
    if (plan.reason !== 'hooks:none') {
      count(stats.ineligible, `hooked:${plan.reason}`)
    }
    return undefined
  }
  if (req.transactionID) {
    return guard('transaction')
  }
  const refused = refusal(name, args)
  if (refused) {
    return guard(refused)
  }
  const target = getFusedWriteTarget(payload.db)
  if (typeof target === 'string') {
    return guard(target)
  }
  return run(name, args, target.hooked, plan.isBeforeOperationBlind, continueExact)
}

/**
 * The operation in the lane's transaction: `beforeOperation`, then the operation's rest here, or on
 * the exact lane when the lane does not serve the arguments the hooks returned.
 */
const run = async (
  name: Name,
  incomingArgs: Any,
  target: HookedTarget,
  isBeforeOperationBlind: boolean,
  continueExact: ContinueExact,
) => {
  const req = incomingArgs.req
  assertNoValidationWrite(req)
  let args = incomingArgs
  try {
    if (isBeforeOperationBlind) {
      target.open(req, randomUUID())
    } else {
      await initTransaction(req)
    }
    // beforeOperation - Collection
    args = await buildBeforeOperation({
      args,
      collection: args.collection.config,
      operation: name === 'create' ? 'create' : name === 'updateByID' ? 'update' : 'delete',
      overrideAccess: args.overrideAccess!,
    })
  } catch (error) {
    await killTransaction(req)
    throw error
  }
  const refused = refusal(name, args) ?? (args.req !== req ? 'args:req' : undefined)
  if (
    refused !== undefined ||
    (!isBeforeOperationBlind && !(await swapped(target, req))) ||
    !getHookedWritePlan(args.collection, req.payload, planOperation(name)).eligible
  ) {
    count(stats.bails, `hooked:${refused ?? 'beforeOperation'}`)
    return inTransaction(req, () => continueExact(args))
  }
  count(stats.hits, `${name}:hooked`)
  return inTransaction(req, () =>
    name === 'create' ? create(args) : name === 'updateByID' ? updateByID(args) : deleteByID(args),
  )
}

const planOperation = (name: Name) => (name === 'deleteByID' ? 'delete' : 'write')

/**
 * The backend of `req`'s database step (hookedMongo.ts); upstream's steps when the adapter no
 * longer has one.
 */
const target = (req: Any): Pick<HookedTarget, 'create' | 'delete' | 'demote' | 'update'> => {
  const found = getFusedWriteTarget(req.payload.db)
  return typeof found === 'string' ? upstreamSteps : found.hooked
}

const upstreamSteps: Pick<HookedTarget, 'create' | 'delete' | 'demote' | 'update'> = {
  create: (_req, _collection, _data, upstream) => upstream(),
  delete: (_req, _collection, _id, upstream) => upstream(),
  demote: () => Promise.resolve(),
  update: (_req, _collection, _id, _data, upstream) => upstream(),
}

/**
 * Before the database step: when a document's rich text references a collection whose read path
 * could reach `req` (hookedPlan.ts `richTextReach`), its population could share the transaction,
 * so the transaction becomes upstream's mongoose one (nothing was written in it yet) for the rest
 * of the operation.
 */
const demoteForRichText = async (
  req: Any,
  collection: Any,
  docs: Any[],
  operation: 'delete' | 'write' = 'write',
) => {
  const plan = getHookedWritePlan(collection, req.payload, operation)
  if (!plan.eligible || !plan.hasRichText) {
    return
  }
  const fields = collection.config.fields
  if (docs.some((doc) => referencesOthers(fields, doc, plan.richTextReach))) {
    count(stats.bails, 'hooked:richText:references')
    await target(req).demote(req)
  }
}

/** Whether the rich text of `value` (a document or row of `fields`) references outside `reach`. */
const referencesOthers = (fields: Any[], value: Any, reach: Set<string>): boolean => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  for (const field of fields) {
    if (field.type === 'tabs') {
      for (const tab of field.tabs) {
        if (referencesOthers(tab.fields, tab.name ? value[tab.name] : value, reach)) {
          return true
        }
      }
      continue
    }
    if (!field.name) {
      if (Array.isArray(field.fields) && referencesOthers(field.fields, value, reach)) {
        return true
      }
      continue
    }
    const item = value[field.name]
    if (field.type === 'richText') {
      if (nodeReferencesOthers(item, reach)) {
        return true
      }
    } else if (field.type === 'group' || field.type === 'tab') {
      if (referencesOthers(field.fields, item, reach)) {
        return true
      }
    } else if (field.type === 'array' && Array.isArray(item)) {
      if (item.some((row) => referencesOthers(field.fields, row, reach))) {
        return true
      }
    } else if (field.type === 'blocks' && Array.isArray(item)) {
      for (const row of item) {
        const block = field.blocks?.find((candidate: Any) => candidate.slug === row?.blockType)
        if (!block || referencesOthers(block.fields, row, reach)) {
          return true
        }
      }
    }
  }
  return false
}

/** A rich text value's nodes: any `relationTo` outside `reach`, or a block node (its fields). */
const nodeReferencesOthers = (value: unknown, reach: Set<string>): boolean => {
  if (Array.isArray(value)) {
    return value.some((item) => nodeReferencesOthers(item, reach))
  }
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const node: Any = value
  if ('blockType' in node) {
    return true
  }
  if ('relationTo' in node) {
    const slugs = Array.isArray(node.relationTo) ? node.relationTo : [node.relationTo]
    if (!slugs.every((slug: unknown) => typeof slug === 'string' && reach.has(slug))) {
      return true
    }
  }
  return Object.values(node).some((item) => nodeReferencesOthers(item, reach))
}

/** Whether upstream's transaction of `req` became a Rust-owned one (the hooks sent nothing in it). */
const swapped = async (target: HookedTarget, req: Any) => {
  try {
    return await target.swap(req)
  } catch {
    return false
  }
}

/**
 * `run()` in the transaction of `req`, then upstream's commit (the operation's `shouldCommit`), or
 * on a rejection its rollback (which the operation's own `catch` has done already).
 */
const inTransaction = async (req: Any, operation: () => Promise<Any>) => {
  let result: Any
  try {
    result = await operation()
  } catch (error) {
    await killTransaction(req)
    throw error
  }
  try {
    await commitTransaction(req)
  } catch (error) {
    await killTransaction(req)
    throw error
  }
  return result
}

/** `createOperation` after its `beforeOperation` hooks (collections/operations/create.ts). */
const create = async (args: Any) => {
  try {
    const {
      collection: { config: collectionConfig },
      collection,
      depth,
      draft = false,
      overrideAccess,
      overwriteExistingFiles = false,
      populate,
      req: {
        fallbackLocale,
        locale,
        payload,
        payload: { config },
      },
      req,
      select: incomingSelect,
      showHiddenFields,
    } = args

    let { data } = args

    // Access
    if (!overrideAccess) {
      await executeAccess(
        { slug: collectionConfig.slug, data, req },
        collectionConfig.access.create,
      )
    }

    // Generate data for all files and sizes (none: not an upload collection)
    const { data: newFileData, files: filesToUpload } = await generateFileData({
      collection,
      config,
      data,
      draft: false,
      externalUploadSource: undefined,
      isDuplicating: false,
      operation: 'create',
      originalDoc: {},
      overwriteExistingFiles,
      req,
      throwOnMissingFile: collection.config.upload.filesRequiredOnCreate !== false,
    })

    data = newFileData

    // beforeValidate - Fields (no localized status: the publication hook docs are `{}`)
    const duplicatedFromDoc = {}
    data = await beforeValidate({
      collection: collectionConfig,
      context: req.context,
      data,
      doc: duplicatedFromDoc,
      docForHooks: duplicatedFromDoc,
      global: null,
      onFieldAccess: () => {},
      operation: 'create',
      overrideAccess: overrideAccess!,
      req,
    })

    // beforeValidate - Collections
    if (collectionConfig.hooks.beforeValidate?.length) {
      for (const hook of collectionConfig.hooks.beforeValidate) {
        data =
          (await callUserFunction(
            hook,
            undefined,
            [
              {
                collection: collectionConfig,
                context: req.context,
                data,
                operation: 'create',
                originalDoc: duplicatedFromDoc,
                req,
                skipCompilation,
              },
            ],
            'hook',
          )) || data
      }
    }

    // beforeChange - Collection
    if (collectionConfig.hooks?.beforeChange?.length) {
      for (const hook of collectionConfig.hooks.beforeChange) {
        data =
          (await callUserFunction(
            hook,
            undefined,
            [
              {
                collection: collectionConfig,
                context: req.context,
                data,
                operation: 'create',
                originalDoc: duplicatedFromDoc,
                req,
                skipCompilation,
              },
            ],
            'hook',
          )) || data
      }
    }

    // beforeChange - Fields (`!statusFieldAccess`: no `_status` field reported access)
    const dataWithLocales = await beforeChange({
      collection: collectionConfig,
      context: req.context,
      data,
      doc: duplicatedFromDoc,
      docWithLocales: { _status: {} },
      global: null,
      onDataProcessed: () => {},
      operation: 'create',
      overrideAccess,
      req,
      skipValidation: false,
    })

    const select = sanitizeSelect({
      fields: collectionConfig.flattenedFields,
      select: resolveSelect({
        config: collectionConfig.select,
        operation: 'create',
        req,
        select: incomingSelect,
      }),
    })

    // Write files to local storage (none), Create
    if (!collectionConfig.upload.disableLocalStorage) {
      await uploadFiles(payload, filesToUpload, req)
    }
    await demoteForRichText(req, collection, [dataWithLocales])

    // (with the Create version below: one native step in the transaction, hookedMongo.ts)
    const doc = await target(req).create(req, collection, dataWithLocales, async () => {
      const created = await payload.db.create({
        collection: collectionConfig.slug,
        data: dataWithLocales,
        req,
      })

      // Create version
      if (collectionConfig.versions) {
        await saveVersion({
          id: created.id,
          autosave: false,
          collection: collectionConfig,
          docWithLocales: sanitizeInternalFields(created),
          operation: 'create',
          payload,
          req,
          returning: false,
          skipMaxVersions: hasGeneratedID(payload, collection),
        })
      }
      return created
    })

    const resultWithLocales = sanitizeInternalFields(doc)

    // afterRead - Fields
    let result = await hookedAfterRead({
      collection: collectionConfig,
      context: req.context,
      depth: depth!,
      doc: resultWithLocales,
      draft,
      fallbackLocale: fallbackLocale!,
      global: null,
      locale: locale!,
      overrideAccess: overrideAccess!,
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
                req,
                skipCompilation,
              },
            ],
            'hook',
          )) || result
      }
    }

    // afterChange - Fields
    result = await afterChange({
      collection: collectionConfig,
      context: req.context,
      data,
      doc: result,
      global: null,
      operation: 'create',
      previousDoc: {},
      req,
    })

    // afterChange - Collection
    if (collectionConfig.hooks?.afterChange?.length) {
      for (const hook of collectionConfig.hooks.afterChange) {
        result =
          (await callUserFunction(
            hook,
            undefined,
            [
              {
                collection: collectionConfig,
                context: req.context,
                data,
                doc: result,
                operation: 'create',
                overrideAccess,
                previousDoc: {},
                req: args.req,
                select,
                skipCompilation,
              },
            ],
            'hook',
          )) || result
      }
    }

    // afterOperation - Collection
    result = await buildAfterOperation({
      args,
      collection: collectionConfig,
      operation: 'create',
      overrideAccess: args.overrideAccess!,
      result,
    })

    await unlinkTempFiles({ collectionConfig, config, req }).catch((unlinkError) => {
      req.payload.logger.error({ err: unlinkError, msg: 'Failed to remove temp file' })
    })

    return result
  } catch (error: unknown) {
    await unlinkTempFiles({
      collectionConfig: args.collection.config,
      config: args.req.payload.config,
      req: args.req,
    }).catch((unlinkError) => {
      args.req.payload.logger.error({ err: unlinkError, msg: 'Failed to remove temp file' })
    })
    await killTransaction(args.req)
    throw error
  }
}

/**
 * The adapter generated the new document's id (ops-write host `hasGeneratedMongoID`, owner
 * decision 2026-11-24: `enforceMaxVersions` is skipped).
 */
const hasGeneratedID = (payload: Any, collection: Any) =>
  process.env.PAYLOAD_RS_SKIP_MAX_VERSIONS !== 'false' &&
  payload.db.name === 'mongoose' &&
  !payload.db.allowIDOnCreate &&
  !payload.collections[collection.config.slug]?.customIDType

/** `updateByIDOperation` after its `beforeOperation` hooks (collections/operations/updateByID.ts). */
const updateByID = async (args: Any) => {
  try {
    const {
      id,
      autosave = false,
      collection: { config: collectionConfig },
      collection,
      depth,
      draft: draftArg = false,
      overrideAccess,
      overrideLock,
      overwriteExistingFiles = false,
      populate,
      req: {
        fallbackLocale,
        locale,
        payload: { config },
        payload,
      },
      req,
      select: incomingSelect,
      showHiddenFields,
    } = args

    if (!id) {
      throw new APIError('Missing ID of document to update.', httpStatus.BAD_REQUEST)
    }

    const { data } = args

    // Access
    const accessResults = !overrideAccess
      ? await executeAccess(
          { id, slug: collectionConfig.slug, data, req },
          collectionConfig.access.update,
        )
      : true
    const hasWherePolicy = hasWhereAccessResult(accessResults)

    // Retrieve document
    const where = { id: { equals: id } }

    // (no trash: the collection has none)
    const fullWhere = appendNonTrashedFilter({
      enableTrash: collectionConfig.trash,
      trash: false,
      where: combineQueries(where, accessResults),
    })

    const docWithLocales = await getLatestCollectionVersion({
      id,
      config: collectionConfig,
      payload,
      query: { collection: collectionConfig.slug, locale: locale!, req, where: fullWhere },
      req,
    })

    if (!docWithLocales && !hasWherePolicy) {
      throw new NotFound(req.t)
    }
    if (!docWithLocales && hasWherePolicy) {
      throw new Forbidden(req.t)
    }
    if (!docWithLocales) {
      throw new NotFound(req.t)
    }

    // Generate data for all files and sizes (none: not an upload collection)
    const { data: newFileData, files: filesToUpload } = await generateFileData({
      collection,
      config,
      data,
      operation: 'update',
      originalDoc: docWithLocales,
      overwriteExistingFiles,
      req,
      throwOnMissingFile: false,
    })

    const select = sanitizeSelect({
      fields: collectionConfig.flattenedFields,
      select: resolveSelect({
        config: collectionConfig.select,
        operation: 'update',
        req,
        select: incomingSelect,
      }),
    })

    // Update document, runs all document level hooks
    let result = await updateDocument({
      id,
      autosave,
      collection,
      collectionConfig,
      config,
      data: deepCopyObjectSimple(newFileData),
      depth: depth!,
      docWithLocales,
      draftArg,
      fallbackLocale: fallbackLocale!,
      filesToUpload,
      locale: locale!,
      overrideAccess: overrideAccess!,
      overrideLock: overrideLock!,
      payload,
      populate,
      req,
      select: select!,
      showHiddenFields: showHiddenFields!,
    })

    await unlinkTempFiles({
      collectionConfig,
      config,
      req,
    }).catch((unlinkError) => {
      req.payload.logger.error({ err: unlinkError, msg: 'Failed to remove temp file' })
    })

    // afterOperation - Collection
    result = await buildAfterOperation({
      args,
      collection: collectionConfig,
      operation: 'updateByID',
      overrideAccess,
      result,
    })

    return result
  } catch (error: unknown) {
    await unlinkTempFiles({
      collectionConfig: args.collection.config,
      config: args.req.payload.config,
      req: args.req,
    }).catch((unlinkError) => {
      args.req.payload.logger.error({ err: unlinkError, msg: 'Failed to remove temp file' })
    })
    await killTransaction(args.req)
    throw error
  }
}

/**
 * `updateDocument` (collections/operations/utilities/update.ts) of a collection without drafts,
 * localization, auth and uploads: no publication status, no draft save, no password, no files.
 */
const updateDocument = async ({
  id,
  autosave,
  collection,
  collectionConfig,
  config,
  data: incomingData,
  depth,
  docWithLocales,
  draftArg,
  fallbackLocale,
  filesToUpload,
  locale,
  overrideAccess,
  overrideLock,
  payload,
  populate,
  req,
  select,
  showHiddenFields,
}: Any) => {
  let data = incomingData

  validateAllLocalesPublicationFlags({
    publishAllLocales: undefined,
    unpublishAllLocales: undefined,
  })

  // Handle potentially locked documents
  await checkDocumentLockStatus({
    id,
    collectionSlug: collectionConfig.slug,
    lockErrorMessage: `Document with ID ${id} is currently locked by another user and cannot be updated.`,
    overrideLock,
    req,
  })

  const originalDoc = await hookedAfterRead({
    collection: collectionConfig,
    context: req.context,
    depth: 0,
    doc: deepCopyObjectSimple(docWithLocales),
    draft: draftArg,
    fallbackLocale: id ? null : fallbackLocale,
    global: null,
    locale,
    overrideAccess: true,
    req,
    showHiddenFields: true,
  })

  // beforeValidate - Fields
  data = await beforeValidate({
    id,
    collection: collectionConfig,
    context: req.context,
    data,
    doc: originalDoc,
    docForHooks: originalDoc,
    global: null,
    onFieldAccess: () => {},
    operation: 'update',
    overrideAccess,
    req,
  })

  // beforeValidate - Collection
  if (collectionConfig.hooks?.beforeValidate?.length) {
    for (const hook of collectionConfig.hooks.beforeValidate) {
      data =
        (await callUserFunction(
          hook,
          undefined,
          [
            {
              collection: collectionConfig,
              context: req.context,
              data,
              operation: 'update',
              originalDoc,
              req,
              skipCompilation,
            },
          ],
          'hook',
        )) || data
    }
  }

  // beforeChange - Collection
  if (collectionConfig.hooks?.beforeChange?.length) {
    for (const hook of collectionConfig.hooks.beforeChange) {
      data =
        (await callUserFunction(
          hook,
          undefined,
          [
            {
              collection: collectionConfig,
              context: req.context,
              data,
              operation: 'update',
              originalDoc,
              req,
              skipCompilation,
            },
          ],
          'hook',
        )) || data
    }
  }

  // beforeChange - Fields
  let result = await beforeChange({
    id,
    collection: collectionConfig,
    context: req.context,
    data: { ...data, id },
    doc: originalDoc,
    docWithLocales,
    fieldsToValidate: undefined,
    global: null,
    onDataProcessed: () => {},
    operation: 'update',
    overrideAccess,
    req,
    skipValidation: false,
  })

  // File deletion and writes (none: not an upload collection)
  await deleteAssociatedFiles({
    collectionConfig,
    config,
    doc: docWithLocales,
    files: filesToUpload,
    overrideDelete: false,
    req,
  })
  if (!collectionConfig.upload.disableLocalStorage) {
    await uploadFiles(payload, filesToUpload, req)
  }

  // writeDocument
  const dataToUpdate = { ...result }

  // Update
  dataToUpdate.updatedAt = new Date().toISOString()
  await demoteForRichText(req, collection, [docWithLocales, dataToUpdate])

  // (with the Create version below: one native step in the transaction, hookedMongo.ts)
  const resultWithLocales = await target(req).update(
    req,
    collection,
    id,
    dataToUpdate,
    async () => {
      const updated = await req.payload.db.updateOne({
        id,
        collection: collectionConfig.slug,
        data: dataToUpdate,
        locale,
        req,
      })

      // Create version
      if (collectionConfig.versions) {
        return saveVersion({
          id,
          autosave,
          collection: collectionConfig,
          docWithLocales: updated,
          draft: false,
          operation: 'update',
          payload,
          req,
          unpublish: false,
        })
      }
      return updated
    },
  )

  // afterRead - Fields
  result = await hookedAfterRead({
    collection: collectionConfig,
    context: req.context,
    depth,
    doc: resultWithLocales,
    draft: draftArg,
    fallbackLocale,
    global: null,
    locale,
    overrideAccess,
    populate,
    req,
    select,
    showHiddenFields,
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
              req,
              skipCompilation,
            },
          ],
          'hook',
        )) || result
    }
  }

  // afterChange - Fields
  result = await afterChange({
    collection: collectionConfig,
    context: req.context,
    data,
    doc: result,
    global: null,
    operation: 'update',
    previousDoc: originalDoc,
    req,
  })

  // afterChange - Collection
  if (collectionConfig.hooks?.afterChange?.length) {
    for (const hook of collectionConfig.hooks.afterChange) {
      result =
        (await callUserFunction(
          hook,
          undefined,
          [
            {
              collection: collectionConfig,
              context: req.context,
              data,
              doc: result,
              operation: 'update',
              overrideAccess,
              previousDoc: originalDoc,
              req,
              select,
              skipCompilation,
            },
          ],
          'hook',
        )) || result
    }
  }

  return result
}

/** `deleteByIDOperation` after its `beforeOperation` hooks (collections/operations/deleteByID.ts). */
const deleteByID = async (args: Any) => {
  try {
    const {
      id,
      collection: { config: collectionConfig },
      depth,
      overrideAccess,
      overrideLock,
      populate,
      req: {
        fallbackLocale,
        locale,
        payload: { config },
        payload,
      },
      req,
      select: incomingSelect,
      showHiddenFields,
    } = args

    // Access
    const accessResults = !overrideAccess
      ? await executeAccess(
          { id, slug: collectionConfig.slug, req },
          collectionConfig.access.delete,
        )
      : true
    const hasWhereAccess = hasWhereAccessResult(accessResults)

    // Retrieve document (no trash: the collection has none)
    const where = appendNonTrashedFilter({
      enableTrash: collectionConfig.trash,
      trash: false,
      where: combineQueries({ id: { equals: id } }, accessResults),
    })

    const docToDelete = await req.payload.db.findOne({
      collection: collectionConfig.slug,
      locale: req.locale!,
      req,
      where,
    })

    if (!docToDelete && !hasWhereAccess) {
      throw new NotFound(req.t)
    }
    if (!docToDelete && hasWhereAccess) {
      throw new Forbidden(req.t)
    }

    // beforeDelete - Collection
    if (collectionConfig.hooks?.beforeDelete?.length) {
      for (const hook of collectionConfig.hooks.beforeDelete) {
        await callUserFunction(
          hook,
          undefined,
          [
            {
              id,
              collection: collectionConfig,
              context: req.context,
              req,
              skipCompilation,
            },
          ],
          'hook',
        )
      }
    }

    // Handle potentially locked documents
    await checkDocumentLockStatus({
      id,
      collectionSlug: collectionConfig.slug,
      lockErrorMessage: `Document with ID ${id} is currently locked and cannot be deleted.`,
      overrideLock,
      req,
    })

    // (no files: not an upload collection)
    await deleteAssociatedFiles({
      collectionConfig,
      config,
      doc: docToDelete!,
      overrideDelete: true,
      req,
    })

    await demoteForRichText(req, args.collection, [docToDelete], 'delete')

    // (the versions, the document and the preferences: one native step in the transaction,
    // hookedMongo.ts, without a select)
    // (pure: computed before the deletes, where upstream computes it between them)
    const select = sanitizeSelect({
      fields: collectionConfig.flattenedFields,
      select: resolveSelect({
        config: collectionConfig.select,
        operation: 'delete',
        req,
        select: incomingSelect,
      }),
    })
    const steps = async () => {
      // Delete versions
      if (collectionConfig.versions) {
        await deleteCollectionVersions({
          id,
          slug: collectionConfig.slug,
          payload,
          req,
        })
      }

      // (no scheduled publish: the collection has no drafts)

      // Delete document
      const deleted = await req.payload.db.deleteOne({
        collection: collectionConfig.slug,
        req,
        select,
        where: { id: { equals: id } },
      })

      // Delete Preferences
      await deleteUserPreferences({
        collectionConfig,
        ids: [id],
        payload,
        req,
      })
      return deleted
    }
    let result =
      select === undefined
        ? await target(req).delete(req, args.collection, id, steps)
        : await steps()

    // afterRead - Fields
    result = await hookedAfterRead({
      collection: collectionConfig,
      context: req.context,
      depth: depth!,
      doc: result,
      draft: undefined!,
      fallbackLocale: fallbackLocale!,
      global: null,
      locale: locale!,
      overrideAccess: overrideAccess!,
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
                req,
                skipCompilation,
              },
            ],
            'hook',
          )) || result
      }
    }

    // afterDelete - Collection
    if (collectionConfig.hooks?.afterDelete?.length) {
      for (const hook of collectionConfig.hooks.afterDelete) {
        result =
          (await callUserFunction(
            hook,
            undefined,
            [
              {
                id,
                collection: collectionConfig,
                context: req.context,
                doc: result,
                req,
                skipCompilation,
              },
            ],
            'hook',
          )) || result
      }
    }

    // afterOperation - Collection
    result = await buildAfterOperation({
      args,
      collection: collectionConfig,
      operation: 'deleteByID',
      overrideAccess,
      result,
    })

    return result
  } catch (error: unknown) {
    await killTransaction(args.req)
    throw error
  }
}
