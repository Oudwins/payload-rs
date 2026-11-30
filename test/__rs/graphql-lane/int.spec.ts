import type { ValidationRule } from 'graphql'
import type { Payload } from 'payload'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { GraphQLError } from 'graphql'
import { getPayload } from 'payload'
import { expect } from 'vitest'

import { payloadRulesCacheStats } from '../../../packages/graphql/src/utilities/payloadRulesCache.js'
import { test } from '../../__helpers/int/vitest.js'
import { devUser } from '../../credentials.js'

/**
 * The Rust engine's GraphQL request path (packages/next/src/routes/graphql/handler.ts: Payload's
 * own validation rules decided from a remembered outcome, the response built once from
 * graphql-http's tuple) against upstream's (`PAYLOAD_RS_GRAPHQL=off`). Every request runs on the
 * fast path twice (the first may run the rules, the second takes the remembered outcome) and once
 * on upstream's path; status, the header list and the body text (errors and their order included)
 * must be equal. With `PAYLOAD_ENGINE=ts` both runs take upstream's path.
 */

type Case = {
  accept?: string
  /** A JSON request body, or the raw body text. */
  body: Record<string, unknown> | string
  contentType?: null | string
  isAuthenticated?: boolean
}

const isFastPathOn = () => process.env.PAYLOAD_ENGINE !== 'ts'

const withPath = async <T>(isFast: boolean, run: () => Promise<T>) => {
  const previous = process.env.PAYLOAD_RS_GRAPHQL
  if (isFast) {
    delete process.env.PAYLOAD_RS_GRAPHQL
  } else {
    process.env.PAYLOAD_RS_GRAPHQL = 'off'
  }
  try {
    return await run()
  } finally {
    if (previous === undefined) {
      delete process.env.PAYLOAD_RS_GRAPHQL
    } else {
      process.env.PAYLOAD_RS_GRAPHQL = previous
    }
  }
}

/** Stack traces (only with `config.debug`) name the frames of each path. */
const withoutStacks = (text: string) => text.replace(/"stack":"(?:[^"\\]|\\.)*"/g, '"stack":"…"')

const send = async ({
  handler,
  testCase,
  token,
}: {
  handler: (request: Request) => Promise<Response>
  testCase: Case
  token: string
}) => {
  const headers = new Headers()
  const contentType = testCase.contentType === undefined ? 'application/json' : testCase.contentType
  if (contentType) {
    headers.set('Content-Type', contentType)
  }
  if (testCase.accept) {
    headers.set('Accept', testCase.accept)
  }
  if (testCase.isAuthenticated) {
    headers.set('Authorization', `JWT ${token}`)
  }
  try {
    const response = await handler(
      new Request('http://localhost:3000/api/graphql', {
        body: typeof testCase.body === 'string' ? testCase.body : JSON.stringify(testCase.body),
        headers,
        method: 'POST',
      }),
    )
    return {
      body: withoutStacks(await response.text()),
      headers: [...response.headers],
      status: response.status,
      statusText: response.statusText,
    }
  } catch (error) {
    return { threw: `${(error as Error).name}: ${(error as Error).message}` }
  }
}

const seed = async (payload: Payload) => {
  const author = await payload.create({
    collection: 'authors',
    data: { name: 'Ada' },
    overrideAccess: true,
  })
  const visible = await payload.create({
    collection: 'categories',
    data: { name: 'news' },
    overrideAccess: true,
  })
  const hidden = await payload.create({
    collection: 'categories',
    data: { name: 'hidden' },
    overrideAccess: true,
  })
  const posts = []
  for (const [index, title] of ['b', 'a', 'c'].entries()) {
    posts.push(
      await payload.create({
        collection: 'posts',
        data: {
          author: author.id,
          categories: [visible.id, hidden.id],
          meta: { index, nested: { list: [1, 'two', null] } },
          stage: index % 2 ? 'live' : 'draft',
          title,
          views: index * 10,
        },
        overrideAccess: true,
      }),
    )
  }
  await payload.updateGlobal({
    slug: 'settings',
    data: { postsPerPage: 5, siteName: 'site' },
    overrideAccess: true,
  })
  await payload.create({ collection: 'users', data: devUser, overrideAccess: true })
  const { token } = await payload.login({ collection: 'users', data: devUser })
  return { posts, token: token! }
}

