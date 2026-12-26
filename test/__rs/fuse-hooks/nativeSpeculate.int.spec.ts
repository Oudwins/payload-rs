/**
 * The hooked read lane with the driver lane's speculative reads (packages/engine-rs/FUSE_CONTRACT.md
 * section 11, "Speculative reads"; packages/engine-rs/src/mongo-driver/speculate.ts): the lane's
 * native reads (`FusedTarget.runCached`, method `fused`) of a REST `GET` are recorded under its
 * signature and sent early for the next request of that signature, with the rules of the driver
 * lane's early reads:
 *
 * - a repeated GET is served from early fused reads of byte-equal requests, with the response of an
 *   instance without speculation,
 * - an early fused read whose collections were written since it was sent is never used,
 * - one that fails or bails never surfaces (the real read runs),
 * - a used one settles as a lane read (a landed one through the settle port),
 * - local API reads and reads in a transaction neither record nor use early reads,
 * - with `readCache`, an early fused read goes through the cache like the real one.
 *
 *     PAYLOAD_DATABASE=mongodb MONGODB_URL=... [PAYLOAD_READ_CACHE_TEST_REDIS=redis://127.0.0.1:6391] \
 *       pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts test/__rs/fuse-hooks/nativeSpeculate.int.spec.ts
 */
import type { CollectionConfig, Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import {
  buildConfig,
  createPayloadRequest,
  getPayload,
  handleEndpoints,
  initTransaction,
  killTransaction,
} from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { getDriverLane } from '../../../packages/engine-rs/src/mongo-driver/index.js'
import { speculationStats } from '../../../packages/engine-rs/src/mongo-driver/speculate.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('nativeSpeculate.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
}

const redisURL = process.env.PAYLOAD_READ_CACHE_TEST_REDIS
const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wpnspec'
const createdDatabases: string[] = []
let counter = 0

/** Test switch: runs in the media's `beforeOperation` (the population of the articles' media). */
const hooks = { beforeMedia: undefined as (() => Promise<void>) | undefined }

/** Uncompiled (the compiler refuses loops), like the bench's stand-ins. */
const allow = () => {
  for (let i = 0; i < 0; i++) {
    // uncompiled
  }
  return true
}

const collections: CollectionConfig[] = [
  {
    slug: 'media',
    access: { create: allow, read: allow, update: allow },
    hooks: {
      afterRead: [
        ({ doc }: any) => {
          for (let i = 0; i < 0; i++) {
            // uncompiled
          }
          return doc
        },
      ],
      beforeOperation: [
        async ({ args, operation }: any) => {
          if (operation === 'read' && hooks.beforeMedia) {
            await hooks.beforeMedia()
          }
          return args
        },
      ],
    },
    fields: [
      { name: 'filename', type: 'text' },
      { name: 'alt', type: 'text' },
    ],
  },
  {
    slug: 'articles',
    access: { create: allow, read: allow },
    hooks: { afterRead: [({ doc }: any) => doc] },
    fields: [
      { name: 'title', type: 'text' },
      { name: 'cover', type: 'relationship', relationTo: 'media' },
      { name: 'gallery', type: 'relationship', hasMany: true, relationTo: 'media' },
    ],
  },
]

const path = 'articles?depth=1&sort=title&limit=10'

const instances: Payload[] = []
let minIDs: string | undefined

beforeAll(() => {
  // the seed's population batches are small: the lane takes them natively
  minIDs = process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS
  process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS = '0'
})

beforeEach(() => {
  hooks.beforeMedia = undefined
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (instances.length) {
    await instances.pop()!.destroy()
  }
})

afterAll(async () => {
  if (minIDs === undefined) {
    delete process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS
  } else {
    process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS = minIDs
  }
  await dropDatabases(createdDatabases)
})

