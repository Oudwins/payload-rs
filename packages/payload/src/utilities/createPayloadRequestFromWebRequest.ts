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
 * which is built here directly; any other query goes through qs.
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

  return qs.parse(search, {
    allowEmptyArrays: true,
    arrayLimit: 1000,
    depth: 10,
    ignoreQueryPrefix: true,
  })
}
