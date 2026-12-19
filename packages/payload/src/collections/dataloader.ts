import type { BatchLoadFn } from 'dataloader'

import DataLoader from 'dataloader'

import type { FindArgs } from '../database/types.js'
import type { Payload, TypedFallbackLocale } from '../index.js'
import type { PayloadRequest, PopulateType, SelectType } from '../types/index.js'
import type { TypeWithID } from './config/types.js'
import type { FindOptions } from './operations/local/find.js'

import { isValidID } from '../utilities/isValidID.js'

// Payload uses `dataloader` to solve the classic GraphQL N+1 problem.

// We keep a list of all documents requested to be populated for any given request
// and then batch together documents within the same collection,
// making only 1 find per each collection, rather than `findByID` per each requested doc.

// This dramatically improves performance for REST and Local API `depth` populations,
// and also ensures complex GraphQL queries perform lightning-fast.

const batchAndLoadDocs =
  (req: PayloadRequest): BatchLoadFn<string, TypeWithID> =>
  async (keys: readonly string[]): Promise<TypeWithID[]> => {
    const { payload } = req

    // Create docs array of same length as keys, using null as value
    // We will replace nulls with injected docs as they are retrieved
    const docs: (null | TypeWithID)[] = keys.map(() => null)

    /**
    * Batch IDs by their `find` args
    * so we can make one find query per combination of collection, depth, locale, and fallbackLocale.
    *
    * Resulting shape will be as follows:
      {
        // key is stringified set of find args
        '[null,"pages",2,0,"es","en",false,false]': [
          // value is array of IDs to find with these args
          'q34tl23462346234524',
          '435523540194324280',
          '2346245j35l3j5234532li',
        ],
        // etc
      };
    *
    **/

    const batchByFindArgs = new Map<string, Batch>()
    /** The batches with an ID to find, in the order of their first one. */
    const queued: Batch[] = []

    const splitKey = keySplitter()
    // the batch of the previous key: keys of a batch mostly differ only in their ID
    let lastSplit: KeySplit | undefined
    let lastBatch: Batch | undefined

    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!
      let collection
      let id
      let batch: Batch | undefined
      const split = splitKey(key)
      if (split) {
        ;({ id, collection } = split)
        if (
          lastSplit !== undefined &&
          split.rest === lastSplit.rest &&
          split.prefix === lastSplit.prefix
        ) {
          batch = lastBatch!
        } else {
          batch = batchByFindArgs.get(split.batchKey)
          if (!batch) {
            batch = { batchKey: split.batchKey, ids: [], keyIndexes: new Map(), queued: false }
            batchByFindArgs.set(split.batchKey, batch)
          }
        }
        lastSplit = split
        lastBatch = batch
        // only a key of the batch's canonical text can equal a key built for one of its documents
        if (split.isCanonicalPrefix && !batch.keyIndexes.has(split.idText)) {
          batch.keyIndexes.set(split.idText, index)
        }
      } else {
        const [
          transactionID,
          keyCollection,
          keyID,
          depth,
          currentDepth,
          locale,
          fallbackLocale,
          overrideAccess,
          showHiddenFields,
          draft,
          select,
          populate,
        ] = JSON.parse(key)

        const batchKeyArray = [
          transactionID,
          keyCollection,
          depth,
          currentDepth,
          locale,
          fallbackLocale,
          overrideAccess,
          showHiddenFields,
          draft,
          select,
          populate,
        ]

        collection = keyCollection
        id = keyID
        const batchKey = JSON.stringify(batchKeyArray)
        batch = batchByFindArgs.get(batchKey)
        if (!batch) {
          batch = { batchKey, ids: [], keyIndexes: new Map(), queued: false }
          batchByFindArgs.set(batchKey, batch)
        }
      }

      const idType = payload.collections?.[collection]?.customIDType || payload.db.defaultIDType
      const sanitizedID = idType === 'number' ? parseFloat(id) : id

      if (isValidID(sanitizedID, idType)) {
        batch.ids.push(sanitizedID)
        if (!batch.queued) {
          batch.queued = true
          queued.push(batch)
        }
      }
    }

    // Run find requests one after another, so as to not hang transactions
    let keyIndexes: Map<string, number> | undefined

    for (const batch of queued) {
      const { batchKey, ids } = batch
      const [
        transactionID,
        collection,
        depth,
        currentDepth,
        locale,
        fallbackLocale,
        overrideAccess,
        showHiddenFields,
        draft,
        select,
        populate,
      ] = JSON.parse(batchKey)

      req.transactionID = transactionID

      const enableTrash = Boolean(payload.collections?.[collection]?.config?.trash)
      const selectWithDeletedAt = enableTrash && select ? { ...select, deletedAt: true } : select

      const result = await payload.find({
        collection,
        currentDepth,
        depth,
        disableErrors: true,
        draft,
        fallbackLocale,
        locale,
        overrideAccess: Boolean(overrideAccess),
        pagination: false,
        populate,
        req,
        select: selectWithDeletedAt,
        showHiddenFields: Boolean(showHiddenFields),
        ...(enableTrash ? { trash: true } : {}),
        where: {
          id: {
            in: ids,
          },
        },
      })

      // For each returned doc, find index in original keys
      // Inject doc within docs array if index exists
      let parts: ReturnType<typeof dataloaderCacheKeyParts> | undefined
      /**
       * Whether the docs' keys have this batch's text (`batchKey` with the doc's ID): a key equal
       * to one is then a key of this batch (any other batch's text differs) with the canonical
       * text, found by its ID text (`keyIndexes`).
       */
      let isBatchText = false
      for (const doc of result.docs) {
        // nothing runs between the iterations: only the ID differs between the keys
        if (!parts) {
          parts = dataloaderCacheKeyParts({
            collectionSlug: collection,
            currentDepth,
            depth,
            draft,
            fallbackLocale,
            locale,
            overrideAccess,
            populate,
            select,
            showHiddenFields,
            transactionID: req.transactionID!,
          })
          isBatchText = parts.head.slice(0, -1) + parts.tail === batchKey
        }
        let docsIndex: number
        if (isBatchText && (typeof doc.id === 'string' || typeof doc.id === 'number')) {
          docsIndex = batch.keyIndexes.get(docIDText(doc.id)) ?? -1
        } else {
          keyIndexes ??= firstIndexes(keys)
          docsIndex = keyIndexes.get(parts.head + docIDText(doc.id) + parts.tail) ?? -1
        }

        if (docsIndex > -1) {
          docs[docsIndex] = doc
        }
      }
    }

    // Return docs array,
    // which has now been injected with all fetched docs
    // and should match the length of the incoming keys arg
    return docs as TypeWithID[]
  }

