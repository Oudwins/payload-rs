/**
 * The driver lane's speculative reads (packages/engine-rs/src/mongo-driver/speculate.ts) on a real
 * server, with the default engine (PAYLOAD_ENGINE unset):
 *
 * - a REST `GET` repeated with the same signature is served from early reads of byte-equal
 *   commands, with the response of an instance without speculation,
 * - an early read whose command the request does not repeat is never used, nor is one whose
 *   collections were written since it was sent (in this process, and with `readCache` by another
 *   instance through Redis); with the cache not serving nothing is sent early,
 * - reads in a transaction and local API reads neither record nor use early reads,
 * - an early read that fails or bails never surfaces (the real read runs),
 * - a used result settles through the engine's settle port, never inside the caller's microtask
 *   drain, whether it landed before or after the real read asked for it,
 * - signatures, recorded bytes, commands per request and held results are bounded.
 *
 * The fused read lanes are off in this file (`PAYLOAD_RS_FUSE=off`): they serve population and
 * plain reads in one native call each, outside the driver lane (no speculation there).
 *
 *     PAYLOAD_DATABASE=mongodb MONGODB_URL=... [PAYLOAD_READ_CACHE_TEST_REDIS=redis://127.0.0.1:6391] \
 *       pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts test/__rs/mongo-driver/speculate.int.spec.ts
 */
import type { CollectionConfig, Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { createHook } from 'node:async_hooks'
import {
  buildConfig,
  createPayloadRequest,
  getPayload,
  handleEndpoints,
  initTransaction,
  killTransaction,
} from 'payload'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.PAYLOAD_RS_FUSE = 'off'
})

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { getDriverLane } from '../../../packages/engine-rs/src/mongo-driver/index.js'
import {
  speculationStats,
  speculationTuning,
} from '../../../packages/engine-rs/src/mongo-driver/speculate.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('speculate.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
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

const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wpspec'
const createdDatabases: string[] = []
let counter = 0
const allow = () => true

/** Test switches of the collections' hooks. */
const hooks = {
  /** runs in the authors' beforeOperation (population of the posts' `author`) */
  beforeAuthors: undefined as (() => Promise<void>) | undefined,
  /** a different `where` on every posts read (a command never repeated) */
  isVaryingPosts: false,
}
let varying = 0

const authors: CollectionConfig = {
  slug: 'authors',
  access: { create: allow, delete: allow, read: allow, update: allow },
  fields: [{ name: 'name', type: 'text' }],
  hooks: {
    afterRead: [({ doc }) => doc],
    beforeOperation: [
      async ({ args, operation }) => {
        if (operation === 'read' && hooks.beforeAuthors) {
          await hooks.beforeAuthors()
        }
        return args
      },
    ],
  },
}

const posts: CollectionConfig = {
  slug: 'posts',
  access: { create: allow, delete: allow, read: allow, update: allow },
  fields: [
    { name: 'title', type: 'text' },
    { name: 'views', type: 'number' },
    { name: 'author', type: 'relationship', relationTo: 'authors' },
  ],
  hooks: {
    afterRead: [({ doc }) => doc],
    beforeOperation: [
      ({ args, operation }) => {
        if (operation === 'read' && hooks.isVaryingPosts) {
          args.where = { and: [args.where ?? {}, { views: { not_equals: -1 - varying++ } }] }
        }
        return args
      },
    ],
  },
}

const users: CollectionConfig = { slug: 'users', auth: true, fields: [] }

const instances: Payload[] = []
const tuning = { ...speculationTuning }

beforeEach(() => {
  hooks.beforeAuthors = undefined
  hooks.isVaryingPosts = false
})

afterEach(async () => {
  vi.restoreAllMocks()
  Object.assign(speculationTuning, tuning)
  while (instances.length) {
    await instances.pop()!.destroy()
  }
})

afterAll(async () => {
  await dropDatabases(createdDatabases)
})

