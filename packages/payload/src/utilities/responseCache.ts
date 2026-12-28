/**
 * The REST response cache (opt-in per collection / global: `responseCache: true`, or
 * `PAYLOAD_RESPONSE_CACHE`): `handleEndpoints` keeps the response of a REST `GET` find, findByID,
 * count (and a global's `GET`) and serves it again to the same request without running it, until a
 * write to anything the request read. The database adapter provides the store and its
 * invalidation (`adapter[responseCacheKey]`; MongoDB: the read cache, packages/engine-rs/src/
 * mongo-driver/readCache.ts): while a request runs, the store records every read of the process
 * with the write generations of the collections read, and keeps the response only if none of them
 * changed by the time the response is complete.
 *
 * The key is everything a response can depend on besides the data: the method, the full URL, the
 * handler's path / base path / instance key, and a hash of every request header (credentials,
 * cookies, `Accept-Language`, `Origin`, and any header a hook reads). A hit returns the kept status,
 * status text, headers and body bytes as the miss returned them; no hook, access function, auth
 * strategy, population or error handler runs.
 *
 * A kept response's body is served without copying it per request: its `Response` streams one
 * chunk, a copy of the kept bytes (`shared`) that every hit hands out (a copy per hit allocated a
 * body-sized `ArrayBuffer` per request, whose external-memory pressure started V8 major GCs of
 * the whole heap). The kept bytes themselves never leave the store: before each hit `shared` is
 * compared with them and copied again if a consumer wrote to or transferred its chunk.
 */
import { hash } from 'crypto'

import type { PayloadHandler, SanitizedConfig } from '../config/types.js'
import type { Payload, PayloadRequest } from '../types/index.js'

import { countHandler } from '../collections/endpoints/count.js'
import { findHandler } from '../collections/endpoints/find.js'
import { findByIDHandler } from '../collections/endpoints/findByID.js'
import { findOneHandler } from '../globals/endpoints/findOne.js'
import { getPayload } from '../index.js'
import { formatAdminURL, stripTrailingSlash } from './formatAdminURL.js'
import { parseCookies } from './parseCookies.js'

/** A response as the store keeps it. */
export type CachedResponse = {
  /** the body bytes as the miss returned them (never handed out) */
  body: Uint8Array
  /** wall-clock time (ms) after which it is not served (the request's token expires) */
  expiresAt?: number
  headers: [string, string][]
  /** the copy of `body` hits hand out as their body's chunk (`bodyOf`) */
  shared: Uint8Array
  status: number
  statusText: string
}

/** What a database adapter's response cache provides (`adapter[responseCacheKey]`). */
export type ResponseCacheStore = {
  /** Starts recording what the process reads; `undefined` when the store does not serve now. */
  begin: () => object | undefined
  /** Stops recording (the response is not kept). */
  end: (recording: object) => void
  /** The response kept under `key`, if still current. */
  get: (key: string) => CachedResponse | undefined
  /** Keeps `response` if nothing the recording saw being read changed since it was read. */
  set: (key: string, recording: object, response: CachedResponse) => void
}

export const responseCacheKey = Symbol.for('payload.responseCache')

/** Marks a request `handleEndpoints` built from a request body (method override): not cached. */
export const fromRequestBody = Symbol.for('payload.responseCache.fromRequestBody')

/** A request whose response may be kept (`lookupResponse`). */
export type ResponseCacheRequest = {
  key: string
  recording: object
  store: ResponseCacheStore
}

/** The handlers whose `GET` responses are kept. */
const cacheableHandlers = new Set<PayloadHandler>([
  countHandler,
  findByIDHandler,
  findHandler,
  findOneHandler,
])

let parsedEnv: { slugs: '*' | Set<string>; value: string | undefined } | undefined

/**
 * `PAYLOAD_RESPONSE_CACHE`: `true` / `*` (every collection and global) or a comma-separated list
 * of collection and global slugs (for deployments that cannot change their config).
 */
const envSlugs = (): '*' | Set<string> => {
  const value = process.env.PAYLOAD_RESPONSE_CACHE
  if (parsedEnv && parsedEnv.value === value) {
    return parsedEnv.slugs
  }
  const text = value?.trim() ?? ''
  const slugs =
    text === 'true' || text === '*'
      ? '*'
      : new Set(
          text
            .split(',')
            .map((slug) => slug.trim())
            .filter(Boolean),
        )
  parsedEnv = { slugs, value }
  return slugs
}

const isOptedIn = (entity: { responseCache?: boolean; slug: string }) => {
  if (entity.responseCache === true) {
    return true
  }
  const slugs = envSlugs()
  return slugs === '*' || slugs.has(entity.slug)
}

/**
 * Per `handleEndpoints` config argument: whether its instance can keep responses (an opted-in
 * collection or global and an adapter with a store), known after its first request.
 */
const enabledConfigs = new WeakMap<object, boolean>()

/** Whether `handleEndpoints` looks up responses for `config`. */
export const mayCacheResponses = (config: object) => enabledConfigs.get(config) === true

const storeOf = (payload: Payload) =>
  (payload.db as unknown as Record<symbol, ResponseCacheStore | undefined>)[responseCacheKey]

/** Records whether `config`'s instance `payload` can keep responses (once per config). */
export const noteResponseCacheConfig = (config: object, payload: Payload) => {
  if (!enabledConfigs.has(config)) {
    enabledConfigs.set(
      config,
      storeOf(payload) !== undefined &&
        (payload.config.collections.some(isOptedIn) || payload.config.globals.some(isOptedIn)),
    )
  }
}

