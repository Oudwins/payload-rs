/**
 * The bodies of the opt-in REST response cache's responses (packages/payload/src/utilities/
 * responseCache.ts `bodyOf`): a kept response is served without copying its body per request:
 * every hit streams one chunk shared by the hits, checked against the kept bytes (never handed
 * out) before each hit. A consumer that writes to its chunk or transfers its buffer does not
 * change what later hits return.
 *
 *     PAYLOAD_READ_CACHE_TEST_REDIS=redis://127.0.0.1:6391 PAYLOAD_DATABASE=mongodb MONGODB_URL=... \
 *       pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts test/__rs/mongo-driver/responseCacheBody.int.spec.ts
 */
import type { CollectionConfig, Payload, SanitizedConfig } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { buildConfig, getPayload, handleEndpoints } from 'payload'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { getDriverLane } from '../../../packages/engine-rs/src/mongo-driver/index.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('responseCacheBody.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
}

const redisURL = process.env.PAYLOAD_READ_CACHE_TEST_REDIS

const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wprespb'
const createdDatabases: string[] = []
let counter = 0
const allow = () => true

const posts: CollectionConfig = {
  slug: 'posts',
  access: { create: allow, delete: allow, read: allow, update: allow },
  fields: [
    { name: 'title', type: 'text' },
    { name: 'text', type: 'textarea' },
  ],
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

const start = async (database: string): Promise<Instance> => {
  const config = await buildConfig({
    collections: [posts],
    db: mongooseAdapter({
      ensureIndexes: true,
      readCache: { redis: redisURL! },
      url: mongoUrlFor(database),
    }),
    secret: 'TEST_SECRET',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const key = `wprespb-${counter++}`
  const payload = await getPayload({ config, cron: false, key })
  instances.push(payload)
  const instance = { config, key, payload }
  await until(() => cacheOf(instance).isActive, 'the read cache to turn on')
  // the opt-in is noted at the instance's first request
  await (await fetchResponse(instance, '/api/posts?limit=1')).arrayBuffer()
  return instance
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

const fetchResponse = ({ config, key }: Instance, path: string) =>
  handleEndpoints({
    config,
    payloadInstanceCacheKey: key,
    request: new Request(`http://localhost:3000${path}`),
  })

/** The chunks of a response's body, read with its stream's reader. */
const chunksOf = async (response: Response) => {
  const reader = response.body!.getReader()
  const chunks: Uint8Array[] = []
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    chunks.push(read.value)
  }
  return chunks
}

const bytesOf = (chunks: Uint8Array[]) => Buffer.concat(chunks)

const path = '/api/posts?limit=50&sort=title'

describe.skipIf(!redisURL)('response cache bodies', () => {
  it('serves every hit the kept bytes, whatever earlier consumers did to their chunks', async () => {
    const database = `${baseName}_rspb${counter++}`
    createdDatabases.push(database)
    const instance = await start(database)
    for (let i = 0; i < 20; i++) {
      await instance.payload.create({
        collection: 'posts',
        data: { text: `body ${i} ${'é'.repeat(200)}`, title: `post ${String(i).padStart(2, '0')}` },
      })
    }
    const stats = cacheOf(instance).responseStats

    // the miss (kept) and its body as text
    const fills = stats.fills
    const missText = await (await fetchResponse(instance, path)).text()
    expect(stats.fills).toBe(fills + 1)
    const expected = Buffer.from(missText)
    expect(JSON.parse(missText).docs).toHaveLength(20)

    // hits: one chunk, the same object for every hit (no copy per request), equal to the miss
    const hits = stats.hits
    const first = await chunksOf(await fetchResponse(instance, path))
    const second = await chunksOf(await fetchResponse(instance, path))
    expect(stats.hits).toBe(hits + 2)
    expect(first).toHaveLength(1)
    expect(second[0]).toBe(first[0])
    expect(bytesOf(first).equals(expected)).toBe(true)

    // a consumer writes to its chunk: the next hit still returns the kept bytes
    first[0]!.fill(0x20)
    const afterWrite = await chunksOf(await fetchResponse(instance, path))
    expect(bytesOf(afterWrite).equals(expected)).toBe(true)
    expect(afterWrite[0]).not.toBe(first[0])

    // a consumer transfers its chunk's buffer (detaching it): the next hit too
    const transferred = afterWrite[0]!.buffer.transfer()
    expect(afterWrite[0]!.byteLength).toBe(0)
    expect(transferred.byteLength).toBe(expected.byteLength)
    const afterTransfer = await fetchResponse(instance, path)
    expect(Buffer.from(await afterTransfer.arrayBuffer()).equals(expected)).toBe(true)

    // text(), clone() and concurrent hits: the same bytes
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => fetchResponse(instance, path)))
    const clone = c!.clone()
    expect(await a!.text()).toBe(missText)
    expect(Buffer.from(await b!.arrayBuffer()).equals(expected)).toBe(true)
    expect(await c!.text()).toBe(missText)
    expect(await clone.text()).toBe(missText)
    expect(stats.hits).toBe(hits + 7)

    // the kept bytes and the shared copy are both counted in the store's size
    expect(cacheOf(instance).responseSize().bytes).toBeGreaterThanOrEqual(2 * expected.byteLength)

    // a write invalidates as before: a miss returning the new data
    await instance.payload.create({ collection: 'posts', data: { title: 'post 99' } })
    const fillsBefore = stats.fills
    const after = JSON.parse(await (await fetchResponse(instance, path)).text())
    expect(stats.fills).toBe(fillsBefore + 1)
    expect(after.docs).toHaveLength(21)
  })
})
