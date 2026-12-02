/**
 * The GraphQL byte lane's relationship fields (FUSE_CONTRACT.md section 14), the TS side: the
 * request parts the core needs to load them as Payload's relationship / upload resolvers do
 * (packages/graphql `schema/fieldToSchemaMap.ts`), and the request mutations those loads' nested
 * finds leave, replayed from the core's result.
 *
 * Each resolver loads its ids through `context.req.payloadDataLoader` with
 * `createDataloaderCacheKey({ depth: 0, currentDepth: 0, overrideAccess: false,
 * showHiddenFields: false, select: undefined, draft: Boolean(args.draft ?? req.query?.draft),
 * locale: args.locale || req.locale, fallbackLocale: args.fallbackLocale || req.fallbackLocale,
 * transactionID: req.transactionID })`, where `context.req` is the root resolver's
 * `isolateObjectProperty` proxy (its own `locale`, `fallbackLocale`, `transactionID`).
 * `batchAndLoadDocs` runs one `payload.find` per group of a batch with the request the dataloader
 * was made for (the proxy's target), whose `createPayloadRequest` sets that request's `locale`,
 * `fallbackLocale` (sanitized), `transactionID` (`null`, from the key) and `query.depth` (`0`): the
 * keys, read through the proxy, never see those changes.
 *
 * Served only where the core reproduces that exactly: a payload dataloader unused so far, no
 * transaction, every load at the request's locale, and related collections the population lane
 * serves without `overrideAccess` (compiled or default read access, compiled field access, no
 * hooks, no `defaultSort`; a join field's collection with compiled read access, which the nested
 * finds' `sanitizeJoinQuery` calls).
 */
import type { FusedTarget } from './targets.js'

import { createPayloadRequest } from '../../../payload/src/utilities/createPayloadRequest.js'
import { hasDraftsEnabled } from '../../../payload/src/utilities/getVersionsConfig.js'
import { sanitizeFallbackLocale } from '../../../payload/src/utilities/sanitizeFallbackLocale.js'
import { laneRequestSpec, requestSnapshotText } from '../compile/index.js'
import { laneFieldAccess, laneFunctionID } from './access.js'
import { isFreshDataLoader, keepsAccessRequest, relatedEntry } from './populate.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

/** The relationship fields of a GraphQL byte lane plan (packages/graphql `utilities/byteLane.ts`). */
export type GraphQLRelations = {
  /** per relationship field node of the plan (`site`): its arguments (`getArgumentValues`) */
  sites: Record<string, unknown>[]
  /** the collections the relationship fields load */
  slugs: string[]
}

/** What replaying the nested finds' request mutations needs. */
type RelationsContext = {
  /** the keys' `locale` */
  locale: Any
  payload: Any
  /** the request the dataloader was made for */
  req: Any
}

/** The proxies `isolateObjectProperty` created, with their targets (payload, shared). */
const isolatedObjects = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('payload.isolateObjectProperty')
] ??= new WeakMap()) as WeakMap<object, { keys: PropertyKey[]; target: object }>

/**
 * The request under the root resolver's `isolateObjectProperty` proxy, which keeps its own
 * `locale` and `fallbackLocale` (`undefined`: `req` is not one).
 */
const isolatedTarget = (req: Any) => {
  const isolated = isolatedObjects.get(req)
  if (!isolated || !isolated.keys.includes('locale') || !isolated.keys.includes('fallbackLocale')) {
    return undefined
  }
  let target: Any = isolated.target
  for (let entry = isolatedObjects.get(target); entry; entry = isolatedObjects.get(target)) {
    target = entry.target
  }
  return target
}

/** `JSON.stringify` of `value` as an element of a JSON array (`undefined` as `null`). */
const jsonText = (value: unknown) => JSON.stringify([value]).slice(1, -1)

/**
 * The request's `"gpop"` / `"grel"` parts for the relationship loads of an operation with
 * `operationArgs` on `target` (`text`, to append to the request object), or the guard reason.
 */
