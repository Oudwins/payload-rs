/**
 * The driver lane's raw-args memo (packages/engine-rs/src/mongo-driver/lane.ts `argsMemo`): a
 * `find` / `findOne` / `count` whose arguments and settings equal an earlier call's sends that
 * call's read again without building it. Every case runs with the memo off (the reference) and on,
 * three times or more (the third call is the first one served from the memo), and compares results
 * and the arguments' state afterwards:
 *
 * - plain values, `Date`s, `ObjectId`s and `RegExp`s are memoised, with distinct values apart,
 * - getters, proxies and class instances are not (and run as often as without the memo),
 * - an arguments object changed between calls, prototype pollution, runtime settings,
 * - the fallback sort upstream pushes into `sort` is pushed on hits too; a `select` the pipeline
 *   writes to is never memoised; a `where` that needs a sub-query is never memoised,
 * - locales, writes between calls, and the lane differential (every hit re-derived).
 *
 *     PAYLOAD_DATABASE=mongodb MONGODB_URL=... pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts \
 *       test/__rs/mongo-driver/argsMemo.int.spec.ts
 */
import type { CollectionConfig, Payload, Where } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { buildConfig, getPayload } from 'payload'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { getDriverLane } from '../../../packages/engine-rs/src/mongo-driver/index.js'
import { argsMemoStats, setArgsMemo } from '../../../packages/engine-rs/src/mongo-driver/lane.js'
import {
  refreshVerifyMode,
  verifyStats,
} from '../../../packages/engine-rs/src/mongo-driver/verify.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('argsMemo.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
}

const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wpbmemo'
const createdDatabases: string[] = []
let counter = 0
const allow = () => true

const posts: CollectionConfig = {
  slug: 'posts',
  access: { create: allow, delete: allow, read: allow, update: allow },
  fields: [
    { name: 'title', type: 'text' },
    { name: 'views', type: 'number' },
    { name: 'tags', type: 'text', hasMany: true },
    { name: 'localizedTitle', type: 'text', localized: true },
    { name: 'publishedAt', type: 'date' },
    { name: 'related', type: 'relationship', relationTo: 'authors' },
    { name: 'items', type: 'array', fields: [{ name: 'label', type: 'text' }] },
    { name: 'meta', type: 'group', fields: [{ name: 'description', type: 'text' }] },
  ],
}

const authors: CollectionConfig = {
  slug: 'authors',
  access: { create: allow, read: allow, update: allow },
  fields: [{ name: 'name', type: 'text' }],
}

const instances: Payload[] = []

afterEach(async () => {
  delete process.env.PAYLOAD_MONGO_DRIVER_VERIFY
  refreshVerifyMode()
  setArgsMemo(true)
  while (instances.length) {
    await instances.pop()!.destroy()
  }
})

afterAll(async () => {
  await dropDatabases(createdDatabases)
})

