import { initI18n } from '@payloadcms/translations'
import * as qs from 'qs-esm'

import type { SanitizedConfig } from '../config/types.js'
import type { TypedFallbackLocale, TypedLocale } from '../index.js'
import type { PayloadRequest } from '../types/index.js'

import { executeAuthStrategies } from '../auth/executeAuthStrategies.js'
import { getPayload } from '../index.js'
import { sanitizeLocales } from './addLocalesToRequest.js'
import { createPayloadRequest } from './createPayloadRequest.js'
import { formatAdminURL } from './formatAdminURL.js'
import { getRequestLanguage } from './getRequestLanguage.js'
import { parseCookies } from './parseCookies.js'

type Args = {
  canSetHeaders?: boolean
  config: Promise<SanitizedConfig> | SanitizedConfig
  params?: {
    collection: string
  }
  payloadInstanceCacheKey?: string
  request: Request
}

export const createPayloadRequestFromWebRequest = async ({
  canSetHeaders,
  config: configPromise,
  params,
  payloadInstanceCacheKey,
  request,
}: Args): Promise<PayloadRequest> => {
  const cookies = parseCookies(request.headers)
  const payload = await getPayload({
    config: configPromise,
    cron: true,
    key: payloadInstanceCacheKey,
  })

  const { config } = payload
  const localization = config.localization

  const urlProperties = new URL(request.url)
  const { pathname, searchParams } = urlProperties

  const isGraphQL =
    !config.graphQL.disable &&
    pathname ===
      formatAdminURL({
        apiRoute: config.routes.api,
        path: config.routes.graphQL as `/${string}`,
      })

  const language = getRequestLanguage({
    config,
    cookies,
    headers: request.headers,
  })

  const i18n = await initI18n({
    config: config.i18n,
    context: 'api',
    language,
  })

  let locale = searchParams.get('locale')

  const { search: queryToParse } = urlProperties

  const query = queryToParse ? parseQuery(queryToParse) : {}

  const fallbackFromRequest = (query.fallbackLocale ||
    searchParams.get('fallback-locale') ||
    searchParams.get('fallbackLocale')) as TypedFallbackLocale

  let fallbackLocale = fallbackFromRequest

  if (localization) {
    const locales = sanitizeLocales({
      fallbackLocale: fallbackLocale!,
      locale: locale!,
      localization,
    })

    fallbackLocale = locales.fallbackLocale!
    locale = locales.locale!
  }

  Object.assign(request, {
    hash: urlProperties.hash,
    host: urlProperties.host,
    href: urlProperties.href,
    i18n,
    origin: urlProperties.origin,
    pathname: urlProperties.pathname,
    payloadAPI: isGraphQL ? 'GraphQL' : 'REST',
    payloadUploadSizes: {},
    port: urlProperties.port,
    protocol: urlProperties.protocol,
    query,
    routeParams: params || {},
    search: urlProperties.search,
    searchParams: urlProperties.searchParams,
    transactionID: undefined,
  })

  const req = await createPayloadRequest({
    fallbackLocale: fallbackLocale as false | TypedLocale | undefined,
    locale: locale ?? undefined,
    payload,
    req: request,
  })

  Object.assign(req, {
    fallbackLocale,
    locale,
  })

  const { responseHeaders, user } = await executeAuthStrategies({
    canSetHeaders,
    headers: req.headers,
    isGraphQL,
    payload,
    req,
  })

  req.user = user

  if (responseHeaders) {
    req.responseHeaders = responseHeaders
  }

  return req
}

/**
 * `?name=value&...` pairs whose names and values hold no character qs decodes (`%`, `+`) or reads
 * as structure (`[`, `]`, `.`, `&`, `=`), short enough to stay under qs's parameter limit.
 */
const flatQuery = /^\?[\w-]+=[\w.,~-]*(?:&[\w-]+=[\w.,~-]*)*$/

/**
 * `qs.parse(search, ...)` with the request's options. A flat query with distinct names that are
 * not `Object.prototype` properties (which qs drops) parses to `{ name: value }` in query order,
 * which is built here directly; any other query goes through qs, or is a copy of its result for
 * a recently parsed string (`parsedQueries`).
 */
