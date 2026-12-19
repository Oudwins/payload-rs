import type { Payload } from 'payload'

import { expect } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { test } from '../../__helpers/int/vitest.js'

/**
 * A relationship / join field's `custom.defaultPopulate` (field-default-populate.config.ts): its
 * loads select `populate?.[slug] ?? field.custom?.defaultPopulate ?? defaultPopulate`, the
 * related collection's `defaultPopulate` only when the field has none (`null` included). The
 * fused lanes' nested finds select per collection, so a read that would load through such a field
 * goes to the exact lane (`populate:field:defaultPopulate`), and one whose `populate` names the
 * collection stays fused. Every expectation on results holds on the TS engine too; with
 * `PAYLOAD_RS_FUSE=shadow` every fused read is also compared with the exact lane (`diffs`).
 */
const isFused = () => process.env.PAYLOAD_ENGINE !== 'ts' && process.env.PAYLOAD_RS_FUSE !== 'off'

const total = (counts: Record<string, number> | undefined) =>
  Object.values(counts ?? {}).reduce((sum, n) => sum + n, 0)

const guardReason = 'populate:field:defaultPopulate'

const linkContent = (id: number | string) => ({
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            children: [
              {
                type: 'text',
                detail: 0,
                format: 0,
                mode: 'normal',
                style: '',
                text: 'a link',
                version: 1,
              },
            ],
            direction: 'ltr',
            fields: {
              doc: { relationTo: 'targets', value: id },
              linkType: 'internal',
              newTab: false,
              url: '',
            },
            format: '',
            indent: 0,
            version: 2,
          },
        ],
        direction: 'ltr',
        format: '',
        indent: 0,
        textFormat: 0,
        version: 1,
      },
    ],
    direction: 'ltr',
    format: '',
    indent: 0,
    version: 1,
  },
})

const seed = async (payload: Payload) => {
  const targets = []
  for (let i = 0; i < 2; i++) {
    targets.push(
      await payload.create({
        collection: 'targets',
        data: { body: `body ${i}`, slug: `slug-${i}`, title: `title ${i}` },
        overrideAccess: true,
      }),
    )
  }
  const other = await payload.create({
    collection: 'others',
    data: { body: 'other body', slug: 'other-slug' },
    overrideAccess: true,
  })
  const source = await payload.create({
    collection: 'sources',
    data: {
      name: 'source',
      nulled: targets[1]!.id,
      picked: targets[1]!.id,
      plain: targets[0]!.id,
      poly: [
        { relationTo: 'targets', value: targets[0]!.id },
        { relationTo: 'others', value: other.id },
      ],
    },
    overrideAccess: true,
  })
  const linked = await payload.create({
    collection: 'sources',
    data: { name: 'linked', content: linkContent(targets[0]!.id) },
    overrideAccess: true,
  })
  const plainSource = await payload.create({
    collection: 'plainSources',
    data: { name: 'plain', target: targets[1]!.id },
    overrideAccess: true,
  })
  const hooked = await payload.create({
    collection: 'hookedSources',
    data: { name: 'hooked', picked: targets[0]!.id },
    overrideAccess: true,
  })
  const hub = await payload.create({
    collection: 'hubs',
    data: { name: 'hub' },
    overrideAccess: true,
  })
  const member = await payload.create({
    collection: 'members',
    data: { hub: hub.id, name: 'member', note: 'note' },
    overrideAccess: true,
  })
  return { hooked, hub, linked, member, other, plainSource, source, targets }
}

