import type { Payload } from 'payload'

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'path'
import { expect } from 'vitest'

import { test } from '../../__helpers/int/vitest.js'

/**
 * Reads of upload collections on the fused lanes (FUSE_CONTRACT.md section 2): find / findByID
 * and population run the collection's own `beforeRead` hook (a legacy local file gets its
 * `original`) and the URL `afterRead` hooks (the file, its original, its image sizes, the admin
 * thumbnail). Run with `PAYLOAD_RS_FUSE=shadow` every read is also compared with the exact lane;
 * the last test checks that the lane served them and found no difference.
 */
type FuseStats = {
  diffs: number
  hits: Record<string, number>
  ineligible: Record<string, number>
}

const fuseStats = (): FuseStats | undefined =>
  Reflect.get(globalThis, Symbol.for('@payloadcms/engine-rs/fuse-stats'))

const isLaneOn = () => process.env.PAYLOAD_RS_FUSE !== 'off' && process.env.PAYLOAD_ENGINE !== 'ts'

const dirname = path.dirname(fileURLToPath(import.meta.url))

const fileURL = (slug: string, filename: string) =>
  `/api/${slug}/file/${encodeURIComponent(filename)}`

const textFile = (name: string) => {
  const data = Buffer.from(`file ${name}\n`)
  return { name, data, mimetype: 'text/plain', size: data.length }
}

/** A stored upload as Payload wrote it before originals were kept. */
const legacyDoc = (filename: string, extra: Record<string, unknown> = {}) => ({
  alt: filename,
  filename,
  filesize: 12,
  mimeType: 'text/plain',
  url: fileURL('media', filename),
  ...extra,
})

const seedLegacy = async (payload: Payload) => {
  const docs = [
    legacyDoc('legacy one.txt', { height: 6, width: 5 }),
    legacyDoc('legacy+two (2).txt'),
    legacyDoc('external.txt', { url: 'https://cdn.example.com/external.txt' }),
    legacyDoc('moved.txt', { url: fileURL('media', 'elsewhere.txt') }),
    legacyDoc('nested/../escape.txt'),
    legacyDoc('no-size.txt', { filesize: null }),
    legacyDoc('nulls.txt', { original: { filename: null, url: null } }),
    legacyDoc('kept.txt', {
      original: { filename: 'kept-original.txt', filesize: 3, mimeType: 'text/plain' },
    }),
  ]
  const created = []
  for (const data of docs) {
    created.push(await payload.db.create({ collection: 'media', data }))
  }
  return created
}

