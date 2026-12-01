/**
 * The GraphQL byte lane's relationship fields (FUSE_CONTRACT.md section 14), the TS side: the
 * request parts the core needs to load them as Payload's relationship / upload resolvers do
 * (packages/graphql `schema/fieldToSchemaMap.ts`), and the `req` mutations those loads' nested
 * finds leave, replayed from the core's result.
 *
 * Each resolver loads its ids through `req.payloadDataLoader` with `createDataloaderCacheKey({
 * depth: 0, currentDepth: 0, overrideAccess: false, showHiddenFields: false, select: undefined,
 * draft: Boolean(args.draft ?? req.query?.draft), locale: args.locale || req.locale,
 * fallbackLocale: args.fallbackLocale || req.fallbackLocale, transactionID })`; `batchAndLoadDocs`
 * runs one `payload.find` per group of a batch, whose `createPayloadRequest` sets `req.locale`,
 * `req.fallbackLocale` (sanitized), `req.transactionID` (`null`) and `req.query.depth` (`0`).
 *
 * Served only where the core reproduces that exactly: a payload dataloader unused so far, no
 * transaction, every load at the request's locale (so `req.locale` never changes), and related
 * collections the population lane serves without `overrideAccess` (compiled or default read
 * access, compiled field access, no hooks, no `defaultSort`, no join fields). The core models how
 * the nested finds change `req.fallbackLocale` (`grel.t`: `sanitizeFallbackLocale` of each value a
 * key can hold).
 */
import type { FusedTarget } from './targets.js'

import { hasDraftsEnabled } from '../../../payload/src/utilities/getVersionsConfig.js'
import { sanitizeFallbackLocale } from '../../../payload/src/utilities/sanitizeFallbackLocale.js'
import { laneRequestSpec, requestSnapshotText } from '../compile/index.js'
import { laneFieldAccess, laneFunctionID } from './access.js'
import { hasJoins } from './joins.js'
import {
  canonicalResult,
  isFreshDataLoader,
  keepsAccessRequest,
  relatedEntry,
  replayNestedFinds,
} from './populate.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

/** The relationship fields of a GraphQL byte lane plan (packages/graphql `utilities/byteLane.ts`). */
export type GraphQLRelations = {
  /** per relationship field node of the plan (`site`): its arguments (`getArgumentValues`) */
  sites: Record<string, unknown>[]
  /** the collections the relationship fields load */
  slugs: string[]
}

/** What replaying the nested finds' `req` mutations needs. */
type RelationsContext = { payload: Any; req: Any }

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
  const { req } = operationArgs
  const payload = req.payload
  if (!req.i18n || req.transactionID != null) {
    return 'graphql:rel:req'
  }
  if (!isFreshDataLoader(req.payloadDataLoader)) {
    return 'graphql:rel:dataloader'
  }
  if (!keepsAccessRequest(req)) {
    return 'graphql:rel:access:req'
  }
  const localization = payload.config.localization
  const { locale } = req
  if (localization && (typeof locale !== 'string' || locale === 'all' || locale === '*')) {
    return 'graphql:rel:locale'
  }
  const draft = req.query?.draft
  const fallback = jsonText(req.fallbackLocale)
  const fallbacks = [fallback]
  const sites: [boolean, null | string][] = []
  for (const args of relations.sites) {
    // a load at another locale: its nested find changes `req.locale` for the loads after it
    if (args.locale && args.locale !== locale) {
      return 'graphql:rel:locale'
    }
    const siteFallback = args.fallbackLocale ? jsonText(args.fallbackLocale) : null
    if (siteFallback !== null) {
      fallbacks.push(siteFallback)
    }
    sites.push([Boolean(args.draft ?? draft), siteFallback])
  }
  // `sanitizeFallbackLocale` of every `fallbackLocale` a key can hold: the arguments, the
  // request's, and what the nested finds set `req.fallbackLocale` to
  let sanitized: [string, string][] | null = null
  if (localization) {
    sanitized = []
    const seen = new Set<string>()
    for (let index = 0; index < fallbacks.length; index++) {
      const text = fallbacks[index]!
      if (seen.has(text)) {
        continue
      }
      seen.add(text)
      const result = jsonText(
        sanitizeFallbackLocale({ fallbackLocale: JSON.parse(text), locale, localization }),
      )
      sanitized.push([text, result])
      fallbacks.push(result)
    }
  }
  const related: Record<string, unknown> = {}
  const functionIDs = new Map<unknown, number>()
  for (const slug of relations.slugs) {
    const collection = Object.hasOwn(payload.collections, slug)
      ? payload.collections[slug]
      : undefined
    // `sanitizeJoinQuery` of a nested find reads the joined collections' access
    if (!collection || hasJoins(collection.config)) {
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
    related[slug] = {
      ...entry.json,
      access,
      drafts: hasDraftsEnabled(collection.config),
      ...(fieldAccess.length > 0 ? { fieldAccess } : {}),
    }
  }
  const population = JSON.stringify({
    draft: false,
    joins: false,
    locale,
    related,
    req: { fallbackLocale: req.fallbackLocale, locale, payloadAPI: req.payloadAPI },
  })
  const accessReq = requestSnapshotText(req, laneRequestSpec(functionIDs.keys()))
  const loads = JSON.stringify({ f: fallback, s: sites, t: sanitized })
  return {
    context: { payload, req },
    text: `,"gpop":${population.slice(0, -1)},"accessReq":${accessReq}},"grel":${loads}`,
  }
}

/**
 * The response body of a byte lane result with relationship loads, after replaying the `req`
 * mutations of the nested finds that ran (`#{"n":[0,...],"r":body}`, crates/payload-fuse
 * `graphql::write_response`).
 */
export const settleGraphQLRelations = <T extends string | Uint8Array<ArrayBuffer>>(
  result: T,
  context: RelationsContext,
) => {
  if (typeof result !== 'string') {
    const { depths, result: body } = canonicalResult(result)
    replayNestedFinds(depths, context)
    return body
  }
  if (result.charCodeAt(0) !== 35 /* # */) {
    return result
  }
  const close = result.indexOf(']', 7)
  const depths: number[] = JSON.parse(result.slice(6, close + 1))
  replayNestedFinds(depths, context)
  return result.slice(close + 6, -1)
}
