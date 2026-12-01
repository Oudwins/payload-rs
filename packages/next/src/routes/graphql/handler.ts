import type { ExecutionArgs, GraphQLError, GraphQLFormattedError } from 'graphql'
import type { HandlerOptions } from 'graphql-http'
import type { FetchAPI } from 'graphql-http/lib/use/fetch'
import type { APIError, Payload, PayloadRequest, SanitizedConfig } from 'payload'

import {
  compareByteLaneShadow,
  configToSchema,
  graphQLByteLane,
  isValidForPayloadRules,
} from '@payloadcms/graphql'
import { execute } from 'graphql'
import { createHandler as createRawHandler } from 'graphql-http'
import { createHandler } from 'graphql-http/lib/use/fetch'
import {
  addDataAndFileToRequest,
  addLocalesToRequestFromData,
  createPayloadRequestFromWebRequest,
  headersWithCors,
  logError,
  mergeHeaders,
} from 'payload'
import {
  bytesBody,
  callUserFunction,
  httpStatus,
  isRustCoreEngine,
  skipCompilation,
} from 'payload/internal'

import {
  concatRules,
  isValidForDefaultRules,
  noRulesLeft,
  parseWithCache,
  validateWithCache,
} from './documentCache.js'

const handleError = async ({
  err,
  payload,
  req,
}: {
  err: GraphQLError
  payload: Payload
  req: PayloadRequest
}): Promise<GraphQLFormattedError> => {
  const status = (err.originalError as APIError).status || httpStatus.INTERNAL_SERVER_ERROR
  let errorMessage = err.message
  logError({ err, payload })

  // Internal server errors can contain anything, including potentially sensitive data.
  // Therefore, error details will be hidden from the response unless `config.debug` is `true`
  if (!payload.config.debug && status === httpStatus.INTERNAL_SERVER_ERROR) {
    errorMessage = 'Something went wrong.'
  }

  let response: GraphQLFormattedError = {
    extensions: {
      name: err?.originalError?.name || undefined,
      data: (err && err.originalError && (err.originalError as APIError).data) || undefined,
      stack: payload.config.debug ? err.stack : undefined,
      statusCode: status,
    },
    locations: err.locations,
    message: errorMessage,
    path: err.path,
  }

  await payload.config.hooks.afterError?.reduce(async (promise, hook) => {
    await promise

    const result = await callUserFunction(
      hook,
      undefined,
      [
        {
          context: req.context,
          error: err,
          graphqlResult: response,
          req,
          skipCompilation,
        },
      ],
      'hook',
    )

    if (result) {
      response = result.graphqlResult || response
    }
  }, Promise.resolve())

  return response
}

let cached = global._payload_graphql

if (!cached) {
  cached = global._payload_graphql = { graphql: null, promise: null }
}

export const getGraphql = async (config: Promise<SanitizedConfig> | SanitizedConfig) => {
  if (process.env.NODE_ENV === 'development') {
    cached = global._payload_graphql = { graphql: null, promise: null }
  }

  if (cached.graphql) {
    return cached.graphql
  }

  if (!cached.promise) {
    const resolvedConfig = await config
    cached.promise = new Promise((resolve) => {
      const schema = configToSchema(resolvedConfig)
      resolve(cached.graphql || schema)
    })
  }

  try {
    cached.graphql = await cached.promise
  } catch (e) {
    cached.promise = null
    throw e
  }

  return cached.graphql
}

type GraphQLRequestState = {
  context: { headers: Record<string, string>; req: PayloadRequest }
  payload: Payload
  req: PayloadRequest
}

/**
 * Per-request state of the graphql-http handler, keyed on the `Request` the handler receives
 * (graphql-http hands it back as `request.raw`), so one handler serves every request.
 */
const requestStates = new WeakMap<Request, GraphQLRequestState>()

/** The same states, keyed on their GraphQL context (graphql-http's `execute` receives it). */
const contextStates = new WeakMap<object, GraphQLRequestState>()

