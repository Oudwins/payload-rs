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

    const batchByFindArgs: Record<string, string[]> = {}

    const splitKey = keySplitter()

    for (const key of keys) {
      let collection
      let id
      let batchKey
      const split = splitKey(key)
      if (split) {
        ;({ id, batchKey, collection } = split)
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
        batchKey = JSON.stringify(batchKeyArray)
      }

      const idType = payload.collections?.[collection]?.customIDType || payload.db.defaultIDType
      const sanitizedID = idType === 'number' ? parseFloat(id) : id

      if (isValidID(sanitizedID, idType)) {
        const batch = batchByFindArgs[batchKey]
        if (batch) {
          batch.push(sanitizedID)
        } else {
          batchByFindArgs[batchKey] = [sanitizedID]
        }
      }
    }

    // Run find requests one after another, so as to not hang transactions
    let keyIndexes: Map<string, number> | undefined

    for (const [batchKey, ids] of Object.entries(batchByFindArgs)) {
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
      let keyOf: ((docID: number | string) => string) | undefined
      for (const doc of result.docs) {
        // nothing runs between the iterations: only the ID differs between the keys
        keyOf ??= dataloaderCacheKeyOf({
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
        const docKey = keyOf(doc.id)
        keyIndexes ??= firstIndexes(keys)
        const docsIndex = keyIndexes.get(docKey) ?? -1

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
 * The collection, ID and batch key (`JSON.stringify` of the parsed key without its ID) of the
 * keys of one batch, without parsing their `select` and `populate` per key, or `undefined` for a
 * key to parse. A key `[transactionID, collection, id, ...rest]` (`createDataloaderCacheKey`)
 * whose first three elements are JSON primitives and whose `rest` text is the JSON of its own
 * parsed values (checked once per distinct `rest`; keys of a batch mostly differ only in their
 * ID) has the batch key `[transactionID, collection` + `rest`.
 */
const keySplitter = () => {
  const restIsJSON = new Map<string, boolean>()
  let lastRest: string | undefined
  let lastRestIsJSON = false
  return (key: string) => {
    if (typeof key !== 'string' || key.charCodeAt(0) !== 91 /* [ */) {
      return undefined
    }
    let end = 0
    for (let element = 0; element < 3; element++) {
      end = primitiveEnd(key, end + 1)
      if (end < 0 || key.charCodeAt(end) !== 44 /* , */) {
        return undefined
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
    let head: unknown
    try {
      head = JSON.parse(`${key.slice(0, end)}]`)
    } catch {
      return undefined
    }
    if (!Array.isArray(head) || head.length !== 3) {
      return undefined
    }
    const [transactionID, collection, id] = head
    return {
      id,
      batchKey: JSON.stringify([transactionID, collection]).slice(0, -1) + rest,
      collection,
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

/**
 * `(docID) => createDataloaderCacheKey({ ...args, docID })` for these `args` as they are now: the
 * JSON of everything but the ID is built once. `JSON.stringify` serializes array elements one by
 * one and joins them with commas.
 */
const dataloaderCacheKeyOf = ({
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
}: Omit<CreateCacheKeyArgs, 'docID'>) => {
  const head = JSON.stringify([transactionID, collectionSlug]).slice(0, -1) + ','
  const tail =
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
    ]).slice(1)
  return (docID: number | string) => head + JSON.stringify([docID]).slice(1, -1) + tail
}