const cases = ({ postID }: { postID: number | string }): Case[] => {
  const idType = typeof postID === 'number' ? 'Int' : 'String'
  return [
    // reads
    {
      body: {
        query: `{ Posts(limit: 5, sort: "title") { totalDocs hasNextPage docs { id title views meta stage author { name } categories { name } } } }`,
      },
    },
    {
      body: {
        query: `query One($id: ${idType}!) { Post(id: $id) { id title } }`,
        variables: { id: postID },
      },
    },
    { body: { query: `query One($id: ${idType}!) { Post(id: $id) { id title } }` } },
    {
      body: {
        query: `query One($id: ${idType}!) { Post(id: $id) { id title } }`,
        variables: { id: null },
      },
    },
    {
      body: {
        query: `query One($id: ${idType}!) { Post(id: $id) { id title } }`,
        variables: { id: true },
      },
    },
    {
      body: {
        query: `query One($id: ${idType}!) { Post(id: $id) { id title } }`,
        variables: { id: typeof postID === 'number' ? 999_999 : '000000000000000000000000' },
      },
    },
    {
      body: {
        query: `fragment P on Post { id title ...A } fragment A on Post { author { ...N } } fragment N on Author { name } query { Posts(sort: "title") { docs { ...P } } }`,
      },
    },
    {
      body: {
        query: `{ a: Posts(limit: 1, sort: "-title") { docs { ... on Post { t: title } } } b: Setting { siteName } c: Posts(where: { stage: { equals: live } }) { totalDocs } }`,
      },
    },
    // operation names
    ...[undefined, 'A', 'B', 'C'].map((operationName) => ({
      body: {
        operationName,
        query: `query A { Posts { totalDocs } } query B($l: Int) { Posts(limit: $l, sort: "title") { docs { title } } }`,
        variables: { l: 2 },
      },
    })),
    // @include / @skip with variables
    // (a passing class first: a wrongly shared outcome would show on the failing one)
    ...[
      { skipViews: true, withAuthor: false },
      { withAuthor: false },
      { withAuthor: true },
      { skipViews: false, withAuthor: true },
      {},
      { withAuthor: null },
      { skipViews: null, withAuthor: true },
    ].map((variables) => ({
      body: {
        query: `query ($withAuthor: Boolean!, $skipViews: Boolean = false) { Posts(sort: "title") { docs { title author @include(if: $withAuthor) { name } views @skip(if: $skipViews) } } }`,
        variables,
      },
    })),
    // a nullable variable with a default in a non-null argument: null fails, missing does not
    ...[{ id: postID }, { id: null }, {}].map((variables) => ({
      body: {
        query: `query ($id: ${idType} = ${JSON.stringify(postID)}) { Post(id: $id) { title } }`,
        variables,
      },
    })),
    // JSON and input object variables
    ...[
      { where: { title: { equals: 'b' } } },
      { where: { nope: 1 } },
      { where: null },
      { where: 'x' },
    ].map((variables) => ({
      body: {
        query: `query ($where: Post_where) { Posts(where: $where) { totalDocs docs { title } } }`,
        variables,
      },
    })),
    { body: { query: `{ Posts(where: { meta: { equals: { index: 1 } } }) { totalDocs } }` } },
    // introspection
    { body: { query: `{ __schema { queryType { name } } }` } },
    { body: { query: `{ __type(name: "Post") { name fields { name } } }` } },
    { body: { query: `fragment T on Query { __typename } { ...T Setting { __typename } }` } },
    // invalid documents
    { body: { query: `{ Posts { docs { nope1 } } Post { nope2 } }` } },
    { body: { query: `{ Posts { docs { title } }` } },
    { body: { query: `query ($unused: Int) { Posts(limit: "ten") { totalDocs } }` } },
    { body: { query: `query A { Posts { totalDocs } } query A { Setting { siteName } }` } },
    { body: { query: `{ Posts(limit: 100) { docs { author { name } categories { name } } } }` } },
    // authenticated
    { body: { query: `{ meUser { user { email } } }` }, isAuthenticated: true },
    { body: { query: `{ meUser { user { email } } }` } },
    // mutations (idempotent responses)
    {
      body: {
        query: `mutation { createPost(data: { title: "new", views: 3 }) { title views stage } }`,
      },
    },
    {
      body: {
        query: `mutation ($id: ${idType}!, $v: Float) { updatePost(id: $id, data: { views: $v }) { title views } }`,
        variables: { id: postID, v: 42 },
      },
    },
    { body: { query: `mutation { updateSetting(data: { siteName: "site" }) { siteName } }` } },
    { body: { query: `mutation { createPost(data: { views: 3 }) { title } }` } },
    // request handling
    { accept: 'application/graphql-response+json', body: { query: `{ Posts { docs { nope } } }` } },
    { accept: 'application/graphql-response+json', body: { query: `{ Setting { siteName } }` } },
    { accept: 'text/html', body: { query: `{ Setting { siteName } }` } },
    { accept: 'application/json;charset=utf-16', body: { query: `{ Setting { siteName } }` } },
    { body: { query: `{ Setting { siteName } }` }, contentType: 'text/plain' },
    { body: { query: `{ Setting { siteName } }` }, contentType: 'application/json; charset=utf-8' },
    { body: '{"query":', contentType: 'application/json' },
    { body: '[]' },
    { body: {} },
    { body: { query: 1 } },
    { body: { query: `{ Setting { siteName } }`, variables: [] } },
    { body: { query: `subscription { x }` } },
  ]
}