/**
 * The GraphQL byte lane (`graphQLByteLane`, packages/engine-rs/FUSE_CONTRACT.md section 13), on
 * the Rust engine's GraphQL path; `PAYLOAD_RS_GRAPHQL_BYTES=off` turns it off (perf variant
 * `rs-graphql-bytes-off`), `shadow` compares its body with graphql-http's response and sends the
 * latter.
 *
 * graphql-http parses, validates and answers every request as before; only its `execute` step
 * changes: for a request the lane serves, it returns `laneResult` instead of running graphql-js,
 * and the body graphql-http builds for it (`{"data":null}`, status 200, the accepted media type)
 * is replaced with the lane's body. A result without errors gets the same status and headers
 * whatever its data.
 */
const laneResult = Object.freeze({ data: null })

/** The lane's body for a request it served, and in shadow mode, per request state. */
const laneBodies = new WeakMap<GraphQLRequestState, string | Uint8Array<ArrayBuffer>>()
const laneShadows = new WeakMap<GraphQLRequestState, string | Uint8Array<ArrayBuffer>>()

const executeWithByteLane = async (args: ExecutionArgs) => {
  const mode = process.env.PAYLOAD_RS_GRAPHQL_BYTES
  const state =
    mode !== 'off' && typeof args.contextValue === 'object' && args.contextValue !== null
      ? contextStates.get(args.contextValue)
      : undefined

  // `payload.extensions` receives graphql-js' result
  if (!state || typeof state.payload.extensions === 'function') {
    return execute(args)
  }

  let body: Awaited<ReturnType<typeof graphQLByteLane>>

  try {
    body = await graphQLByteLane({ args, context: state.context })
  } catch {
    // a defect of the lane must not change the response: graphql-js answers
    body = undefined
  }

  if (body === undefined) {
    return execute(args)
  }

  if (mode === 'shadow') {
    laneShadows.set(state, body)
    return execute(args)
  }

  laneBodies.set(state, body)

  return laneResult
}

const isRustEngine = isRustCoreEngine()

/**
 * The Rust engine's GraphQL request path (off with `PAYLOAD_RS_GRAPHQL=off`, and with the
 * TypeScript engine, which keep upstream's path):
 * - Payload's own validation rules (query complexity, production introspection) are not run per
 *   request when their outcome for the document and the variables is remembered
 *   (`isValidForPayloadRules`; only without `config.graphQL.validationRules`).
 * - The response is built once from graphql-http's response tuple, instead of a `Response`
 *   whose body stream is wrapped into a second one. Status, headers and body bytes are the same.
 */
const isFastPath = () => isRustEngine && process.env.PAYLOAD_RS_GRAPHQL !== 'off'

type GraphQL = Awaited<ReturnType<typeof getGraphql>>

/** graphql-http handlers, built once per schema (`getGraphql`'s result). */
const handlers = new WeakMap<GraphQL, (request: Request) => Promise<Response>>()

/** graphql-http handlers returning the response tuple (the fast path), once per schema. */
const rawHandlers = new WeakMap<GraphQL, ReturnType<typeof createRawHandler>>()

const getHandlerOptions = ({
  graphql: { schema, validationRules },
  isFastPath,
}: {
  graphql: GraphQL
  isFastPath: boolean
}) =>
  ({
    context: (request) => requestStates.get(request.raw as Request)!.context,
    onOperation: async (request, args, result) => {
      const { payload, req } = requestStates.get(request.raw as Request)!
      const response =
        typeof payload.extensions === 'function'
          ? await payload.extensions({
              args,
              req: request,
              result,
            })
          : result
      if (response.errors) {
        const errors = (await Promise.all(
          result.errors.map((error) => {
            return handleError({ err: error, payload, req })
          }),
        )) as GraphQLError[]
        // errors type should be FormattedGraphQLError[] but onOperation has a return type of ExecutionResult instead of FormattedExecutionResult
        return { ...response, errors }
      }
      return response
    },
    ...(isFastPath ? { execute: executeWithByteLane } : {}),
    parse: parseWithCache,
    schema,
    validate: validateWithCache,
    validationRules: (_, args, defaultRules) => {
      const additionalRules = validationRules(args)

      if (
        isFastPath &&
        isValidForDefaultRules({ defaultRules, document: args.document, schema: args.schema }) &&
        isValidForPayloadRules({
          document: args.document,
          rules: additionalRules,
          schema: args.schema,
        })
      ) {
        return noRulesLeft
      }

      return concatRules({ additionalRules, defaultRules })
    },
  }) satisfies HandlerOptions<Request, FetchAPI, GraphQLRequestState['context']>