export const graphQLRelationsRequest = ({
  operationArgs,
  relations,
  target,
}: {
  operationArgs: Any
  relations: GraphQLRelations
  target: FusedTarget
}): { context: RelationsContext; text: string } | string => {
  // the resolvers' `context.req`, and the request the nested finds run with
  const { req } = operationArgs
  const loaderReq = isolatedTarget(req)
  const payload = req.payload
  if (!loaderReq || !loaderReq.i18n || req.transactionID != null) {
    return 'graphql:rel:req'
  }
  if (!isFreshDataLoader(loaderReq.payloadDataLoader)) {
    return 'graphql:rel:dataloader'
  }
  if (!keepsAccessRequest(loaderReq)) {
    return 'graphql:rel:access:req'
  }
  const localization = payload.config.localization
  const { locale } = req
  if (localization && (typeof locale !== 'string' || locale === 'all' || locale === '*')) {
    return 'graphql:rel:locale'
  }
  const draft = req.query?.draft
  const fallback = jsonText(req.fallbackLocale)
  const fallbacks = new Set([fallback])
  const sites: [boolean, null | string][] = []
  for (const args of relations.sites) {
    // a load at another locale: its nested find reads at that locale
    if (args.locale && args.locale !== locale) {
      return 'graphql:rel:locale'
    }
    const siteFallback = args.fallbackLocale ? jsonText(args.fallbackLocale) : null
    if (siteFallback !== null) {
      fallbacks.add(siteFallback)
    }
    sites.push([Boolean(args.draft ?? draft), siteFallback])
  }
  // what each `fallbackLocale` a key can hold sanitizes to in the nested find (`req.locale` is
  // the key's `locale`)
  const sanitized = localization
    ? [...fallbacks].map((text) => [
        text,
        jsonText(
          sanitizeFallbackLocale({ fallbackLocale: JSON.parse(text), locale, localization }),
        ),
      ])
    : null
  const related: Record<string, unknown> = {}
  const functionIDs = new Map<unknown, number>()
  for (const slug of relations.slugs) {
    const collection = Object.hasOwn(payload.collections, slug)
      ? payload.collections[slug]
      : undefined
    if (!collection) {
      return 'graphql:rel:collection'
    }
    const entry = relatedEntry({
      slug,
      draft: false,
      isGraphQL: true,
      overrideAccess: false,
      payload,
      populate: undefined,
      req,
      target,
    })
    if (entry === undefined) {
      return 'graphql:rel:unserved'
    }
    if (typeof entry === 'string') {
      return `graphql:rel:${entry}`
    }
    const access = laneFunctionID(entry.plan.access, functionIDs)
    if (typeof access === 'string') {
      return `graphql:rel:access:${access}`
    }
    const fieldAccess = laneFieldAccess(entry.plan.fieldAccess, functionIDs)
    if (typeof fieldAccess === 'string') {
      return `graphql:rel:${fieldAccess}`
    }
    // the joined collections' read access of the nested finds' `sanitizeJoinQuery`
    const joinAccess = []
    for (const { slug: joinedSlug, fn, result } of entry.joinAccess) {
      const id = laneFunctionID(fn, functionIDs)
      if (typeof id === 'string') {
        return `graphql:rel:joins:access:${id}`
      }
      joinAccess.push({ id, slug: joinedSlug, result })
    }
    related[slug] = {
      ...entry.json,
      access,
      drafts: hasDraftsEnabled(collection.config),
      ...(fieldAccess.length > 0 ? { fieldAccess } : {}),
      ...(joinAccess.length > 0 ? { joinAccess } : {}),
    }
  }
  const population = JSON.stringify({
    draft: false,
    joins: false,
    locale,
    related,
    req: { fallbackLocale: req.fallbackLocale, locale, payloadAPI: req.payloadAPI },
  })
  // the access functions' `req` (the core sets what the nested finds change: `query.depth`,
  // `fallbackLocale`, `transactionID`)
  const accessReq = requestSnapshotText(req, laneRequestSpec(functionIDs.keys()))
  const loads = JSON.stringify({ f: fallback, s: sites, t: sanitized })
  return {
    context: { locale, payload, req: loaderReq },
    text: `,"gpop":${population.slice(0, -1)},"accessReq":${accessReq}},"grel":${loads}`,
  }
}

const decoder = new TextDecoder()

/**
 * The response body of a byte lane result with relationship loads (`#[fallback,...]\n` + body
 * when nested finds ran, crates/payload-fuse `graphql::write_response`), after replaying what each
 * nested find did to the dataloader's request: `batchAndLoadDocs`' `req.transactionID = null` and
 * `payload.find`'s `createPayloadRequest({ depth: 0, fallbackLocale, locale, req })`.
 */
export const settleGraphQLRelations = (
  result: string | Uint8Array<ArrayBuffer>,
  context: RelationsContext,
) => {
  if (typeof result === 'string') {
    if (result.charCodeAt(0) !== 35 /* # */) {
      return result
    }
    const end = result.indexOf('\n')
    replayNestedFinds(result.slice(1, end), context)
    return result.slice(end + 1)
  }
  if (result[0] !== 35 /* # */) {
    return result
  }
  const end = result.indexOf(10 /* \n */)
  replayNestedFinds(decoder.decode(result.subarray(1, end)), context)
  return result.subarray(end + 1)
}

/**
 * The nested finds' request mutations, from their keys' `fallbackLocale`s (`head`, JSON). Not in
 * the byte lane's shadow mode (`PAYLOAD_RS_GRAPHQL_BYTES=shadow`): graphql-js then runs the request
 * and its own loads make them, from the request as it was.
 */
const replayNestedFinds = (head: string, { locale, payload, req }: RelationsContext) => {
  if (process.env.PAYLOAD_RS_GRAPHQL_BYTES === 'shadow') {
    return
  }
  const fallbacks: Any[] = JSON.parse(head)
  for (const fallbackLocale of fallbacks) {
    req.transactionID = null
    void createPayloadRequest({ depth: 0, fallbackLocale, locale, payload, req }).catch(() => {})
  }
}
