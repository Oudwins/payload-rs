import { payloadOwnFunctions } from '../../../payload/src/fields/config/payloadOwnFunctions.js'
import { withLegacyUploadFileData } from '../../../payload/src/uploads/fileVersioning/storedFiles.js'
import { generateFilePathOrURL } from '../../../payload/src/uploads/generateFilePathOrURL.js'
import { isInertTree } from './inert.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- sanitized config shapes */
type Any = any

/**
 * Collection plans of the fused lanes (FUSE_CONTRACT.md section 2): whether a collection's read
 * path is free of user JS, and the field plan the Rust `afterRead` traversal runs
 * (crates/payload-fuse/src/plan.rs documents the JSON).
 */

/** Set by `@payloadcms/richtext-lexical` on its editor `afterRead` hook (value: the editor config). */
export const lexicalAfterReadMarker = Symbol.for('payload.engine-rs.lexicalAfterRead')

/**
 * `PAYLOAD_RS_FUSE_UPLOADS=off` (measurements): finds and population of upload collections stay on
 * the exact lane, as do upload creates and deletes (src/fuse-write), as before WP-AS.
 */
export const isUploadsOff = process.env.PAYLOAD_RS_FUSE_UPLOADS === 'off'

/** `[object, key, expected]`: the decision assumed `object[key] === expected`. */
type Volatile = [object: Any, key: PropertyKey, expected: unknown]

export type CollectionPlan =
  | {
      /** Reads of the collection's read access (only reached without `overrideAccess`). */
      access: unknown
      auth: boolean
      /**
       * An upload collection's own `beforeRead` hook (`withLegacyCloudUploadFileData`), which the
       * find operations run (the core's `legacy_file_data`) and a write's result read does not.
       */
      beforeRead: boolean
      eligible: true
      /**
       * The fields' `access.read` functions (once each): a field's `ra` is its index, the
       * request's `fieldAccess[ra]` its result without `overrideAccess`.
       */
      fieldAccess: Any[]
      /**
       * The collections relationship / upload / join fields with a `custom.defaultPopulate` point
       * to: their loads' `select` is that one unless `populate` names the collection
       * (relationshipPopulationPromise), which the nested finds' per-collection `select` cannot
       * express (`populationRequest` guards on it).
       */
      fieldPopulate: string[]
      /** Relationship / upload fields: population would run with `depth && currentDepth <= depth`. */
      hasRelations: boolean
      /**
       * A plan of the hooked read lane (`getHookedCollectionPlan`): the read path holds user hooks
       * (the first one found, as the reason the fused lanes give), run in JS by `./hooked.ts`.
       */
      hooked?: string
      /**
       * A hooked plan whose read hooks are all collection `beforeOperation` / `afterRead` /
       * `afterOperation` hooks or a `select` function: the native read can run the collection's
       * `beforeRead` (its own upload one, if any) and the `afterRead` field traversal of the plan,
       * which then holds every function of that traversal (`./hooked.ts` native `afterRead`).
       */
      hookedFieldsNative?: boolean
      /** The registered native plan, created on first use (`registerPlan`). */
      id?: number
      json: string
      /** The collections relationship / upload fields point to. */
      relations: string[]
      volatile: Volatile[]
    }
  | { eligible: false; reason: string; volatile: Volatile[] }

const objectPrototypeKeys = new Set(Object.getOwnPropertyNames(Object.prototype))

const readHooks = ['beforeOperation', 'beforeRead', 'afterRead', 'afterOperation'] as const

class Ineligible extends Error {}

const ineligible = (reason: string): never => {
  throw new Ineligible(reason)
}

type Builder = {
  /** hooks on the read path are recorded (`hooked`) instead of making the plan ineligible */
  allowHooks: boolean
  blocks: Map<string, unknown>
  /** The collection (or global) config the plan is built for. */
  config: Any
  fieldAccess: Any[]
  fieldPopulate: Set<string>
  hasRelations: boolean
  hooked?: string
  /** a read hook the native traversal would not run: a field's, a user `beforeRead` */
  hookedFields?: string
  payload: Any
  relations: Set<string>
  /** `config.upload` of an upload collection (its URL hooks read it). */
  upload: Any
  /** The upload URL hooks' `req.payload.config.serverURL` (`su`), when a field has one. */
  uploadServerURL?: { value: unknown }
  volatile: Volatile[]
}

