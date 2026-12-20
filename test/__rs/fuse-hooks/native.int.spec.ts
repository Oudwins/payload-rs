import type { Payload } from 'payload'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { test } from '../../__helpers/int/vitest.js'
import { nativeLog } from './native.config.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const goldenPath = path.join(dirname, 'native.golden.json')

/**
 * The hooked read lane's native `afterRead` (packages/engine-rs/FUSE_CONTRACT.md section 11):
 * population finds and direct finds of `media` (collection hooks, a `select` function and an
 * uncompiled read access, no field hooks) at a depth where nothing populates read their documents
 * after the `beforeRead` and `afterRead` field traversal natively. The user functions must run once
 * each, in upstream's order, with upstream's arguments, and every result must be upstream's: the
 * expected calls and results are `native.golden.json`, recorded with the TS engine
 * (`PAYLOAD_ENGINE=ts RECORD_GOLDEN=1`). With the Rust engine the spec also checks that the lane
 * served finds natively (`hits['find:hooked-native']`), and with `PAYLOAD_RS_FUSE=shadow` each of
 * them is compared with the JS traversal of the adapter's documents (`diffs`).
 */
const isRecording = process.env.RECORD_GOLDEN === '1'
const isNativeLane = () =>
  process.env.PAYLOAD_ENGINE !== 'ts' &&
  process.env.PAYLOAD_RS_FUSE !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_HOOKED !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE !== 'off'

const fileURL = (filename: string) => `/api/media/file/${encodeURIComponent(filename)}`

const seed = async (payload: Payload) => {
  const reader = await payload.create({
    collection: 'readers',
    data: { email: 'reader@payloadcms.com', name: 'reader', password: 'test' },
    overrideAccess: true,
  })
  const media: Record<string, any> = {}
  const create = async (filename: string, data: Record<string, unknown>) => {
    media[filename] = await payload.db.create({
      collection: 'media',
      data: {
        filename,
        filesize: 12,
        mimeType: 'text/plain',
        url: fileURL(filename),
        ...data,
      },
    })
    return media[filename]
  }
  // stored as Payload writes them: localized values per locale, legacy files without `original`
  await create('alpha.txt', {
    alt: { de: 'Alpha', en: 'alpha' },
    caption: 'alpha caption',
    meta: { credit: { en: 'alpha credit', fr: 'crédit alpha' }, size: 1 },
    secret: 'alpha secret',
    original: { filename: 'alpha-original.txt', filesize: 3, mimeType: 'text/plain' },
  })
  await create('beta two.txt', {
    alt: { en: '', fr: 'bêta' },
    caption: 'beta caption',
    tags: [
      { id: '6650a0000000000000000001', label: 'one', ref: media['alpha.txt'].id },
      { id: '6650a0000000000000000002', label: 'two' },
    ],
    related: media['alpha.txt'].id,
    owner: reader.id,
  })
  await create('gamma.txt', {
    caption: 'gamma caption',
    meta: { size: null },
    related: media['beta two.txt'].id,
  })
  const articles = []
  for (const [index, title] of ['first', 'second'].entries()) {
    articles.push(
      await payload.create({
        collection: 'articles',
        overrideAccess: true,
        data: {
          title: `${title} title`,
          caption: `${title} caption`,
          cover: media[index === 0 ? 'beta two.txt' : 'gamma.txt'].id,
          gallery: [media['alpha.txt'].id, media['gamma.txt'].id],
          sections: [{ image: media['beta two.txt'].id }, { image: media['alpha.txt'].id }],
        },
      }),
    )
  }
  return { articles, media, reader }
}

/** Ids, timestamps and generated values as stable labels. */
const normalize = (value: unknown, ids: Map<string, string>): unknown =>
  JSON.parse(
    JSON.stringify(value === undefined ? null : value, (key, item) => {
      if (typeof item === 'string' && ids.has(item)) {
        return `<${ids.get(item)}>`
      }
      if (typeof item === 'string' && /^[0-9a-f]{24}$/.test(item)) {
        return '<generated id>'
      }
      if (['createdAt', 'hash', 'salt', 'sessions', 'updatedAt'].includes(key)) {
        return `<${key}>`
      }
      return item
    }),
  )

const normalizeLog = (log: string[], ids: Map<string, string>) =>
  log.map((line) => {
    let out = line
    for (const [id, label] of ids) {
      out = out.split(id).join(`<${label}>`)
    }
    return out
      .replace(/"(createdAt|updatedAt)":"[^"]*"/g, '"$1":"<date>"')
      .replace(/[0-9a-f]{24}/g, '<generated id>')
  })

