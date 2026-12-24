/**
 * The hooked read lane with the driver lane's read cache (packages/engine-rs/FUSE_CONTRACT.md
 * section 11, "Read cache"): the lane's native reads go to MongoDB from Rust, so with an active
 * cache they go through it (`FusedTarget.runCached`, method `fused`): a request read before is
 * served from the cache while none of its collections changed. Results and the user functions'
 * calls (order and arguments) must be those of an instance without the cache, which reads the same
 * finds natively from MongoDB every time, also after a write through the instance and one through
 * another instance with the cache (delivered through Redis).
 *
 *     PAYLOAD_READ_CACHE_TEST_REDIS=redis://127.0.0.1:6391 PAYLOAD_DATABASE=mongodb MONGODB_URL=... \
 *       pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts test/__rs/fuse-hooks/nativeReadCache.int.spec.ts
 */
import type { CollectionConfig, Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { buildConfig, getPayload } from 'payload'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { getDriverLane } from '../../../packages/engine-rs/src/mongo-driver/index.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('nativeReadCache.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
}

const redisURL = process.env.PAYLOAD_READ_CACHE_TEST_REDIS
const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wpnrcache'
const createdDatabases: string[] = []
let counter = 0
const log: string[] = []

const label = (doc: any) => String(doc?.filename ?? doc?.title)

/** Uncompiled (the compiler refuses loops), like the bench's stand-ins. */
const readAccess =
  (slug: string) =>
  ({ req }: any) => {
    for (let i = 0; i < 0; i++) {
      // uncompiled
    }
    log.push(`${slug}.access user=${String(req.user?.email)}`)
    return Boolean(req.user)
  }

const collectionHooks = (slug: string): CollectionConfig['hooks'] => ({
  afterOperation: [
    ({ operation, result }: any) => {
      log.push(
        `${slug}.afterOperation ${operation} ${
          Array.isArray(result?.docs) ? result.docs.map(label).join(',') : label(result)
        }`,
      )
      return result
    },
  ],
  afterRead: [
    ({ doc, findMany }: any) => {
      for (let i = 0; i < 0; i++) {
        // uncompiled
      }
      log.push(
        `${slug}.afterRead ${label(doc)} findMany=${String(findMany)} keys=${Object.keys(doc).join(',')}`,
      )
      return doc
    },
  ],
  beforeOperation: [
    ({ args, operation }: any) => {
      log.push(
        `${slug}.beforeOperation ${operation} depth=${String(args.depth)}/${String(args.currentDepth)}`,
      )
      return args
    },
  ],
})

const collections: CollectionConfig[] = [
  { slug: 'readers', auth: true, fields: [{ name: 'name', type: 'text' }] },
  {
    slug: 'media',
    access: { create: () => true, read: readAccess('media') },
    hooks: collectionHooks('media'),
    select: ({ select }: any) => (select ? { ...select, filename: true } : undefined),
    fields: [
      { name: 'filename', type: 'text' },
      { name: 'alt', type: 'text', localized: true },
      { name: 'secret', type: 'text', hidden: true },
      { name: 'meta', type: 'group', fields: [{ name: 'size', type: 'number', defaultValue: 3 }] },
      { name: 'related', type: 'relationship', relationTo: 'media' },
    ],
  },
  {
    slug: 'articles',
    access: { create: () => true, read: readAccess('articles') },
    hooks: collectionHooks('articles'),
    fields: [
      { name: 'title', type: 'text' },
      { name: 'cover', type: 'relationship', relationTo: 'media' },
      { name: 'gallery', type: 'relationship', hasMany: true, relationTo: 'media' },
    ],
  },
]

const instances: Payload[] = []

afterEach(async () => {
  while (instances.length) {
    await instances.pop()!.destroy()
  }
})

afterAll(async () => {
  await dropDatabases(createdDatabases)
})

