import type { Payload, PayloadRequest } from 'payload'

import { commitTransaction, createPayloadRequest, initTransaction } from 'payload'
import { expect } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { test } from '../../__helpers/int/vitest.js'
import { inTransaction } from './transaction.config.js'

/**
 * Reads inside a write's transaction (FUSE_CONTRACT.md section 3, WP-BJ): a `notes` write runs in
 * a Rust-owned transaction (the hooked write lane), and its `afterChange` hook reads with the
 * operation's `req`. The reads must see the transaction's own writes, nothing of it after an
 * abort, and populate like upstream (the dataloader keys carry the transaction id, `req` keeps
 * it). Every expectation on results holds on the TS engine too (upstream's mongoose transaction);
 * with the Rust engine the fused lanes must have served the reads inside the transaction
 * (`transactions`), with `PAYLOAD_RS_FUSE=shadow` compared with the exact lane there (`diffs`).
 * A mongoose-owned transaction (`initTransaction`) stays on the exact lane.
 */
const isFused = () =>
  process.env.PAYLOAD_ENGINE !== 'ts' &&
  process.env.PAYLOAD_RS_FUSE !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_TXN !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_WRITES !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_HOOKED_WRITES !== 'off'

const total = (counts: Record<string, number> | undefined) =>
  Object.values(counts ?? {}).reduce((sum, n) => sum + n, 0)

const seed = async (payload: Payload) => {
  const category = await payload.create({
    collection: 'categories',
    data: { title: 'committed' },
    overrideAccess: true,
  })
  const author = await payload.create({
    collection: 'authors',
    data: { name: 'ada', favorite: category.id },
    overrideAccess: true,
  })
  const note = await payload.create({
    collection: 'notes',
    data: { title: 'before', author: author.id },
    overrideAccess: true,
  })
  return { author, category, note }
}

/** `payload.update` of `notes` whose `afterChange` runs `read` with the operation's `req`. */
const updateReading = async (
  payload: Payload,
  id: number | string,
  data: Record<string, unknown>,
  read: (req: PayloadRequest, doc: any) => Promise<void>,
) => {
  const req = await createPayloadRequest({ payload })
  inTransaction.set((doc) => read(req, doc))
  try {
    return await payload.update({
      id,
      collection: 'notes',
      data,
      depth: 0,
      overrideAccess: true,
      req,
    })
  } finally {
    inTransaction.set(undefined)
  }
}