/** A read hook: ineligible, or recorded on a hooked plan. */
const readHook = (builder: Builder, reason: string, isOperationLevel = false) => {
  if (!builder.allowHooks) {
    ineligible(reason)
  }
  builder.hooked ??= reason
  if (!isOperationLevel) {
    builder.hookedFields ??= reason
  }
}

/** Records `object[key]` (and the length of arrays it holds) as an assumption of the plan. */
const watch = (builder: Builder, object: Any, key: PropertyKey): unknown => {
  const value = object[key]
  builder.volatile.push([object, key, value])
  if (Array.isArray(value)) {
    builder.volatile.push([value, 'length', value.length])
  }
  return value
}

const watchEmptyHooks = (
  builder: Builder,
  owner: Any,
  names: readonly string[],
  isOperationLevel = false,
) => {
  const hooks = watch(builder, owner, 'hooks') as Any
  if (hooks === undefined || hooks === null) {
    return
  }
  if (typeof hooks !== 'object') {
    ineligible('hooks:shape')
  }
  for (const name of names) {
    const list = watch(builder, hooks, name) as Any
    if (list !== undefined && list !== null && (!Array.isArray(list) || list.length > 0)) {
      if (!Array.isArray(list)) {
        ineligible(`hooks:${name}`)
      }
      readHook(builder, `hooks:${name}`, isOperationLevel)
    }
  }
}

const uploadURLSentinel = 'payloadUploadSentinel'

/**
 * A field's `afterRead` hooks: none, or one of an upload collection's own URL hooks (`uh`): `url`
 * for `url` / `original.url` / `variants.<size>.url` (`generateFilePathOrURL`, `relative: false`;
 * `uk`: the keys of the object holding the file's `filename` from the document root; `uu`: what
 * it returns around the encoded filename, probed here: the closure's config and `NEXT_BASE_PATH`
 * / `NEXT_TRAILING_SLASH`, read per call, are watched), `thumbnail` for `thumbnailURL` with a
 * string `adminThumbnail` (the same of `variants[adminThumbnail]`, whose `url` it passes), or
 * `null` for `thumbnailURL` without `adminThumbnail` (it then always returns `null`).
 */
const afterReadHookPlan = (builder: Builder, field: Any, out: Record<string, unknown>) => {
  const hooks = watch(builder, field, 'hooks') as Any
  if (hooks === undefined || hooks === null) {
    return
  }
  if (typeof hooks !== 'object') {
    ineligible('hooks:shape')
  }
  const list = watch(builder, hooks, 'afterRead') as Any
  if (list === undefined || list === null || (Array.isArray(list) && list.length === 0)) {
    return
  }
  const own =
    Array.isArray(list) && list.length === 1 ? payloadOwnFunctions.get(list[0]) : undefined
  if (!own || !builder.upload || field.type !== 'text') {
    if (!Array.isArray(list)) {
      ineligible('hooks:afterRead')
    }
    // user hooks: run in JS by the hooked read lane (`readHook`), else ineligible
    readHook(builder, 'hooks:afterRead')
    return
  }
  let holder: string[]
  if (own.kind === 'uploadThumbnailURLAfterRead') {
    const adminThumbnail = watch(builder, builder.upload, 'adminThumbnail')
    if (adminThumbnail === undefined) {
      out.uh = 'null'
      return
    }
    if (typeof adminThumbnail !== 'string') {
      ineligible('hooks:afterRead:adminThumbnail')
    }
    holder = ['variants', adminThumbnail as string]
  } else if (own.kind === 'uploadURLAfterRead') {
    holder = own.path === 'url' ? [] : ['original']
  } else if (own.kind === 'uploadVariantURLAfterRead') {
    holder = ['variants', own.variant]
  } else {
    readHook(builder, 'hooks:afterRead')
    return
  }
  for (const key of ['NEXT_BASE_PATH', 'NEXT_TRAILING_SLASH']) {
    builder.volatile.push([process.env, key, process.env[key]])
  }
  const serverURL = watch(builder, builder.payload.config, 'serverURL')
  builder.uploadServerURL = { value: serverURL }
  const data = holder.reduceRight<Record<string, unknown>>((inner, key) => ({ [key]: inner }), {
    filename: uploadURLSentinel,
  })
  const result = list[0]({
    collection: builder.config,
    data,
    originalDoc: data,
    req: { payload: { config: { serverURL } } },
    value: undefined,
  })
  const parts = typeof result === 'string' ? result.split(uploadURLSentinel) : []
  if (parts.length !== 2) {
    ineligible('hooks:afterRead:probe')
  }
  out.uh = own.kind === 'uploadThumbnailURLAfterRead' ? 'thumbnail' : 'url'
  out.uk = holder
  out.uu = parts
}