/** The opted-in collection or global `pathname` addresses, if any. */
const optedInEntity = ({ config, pathname }: { config: SanitizedConfig; pathname: string }) => {
  const baseAPIPath = stripTrailingSlash(formatAdminURL({ apiRoute: config.routes.api, path: '' }))
  const path = stripTrailingSlash(pathname)
  if (!path.startsWith(`${baseAPIPath}/`)) {
    return undefined
  }
  const segments = path.slice(baseAPIPath.length + 1).split('/')
  if (segments[0] === 'globals') {
    const global = config.globals.find((each) => each.slug === segments[1])
    return global && isOptedIn(global) ? global : undefined
  }
  const collection = config.collections.find((each) => each.slug === segments[0])
  return collection && isOptedIn(collection) ? collection : undefined
}

/**
 * The cache lookup of a `GET` request, before anything of it runs (auth included): the kept
 * response, or the recording of a request whose response may be kept, or `undefined`.
 */
export const lookupResponse = async ({
  basePath,
  config: configArg,
  path,
  payloadInstanceCacheKey,
  request,
}: {
  basePath: string
  config: Promise<SanitizedConfig> | SanitizedConfig
  path?: string
  payloadInstanceCacheKey?: string
  request: Request
}): Promise<Response | ResponseCacheRequest | undefined> => {
  if (request.body !== null || fromRequestBody in request) {
    return undefined
  }
  // (createPayloadRequestFromWebRequest's call: the same instance)
  const payload: Payload = await getPayload({
    config: configArg,
    cron: true,
    key: payloadInstanceCacheKey,
  })
  const store = storeOf(payload)
  if (!store) {
    return undefined
  }
  if (!optedInEntity({ config: payload.config, pathname: path ?? new URL(request.url).pathname })) {
    return undefined
  }
  const headers: string[] = []
  request.headers.forEach((value, name) => {
    headers.push(name, value)
  })
  const key = `${request.method} ${request.url}\n${path ?? ''}\n${basePath}\n${
    payloadInstanceCacheKey ?? ''
  }\n${hash('sha256', headers.join('\n'), 'base64')}`
  const kept = store.get(key)
  if (kept) {
    return new Response(bodyOf(kept), {
      headers: kept.headers,
      status: kept.status,
      statusText: kept.statusText,
    })
  }
  const recording = store.begin()
  return recording && { key, recording, store }
}

/**
 * A hit's body: a stream of `kept.shared`, made equal to the kept bytes first (a consumer of an
 * earlier hit may have written to its chunk or transferred its buffer).
 */
const bodyOf = (kept: CachedResponse) => {
  const { body } = kept
  if (kept.shared.byteLength !== body.byteLength || Buffer.compare(kept.shared, body) !== 0) {
    kept.shared = body.slice()
  }
  const chunk = kept.shared
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunk.byteLength > 0) {
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })
}

/** The `exp` (ms) of a JWT, `null` if it is not one, `undefined` without an expiry. */
const tokenExpiry = (token: string): null | number | undefined => {
  const parts = token.split('.')
  if (parts.length !== 3) {
    return null
  }
  try {
    const { exp } = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'))
    return typeof exp === 'number' ? exp * 1000 : undefined
  } catch {
    return null
  }
}

/**
 * When a response to `req` may be served until (ms; `undefined`: no limit), `false` if it must not
 * be kept: a request carrying a token (the `Authorization` header's `JWT` / `Bearer` token, the
 * auth cookie) is kept only when it authenticated, and only until the token expires.
 */
const credentialExpiry = (req: PayloadRequest): false | number | undefined => {
  const authorization = req.headers.get('Authorization')
  const tokens = [
    authorization?.startsWith('JWT ') ? authorization.slice(4) : undefined,
    authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined,
    req.headers.has('Cookie')
      ? parseCookies(req.headers).get(`${req.payload.config.cookiePrefix}-token`)
      : undefined,
  ].filter((token): token is string => Boolean(token))
  if (tokens.length === 0) {
    return undefined
  }
  if (!req.user) {
    return false
  }
  let expiresAt: number | undefined
  for (const token of tokens) {
    const exp = tokenExpiry(token)
    if (typeof exp === 'number') {
      expiresAt = expiresAt === undefined ? exp : Math.min(expiresAt, exp)
    }
  }
  return expiresAt
}

/**
 * For a request with a recording, the response `handleEndpoints` returns when it keeps it: the
 * same status, headers and body bytes, kept in the store when it is the `200` of a cacheable
 * handler (or findByID's `404 Not Found`) without a `Set-Cookie` header; `undefined` (recording
 * ended) for any other.
 */
export const keepResponse = async ({
  cached,
  handler,
  headers,
  req,
  response,
}: {
  cached: ResponseCacheRequest
  handler: PayloadHandler | undefined
  headers: Headers
  req: PayloadRequest | undefined
  response: Response
}): Promise<Response | undefined> => {
  const expiresAt = req && handler && cacheableHandlers.has(handler) ? credentialExpiry(req) : false
  if (
    expiresAt === false ||
    !(response.status === 200 || (response.status === 404 && handler === findByIDHandler)) ||
    headers.has('set-cookie')
  ) {
    cached.store.end(cached.recording)
    return undefined
  }
  const body = new Uint8Array(await response.arrayBuffer())
  const list: [string, string][] = []
  headers.forEach((value, name) => {
    list.push([name, value])
  })
  const kept: CachedResponse = {
    body,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    headers: list,
    shared: body.slice(),
    status: response.status,
    statusText: response.statusText,
  }
  cached.store.set(cached.key, cached.recording, kept)
  return new Response(bodyOf(kept), {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}
