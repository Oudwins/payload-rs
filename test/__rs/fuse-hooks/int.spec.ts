import type { Payload } from 'payload'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { test } from '../../__helpers/int/vitest.js'
import { hookLog } from './config.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const goldenPath = path.join(dirname, 'golden.json')

/**
 * The hooked read lane (packages/engine-rs/FUSE_CONTRACT.md section 11): every read of a
 * collection with user hooks must call the hooks in upstream's order, with upstream's arguments,
 * and return upstream's result. The expected calls and results are `golden.json`, recorded with
 * the TS engine (`PAYLOAD_ENGINE=ts RECORD_GOLDEN=1`); with the Rust engine the spec also checks
 * that the hooked lane served the reads (`hits`), and with `PAYLOAD_RS_FUSE=shadow` every native
 * read is compared with the adapter's.
 */
const isRecording = process.env.RECORD_GOLDEN === '1'
const isHookedLane = () =>
  process.env.PAYLOAD_ENGINE !== 'ts' &&
  process.env.PAYLOAD_RS_FUSE !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_HOOKED !== 'off'

const seed = async (payload: Payload) => {
  const authors = []
  for (const name of ['ada', 'grace']) {
    authors.push(
      await payload.create({
        collection: 'authors',
        overrideAccess: true,
        data: { name, bio: `${name} bio` },
      }),
    )
  }
  const notes = []
  for (const [index, title] of ['first', 'second', 'third'].entries()) {
    notes.push(
      await payload.create({
        collection: 'notes',
        overrideAccess: true,
        data: {
          title,
          body: `${title} body`,
          ...(index === 2 ? {} : { views: index }),
          hiddenNote: 'hidden',
          restricted: `${title} restricted`,
          plain: 'plain',
          author: authors[index % 2]!.id,
          meta: { summary: `${title} summary`, score: index },
          rows: index === 1 ? [] : [{ cell: `${title} a` }, { cell: `${title} b`, extra: 'x' }],
          layout: [{ blockType: 'quote', text: `${title} quote` }],
          details: { note: `${title} note` },
          flat: `${title} flat`,
          inRow: `${title} row`,
        },
      }),
    )
  }
  await payload.create({ collection: 'plainNotes', overrideAccess: true, data: { title: 'p' } })
  await payload.create({
    collection: 'members',
    overrideAccess: true,
    data: { email: 'member@payloadcms.com', password: 'test', nick: 'mem' },
  })
  return { authors, notes }
}

/** Ids, timestamps and generated values as stable labels. */
const normalize = (value: unknown, ids: Map<string, string>): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, item) => {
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

test.suite('fuse-hooks', { config: './config.ts' }, () => {
  test('should call read hooks in upstream order with upstream arguments', async ({ payload }) => {
    const { authors, notes } = await seed(payload)
    const ids = new Map<string, string>()
    for (const author of authors) {
      ids.set(String(author.id), `author:${author.name}`)
    }
    for (const note of notes) {
      ids.set(String(note.id), `note:${note.title}`)
    }
    const hitsBefore = Object.entries(fuseStats.hits)
      .filter(([op]) => op.endsWith(':hooked'))
      .reduce((sum, [, n]) => sum + n, 0)

    const runs: [string, () => Promise<unknown>][] = [
      ['find depth 0', () => payload.find({ collection: 'notes', depth: 0, overrideAccess: true })],
      [
        'find depth 1 sorted',
        () => payload.find({ collection: 'notes', depth: 1, overrideAccess: true, sort: 'title' }),
      ],
      [
        'find where + limit',
        () =>
          payload.find({
            collection: 'notes',
            depth: 0,
            limit: 2,
            overrideAccess: true,
            where: { title: { not_equals: 'zzz' } },
          }),
      ],
      [
        'find select',
        () =>
          payload.find({
            collection: 'notes',
            depth: 0,
            overrideAccess: true,
            select: { title: true, meta: { summary: true }, rows: true },
          }),
      ],
      [
        'find showHiddenFields',
        () =>
          payload.find({
            collection: 'notes',
            depth: 0,
            overrideAccess: true,
            showHiddenFields: true,
            where: { title: { equals: 'first' } },
          }),
      ],
      [
        'findByID depth 0',
        () =>
          payload.findByID({
            id: notes[0]!.id,
            collection: 'notes',
            depth: 0,
            overrideAccess: true,
          }),
      ],
      [
        'findByID depth 1',
        () =>
          payload.findByID({
            id: notes[2]!.id,
            collection: 'notes',
            depth: 1,
            overrideAccess: true,
          }),
      ],
      [
        'findByID disableErrors missing',
        () =>
          payload.findByID({
            id: '000000000000000000000000',
            collection: 'notes',
            disableErrors: true,
            overrideAccess: true,
          }),
      ],
      [
        'findByID missing throws',
        () =>
          payload
            .findByID({ id: '000000000000000000000000', collection: 'notes', overrideAccess: true })
            .catch((error: Error) => `thrown ${error.name}: ${error.message}`),
      ],
      ['count', () => payload.count({ collection: 'notes', overrideAccess: true })],
      [
        'count where',
        () =>
          payload.count({
            collection: 'notes',
            overrideAccess: true,
            where: { title: { equals: 'first' } },
          }),
      ],
      [
        'find authors depth 0',
        () => payload.find({ collection: 'authors', depth: 0, overrideAccess: true }),
      ],
      [
        'find beforeOperation returning new args',
        () => payload.find({ collection: 'plainNotes', depth: 0, overrideAccess: true }),
      ],
      [
        'find auth collection',
        () => payload.find({ collection: 'members', depth: 0, overrideAccess: true }),
      ],
      [
        'concurrent finds',
        () =>
          Promise.all([
            payload.findByID({
              id: notes[1]!.id,
              collection: 'notes',
              depth: 0,
              overrideAccess: true,
            }),
            payload.find({ collection: 'authors', depth: 0, overrideAccess: true }),
          ]),
      ],
    ]

    const recorded: { log: string[]; name: string; result: unknown }[] = []
    for (const [name, run] of runs) {
      hookLog.length = 0
      const result = await run()
      const log = normalizeLog([...hookLog], ids)
      // concurrent operations: only the calls are compared, not how the two interleave (D1)
      recorded.push({
        name,
        log: name.startsWith('concurrent') ? log.sort() : log,
        result: normalize(result, ids),
      })
    }

    if (isRecording) {
      fs.writeFileSync(goldenPath, JSON.stringify(recorded, null, 2) + '\n')
    }
    const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'))
    for (const [index, entry] of recorded.entries()) {
      expect(entry, entry.name).toEqual(golden[index])
    }
    expect(recorded).toHaveLength(golden.length)

    if (isHookedLane()) {
      const hitsAfter = Object.entries(fuseStats.hits)
        .filter(([op]) => op.endsWith(':hooked'))
        .reduce((sum, [, n]) => sum + n, 0)

      expect(hitsAfter - hitsBefore).toBeGreaterThanOrEqual(14)
      expect(fuseStats.diffs).toBe(0)
    }
  })
})