/**
 * An upload collection's own `beforeRead` hook (`withLegacyCloudUploadFileData`, which without
 * `fileOperations` is `withLegacyUploadFileData`), which the find operations run (`lf`, crates/
 * payload-fuse `legacy_file_data`): the stored file's relative URL around the encoded filename,
 * probed with `withLegacyUploadFileData` itself; `undefined` when it leaves every document as it
 * is (`disableLocalStorage`, `adapter`).
 */
const legacyFilePlan = (builder: Builder, config: Any) => {
  const upload = builder.upload
  watch(builder, upload, 'disableLocalStorage')
  watch(builder, upload, 'adapter')
  for (const key of ['NEXT_BASE_PATH', 'NEXT_TRAILING_SLASH']) {
    builder.volatile.push([process.env, key, process.env[key]])
  }
  const payloadConfig = builder.payload.config
  const routes = watch(builder, payloadConfig, 'routes') as Any
  if (routes) {
    watch(builder, routes, 'api')
  }
  const url = generateFilePathOrURL({
    collectionSlug: config.slug,
    config: payloadConfig,
    filename: uploadURLSentinel,
    relative: true,
    urlOrPath: undefined,
  })
  const parts = typeof url === 'string' ? url.split(uploadURLSentinel) : []
  if (parts.length !== 2) {
    ineligible('hooks:beforeRead:probe')
  }
  const probed = withLegacyUploadFileData({
    collection: config,
    config: payloadConfig,
    doc: { filename: uploadURLSentinel, filesize: 0, mimeType: '', url },
  })
  return probed.original ? parts : undefined
}

const richTextPlan = (builder: Builder, field: Any): string[] => {
  const editor = watch(builder, field, 'editor') as Any
  if (typeof editor !== 'object' || editor === null) {
    ineligible('richText:editor')
  }
  const hooks = watch(builder, editor, 'hooks') as Any
  const afterRead = hooks ? (watch(builder, hooks, 'afterRead') as Any) : undefined
  if (!afterRead?.length) {
    return []
  }
  if (!Array.isArray(afterRead) || afterRead.length !== 1) {
    readHook(builder, 'richText:hooks')
    return []
  }
  const editorConfig = afterRead[0]?.[lexicalAfterReadMarker]
  if (!editorConfig) {
    readHook(builder, 'richText:hooks')
    return []
  }
  const features = editorConfig.features
  if (features?.hooks?.afterRead?.length) {
    readHook(builder, 'richText:featureHooks')
    return []
  }
  const active = new Set<string>()
  for (const map of [features?.nodeHooks?.afterRead, features?.getSubFields]) {
    if (map === undefined || map === null) {
      continue
    }
    if (!(map instanceof Map)) {
      ineligible('richText:features')
    }
    for (const key of map.keys()) {
      if (typeof key !== 'string') {
        ineligible('richText:features')
      }
      active.add(key)
    }
  }
  return [...active]
}

/** `field.custom?.defaultPopulate` is set (relationshipPopulationPromise's `??` skips `null`). */
const hasFieldPopulate = (builder: Builder, field: Any) => {
  const custom = watch(builder, field, 'custom')
  if (custom === undefined || custom === null) {
    return false
  }
  const select = watch(builder, custom, 'defaultPopulate')
  return select !== undefined && select !== null
}