test.suite('fuse-hooks native afterRead', { config: './native.config.ts' }, () => {
  test.afterEach(() => {
    fs.rmSync(path.resolve(dirname, 'native-media'), { force: true, recursive: true })
  })

  test('should read hooked documents natively with upstream calls and results', async ({
    payload,
  }) => {
    const { articles, media, reader } = await seed(payload)
    const ids = new Map<string, string>()
    ids.set(String(reader.id), 'reader')
    for (const [filename, doc] of Object.entries(media)) {
      ids.set(String(doc.id), `media:${filename}`)
    }
    for (const article of articles) {
      ids.set(String(article.id), `article:${article.title}`)
    }
    const user = { ...reader, collection: 'readers' }
    const hitsBefore = fuseStats.hits['find:hooked-native'] ?? 0
    const diffsBefore = fuseStats.diffs

    const media0 = { collection: 'media' as const, overrideAccess: false, user }
    const runs: [string, () => Promise<unknown>][] = [
      [
        'articles depth 1 (media at their leaf depth)',
        () => payload.find({ collection: 'articles', depth: 1, overrideAccess: false, user }),
      ],
      [
        'articles depth 2 (media leaves under media)',
        () => payload.find({ collection: 'articles', depth: 2, overrideAccess: false, user }),
      ],
      [
        'articles depth 1 de, populate select',
        () =>
          payload.find({
            collection: 'articles',
            depth: 1,
            locale: 'de',
            overrideAccess: false,
            populate: { media: { alt: true, meta: { credit: true }, tags: true } },
            user,
          }),
      ],
      [
        'articles depth 1 fr, no fallback',
        () =>
          payload.find({
            collection: 'articles',
            depth: 1,
            fallbackLocale: false,
            locale: 'fr',
            overrideAccess: false,
            user,
          }),
      ],
      [
        'articles depth 1 locale all',
        () =>
          payload.find({
            collection: 'articles',
            depth: 1,
            locale: 'all',
            overrideAccess: false,
            user,
          }),
      ],
      ['media depth 0', () => payload.find({ ...media0, depth: 0 })],
      [
        'media depth 0 select, where, sort',
        () =>
          payload.find({
            ...media0,
            depth: 0,
            select: { alt: true, tags: { label: true } },
            sort: '-filename',
            where: { caption: { like: 'a' } },
          }),
      ],
      [
        'media depth 0 exclude select, showHiddenFields',
        () =>
          payload.find({
            ...media0,
            depth: 0,
            select: { caption: false },
            showHiddenFields: true,
          }),
      ],
      [
        'media depth 0 without a user (access false, disableErrors)',
        () =>
          payload.find({
            collection: 'media',
            depth: 0,
            disableErrors: true,
            overrideAccess: false,
          }),
      ],
      [
        'media depth 0 without a user throws',
        () =>
          payload
            .find({ collection: 'media', depth: 0, overrideAccess: false })
            .catch((error: Error) => `thrown ${error.name}: ${error.message}`),
      ],
      ['media depth 1 (populates: JS traversal)', () => payload.find({ ...media0, depth: 1 })],
      [
        'media overrideAccess depth 0',
        () => payload.find({ collection: 'media', depth: 0, overrideAccess: true }),
      ],
      [
        'media findByID depth 0',
        () => payload.findByID({ ...media0, id: media['beta two.txt'].id, depth: 0 }),
      ],
      ['media count', () => payload.count({ collection: 'media', overrideAccess: false, user })],
    ]

    // the seed's population batches are small: the lane takes them natively too
    const minIDs = process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS
    process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS = '0'
    const recorded: { log: string[]; name: string; result: unknown }[] = []
    try {
      for (const [name, run] of runs) {
        nativeLog.length = 0
        const result = await run()
        recorded.push({
          name,
          log: normalizeLog([...nativeLog], ids),
          result: normalize(result, ids),
        })
      }
    } finally {
      if (minIDs === undefined) {
        delete process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS
      } else {
        process.env.PAYLOAD_RS_FUSE_HOOKED_NATIVE_MIN_IDS = minIDs
      }
    }

    if (isRecording) {
      fs.writeFileSync(goldenPath, JSON.stringify(recorded, null, 2) + '\n')
    }
    const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'))
    for (const [index, entry] of recorded.entries()) {
      expect(entry, entry.name).toEqual(golden[index])
    }
    expect(recorded).toHaveLength(golden.length)

    if (isNativeLane()) {
      expect((fuseStats.hits['find:hooked-native'] ?? 0) - hitsBefore).toBeGreaterThanOrEqual(8)
      expect(fuseStats.diffs - diffsBefore).toBe(0)
    }
  })
})