const parseQuery = (search: string) => {
  if (search.length <= 2000 && flatQuery.test(search)) {
    const query: Record<string, string> = {}
    let isFlat = true

    for (const part of search.slice(1).split('&')) {
      const separator = part.indexOf('=')
      const name = part.slice(0, separator)

      if (
        Object.prototype.hasOwnProperty.call(Object.prototype, name) ||
        Object.prototype.hasOwnProperty.call(query, name)
      ) {
        isFlat = false
        break
      }

      query[name] = part.slice(separator + 1)
    }

    if (isFlat) {
      return query
    }
  }

  // qs drops the keys named like `Object.prototype`'s own properties
  if (!samePrototypeNames()) {
    parsedQueries.clear()
    prototypeNames = Object.getOwnPropertyNames(Object.prototype)
  }

  const cached = parsedQueries.get(search)

  if (cached) {
    // most recently used last
    parsedQueries.delete(search)
    parsedQueries.set(search, cached)

    if (cached.query === undefined) {
      return qsParse(search)
    }

    const query = cloneQuery(cached.query)

    if (cached.checks > 0) {
      cached.checks--
      const parsed = qsParse(search)

      if (!sameQuery(parsed, query)) {
        cached.query = undefined
        return parsed
      }
    }

    return query
  }

  const parsed = qsParse(search)

  if (search.length <= parsedQueryMaxLength) {
    parsedQueries.set(search, {
      checks: parsedQueryChecks,
      query: isQuery(parsed) ? deepFreeze(cloneQuery(parsed)) : undefined,
    })

    if (parsedQueries.size > parsedQueriesLimit) {
      parsedQueries.delete(parsedQueries.keys().next().value!)
    }
  }

  return parsed
}

const qsParse = (search: string) =>
  qs.parse(search, {
    allowEmptyArrays: true,
    arrayLimit: 1000,
    depth: 10,
    ignoreQueryPrefix: true,
  })

type ParsedQuery = ReturnType<typeof qsParse>

/**
 * The `qs.parse` results of the most recently used query strings that go through qs, up to 16 KB
 * long (least recently used first), frozen: each request gets its own copy, which it may change.
 * The copies of an entry's first `parsedQueryChecks` uses are compared with `qs.parse`; `query` is
 * `undefined` for a string whose copy differed (or whose result holds anything but strings, arrays
 * and objects).
 */
const parsedQueries = new Map<string, { checks: number; query: ParsedQuery | undefined }>()
const parsedQueriesLimit = 256
const parsedQueryMaxLength = 16384
const parsedQueryChecks = 4

/** `Object.prototype`'s own property names when the entries of `parsedQueries` were parsed. */
let prototypeNames = Object.getOwnPropertyNames(Object.prototype)

const samePrototypeNames = () => {
  const names = Object.getOwnPropertyNames(Object.prototype)
  return (
    names.length === prototypeNames.length && names.every((name, i) => name === prototypeNames[i])
  )
}

/** Strings, and arrays and objects of those (`Object.prototype` or `null` prototypes). */
const isQuery = (value: unknown): boolean => {
  if (typeof value === 'string') {
    return true
  }
  if (Array.isArray(value)) {
    return Object.getPrototypeOf(value) === Array.prototype && value.every(isQuery)
  }
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).every(
      (key) =>
        typeof key === 'string' &&
        key !== '__proto__' &&
        Object.getOwnPropertyDescriptor(value, key)!.enumerable === true &&
        'value' in Object.getOwnPropertyDescriptor(value, key)! &&
        isQuery(value[key as keyof typeof value]),
    )
  )
}

/** A copy of a query `isQuery` accepts: same key order, array holes and prototypes. */
const cloneQuery = <T>(value: T): T => {
  if (typeof value !== 'object' || value === null) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(cloneQuery) as T
  }
  const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
  for (const key of Object.keys(value)) {
    copy[key] = cloneQuery(value[key as keyof T])
  }
  return copy
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value)) {
      deepFreeze(value[key as keyof T])
    }
    Object.freeze(value)
  }
  return value
}

/** Equal queries: same key order, values, array holes and prototypes. */
const sameQuery = (a: unknown, b: unknown): boolean => {
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return a === b
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
    return false
  }
  if (Array.isArray(a) && (!Array.isArray(b) || a.length !== b.length)) {
    return false
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  return (
    keysA.length === keysB.length &&
    keysA.every(
      (key, i) => key === keysB[i] && sameQuery(a[key as keyof typeof a], b[key as keyof typeof b]),
    )
  )
}