const fieldsPlan = (builder: Builder, owner: Any, key: string): unknown[] => {
  const fields = watch(builder, owner, key) as Any
  if (!Array.isArray(fields)) {
    return ineligible('fields:shape')
  }
  return fields.map((field) => fieldPlan(builder, field))
}

const fieldPlan = (builder: Builder, field: Any): Record<string, unknown> => {
  if (typeof field !== 'object' || field === null) {
    return ineligible('field:shape')
  }
  const type = field.type
  if (typeof type !== 'string') {
    return ineligible('field:type')
  }
  const out: Record<string, unknown> = { t: type }
  if ('name' in field) {
    if (typeof field.name !== 'string' || objectPrototypeKeys.has(field.name)) {
      return ineligible('field:name')
    }
    out.n = field.name
    if (type !== 'ui') {
      out.ad = 1
    }
  }
  if ('virtual' in field && typeof field.virtual === 'string') {
    return ineligible('field:virtual')
  }
  const hidden = watch(builder, field, 'hidden')
  if (hidden) {
    out.h = 1
    if (hidden === true) {
      out.ht = 1
    }
  }
  if (watch(builder, field, 'localized')) {
    out.l = 1
  }
  if (out.ad) {
    afterReadHookPlan(builder, field, out)
    const access = watch(builder, field, 'access') as Any
    if (access !== undefined && access !== null) {
      const read = watch(builder, access, 'read')
      if (read) {
        if (typeof read !== 'function') {
          return ineligible('field:access')
        }
        const index = builder.fieldAccess.indexOf(read)
        out.ra = index === -1 ? builder.fieldAccess.push(read) - 1 : index
      }
    }
    const defaultValue = watch(builder, field, 'defaultValue')
    if (typeof defaultValue === 'function') {
      out.df = 1
    } else if (defaultValue === null) {
      out.dn = 1
    } else if (defaultValue !== undefined) {
      if (!isInertTree(defaultValue, false)) {
        return ineligible('field:defaultValue')
      }
      out.d = defaultValue
    }
  }
  switch (type) {
    case 'array':
    case 'collapsible':
    case 'group':
    case 'row':
    case 'tab':
      out.f = fieldsPlan(builder, field, 'fields')
      break
    case 'blocks': {
      const blocks = watch(builder, field, 'blocks') as Any
      if (!Array.isArray(blocks)) {
        return ineligible('blocks:shape')
      }
      const local: Record<string, unknown> = {}
      for (const block of blocks) {
        if (typeof block === 'string') {
          globalBlock(builder, block)
        } else if (typeof block === 'object' && block !== null && typeof block.slug === 'string') {
          if (!(block.slug in local)) {
            local[block.slug] = fieldsPlan(builder, block, 'fields')
          }
        } else {
          return ineligible('blocks:shape')
        }
      }
      // every global block can match a row's `blockType`, referenced or not
      for (const slug of Object.keys(builder.payload.blocks ?? {})) {
        globalBlock(builder, slug)
      }
      out.b = local
      break
    }
    case 'join': {
      // population of the join's `docs` (relationshipPopulationPromise); the docs themselves come
      // from the backend's join aggregation (src/fuse/mongo.ts `joinStages`)
      const collectionSlug = watch(builder, field, 'collection')
      if (typeof collectionSlug !== 'string') {
        return ineligible('join:polymorphic')
      }
      builder.hasRelations = true
      out.r = collectionSlug
      builder.relations.add(collectionSlug)
      if (hasFieldPopulate(builder, field)) {
        builder.fieldPopulate.add(collectionSlug)
      }
      const maxDepth = watch(builder, field, 'maxDepth')
      if (typeof maxDepth === 'number') {
        out.md = maxDepth
      } else if (maxDepth !== undefined) {
        return ineligible('join:maxDepth')
      }
      break
    }
    case 'relationship':
    case 'upload': {
      builder.hasRelations = true
      const relationTo = watch(builder, field, 'relationTo')
      if (typeof relationTo === 'string') {
        out.r = relationTo
        builder.relations.add(relationTo)
      } else if (
        Array.isArray(relationTo) &&
        relationTo.every((slug) => typeof slug === 'string')
      ) {
        out.r = [...relationTo]
        for (const slug of relationTo) {
          builder.relations.add(slug)
        }
      } else {
        return ineligible('relationship:relationTo')
      }
      if (hasFieldPopulate(builder, field)) {
        for (const slug of [relationTo].flat()) {
          builder.fieldPopulate.add(slug)
        }
      }
      if (watch(builder, field, 'hasMany')) {
        out.m = 1
      }
      const maxDepth = watch(builder, field, 'maxDepth')
      if (typeof maxDepth === 'number') {
        out.md = maxDepth
      } else if (maxDepth !== undefined) {
        return ineligible('relationship:maxDepth')
      }
      break
    }
    case 'richText':
      out.lx = richTextPlan(builder, field)
      break
    case 'tabs': {
      const tabs = watch(builder, field, 'tabs') as Any
      if (!Array.isArray(tabs)) {
        return ineligible('tabs:shape')
      }
      out.tabs = tabs.map((tab: Any) => fieldPlan(builder, { ...tab, type: 'tab' }))
      // the copies above are not the config objects: watch the tabs themselves
      for (const tab of tabs) {
        watch(builder, tab, 'access')
        watch(builder, tab, 'fields')
        watch(builder, tab, 'localized')
        watch(builder, tab, 'hidden')
      }
      break
    }
    default:
      break
  }
  return out
}