const start = async ({
  database,
  readCache,
  speculativeReads = true,
}: { database?: string; readCache?: string; speculativeReads?: boolean } = {}) => {
  const isNew = database === undefined
  if (database === undefined) {
    database = `${baseName}_nsp${counter++}`
    createdDatabases.push(database)
  }
  const key = `wpnspec-${counter++}`
  // an instance without `readCache` has no cache, also when the whole run sets
  // PAYLOAD_MONGO_READ_CACHE (cache-on Tier 1): the adapter reads it when built
  const envCache = process.env.PAYLOAD_MONGO_READ_CACHE
  delete process.env.PAYLOAD_MONGO_READ_CACHE
  let db: ReturnType<typeof mongooseAdapter>
  try {
    db = mongooseAdapter({
      ensureIndexes: true,
      ...(readCache ? { readCache: { redis: readCache } } : {}),
      speculativeReads,
      url: mongoUrlFor(database),
    })
  } finally {
    if (envCache !== undefined) {
      process.env.PAYLOAD_MONGO_READ_CACHE = envCache
    }
  }
  const config = await buildConfig({
    collections: [...collections],
    db,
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

/** A REST GET through Payload's handler: its status and JSON body text. */
const get = async ({ key, payload }: { key: string; payload: Payload }) => {
  const response = await handleEndpoints({
    config: payload.config,
    payloadInstanceCacheKey: key,
    request: new Request(`http://localhost:3000/api/${path}`),
  })
  return JSON.stringify({ body: await response.json(), status: response.status })
}

const stats = () => ({ ...speculationStats, native: fuseStats.hits['find:hooked-native'] ?? 0 })
const delta = (before: ReturnType<typeof stats>) =>
  Object.fromEntries(
    Object.entries(stats()).map(([key, value]) => [
      key,
      value - before[key as keyof typeof before],
    ]),
  ) as ReturnType<typeof stats>

/** Four media and two articles, each with a cover and the whole gallery. */
const seed = async (payload: Payload) => {
  const media = []
  for (let i = 0; i < 4; i++) {
    media.push(
      await payload.create({
        collection: 'media',
        data: { alt: `alt ${i}`, filename: `m${i}.txt` },
      }),
    )
  }
  for (let i = 0; i < 2; i++) {
    await payload.create({
      collection: 'articles',
      data: { cover: media[i]!.id, gallery: media.map((doc) => doc.id), title: `article ${i}` },
    })
  }
  return media
}

/** A seeded instance with speculation and its reference response (an instance without it). */
const setup = async () => {
  const instance = await start()
  const media = await seed(instance.payload)
  const plain = await start({ database: instance.database, speculativeReads: false })
  expect(laneOf(plain.payload).speculation).toBeUndefined()
  return { instance, media, plain, reference: await get(plain) }
}

describe('hooked read lane speculative reads', () => {
  it('serves a repeated GET from early fused reads, equal to no speculation', async () => {
    const { instance, reference } = await setup()
    const nativeBefore = stats().native
    expect(await get(instance)).toBe(reference)
    // the population of the media is served natively by the hooked lane
    expect(stats().native - nativeBefore).toBeGreaterThan(0)
    for (let i = 0; i < 3; i++) {
      const before = stats()
      expect(await get(instance)).toBe(reference)
      const d = delta(before)
      expect(d.native).toBeGreaterThan(0)
      expect(d.usedFused).toBe(d.native)
      expect(d.discarded).toBe(0)
      expect(d.unpredicted).toBe(0)
    }
  })

  it('discards an early fused read when its collection is written before the real read', async () => {
    const { instance, media, plain } = await setup()
    await get(instance)
    // the media read goes out early at the request's first read; then (before the real media read)
    // a write renames a medium
    hooks.beforeMedia = async () => {
      hooks.beforeMedia = undefined
      await until(() => speculationStats.fired > before.fired, 'the early reads')
      await instance.payload.db.updateOne({
        collection: 'media',
        data: { alt: 'changed' },
        id: media[1]!.id,
      })
    }
    const before = stats()
    const result = await get(instance)
    expect(result).toContain('changed')
    expect(result).toBe(await get(plain))
    const d = delta(before)
    expect(d.discarded).toBeGreaterThan(0)
    expect(d.usedFused).toBe(0)
  })

  it('never surfaces an early fused read that fails or bails', async () => {
    const { instance, reference } = await setup()
    const speculation = laneOf(instance.payload).speculation!
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      for (const failure of ['reject', 'throw', 'bail'] as const) {
        await get(instance)
        vi.spyOn(speculation, 'runFused').mockImplementation(() => {
          if (failure === 'throw') {
            throw new Error('early read failed')
          }
          return failure === 'reject'
            ? Promise.reject(new Error('early read failed'))
            : Promise.resolve('!bail')
        })
        const before = stats()
        expect(await get(instance), failure).toBe(reference)
        const d = delta(before)
        expect(d.usedFused, failure).toBe(0)
        expect(d.native, failure).toBeGreaterThan(0)
        vi.restoreAllMocks()
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('settles used results like a lane read, landed or in flight', async () => {
    const { instance, reference } = await setup()
    const lane = laneOf(instance.payload)
    const speculation = lane.speculation!
    await get(instance)
    for (const kind of ['landed', 'in flight']) {
      const runFused = speculation.runFused!
      if (kind === 'in flight') {
        // sent 100 ms late: still in flight when the real read asks
        vi.spyOn(speculation, 'runFused').mockImplementation((plan, key) =>
          new Promise((resolve) => setTimeout(resolve, 100)).then(() => runFused(plan, key)),
        )
      } else {
        // the early reads land before the media are read
        hooks.beforeMedia = async () => {
          hooks.beforeMedia = undefined
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      const settle = vi.spyOn(lane.binding, 'settle')
      const before = stats()
      expect(await get(instance), kind).toBe(reference)
      const d = delta(before)
      expect(d.usedFused, kind).toBeGreaterThan(0)
      // a landed result is handed out through the settle port (a macrotask), as a cache hit
      const settledFused = settle.mock.calls.filter(
        ([arg]: any[]) => typeof arg?.value === 'string' && arg.value.startsWith('{'),
      ).length
      if (kind === 'landed') {
        expect(settledFused, kind).toBeGreaterThan(0)
      }
      vi.restoreAllMocks()
    }
  })

  it('bypasses local API reads and reads in a transaction', async () => {
    const { instance } = await setup()
    const speculation = laneOf(instance.payload).speculation!
    const before = stats()
    const sizeBefore = speculation.size()
    for (let i = 0; i < 2; i++) {
      await instance.payload.find({ collection: 'articles', depth: 1 })
    }
    // a REST GET request in a transaction
    for (let i = 0; i < 2; i++) {
      const req = await createPayloadRequest({ payload: instance.payload } as Parameters<
        typeof createPayloadRequest
      >[0])
      Object.assign(req, { method: 'GET', pathname: '/api/txn', payloadAPI: 'REST', search: '' })
      expect(await initTransaction(req)).toBe(true)
      await instance.payload.find({ collection: 'articles', depth: 1, req })
      await killTransaction(req)
    }
    const d = delta(before)
    expect(d.fired).toBe(0)
    expect(d.used).toBe(0)
    expect(speculation.size()).toEqual(sizeBefore)
  })

  it.skipIf(!redisURL)('goes through the read cache like the real fused read', async () => {
    const instance = await start()
    const media = await seed(instance.payload)
    const plain = await start({ database: instance.database, speculativeReads: false })
    const reference = await get(plain)
    const cached = await start({ database: instance.database, readCache: redisURL })
    const cache = laneOf(cached.payload).readCache!
    await until(() => cache.isActive, 'the read cache to turn on')
    const hitsBefore = cache.stats.hits
    const before = stats()
    for (let i = 0; i < 4; i++) {
      expect(await get(cached)).toBe(reference)
    }
    const d = delta(before)
    // the first request fills the cache: the plan's fused reads are not sent early, the real ones hit
    expect(d.cached).toBeGreaterThan(0)
    expect(d.usedFused).toBe(0)
    expect(cache.stats.hits - hitsBefore).toBeGreaterThan(0)
    // a write through the instance: the next request's early media read misses the cache, fills it
    // and is used
    await cached.payload.db.updateOne({
      collection: 'media',
      data: { alt: 'changed' },
      id: media[2]!.id,
    })
    const after = await get(plain)
    expect(after).toContain('changed')
    const misses = cache.stats.misses
    const beforeWrite = stats()
    expect(await get(cached)).toBe(after)
    expect(delta(beforeWrite).usedFused).toBeGreaterThan(0)
    expect(cache.stats.misses - misses).toBeGreaterThan(0)
    expect(await get(cached)).toBe(after)
  })
})
