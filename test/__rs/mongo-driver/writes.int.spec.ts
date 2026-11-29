/**
 * The driver lane's write methods (packages/engine-rs/src/mongo-driver/writes.ts) on a real server,
 * with the default engine (PAYLOAD_ENGINE unset): the jobs queue's and the preferences' database
 * writes run the same scenario on two instances, one with the lane (hit counters prove it served
 * each method) and one with `PAYLOAD_MONGO_DRIVER_WRITES=off` (mongoose's statements), and the
 * results and the stored documents must be equal, key order and BSON types included, with every
 * generated value (ObjectIds, dates, uuids) replaced by its kind.
 *
 *     PAYLOAD_DATABASE=mongodb PAYLOAD_RS_MONGO_SERVER=... MONGODB_URL=... pnpm test:int \
 *       --config test/__rs/mongo-harness/vitest.config.ts test/__rs/mongo-driver/writes.int.spec.ts
 */
import type { CollectionConfig, Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { buildConfig, getPayload } from 'payload'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { getDriverLaneStats } from '../../../packages/engine-rs/src/mongo-driver/index.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('writes.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
}

const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wpaqwrites'
const createdDatabases: string[] = []
let counter = 0

const users: CollectionConfig = {
  slug: 'users',
  auth: true,
  fields: [{ name: 'name', type: 'text' }],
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

const start = async ({ isLaneOff }: { isLaneOff: boolean }) => {
  const name = `${baseName}_wr${counter++}`
  createdDatabases.push(name)
  const config = await buildConfig({
    collections: [users],
    db: mongooseAdapter({ ensureIndexes: true, url: mongoUrlFor(name) }),
    jobs: {
      deleteJobOnComplete: false,
      tasks: [
        {
          slug: 'double',
          handler: ({ input }: { input: { n: number } }) => ({ output: { doubled: input.n * 2 } }),
          inputSchema: [{ name: 'n', type: 'number', required: true }],
          outputSchema: [{ name: 'doubled', type: 'number' }],
        },
        {
          slug: 'fail',
          handler: () => {
            throw new Error('task failed')
          },
          retries: 1,
        },
      ],
    },
    secret: 'TEST_SECRET',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const previousDrop = process.env.PAYLOAD_DROP_DATABASE
  process.env.PAYLOAD_DROP_DATABASE = 'true'
  if (isLaneOff) {
    process.env.PAYLOAD_MONGO_DRIVER_WRITES = 'off'
  }
  try {
    const payload = await getPayload({ config, cron: false, key: `wpaqwrites-${counter}` })
    instances.push(payload)
    return payload
  } finally {
    delete process.env.PAYLOAD_MONGO_DRIVER_WRITES
    if (previousDrop === undefined) {
      delete process.env.PAYLOAD_DROP_DATABASE
    } else {
      process.env.PAYLOAD_DROP_DATABASE = previousDrop
    }
  }
}

const served = () => ({ ...getDriverLaneStats().served })
const delta = (before: Record<string, number>, after: Record<string, number>) =>
  Object.fromEntries(
    Object.keys(after)
      .map((key) => [key, (after[key] ?? 0) - (before[key] ?? 0)] as const)
      .filter(([, count]) => count > 0),
  )

const generated =
  /^(?:[0-9a-f]{24}|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

/** `value` with every generated string replaced by its kind, keys in their order. */
const normalized = (value: unknown): unknown => {
  if (typeof value === 'string') {
    if (value.includes('\n    at ')) {
      // an error stack: its async frames follow the microtask ticks (D1), and which frames fit
      // the stack trace limit with them; Payload's own frames stay
      return value
        .split('\n')
        .filter((line, index) => index === 0 || line.includes('/packages/payload/'))
        .join('\n')
    }
    if (!generated.test(value)) {
      return value
    }
    if (/^[0-9a-f]{24}$/.test(value)) {
      return '<oid>'
    }
    return value.includes('T') ? '<date>' : '<uuid>'
  }
  if (Array.isArray(value)) {
    return value.map(normalized)
  }
  if (value && typeof value === 'object') {
    const type = (value as { _bsontype?: string })._bsontype
    if (type === 'ObjectId') {
      return '<ObjectId>'
    }
    if (value instanceof Date) {
      return '<Date>'
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [normalized(key), normalized(v)]),
    )
  }
  return value
}

/** The stored documents of `slug` as the Node driver returns them (BSON types kept). */
const stored = async (payload: Payload, slug: string) =>
  normalized(await payload.db.collections[slug]!.collection.find({}).sort({ _id: 1 }).toArray())

/** The jobs queue and the preferences writes, returning everything a caller observes. */
const scenario = async (payload: Payload) => {
  const out: Record<string, unknown> = {}
  const user = await payload.create({
    collection: 'users',
    data: { email: 'dev@example.com', name: 'dev', password: 'test' },
    overrideAccess: true,
  })

  const first = await payload.jobs.queue({ input: { n: 2 }, overrideAccess: true, task: 'double' })
  const second = await payload.jobs.queue({
    input: { n: 3 },
    meta: { source: 'test', tags: ['a', 1, true, null] },
    overrideAccess: true,
    queue: 'other',
    task: 'double',
    waitUntil: new Date('2026-01-02T03:04:05.678Z'),
  })
  const failing = await payload.jobs.queue({ input: {}, overrideAccess: true, task: 'fail' })
  out.queued = [first, second, failing]

  const data = { input: { n: 9 }, taskSlug: 'double' }
  out.dbCreate = await payload.db.create({ collection: 'payload-jobs', data })
  out.dbCreateData = data
  out.dbCreateNoReturn = await payload.db.create({
    collection: 'payload-jobs',
    data: { input: { n: 10 }, taskSlug: 'double' },
    returning: false,
  })

  out.runByID = await payload.jobs.runByID({ id: first.id, overrideAccess: true })
  out.runFailing = await payload.jobs.runByID({ id: failing.id, overrideAccess: true })
  out.runFailingAgain = await payload.jobs.runByID({ id: failing.id, overrideAccess: true })
  out.runQueue = await payload.jobs.run({ overrideAccess: true, queue: 'other' })
  out.updateJobsByID = await payload.db.updateJobs({
    id: second.id,
    data: { meta: { touched: true }, totalTried: 5 },
    req: { transactionID: undefined },
  })
  out.updateJobsMissing = await payload.db.updateJobs({
    data: { totalTried: 1 },
    limit: 1,
    req: { transactionID: undefined },
    where: { queue: { equals: 'nothing' } },
  })
  await payload.jobs.cancelByID({ id: second.id, overrideAccess: true })
  out.jobs = await stored(payload, 'payload-jobs')

  out.prefCreated = await payload.db.upsert({
    collection: 'payload-preferences',
    data: { key: 'nav', user: { relationTo: 'users', value: user.id }, value: { open: true } },
    where: {
      and: [
        { key: { equals: 'nav' } },
        { 'user.value': { equals: user.id } },
        { 'user.relationTo': { equals: 'users' } },
      ],
    },
  })
  out.prefUpdated = await payload.db.upsert({
    collection: 'payload-preferences',
    data: {
      key: 'nav',
      user: { relationTo: 'users', value: user.id },
      value: { columns: [{ accessor: 'title', active: true }], open: false },
    },
    where: {
      and: [
        { key: { equals: 'nav' } },
        { 'user.value': { equals: user.id } },
        { 'user.relationTo': { equals: 'users' } },
      ],
    },
  })
  out.prefs = await stored(payload, 'payload-preferences')
  await payload.db.deleteMany({
    collection: 'payload-preferences',
    where: { key: { in: ['nav'] } },
  })
  out.prefsAfterDelete = await stored(payload, 'payload-preferences')

  await payload.db.deleteMany({
    collection: 'payload-jobs',
    where: { id: { in: [first.id, failing.id] } },
  })
  out.jobsAfterDelete = await stored(payload, 'payload-jobs')
  return normalized(out)
}

describe('driver lane writes', () => {
  it('serves the jobs and preferences writes from the Rust driver, equal to mongoose', async () => {
    // one call site for both runs: error stacks in the stored job logs are compared too
    const results: unknown[] = []
    let servedNow: Record<string, number> = {}
    for (const isLaneOff of [true, false]) {
      const before = served()
      results.push(await scenario(await start({ isLaneOff })))
      servedNow = delta(before, served())
    }
    const [exact, lane] = results
    for (const method of ['create', 'deleteMany', 'updateJobs', 'updateOne']) {
      expect(servedNow[method], `${method} served by the driver`).toBeGreaterThan(0)
    }
    // every statement of the served calls went to the Rust driver
    const { fallback } = getDriverLaneStats()
    expect(fallback.findOneAndUpdate ?? {}).toEqual({})
    expect(fallback.create ?? {}).toEqual({})
    expect(Object.keys(fallback.updateJobs ?? {})).toEqual(['many', 'returning false'])
    expect(JSON.stringify(lane, null, 2)).toBe(JSON.stringify(exact, null, 2))
  })

  it('reports a duplicate key like mongoose and keeps spied models on the mongoose lane', async () => {
    const payload = await start({ isLaneOff: false })
    await payload.db.collections['payload-jobs']!.collection.createIndex(
      { concurrencyKey: 1 },
      { name: 'wpaq_unique_concurrency_key', sparse: true, unique: true },
    )
    await payload.db.create({ collection: 'payload-jobs', data: { concurrencyKey: 'k' } })
    const error = await payload.db
      .create({ collection: 'payload-jobs', data: { concurrencyKey: 'k' } })
      .catch((caught: unknown) => caught)
    expect((error as { data?: unknown }).data).toEqual({
      collection: 'payload-jobs',
      errors: [{ message: 'Value must be unique', path: 'concurrencyKey' }],
      global: undefined,
    })
    expect(getDriverLaneStats().fallback.create?.refused).toBeGreaterThan(0)

    const spy = vi.spyOn(payload.db.collections['payload-jobs']!, 'findOneAndUpdate')
    const job = await payload.jobs.queue({ input: { n: 1 }, overrideAccess: true, task: 'double' })
    await payload.jobs.runByID({ id: job.id, overrideAccess: true })
    expect(spy).toHaveBeenCalled()
  })
})