const globalBlock = (builder: Builder, slug: string) => {
  if (builder.blocks.has(slug)) {
    return
  }
  const blocks = builder.payload.blocks
  const block =
    blocks && Object.prototype.hasOwnProperty.call(blocks, slug) ? blocks[slug] : undefined
  if (typeof block !== 'object' || block === null) {
    return ineligible('blocks:reference')
  }
  // placeholder first: blocks can reference themselves
  builder.blocks.set(slug, [])
  builder.blocks.set(slug, fieldsPlan(builder, block, 'fields'))
}

/**
 * Builds the plan of `collection` (a `payload.collections[slug]` entry). `allowHooks`: the hooked
 * read lane's plan (user hooks on the read path are recorded in `hooked`).
 */
export const buildCollectionPlan = (collection: Any, allowHooks = false): CollectionPlan => {
  const config = collection.config
  return buildPlan(config, config && collectionPayload.get(collection), allowHooks)
}

/** The plan of a sanitized collection or global config (a global's `auth` and `joins` are absent). */
const buildPlan = (config: Any, payload: Any, allowHooks = false): CollectionPlan => {
  const builder: Builder = {
    allowHooks,
    blocks: new Map(),
    config,
    fieldAccess: [],
    fieldPopulate: new Set(),
    hasRelations: false,
    payload,
    relations: new Set(),
    upload: config?.upload,
    volatile: [],
  }
  try {
    if (!payload) {
      ineligible('payload')
    }
    watchEmptyHooks(
      builder,
      config,
      readHooks.filter((name) => name !== 'beforeRead'),
      true,
    )
    const hooks = watch(builder, config, 'hooks') as Any
    const beforeReadHooks = hooks ? (watch(builder, hooks, 'beforeRead') as Any) : undefined
    let legacyFile: string[] | undefined
    let hasUploadBeforeRead = false
    if (Array.isArray(beforeReadHooks) && beforeReadHooks.length > 0) {
      if (
        beforeReadHooks.length === 1 &&
        payloadOwnFunctions.get(beforeReadHooks[0])?.kind === 'uploadLegacyFileDataBeforeRead' &&
        builder.upload &&
        !watch(builder, builder.upload, 'fileOperations')
      ) {
        hasUploadBeforeRead = true
        legacyFile = legacyFilePlan(builder, config)
      } else {
        // user hooks: run in JS by the hooked read lane (`readHook`), else ineligible
        readHook(builder, 'hooks:beforeRead')
      }
    } else if (
      beforeReadHooks !== undefined &&
      beforeReadHooks !== null &&
      !Array.isArray(beforeReadHooks)
    ) {
      ineligible('hooks:beforeRead')
    }
    if (typeof watch(builder, config, 'select') === 'function') {
      // the hooked read lane calls it in JS (`resolveSelect`, where upstream calls it)
      readHook(builder, 'select:function', true)
    }
    const joins = watch(builder, config, 'joins') as Any
    // only the MongoDB backend runs the join aggregations (src/fuse/mongo.ts `joinStages`)
    if (joins && Object.keys(joins).length > 0 && payload.db?.name !== 'mongoose') {
      ineligible('joins')
    }
    if ((watch(builder, config, 'polymorphicJoins') as Any)?.length) {
      ineligible('joins')
    }
    const accessObject = watch(builder, config, 'access') as Any
    const access = accessObject ? watch(builder, accessObject, 'read') : undefined
    const fields = fieldsPlan(builder, config, 'fields')
    // flattened fields: where validation and the sort / where sanitizers read them
    watch(builder, config, 'flattenedFields')
    const collections = Object.keys(payload.collections)
    const json = JSON.stringify({
      slug: config.slug,
      collections,
      fields,
      globalBlocks: Object.fromEntries(builder.blocks),
      lf: legacyFile,
      su: builder.uploadServerURL ? (builder.uploadServerURL.value ?? null) : undefined,
      trashCollections: collections.filter((slug) => payload.collections[slug]?.config?.trash),
    })
    return {
      access,
      auth: Boolean(config.auth),
      beforeRead: hasUploadBeforeRead,
      eligible: true,
      fieldAccess: builder.fieldAccess,
      fieldPopulate: [...builder.fieldPopulate],
      hasRelations: builder.hasRelations,
      hooked: builder.hooked,
      hookedFieldsNative: builder.hooked !== undefined && builder.hookedFields === undefined,
      json,
      relations: [...builder.relations],
      volatile: builder.volatile,
    }
  } catch (error) {
    if (error instanceof Ineligible) {
      return { eligible: false, reason: error.message, volatile: builder.volatile }
    }
    return { eligible: false, reason: 'plan:error', volatile: builder.volatile }
  }
}

