import type { ValidationRule } from 'graphql'
import type { Payload } from 'payload'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { GraphQLError } from 'graphql'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPayloadRequest, findByIDOperation, findOperation, getPayload } from 'payload'
import { expect } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { payloadRulesCacheStats } from '../../../packages/graphql/src/utilities/payloadRulesCache.js'
import { test } from '../../__helpers/int/vitest.js'
import { devUser } from '../../credentials.js'
import { mediaDir, observed } from './config.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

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

const withEnv = async <T>(name: string, value: string | undefined, run: () => Promise<T>) => {
  const previous = process.env[name]
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
  try {
    return await run()
  } finally {
    if (previous === undefined) {
      delete process.env[name]
    } else {
      process.env[name] = previous
    }
  }
}

const withPath = <T>(isFast: boolean, run: () => Promise<T>) =>
  withEnv('PAYLOAD_RS_GRAPHQL', isFast ? undefined : 'off', run)

/** The fast path without the byte lane (`PAYLOAD_RS_GRAPHQL_BYTES=off`). */
const withoutBytes = <T>(run: () => Promise<T>) => withEnv('PAYLOAD_RS_GRAPHQL_BYTES', 'off', run)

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

const richText = (text: string) => ({
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text, version: 1 },
        ],
        direction: 'ltr',
        format: '',
        indent: 0,
        textFormat: 0,
        version: 1,
      },
    ],
    direction: 'ltr',
    format: '',
    indent: 0,
    version: 1,
  },
})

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
          'sub-title': `sub ${title}`,
          content: richText(`text of ${title}`),
          details: { inner: { depth: index }, summary: `summary ${title}` },
          extra: { note: `note ${title}` },
          flat: `flat ${title}`,
          layout: [
            { blockType: 'quote', text: `quote ${title}` },
            { blockType: 'figure', caption: `caption ${title}` },
          ],
          rowed: index,
          tags: [{ label: 'one' }, { label: `two ${title}` }],
        },
        overrideAccess: true,
      }),
    )
  }
  await payload.update({
    id: author.id,
    collection: 'authors',
    data: { bestPost: posts[1]!.id },
    overrideAccess: true,
  })
  for (const post of posts) {
    await payload.create({
      collection: 'comments',
      data: { post: post.id, text: `on ${post.title}` },
      overrideAccess: true,
    })
  }
  for (const title of ['x', 'y']) {
    await payload.create({
      collection: 'notes',
      data: { body: `body ${title}`, title },
      overrideAccess: true,
    })
  }
  await payload.updateGlobal({
    slug: 'settings',
    data: { footer: { line: 'line' }, postsPerPage: 5, siteName: 'site' },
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

/** Whether the fused read lanes write GraphQL projections in this process. */
const isProjecting = () =>
  isFastPathOn() &&
  process.env.PAYLOAD_RS_FUSE !== 'off' &&
  process.env.PAYLOAD_RS_GRAPHQL_PROJECT !== 'off'

/**
 * SQLite's fused target serves no collection with a join field (`posts`: ineligible `joins`), no
 * global (`global:backend`) and no read of drafts (`draft`): those reads take the exact lane.
 */
const isSqlite = (payload: Payload) => payload.db.name === 'sqlite'

const total = (counts: Record<string, number> | undefined) =>
  Object.values(counts ?? {}).reduce((sum, n) => sum + n, 0)

/** The registry @payloadcms/graphql's resolvers write the projections to. */
const readProjections = (): WeakMap<object, readonly string[]> =>
  Reflect.get(globalThis, Symbol.for('payload.graphql.readProjections'))

/**
 * Selection shapes of the read projections (FUSE_CONTRACT.md section 12). `isProjected`: some read
 * of the request is written projected (with the fused lanes on). No `sort`: without
 * `overrideAccess` a sort keeps a read off the fused lanes (its field permission checks).
 */
const projectionCases = ({
  idType,
  postID,
}: {
  idType: string
  postID: number | string
}): ({ isProjected: boolean } & Case)[] => [
  { body: { query: `{ Posts { totalDocs docs { id title views } } }` }, isProjected: true },
  // aliases, the GraphQL name of `sub-title`, __typename
  {
    body: { query: `{ p: Posts { docs { t: title v: views s: sub_title __typename } } }` },
    isProjected: true,
  },
  // nested groups, a named tab, unnamed tab / collapsible / row fields, through named fragments
  {
    body: {
      query: `fragment D on Post { details { summary inner { depth } } ...E } fragment E on Post { extra { note } flat rowed } { Posts { docs { ...D } } }`,
    },
    isProjected: true,
  },
  // inline fragments on the paginated type and the document, arrays, blocks
  {
    body: {
      query: `{ Posts { ... on Posts { docs { ... on Post { tags { label } layout { __typename ... on Quote { text blockType } ... on Figure { caption } } } } } } }`,
    },
    isProjected: true,
  },
  // relationships at depths (the nested loads see the related collections' access)
  {
    body: {
      query: `{ Posts { docs { title author { name bestPost { title author { name } } } categories { name } } } }`,
    },
    isProjected: true,
  },
  // unselected relationships: no nested loads on either path
  { body: { query: `{ Posts { docs { stage } } }` }, isProjected: true },
  // a join (its resolver reads the document's id)
  {
    body: { query: `{ Posts { docs { title comments { docs { text post { title } } } } } }` },
    isProjected: true,
  },
  // rich text: its editor's GraphQL population sees the whole document
  { body: { query: `{ Posts { docs { title content } } }` }, isProjected: false },
  // no document read at all
  { body: { query: `{ Posts { totalDocs } }` }, isProjected: true },
  // the select argument
  {
    body: { query: `{ Posts(select: true) { docs { title details { summary } } } }` },
    isProjected: true,
  },
  // one response key from two fields: the union of their selections
  {
    body: { query: `{ Posts { docs { title } } Posts { docs { views meta } } }` },
    isProjected: true,
  },
  // directives with variables
  ...[true, false].map((isShown) => ({
    body: {
      query: `query ($s: Boolean!) { Posts { docs { title views @skip(if: $s) meta @include(if: $s) } } }`,
      variables: { s: isShown },
    },
    isProjected: true,
  })),
  {
    body: {
      query: `query ($id: ${idType}!) { Post(id: $id) { id title details { summary } author { name } } }`,
      variables: { id: postID },
    },
    isProjected: true,
  },
  { body: { query: `{ Setting { siteName footer { line } } }` }, isProjected: true },
  // read hooks: the hooked lane, the hooks see the whole document
  { body: { query: `{ Notes { docs { title } } }` }, isProjected: false },
  // a custom query reading the built-in resolver's whole result
  { body: { query: `{ PostsSeen { docs { title } } }` }, isProjected: false },
]

/** Documents of the byte lane cases: every scalar kind, nulls, nested groups and arrays, locales. */
const seedMeasures = async (payload: Payload) => {
  // libsql reads no integer beyond 2^53 - 1 (upstream's create throws its RangeError)
  const largeInteger = isSqlite(payload) ? 2 ** 53 - 1 : 2 ** 53 + 2

  const full = await payload.create({
    collection: 'measures',
    data: {
      big: 1e21,
      code: '<b>"code"</b>',
      count: 3,
      data: { f: 1.5e300, list: [1, 'two', null, -0.5], nested: { '': 'empty key', ü: ' ' } },
      flag: true,
      info: {
        deep: { text: 'deep' },
        items: [
          { n: -2147483648, when: '2001-02-03T04:05:06.007Z' },
          { n: largeInteger, when: null },
        ],
        level: 2147483647,
      },
      kind: 'c-d',
      kinds: ['a', 'c-d'],
      labels: ['x', 'y "quoted"'],
      loc: [10.5, -3],
      localNote: 'english note',
      mail: 'someone@example.com',
      neg: -12.5,
      note: 'multi\nline\ttext \u0001   ✓',
      ratio: 0.1 + 0.2,
      rows: [
        { label: 'r1', sub: { v: 1e-7 } },
        { label: 'r2', sub: {} },
      ],
      scores: [1, -0, 2.5e-7, 123456789.125],
      tab: { x: 'tabbed' },
      title: 'first',
      when: '2024-02-29T12:34:56.789Z',
    },
    overrideAccess: true,
  })
  await payload.update({
    id: full.id,
    collection: 'measures',
    data: { localNote: 'deutsche Notiz', title: 'erste' },
    locale: 'de',
    overrideAccess: true,
  })
  const empty = await payload.create({
    collection: 'measures',
    data: { title: 'second' },
    overrideAccess: true,
  })
  for (const [index, title] of ['draft one', 'draft two'].entries()) {
    const doc = await payload.create({
      collection: 'drafted',
      data: { title },
      overrideAccess: true,
    })
    await payload.update({
      id: doc.id,
      collection: 'drafted',
      data: { title: `${title} (changed)` },
      draft: index === 0,
      overrideAccess: true,
    })
  }
  await payload.create({ collection: 'secrets', data: { title: 'secret' }, overrideAccess: true })
  await payload.create({ collection: 'plain', data: { title: 'plain' }, overrideAccess: true })
  return { emptyID: empty.id, fullID: full.id }
}

/**
 * Requests for the byte lane (FUSE_CONTRACT.md section 13). `isServed`: the lane answers it
 * (with the fused lanes on, past guard mode's verified access calls); the others run graphql-js.
 */
const byteLaneCases = ({
  emptyID,
  fullID,
  idType,
  isSqlite,
}: {
  emptyID: number | string
  fullID: number | string
  idType: string
  isSqlite: boolean
}): ({ isError?: true; isServed: boolean } & Case)[] => {
  const scalars = `id title count ratio big neg when flag kind kinds labels scores loc data note code localNote createdAt updatedAt`
  const nested = `info { level deep { text } items { n when } } rows { label sub { v } } tab { x }`
  const missingID = typeof fullID === 'number' ? 999_999 : '000000000000000000000000'
  return [
    // pagination fields, every scalar, nested groups / arrays / named tabs
    {
      body: {
        query: `{ Measures { totalDocs limit page totalPages pagingCounter hasPrevPage hasNextPage prevPage nextPage offset docs { ${scalars} ${nested} } } }`,
      },
      isServed: true,
    },
    // aliases, __typename at every level, a key selected twice, limit / page
    {
      body: {
        query: `{ __typename m: Measures(limit: 1, page: 2) { __typename t: totalDocs d: docs { __typename i: id c: count title tt: title title info { __typename l: level } } } q: __typename }`,
      },
      isServed: true,
    },
    // named and inline fragments, a fragment spread twice
    {
      body: {
        query: `fragment M on Measure { title ...N } fragment N on Measure { ${nested} } { Measures { ... on Measures { docs { ...M ...N ... on Measure { kind } } } } }`,
      },
      isServed: true,
    },
    // variables: valid, defaults, missing, null for non-null, wrong type
    ...[{ l: 1, p: 2 }, {}, { l: 'one' }, { l: null, p: 1 }].map((variables) => ({
      body: {
        query: `query ($l: Int = 1, $p: Int) { Measures(limit: $l, page: $p) { totalDocs docs { title } } }`,
        variables,
      },
      isServed: !('l' in variables && typeof variables.l === 'string'),
    })),
    ...[{ id: fullID }, {}, { id: null }, { id: true }, { id: [fullID] }].map((variables) => ({
      body: {
        query: `query ($id: ${idType}!) { Measure(id: $id) { ${scalars} ${nested} } }`,
        variables,
      },
      isServed: 'id' in variables && variables.id === fullID,
    })),
    // nulls: a document without values, groups of nothing
    {
      body: { query: `{ Measure(id: ${JSON.stringify(emptyID)}) { ${scalars} ${nested} } }` },
      isServed: true,
    },
    // not found
    {
      body: { query: `{ Measure(id: ${JSON.stringify(missingID)}) { title } }` },
      isError: true,
      isServed: false,
    },
    // where and sort: with the read access decided as `true` without user code and no field
    // access, the read runs as with `overrideAccess` (as the REST byte lanes)
    {
      body: {
        query: `query ($w: Measure_where) { Measures(where: $w) { totalDocs docs { title } } }`,
        // numeric ids have no `in` operator in Payload's GraphQL schema
        variables: {
          w:
            typeof fullID === 'number'
              ? { id: { greater_than_equal: fullID } }
              : { id: { in: [fullID, emptyID] } },
        },
      },
      isServed: true,
    },
    {
      body: {
        query: `{ Measures(where: { count: { greater_than: 1 } }, sort: "-title", limit: 5) { totalDocs docs { title count } } }`,
      },
      isServed: true,
    },
    // GraphQL's `OR` / `AND` keys: not decided without user code (graphql-js)
    {
      body: {
        query: `{ Measures(where: { OR: [{ title: { like: "sec" } }, { neg: { less_than: 0 } }] }, sort: "title") { docs { title } } }`,
      },
      isServed: false,
    },
    // a relationship path in the where (needs the related collection's access): graphql-js
    {
      body: { query: `{ Posts(where: { "author.name": { equals: "Ada" } }) { docs { title } } }` },
      isServed: false,
    },
    // a collection with a join field and a sort (the join's access is evaluated): graphql-js
    { body: { query: `{ Posts(sort: "-title") { docs { title } } }` }, isServed: false },
    // locales
    { body: { query: `{ Measures(locale: de) { docs { title localNote } } }` }, isServed: true },
    {
      body: {
        query: `{ Measures(locale: de, fallbackLocale: none) { docs { title localNote } } }`,
      },
      isServed: true,
    },
    {
      body: {
        query: `query ($id: ${idType}!) { Measure(id: $id, locale: de, fallbackLocale: en) { title localNote } }`,
        variables: { id: emptyID },
      },
      isServed: true,
    },
    // drafts
    { body: { query: `{ DraftedDocs { docs { title _status } } }` }, isServed: true },
    {
      body: { query: `{ DraftedDocs(draft: true) { totalDocs docs { title _status } } }` },
      isServed: !isSqlite,
    },
    // a global
    {
      body: { query: `{ Setting { __typename siteName postsPerPage footer { line } } }` },
      isServed: !isSqlite,
    },
    {
      body: { query: `{ Posts { totalDocs docs { id title views stage meta } } }` },
      isServed: !isSqlite,
    },
    // access denied, then granted
    {
      body: { query: `{ Secrets(locale: de) { totalDocs docs { title } } }` },
      isError: true,
      isServed: false,
    },
    {
      body: { query: `{ Secrets { totalDocs docs { title } } }` },
      isAuthenticated: true,
      isServed: true,
    },
    // Payload's default access (decided without the compiler)
    {
      body: { query: `{ Plains { totalDocs docs { title } } }` },
      isAuthenticated: true,
      isServed: true,
    },
    // not for the lane: email scalar, blocks (a union), relationships, directives, two root
    // fields, the select argument, a custom query, a mutation
    { body: { query: `{ Measures { docs { mail } } }` }, isServed: false },
    { body: { query: `{ Posts { docs { layout { __typename } } } }` }, isServed: false },
    { body: { query: `{ Posts { docs { author { name } } } }` }, isServed: false },
    {
      body: { query: `{ Measures { docs { title @include(if: true) } } }` },
      isServed: false,
    },
    { body: { query: `{ Measures { totalDocs } Setting { siteName } }` }, isServed: false },
    { body: { query: `{ Measures(select: true) { docs { title } } }` }, isServed: false },
    { body: { query: `{ PostsSeen { docs { title } } }` }, isServed: false },
    {
      body: { query: `mutation { updateSetting(data: { siteName: "site" }) { siteName } }` },
      isServed: false,
    },
  ]
}

/**
 * Documents of the relationship cases: `people` relating to each other (a cycle, duplicates, a
 * deleted id), `reviews` relating to every related collection kind.
 */
const seedRelations = async (payload: Payload) => {
  const image = await payload.create({
    collection: 'media',
    data: { alt: 'a picture' },
    filePath: path.resolve(dirname, '../../uploads/image.png'),
    overrideAccess: true,
  })
  const person = (data: Record<string, unknown>) =>
    payload.create({ collection: 'people', data, overrideAccess: true })
  const gone = await person({ name: 'Gone' })
  const ann = await person({
    name: 'Ann',
    avatar: image.id,
    bio: 'english bio',
    hiddenNote: 'hidden',
    secretNote: 'secret of Ann',
  })
  const bob = await person({ name: 'Bob', bio: 'bob bio' })
  const cy = await person({ name: 'Cy' })
  await payload.update({
    id: ann.id,
    collection: 'people',
    data: { bio: 'deutsche bio' },
    locale: 'de',
    overrideAccess: true,
  })
  const relate = (id: number | string, data: Record<string, unknown>) =>
    payload.update({ id, collection: 'people', data, overrideAccess: true })
  await relate(ann.id, {
    friend: bob.id,
    friends: [bob.id, cy.id, bob.id],
    profile: { buddy: cy.id },
  })
  await relate(bob.id, { friend: cy.id, friends: [ann.id] })
  await relate(cy.id, { friend: ann.id, friends: [bob.id, ann.id] })
  const label = (data: Record<string, unknown>) =>
    payload.create({ collection: 'labels', data, overrideAccess: true })
  const shown = await label({ name: 'shown' })
  const hiddenLabel = await label({ name: 'hidden', hidden: true })
  const vault = await payload.create({
    collection: 'vaults',
    data: { name: 'vault' },
    overrideAccess: true,
  })
  const firstOf = async (collection: 'authors' | 'drafted' | 'plain' | 'secrets') =>
    (await payload.find({ collection, limit: 1, overrideAccess: true, sort: 'createdAt' })).docs[0]!
      .id
  const review = (data: Record<string, unknown>) =>
    payload.create({ collection: 'reviews', data, overrideAccess: true })
  const first = await review({
    title: 'first',
    summary: 'english summary',
    author: await firstOf('authors'),
    // the document with a newer draft
    draftedDoc: await firstOf('drafted'),
    image: image.id,
    label: hiddenLabel.id,
    labels: [shown.id, hiddenLabel.id],
    localPerson: ann.id,
    people: [bob.id, ann.id, bob.id, cy.id],
    person: ann.id,
    plainDoc: await firstOf('plain'),
    secret: await firstOf('secrets'),
    subject: { relationTo: 'labels', value: shown.id },
    subjects: [
      { relationTo: 'people', value: bob.id },
      { relationTo: 'labels', value: hiddenLabel.id },
      { relationTo: 'labels', value: shown.id },
      { relationTo: 'people', value: ann.id },
    ],
    vault: vault.id,
  })
  await payload.update({
    id: first.id,
    collection: 'reviews',
    data: { localPerson: cy.id },
    locale: 'de',
    overrideAccess: true,
  })
  await review({
    title: 'second',
    people: [cy.id, cy.id],
    person: cy.id,
    subject: { relationTo: 'people', value: bob.id },
    subjects: [{ relationTo: 'people', value: cy.id }],
  })
  await review({ title: 'third', label: shown.id, people: [] })
  // relationships to a document deleted afterwards (the ids stay)
  await review({ title: 'fourth', people: [gone.id, ann.id], person: gone.id })
  await payload.delete({ id: gone.id, collection: 'people', overrideAccess: true })
  await payload.updateGlobal({
    slug: 'settings',
    data: { featured: [cy.id, ann.id, cy.id] },
    overrideAccess: true,
  })
  return { annID: ann.id, firstID: first.id }
}

/**
 * Requests for the byte lane's relationship fields (FUSE_CONTRACT.md section 14). `isServed`:
 * the lane answers it; the others run graphql-js (or bail natively). On SQLite (`isSqlite`) the
 * loads of `people` (a join field) and of `labels` (a read access where, which SQLite's target
 * does not predict: the core bails) and a global's are not served.
 */
const relationCases = ({
  annID,
  firstID,
  idType,
  isSqlite,
}: {
  annID: number | string
  firstID: number | string
  idType: string
  isSqlite: boolean
}): ({ isServed: boolean } & Case)[] => [
  // single and hasMany (duplicates, a deleted id, none), nested selections
  {
    body: { query: `{ Reviews { docs { title person { id name bio } people { name } } } }` },
    isServed: !isSqlite,
  },
  {
    body: {
      query: `query ($id: ${idType}!) { Review(id: $id) { person { name friend { name friend { name friends { name } } } } } }`,
      variables: { id: firstID },
    },
    isServed: !isSqlite,
  },
  // a second level whose hasMany loads were all loaded by the first level (cache hits)
  {
    body: { query: `{ Reviews { docs { people { name friends { name } } } } }` },
    isServed: !isSqlite,
  },
  // a second level whose hasMany shares a key new to its batch with another load: its order
  // follows the order the first level's resolvers settle, which the core does not model
  {
    body: {
      query: `{ Reviews(where: { title: { equals: "second" } }) { docs { person { friend { name } friends { name } } } } }`,
    },
    isServed: false,
  },
  {
    body: {
      query: `query ($id: ${idType}!) { Person(id: $id) { name friends { name friend { name } } profile { buddy { name } } } }`,
      variables: { id: annID },
    },
    isServed: !isSqlite,
  },
  // aliases, the same field twice, __typename, named and inline fragments on the related type
  {
    body: {
      query: `fragment F on Person { n: name ...G } fragment G on Person { friend { __typename id } } { Reviews(sort: "title") { docs { p: person { ...F } q: person { id ... on Person { bio } } person { name } person { friend { name } } } } }`,
    },
    isServed: !isSqlite,
  },
  // polymorphic: relationTo, the union's __typename, fragments on members and on the union
  {
    body: {
      query: `fragment P on Person { name } { Reviews { docs { subject { relationTo value { __typename ...P ... on Label { name } } } subjects { relationTo value { ... on Person { id } ... on Label { name } ... on Review_Subjects { __typename } } } } } }`,
    },
    isServed: !isSqlite,
  },
  // access: a where (hidden labels), denied (vaults), default access, denied in German
  {
    body: { query: `{ Reviews { docs { label { name } labels { name } vault { name } } } }` },
    isServed: !isSqlite,
  },
  { body: { query: `{ Reviews { docs { plainDoc { title } } } }` }, isServed: true },
  {
    body: { query: `{ Reviews { docs { plainDoc { title } } } }` },
    isAuthenticated: true,
    isServed: true,
  },
  {
    body: { query: `{ Reviews(locale: de) { docs { secret { title } } } }` },
    isServed: true,
  },
  // field access and the requesting user
  { body: { query: `{ Reviews { docs { person { secretNote } } } }` }, isServed: !isSqlite },
  {
    body: { query: `{ Reviews { docs { person { secretNote } } } }` },
    isAuthenticated: true,
    isServed: !isSqlite,
  },
  // recorded access (not compiled): graphql-js, with the same calls
  { body: { query: `{ Reviews { docs { author { name } } } }` }, isServed: false },
  // a join field of the related collection (its resolver queries): graphql-js
  {
    body: { query: `{ Reviews { docs { person { reviewsOf { docs { title } } } } } }` },
    isServed: false,
  },
  // locales: the request's, an argument equal to it, another locale, fallbacks
  {
    body: { query: `{ Reviews(locale: de) { docs { person { bio } localPerson { name } } } }` },
    isServed: !isSqlite,
  },
  {
    body: { query: `{ Reviews { docs { person(locale: en) { bio } } } }` },
    isServed: !isSqlite,
  },
  // the root's own localized field next to the loads, whose nested finds change the request's
  // `fallbackLocale` (in shadow mode graphql-js then answers from the request as it was)
  {
    body: {
      query: `{ Reviews(locale: de) { docs { summary person(fallbackLocale: none) { name } } } }`,
    },
    isServed: !isSqlite,
  },
  // the loads' nested finds sanitize the request's `fallbackLocale` (none: the default locale)
  {
    body: { query: `{ Reviews(locale: de) { docs { people { name bio } } } }` },
    isServed: !isSqlite,
  },
  {
    body: {
      query: `{ Reviews(locale: de, fallbackLocale: en) { docs { people(fallbackLocale: none) { name bio friend { bio } } } } }`,
    },
    isServed: !isSqlite,
  },
  {
    body: { query: `{ Reviews { docs { person(locale: de) { bio } } } }` },
    isServed: false,
  },
  {
    body: {
      query: `{ Reviews(locale: de, fallbackLocale: none) { docs { person { bio friend { bio friend { bio } } } } } }`,
    },
    isServed: !isSqlite,
  },
  {
    body: {
      query: `query ($f: FallbackLocaleInputType) { Reviews(locale: de) { docs { person(fallbackLocale: $f) { bio friend { bio } } people { bio } } } }`,
      variables: { f: 'none' },
    },
    isServed: !isSqlite,
  },
  {
    body: {
      query: `query ($l: LocaleInputType) { Reviews { docs { person(locale: $l) { bio } } } }`,
      variables: { l: 'de' },
    },
    isServed: false,
  },
  // uploads
  {
    body: {
      query: `{ Reviews { docs { image { alt filename mimeType url width } person { avatar { alt url } } } } }`,
    },
    isServed: !isSqlite,
  },
  // drafts: a load with `draft` of a collection with drafts runs graphql-js
  { body: { query: `{ Reviews { docs { draftedDoc { title } } } }` }, isServed: true },
  {
    body: { query: `{ Reviews { docs { draftedDoc(draft: true) { title } } } }` },
    isServed: false,
  },
  {
    body: { query: `{ Reviews(draft: false) { docs { person { name } } } }` },
    isServed: !isSqlite,
  },
  // the root's `draft: true` sets `req.query.draft` to `'false'`, which the loads read as
  // `draft: true`
  {
    body: { query: `{ Reviews(draft: true) { docs { draftedDoc { title } } } }` },
    isServed: false,
  },
  // a global's relationship
  {
    body: { query: `{ Setting { siteName featured { name friend { name } } } }` },
    isServed: !isSqlite,
  },
]

/** Requests the byte lane answered in this process (in shadow mode: answered and compared). */
const laneHits = () => fuseStats.hits['graphql:served'] ?? 0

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

  test('should project GraphQL reads like upstream', async ({ payload }) => {
    const { posts, token } = await seed(payload)
    const handler = GRAPHQL_POST(payload.config)
    const idType = typeof posts[0]!.id === 'number' ? 'Int' : 'String'
    const cases = projectionCases({ idType, postID: posts[0]!.id })
    const diffsBefore = fuseStats.diffs
    const projectedBy = cases.map(() => 0)

    // past guard mode's verified calls of the compiled read access (FUSE_CONTRACT.md section 2)
    for (let index = 0; index < 40; index++) {
      for (const testCase of cases) {
        await withoutBytes(() => withPath(true, () => send({ handler, testCase, token })))
      }
    }

    for (let round = 0; round < 8; round++) {
      for (const [index, testCase] of cases.entries()) {
        const label = `round ${round}: ${JSON.stringify(testCase.body)}`
        observed.length = 0
        const projectedBefore = total(fuseStats.projected)
        const fast = await withoutBytes(() =>
          withPath(true, () => send({ handler, testCase, token })),
        )
        projectedBy[index]! += total(fuseStats.projected) - projectedBefore
        const fastObserved = observed.splice(0)
        const upstream = await withPath(false, () => send({ handler, testCase, token }))
        const upstreamObserved = observed.splice(0)

        expect({ label, response: fast }).toStrictEqual({ label, response: upstream })
        expect({ label, observed: fastObserved }).toStrictEqual({
          label,
          observed: upstreamObserved,
        })
        expect(JSON.parse((fast as { body: string }).body).errors).toBeUndefined()
      }
    }

    expect(fuseStats.diffs - diffsBefore).toBe(0)
    if (isProjecting()) {
      expect(
        cases.map(({ body }, index) => ({
          isProjected: projectedBy[index]! > 0,
          query: body.query,
        })),
      ).toStrictEqual(
        cases.map(({ body, isProjected }) => ({
          isProjected: isProjected && !isSqlite(payload),
          query: body.query,
        })),
      )
    }
  })

  test('should write only the projected keys of fused documents', async ({ payload }) => {
    const { posts } = await seed(payload)
    const project = Object.freeze(['id', 'title', 'details', 'sub-title', 'nope'])
    const pick = (doc: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(doc).filter(([key]) => project.includes(key)))
    const read = async ({ id, isProjected }: { id?: number | string; isProjected: boolean }) => {
      const req = await createPayloadRequest({ payload })
      const args = {
        collection: payload.collections.posts,
        depth: 0,
        overrideAccess: true,
        req,
        ...(id === undefined ? { sort: 'title' } : { id }),
      }
      if (isProjected) {
        readProjections().set(args, project)
      }
      const projectedBefore = total(fuseStats.projected)
      const result = id === undefined ? await findOperation(args) : await findByIDOperation(args)
      return { projected: total(fuseStats.projected) - projectedBefore, result }
    }

    const wholePage = await read({ isProjected: false })
    const projectedPage = await read({ isProjected: true })
    const wholeDoc = await read({ id: posts[1]!.id, isProjected: false })
    const projectedDoc = await read({ id: posts[1]!.id, isProjected: true })

    // the registry is written directly: the engine projects whenever the fused lanes serve the
    // reads; shadow mode returns the exact lane's whole result
    const isFused = isFastPathOn() && process.env.PAYLOAD_RS_FUSE !== 'off' && !isSqlite(payload)

    expect(wholePage.projected + wholeDoc.projected).toBe(0)
    expect(projectedPage.projected + projectedDoc.projected).toBe(isFused ? 2 : 0)
    if (isFused && process.env.PAYLOAD_RS_FUSE !== 'shadow') {
      expect(projectedPage.result).toStrictEqual({
        ...wholePage.result,
        docs: wholePage.result.docs.map(pick),
      })
      expect(projectedDoc.result).toStrictEqual(pick(wholeDoc.result))
      expect(Object.keys(projectedDoc.result)).toStrictEqual(
        Object.keys(wholeDoc.result).filter((key) => project.includes(key)),
      )
    } else {
      expect(projectedPage.result).toStrictEqual(wholePage.result)
      expect(projectedDoc.result).toStrictEqual(wholeDoc.result)
    }
  })

  test('should answer from the byte lane like upstream', async ({ payload }) => {
    const { token } = await seed(payload)
    const { emptyID, fullID } = await seedMeasures(payload)
    const handler = GRAPHQL_POST(payload.config)
    const idType = typeof fullID === 'number' ? 'Int' : 'String'
    const cases = byteLaneCases({ emptyID, fullID, idType, isSqlite: isSqlite(payload) })
    const servedBy = cases.map(() => 0)
    const diffsBefore = fuseStats.diffs
    const errorLog = console.error
    // graphql-http's adapter and the fast path report a throwing handler on the console
    console.error = () => {}

    try {
      // past guard mode's verified calls of the compiled read access (FUSE_CONTRACT.md section 2)
      for (let index = 0; index < 40; index++) {
        for (const testCase of cases) {
          await withPath(true, () => send({ handler, testCase, token }))
        }
      }

      for (let round = 0; round < 3; round++) {
        for (const [index, testCase] of cases.entries()) {
          const label = `round ${round}: ${JSON.stringify(testCase)}`
          const hitsBefore = laneHits()
          const fast = await withPath(true, () => send({ handler, testCase, token }))
          servedBy[index]! += laneHits() - hitsBefore
          const withoutLane = await withoutBytes(() =>
            withPath(true, () => send({ handler, testCase, token })),
          )
          const upstream = await withPath(false, () => send({ handler, testCase, token }))

          expect({ label, response: fast }).toStrictEqual({ label, response: upstream })
          expect({ label, response: withoutLane }).toStrictEqual({ label, response: upstream })
          if (testCase.isServed || testCase.isError) {
            expect({
              isError: JSON.parse((upstream as { body: string }).body).errors !== undefined,
              label,
            }).toStrictEqual({ isError: Boolean(testCase.isError), label })
          }
        }
      }
    } finally {
      console.error = errorLog
    }

    expect(fuseStats.diffs - diffsBefore).toBe(0)
    // `PAYLOAD_RS_GRAPHQL_BYTES=shadow`: the lane runs and its bodies are compared, graphql-js
    // answers
    const isLaneOn =
      isFastPathOn() &&
      process.env.PAYLOAD_RS_FUSE !== 'off' &&
      process.env.PAYLOAD_RS_FUSE !== 'shadow' &&
      process.env.PAYLOAD_RS_GRAPHQL_BYTES !== 'off'
    if (isLaneOn && process.env.PAYLOAD_RS_GRAPHQL_BYTES === 'shadow') {
      expect(fuseStats.hits['graphql:shadow']).toBeGreaterThan(0)
    }
    expect(
      cases.map(({ body }, index) => ({ isServed: servedBy[index]! === 3, query: body })),
    ).toStrictEqual(
      cases.map(({ body, isServed }) => ({ isServed: isLaneOn && isServed, query: body })),
    )
  })
  test('should answer relationship selections from the byte lane like upstream', async ({
    payload,
  }) => {
    const { token } = await seed(payload)
    await seedMeasures(payload)
    const { annID, firstID } = await seedRelations(payload)
    const handler = GRAPHQL_POST(payload.config)
    const idType = typeof firstID === 'number' ? 'Int' : 'String'
    const cases = relationCases({ annID, firstID, idType, isSqlite: isSqlite(payload) })
    const servedBy = cases.map(() => 0)
    const diffsBefore = fuseStats.diffs
    const errorLog = console.error
    // graphql-http's adapter and the fast path report a throwing handler on the console
    console.error = () => {}

    try {
      // past guard mode's verified calls of the compiled access (FUSE_CONTRACT.md section 2)
      for (let index = 0; index < 40; index++) {
        for (const testCase of cases) {
          await withPath(true, () => send({ handler, testCase, token }))
        }
      }

      for (let round = 0; round < 3; round++) {
        for (const [index, testCase] of cases.entries()) {
          const label = `round ${round}: ${JSON.stringify(testCase)}`
          const hitsBefore = laneHits()
          observed.length = 0
          const fast = await withPath(true, () => send({ handler, testCase, token }))
          servedBy[index]! += laneHits() - hitsBefore
          const fastObserved = observed.splice(0)
          const withoutLane = await withoutBytes(() =>
            withPath(true, () => send({ handler, testCase, token })),
          )
          const withoutLaneObserved = observed.splice(0)
          const upstream = await withPath(false, () => send({ handler, testCase, token }))
          const upstreamObserved = observed.splice(0)

          expect({ label, response: fast }).toStrictEqual({ label, response: upstream })
          expect({ label, response: withoutLane }).toStrictEqual({ label, response: upstream })
          // the related collections' recorded access calls
          expect({ label, observed: fastObserved }).toStrictEqual({
            label,
            observed: upstreamObserved,
          })
          expect({ label, observed: withoutLaneObserved }).toStrictEqual({
            label,
            observed: upstreamObserved,
          })
          expect({
            errors: JSON.parse((upstream as { body: string }).body).errors,
            label,
          }).toStrictEqual({ errors: undefined, label })
        }
      }
    } finally {
      console.error = errorLog
      fs.rmSync(mediaDir, { force: true, recursive: true })
    }

    expect(fuseStats.diffs - diffsBefore).toBe(0)
    const isLaneOn =
      isFastPathOn() &&
      process.env.PAYLOAD_RS_FUSE !== 'off' &&
      process.env.PAYLOAD_RS_FUSE !== 'shadow' &&
      process.env.PAYLOAD_RS_GRAPHQL_BYTES !== 'off'
    expect(
      cases.map(({ body }, index) => ({ isServed: servedBy[index]! === 3, query: body })),
    ).toStrictEqual(
      cases.map(({ body, isServed }) => ({ isServed: isLaneOn && isServed, query: body })),
    )
  })
})