const start = async () => {
  const name = `${baseName}_am${counter++}`
  createdDatabases.push(name)
  const config = await buildConfig({
    collections: [posts, authors],
    db: mongooseAdapter({ ensureIndexes: true, url: mongoUrlFor(name) }),
    localization: { defaultLocale: 'en', fallback: true, locales: ['en', 'es'] },
    secret: 'TEST_SECRET',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const previousDrop = process.env.PAYLOAD_DROP_DATABASE
  process.env.PAYLOAD_DROP_DATABASE = 'true'
  try {
    const payload = await getPayload({ config, cron: false, key: `wpbmemo-${counter}` })
    instances.push(payload)
    expect(getDriverLane(payload.db)).toBeDefined()
    return payload
  } finally {
    if (previousDrop === undefined) {
      delete process.env.PAYLOAD_DROP_DATABASE
    } else {
      process.env.PAYLOAD_DROP_DATABASE = previousDrop
    }
  }
}

const seed = async (payload: Payload) => {
  const ada = await payload.create({ collection: 'authors', data: { name: 'ada' } })
  const bob = await payload.create({ collection: 'authors', data: { name: 'bob' } })
  for (let i = 0; i < 8; i++) {
    const post = await payload.create({
      collection: 'posts',
      data: {
        items: [{ label: `l${i}` }],
        localizedTitle: i % 2 ? 'odd' : 'even',
        meta: { description: `d${i}` },
        publishedAt: `2026-01-0${i + 1}T00:00:00.000Z`,
        related: i % 2 ? ada.id : bob.id,
        tags: [`t${i % 3}`],
        title: `post ${i}`,
        views: i % 4,
      },
      locale: 'en',
    })
    if (i < 3) {
      await payload.update({
        collection: 'posts',
        data: { localizedTitle: `es ${i}` },
        id: post.id,
        locale: 'es',
      })
    }
  }
  return { ada, bob }
}

const stats = () => ({ ...argsMemoStats, skipped: { ...argsMemoStats.skipped } })
const grew = (before: ReturnType<typeof stats>, key: 'fills' | 'hits' | 'verified') =>
  argsMemoStats[key] - before[key]
const skippedSince = (before: ReturnType<typeof stats>, reason: string) =>
  (argsMemoStats.skipped[reason] ?? 0) - (before.skipped[reason] ?? 0)

/** `run()` `times` times with the memo off, then on: results (and `after()`) must be equal. */
const same = async <T>(
  run: () => Promise<T>,
  { after = () => undefined, times = 4 }: { after?: () => unknown; times?: number } = {},
) => {
  const off: unknown[] = []
  setArgsMemo(false)
  for (let i = 0; i < times; i++) {
    off.push(JSON.stringify(await run()), JSON.stringify(after()))
  }
  setArgsMemo(true)
  const on: unknown[] = []
  for (let i = 0; i < times; i++) {
    on.push(JSON.stringify(await run()), JSON.stringify(after()))
  }
  expect(on).toEqual(off)
  return on
}

const find = (payload: Payload, args: Record<string, unknown>) =>
  payload.find({ collection: 'posts', depth: 0, ...args } as never)

describe('driver lane raw-args memo', () => {
  it('serves repeated reads from the memo, equal to building them (values of every kind)', async () => {
    const payload = await start()
    const { ada } = await seed(payload)
    const { ObjectId } = getDriverLane(payload.db)!.mongoose.Types
    const cases = (): Record<string, unknown>[] => [
      { where: { views: { equals: 1 } } },
      { where: { views: { in: [0, 2] } }, sort: '-views' },
      { where: { title: { like: 'post' } }, limit: 3, page: 2 },
      { where: { tags: { contains: 't1' } }, select: { title: true, views: true } },
      { where: { publishedAt: { greater_than: new Date('2026-01-04T00:00:00.000Z') } } },
      { where: { publishedAt: { greater_than: new Date('2026-01-06T00:00:00.000Z') } } },
      { where: { related: { equals: new ObjectId(ada.id) } } },
      { where: { related: { equals: ada.id } } },
      { where: { title: { equals: /post [1-3]/ } } },
      { where: { title: { equals: /post [4-6]/ } } },
      { where: { or: [{ views: { equals: 3 } }, { title: { equals: 'post 0' } }] } },
      { where: { 'meta.description': { exists: true } }, limit: 0 },
      { locale: 'es', where: { localizedTitle: { equals: 'es 1' } } },
      { locale: 'en', where: { localizedTitle: { equals: 'es 1' } } },
      { fallbackLocale: false, locale: 'es', where: { localizedTitle: { exists: true } } },
      { fallbackLocale: 'en', locale: 'es', where: { localizedTitle: { exists: true } } },
    ]
    const before = stats()
    const count = cases().length
    for (let i = 0; i < count; i++) {
      // a fresh arguments object for every call, like the REST and Local APIs make
      await same(() => find(payload, cases()[i]!))
      await same(() => payload.count({ collection: 'posts', where: cases()[i]!.where as Where }))
    }
    const post = (await find(payload, { limit: 1 })).docs[0]!
    await same(() => payload.findByID({ collection: 'posts', depth: 0, id: post.id }))
    expect(grew(before, 'hits')).toBeGreaterThan(count * 2)
    expect(grew(before, 'fills')).toBeGreaterThan(count)
    expect(argsMemoStats.mismatches).toBe(0)
  })

  it('tells apart an arguments object changed between calls', async () => {
    const payload = await start()
    await seed(payload)
    const where = { views: { equals: 1 } }
    const results: number[] = []
    for (const views of [1, 1, 1, 2, 2, 2, 1, 3]) {
      where.views.equals = views
      const reference = (setArgsMemo(false), await find(payload, { where }))
      setArgsMemo(true)
      const memo = await find(payload, { where })
      expect(JSON.stringify(memo)).toBe(JSON.stringify(reference))
      results.push(memo.totalDocs)
    }
    expect(results).toEqual([2, 2, 2, 2, 2, 2, 2, 2])
    const date = new Date('2026-01-04T00:00:00.000Z')
    const byDate = { publishedAt: { greater_than: date } }
    const counts: number[] = []
    for (let i = 0; i < 6; i++) {
      if (i === 3) {
        date.setTime(Date.parse('2026-01-07T00:00:00.000Z'))
      }
      counts.push((await find(payload, { where: byDate })).totalDocs)
    }
    expect(counts).toEqual([4, 4, 4, 1, 1, 1])
  })

  it('does not memoise getters, proxies or class instances, and runs them as often', async () => {
    const payload = await start()
    await seed(payload)
    let reads = 0
    const withGetter = () => ({
      views: {
        get equals() {
          reads++
          return 2
        },
      },
    })
    class Condition {
      views = { equals: 2 }
    }
    const runs: [string, () => unknown][] = [
      ['getter', withGetter],
      ['proxy', () => new Proxy({ views: { equals: 2 } }, {})],
      ['class instance', () => new Condition()],
      ['getter in select', () => ({ views: { equals: 2 } })],
    ]
    for (const [label, where] of runs) {
      const select =
        label === 'getter in select'
          ? Object.defineProperty({ title: true }, 'views', { enumerable: true, get: () => true })
          : undefined
      reads = 0
      setArgsMemo(false)
      const off = []
      for (let i = 0; i < 4; i++) {
        off.push(JSON.stringify(await find(payload, { select, where: where() })))
      }
      const readsOff = reads
      reads = 0
      setArgsMemo(true)
      const on = []
      for (let i = 0; i < 4; i++) {
        on.push(JSON.stringify(await find(payload, { select, where: where() })))
      }
      expect(on, label).toEqual(off)
      expect(reads, label).toBe(readsOff)
      expect(argsMemoStats.mismatches, label).toBe(0)
    }
  })

  it('turns off under prototype pollution', async () => {
    const payload = await start()
    await seed(payload)
    const before = stats()
    // non-enumerable: an enumerable one breaks payload's own `for...in` loops
    Object.defineProperty(Object.prototype, 'argsMemoPolluted', {
      configurable: true,
      value: true,
      writable: true,
    })
    try {
      await same(() => find(payload, { where: { views: { equals: 3 } } }))
    } finally {
      delete (Object.prototype as Record<string, unknown>).argsMemoPolluted
    }
    expect(grew(before, 'hits')).toBe(0)
    expect(skippedSince(before, 'settings')).toBeGreaterThan(0)
  })

  it('pushes the fallback sort into `sort` on hits as upstream does', async () => {
    const payload = await start()
    await seed(payload)
    const before = stats()
    let sort: string[] = []
    // the adapter's own `find` (the operation passes it a copy): upstream pushes '-createdAt' into
    // each fresh array
    const dbFind = (args: Record<string, unknown>) =>
      payload.db.find({ collection: 'posts', limit: 3, pagination: true, ...args } as never)
    await same(
      () => {
        sort = ['views']
        return dbFind({ sort, where: { views: { greater_than: 0 } } })
      },
      { after: () => sort },
    )
    expect(sort).toEqual(['views', '-createdAt'])
    expect(grew(before, 'hits')).toBeGreaterThan(0)
    // the same array for every call: pushed once (the second call is another key)
    const shared = ['-views']
    setArgsMemo(false)
    const off = [shared.slice()]
    for (let i = 0; i < 4; i++) {
      await dbFind({ sort: shared })
      off.push(shared.slice())
    }
    const sharedOn = ['-views']
    setArgsMemo(true)
    const on = [sharedOn.slice()]
    for (let i = 0; i < 4; i++) {
      await dbFind({ sort: sharedOn })
      on.push(sharedOn.slice())
    }
    expect(on).toEqual(off)
    // a sort that already has the fallback gets none
    await same(
      () => {
        sort = ['title', 'createdAt']
        return dbFind({ sort })
      },
      { after: () => sort },
    )
    expect(sort).toEqual(['title', 'createdAt'])
  })

  it('never memoises a select the pipeline writes to', async () => {
    const payload = await start()
    await seed(payload)
    let select: Record<string, unknown> = {}
    const before = stats()
    await same(
      () => {
        select = { items: { label: true }, title: true }
        return find(payload, { select })
      },
      { after: () => select },
    )
    expect(grew(before, 'hits')).toBe(0)
  })

  it('never memoises a where that needs a sub-query, and sees writes', async () => {
    const payload = await start()
    const { ada } = await seed(payload)
    const before = stats()
    const where = () => ({ 'related.name': { equals: 'ada' } })
    await same(() => find(payload, { where: where() }))
    await payload.update({ collection: 'authors', data: { name: 'ada 2' }, id: ada.id })
    expect((await find(payload, { where: where() })).totalDocs).toBe(0)
    await payload.update({ collection: 'authors', data: { name: 'ada' }, id: ada.id })
    expect((await find(payload, { where: where() })).totalDocs).toBe(4)
    expect(grew(before, 'hits')).toBe(0)
    // a memoised read is still sent: it sees writes
    const byViews = () => ({ views: { equals: 3 } })
    for (let i = 0; i < 3; i++) {
      expect((await find(payload, { where: byViews() })).totalDocs).toBe(2)
    }
    await payload.create({ collection: 'posts', data: { title: 'new', views: 3 } })
    expect((await find(payload, { where: byViews() })).totalDocs).toBe(3)
  })

  it('follows runtime settings (disableFallbackSort)', async () => {
    const payload = await start()
    await seed(payload)
    let sort: string[] = []
    const run = () => {
      sort = ['views']
      return payload.db.find({ collection: 'posts', limit: 3, sort } as never)
    }
    for (let i = 0; i < 3; i++) {
      await run()
    }
    const view = getDriverLane(payload.db)!.view
    const db = payload.db as never as Record<string, unknown>
    db.disableFallbackSort = true
    view.disableFallbackSort = true
    try {
      await same(run, { after: () => sort })
      expect(sort).toEqual(['views'])
    } finally {
      delete db.disableFallbackSort
      delete view.disableFallbackSort
    }
    await run()
    expect(sort).toEqual(['views', '-createdAt'])
  })

  it('re-derives every hit under the lane differential', async () => {
    const payload = await start()
    await seed(payload)
    process.env.PAYLOAD_MONGO_DRIVER_VERIFY = 'strict'
    refreshVerifyMode()
    const divergent = Object.values(verifyStats.divergent).reduce((a, b) => a + b, 0)
    const before = stats()
    for (let i = 0; i < 4; i++) {
      await find(payload, { sort: ['-views'], where: { views: { greater_than: 0 } } })
      await payload.count({ collection: 'posts', where: { title: { like: 'post' } } })
    }
    expect(grew(before, 'verified')).toBeGreaterThan(0)
    expect(grew(before, 'verified')).toBe(grew(before, 'hits'))
    expect(argsMemoStats.mismatches).toBe(0)
    expect(Object.values(verifyStats.divergent).reduce((a, b) => a + b, 0)).toBe(divergent)
  })
})