/**
 * The end of the JSON string, number or literal that starts at `start` in `text`, or -1 (an
 * object or array, or no end).
 */
const primitiveEnd = (text: string, start: number): number => {
  if (text.charCodeAt(start) === 34 /* " */) {
    for (let i = start + 1; i < text.length; i++) {
      const char = text.charCodeAt(i)
      if (char === 92 /* \ */) {
        i++
      } else if (char === 34) {
        return i + 1
      }
    }
    return -1
  }
  for (let i = start; i < text.length; i++) {
    const char = text.charCodeAt(i)
    if (char === 44 /* , */ || char === 93 /* ] */) {
      return i
    }
    if (char === 34 || char === 91 /* [ */ || char === 123 /* { */) {
      return -1
    }
  }
  return -1
}

/**
 * A key `[transactionID, collection, id, ...rest]` (`createDataloaderCacheKey`) as text: `prefix`
 * (`[transactionID,collection,`), `idText` and `rest` (`,` and the rest's elements).
 */
type KeySplit = {
  /** `JSON.stringify` of the parsed key without its ID */
  batchKey: string
  collection: string
  id: number | string
  idText: string
  /** `prefix` is `JSON.stringify([transactionID, collection])` without its `]`, and a `,`. */
  isCanonicalPrefix: boolean
  prefix: string
  rest: string
}

/** The keys of one batch: the IDs to find and the first index of each canonical key's ID text. */
type Batch = {
  batchKey: string
  ids: unknown[]
  keyIndexes: Map<string, number>
  queued: boolean
}

/**
 * The parts of the keys of one batch, without parsing their `select` and `populate` per key, or
 * `undefined` for a key to parse. A key whose first three elements are JSON primitives and whose
 * `rest` text is the JSON of its own parsed values (checked once per distinct `rest`; keys of a
 * batch mostly differ only in their ID) has the batch key `[transactionID, collection` + `rest`.
 */
const keySplitter = () => {
  const restIsJSON = new Map<string, boolean>()
  let lastRest: string | undefined
  let lastRestIsJSON = false
  let lastPrefix: string | undefined
  let lastHead: { collection: string; head: string; isCanonical: boolean } | undefined
  return (key: string): KeySplit | undefined => {
    if (typeof key !== 'string' || key.charCodeAt(0) !== 91 /* [ */) {
      return undefined
    }
    let end = 0
    let prefixEnd = 0
    for (let element = 0; element < 3; element++) {
      end = primitiveEnd(key, end + 1)
      if (end < 0 || key.charCodeAt(end) !== 44 /* , */) {
        return undefined
      }
      if (element === 1) {
        prefixEnd = end + 1
      }
    }
    const rest = key.slice(end)
    let isJSON = rest === lastRest ? lastRestIsJSON : restIsJSON.get(rest)
    if (isJSON === undefined) {
      const restJSON = `[${rest.slice(1)}`
      let values: unknown
      try {
        values = JSON.parse(restJSON)
      } catch {
        values = undefined
      }
      isJSON = Array.isArray(values) && values.length === 9 && JSON.stringify(values) === restJSON
      restIsJSON.set(rest, isJSON)
    }
    lastRest = rest
    lastRestIsJSON = isJSON
    if (!isJSON) {
      return undefined
    }
    const prefix = key.slice(0, prefixEnd)
    let head = prefix === lastPrefix ? lastHead : undefined
    if (!head) {
      let values: unknown
      try {
        values = JSON.parse(`${prefix.slice(0, -1)}]`)
      } catch {
        return undefined
      }
      if (!Array.isArray(values) || values.length !== 2) {
        return undefined
      }
      const [transactionID, collection] = values
      const json = JSON.stringify([transactionID, collection]).slice(0, -1)
      head = { collection, head: json, isCanonical: `${json},` === prefix }
      lastPrefix = prefix
      lastHead = head
    }
    const idText = key.slice(prefixEnd, end)
    let id: number | string
    try {
      id = JSON.parse(idText)
    } catch {
      return undefined
    }
    return {
      id,
      batchKey: head.head + rest,
      collection: head.collection,
      idText,
      isCanonicalPrefix: head.isCanonical,
      prefix,
      rest,
    }
  }
}

