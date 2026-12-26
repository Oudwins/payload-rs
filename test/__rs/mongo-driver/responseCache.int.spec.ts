/**
 * The opt-in REST response cache (packages/payload/src/utilities/responseCache.ts, fenced by the
 * read cache: packages/engine-rs/src/mongo-driver/readCache.ts) on a real server and a real Redis,
 * with the default engine (PAYLOAD_ENGINE unset), through `handleEndpoints`:
 *
 * - a hit returns the status, headers and body bytes a miss returns, and runs no hook,
 * - every dependency invalidates: the root collection, a populated collection, the user doc, and a
 *   write of another instance (through Redis),
 * - responses are kept per credential and per locale,
 * - nothing is kept for collections that did not opt in, requests with a body, responses produced
 *   with a transaction or setting a cookie,
 * - with Redis unreachable nothing is served or kept.
 *
 *     PAYLOAD_READ_CACHE_TEST_REDIS=redis://127.0.0.1:6391 PAYLOAD_DATABASE=mongodb MONGODB_URL=... \
 *       pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts test/__rs/mongo-driver/responseCache.int.spec.ts
 */
import type { CollectionConfig, GlobalConfig, Payload, SanitizedConfig } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import net from 'node:net'
import {
  buildConfig,
  commitTransaction,
  getPayload,
  handleEndpoints,
  initTransaction,
} from 'payload'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { getDriverLane } from '../../../packages/engine-rs/src/mongo-driver/index.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('responseCache.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
}

const redisURL = process.env.PAYLOAD_READ_CACHE_TEST_REDIS

const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wprespc'
const createdDatabases: string[] = []
let counter = 0
const allow = () => true
const calls = { authorsAfterRead: 0, postsAfterRead: 0, settingsAfterRead: 0 }
/** Runs inside a posts `afterRead` hook of a request with `?during=1` (once per request). */
let during: (() => Promise<void>) | undefined

const authors: CollectionConfig = {
  slug: 'authors',
  access: { create: allow, delete: allow, read: allow, update: allow },
  fields: [{ name: 'name', type: 'text' }],
  hooks: {
    afterRead: [
      ({ doc }) => {
        calls.authorsAfterRead++
        return doc
      },
    ],
  },
}

const posts: CollectionConfig = {
  slug: 'posts',
  access: {
    create: allow,
    delete: allow,
    // admins read everything, other users their own posts, anonymous requests nothing
    read: ({ req }) =>
      req.user ? (req.user.role === 'admin' ? true : { owner: { equals: req.user.id } }) : false,
    update: allow,
  },
  fields: [
    { name: 'title', type: 'text', localized: true },
    { name: 'author', type: 'relationship', relationTo: 'authors' },
    { name: 'owner', type: 'relationship', relationTo: 'users' },
  ],
  hooks: {
    afterRead: [
      async ({ doc, req }) => {
        calls.postsAfterRead++
        if (req.query?.during && during && !req.context.during) {
          req.context.during = true
          await during()
        }
        if (req.query?.cookie) {
          req.responseHeaders = new Headers({ 'Set-Cookie': 'seen=1; Path=/' })
        }
        if (req.query?.transaction && !req.context.inTransaction) {
          // a read in the request's transaction (once per request)
          req.context.inTransaction = true
          await initTransaction(req)
          await req.payload.find({ collection: 'authors', depth: 0, req })
          await commitTransaction(req)
        }
        return doc
      },
    ],
  },
  responseCache: true,
}

/** No hooks: the fused read lanes serve it, population included (natively). */
const tags: CollectionConfig = {
  slug: 'tags',
  // (Payload's default read access: decided without running user code)
  access: { create: allow, update: allow },
  fields: [
    { name: 'label', type: 'text' },
    { name: 'group', type: 'relationship', relationTo: 'groups' },
  ],
  responseCache: true,
}

const groups: CollectionConfig = {
  slug: 'groups',
  access: { create: allow, update: allow },
  fields: [{ name: 'name', type: 'text' }],
}

const users: CollectionConfig = {
  slug: 'users',
  access: { create: allow, read: allow, update: allow },
  auth: { useAPIKey: true },
  fields: [{ name: 'role', type: 'text' }],
}

const settings: GlobalConfig = {
  slug: 'settings',
  access: { read: allow, update: allow },
  fields: [{ name: 'siteName', type: 'text' }],
  hooks: {
    afterRead: [
      ({ doc }) => {
        calls.settingsAfterRead++
        return doc
      },
    ],
  },
  responseCache: true,
}