const getHandler = (graphql: GraphQL) => {
  let handler = handlers.get(graphql)

  if (handler) {
    return handler
  }

  handler = createHandler<GraphQLRequestState['context']>(
    getHandlerOptions({ graphql, isFastPath: false }),
  )

  handlers.set(graphql, handler)

  return handler
}

const getRawHandler = (graphql: GraphQL) => {
  let handler = rawHandlers.get(graphql)

  if (handler) {
    return handler
  }

  handler = createRawHandler(getHandlerOptions({ graphql, isFastPath: true }))

  rawHandlers.set(graphql, handler)

  return handler
}

/**
 * What graphql-http's fetch adapter (`graphql-http/lib/use/fetch`) responds with, without building
 * its `Response`: the same request object for the handler, the same error handling, and the
 * headers that `new Response(body, init)` has (a string body without a content type gets
 * `text/plain;charset=UTF-8`).
 */
const handleRawRequest = async ({
  handler,
  request,
}: {
  handler: ReturnType<typeof getRawHandler>
  request: Request
}) => {
  try {
    /* oxlint-disable perfectionist/sort-objects -- the request object of the fetch adapter's `toRequest`, keys in its order (`payload.extensions` receives it) */
    const [body, init] = await handler({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: () => request.text(),
      raw: request,
      context: { Response, TextEncoder, ReadableStream },
    })
    /* oxlint-enable perfectionist/sort-objects */
    const headers = new Headers(init.headers)

    if (body !== null && !headers.has('content-type')) {
      headers.set('content-type', 'text/plain;charset=UTF-8')
    }

    const status = init.status ?? 200
    const state = requestStates.get(request)
    const laneBody = state && laneBodies.get(state)
    const laneShadow = state && laneShadows.get(state)

    if (laneShadow !== undefined) {
      compareByteLaneShadow({ body, lane: laneShadow, status })
    }

    if (laneBody !== undefined && status === 200) {
      return {
        body: typeof laneBody === 'string' ? laneBody : bytesBody(laneBody),
        headers,
        status,
      }
    }

    return { body, headers, status }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      'Internal error occurred during request handling. Please check your implementation.',
      err,
    )

    return { body: null, headers: new Headers(), status: 500 }
  }
}

export const POST =
  (config: Promise<SanitizedConfig> | SanitizedConfig) => async (request: Request) => {
    const originalRequest = request.clone()
    const req = await createPayloadRequestFromWebRequest({
      canSetHeaders: true,
      config,
      request,
    })

    const { payload } = req

    if (payload.config.graphQL?.disable) {
      return new Response(null, {
        status: 404,
      })
    }

    await addDataAndFileToRequest(req)
    addLocalesToRequestFromData(req)

    const graphql = await getGraphql(config)

    const headers = {}
    const state = { context: { headers, req }, payload, req }
    requestStates.set(originalRequest, state)
    contextStates.set(state.context, state)

    const apiResponse = isFastPath()
      ? await handleRawRequest({ handler: getRawHandler(graphql), request: originalRequest })
      : await getHandler(graphql)(originalRequest)

    const resHeaders = headersWithCors({
      headers:
        apiResponse instanceof Response ? new Headers(apiResponse.headers) : apiResponse.headers,
      req,
    })

    for (const key in headers) {
      resHeaders.append(key, headers[key])
    }

    return new Response(apiResponse.body, {
      headers: req.responseHeaders ? mergeHeaders(req.responseHeaders, resHeaders) : resHeaders,
      status: apiResponse.status,
    })
  }
