import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'path'
import { expect } from 'vitest'

import { test } from '../../__helpers/int/vitest.js'

/**
 * Upload collection writes on the fused lane: updates without a file are fused (their file steps
 * change nothing), every other upload write runs on the exact lane. Run with
 * `PAYLOAD_RS_FUSE_WRITES=shadow` every fused update also runs on the exact lane and is compared;
 * the last test checks that the lane served them and found no difference.
 */
type FuseWriteStats = {
  bails: Record<string, number>
  diffs: number
  guards: Record<string, number>
  hits: Record<string, number>
  ineligible: Record<string, number>
}

const fuseWriteStats = (): FuseWriteStats | undefined =>
  Reflect.get(globalThis, Symbol.for('@payloadcms/engine-rs/fuse-write-stats'))

const isLaneOn = () =>
  process.env.PAYLOAD_RS_FUSE_WRITES !== 'off' && process.env.PAYLOAD_ENGINE !== 'ts'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const staticDir = path.resolve(dirname, 'media')

const textFile = (name: string) => {
  const data = Buffer.from(`file ${name}\n`)
  return { name, data, mimetype: 'text/plain', size: data.length }
}

test.suite('fuse-writes upload collections', { config: './uploads.config.ts' }, () => {
  test.afterEach(() => {
    fs.rmSync(staticDir, { force: true, recursive: true })
  })

  test('should update the metadata of an upload without touching its file', async ({ payload }) => {
    const doc = await payload.create({
      collection: 'media',
      data: { alt: 'first' },
      file: textFile('fused meta.txt'),
      overrideAccess: true,
    })
    const filesBefore = fs.readdirSync(staticDir).sort()
    const contents = fs.readFileSync(path.join(staticDir, doc.filename!), 'utf8')
    const hitsBefore = fuseWriteStats()?.hits.updateByID ?? 0

    for (let i = 0; i < 5; i++) {
      const updated = await payload.update({
        id: doc.id,
        collection: 'media',
        data: { alt: `alt ${i}` },
        overrideAccess: true,
      })

      expect(updated).toMatchObject({
        alt: `alt ${i}`,
        filename: doc.filename,
        mimeType: 'text/plain',
        url: doc.url,
      })
    }

    expect(fs.readFileSync(path.join(staticDir, doc.filename!), 'utf8')).toBe(contents)
    expect(fs.readdirSync(staticDir).sort()).toEqual(filesBefore)

    if (isLaneOn()) {
      expect(fuseWriteStats()?.hits.updateByID ?? 0).toBeGreaterThan(hitsBefore)
    }
  })

  test('should keep an external url and regenerate a missing one', async ({ payload }) => {
    const doc = await payload.create({
      collection: 'media',
      data: { alt: 'x' },
      file: textFile('external.txt'),
      overrideAccess: true,
    })

    await payload.db.updateOne({
      id: doc.id,
      collection: 'media',
      data: { url: 'https://cdn.example.com/external.txt' },
      returning: false,
    })

    const external = await payload.update({
      id: doc.id,
      collection: 'media',
      data: { alt: 'external' },
      overrideAccess: true,
    })

    expect(external.url).toBe('https://cdn.example.com/external.txt')

    await payload.db.updateOne({
      id: doc.id,
      collection: 'media',
      data: { url: null },
      returning: false,
    })

    const regenerated = await payload.update({
      id: doc.id,
      collection: 'media',
      data: { alt: 'regenerated' },
      overrideAccess: true,
    })

    expect(regenerated.url).toBe(doc.url)
  })

  test('should reject a stored filename the validator refuses', async ({ payload }) => {
    const doc = await payload.create({
      collection: 'media',
      data: { alt: 'x' },
      file: textFile('valid.txt'),
      overrideAccess: true,
    })

    await payload.db.updateOne({
      id: doc.id,
      collection: 'media',
      data: { filename: '../escaped.txt' },
      returning: false,
    })

    await expect(
      payload.update({
        id: doc.id,
        collection: 'media',
        data: { alt: 'y' },
        overrideAccess: true,
      }),
    ).rejects.toThrow('The following field is invalid')
  })

  test('should keep writes that touch the file on the exact lane', async ({ payload }) => {
    const ineligibleBefore = { ...fuseWriteStats()?.ineligible }
    const guardsBefore = { ...fuseWriteStats()?.guards }
    const doc = await payload.create({
      collection: 'media',
      data: { alt: 'x' },
      file: textFile('exact.txt'),
      overrideAccess: true,
    })

    const focused = await payload.update({
      id: doc.id,
      collection: 'media',
      data: { focalX: 10, focalY: 20 },
      overrideAccess: true,
    })

    expect(focused).toMatchObject({ focalX: 10, focalY: 20 })

    const replaced = await payload.update({
      id: doc.id,
      collection: 'media',
      data: { alt: 'replaced' },
      file: textFile('replacement.txt'),
      overrideAccess: true,
    })

    expect(replaced.filename).not.toBe(doc.filename)

    const viaAccess = await payload.update({
      id: doc.id,
      collection: 'media',
      data: { alt: 'access' },
      overrideAccess: false,
    })

    expect(viaAccess.alt).toBe('access')

    await payload.delete({ id: doc.id, collection: 'media', overrideAccess: true })

    expect(fs.existsSync(path.join(staticDir, replaced.filename!))).toBe(false)

    if (isLaneOn()) {
      const stats = fuseWriteStats()
      const grew = (
        now: Record<string, number> | undefined,
        before: Record<string, number>,
        key: string,
      ) => (now?.[key] ?? 0) - (before[key] ?? 0)

      expect(grew(stats?.guards, guardsBefore, 'file')).toBeGreaterThanOrEqual(2)
      expect(grew(stats?.guards, guardsBefore, 'upload:data')).toBe(1)
      expect(grew(stats?.guards, guardsBefore, 'upload:access')).toBe(1)
      expect(grew(stats?.ineligible, ineligibleBefore, 'upload:delete')).toBe(1)
    }
  })

  test('should have served upload updates without lane differences', () => {
    if (!isLaneOn()) {
      return
    }
    const stats = fuseWriteStats()

    expect(stats?.hits.updateByID, JSON.stringify(stats)).toBeGreaterThan(0)
    expect(stats?.diffs).toBe(0)
  })
})