/** The index of the first occurrence of each key (`keys.findIndex((key) => key === docKey)`). */
const firstIndexes = (keys: readonly string[]) => {
  const indexes = new Map<string, number>()
  for (let i = keys.length - 1; i >= 0; i--) {
    indexes.set(keys[i]!, i)
  }
  return indexes
}

/**
 * The dataloaders `getDataLoader` created (a `WeakSet` on `globalThis`, shared by every copy of
 * this module). The Rust engine's fused read lanes populate relationships only through a request
 * dataloader known to be this one, unused so far, and prime it as these loads would have.
 */
const dataLoaders = ((globalThis as Record<symbol, unknown>)[Symbol.for('payload.dataLoaders')] ??=
  new WeakSet()) as WeakSet<object>

export const getDataLoader = (req: PayloadRequest) => {
  const findQueries = new Map()
  const dataLoader = new DataLoader(batchAndLoadDocs(req)) as PayloadRequest['payloadDataLoader']
  dataLoaders.add(dataLoader)

  dataLoader.find = ((args: FindArgs) => {
    const key = createFindDataloaderCacheKey(args)
    const cached = findQueries.get(key)
    if (cached) {
      return cached
    }
    const request = req.payload.find(args)
    findQueries.set(key, request)
    return request
  }) as Payload['find']

  return dataLoader
}

const createFindDataloaderCacheKey = ({
  collection,
  currentDepth,
  depth,
  disableErrors,
  draft,
  includeLockStatus,
  joins,
  limit,
  overrideAccess,
  page,
  pagination,
  populate,
  req,
  select,
  showHiddenFields,
  sort,
  where,
}: FindOptions<string, SelectType>): string =>
  JSON.stringify([
    collection,
    currentDepth,
    depth,
    disableErrors,
    draft,
    includeLockStatus,
    joins,
    limit,
    overrideAccess,
    page,
    pagination,
    populate,
    req?.locale,
    req?.fallbackLocale,
    req?.user?.id,
    req?.transactionID,
    select,
    showHiddenFields,
    sort,
    where,
  ])

type CreateCacheKeyArgs = {
  collectionSlug: string
  currentDepth: number
  depth: number
  docID: number | string
  draft: boolean
  fallbackLocale: TypedFallbackLocale
  locale: string | string[]
  overrideAccess: boolean
  populate?: PopulateType
  select?: SelectType
  showHiddenFields: boolean
  transactionID: number | Promise<number | string> | string
}
export const createDataloaderCacheKey = ({
  collectionSlug,
  currentDepth,
  depth,
  docID,
  draft,
  fallbackLocale,
  locale,
  overrideAccess,
  populate,
  select,
  showHiddenFields,
  transactionID,
}: CreateCacheKeyArgs): string =>
  JSON.stringify([
    transactionID,
    collectionSlug,
    docID,
    depth,
    currentDepth,
    locale,
    fallbackLocale,
    overrideAccess,
    showHiddenFields,
    draft,
    select,
    populate,
  ])

/** The text of `docID` in a key (`createDataloaderCacheKey`). */
const docIDText = (docID: number | string) => JSON.stringify([docID]).slice(1, -1)

/**
 * `createDataloaderCacheKey({ ...args, docID })` is `head + docIDText(docID) + tail` for these
 * `args` as they are now: the JSON of everything but the ID is built once. `JSON.stringify`
 * serializes array elements one by one and joins them with commas.
 */
const dataloaderCacheKeyParts = ({
  collectionSlug,
  currentDepth,
  depth,
  draft,
  fallbackLocale,
  locale,
  overrideAccess,
  populate,
  select,
  showHiddenFields,
  transactionID,
}: Omit<CreateCacheKeyArgs, 'docID'>) => ({
  head: JSON.stringify([transactionID, collectionSlug]).slice(0, -1) + ',',
  tail:
    ',' +
    JSON.stringify([
      depth,
      currentDepth,
      locale,
      fallbackLocale,
      overrideAccess,
      showHiddenFields,
      draft,
      select,
      populate,
    ]).slice(1),
})
