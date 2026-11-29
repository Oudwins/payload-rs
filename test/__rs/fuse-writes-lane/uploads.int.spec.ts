import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'path'
import { expect } from 'vitest'

import { test } from '../../__helpers/int/vitest.js'

/**
 * Upload collection writes on the fused lane: updates without a file are fused (their file steps
 * change nothing), creates stage their file between the Rust prepare and the statements, deletes
 * clean their files up after the commit; updates touching the file run on the exact lane. Run
 * with `PAYLOAD_RS_FUSE_WRITES=shadow` every fused write also runs on the exact lane and is
 * compared (results, database state, staged files, stored files); the last test checks that the
 * lane served them and found no difference.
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
const unversionedDir = path.resolve(dirname, 'unversioned')

const textFile = (name: string) => {
  const data = Buffer.from(`file ${name}\n`)
  return { name, data, mimetype: 'text/plain', size: data.length }
}

const grew = (
  now: Record<string, number> | undefined,
  before: Record<string, number>,
  key: string,
) => (now?.[key] ?? 0) - (before[key] ?? 0)

const stored = (dir = staticDir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])

test.suite('fuse-writes upload collections', { config: './uploads.config.ts' }, () => {
  test.afterEach(() => {
    fs.rmSync(staticDir, { force: true, recursive: true })
    fs.rmSync(unversionedDir, { force: true, recursive: true })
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

  test('should keep updates that touch the file on the exact lane', async ({ payload }) => {
    const guardsBefore = { ...fuseWriteStats()?.guards }
    const hitsBefore = { ...fuseWriteStats()?.hits }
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

      expect(grew(stats?.guards, guardsBefore, 'file')).toBe(1)
      expect(grew(stats?.guards, guardsBefore, 'upload:data')).toBe(1)
      expect(grew(stats?.guards, guardsBefore, 'upload:access')).toBe(1)
      expect(grew(stats?.hits, hitsBefore, 'create')).toBe(1)
      expect(grew(stats?.hits, hitsBefore, 'deleteByID')).toBe(1)
    }
  })

  test('should create an upload and write its file', async ({ payload }) => {
    const hitsBefore = { ...fuseWriteStats()?.hits }
    const file = textFile('created file.txt')
    const doc = await payload.create({
      collection: 'media',
      data: { alt: 'created' },
      file,
      overrideAccess: true,
    })

    expect(doc).toMatchObject({
      alt: 'created',
      filesize: file.size,
      mimeType: 'text/plain',
      original: { filename: doc.filename, filesize: file.size, mimeType: 'text/plain' },
    })
    expect(doc.url).toContain(encodeURIComponent(doc.filename!))
    expect(stored()).toEqual([doc.filename])
    expect(fs.readFileSync(path.join(staticDir, doc.filename!))).toEqual(file.data)

    const found = await payload.findByID({ id: doc.id, collection: 'media', overrideAccess: true })

    expect(found).toEqual(doc)

    if (isLaneOn()) {
      expect(grew(fuseWriteStats()?.hits, hitsBefore, 'create')).toBe(1)
    }
  })

  test('should give a second upload of the same name its own file', async ({ payload }) => {
    const first = await payload.create({
      collection: 'media',
      data: { alt: 'first' },
      file: textFile('same.txt'),
      overrideAccess: true,
    })
    const secondFile = { ...textFile('same.txt'), data: Buffer.from('second\n'), size: 7 }
    const second = await payload.create({
      collection: 'media',
      data: { alt: 'second' },
      file: secondFile,
      overrideAccess: true,
    })

    expect(second.filename).not.toBe(first.filename)
    expect(stored()).toEqual([first.filename, second.filename].sort())
    expect(fs.readFileSync(path.join(staticDir, second.filename!))).toEqual(secondFile.data)
  })

  test('should strip generated identity from a create without overrideAccess', async ({
    payload,
  }) => {
    const doc = await payload.create({
      collection: 'media',
      data: { _objectKey: 'forged', alt: 'access', original: { filename: 'forged.txt' } },
      file: textFile('access.txt'),
      overrideAccess: false,
    })

    expect(doc.original?.filename).toBe(doc.filename)
    expect(doc.original?._objectKey ?? null).toBeNull()
    expect(stored()).toEqual([doc.filename])
  })

  test('should create an upload over REST', async ({ restClient }) => {
    const hitsBefore = { ...fuseWriteStats()?.hits }
    const guardsBefore = { ...fuseWriteStats()?.guards }
    const form = new FormData()
    form.append(
      'file',
      new Blob([Buffer.from('rest upload\n')], { type: 'text/plain' }),
      'rest.txt',
    )
    form.append('_payload', JSON.stringify({ alt: 'rest upload' }))

    const response = await restClient.POST('/media', { body: form })
    const { doc } = await response.json()

    expect(response.status).toBe(201)
    expect(doc).toMatchObject({ alt: 'rest upload', mimeType: 'text/plain' })
    expect(stored()).toEqual([doc.filename])
    expect(fs.readFileSync(path.join(staticDir, doc.filename), 'utf8')).toBe('rest upload\n')

    if (isLaneOn()) {
      // the call is fused unless guard sampling verifies its compiled create access
      const stats = fuseWriteStats()

      expect(
        grew(stats?.hits, hitsBefore, 'create') +
          grew(stats?.guards, guardsBefore, 'access:verify'),
        JSON.stringify(stats),
      ).toBe(1)
    }
  })

  test("should throw upstream's error for a create without its file", async ({ payload }) => {
    await expect(
      payload.create({ collection: 'media', data: { alt: 'no file' }, overrideAccess: true }),
    ).rejects.toThrow('No files were uploaded.')

    expect(stored()).toEqual([])
    expect((await payload.count({ collection: 'media' })).totalDocs).toBe(0)
  })

  test('should delete an upload and then its file', async ({ payload }) => {
    const hitsBefore = { ...fuseWriteStats()?.hits }
    const kept = await payload.create({
      collection: 'media',
      data: { alt: 'kept' },
      file: textFile('kept.txt'),
      overrideAccess: true,
    })
    const doc = await payload.create({
      collection: 'media',
      data: { alt: 'deleted' },
      file: textFile('deleted.txt'),
      overrideAccess: true,
    })

    const deleted = await payload.delete({ id: doc.id, collection: 'media', overrideAccess: true })

    expect(deleted).toMatchObject({ id: doc.id, filename: doc.filename })
    expect(stored()).toEqual([kept.filename])
    expect((await payload.count({ collection: 'media' })).totalDocs).toBe(1)

    if (isLaneOn()) {
      expect(grew(fuseWriteStats()?.hits, hitsBefore, 'deleteByID')).toBe(1)
    }
  })

  test("should keep a deleted upload's file another document references", async ({ payload }) => {
    const doc = await payload.create({
      collection: 'media',
      data: { alt: 'shared' },
      file: textFile('shared.txt'),
      overrideAccess: true,
    })
    // another document whose original is the same stored file
    await payload.db.create({
      collection: 'media',
      data: {
        alt: 'copy',
        filename: 'copy.txt',
        mimeType: 'text/plain',
        original: doc.original,
        url: '/api/media/file/copy.txt',
      },
    })

    await payload.delete({ id: doc.id, collection: 'media', overrideAccess: true })

    expect(stored()).toEqual([doc.filename])
  })

  test("should delete legacy uploads in upstream's order", async ({ payload }) => {
    const bailsBefore = { ...fuseWriteStats()?.bails }
    for (const dir of [staticDir, unversionedDir]) {
      fs.mkdirSync(dir, { recursive: true })
      for (const name of ['legacy.txt', 'unmanaged.txt']) {
        fs.writeFileSync(path.join(dir, name), `${name}\n`)
      }
    }
    const legacy = await payload.db.create({
      collection: 'media',
      data: {
        alt: 'legacy',
        filename: 'legacy.txt',
        filesize: 11,
        mimeType: 'text/plain',
        url: '/api/media/file/legacy.txt',
      },
    })
    const unmanaged = await payload.db.create({
      collection: 'media',
      data: {
        alt: 'unmanaged',
        filename: 'unmanaged.txt',
        mimeType: 'text/plain',
        url: 'https://cdn.example.com/unmanaged.txt',
      },
    })

    // a legacy local file is a stored file: removed after the commit
    await payload.delete({ id: legacy.id, collection: 'media', overrideAccess: true })

    expect(stored()).toEqual(['unmanaged.txt'])

    // an unmanaged file of a collection with versions stays
    await payload.delete({ id: unmanaged.id, collection: 'media', overrideAccess: true })

    expect(stored()).toEqual(['unmanaged.txt'])

    // without versions `deleteAssociatedFiles` removes it before the delete: the exact lane
    const unversioned = await payload.db.create({
      collection: 'unversioned',
      data: {
        alt: 'unmanaged',
        filename: 'unmanaged.txt',
        mimeType: 'text/plain',
        url: 'https://cdn.example.com/unmanaged.txt',
      },
    })
    const unversionedLegacy = await payload.db.create({
      collection: 'unversioned',
      data: {
        alt: 'legacy',
        filename: 'legacy.txt',
        filesize: 11,
        mimeType: 'text/plain',
        url: '/api/unversioned/file/legacy.txt',
      },
    })

    await payload.delete({ id: unversioned.id, collection: 'unversioned', overrideAccess: true })

    expect(stored(unversionedDir)).toEqual(['legacy.txt'])

    await payload.delete({
      id: unversionedLegacy.id,
      collection: 'unversioned',
      overrideAccess: true,
    })

    expect(stored(unversionedDir)).toEqual([])

    if (isLaneOn() && process.env.PAYLOAD_RS_FUSE_WRITES !== 'shadow') {
      expect(grew(fuseWriteStats()?.bails, bailsBefore, 'upload:delete:files')).toBe(1)
    }
  })

  test('should delete an upload with versions and the files of its versions', async ({
    payload,
  }) => {
    const doc = await payload.create({
      collection: 'media',
      data: { alt: 'versioned' },
      file: textFile('versioned.txt'),
      overrideAccess: true,
    })
    await payload.update({
      id: doc.id,
      collection: 'media',
      data: { alt: 'replaced' },
      file: textFile('replacement.txt'),
      overrideAccess: true,
    })

    expect(stored().length).toBeGreaterThan(1)

    await payload.delete({ id: doc.id, collection: 'media', overrideAccess: true })

    expect(stored()).toEqual([])
  })

  test('should have served upload updates without lane differences', () => {
    if (!isLaneOn()) {
      return
    }
    const stats = fuseWriteStats()

    expect(stats?.hits.updateByID, JSON.stringify(stats)).toBeGreaterThan(0)
    expect(stats?.hits.create, JSON.stringify(stats)).toBeGreaterThan(0)
    expect(stats?.hits.deleteByID, JSON.stringify(stats)).toBeGreaterThan(0)
    expect(stats?.diffs).toBe(0)
  })
})
