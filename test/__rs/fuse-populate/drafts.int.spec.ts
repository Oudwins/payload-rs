import type { Payload } from 'payload'

import { expect } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { test } from '../../__helpers/int/vitest.js'

/** Whether the fused lanes run in this process (the Rust engine with them on). */
const isFused = () => process.env.PAYLOAD_ENGINE !== 'ts' && process.env.PAYLOAD_RS_FUSE !== 'off'

const total = (counts: Record<string, number> | undefined) =>
  Object.values(counts ?? {}).reduce((sum, n) => sum + n, 0)

type Join = { docs: unknown[]; hasNextPage?: boolean }

/**
 * Upstream's draft reads (`find` / `findByID` with `draft` on a collection with drafts: db-mongodb
 * `queryDrafts` on the versions collection), joins of drafts collections read with `draft`, and
 * population of drafts, which the fused lanes reproduce (FUSE_CONTRACT.md sections 8 and 9). Run
 * with `PAYLOAD_RS_FUSE=shadow` (and `PAYLOAD_RS_FUSE_WRITES=shadow`) every read and write here is
 * also compared with the exact lane.
 */
const seed = async (payload: Payload) => {
  const writers = []
  for (let i = 0; i < 2; i++) {
    writers.push(
      await payload.create({
        collection: 'writers',
        data: { name: `writer ${i}` },
        overrideAccess: true,
      }),
    )
  }
  const notes = []
  for (let i = 0; i < 2; i++) {
    notes.push(
      await payload.create({
        collection: 'notes',
        data: { _status: 'published', text: `note ${i}` },
        overrideAccess: true,
      }),
    )
  }
  const articles = []
  for (let i = 0; i < 5; i++) {
    articles.push(
      await payload.create({
        collection: 'articles',
        data: {
          _status: 'published',
          meta: { summary: `summary ${i}` },
          note: notes[i % 2]!.id,
          rank: i,
          title: `article ${i}`,
          writer: writers[i < 4 ? 0 : 1]!.id,
        },
        overrideAccess: true,
      }),
    )
  }
  // newer drafts of two articles (the main documents keep the published values)
  for (const i of [0, 3]) {
    await payload.update({
      id: articles[i]!.id,
      collection: 'articles',
      data: { rank: 10 + i, title: `draft ${i}` },
      draft: true,
      overrideAccess: true,
    })
  }
  await payload.update({
    id: notes[1]!.id,
    collection: 'notes',
    data: { text: 'draft note' },
    draft: true,
    overrideAccess: true,
  })
  return { articles, notes, writers }
}

const titles = (docs: { title?: null | string }[]) => docs.map((doc) => doc.title)

