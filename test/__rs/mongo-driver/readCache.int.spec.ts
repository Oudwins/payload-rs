/**
 * The driver lane's read cache (packages/engine-rs/src/mongo-driver/readCache.ts) on a real server
 * and a real Redis, with the default engine (PAYLOAD_ENGINE unset):
 *
 * - hits return what a miss returns (fresh objects, same JSON, key order included), hooks run on
 *   every request, and a hit settles through the engine's settle port (never synchronously),
 * - every write path through Payload invalidates (collections, drafts / versions, globals, bulk
 *   writes, upserts, jobs, preferences, joins, raw writes on the adapter's models, transactions),
 * - a second instance sharing the database and the Redis server sees the first one's writes,
 * - a read that settles after a concurrent write is not kept; reads in a transaction bypass,
 * - with Redis unreachable the cache is off (empty, nothing served) and comes back empty.
 *
 *     PAYLOAD_READ_CACHE_TEST_REDIS=redis://127.0.0.1:6391 PAYLOAD_DATABASE=mongodb MONGODB_URL=... \
 *       pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts test/__rs/mongo-driver/readCache.int.spec.ts
 */
import type { CollectionConfig, GlobalConfig, Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { createHook } from 'node:async_hooks'
import net from 'node:net'
import {
  buildConfig,
  commitTransaction,
  createPayloadRequest,
  getPayload,
  initTransaction,
  killTransaction,
} from 'payload'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { getDriverLane } from '../../../packages/engine-rs/src/mongo-driver/index.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('readCache.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
}

const redisURL = process.env.PAYLOAD_READ_CACHE_TEST_REDIS

/** Wake-ups of the engine's settle port (crates/payload-node/src/settle.rs `payloadEngineSettle`). */
const settleResources = new Set<number>()
let settleWakes = 0
createHook({
  before(id) {
    if (settleResources.has(id)) {
      settleWakes++
    }
  },
  init(id, type) {
    if (type === 'payloadEngineSettle') {
      settleResources.add(id)
    }
  },
}).enable()

const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wprcache'
const createdDatabases: string[] = []
let counter = 0
const allow = () => true
let afterReadCalls = 0

const authors: CollectionConfig = {
  slug: 'authors',
  access: { create: allow, delete: allow, read: allow, update: allow },
  fields: [
    { name: 'name', type: 'text' },
    { name: 'posts', type: 'join', collection: 'posts', on: 'author' },
  ],
}

const posts: CollectionConfig = {
  slug: 'posts',
  access: { create: allow, delete: allow, read: allow, readVersions: allow, update: allow },
  fields: [
    { name: 'title', type: 'text' },
    { name: 'views', type: 'number' },
    { name: 'tag', type: 'text' },
    { name: 'author', type: 'relationship', relationTo: 'authors' },
    { name: 'items', type: 'array', fields: [{ name: 'label', type: 'text' }] },
  ],
  hooks: {
    afterRead: [
      ({ doc }) => {
        afterReadCalls++
        return doc
      },
    ],
  },
  versions: { drafts: true },
}

const settings: GlobalConfig = {
  slug: 'settings',
  access: { read: allow, update: allow },
  fields: [{ name: 'siteName', type: 'text' }],
  versions: { drafts: true },
}

const instances: Payload[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (instances.length) {
    await instances.pop()!.destroy()
  }
})

afterAll(async () => {
  await dropDatabases(createdDatabases)
})

const newDatabase = () => {
  const name = `${baseName}_rc${counter++}`
  createdDatabases.push(name)
  return name
}