test.suite('fuse-populate transactions', { config: './transaction.config.ts' }, () => {
  test('should read the transaction’s own writes inside it', async ({ payload }) => {
    const { note } = await seed(payload)
    const before = { ...fuseStats.transactions }
    const diffs = fuseStats.diffs
    const seen: Record<string, unknown> = {}

    await updateReading(payload, note.id, { title: 'after' }, async (req) => {
      seen.byID = (
        await payload.findByID({
          id: note.id,
          collection: 'notes',
          depth: 0,
          overrideAccess: true,
          req,
        })
      ).title
      seen.outside = (
        await payload.findByID({ id: note.id, collection: 'notes', depth: 0, overrideAccess: true })
      ).title
      seen.count = (
        await payload.count({
          collection: 'notes',
          overrideAccess: true,
          req,
          where: { title: { equals: 'after' } },
        })
      ).totalDocs
      seen.found = (
        await payload.find({
          collection: 'notes',
          depth: 0,
          overrideAccess: true,
          req,
          where: { title: { equals: 'after' } },
        })
      ).docs.map((doc) => doc.title)
    })

    expect(seen).toEqual({ byID: 'after', count: 1, found: ['after'], outside: 'before' })
    if (isFused()) {
      const served = (op: string) => (fuseStats.transactions[op] ?? 0) - (before[op] ?? 0)
      expect(served('findByID')).toBeGreaterThan(0)
      expect(served('count')).toBeGreaterThan(0)
      expect(served('find')).toBeGreaterThan(0)
      expect(fuseStats.diffs).toBe(diffs)
    }
  })

  test('should populate at depth inside the transaction like upstream', async ({ payload }) => {
    const { note } = await seed(payload)
    const other = await payload.create({
      collection: 'authors',
      data: { name: 'grace' },
      overrideAccess: true,
    })
    const before = { ...fuseStats.transactions }
    const populatedBefore = fuseStats.populated.find ?? 0
    const diffs = fuseStats.diffs
    const seen: Record<string, unknown> = {}

    await updateReading(payload, note.id, { author: other.id }, async (req) => {
      // writes of the same transaction the population must see (the exact lane, in it)
      const fresh = await payload.create({
        collection: 'categories',
        data: { title: 'uncommitted' },
        overrideAccess: true,
        req,
      })
      await payload.update({
        id: other.id,
        collection: 'authors',
        data: { favorite: fresh.id },
        depth: 0,
        overrideAccess: true,
        req,
      })
      // nothing loaded through the request's dataloader yet (the update reads its result at depth 0)
      const { docs } = await payload.find({
        collection: 'notes',
        depth: 2,
        overrideAccess: true,
        req,
        where: { id: { equals: note.id } },
      })
      const populated = docs[0]!.author as any
      seen.author = populated.name
      seen.favorite = populated.favorite.title
      const cache = (req.payloadDataLoader as unknown as { _cacheMap: Map<string, unknown> })
        ._cacheMap
      seen.keys = cache.size
      seen.keyTransactions = [...new Set([...cache.keys()].map((key) => JSON.parse(key)[0]))]
      seen.transactionID = req.transactionID
      seen.depth = req.query.depth
    })

    expect(seen.author).toBe('grace')
    expect(seen.favorite).toBe('uncommitted')
    expect(seen.keys).toBe(2)
    expect(typeof seen.transactionID).not.toBe('undefined')
    expect(seen.keyTransactions).toEqual([seen.transactionID])
    expect(seen.depth).toBe(2)
    const committed = await payload.findByID({
      id: note.id,
      collection: 'notes',
      depth: 2,
      overrideAccess: true,
    })
    expect((committed.author as any).favorite.title).toBe('uncommitted')
    if (isFused()) {
      expect((fuseStats.transactions.find ?? 0) - (before.find ?? 0)).toBeGreaterThan(0)
      expect((fuseStats.populated.find ?? 0) - populatedBefore).toBeGreaterThan(0)
      expect(fuseStats.diffs).toBe(diffs)
    }
  })

  test('should see nothing of an aborted transaction', async ({ payload }) => {
    const { note } = await seed(payload)
    const before = total(fuseStats.transactions)
    const diffs = fuseStats.diffs
    const seen: Record<string, unknown> = {}

    await expect(
      updateReading(payload, note.id, { title: 'aborted' }, async (req) => {
        await payload.create({
          collection: 'categories',
          data: { title: 'ghost' },
          overrideAccess: true,
          req,
        })
        seen.inside = (
          await payload.find({
            collection: 'categories',
            depth: 0,
            overrideAccess: true,
            req,
            where: { title: { equals: 'ghost' } },
          })
        ).totalDocs
        seen.title = (
          await payload.findByID({
            id: note.id,
            collection: 'notes',
            depth: 0,
            overrideAccess: true,
            req,
          })
        ).title
        // the hook throws after these reads (title `aborted`): the transaction is rolled back
      }),
    ).rejects.toThrow('abort the transaction')

    const ghosts = await payload.find({
      collection: 'categories',
      overrideAccess: true,
      where: { title: { equals: 'ghost' } },
    })
    const stored = await payload.findByID({
      id: note.id,
      collection: 'notes',
      overrideAccess: true,
    })
    expect(seen).toEqual({ inside: 1, title: 'aborted' })
    expect(ghosts.totalDocs).toBe(0)
    expect(stored.title).toBe('before')
    if (isFused()) {
      expect(total(fuseStats.transactions) - before).toBeGreaterThanOrEqual(2)
      expect(fuseStats.diffs).toBe(diffs)
    }
  })

  test('should serve hooked reads and globals inside the transaction', async ({ payload }) => {
    const { category, note } = await seed(payload)
    await payload.create({ collection: 'hooked', data: { title: 'stored' }, overrideAccess: true })
    const before = { ...fuseStats.transactions }
    const diffs = fuseStats.diffs
    const seen: Record<string, unknown> = {}

    await updateReading(payload, note.id, { title: 'after' }, async (req) => {
      await payload.create({
        collection: 'hooked',
        data: { title: 'new' },
        overrideAccess: true,
        req,
      })
      seen.hooked = (
        await payload.find({ collection: 'hooked', overrideAccess: true, req, sort: 'title' })
      ).docs.map((doc: any) => `${doc.title}:${doc.seen}`)
      await payload.updateGlobal({
        slug: 'settings',
        data: { category: category.id, label: 'in transaction' },
        depth: 0,
        overrideAccess: true,
        req,
      })
      const settings = await payload.findGlobal({
        slug: 'settings',
        depth: 1,
        overrideAccess: true,
        req,
      })
      seen.label = settings.label
      seen.category = (settings.category as any)?.title
    })

    expect(seen).toEqual({
      category: 'committed',
      hooked: ['new:true', 'stored:true'],
      label: 'in transaction',
    })
    if (isFused()) {
      const served = (op: string) => (fuseStats.transactions[op] ?? 0) - (before[op] ?? 0)
      expect(served('find:hooked')).toBeGreaterThan(0)
      expect(served('findGlobal')).toBeGreaterThan(0)
      expect(fuseStats.diffs).toBe(diffs)
    }
  })

  test('should keep reads in a mongoose-owned transaction on the exact lane', async ({
    payload,
  }) => {
    await seed(payload)
    const req = await createPayloadRequest({ payload })
    await initTransaction(req)
    const hasTransaction = Boolean(req.transactionID)
    const transactionsBefore = total(fuseStats.transactions)
    const guardsBefore = fuseStats.guards.transaction ?? 0

    const found = await payload.find({ collection: 'notes', depth: 1, overrideAccess: true, req })
    // with a where: upstream's estimated count (no filter) cannot run in a transaction
    const counted = await payload.count({
      collection: 'notes',
      overrideAccess: true,
      req,
      where: { title: { exists: true } },
    })
    await commitTransaction(req)

    expect(found.docs.map((doc) => doc.title)).toEqual(['before'])
    expect(counted.totalDocs).toBe(1)
    if (isFused() && hasTransaction) {
      expect(total(fuseStats.transactions)).toBe(transactionsBefore)
      expect((fuseStats.guards.transaction ?? 0) - guardsBefore).toBeGreaterThanOrEqual(2)
    }
  })
})