const NoViews: ValidationRule = (context) => ({
  Field(node) {
    if (node.name.value === 'views') {
      context.reportError(new GraphQLError('custom: views', { nodes: [node] }))
    }
  },
})

const Throwing: ValidationRule = () => ({
  Field(node) {
    if (node.name.value === 'siteName') {
      throw new Error('custom rule threw')
    }
  },
})

/**
 * Config states of the GraphQL validation, set on the running config (`configToSchema` reads it
 * per request). `isDecided`: Payload's own rules are decided from remembered outcomes (no custom rules, a valid
 * `maxComplexity`).
 */
const variants: {
  apply: (payload: Payload) => (() => void) | Promise<() => void>
  isDecided: boolean
  name: string
}[] = [
  { apply: () => () => {}, isDecided: true, name: 'defaults' },
  {
    apply: () => {
      const previous = process.env.NODE_ENV
      Object.assign(process.env, { NODE_ENV: 'production' })
      return () => Object.assign(process.env, { NODE_ENV: previous })
    },
    isDecided: true,
    name: 'NODE_ENV production',
  },
  {
    apply: (payload) => {
      payload.config.graphQL.disableIntrospectionInProduction = false
      const previous = process.env.NODE_ENV
      Object.assign(process.env, { NODE_ENV: 'production' })
      return () => {
        payload.config.graphQL.disableIntrospectionInProduction = true
        Object.assign(process.env, { NODE_ENV: previous })
      }
    },
    isDecided: true,
    name: 'introspection allowed in production',
  },
  {
    apply: (payload) => {
      payload.config.graphQL.maxComplexity = 8
      return () => {
        payload.config.graphQL.maxComplexity = 1000
      }
    },
    isDecided: true,
    name: 'maxComplexity 8',
  },
  {
    apply: (payload) => {
      payload.config.graphQL.maxComplexity = 0
      return () => {
        payload.config.graphQL.maxComplexity = 1000
      }
    },
    isDecided: false,
    name: 'maxComplexity 0 (the rule throws)',
  },
  {
    apply: (payload) => {
      payload.config.graphQL.validationRules = () => [NoViews]
      payload.config.graphQL.maxComplexity = 8
      return () => {
        delete payload.config.graphQL.validationRules
        payload.config.graphQL.maxComplexity = 1000
      }
    },
    isDecided: false,
    name: 'custom validation rule and maxComplexity 8',
  },
  {
    apply: (payload) => {
      payload.config.graphQL.validationRules = () => [Throwing, NoViews]
      return () => {
        delete payload.config.graphQL.validationRules
      }
    },
    isDecided: false,
    name: 'custom validation rules, one throws',
  },
  {
    apply: async (payload) => {
      // the instance the route handler gets from `getPayload`
      const routePayload = await getPayload({ config: payload.config })
      const previous = routePayload.extensions
      routePayload.extensions = async ({ req, result }) => ({
        ...result,
        extensions: { raw: req.raw instanceof Request, requestKeys: Object.keys(req) },
      })
      return () => {
        routePayload.extensions = previous
      }
    },
    isDecided: true,
    name: 'payload.extensions',
  },
]