test.suite('fuse-populate upload collections', { config: './uploads.config.ts' }, () => {
  test.afterEach(() => {
    for (const dir of ['media', 'images']) {
      fs.rmSync(path.resolve(dirname, dir), { force: true, recursive: true })
    }
  })

  test('should add the original of a legacy local file on find', async ({ payload }) => {
    await seedLegacy(payload)

    const { docs } = await payload.find({
      collection: 'media',
      limit: 0,
      overrideAccess: true,
      sort: 'createdAt',
    })
    const byName = Object.fromEntries(docs.map((doc) => [doc.filename, doc]))

    expect(byName['legacy one.txt']!.original).toEqual({
      filename: 'legacy one.txt',
      filesize: 12,
      height: 6,
      mimeType: 'text/plain',
      url: fileURL('media', 'legacy one.txt'),
      width: 5,
    })
    expect(byName['legacy+two (2).txt']!.original?.url).toBe(fileURL('media', 'legacy+two (2).txt'))
    expect(byName['nulls.txt']!.original?.filename).toBe('nulls.txt')
    expect(byName['kept.txt']!.original?.filename).toBe('kept-original.txt')
    for (const name of ['external.txt', 'moved.txt', 'nested/../escape.txt', 'no-size.txt']) {
      expect(byName[name]!.original?.filename ?? null, name).toBeNull()
    }
    expect(byName['external.txt']!.url).toBe('https://cdn.example.com/external.txt')
    expect(byName['legacy one.txt']!.url).toBe(fileURL('media', 'legacy one.txt'))
    expect(byName['legacy one.txt']!.thumbnailURL).toBeNull()
  })

  test('should add the original on findByID and keep it off the stored document', async ({
    payload,
  }) => {
    const [legacy] = await seedLegacy(payload)

    const found = await payload.findByID({
      id: legacy!.id,
      collection: 'media',
      overrideAccess: true,
    })

    expect(found.original?.filename).toBe('legacy one.txt')

    const stored = await payload.db.findOne({
      collection: 'media',
      where: { id: { equals: legacy!.id } },
    })

    expect(stored?.original?.filename ?? null).toBeNull()

    const counted = await payload.count({ collection: 'media', overrideAccess: true })

    expect(counted.totalDocs).toBe(8)
  })

  test('should read uploads created with a file', async ({ payload }) => {
    const created = await payload.create({
      collection: 'media',
      data: { alt: 'with file' },
      file: textFile('with file.txt'),
      overrideAccess: true,
    })

    const { docs } = await payload.find({ collection: 'media', overrideAccess: true })

    expect(docs).toHaveLength(1)
    expect(docs[0]).toMatchObject({
      filename: created.filename,
      original: { filename: created.original?.filename, url: created.original?.url },
      url: created.url,
    })

    const found = await payload.findByID({
      id: created.id,
      collection: 'media',
      overrideAccess: false,
    })

    expect(found).toEqual(docs[0])
  })

  test('should run the upload hooks in population', async ({ payload }) => {
    const [legacy, second, external] = await seedLegacy(payload)
    const image = await payload.db.create({
      collection: 'images',
      data: {
        alt: 'image',
        filename: 'image.png',
        filesize: 100,
        mimeType: 'image/png',
        url: fileURL('images', 'image.png'),
        variants: {
          medium: { filename: 'image-20x20.png', mimeType: 'image/png', url: null },
          small: { filename: 'image-10x10.png', mimeType: 'image/png', url: null },
        },
      },
    })
    await payload.create({
      collection: 'posts',
      data: {
        gallery: [second!.id, external!.id],
        image: image.id,
        media: legacy!.id,
        title: 'post',
      },
      overrideAccess: true,
    })

    const { docs } = await payload.find({ collection: 'posts', depth: 1, overrideAccess: true })
    const post = docs[0]!

    expect(post.media).toMatchObject({ original: { filename: 'legacy one.txt' } })
    expect(post.gallery).toMatchObject([
      { original: { filename: 'legacy+two (2).txt' } },
      { url: 'https://cdn.example.com/external.txt' },
    ])
    expect(post.image).toMatchObject({
      original: { filename: 'image.png' },
      thumbnailURL: fileURL('images', 'image-10x10.png'),
      variants: {
        medium: { url: fileURL('images', 'image-20x20.png') },
        small: { url: fileURL('images', 'image-10x10.png') },
      },
    })

    const restricted = await payload.find({ collection: 'posts', depth: 1, overrideAccess: false })

    expect(restricted.docs).toEqual(docs)
  })

  test('should keep external image size and thumbnail urls', async ({ payload }) => {
    await payload.db.create({
      collection: 'images',
      data: {
        alt: 'cdn',
        filename: 'cdn.png',
        filesize: 100,
        mimeType: 'image/png',
        url: fileURL('images', 'cdn.png'),
        variants: {
          small: { filename: 'cdn-small.png', url: 'https://cdn.example.com/cdn-small.png' },
        },
      },
    })
    await payload.db.create({
      collection: 'images',
      data: { alt: 'no sizes', filename: 'plain.png', mimeType: 'image/png', url: null },
    })

    const { docs } = await payload.find({
      collection: 'images',
      overrideAccess: true,
      sort: 'createdAt',
    })

    expect(docs[0]).toMatchObject({
      thumbnailURL: 'https://cdn.example.com/cdn-small.png',
      variants: { small: { url: 'https://cdn.example.com/cdn-small.png' } },
    })
    expect(docs[0]!.variants?.medium?.url ?? null).toBeNull()
    expect(docs[1]).toMatchObject({ thumbnailURL: null, url: fileURL('images', 'plain.png') })
  })

  test('should have served upload reads without lane differences', () => {
    if (!isLaneOn()) {
      return
    }
    const stats = fuseStats()

    expect(stats?.hits.find, JSON.stringify(stats)).toBeGreaterThan(0)
    expect(stats?.hits.findByID, JSON.stringify(stats)).toBeGreaterThan(0)
    expect(stats?.diffs).toBe(0)
  })
})