test.suite('fuse-populate drafts', { config: './drafts.config.ts' }, () => {
  test('should find the latest drafts', async ({ payload }) => {
    await seed(payload)
    const hitsBefore = total(fuseStats.hits)

    const all = await payload.find({
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
      sort: 'title',
    })
    const paged = await payload.find({
      collection: 'articles',
      depth: 0,
      draft: true,
      limit: 2,
      overrideAccess: true,
      page: 2,
      sort: '-rank',
    })
    const filtered = await payload.find({
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
      where: { title: { like: 'draft' } },
    })
    const unpaginated = await payload.find({
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
      pagination: false,
    })
    const published = await payload.find({
      collection: 'articles',
      depth: 0,
      overrideAccess: true,
      sort: 'title',
    })

    expect(titles(all.docs)).toStrictEqual([
      'article 1',
      'article 2',
      'article 4',
      'draft 0',
      'draft 3',
    ])
    expect(all.totalDocs).toBe(5)
    expect(all.docs[3]!._status).toBe('draft')
    expect(titles(paged.docs)).toStrictEqual(['article 4', 'article 2'])
    expect(paged).toMatchObject({ hasNextPage: true, hasPrevPage: true, page: 2, totalPages: 3 })
    expect(titles(filtered.docs).sort()).toStrictEqual(['draft 0', 'draft 3'])
    expect(unpaginated.docs).toHaveLength(5)
    expect(titles(published.docs)).toContain('article 0')
    if (isFused()) {
      expect(total(fuseStats.hits) - hitsBefore).toBeGreaterThanOrEqual(5)
    }
  })

  test('should select fields of drafts', async ({ payload }) => {
    const { articles } = await seed(payload)

    const included = await payload.find({
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
      select: { meta: { summary: true }, title: true },
      sort: 'rank',
    })
    const excluded = await payload.find({
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
      select: { meta: false, writer: false },
      sort: 'rank',
    })
    const byID = await payload.findByID({
      id: articles[0]!.id,
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
      select: { title: true },
    })

    expect(included.docs[0]).toStrictEqual({
      id: articles[1]!.id,
      meta: { summary: 'summary 1' },
      title: 'article 1',
    })
    expect(Object.keys(excluded.docs[0]!)).not.toContain('meta')
    expect(byID).toStrictEqual({ id: articles[0]!.id, title: 'draft 0' })
  })

  test('should find a draft by id', async ({ payload }) => {
    const { articles } = await seed(payload)
    const hitsBefore = total(fuseStats.hits)

    const draft = await payload.findByID({
      id: articles[0]!.id,
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })
    const latestPublished = await payload.findByID({
      id: articles[1]!.id,
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })
    const main = await payload.findByID({
      id: articles[0]!.id,
      collection: 'articles',
      depth: 0,
      overrideAccess: true,
    })

    expect(draft).toMatchObject({
      _status: 'draft',
      id: articles[0]!.id,
      rank: 10,
      title: 'draft 0',
    })
    expect(latestPublished).toMatchObject({ _status: 'published', title: 'article 1' })
    expect(main).toMatchObject({ _status: 'published', title: 'article 0' })
    if (isFused()) {
      expect(total(fuseStats.hits) - hitsBefore).toBeGreaterThanOrEqual(3)
    }
  })

  test('should read drafts without overrideAccess', async ({ payload, restClient }) => {
    const { articles } = await seed(payload)
    const created = await payload.create({
      collection: 'users',
      data: { email: 'drafts@reads.test', password: 'secret' },
      overrideAccess: true,
    })
    const user = { ...created, collection: 'users' }
    const hitsBefore = total(fuseStats.hits)

    // past guard sampling's first calls of the access functions
    const byID = []
    const found = []
    for (let i = 0; i < 40; i++) {
      byID.push(
        await payload.findByID({
          id: articles[i % 2 === 0 ? 0 : 1]!.id,
          collection: 'articles',
          depth: 0,
          draft: true,
          overrideAccess: false,
          user,
        }),
      )
      found.push(
        await payload.find({
          collection: 'articles',
          depth: 0,
          draft: true,
          overrideAccess: false,
          user,
          where: i % 2 === 0 ? { id: { in: [articles[0]!.id, articles[3]!.id] } } : undefined,
        }),
      )
    }
    const anonymous = await restClient.GET(`/articles/${String(articles[0]!.id)}?draft=true`)

    expect(byID[0]).toMatchObject({ _status: 'draft', rank: 10, title: 'draft 0' })
    expect(byID[1]).toMatchObject({ _status: 'published', title: 'article 1' })
    expect(byID.at(-2)).toStrictEqual(byID[0])
    expect(titles(found[0]!.docs).sort()).toStrictEqual(['draft 0', 'draft 3'])
    expect(found[1]!.totalDocs).toBe(5)
    expect(found.at(-2)).toStrictEqual(found[0])
    expect(anonymous.status).toBe(403)
    if (isFused()) {
      expect(total(fuseStats.hits) - hitsBefore).toBeGreaterThanOrEqual(40)
    }
  })

  test('should read the document by id when it has no versions', async ({ payload }) => {
    const { articles } = await seed(payload)

    await payload.db.deleteVersions({
      collection: 'articles',
      where: { parent: { equals: articles[2]!.id } },
    })
    const doc = await payload.findByID({
      id: articles[2]!.id,
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })
    const docs = await payload.find({
      collection: 'articles',
      depth: 0,
      draft: true,
      overrideAccess: true,
    })

    expect(doc).toMatchObject({ id: articles[2]!.id, title: 'article 2' })
    expect(docs.totalDocs).toBe(4)
  })

  test('should populate drafts and joins of drafts', async ({ payload }) => {
    const { articles, notes, writers } = await seed(payload)
    const populatedBefore = fuseStats.populated.find ?? 0

    const writerDocs = await payload.find({
      collection: 'writers',
      depth: 1,
      draft: true,
      overrideAccess: true,
      sort: 'name',
    })
    const articleDocs = await payload.find({
      collection: 'articles',
      depth: 2,
      draft: true,
      overrideAccess: true,
      sort: 'rank',
    })
    const writer = await payload.findByID({
      id: writers[0]!.id,
      collection: 'writers',
      depth: 2,
      draft: true,
      overrideAccess: true,
    })

    const joined = writerDocs.docs[0]!.articles as Join
    expect(joined.hasNextPage).toBe(true)
    expect(joined.docs).toHaveLength(3)
    const joinedTitles = titles(joined.docs as { title: string }[])
    for (const title of joinedTitles) {
      expect(['article 1', 'article 2', 'draft 0', 'draft 3']).toContain(title)
    }
    expect(articleDocs.docs[0]!.note).toMatchObject({ id: notes[1]!.id, text: 'draft note' })
    expect(articleDocs.docs[0]!.writer).toMatchObject({ id: writers[0]!.id, name: 'writer 0' })
    // the join's documents populate at depth 2, their relationships stay ids
    expect(((writer.articles as Join).docs[0] as { writer: unknown }).writer).toBe(writers[0]!.id)
    expect(articles).toHaveLength(5)
    if (isFused()) {
      expect((fuseStats.populated.find ?? 0) - populatedBefore).toBeGreaterThanOrEqual(2)
    }
  })

  test('should join drafts in a draft read', async ({ payload }) => {
    const { notes } = await seed(payload)

    const noteDocs = await payload.find({
      collection: 'notes',
      depth: 0,
      draft: true,
      overrideAccess: true,
      sort: 'text',
    })
    const note = await payload.findByID({
      id: notes[1]!.id,
      collection: 'notes',
      depth: 1,
      draft: true,
      overrideAccess: true,
    })

    expect(titles(noteDocs.docs as never)).toHaveLength(2)
    expect(noteDocs.docs.map((doc) => doc.text)).toStrictEqual(['draft note', 'note 0'])
    expect((noteDocs.docs[0]!.articles as Join).docs).toHaveLength(2)
    expect(note.text).toBe('draft note')
    expect(titles((note.articles as Join).docs as { title: string }[]).sort()).toStrictEqual([
      'article 1',
      'draft 3',
    ])
  })

  test('should save drafts whose results populate joins of drafts', async ({ payload }) => {
    const { articles, writers } = await seed(payload)

    const created = await payload.create({
      collection: 'articles',
      data: { title: 'fresh draft', writer: writers[1]!.id },
      depth: 2,
      draft: true,
      overrideAccess: true,
    })
    const updated = await payload.update({
      id: articles[4]!.id,
      collection: 'articles',
      data: { title: 'draft 4' },
      depth: 2,
      draft: true,
      overrideAccess: true,
    })

    expect(created).toMatchObject({ _status: 'draft', title: 'fresh draft' })
    // the joins of the populated writers hold the latest versions' parents (ids at depth 2)
    expect((created.writer as { articles: Join }).articles.docs).toContain(created.id)
    expect(updated).toMatchObject({ _status: 'draft', title: 'draft 4' })
    expect((updated.writer as { articles: Join }).articles.docs).toContain(articles[4]!.id)
  })
})
