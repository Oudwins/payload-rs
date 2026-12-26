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
 * - with Redis unreachable the cache is off (empty, nothing served) and comes back empty; a lapsed
 *   lease alone (an event-loop stall) keeps the entries and revalidates them,
 * - with readPreference `nearest`, only reads fenced at a sync point after every write fill (the
 *   causal fill fence), checked against a simulated lagging secondary.
 *
 *     PAYLOAD_READ_CACHE_TEST_REDIS=redis://127.0.0.1:6391 PAYLOAD_DATABASE=mongodb MONGODB_URL=... \
 *       pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts test/__rs/mongo-driver/readCache.int.spec.ts
 */
import type { CollectionConfig, GlobalConfig, Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { createHook } from 'node:async_hooks'
import { createRequire } from 'node:module'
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
import {
  readCacheTuning,
  touchedBy,
} from '../../../packages/engine-rs/src/mongo-driver/readCache.js'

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

const users: CollectionConfig = {
  slug: 'users',
  auth: true,
  fields: [],
}

const start = async ({
  database = newDatabase(),
  drop = true,
  env = {},
  logs,
  prodMigrations,
  readCache,
  readPreference,
}: {
  database?: string
  drop?: boolean
  /** environment variables set while the instance starts */
  env?: Record<string, string>
  /** collects the instance's log lines */
  logs?: string[]
  prodMigrations?: { down: () => Promise<void>; name: string; up: (args: any) => Promise<void> }[]
  /** `'env'`: from PAYLOAD_MONGO_READ_CACHE */
  readCache?: 'env' | { maxBytes?: number; redis: string } | false
  readPreference?: string
}) => {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  const restoreEnv = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
  const config = await buildConfig({
    collections: [authors, posts, users],
    db: mongooseAdapter({
      ...(readPreference ? { connectOptions: { readPreference } as any } : {}),
      ensureIndexes: true,
      prodMigrations,
      ...(readCache === 'env'
        ? {}
        : { readCache: readCache === false ? undefined : (readCache ?? { redis: redisURL! }) }),
      url: mongoUrlFor(database),
    }),
    globals: [settings],
    ...(logs
      ? {
          logger: {
            destination: {
              write: (line: string) => {
                logs.push(line)
              },
            },
            options: {},
          } as any,
        }
      : {}),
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
    restoreEnv()
    if (previousDrop === undefined) {
      delete process.env.PAYLOAD_DROP_DATABASE
    } else {
      process.env.PAYLOAD_DROP_DATABASE = previousDrop
    }
  }
}

/** Destroys `payload` now (instead of after the test). */
const destroy = async (payload: Payload) => {
  instances.splice(instances.indexOf(payload), 1)
  await payload.destroy()
}

/**
 * A TCP proxy to the test Redis that the test can cut (connections closed, new ones refused) or
 * freeze (connections stay open, nothing passes: a silent drop).
 */
const redisProxy = async () => {
  const target = new URL(redisURL!)
  const sockets = new Set<net.Socket>()
  let isCut = false
  let isFrozen = false
  const server = net.createServer((client) => {
    if (isCut) {
      client.destroy()
      return
    }
    const upstream = net.connect(Number(target.port || 6379), target.hostname)
    sockets.add(client).add(upstream)
    client.on('data', (data) => !isFrozen && upstream.write(data))
    upstream.on('data', (data) => !isFrozen && client.write(data))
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
    freeze: () => {
      isFrozen = true
    },
    restore: () => {
      isCut = false
      isFrozen = false
      // frozen connections lost bytes: start over
      dropAll()
    },
    url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
  }
}

/** A plain Redis client (raw epoch increments: a message that never arrives). */
const rawRedis = () => {
  const require = createRequire(import.meta.url)
  const { Redis } = require('../../../packages/kv-redis/node_modules/ioredis')
  return new Redis(redisURL!)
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

    // the driver lane's own writes (preferences; jobs are written the same way, but their
    // time-keyed reads are never cached)
    const preferences = dbFind(payload, 'payload-preferences', { sort: 'key' })
    await hitTwice(payload, preferences)
    await payload.db.create({
      collection: 'payload-preferences',
      data: {
        key: 'k',
        user: { relationTo: 'users', value: '0123456789abcdef01234567' },
        value: { a: 1 },
      },
      req: {},
    })
    expect((await preferences()).totalDocs).toBe(1)
    const jobs = dbFind(payload, 'payload-jobs', { sort: 'createdAt' })
    const bypassed = cacheOf(payload).stats.bypassed
    await jobs()
    expect(cacheOf(payload).stats.bypassed).toBe(bypassed + 1)
    await payload.jobs.queue({ input: {}, overrideAccess: true, task: 'noop' as any })
    expect((await jobs()).totalDocs).toBe(1)
    await payload.jobs.run({ overrideAccess: true })
    expect((await jobs()).docs[0]?.completedAt).toBeTruthy()

    // a client-level bulkWrite (one command for several namespaces) drops those namespaces only
    const database = payload.db.connection.name
    // (authors joins posts: a collection that does not read posts)
    const otherRead = () => payload.db.findGlobal({ slug: 'settings', where: {} })
    await hitTwice(payload, otherRead)
    await hitTwice(payload, find)
    await payload.db.connection.getClient().bulkWrite([
      {
        filter: {},
        name: 'updateMany',
        namespace: `${database}.posts`,
        update: { $set: { tag: 'client bulk' } },
      },
    ])
    expect((await find()).docs.every((doc) => doc.tag === 'client bulk')).toBe(true)
    const hits = cacheOf(payload).stats.hits
    await otherRead()
    expect(cacheOf(payload).stats.hits).toBe(hits + 1)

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
    const proxy = await redisProxy()
    try {
      const { database, payload: a } = await start({ readCache: { redis: proxy.url } })
      const { payload: b } = await start({ database, drop: false })
      const cacheA = await active(a)
      const cacheB = await active(b)
      const post = await a.create({ collection: 'posts', data: { title: 'up' } })
      const find = dbFind(a, 'posts')
      await quiet(cacheB)
      await hitTwice(a, find)

      proxy.cut()
      await until(() => !cacheA.isActive, 'the cache to turn off')
      expect(cacheA.size().entries).toBe(0)
      // b writes; a must not serve its old entry (it has none, and does not fill while off)
      await b.update({ collection: 'posts', data: { title: 'while down' }, id: post.id })
      const bypassed = cacheA.stats.bypassed
      expect(titles(await find())).toEqual(['while down'])
      expect(titles(await find())).toEqual(['while down'])
      expect(cacheA.stats.bypassed).toBeGreaterThan(bypassed)
      expect(cacheA.size().entries).toBe(0)

      // a writes while it cannot publish: the write stays pending and reaches b once a is back
      const findB = dbFind(b, 'posts')
      await hitTwice(b, findB)
      await a.update({ collection: 'posts', data: { title: 'a while down' }, id: post.id })
      const receivedB = cacheB.stats.received
      proxy.restore()
      await active(a)
      await until(() => cacheB.stats.received > receivedB, 'the pending write to reach b')
      expect(titles(await findB())).toEqual(['a while down'])
      expect(titles(await find())).toEqual(['a while down'])
      await hitTwice(a, find)
    } finally {
      await proxy.close()
    }
  })

  it('flushes the writes it could not publish when it closes', async () => {
    const proxy = await redisProxy()
    try {
      const { database, payload: a } = await start({ readCache: { redis: proxy.url } })
      const { payload: b } = await start({ database, drop: false })
      await active(a)
      const cacheB = await active(b)
      const post = await b.create({ collection: 'posts', data: { title: 'before' } })
      const findB = dbFind(b, 'posts')
      await hitTwice(b, findB)
      proxy.cut()
      await until(() => !cacheOf(a).isActive, 'a to turn off')
      // a short-lived writer: write, then destroy while Redis comes back
      await a.db.updateOne({
        collection: 'posts',
        data: { title: 'written then closed' },
        id: post.id,
        req: {},
      })
      const receivedB = cacheB.stats.received
      setTimeout(() => proxy.restore(), 200)
      await destroy(a)
      await until(() => cacheB.stats.received > receivedB, 'the flushed write to reach b')
      expect(titles(await findB())).toEqual(['written then closed'])
    } finally {
      await proxy.close()
    }
  })

  it('drops everything when an epoch increment arrives without its message', async () => {
    const { payload } = await start({})
    const cache = await active(payload)
    await payload.create({ collection: 'posts', data: { title: 'x' } })
    const find = dbFind(payload, 'posts')
    await hitTwice(payload, find)
    // another process's write whose message got lost (a silent subscriber drop, say)
    const redis = rawRedis()
    try {
      const lost = cache.stats.lostMessages
      const started = Date.now()
      await redis.incr(`payload:read-cache:${payload.db.connection.name}:epoch`)
      await until(() => cache.stats.lostMessages > lost, 'the lost message to be noticed')
      expect(Date.now() - started).toBeLessThan(
        2 * readCacheTuning.pollMs + readCacheTuning.graceMs + 200,
      )
      expect(cache.size().entries).toBe(0)
      const misses = cache.stats.misses
      await find()
      expect(cache.stats.misses).toBe(misses + 1)
    } finally {
      redis.disconnect()
    }
  })

  it('stops serving within the lease when Redis goes silent', async () => {
    const proxy = await redisProxy()
    try {
      const { database, payload: a } = await start({ readCache: { redis: proxy.url } })
      const { payload: b } = await start({ database, drop: false })
      const cacheA = await active(a)
      const post = await a.create({ collection: 'posts', data: { title: 'live' } })
      const find = dbFind(a, 'posts')
      await quiet(cacheA)
      await hitTwice(a, find)
      // no connection closes, nothing passes: only the lease and the heartbeat can tell
      proxy.freeze()
      const frozenAt = performance.now()
      await b.update({ collection: 'posts', data: { title: 'unseen' }, id: post.id })
      await until(() => {
        void find()
        return !cacheA.isActive
      }, 'a to stop serving')
      expect(performance.now() - frozenAt).toBeLessThan(
        readCacheTuning.leaseMs + 2 * readCacheTuning.pollMs + 500,
      )
      expect(titles(await find())).toEqual(['unseen'])
      proxy.restore()
      await active(a)
      expect(titles(await find())).toEqual(['unseen'])
    } finally {
      await proxy.close()
    }
  })

  it('sees the migrations another instance runs while connecting', async () => {
    const { database, payload: a } = await start({})
    const cacheA = await active(a)
    await a.create({ collection: 'posts', data: { title: 'before migration' } })
    const find = dbFind(a, 'posts')
    await hitTwice(a, find)
    const received = cacheA.stats.received
    await start({
      database,
      drop: false,
      env: { NODE_ENV: 'production' },
      prodMigrations: [
        {
          down: async () => {},
          name: '20261220_rename',
          // a raw write on the model, as migrations do
          up: async ({ payload }) => {
            await payload.db.collections.posts.updateMany({}, { $set: { title: 'migrated' } })
          },
        },
      ],
    })
    await until(() => cacheA.stats.received > received, 'the migration to reach a')
    expect(titles(await find())).toEqual(['migrated'])
  })

  it('does not fill secondary reads right after turning on or a write', async () => {
    const lag = readCacheTuning.secondaryLagMs
    readCacheTuning.secondaryLagMs = 400
    const proxy = await redisProxy()
    try {
      const { payload } = await start({
        readCache: { redis: proxy.url },
        readPreference: 'nearest',
      })
      const cache = await active(payload)
      await payload.create({ collection: 'posts', data: { title: 'x' } })
      const find = dbFind(payload, 'posts')
      const dropped = cache.stats.dropped
      await find()
      expect(cache.stats.dropped).toBe(dropped + 1)
      await new Promise((resolve) => setTimeout(resolve, 450))
      await hitTwice(payload, find)
      // after a reconnect, writes made meanwhile are unknown: no fill for the lag again
      proxy.cut()
      await until(() => !cache.isActive, 'the cache to turn off')
      proxy.restore()
      await active(payload)
      const droppedAgain = cache.stats.dropped
      await find()
      expect(cache.stats.dropped).toBe(droppedAgain + 1)
    } finally {
      readCacheTuning.secondaryLagMs = lag
      await proxy.close()
    }
  })

  it('classifies the commands that change data', () => {
    expect(touchedBy('find', { find: 'posts' })).toBeUndefined()
    expect(touchedBy('createIndexes', { createIndexes: 'posts' })).toBeUndefined()
    expect(touchedBy('create', { create: 'posts' })).toBeUndefined()
    expect(touchedBy('create', { create: 'v', pipeline: [], viewOn: 'posts' })).toEqual(['v'])
    expect(touchedBy('collMod', { collMod: 'posts' })).toEqual(['posts'])
    expect(touchedBy('dropIndexes', { dropIndexes: 'posts', index: '*' })).toEqual(['posts'])
    expect(touchedBy('update', { update: 'posts' })).toEqual(['posts'])
    expect(
      touchedBy('bulkWrite', { bulkWrite: 1, nsInfo: [{ ns: 'db.posts' }, { ns: 'db.authors' }] }),
    ).toEqual(['posts', 'authors'])
    expect(touchedBy('bulkWrite', { bulkWrite: 1 })).toEqual(['*'])
    expect(touchedBy('aggregate', { aggregate: 'posts', pipeline: [{ $out: 'x' }] })).toEqual(['*'])
    expect(touchedBy('dropDatabase', { dropDatabase: 1 })).toEqual(['*'])
  })

  it('hands out a fresh copy of cached bytes and accounts real string bytes', async () => {
    const { payload } = await start({})
    const cache = await active(payload)
    const args = new Uint8Array([1, 2, 3])
    const read = () =>
      cache.read('aggregateRaw', -1, args, ['bytes'], async () => new Uint8Array([7, 8, 9]))
    const miss = await read()
    miss[0] = 0
    const hit = await read()
    expect([...hit]).toEqual([7, 8, 9])
    hit[1] = 0
    expect([...(await read())]).toEqual([7, 8, 9])

    const before = cache.size().bytes
    const wide = '\u4e2d'.repeat(1000)
    const text = () => cache.read('findOne', 1, args, ['wide'], async () => wide)
    await text()
    expect(await text()).toBe(wide)
    expect(cache.size().bytes - before).toBeGreaterThanOrEqual(2000)
  })

  it('honours PAYLOAD_MONGO_READ_CACHE_MAX_BYTES=0 and cleans up when destroyed', async () => {
    const { payload } = await start({
      env: { PAYLOAD_MONGO_READ_CACHE: redisURL!, PAYLOAD_MONGO_READ_CACHE_MAX_BYTES: '0' },
      readCache: 'env',
    })
    const cache = await active(payload)
    await payload.create({ collection: 'posts', data: { title: 'x' } })
    const find = dbFind(payload, 'posts')
    await find()
    await find()
    expect(cache.stats.hits).toBe(0)
    expect(cache.size().entries).toBe(0)
    const client = payload.db.connection.getClient()
    const listeners = client.listenerCount('commandStarted')
    expect(listeners).toBeGreaterThan(0)
    await destroy(payload)
    expect(client.listenerCount('commandStarted')).toBe(listeners - 1)
  })

  it('warns when readCache is set without the Rust driver lane', async () => {
    const { payload } = await start({ env: { PAYLOAD_MONGO_DRIVER: 'node' } })
    expect(getDriverLane(payload.db)).toBeUndefined()
    // (connect warned already; a reconnect warns again, observably)
    const warn = vi.spyOn(payload.logger, 'warn')
    await payload.db.connect!({ hotReload: true })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('readCache is set but not active'))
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

  describe('causal fill fence (readPreference nearest)', () => {
    /** a lag window no test waits out: the time rule would refuse every fill below */
    const withLongLag = async (body: () => Promise<void>) => {
      const lag = readCacheTuning.secondaryLagMs
      readCacheTuning.secondaryLagMs = 60_000
      try {
        await body()
      } finally {
        readCacheTuning.secondaryLagMs = lag
      }
    }

    /** packed like causal.rs: `(seconds << 32) | increment` */
    const packed = (ts: { getHighBits: () => number; getLowBits: () => number }) =>
      (BigInt(ts.getHighBits() >>> 0) << 32n) | BigInt(ts.getLowBits() >>> 0)

    /** A write through mongoose's client (seen by command monitoring) and its `operationTime`. */
    const rawWrite = async (payload: Payload, id: string, title: string) => {
      const client = payload.db.connection.getClient()
      let operationTime: bigint | undefined
      const listener = (event: any) => {
        if (event.commandName === 'update' && event.reply?.operationTime) {
          operationTime = packed(event.reply.operationTime)
        }
      }
      client.on('commandSucceeded', listener)
      try {
        await payload.db.collections.posts.updateOne({ _id: id }, { $set: { title } })
      } finally {
        client.off('commandSucceeded', listener)
      }
      expect(operationTime).toBeDefined()
      return operationTime!
    }

    /** `find` until it is a hit (a sync point has to come back first): the hit. */
    const untilHit = async <T>(payload: Payload, read: () => Promise<T>) => {
      const cache = cacheOf(payload)
      for (let i = 0; i < 50; i++) {
        const hits = cache.stats.hits
        const result = await read()
        if (cache.stats.hits > hits) {
          return result
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error(`no hit: ${JSON.stringify(cache.stats)}`)
    }

    it('fills a read once a sync point covers the write, without waiting for the lag', async () => {
      await withLongLag(async () => {
        const { payload } = await start({ readPreference: 'nearest' })
        const cache = await active(payload)
        const post = await payload.create({ collection: 'posts', data: { title: 'old' } })
        const find = dbFind(payload, 'posts')
        await untilHit(payload, find)
        const lane = getDriverLane(payload.db)!
        const original = lane.binding.paginate
        const fences: (bigint | undefined)[] = []
        vi.spyOn(lane.binding, 'paginate').mockImplementation((...args) => {
          fences.push(args[3])
          return original(...args)
        })
        const written = await rawWrite(payload, post.id, 'new')
        const { dropped, lagged, unsynced } = cache.stats
        // the first read after the write: no sync point covers it yet, so no fence and no fill
        expect(titles(await find())).toEqual(['new'])
        expect(fences.at(-1)).toBeUndefined()
        expect(cache.stats.unsynced).toBe(unsynced + 1)
        expect(cache.stats.dropped).toBe(dropped + 1)
        // then reads run with a fence at or after the write, fill and hit (60 s lag: no time rule)
        expect(titles(await untilHit(payload, find))).toEqual(['new'])
        const fenced = fences.filter((fence) => fence !== undefined)
        expect(fenced.length).toBeGreaterThan(0)
        expect(fenced.every((fence) => fence! >= written)).toBe(true)
        expect(cache.stats.lagged).toBe(lagged)
      })
    })

    it('never keeps what a lagging secondary returns (simulated)', async () => {
      const lag = readCacheTuning.secondaryLagMs
      // no lag window at all: only the fence stands between a stale read and the cache
      readCacheTuning.secondaryLagMs = 0
      try {
        const { payload } = await start({ readPreference: 'nearest' })
        const cache = await active(payload)
        const post = await payload.create({ collection: 'posts', data: { title: 'old' } })
        const find = dbFind(payload, 'posts')
        const lane = getDriverLane(payload.db)!
        const original = lane.binding.paginate
        let stale: string | undefined
        vi.spyOn(lane.binding, 'paginate').mockImplementation(async (...args) => {
          const text = await original(...args)
          stale ??= text
          return text
        })
        await untilHit(payload, find)
        const written = await rawWrite(payload, post.id, 'new')
        // a secondary that has not applied the write answers every read that does not wait
        // for the write (no fence, or a fence before it) with what it had: the old document
        let staleReads = 0
        vi.spyOn(lane.binding, 'paginate').mockImplementation(async (...args) => {
          const fence = args[3]
          if (fence === undefined || fence < written) {
            staleReads++
            return stale!
          }
          return original(...args)
        })
        expect(titles(await find())).toEqual(['old'])
        expect(staleReads).toBe(1)
        // (the sync point that read requested comes back)
        await new Promise((resolve) => setTimeout(resolve, 50))
        // the stale result was not kept: the next reads are fenced, read the write and fill
        const hit = await untilHit(payload, find)
        expect(titles(hit)).toEqual(['new'])
        expect(titles(await find())).toEqual(['new'])
        expect(staleReads).toBe(1)
        expect(cache.stats.unsynced).toBeGreaterThan(0)
      } finally {
        readCacheTuning.secondaryLagMs = lag
      }
    })

    it('sends the fence to the server (afterClusterTime)', async () => {
      const { payload } = await start({ readPreference: 'nearest' })
      await active(payload)
      await payload.create({ collection: 'posts', data: { title: 'x' } })
      const lane = getDriverLane(payload.db)!
      const original = lane.binding.paginate
      const calls: Parameters<typeof original>[] = []
      vi.spyOn(lane.binding, 'paginate').mockImplementation((...args) => {
        calls.push(args)
        return original(...args)
      })
      const result = await dbFind(payload, 'posts')()
      const [client, plan, bytes] = calls[0]!
      // a fence in the past changes nothing; one far in the future is refused by the server
      const now = BigInt(await lane.binding.syncTime!(client))
      const plain = await original(client, plan, bytes)
      expect(await original(client, plan, bytes, now)).toBe(plain)
      expect(JSON.parse(plain)[1]).toHaveLength(result.docs.length)
      const future = await original(client, plan, bytes, now + (3600n << 32n))
      expect(future.startsWith('!')).toBe(true)
      expect(future).toMatch(/afterClusterTime/)
    })

    it('fills nothing while sync points fail', async () => {
      await withLongLag(async () => {
        const { payload } = await start({ readPreference: 'nearest' })
        const cache = await active(payload)
        const lane = getDriverLane(payload.db)!
        vi.spyOn(lane.binding, 'syncTime').mockResolvedValue('!driver: unreachable primary')
        await payload.create({ collection: 'posts', data: { title: 'x' } })
        const find = dbFind(payload, 'posts')
        const { fills, hits } = cache.stats
        for (let i = 0; i < 5; i++) {
          await find()
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect([cache.stats.fills, cache.stats.hits]).toEqual([fills, hits])
        expect(cache.stats.syncs).toBeGreaterThan(0)
      })
    })

    it('keeps a response only when every read it recorded was fenced', async () => {
      await withLongLag(async () => {
        const { payload } = await start({ readPreference: 'nearest' })
        const cache = await active(payload)
        await payload.create({ collection: 'posts', data: { title: 'x' } })
        // a sync point for the write: a fenced read fills
        await untilHit(payload, dbFind(payload, 'posts'))
        const response = {
          body: new Uint8Array([1]),
          headers: [] as [string, string][],
          status: 200,
          statusText: 'OK',
        }
        const fenced = cache.beginResponse()!
        cache.noteRead(['posts'], false, true)
        cache.setResponse('fenced', fenced, response)
        expect(cache.getResponse('fenced')).toBe(response)
        // a mongoose read (unfenced) of a collection written 60 s ago at most: the time rule
        const unfenced = cache.beginResponse()!
        cache.noteRead(['posts'], false, true)
        cache.noteRead(['posts'], false)
        const dropped = cache.responseStats.dropped
        cache.setResponse('unfenced', unfenced, response)
        expect(cache.responseStats.dropped).toBe(dropped + 1)
        expect(cache.getResponse('unfenced')).toBeUndefined()
      })
    })
  })

  describe('lease lapse (an event-loop stall)', () => {
    const stall = () => {
      const end = performance.now() + readCacheTuning.leaseMs + 300
      while (performance.now() < end) {
        // blocks the event loop: no epoch read completes
      }
    }

    it('keeps its entries and serves them again once revalidated', async () => {
      const { payload } = await start({})
      const cache = await active(payload)
      await payload.create({ collection: 'posts', data: { title: 'x' } })
      const find = dbFind(payload, 'posts')
      await hitTwice(payload, find)
      const { bypassed, fills, lapses, revalidated } = cache.stats
      stall()
      // the lease ran out: not served (the database answers), but not emptied
      expect(titles(await find())).toEqual(['x'])
      expect(cache.stats.lapses).toBe(lapses + 1)
      expect(cache.stats.bypassed).toBe(bypassed + 1)
      expect(cache.size().entries).toBeGreaterThan(0)
      await until(() => cache.isActive, 'the cache to serve again')
      expect(cache.stats.revalidated).toBe(revalidated + 1)
      const hits = cache.stats.hits
      expect(titles(await find())).toEqual(['x'])
      expect(cache.stats.hits).toBe(hits + 1)
      expect(cache.stats.fills).toBe(fills)
    })

    it("sees another instance's write made during the stall", async () => {
      const { database, payload: a } = await start({})
      const { payload: b } = await start({ database, drop: false })
      const cacheA = await active(a)
      await active(b)
      const post = await a.create({ collection: 'posts', data: { title: 'before' } })
      const find = dbFind(a, 'posts')
      await quiet(cacheA)
      await hitTwice(a, find)
      await b.update({ collection: 'posts', data: { title: 'during' }, id: post.id })
      // b's message is on its way; a stalls before it can read it
      const { lapses } = cacheA.stats
      stall()
      expect(titles(await find())).toEqual(['during'])
      expect(cacheA.stats.lapses).toBe(lapses + 1)
      await until(() => cacheA.isActive, 'a to serve again')
      expect(titles(await find())).toEqual(['during'])
      expect(titles(await hitTwice(a, find))).toEqual(['during'])
    })

    it('drops everything when an epoch went missing during the stall', async () => {
      const { payload } = await start({})
      const cache = await active(payload)
      await payload.create({ collection: 'posts', data: { title: 'x' } })
      const find = dbFind(payload, 'posts')
      await hitTwice(payload, find)
      const redis = rawRedis()
      try {
        const lost = cache.stats.lostMessages
        // another process's write whose message never arrives
        await redis.incr(`payload:read-cache:${payload.db.connection.name}:epoch`)
        const { lapses } = cache.stats
        stall()
        // not served: the lease ran out
        await find()
        expect(cache.stats.lapses).toBe(lapses + 1)
        await until(() => cache.isActive, 'the cache to serve again')
        expect(cache.stats.lostMessages).toBe(lost + 1)
        const misses = cache.stats.misses
        await find()
        expect(cache.stats.misses).toBe(misses + 1)
      } finally {
        redis.disconnect()
      }
    })
  })
})