/** `payload` of a collection entry (set by the dispatch before the plan is built). */
export const collectionPayload = new WeakMap<object, unknown>()

const plans = new WeakMap<object, CollectionPlan>()
const hookedPlans = new WeakMap<object, CollectionPlan>()

const isCurrent = (plan: CollectionPlan): boolean => {
  const volatile = plan.volatile
  for (let i = 0; i < volatile.length; i++) {
    const entry = volatile[i]!
    if (entry[0][entry[1]] !== entry[2]) {
      return false
    }
  }
  return true
}

/** The plan of `collection`, rebuilt when a config property it assumed changed. */
export const getCollectionPlan = (collection: Any, payload: unknown): CollectionPlan => {
  let plan = plans.get(collection)
  if (plan && isCurrent(plan)) {
    return plan
  }
  collectionPayload.set(collection, payload)
  plan = buildCollectionPlan(collection)
  plans.set(collection, plan)
  return plan
}

/**
 * The plan of a global (its sanitized config), rebuilt when a config property it assumed
 * changed: the read path of findGlobal (FUSE_CONTRACT.md section 10).
 */
export const getGlobalPlan = (globalConfig: Any, payload: unknown): CollectionPlan => {
  let plan = plans.get(globalConfig)
  if (plan && isCurrent(plan)) {
    return plan
  }
  plan = buildPlan(globalConfig, payload)
  plans.set(globalConfig, plan)
  return plan
}

/** The hooked read lane's plan of `collection` (`hooked` set when its read path has hooks). */
export const getHookedCollectionPlan = (collection: Any, payload: unknown): CollectionPlan => {
  let plan = hookedPlans.get(collection)
  if (plan && isCurrent(plan)) {
    return plan
  }
  collectionPayload.set(collection, payload)
  plan = buildCollectionPlan(collection, true)
  hookedPlans.set(collection, plan)
  return plan
}