const start = async ({
  database = newDatabase(),
  drop = true,
  readCache,
}: {
  database?: string
  drop?: boolean
  readCache?: { maxBytes?: number; redis: string } | false
}) => {
  const config = await buildConfig({
    collections: [authors, posts],
    db: mongooseAdapter({
      ensureIndexes: true,
      readCache: readCache === false ? undefined : (readCache ?? { redis: redisURL! }),
      url: mongoUrlFor(database),
    }),
    globals: [settings],
    jobs: {
      deleteJobOnComplete: false,
      tasks: [
        {
          slug: 'noop',
          handler: () => ({ output: {} }),
        },
      ],
    },
    secret: 'TEST_SECRET',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const previousDrop = process.env.PAYLOAD_DROP_DATABASE
  process.env.PAYLOAD_DROP_DATABASE = drop ? 'true' : 'false'
  try {
    const payload = await getPayload({ config, cron: false, key: `wprcache-${counter++}` })
    instances.push(payload)
    return { database, payload }
  } finally {
    if (previousDrop === undefined) {
      delete process.env.PAYLOAD_DROP_DATABASE
    } else {
      process.env.PAYLOAD_DROP_DATABASE = previousDrop
    }
  }
}

const cacheOf = (payload: Payload) => {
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

const active = async (payload: Payload) => {
  const cache = cacheOf(payload)
  await until(() => cache.isActive, 'the read cache to turn on')
  return cache
}

const json = (value: unknown) => JSON.stringify(value)

const newRequest = (payload: Payload) =>
  createPayloadRequest({ payload } as Parameters<typeof createPayloadRequest>[0])

/** Waits until no invalidation from another instance arrived for 100 ms. */
const quiet = async (cache: { stats: { received: number } }) => {
  for (;;) {
    const received = cache.stats.received
    await new Promise((resolve) => setTimeout(resolve, 100))
    if (cache.stats.received === received) {
      return
    }
  }
}

/** `read` twice: the second call is a hit returning the same JSON as the first. */
const hitTwice = async <T>(payload: Payload, read: () => Promise<T>) => {
  const cache = cacheOf(payload)
  const first = await read()
  const hits = cache.stats.hits
  const before = JSON.stringify(cache.stats)
  const second = await read()
  expect(cache.stats.hits, `${before} -> ${JSON.stringify(cache.stats)}`).toBeGreaterThan(hits)
  expect(json(second)).toBe(json(first))
  return second
}

const titles = (result: { docs: { title?: null | string }[] }) =>
  result.docs.map((doc) => doc.title).sort()

/**
 * The adapter's `find` (the driver lane; a local API read may be served by the fused read lanes
 * instead, which do not use the cache).
 */
const dbFind =
  (payload: Payload, collection: string, extra: Record<string, unknown> = {}) =>
  () =>
    payload.db.find({ collection, limit: 0, sort: 'title', where: {}, ...extra }) as Promise<{
      docs: Record<string, any>[]
      totalDocs: number
    }>

describe.skipIf(!redisURL)('driver lane read cache', () => {
  it('serves hits equal to misses as fresh objects, running hooks every time', async () => {
    const { database, payload } = await start({})
    const cache = await active(payload)
    const author = await payload.create({ collection: 'authors', data: { name: 'Ann' } })
    for (let i = 0; i < 3; i++) {
      await payload.create({
        collection: 'posts',
        data: {
          author: author.id,
          items: [{ label: `l${i}` }],
          tag: 'a',
          title: `p${i}`,
          views: i,
        },
      })
    }
    // [name, read on an instance, whether it must be served by the driver lane (hits)]
    const readsOf = (p: Payload): [string, () => Promise<unknown>, boolean][] => [
      ['find', () => p.find({ collection: 'posts', depth: 1, sort: 'views' }), false],
      [
        'find where',
        () => p.find({ collection: 'posts', where: { views: { greater_than_equal: 1 } } }),
        false,
      ],
      ['findByID', () => p.findByID({ collection: 'authors', id: author.id }), false],
      ['count', () => p.count({ collection: 'posts', where: { tag: { equals: 'a' } } }), false],
      ['join', () => p.find({ collection: 'authors', depth: 0 }), false],
      ['distinct', () => p.findDistinct({ collection: 'posts', field: 'tag' }), false],
      ['versions', () => p.findVersions({ collection: 'posts' }), false],
      ['global', () => p.findGlobal({ slug: 'settings' }), false],
      ['db.find', dbFind(p, 'posts', { sort: 'views' }), true],
      ['db.find select', dbFind(p, 'posts', { select: { title: true } }), true],
      [
        'db.find joins',
        dbFind(p, 'authors', { joins: { posts: { limit: 10, sort: '-createdAt', where: {} } } }),
        true,
      ],
      [
        'db.findOne',
        () => p.db.findOne({ collection: 'posts', where: { title: { equals: 'p1' } } }),
        true,
      ],
      [
        'db.count',
        () => p.db.count({ collection: 'posts', where: { views: { less_than: 2 } } }),
        true,
      ],
      [
        'db.findDistinct',
        () =>
          p.db.findDistinct({
            collection: 'posts',
            field: 'title',
            limit: 0,
            sort: 'title',
            where: {},
          } as any),
        true,
      ],
      [
        'db.findVersions',
        () => p.db.findVersions({ collection: 'posts', limit: 0, sort: '-updatedAt', where: {} }),
        true,
      ],
    ]
    // the reference: the same reads on an instance without the cache
    const { payload: plain } = await start({ database, drop: false, readCache: false })
    const reference: Record<string, string> = {}
    for (const [name, read] of readsOf(plain)) {
      reference[name] = json(await read())
    }
    for (const [name, read, isLane] of readsOf(payload)) {
      const hitsBefore = cache.stats.hits
      const value = await read()
      expect(json(value), name).toBe(reference[name])
      const again = await read()
      expect(json(again), name).toBe(reference[name])
      if (isLane) {
        expect(cache.stats.hits, name).toBeGreaterThan(hitsBefore)
      }
      if (value && typeof value === 'object') {
        // fresh objects on every hit
        expect(again).not.toBe(value)
      }
    }
    // a caller mutating a hit's documents does not change the next hit
    const a = await payload.find({ collection: 'posts', sort: 'views' })
    a.docs[0]!.title = 'mutated'
    const b = await payload.find({ collection: 'posts', sort: 'views' })
    expect(b.docs[0]!.title).toBe('p0')
    // hooks run on hits too
    const calls = afterReadCalls
    await payload.find({ collection: 'posts', sort: 'views' })
    expect(afterReadCalls - calls).toBe(3)
  })

  it('settles hits on the engine settle port, never inside the caller microtask drain', async () => {
    const { payload } = await start({})
    const cache = await active(payload)
    await payload.create({ collection: 'posts', data: { title: 'tick' } })
    const read = () => payload.db.find({ collection: 'posts', where: {} })
    for (const kind of ['miss', 'hit']) {
      const hits = cache.stats.hits
      let isSettled = false
      const wakes = settleWakes
      const promise = read().then((result) => {
        isSettled = true
        return result
      })
      for (let i = 0; i < 2000; i++) {
        await Promise.resolve()
      }
      expect(isSettled, kind).toBe(false)
      await promise
      expect(settleWakes, kind).toBeGreaterThan(wakes)
      expect(cache.stats.hits - hits, kind).toBe(kind === 'hit' ? 1 : 0)
    }
    expect(settleResources.size).toBeGreaterThan(0)
  })

  it('invalidates on every write path through Payload', async () => {
    const { payload } = await start({})
    await active(payload)
    const author = await payload.create({ collection: 'authors', data: { name: 'Ann' } })
    const post = await payload.create({
      collection: 'posts',
      data: { author: author.id, title: 'one', views: 1 },
    })
    const find = dbFind(payload, 'posts')

    await hitTwice(payload, find)
    await payload.create({ collection: 'posts', data: { title: 'two', views: 2 } })
    expect(titles(await find())).toEqual(['one', 'two'])

    await hitTwice(payload, find)
    await payload.update({ collection: 'posts', data: { title: 'uno' }, id: post.id })
    expect(titles(await find())).toEqual(['two', 'uno'])

    // bulk update / delete (where)
    await hitTwice(payload, find)
    await payload.update({
      collection: 'posts',
      data: { tag: 'bulk' },
      where: { views: { exists: true } },
    })
    expect((await find()).docs.map((doc) => doc.tag)).toEqual(['bulk', 'bulk'])

    await hitTwice(payload, find)
    await payload.delete({ collection: 'posts', where: { title: { equals: 'two' } } })
    expect(titles(await find())).toEqual(['uno'])

    // upsert
    await hitTwice(payload, find)
    await payload.db.upsert({
      collection: 'posts',
      data: { title: 'three' },
      req: {},
      where: { title: { equals: 'three' } },
    })
    expect(titles(await find())).toEqual(['three', 'uno'])

    // drafts: a draft goes to the versions collection only; publishing changes the document
    const versions = () =>
      payload.db.findVersions({ collection: 'posts', limit: 0, sort: '-updatedAt', where: {} })
    await hitTwice(payload, versions)
    const versionCount = (await versions()).totalDocs
    await payload.update({
      collection: 'posts',
      data: { title: 'draft' },
      draft: true,
      id: post.id,
    })
    expect((await versions()).totalDocs).toBe(versionCount + 1)
    await hitTwice(payload, find)
    await payload.update({
      collection: 'posts',
      data: { _status: 'published', title: 'published' },
      id: post.id,
    })
    expect(titles(await find())).toEqual(['published', 'three'])

    // globals and their versions
    const global = () => payload.db.findGlobal({ slug: 'settings', where: {} })
    await hitTwice(payload, () => payload.db.find({ collection: 'authors', where: {} }))
    await payload.updateGlobal({ slug: 'settings', data: { siteName: 's1' } })
    await hitTwice(payload, global)
    await payload.updateGlobal({ slug: 'settings', data: { siteName: 's2' } })
    expect((await global())?.siteName).toBe('s2')
    const globalVersions = () =>
      payload.db.findGlobalVersions({ global: 'settings', limit: 0, sort: '-updatedAt', where: {} })
    await hitTwice(payload, globalVersions)
    await payload.updateGlobal({ slug: 'settings', data: { siteName: 's3' }, draft: true })
    expect((await globalVersions()).docs[0]?.version.siteName).toBe('s3')

    // joins: an author's posts change with a write to posts only
    const joined = dbFind(payload, 'authors', {
      joins: { posts: { limit: 10, sort: '-createdAt', where: {} } },
      sort: 'name',
    })
    await hitTwice(payload, joined)
    await payload.create({ collection: 'posts', data: { author: author.id, title: 'joined' } })
    const joinedDocs = (await joined()).docs[0]!.posts!.docs!
    expect(joinedDocs).toHaveLength(2)

    // jobs (the driver lane's own writes) and preferences
    const jobs = dbFind(payload, 'payload-jobs', { sort: 'createdAt' })
    await hitTwice(payload, jobs)
    await payload.jobs.queue({ input: {}, overrideAccess: true, task: 'noop' as any })
    expect((await jobs()).totalDocs).toBe(1)
    await hitTwice(payload, jobs)
    await payload.jobs.run({ overrideAccess: true })
    expect((await jobs()).docs[0]?.completedAt).toBeTruthy()

    // raw writes on the adapter's models (migrations' path) and its connection
    await hitTwice(payload, find)
    await payload.db.collections.posts!.updateOne({ _id: post.id }, { $set: { title: 'raw' } })
    expect(titles(await find())).toContain('raw')
    await hitTwice(payload, find)
    await payload.db.connection
      .collection('posts')
      .updateOne({ title: 'three' }, { $set: { title: 'raw2' } })
    expect(titles(await find())).toContain('raw2')
    await hitTwice(payload, find)
    await payload.db.collections.posts!.deleteMany({ title: 'raw2' })
    expect(titles(await find())).not.toContain('raw2')
  })

  it('bypasses reads inside a transaction and invalidates when it commits', async () => {
    const { payload } = await start({})
    const cache = await active(payload)
    const post = await payload.create({ collection: 'posts', data: { title: 'before' } })
    const find = dbFind(payload, 'posts')
    await hitTwice(payload, find)
    const req = await newRequest(payload)
    await initTransaction(req)
    expect(req.transactionID).toBeTruthy()
    await payload.update({ collection: 'posts', data: { title: 'inside' }, id: post.id, req })
    // the transaction's reads never consult the cache (no hit, no miss, no fill)
    const { fills, hits, misses } = cache.stats
    expect(titles(await dbFind(payload, 'posts', { req })())).toEqual(['inside'])
    expect(titles(await dbFind(payload, 'posts', { req })())).toEqual(['inside'])
    expect([cache.stats.fills, cache.stats.hits, cache.stats.misses]).toEqual([fills, hits, misses])
    // outside the transaction: the committed state (cached again meanwhile)
    expect(titles(await find())).toEqual(['before'])
    expect(titles(await find())).toEqual(['before'])
    await commitTransaction(req)
    expect(titles(await find())).toEqual(['inside'])

    // an aborted transaction leaves the cached state valid
    const req2 = await newRequest(payload)
    await initTransaction(req2)
    await payload.update({
      collection: 'posts',
      data: { title: 'aborted' },
      id: post.id,
      req: req2,
    })
    await killTransaction(req2)
    expect(titles(await find())).toEqual(['inside'])
  })

  it('drops a fill whose read settles after a concurrent write', async () => {
    const { payload } = await start({})
    const cache = await active(payload)
    const post = await payload.create({ collection: 'posts', data: { title: 'old' } })
    const lane = getDriverLane(payload.db)!
    const original = lane.binding.paginate
    let isDelaying = true
    vi.spyOn(lane.binding, 'paginate').mockImplementation(async (...args) => {
      const text = await original(...args)
      if (isDelaying) {
        isDelaying = false
        // the read's result is in; a write lands before it settles
        await payload.db.updateOne({
          collection: 'posts',
          data: { title: 'new' },
          id: post.id,
          req: {},
        })
      }
      return text
    })
    const dropped = cache.stats.dropped
    const stale = await dbFind(payload, 'posts')()
    expect(titles(stale)).toEqual(['old'])
    expect(cache.stats.dropped).toBeGreaterThan(dropped)
    expect(titles(await dbFind(payload, 'posts')())).toEqual(['new'])
  })

  it('invalidates the entries of another instance sharing Redis', async () => {
    const { database, payload: a } = await start({})
    const { payload: b } = await start({ database, drop: false })
    const cacheA = await active(a)
    await active(b)
    const post = await b.create({ collection: 'posts', data: { title: 'first' } })
    const find = dbFind(a, 'posts')
    await until(() => cacheA.stats.received > 0, 'the create to reach instance a')
    await quiet(cacheA)
    await hitTwice(a, find)
    const received = cacheA.stats.received
    await b.update({ collection: 'posts', data: { title: 'second' }, id: post.id })
    await until(() => cacheA.stats.received > received, 'the update to reach instance a')
    expect(titles(await find())).toEqual(['second'])
    await quiet(cacheA)

    // a write of b while a's read is in flight
    await hitTwice(a, find)
    const lane = getDriverLane(a.db)!
    const original = lane.binding.paginate
    let isDelaying = true
    const receivedBefore = cacheA.stats.received
    vi.spyOn(lane.binding, 'paginate').mockImplementation(async (...args) => {
      const text = await original(...args)
      if (isDelaying) {
        isDelaying = false
        await b.update({ collection: 'posts', data: { title: 'third' }, id: post.id })
        await until(() => cacheA.stats.received > receivedBefore, 'the update to reach a')
      }
      return text
    })
    const inFlight = dbFind(a, 'posts', { where: { title: { exists: true } } })
    await inFlight()
    vi.restoreAllMocks()
    expect(titles(await inFlight())).toEqual(['third'])
  })

  it('turns off while Redis is unreachable, and back on empty', async () => {
    // a TCP proxy to Redis that the test can cut
    const target = new URL(redisURL!)
    const sockets = new Set<net.Socket>()
    let isCut = false
    const proxy = net.createServer((client) => {
      if (isCut) {
        client.destroy()
        return
      }
      const upstream = net.connect(Number(target.port || 6379), target.hostname)
      sockets.add(client).add(upstream)
      client.pipe(upstream).pipe(client)
      const close = () => {
        client.destroy()
        upstream.destroy()
      }
      client.on('error', close).on('close', close)
      upstream.on('error', close).on('close', close)
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const proxyURL = `redis://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`
    try {
      const { database, payload: a } = await start({ readCache: { redis: proxyURL } })
      const { payload: b } = await start({ database, drop: false })
      const cacheA = await active(a)
      const cacheB = await active(b)
      const post = await a.create({ collection: 'posts', data: { title: 'up' } })
      const find = dbFind(a, 'posts')
      await hitTwice(a, find)

      isCut = true
      for (const socket of sockets) {
        socket.destroy()
      }
      await until(() => !cacheA.isActive, 'the cache to turn off')
      expect(cacheA.size().entries).toBe(0)
      // b writes; a must not serve its old entry (it has none, and does not fill while off)
      await b.update({ collection: 'posts', data: { title: 'while down' }, id: post.id })
      const bypassed = cacheA.stats.bypassed
      expect(titles(await find())).toEqual(['while down'])
      expect(titles(await find())).toEqual(['while down'])
      expect(cacheA.stats.bypassed).toBeGreaterThan(bypassed)
      expect(cacheA.size().entries).toBe(0)

      // a writes while it cannot publish: b is told to drop everything once a is back
      const findB = dbFind(b, 'posts')
      await hitTwice(b, findB)
      await a.update({ collection: 'posts', data: { title: 'a while down' }, id: post.id })
      const receivedB = cacheB.stats.received
      isCut = false
      await active(a)
      await until(() => cacheB.stats.received > receivedB, 'the flush to reach b')
      expect(titles(await findB())).toEqual(['a while down'])
      expect(titles(await find())).toEqual(['a while down'])
      await hitTwice(a, find)
    } finally {
      isCut = true
      for (const socket of sockets) {
        socket.destroy()
      }
      await new Promise((resolve) => proxy.close(resolve))
    }
  })

  it('stays off when Redis is unreachable from the start', async () => {
    const closed = net.createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const port = (closed.address() as net.AddressInfo).port
    await new Promise((resolve) => closed.close(resolve))
    const { payload } = await start({ readCache: { redis: `redis://127.0.0.1:${port}` } })
    const cache = cacheOf(payload)
    await payload.create({ collection: 'posts', data: { title: 'x' } })
    await payload.find({ collection: 'posts' })
    await payload.find({ collection: 'posts' })
    expect(cache.isActive).toBe(false)
    expect(cache.stats.hits).toBe(0)
    expect(cache.size().entries).toBe(0)
  })

  it('bounds the cached bytes (least recently used first)', async () => {
    const { payload } = await start({ readCache: { maxBytes: 64 * 1024, redis: redisURL! } })
    const cache = await active(payload)
    await payload.create({ collection: 'posts', data: { title: 'x'.repeat(2000) } })
    for (let i = 0; i < 100; i++) {
      await payload.find({ collection: 'posts', where: { views: { not_equals: i } } })
    }
    expect(cache.size().bytes).toBeLessThanOrEqual(64 * 1024)
    expect(cache.stats.evicted).toBeGreaterThan(0)
  })
})