type Instance = { config: SanitizedConfig; key: string; payload: Payload }

const instances: Payload[] = []

afterEach(async () => {
  while (instances.length) {
    await instances.pop()!.destroy()
  }
})

afterAll(async () => {
  await dropDatabases(createdDatabases)
})

const newDatabase = () => {
  const name = `${baseName}_rsp${counter++}`
  createdDatabases.push(name)
  return name
}

const start = async ({
  database = newDatabase(),
  drop = true,
  redis = redisURL!,
  responseCache = true,
}: {
  database?: string
  drop?: boolean
  redis?: string
  /** `false`: the same config without any opted-in collection / global */
  responseCache?: boolean
} = {}): Promise<{ database: string } & Instance> => {
  const optIn = <T extends CollectionConfig | GlobalConfig>(entity: T): T =>
    responseCache ? entity : { ...entity, responseCache: false }
  const config = await buildConfig({
    collections: [authors, groups, optIn(posts), optIn(tags), users],
    db: mongooseAdapter({
      ensureIndexes: true,
      readCache: { redis },
      url: mongoUrlFor(database),
    }),
    globals: [optIn(settings)],
    localization: { defaultLocale: 'en', fallback: true, locales: ['en', 'es'] },
    secret: 'TEST_SECRET',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const previousDrop = process.env.PAYLOAD_DROP_DATABASE
  process.env.PAYLOAD_DROP_DATABASE = drop ? 'true' : 'false'
  try {
    const key = `wprespc-${counter++}`
    const payload = await getPayload({ config, cron: false, key })
    instances.push(payload)
    const instance = { config, database, key, payload }
    await until(() => cacheOf(instance).isActive, 'the read cache to turn on')
    // the opt-in is noted at the instance's first request
    await get(instance, '/api/users?limit=1')
    return instance
  } finally {
    if (previousDrop === undefined) {
      delete process.env.PAYLOAD_DROP_DATABASE
    } else {
      process.env.PAYLOAD_DROP_DATABASE = previousDrop
    }
  }
}

const cacheOf = ({ payload }: { payload: Payload }) => {
  const cache = getDriverLane(payload.db)?.readCache
  if (!cache) {
    throw new Error('no read cache on the lane')
  }
  return cache
}

const until = async (condition: () => boolean, what: string, timeout = 10_000) => {
  const end = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

type Got = { body: string; headers: [string, string][]; status: number; statusText: string }

const request = async (
  { config, key }: Instance,
  path: string,
  init: { body?: string; headers?: Record<string, string>; method?: string } = {},
): Promise<Got> => {
  const response = await handleEndpoints({
    config,
    payloadInstanceCacheKey: key,
    request: new Request(`http://localhost:3000${path}`, init),
  })
  const headers: [string, string][] = []
  response.headers.forEach((value, name) => headers.push([name, value]))
  return {
    body: Buffer.from(await response.arrayBuffer()).toString('base64'),
    headers,
    status: response.status,
    statusText: response.statusText,
  }
}

const get = (instance: Instance, path: string, headers: Record<string, string> = {}) =>
  request(instance, path, { headers })

const text = (got: Got) => Buffer.from(got.body, 'base64').toString('utf8')
const json = (got: Got) => JSON.parse(text(got))

/** `read()` twice: the second is a hit (no hook runs) returning exactly the first response. */
const hitTwice = async (instance: Instance, read: () => Promise<Got>) => {
  const stats = cacheOf(instance).responseStats
  const first = await read()
  const fills = stats.fills
  expect(fills, 'the first response was kept').toBeGreaterThan(0)
  const hits = stats.hits
  const hooks = { ...calls }
  const second = await read()
  expect(stats.hits).toBe(hits + 1)
  expect(calls).toEqual(hooks)
  expect(second).toEqual(first)
  return second
}

/** A miss now: the response is produced (hooks run) and kept again. */
const expectMiss = async (instance: Instance, read: () => Promise<Got>) => {
  const stats = cacheOf(instance).responseStats
  const { fills, hits } = stats
  const got = await read()
  expect(stats.hits).toBe(hits)
  expect(stats.fills).toBe(fills + 1)
  return got
}

/** Not served and not kept. */
const expectUncached = async (instance: Instance, read: () => Promise<Got>) => {
  const stats = cacheOf(instance).responseStats
  const { fills, hits } = stats
  for (let i = 0; i < 2; i++) {
    await read()
  }
  expect(stats.hits).toBe(hits)
  expect(stats.fills).toBe(fills)
}

const seed = async ({ payload }: Instance) => {
  const newUser = async (name: string, role: string) => {
    const created = await payload.create({
      collection: 'users',
      data: { email: `${name}@x.com`, password: 'test-password-1!', role },
    })
    // (as the bench seeds its API key user)
    await payload.update({
      collection: 'users',
      data: { apiKey: `${name}-key`, enableAPIKey: true },
      id: created.id,
      overrideAccess: true,
    })
    return created
  }
  const admin = await newUser('admin', 'admin')
  const user = await newUser('user', 'user')
  const author = await payload.create({ collection: 'authors', data: { name: 'Ann' } })
  const mine = await payload.create({
    collection: 'posts',
    data: { author: author.id, owner: user.id, title: 'mine' },
  })
  const theirs = await payload.create({
    collection: 'posts',
    data: { author: author.id, owner: admin.id, title: 'theirs' },
  })
  await payload.update({
    collection: 'posts',
    data: { title: 'el mío' },
    id: mine.id,
    locale: 'es',
  })
  await payload.updateGlobal({ slug: 'settings', data: { siteName: 'site' } })
  return { admin, author, mine, theirs, user }
}

const asAdmin = { Authorization: 'users API-Key admin-key' }
const asUser = { Authorization: 'users API-Key user-key' }

describe.skipIf(!redisURL)('response cache', () => {
  it('serves the bytes a miss returns, running nothing', async () => {
    const a = await start()
    const { mine } = await seed(a)
    const plain = await start({ database: a.database, drop: false, responseCache: false })
    const paths = [
      '/api/posts?depth=1&sort=title',
      `/api/posts/${mine.id}?depth=1`,
      '/api/posts/count',
      '/api/globals/settings',
      '/api/posts/000000000000000000000000',
    ]
    for (const path of paths) {
      const read = () => get(a, path, asAdmin)
      const hit = await hitTwice(a, read)
      // what a request returns without the response cache
      expect(await get(plain, path, asAdmin), path).toEqual(hit)
    }
    expect(json(await get(a, '/api/posts/000000000000000000000000', asAdmin)).errors).toBeDefined()
    expect((await get(a, '/api/posts/000000000000000000000000', asAdmin)).status).toBe(404)
  })

  it('renews a response after a write to the collection it reads', async () => {
    const a = await start()
    const { mine } = await seed(a)
    const read = () => get(a, '/api/posts?sort=title&depth=0', asAdmin)
    await hitTwice(a, read)
    await a.payload.update({ collection: 'posts', data: { title: 'changed' }, id: mine.id })
    const got = await expectMiss(a, read)
    expect(json(got).docs.map((doc: { title: string }) => doc.title)).toEqual(['changed', 'theirs'])
    await hitTwice(a, read)
  })

  it('renews a response after a write to a populated collection', async () => {
    const a = await start()
    const { author, mine } = await seed(a)
    const read = () => get(a, `/api/posts/${mine.id}?depth=1`, asAdmin)
    await hitTwice(a, read)
    await a.payload.update({ collection: 'authors', data: { name: 'Bea' }, id: author.id })
    expect(json(await expectMiss(a, read)).author.name).toBe('Bea')
    await hitTwice(a, read)
    // a write to a collection the request does not read keeps it
    await a.payload.updateGlobal({ slug: 'settings', data: { siteName: 'other' } })
    await hitTwice(a, read)
  })

  it("renews a response after a write to the requesting user's doc", async () => {
    const a = await start()
    const { user } = await seed(a)
    const read = () => get(a, '/api/posts?sort=title&depth=0', asUser)
    expect(json(await read()).docs.map((doc: { title: string }) => doc.title)).toEqual(['mine'])
    await hitTwice(a, read)
    // the user lookup of the API key strategy read the users collection
    await a.payload.update({ collection: 'users', data: { role: 'admin' }, id: user.id })
    const got = await expectMiss(a, read)
    expect(json(got).docs.map((doc: { title: string }) => doc.title)).toEqual(['mine', 'theirs'])
  })

  it('renews a response the fused read lanes served after a write', async () => {
    const a = await start()
    await seed(a)
    const group = await a.payload.create({ collection: 'groups', data: { name: 'g1' } })
    const tag = await a.payload.create({
      collection: 'tags',
      data: { group: group.id, label: 't1' },
    })
    const stats = cacheOf(a).responseStats
    const unknown = stats.unknownReads
    const read = () => get(a, `/api/tags/${tag.id}?depth=0`, asAdmin)
    expect(json(await read()).label).toBe('t1')
    await hitTwice(a, read)
    // (a native read whose collections the cache cannot tell: kept, depending on every write)
    expect(stats.unknownReads).toBeGreaterThan(unknown)
    await a.payload.update({ collection: 'tags', data: { label: 't2' }, id: tag.id })
    expect(json(await expectMiss(a, read)).label).toBe('t2')
    await hitTwice(a, read)
    await a.payload.update({ collection: 'groups', data: { name: 'g2' }, id: group.id })
    await expectMiss(a, read)
  })

  it('does not keep a response when another instance wrote what it read while it ran', async () => {
    const a = await start()
    const { mine } = await seed(a)
    const b = await start({ database: a.database, drop: false })
    const cacheA = cacheOf(a)
    const read = () => get(a, `/api/posts/${mine.id}?depth=0&during=1`, asAdmin)
    during = async () => {
      during = undefined
      const received = cacheA.stats.received
      await b.payload.update({ collection: 'posts', data: { title: 'meanwhile' }, id: mine.id })
      await until(() => cacheA.stats.received > received, "b's write to reach a")
    }
    try {
      const { dropped, fills } = cacheA.responseStats
      expect(json(await read()).title).toBe('mine')
      expect(cacheA.responseStats.fills).toBe(fills)
      expect(cacheA.responseStats.dropped).toBe(dropped + 1)
      expect(json(await expectMiss(a, read)).title).toBe('meanwhile')
    } finally {
      during = undefined
    }
  })

  it("renews a response after another instance's write (Redis)", async () => {
    const a = await start()
    const { mine } = await seed(a)
    const b = await start({ database: a.database, drop: false })
    const cacheA = cacheOf(a)
    const read = () => get(a, `/api/posts/${mine.id}?depth=0`, asAdmin)
    await hitTwice(a, read)
    const received = cacheA.stats.received
    await b.payload.update({ collection: 'posts', data: { title: 'from b' }, id: mine.id })
    await until(() => cacheA.stats.received > received, "b's write to reach a")
    expect(json(await expectMiss(a, read)).title).toBe('from b')
    await hitTwice(a, read)
  })

  it('keeps responses per credential', async () => {
    const a = await start()
    await seed(a)
    const path = '/api/posts?sort=title&depth=0'
    const titles = (got: Got) => json(got).docs.map((doc: { title: string }) => doc.title)
    await hitTwice(a, () => get(a, path, asAdmin))
    expect(titles(await get(a, path, asAdmin))).toEqual(['mine', 'theirs'])
    // another credential is another response (kept on its own)
    expect(titles(await expectMiss(a, () => get(a, path, asUser)))).toEqual(['mine'])
    expect(titles(await hitTwice(a, () => get(a, path, asUser)))).toEqual(['mine'])
    const anonymous = await get(a, path)
    expect(anonymous.status).toBe(403)
    expect(titles(await get(a, path, asAdmin))).toEqual(['mine', 'theirs'])
    // a JWT: kept for the logged-in user, no longer than the token is valid
    const { token } = await a.payload.login({
      collection: 'users',
      data: { email: 'user@x.com', password: 'test-password-1!' },
    })
    const asJWT = { Authorization: `JWT ${token}` }
    expect(titles(await expectMiss(a, () => get(a, path, asJWT)))).toEqual(['mine'])
    await hitTwice(a, () => get(a, path, asJWT))
    // an invalid token authenticates nobody: not kept
    await expectUncached(a, () => get(a, path, { Authorization: `JWT ${token}x` }))
  })

  it('keeps responses per locale and language', async () => {
    const a = await start()
    const { mine } = await seed(a)
    const titleIn = async (query: string, headers: Record<string, string> = {}) =>
      json(await get(a, `/api/posts/${mine.id}?depth=0${query}`, { ...asAdmin, ...headers })).title
    await hitTwice(a, () => get(a, `/api/posts/${mine.id}?depth=0&locale=es`, asAdmin))
    expect(await titleIn('&locale=es')).toBe('el mío')
    expect(await titleIn('&locale=en')).toBe('mine')
    expect(await titleIn('')).toBe('mine')
    expect(await titleIn('&locale=es')).toBe('el mío')
    // the error message's language (Accept-Language)
    const missing = (language: string) =>
      get(a, '/api/posts/000000000000000000000000', { ...asAdmin, 'Accept-Language': language })
    await hitTwice(a, () => missing('en'))
    // (another request header: another response, kept on its own)
    await expectMiss(a, () => missing('es'))
    await hitTwice(a, () => missing('es'))
  })

  it('keeps nothing for collections that did not opt in (or with PAYLOAD_RESPONSE_CACHE)', async () => {
    const a = await start()
    await seed(a)
    await expectUncached(a, () => get(a, '/api/authors', asAdmin))
    const previous = process.env.PAYLOAD_RESPONSE_CACHE
    process.env.PAYLOAD_RESPONSE_CACHE = 'authors'
    try {
      await expectMiss(a, () => get(a, '/api/authors?depth=0', asAdmin))
      await hitTwice(a, () => get(a, '/api/authors?depth=0', asAdmin))
    } finally {
      if (previous === undefined) {
        delete process.env.PAYLOAD_RESPONSE_CACHE
      } else {
        process.env.PAYLOAD_RESPONSE_CACHE = previous
      }
    }
    await expectUncached(a, () => get(a, '/api/authors?depth=0', asAdmin))
  })

  it('keeps nothing for requests with a body, transactions or cookies', async () => {
    const a = await start()
    await seed(a)
    // a POST read (method override): its query comes from the body
    await expectUncached(a, () =>
      request(a, '/api/posts', {
        body: 'depth=0&sort=title',
        headers: {
          ...asAdmin,
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Payload-HTTP-Method-Override': 'GET',
        },
        method: 'POST',
      }),
    )
    // writes are never cached
    await expectUncached(a, () =>
      request(a, '/api/authors', {
        body: JSON.stringify({ name: 'new' }),
        headers: { ...asAdmin, 'Content-Type': 'application/json' },
        method: 'POST',
      }),
    )
    // a hook read in a transaction
    expect((await get(a, '/api/posts?depth=0&transaction=1', asAdmin)).status).toBe(200)
    await expectUncached(a, () => get(a, '/api/posts?depth=0&transaction=1', asAdmin))
    // a response setting a cookie
    const withCookie = await get(a, '/api/posts?depth=0&cookie=1', asAdmin)
    expect(withCookie.headers.some(([name]) => name === 'set-cookie')).toBe(true)
    await expectUncached(a, () => get(a, '/api/posts?depth=0&cookie=1', asAdmin))
  })

  it('serves and keeps nothing while Redis is unreachable', async () => {
    const proxy = await redisProxy()
    try {
      const a = await start({ redis: proxy.url })
      const { mine } = await seed(a)
      const cache = cacheOf(a)
      const read = () => get(a, `/api/posts/${mine.id}?depth=0`, asAdmin)
      await hitTwice(a, read)
      proxy.cut()
      await until(() => !cache.isActive, 'the cache to turn off')
      expect(cache.responseSize().entries).toBe(0)
      const hooks = calls.postsAfterRead
      await expectUncached(a, read)
      expect(calls.postsAfterRead).toBe(hooks + 2)
      proxy.restore()
      await until(() => cache.isActive, 'the cache to turn back on')
      await expectMiss(a, read)
      await hitTwice(a, read)
    } finally {
      await proxy.close()
    }
  })
})

/** A TCP proxy to the test Redis that the test can cut (connections closed, new ones refused). */
const redisProxy = async () => {
  const target = new URL(redisURL!)
  const sockets = new Set<net.Socket>()
  let isCut = false
  const server = net.createServer((client) => {
    if (isCut) {
      client.destroy()
      return
    }
    const upstream = net.connect(Number(target.port || 6379), target.hostname)
    sockets.add(client).add(upstream)
    client.on('data', (data) => upstream.write(data))
    upstream.on('data', (data) => client.write(data))
    const close = () => {
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
    }
    client.on('error', close).on('close', close)
    upstream.on('error', close).on('close', close)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dropAll = () => {
    for (const socket of sockets) {
      socket.destroy()
    }
  }
  return {
    close: async () => {
      isCut = true
      dropAll()
      await new Promise((resolve) => server.close(resolve))
    },
    cut: () => {
      isCut = true
      dropAll()
    },
    restore: () => {
      isCut = false
    },
    url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
  }
}