const start = async ({
  database,
  readCache,
  speculativeReads = true,
}: {
  database?: string
  readCache?: string
  speculativeReads?: boolean
} = {}) => {
  const isNew = database === undefined
  if (database === undefined) {
    database = `${baseName}_sp${counter++}`
    createdDatabases.push(database)
  }
  const key = `wpspec-${counter++}`
  const config = await buildConfig({
    collections: [authors, posts, users],
    db: mongooseAdapter({
      ensureIndexes: true,
      ...(readCache ? { readCache: { redis: readCache } } : {}),
      speculativeReads,
      url: mongoUrlFor(database),
    }),
    secret: 'TEST_SECRET',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const previousDrop = process.env.PAYLOAD_DROP_DATABASE
  process.env.PAYLOAD_DROP_DATABASE = isNew ? 'true' : 'false'
  try {
    const payload = await getPayload({ config, cron: false, key })
    instances.push(payload)
    return { database, key, payload }
  } finally {
    if (previousDrop === undefined) {
      delete process.env.PAYLOAD_DROP_DATABASE
    } else {
      process.env.PAYLOAD_DROP_DATABASE = previousDrop
    }
  }
}

const laneOf = (payload: Payload) => {
  const lane = getDriverLane(payload.db)
  if (!lane) {
    throw new Error('no driver lane')
  }
  return lane
}

const until = async (condition: () => boolean, what: string, timeout = 10_000) => {
  const end = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** A REST GET through Payload's handler: its status and JSON body. */
const get = async (
  { key, payload }: { key: string; payload: Payload },
  path: string,
  headers: Record<string, string> = {},
) => {
  const response = await handleEndpoints({
    config: payload.config,
    payloadInstanceCacheKey: key,
    request: new Request(`http://localhost:3000/api/${path}`, { headers }),
  })
  return { body: await response.json(), status: response.status }
}

/** A request object the lane sees as a REST GET (for direct `payload.db` reads). */
const restReq = async (payload: Payload, pathname: string) => {
  const req = await createPayloadRequest({ payload } as Parameters<typeof createPayloadRequest>[0])
  Object.assign(req, { method: 'GET', pathname, payloadAPI: 'REST', search: '' })
  return req
}

const stats = () => ({ ...speculationStats })
const delta = (before: Record<string, number>) =>
  Object.fromEntries(
    Object.entries(speculationStats).map(([key, value]) => [key, value - before[key]!]),
  ) as typeof speculationStats

/** Two authors and three posts (posts by author: 2 + 1). */
const seed = async (payload: Payload) => {
  const ann = await payload.create({ collection: 'authors', data: { name: 'Ann' } })
  const bob = await payload.create({ collection: 'authors', data: { name: 'Bob' } })
  for (const [i, author] of [ann, bob, ann].entries()) {
    await payload.create({
      collection: 'posts',
      data: { author: author.id, title: `p${i}`, views: i },
    })
  }
  return { ann, bob }
}

const path = 'posts?depth=1&sort=views&limit=10'

describe('driver lane speculative reads', () => {
  it('serves a repeated GET from early reads of byte-equal commands, equal to no speculation', async () => {
    const instance = await start()
    await seed(instance.payload)
    const plain = await start({ database: instance.database, speculativeReads: false })
    expect(laneOf(plain.payload).speculation).toBeUndefined()
    const reference = await get(plain, path)
    expect(reference.body.docs).toHaveLength(3)
    expect(reference.body.docs[0].author.name).toBe('Ann')

    const first = await get(instance, path)
    expect(JSON.stringify(first)).toBe(JSON.stringify(reference))
    for (let i = 0; i < 3; i++) {
      const before = stats()
      const again = await get(instance, path)
      expect(JSON.stringify(again)).toBe(JSON.stringify(reference))
      const d = delta(before)
      expect(d.requests).toBe(1)
      expect(d.fired).toBeGreaterThan(0)
      // every early read was the request's own command
      expect(d.used).toBe(d.fired)
      expect(d.discarded + d.unpredicted).toBe(0)
    }
    // another query string or other credentials: another signature, nothing early
    const before = stats()
    await get(instance, `${path}&page=1`)
    await get(instance, path, { Authorization: 'users API-Key nope' })
    expect(delta(before).fired).toBe(0)
  })

  it('never uses an early read whose command the request does not repeat', async () => {
    const instance = await start()
    await seed(instance.payload)
    hooks.isVaryingPosts = true
    await get(instance, path)
    const before = stats()
    const result = await get(instance, path)
    expect(result.body.docs.map((doc: any) => doc.title)).toEqual(['p0', 'p1', 'p2'])
    const d = delta(before)
    // the recorded posts read went out early, the request sent another one
    expect(d.fired).toBeGreaterThan(0)
    expect(d.unpredicted).toBeGreaterThan(0)
    expect(d.used).toBeLessThan(d.fired)
  })

  it('discards an early read when its collection is written in this process before the real read', async () => {
    const instance = await start()
    const { ann } = await seed(instance.payload)
    await get(instance, path)
    // the authors' read goes out early at the posts' read; then (before the real authors read) a
    // write through Payload renames Ann
    hooks.beforeAuthors = async () => {
      hooks.beforeAuthors = undefined
      await until(() => speculationStats.fired > before.fired, 'the early authors read')
      await instance.payload.update({ id: ann.id, collection: 'authors', data: { name: 'Ann 2' } })
    }
    const before = stats()
    const result = await get(instance, path)
    expect(result.body.docs[0].author.name).toBe('Ann 2')
    const d = delta(before)
    expect(d.discarded).toBeGreaterThan(0)
    // raw writes on the adapter's models count too (mongoose command monitoring)
    hooks.beforeAuthors = async () => {
      hooks.beforeAuthors = undefined
      await instance.payload.db.collections.authors!.updateOne(
        { _id: ann.id },
        { $set: { name: 'Ann 3' } },
      )
    }
    const again = await get(instance, path)
    expect(again.body.docs[0].author.name).toBe('Ann 3')
  })

  it('bypasses reads in a transaction and local API reads', async () => {
    const instance = await start()
    await seed(instance.payload)
    const lane = laneOf(instance.payload)
    const before = stats()
    const sizeBefore = lane.speculation!.size()
    // local API: no REST GET signature
    for (let i = 0; i < 2; i++) {
      await instance.payload.find({ collection: 'posts', depth: 1 })
    }
    // a REST GET request in a transaction
    for (let i = 0; i < 2; i++) {
      const req = await restReq(instance.payload, '/api/txn')
      expect(await initTransaction(req)).toBe(true)
      await instance.payload.db.find({ collection: 'posts', limit: 0, req, where: {} })
      await instance.payload.db.count({
        collection: 'authors',
        req,
        where: { name: { exists: true } },
      })
      await killTransaction(req)
    }
    expect(Object.values(delta(before)).every((value) => value === 0)).toBe(true)
    expect(lane.speculation!.size()).toEqual(sizeBefore)
  })

  it('never surfaces an early read that fails or bails', async () => {
    const instance = await start()
    await seed(instance.payload)
    const lane = laneOf(instance.payload)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      for (const failure of ['reject', 'bail'] as const) {
        await get(instance, path)
        // the authors reads fail until the authors' beforeOperation runs: the early one (sent at
        // the posts read) fails, the real one (after the hook) does not
        const paginate = lane.binding.paginate
        let isFailing = true
        vi.spyOn(lane.binding, 'paginate').mockImplementation((client, plan, bytes) =>
          isFailing && lane.BSON.deserialize(bytes).collection === 'authors'
            ? failure === 'reject'
              ? Promise.reject(new Error('early read failed'))
              : Promise.resolve('!bail')
            : paginate(client, plan, bytes),
        )
        hooks.beforeAuthors = async () => {
          hooks.beforeAuthors = undefined
          isFailing = false
        }
        const before = stats()
        const result = await get(instance, path)
        expect(result.body.docs[0].author.name, failure).toBe('Ann')
        const d = delta(before)
        expect(d.fired, failure).toBeGreaterThan(0)
        expect(d.used, failure).toBe(0)
        expect(d.discarded, failure).toBeGreaterThan(0)
        vi.restoreAllMocks()
      }
      // an early read that fails and is never asked for
      await get(instance, path)
      const paginate = lane.binding.paginate
      vi.spyOn(lane.binding, 'paginate').mockImplementation((client, plan, bytes) =>
        lane.BSON.deserialize(bytes).collection === 'authors'
          ? Promise.reject(new Error('early read failed'))
          : paginate(client, plan, bytes),
      )
      hooks.isVaryingPosts = true
      const req = await restReq(instance.payload, '/api/posts')
      Object.assign(req, { search: '?depth=1&sort=views&limit=10' })
      // the posts read only (the request goes no further)
      await instance.payload.db.find({
        collection: 'posts',
        limit: 10,
        req,
        sort: 'views',
        where: {},
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('settles used results through the settle port, never inside the caller microtask drain', async () => {
    const instance = await start()
    await seed(instance.payload)
    const { payload } = instance
    const reads = (req: unknown) => [
      () => payload.db.find({ collection: 'posts', limit: 0, req, sort: 'views', where: {} }),
      () => payload.db.find({ collection: 'authors', limit: 0, req, sort: 'name', where: {} }),
    ]
    const reference = []
    for (const read of reads(await restReq(payload, '/api/tick'))) {
      reference.push(JSON.stringify(await read()))
    }
    const lane = laneOf(payload)
    for (const kind of ['landed', 'in flight']) {
      const [posts, authorsRead] = reads(await restReq(payload, '/api/tick'))
      if (kind === 'in flight') {
        // the early authors read is sent 100 ms late: still in flight when the real read asks
        const paginate = lane.binding.paginate
        vi.spyOn(lane.binding, 'paginate').mockImplementation((client, plan, bytes) =>
          lane.BSON.deserialize(bytes).collection === 'authors'
            ? new Promise((resolve) => setTimeout(resolve, 100)).then(() =>
                paginate(client, plan, bytes),
              )
            : paginate(client, plan, bytes),
        )
      }
      const before = stats()
      expect(JSON.stringify(await posts!())).toBe(reference[0])
      if (kind === 'landed') {
        // the early authors read was sent at the posts read: wait for it to land
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      vi.restoreAllMocks()
      let isSettled = false
      const wakes = settleWakes
      const promise = authorsRead!().then((result) => {
        isSettled = true
        return result
      })
      for (let i = 0; i < 2000; i++) {
        await Promise.resolve()
      }
      expect(isSettled, kind).toBe(false)
      expect(JSON.stringify(await promise), kind).toBe(reference[1])
      expect(settleWakes, kind).toBeGreaterThan(wakes)
      expect(delta(before).used, kind).toBe(1)
    }
  })

  it('bounds signatures, recorded bytes, commands per request, held results and load', async () => {
    const instance = await start()
    await seed(instance.payload)
    const speculation = laneOf(instance.payload).speculation!
    speculationTuning.maxSignatures = 2
    for (let i = 0; i < 5; i++) {
      await get(instance, `posts?depth=1&where[views][greater_than]=${i - 10}`)
      expect(speculation.size().signatures).toBeLessThanOrEqual(2)
    }
    speculationTuning.maxSignatures = 1024
    speculationTuning.maxRecordedBytes = 600
    for (let i = 0; i < 5; i++) {
      await get(instance, `posts?depth=1&limit=${i + 1}`)
      expect(speculation.size().bytes).toBeLessThanOrEqual(600)
    }
    speculationTuning.maxRecordedBytes = tuning.maxRecordedBytes
    // one command recorded per request: the next request sends nothing early (its first read is it)
    speculationTuning.maxCommands = 1
    await get(instance, `${path}&max=1`)
    let before = stats()
    await get(instance, `${path}&max=1`)
    expect(delta(before).fired).toBe(0)
    speculationTuning.maxCommands = tuning.maxCommands
    // held results: with no room, one early read at a time is sent and held
    speculationTuning.maxHeldBytes = 1
    speculationTuning.width = 1
    before = stats()
    await get(instance, path)
    await get(instance, path)
    expect(delta(before).fired).toBeLessThanOrEqual(2)
    // the process-wide limit: nothing early at all
    speculationTuning.maxInFlight = 0
    before = stats()
    await get(instance, path)
    expect(delta(before).fired).toBe(0)
    // a saturated process (more requests with reads outstanding than allowed): nothing early
    speculationTuning.maxInFlight = tuning.maxInFlight
    speculationTuning.maxActiveRequests = 0
    before = stats()
    await get(instance, path)
    expect(delta(before).fired).toBe(0)
    expect(delta(before).throttled).toBeGreaterThan(0)
  })

  it('backs off a signature whose early reads go unused', async () => {
    const instance = await start()
    await seed(instance.payload)
    hooks.isVaryingPosts = true
    const before = stats()
    for (let i = 0; i < 6; i++) {
      // one read per request (no population): its early read is never used
      await get(instance, 'posts?depth=0&sort=views&limit=10')
    }
    const d = delta(before)
    // speculating requests: 2nd, then skips 1 (3rd), 4th, skips 2 (5th, 6th)
    expect(d.requests).toBe(2)
    expect(d.skipped).toBe(3)
  })

  it('sends nothing early while a configured read cache is not serving (no cross-pod fence)', async () => {
    // a Redis nobody listens on: the cache never turns on
    const instance = await start({ readCache: 'redis://127.0.0.1:1' })
    await seed(instance.payload)
    expect(laneOf(instance.payload).readCache!.isActive).toBe(false)
    const reference = await get(instance, path)
    const before = stats()
    const again = await get(instance, path)
    expect(JSON.stringify(again)).toBe(JSON.stringify(reference))
    const d = delta(before)
    expect(d.fired).toBe(0)
    expect(d.used).toBe(0)
  })
})

describe.skipIf(!redisURL)('driver lane speculative reads with the read cache', () => {
  it("fills and hits the cache like a real read, and discards on another instance's write", async () => {
    const instance = await start({ readCache: redisURL })
    const cache = laneOf(instance.payload).readCache!
    await until(() => cache.isActive, 'the read cache to turn on')
    const { ann } = await seed(instance.payload)
    const other = await start({
      database: instance.database,
      readCache: redisURL,
      speculativeReads: false,
    })
    const otherCache = laneOf(other.payload).readCache!
    await until(() => otherCache.isActive, 'the other read cache to turn on')
    const reference = await get(other, path)
    await get(instance, path)
    // everything is cached now: nothing is sent early
    let before = stats()
    const hits = cache.stats.hits
    expect(JSON.stringify(await get(instance, path))).toBe(JSON.stringify(reference))
    expect(delta(before).fired).toBe(0)
    expect(delta(before).cached).toBeGreaterThan(0)
    expect(cache.stats.hits).toBeGreaterThan(hits)
    // a write to authors here: the authors read is not cached, so it goes out early (and fills)
    await instance.payload.update({ id: ann.id, collection: 'authors', data: { name: 'Ann' } })
    before = stats()
    const fills = cache.stats.fills
    await get(instance, path)
    expect(delta(before).used).toBeGreaterThan(0)
    expect(cache.stats.fills).toBeGreaterThan(fills)
    // the other instance writes authors after the early read went out: discarded (Redis message)
    await instance.payload.update({ id: ann.id, collection: 'authors', data: { name: 'Ann' } })
    hooks.beforeAuthors = async () => {
      hooks.beforeAuthors = undefined
      const received = cache.stats.received
      await other.payload.update({ id: ann.id, collection: 'authors', data: { name: 'Ann B' } })
      await until(() => cache.stats.received > received, "the other instance's write message")
    }
    before = stats()
    const result = await get(instance, path)
    expect(result.body.docs[0].author.name).toBe('Ann B')
    expect(delta(before).discarded).toBeGreaterThan(0)
  })
})