test.suite(
  'fuse-populate field defaultPopulate',
  { config: './field-default-populate.config.ts' },
  () => {
    test('should select a field’s custom.defaultPopulate before the collection’s', async ({
      payload,
    }) => {
      const { other, source, targets } = await seed(payload)
      const guardsBefore = fuseStats.guards[guardReason] ?? 0

      const doc: any = await payload.findByID({
        id: source.id,
        collection: 'sources',
        depth: 1,
        overrideAccess: true,
      })
      const found: any = await payload.find({
        collection: 'sources',
        depth: 1,
        overrideAccess: true,
        where: { name: { equals: 'source' } },
      })

      for (const read of [doc, found.docs[0]]) {
        // no custom.defaultPopulate: the collection's defaultPopulate
        expect(read.plain).toStrictEqual({ id: targets[0]!.id, title: 'title 0' })
        expect(read.picked).toStrictEqual({ id: targets[1]!.id, slug: 'slug-1' })
        // `null` falls through to the collection's
        expect(read.nulled).toStrictEqual({ id: targets[1]!.id, title: 'title 1' })
        // polymorphic: the field's select for every related collection
        expect(read.poly).toStrictEqual([
          { relationTo: 'targets', value: { id: targets[0]!.id, slug: 'slug-0' } },
          { relationTo: 'others', value: { id: other.id, slug: 'other-slug' } },
        ])
      }
      if (isFused()) {
        expect((fuseStats.guards[guardReason] ?? 0) - guardsBefore).toBe(2)
      }
    })

    test('should let populate override a field’s custom.defaultPopulate', async ({ payload }) => {
      const { other, source, targets } = await seed(payload)
      const hitsBefore = total(fuseStats.populated)
      const diffsBefore = fuseStats.diffs

      // `populate` names both collections: the fused lane serves it
      const named: any = await payload.findByID({
        id: source.id,
        collection: 'sources',
        depth: 1,
        overrideAccess: true,
        populate: { others: { body: true }, targets: { body: true } },
      })
      expect(named.plain).toStrictEqual({ id: targets[0]!.id, body: 'body 0' })
      expect(named.picked).toStrictEqual({ id: targets[1]!.id, body: 'body 1' })
      expect(named.nulled).toStrictEqual({ id: targets[1]!.id, body: 'body 1' })
      expect(named.poly).toStrictEqual([
        { relationTo: 'targets', value: { id: targets[0]!.id, body: 'body 0' } },
        { relationTo: 'others', value: { id: other.id, body: 'other body' } },
      ])
      if (isFused()) {
        expect(total(fuseStats.populated) - hitsBefore).toBe(1)
        expect(fuseStats.diffs).toBe(diffsBefore)
      }

      // `populate` names only `targets`: `poly`'s `others` load selects the field's
      const partial: any = await payload.findByID({
        id: source.id,
        collection: 'sources',
        depth: 1,
        overrideAccess: true,
        populate: { targets: { body: true } },
      })
      expect(partial.picked).toStrictEqual({ id: targets[1]!.id, body: 'body 1' })
      expect(partial.poly).toStrictEqual([
        { relationTo: 'targets', value: { id: targets[0]!.id, body: 'body 0' } },
        { relationTo: 'others', value: { id: other.id, slug: 'other-slug' } },
      ])
    })

    test('should give the fast lane’s population the exact lane’s', async ({ payload }) => {
      const { source } = await seed(payload)
      const populatedBefore = total(fuseStats.populated)
      const diffsBefore = fuseStats.diffs

      // exact lane (guarded): `picked` selects its custom.defaultPopulate
      const exact: any = await payload.findByID({
        id: source.id,
        collection: 'sources',
        depth: 1,
        overrideAccess: true,
      })
      // fast lane: the same select through `populate`
      const fast: any = await payload.findByID({
        id: source.id,
        collection: 'sources',
        depth: 1,
        overrideAccess: true,
        populate: { others: { slug: true }, targets: { slug: true } },
      })
      expect(fast.picked).toStrictEqual(exact.picked)
      expect(fast.poly).toStrictEqual(exact.poly)
      if (isFused()) {
        expect(total(fuseStats.populated) - populatedBefore).toBe(1)
        expect(fuseStats.diffs).toBe(diffsBefore)
      }
    })

    test('should keep population without custom.defaultPopulate on the fast lane', async ({
      payload,
    }) => {
      const { plainSource, targets } = await seed(payload)
      const populatedBefore = total(fuseStats.populated)
      const guardsBefore = fuseStats.guards[guardReason] ?? 0
      const diffsBefore = fuseStats.diffs

      const doc: any = await payload.findByID({
        id: plainSource.id,
        collection: 'plainSources',
        depth: 1,
        overrideAccess: true,
      })
      const found: any = await payload.find({
        collection: 'plainSources',
        depth: 2,
        overrideAccess: true,
      })
      expect(doc.target).toStrictEqual({ id: targets[1]!.id, title: 'title 1' })
      expect(found.docs[0].target).toStrictEqual({ id: targets[1]!.id, title: 'title 1' })
      if (isFused()) {
        expect(total(fuseStats.populated) - populatedBefore).toBe(2)
        expect((fuseStats.guards[guardReason] ?? 0) - guardsBefore).toBe(0)
        expect(fuseStats.diffs).toBe(diffsBefore)
      }
    })

    test('should keep depth 0 reads of a collection with custom.defaultPopulate fused', async ({
      payload,
    }) => {
      const { source, targets } = await seed(payload)
      const hitsBefore = total(fuseStats.hits)
      const diffsBefore = fuseStats.diffs

      const doc: any = await payload.findByID({
        id: source.id,
        collection: 'sources',
        depth: 0,
        overrideAccess: true,
      })
      expect(doc.picked).toBe(targets[1]!.id)
      if (isFused()) {
        expect(total(fuseStats.hits) - hitsBefore).toBe(1)
        expect(fuseStats.diffs).toBe(diffsBefore)
      }
    })

    test('should select a rich text link doc field’s custom.defaultPopulate', async ({
      payload,
    }) => {
      const { linked, targets } = await seed(payload)

      const doc: any = await payload.findByID({
        id: linked.id,
        collection: 'sources',
        depth: 1,
        overrideAccess: true,
      })
      const link = doc.content.root.children[0].children[0]
      expect(link.type).toBe('link')
      expect(link.fields.doc.value).toStrictEqual({ id: targets[0]!.id, slug: 'slug-0' })
    })

    test('should select custom.defaultPopulate on the hooked read lane', async ({ payload }) => {
      const { hooked, targets } = await seed(payload)
      const diffsBefore = fuseStats.diffs

      const doc: any = await payload.findByID({
        id: hooked.id,
        collection: 'hookedSources',
        depth: 1,
        overrideAccess: true,
      })
      expect(doc.hooked).toBe(true)
      expect(doc.picked).toStrictEqual({ id: targets[0]!.id, slug: 'slug-0' })
      if (isFused()) {
        expect(fuseStats.diffs).toBe(diffsBefore)
      }
    })

    test('should select a join field’s custom.defaultPopulate', async ({ payload }) => {
      const { hub, member } = await seed(payload)

      const doc: any = await payload.findByID({
        id: hub.id,
        collection: 'hubs',
        depth: 1,
        overrideAccess: true,
      })
      expect(doc.members.docs).toStrictEqual([{ id: member.id, name: 'member' }])
    })
  },
)