const start = async (database: string, drop: boolean, withCache: boolean) => {
  const config = await buildConfig({
    collections: [...collections],
    db: mongooseAdapter({
      readCache: withCache ? { redis: redisURL! } : undefined,
      url: mongoUrlFor(database),
    }),
    localization: { defaultLocale: 'en', fallback: true, locales: ['en', 'de'] },
    secret: 'TEST_SECRET',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const previousDrop = process.env.PAYLOAD_DROP_DATABASE
  process.env.PAYLOAD_DROP_DATABASE = drop ? 'true' : 'false'
  try {
    const payload = await getPayload({ config, cron: false, key: `wpnrcache-${counter++}` })
    instances.push(payload)
    return payload
  } finally {
    if (previousDrop === undefined) {
      delete process.env.PAYLOAD_DROP_DATABASE
    } else {
      process.env.PAYLOAD_DROP_DATABASE = previousDrop
    }
  }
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

describe.skipIf(!redisURL)('hooked read lane with the read cache', () => {
  it('serves the native reads through the cache, with the same calls and results', async () => {
    const database = `${baseName}_nrc${counter++}`
    createdDatabases.push(database)
    const plain = await start(database, true, false)
    const reader = await plain.create({
      collection: 'readers',
      data: { email: 'reader@payloadcms.com', name: 'reader', password: 'test' },
      overrideAccess: true,
    })
    const media = []
    for (let i = 0; i < 4; i++) {
      media.push(
        await plain.create({
          collection: 'media',
          data: { alt: `alt ${i}`, filename: `m${i}.txt`, related: media[0]?.id, secret: `s${i}` },
          overrideAccess: true,
        }),
      )
    }
    for (let i = 0; i < 2; i++) {
      await plain.create({
        collection: 'articles',
        data: { cover: media[i]!.id, gallery: media.map((doc) => doc.id), title: `article ${i}` },
        overrideAccess: true,
      })
    }
    const cached = await start(database, false, true)
    const cache = getDriverLane(cached.db)?.readCache
    expect(cache).toBeDefined()
    await until(() => cache!.isActive, 'the read cache to turn on')

    const user = { ...reader, collection: 'readers' }
    const readsOf = (payload: Payload): [string, () => Promise<unknown>][] => [
      [
        'articles depth 1',
        () => payload.find({ collection: 'articles', depth: 1, overrideAccess: false, user }),
      ],
      [
        'articles depth 1 de',
        () =>
          payload.find({
            collection: 'articles',
            depth: 1,
            locale: 'de',
            overrideAccess: false,
            user,
          }),
      ],
      [
        'media depth 0',
        () => payload.find({ collection: 'media', depth: 0, overrideAccess: false, user }),
      ],
      [
        'media depth 0 select',
        () =>
          payload.find({
            collection: 'media',
            depth: 0,
            overrideAccess: false,
            select: { alt: true },
            user,
          }),
      ],
    ]
    const run = async (payload: Payload) => {
      const out: unknown[] = []
      for (const [name, read] of readsOf(payload)) {
        log.length = 0
        const result = await read()
        out.push({ name, log: [...log], result: JSON.parse(JSON.stringify(result)) })
      }
      return out
    }

    // the seed's population batches are small: the lane takes them natively
    const minIDs = process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS
    process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS = '0'
    try {
      const nativeBefore = fuseStats.hits['find:hooked-native'] ?? 0
      const expected = await run(plain)
      const nativeHits = (fuseStats.hits['find:hooked-native'] ?? 0) - nativeBefore
      expect(nativeHits).toBeGreaterThanOrEqual(4)

      const hitsBefore = fuseStats.hits['find:hooked-native'] ?? 0
      // a miss (fills the cache), then hits
      expect(await run(cached)).toEqual(expected)
      const cacheHitsBefore = cache!.stats.hits
      expect(await run(cached)).toEqual(expected)
      expect((fuseStats.hits['find:hooked-native'] ?? 0) - hitsBefore).toBe(2 * nativeHits)
      expect(cache!.stats.hits - cacheHitsBefore).toBeGreaterThanOrEqual(nativeHits)

      // a write through the cached instance, then one through the other (invalidated via Redis)
      await cached.db.updateOne({
        collection: 'media',
        data: { alt: { en: 'changed here' } },
        id: media[1]!.id,
      })
      expect(await run(cached)).toEqual(await run(plain))
      // another process with the cache publishes its writes
      const other = await start(database, false, true)
      const otherCache = getDriverLane(other.db)?.readCache
      await until(() => otherCache!.isActive, 'the other read cache to turn on')
      const received = cache!.stats.received
      await other.db.updateOne({
        collection: 'media',
        data: { alt: { en: 'changed there' } },
        id: media[2]!.id,
      })
      await until(() => cache!.stats.received > received, 'the write message')
      const after = await run(plain)
      expect(JSON.stringify(after)).toContain('changed there')
      expect(await run(cached)).toEqual(after)
    } finally {
      if (minIDs === undefined) {
        delete process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS
      } else {
        process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS = minIDs
      }
    }
  })
})