test.suite('GraphQL request path: Rust engine vs upstream', { config: './config.ts' }, () => {
  for (const variant of variants) {
    test(`should respond like upstream (${variant.name})`, async ({ payload }) => {
      const { posts, token } = await seed(payload)
      const handler = GRAPHQL_POST(payload.config)
      const statsBefore = { ...payloadRulesCacheStats }
      const errorLog = console.error
      // graphql-http's adapter and the fast path report a throwing handler on the console
      console.error = () => {}
      const restore = await variant.apply(payload)
      let compared = 0
      try {
        for (const testCase of cases({ postID: posts[0]!.id })) {
          const fast = await withPath(true, () => send({ handler, testCase, token }))
          const fastAgain = await withPath(true, () => send({ handler, testCase, token }))
          const upstream = await withPath(false, () => send({ handler, testCase, token }))
          const label = `${variant.name}: ${JSON.stringify(testCase)}`

          expect({ label, response: fast }).toStrictEqual({ label, response: upstream })
          expect({ label, response: fastAgain }).toStrictEqual({ label, response: upstream })
          compared++
        }
      } finally {
        restore()
        console.error = errorLog
      }

      expect(compared).toBe(cases({ postID: posts[0]!.id }).length)
      if (isFastPathOn()) {
        const decided =
          payloadRulesCacheStats.hit -
          statsBefore.hit +
          payloadRulesCacheStats.miss -
          statsBefore.miss
        if (variant.isDecided) {
          // remembered outcomes outlive a test (the schema and the documents are per process)
          expect(decided).toBeGreaterThan(30)
        } else {
          expect(decided).toBe(0)
        }
      }
    })
  }

  test('should remember outcomes per variable class, not per value', async ({ payload }) => {
    const { posts, token } = await seed(payload)
    const handler = GRAPHQL_POST(payload.config)
    const idType = typeof posts[0]!.id === 'number' ? 'Int' : 'String'
    const query = `query ($id: ${idType}!) { Post(id: $id) { title } }`
    const missBefore = payloadRulesCacheStats.miss
    const hitBefore = payloadRulesCacheStats.hit

    const titles = []
    for (const post of posts) {
      const response = await send({
        handler,
        testCase: { body: { query, variables: { id: post.id } } },
        token,
      })
      titles.push(JSON.parse((response as { body: string }).body).data.Post.title)
    }

    expect(titles).toStrictEqual(['b', 'a', 'c'])
    if (isFastPathOn()) {
      expect(payloadRulesCacheStats.miss - missBefore).toBeLessThanOrEqual(1)
      expect(payloadRulesCacheStats.hit - hitBefore).toBeGreaterThanOrEqual(2)
    }
  })
})
