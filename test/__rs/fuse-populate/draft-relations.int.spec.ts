import type { Payload } from 'payload'

import { expect } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { test } from '../../__helpers/int/vitest.js'

/**
 * `draftRelations=false` (draft-relations.config.ts): a draft read populates with `draft &&
 * req.query?.draftRelations !== 'false'` (relationshipPopulationPromise), so its related
 * documents load published while the read itself stays a draft read. The fused lanes' nested
 * finds take the read's `draft`, so a populating draft read with `draftRelations=false` goes to
 * the exact lane (`populate:draftRelations`), and one without it stays fused. Every expectation on
 * results holds on the TS engine too; with `PAYLOAD_RS_FUSE=shadow` every fused read is also
 * compared with the exact lane (`diffs`).
 */
const isFused = () => process.env.PAYLOAD_ENGINE !== 'ts' && process.env.PAYLOAD_RS_FUSE !== 'off'

const total = (counts: Record<string, number> | undefined) =>
  Object.values(counts ?? {}).reduce((sum, n) => sum + n, 0)

const guardReason = 'populate:draftRelations'

const seed = async (payload: Payload) => {
  const hub = await payload.create({
    collection: 'hubs',
    data: { name: 'hub' },
    overrideAccess: true,
  })
  const child = await payload.create({
    collection: 'children',
    data: { _status: 'published', hub: hub.id, title: 'published' },
    overrideAccess: true,
  })
  await payload.update({
    id: child.id,
    collection: 'children',
    data: { title: 'draft' },
    draft: true,
    overrideAccess: true,
  })
  const parent = await payload.create({
    collection: 'parents',
    data: {
      name: 'parent',
      child: child.id,
      many: [
        { relationTo: 'children', value: child.id },
        { relationTo: 'hubs', value: hub.id },
      ],
    },
    overrideAccess: true,
  })
  return { child, hub, parent }
}

const titles = (doc: any) => [doc.child.title, doc.many[0].value.title]

test.suite('fuse-populate draftRelations', { config: './draft-relations.config.ts' }, () => {
  test('should populate a draft read published with draftRelations=false', async ({ payload }) => {
    const { parent } = await seed(payload)
    const guardsBefore = fuseStats.guards[guardReason] ?? 0

    const off: any = await payload.findByID({
      id: parent.id,
      collection: 'parents',
      depth: 1,
      draft: true,
      overrideAccess: true,
      req: { query: { draftRelations: 'false' } },
    })
    const found: any = await payload.find({
      collection: 'parents',
      depth: 1,
      draft: true,
      overrideAccess: true,
      req: { query: { draftRelations: 'false' } },
    })
    expect(titles(off)).toStrictEqual(['published', 'published'])
    expect(titles(found.docs[0])).toStrictEqual(['published', 'published'])
    if (isFused()) {
      expect((fuseStats.guards[guardReason] ?? 0) - guardsBefore).toBe(2)
    }
  })

  test('should populate a draft read with drafts otherwise', async ({ payload }) => {
    const { parent } = await seed(payload)
    const guardsBefore = fuseStats.guards[guardReason] ?? 0
    const populatedBefore = total(fuseStats.populated)
    const diffsBefore = fuseStats.diffs

    const reads: any[] = []
    for (const query of [undefined, { draftRelations: 'true' }, { draftRelations: '0' }]) {
      reads.push(
        await payload.findByID({
          id: parent.id,
          collection: 'parents',
          depth: 1,
          draft: true,
          overrideAccess: true,
          ...(query ? { req: { query } } : {}),
        }),
      )
    }
    for (const read of reads) {
      expect(titles(read)).toStrictEqual(['draft', 'draft'])
    }
    if (isFused()) {
      expect((fuseStats.guards[guardReason] ?? 0) - guardsBefore).toBe(0)
      expect(total(fuseStats.populated) - populatedBefore).toBe(3)
      expect(fuseStats.diffs).toBe(diffsBefore)
    }
  })

  test('should ignore draftRelations=false in reads without draft', async ({ payload }) => {
    const { parent } = await seed(payload)
    const guardsBefore = fuseStats.guards[guardReason] ?? 0
    const populatedBefore = total(fuseStats.populated)

    const doc: any = await payload.findByID({
      id: parent.id,
      collection: 'parents',
      depth: 1,
      overrideAccess: true,
      req: { query: { draftRelations: 'false' } },
    })
    expect(titles(doc)).toStrictEqual(['published', 'published'])
    if (isFused()) {
      expect((fuseStats.guards[guardReason] ?? 0) - guardsBefore).toBe(0)
      expect(total(fuseStats.populated) - populatedBefore).toBe(1)
    }
  })

  test('should populate join documents published with draftRelations=false', async ({
    payload,
  }) => {
    const { hub } = await seed(payload)

    const off: any = await payload.findByID({
      id: hub.id,
      collection: 'hubs',
      depth: 1,
      draft: true,
      overrideAccess: true,
      req: { query: { draftRelations: 'false' } },
    })
    const on: any = await payload.findByID({
      id: hub.id,
      collection: 'hubs',
      depth: 1,
      draft: true,
      overrideAccess: true,
    })
    expect(off.children.docs.map((doc: any) => doc.title)).toStrictEqual(['published'])
    expect(on.children.docs.map((doc: any) => doc.title)).toStrictEqual(['draft'])
  })

  test('should apply draftRelations=false to REST reads', async ({ payload, restClient }) => {
    const { parent } = await seed(payload)

    const off = await restClient.GET(
      `/parents/${String(parent.id)}?draft=true&depth=1&draftRelations=false`,
    )
    const on = await restClient.GET(`/parents/${String(parent.id)}?draft=true&depth=1`)
    const list = await restClient.GET(`/parents?draft=true&depth=1&draftRelations=false`)
    expect(off.status).toBe(200)
    expect(titles(await off.json())).toStrictEqual(['published', 'published'])
    expect(titles(await on.json())).toStrictEqual(['draft', 'draft'])
    expect(titles((await list.json()).docs[0])).toStrictEqual(['published', 'published'])
  })

  test('should give the fast lane’s population the exact lane’s', async ({ payload }) => {
    const { parent } = await seed(payload)
    const populatedBefore = total(fuseStats.populated)
    const diffsBefore = fuseStats.diffs

    // exact lane (guarded) and fast lane: the same published population, through `draft: false`
    const exact: any = await payload.findByID({
      id: parent.id,
      collection: 'parents',
      depth: 1,
      draft: true,
      overrideAccess: true,
      req: { query: { draftRelations: 'false' } },
    })
    const fast: any = await payload.findByID({
      id: parent.id,
      collection: 'parents',
      depth: 1,
      draft: false,
      overrideAccess: true,
    })
    expect(fast).toStrictEqual(exact)
    if (isFused()) {
      expect(total(fuseStats.populated) - populatedBefore).toBe(1)
      expect(fuseStats.diffs).toBe(diffsBefore)
    }
  })
})
