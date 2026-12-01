import type { Payload } from 'payload'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'

import { test } from '../../__helpers/int/vitest.js'
import { hookLog } from './config.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const goldenPath = path.join(dirname, 'golden.json')

/**
 * The hooked write lane (packages/engine-rs/FUSED_WRITES.md section 16): every create and update
 * of a collection with user write hooks must call the hooks in upstream's order, with upstream's
 * arguments, leave upstream's database state and return upstream's result. The expected calls,
 * results and stored documents are `golden.json`, recorded with the TS engine
 * (`PAYLOAD_ENGINE=ts RECORD_GOLDEN=1`); with the Rust engine the spec also checks that the lane
 * served the writes (`hits`), and with `PAYLOAD_RS_FUSE_WRITES=shadow` that its database steps
 * equal upstream's (`diffs`).
 */
const isRecording = process.env.RECORD_GOLDEN === '1'
const isHookedLane = () =>
  process.env.PAYLOAD_ENGINE !== 'ts' &&
  process.env.PAYLOAD_RS_FUSE_WRITES !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_HOOKED_WRITES !== 'off'

type FuseWriteStats = {
  bails: Record<string, number>
  diffs: number
  hits: Record<string, number>
}

const fuseWriteStats = (): FuseWriteStats | undefined =>
  Reflect.get(globalThis, Symbol.for('@payloadcms/engine-rs/fuse-write-stats'))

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
      if (['createdAt', 'updatedAt'].includes(key)) {
        return `<${key}>`
      }
      return item
    }) ?? 'null',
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

const noteData = (title: string, author: string) => ({
  title: `  ${title}  `,
  body: `${title} body`,
  hiddenNote: 'hidden',
  restricted: `${title} restricted`,
  author,
  meta: { summary: `${title} summary`, score: 1 },
  rows: [{ cell: `${title} a` }, { cell: `${title} b`, extra: 'x' }],
  layout: [{ blockType: 'quote', text: `${title} quote` }],
  details: { note: `${title} note` },
  flat: `${title} flat`,
  inRow: `${title} row`,
})

/** Every stored document of the suite's collections (raw, without hooks: `payload.db`). */
const stored = async (payload: Payload) => {
  const out: Record<string, unknown> = {}
  for (const slug of [
    'notes',
    'blindNotes',
    'unversioned',
    'reqNotes',
    'sharing',
    'argsChanging',
  ]) {
    const { docs } = await payload.db.find({
      collection: slug,
      limit: 0,
      pagination: false,
      sort: 'createdAt',
    })
    const versions = payload.collections[slug]!.config.versions
      ? (
          await payload.db.findVersions({
            collection: slug,
            limit: 0,
            pagination: false,
            sort: 'createdAt',
          })
        ).docs
      : []
    out[slug] = {
      docs,
      versions: versions.map(({ latest, parent, version }: any) => ({ latest, parent, version })),
    }
  }
  return out
}

test.suite('fuse-hooked-writes', { config: './config.ts' }, () => {
  test('should call write hooks in upstream order with upstream arguments', async ({ payload }) => {
    const ids = new Map<string, string>()
    const ada = await payload.create({
      collection: 'authors',
      data: { name: 'ada' },
      overrideAccess: true,
    })
    const grace = await payload.create({
      collection: 'authors',
      data: { name: 'grace' },
      overrideAccess: true,
    })
    ids.set(String(ada.id), 'author:ada')
    ids.set(String(grace.id), 'author:grace')
    const hitsBefore = { ...fuseWriteStats()?.hits }
    const created: Record<string, string> = {}
    const remember = (name: string) => (doc: any) => {
      if (doc?.id) {
        created[name] = String(doc.id)
        ids.set(String(doc.id), name)
      }
      return doc
    }

    const runs: [string, () => Promise<unknown>][] = [
      [
        'create depth 0',
        () =>
          payload
            .create({
              collection: 'notes',
              data: noteData('first', ada.id),
              depth: 0,
              overrideAccess: true,
            })
            .then(remember('note:first')),
      ],
      [
        'create depth 1',
        () =>
          payload
            .create({
              collection: 'notes',
              data: noteData('second', grace.id),
              depth: 1,
              overrideAccess: true,
            })
            .then(remember('note:second')),
      ],
      [
        'create with context and without overrideAccess',
        () =>
          payload
            .create({
              collection: 'blindNotes',
              context: { seen: 10 },
              data: noteData('blind', ada.id),
              overrideAccess: false,
            })
            .then(remember('blind:first')),
      ],
      [
        'create unversioned',
        () =>
          payload
            .create({
              collection: 'unversioned',
              data: { title: 'u', author: ada.id },
              overrideAccess: true,
            })
            .then(remember('unversioned:first')),
      ],
      [
        'update scalar',
        () =>
          payload.update({
            id: created['note:first']!,
            collection: 'notes',
            data: { title: ' first changed ', views: 3 },
            depth: 0,
            overrideAccess: true,
          }),
      ],
      [
        'update rows and group depth 1',
        () =>
          payload.update({
            id: created['note:second']!,
            collection: 'notes',
            data: { meta: { summary: 'new summary' }, rows: [{ cell: 'only' }] },
            depth: 1,
            overrideAccess: true,
          }),
      ],
      [
        'update without overrideAccess',
        () =>
          payload.update({
            id: created['blind:first']!,
            collection: 'blindNotes',
            data: { restricted: 'changed', author: grace.id },
            overrideAccess: false,
          }),
      ],
      [
        'update unversioned',
        () =>
          payload.update({
            id: created['unversioned:first']!,
            collection: 'unversioned',
            data: { title: 'u2' },
            overrideAccess: true,
          }),
      ],
      [
        'delete depth 0',
        () =>
          payload.delete({
            id: created['note:first']!,
            collection: 'notes',
            depth: 0,
            overrideAccess: true,
          }),
      ],
      [
        'delete depth 1 without overrideAccess',
        () =>
          payload.delete({
            id: created['blind:first']!,
            collection: 'blindNotes',
            overrideAccess: false,
          }),
      ],
      [
        'delete unversioned',
        () =>
          payload.delete({
            id: created['unversioned:first']!,
            collection: 'unversioned',
            overrideAccess: true,
          }),
      ],
      [
        'delete missing throws',
        () =>
          payload
            .delete({ id: '000000000000000000000000', collection: 'notes', overrideAccess: true })
            .catch((error: Error) => `thrown ${error.name}: ${error.message}`),
      ],
      [
        'create invalid throws',
        () =>
          payload
            .create({
              collection: 'notes',
              data: { ...noteData('invalid', ada.id), code: 'invalid' },
              overrideAccess: true,
            })
            .catch((error: Error) => `thrown ${error.name}: ${error.message}`),
      ],
      [
        'create afterChange throws (rolled back)',
        () =>
          payload
            .create({
              collection: 'notes',
              data: { ...noteData('thrower', ada.id), throwAfterChange: true },
              overrideAccess: true,
            })
            .catch((error: Error) => `thrown ${error.name}: ${error.message}`),
      ],
      [
        'update missing throws',
        () =>
          payload
            .update({
              id: '000000000000000000000000',
              collection: 'notes',
              data: { title: 'x' },
              overrideAccess: true,
            })
            .catch((error: Error) => `thrown ${error.name}: ${error.message}`),
      ],
      [
        'create reading req (exact lane)',
        () =>
          payload.create({ collection: 'reqNotes', data: { title: 'r' }, overrideAccess: true }),
      ],
      [
        'create sharing the transaction in beforeOperation',
        () => payload.create({ collection: 'sharing', data: { title: 's' }, overrideAccess: true }),
      ],
      [
        'create with arguments changed by beforeOperation',
        () =>
          payload.create({
            collection: 'argsChanging',
            data: { title: 'a' },
            overrideAccess: true,
          }),
      ],
      [
        'concurrent creates',
        () =>
          Promise.all([
            payload.create({
              collection: 'blindNotes',
              data: noteData('c1', ada.id),
              overrideAccess: true,
            }),
            payload.create({
              collection: 'unversioned',
              data: { title: 'c2' },
              overrideAccess: true,
            }),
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
    recorded.push({ name: 'stored', log: [], result: normalize(await stored(payload), ids) })

    if (isRecording) {
      fs.writeFileSync(goldenPath, JSON.stringify(recorded, null, 2) + '\n')
    }
    const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'))
    for (const [index, entry] of recorded.entries()) {
      expect(entry, entry.name).toEqual(golden[index])
    }
    expect(recorded).toHaveLength(golden.length)

    if (isHookedLane()) {
      const stats = fuseWriteStats()!
      const hits = (op: string) => (stats.hits[op] ?? 0) - (hitsBefore[op] ?? 0)

      expect(hits('create:hooked')).toBeGreaterThanOrEqual(8)
      expect(hits('updateByID:hooked')).toBeGreaterThanOrEqual(5)
      expect(hits('deleteByID:hooked')).toBeGreaterThanOrEqual(4)
      expect(stats.bails['hooked:beforeOperation']).toBeGreaterThanOrEqual(1)
      expect(stats.bails['hooked:args']).toBeGreaterThanOrEqual(1)
      expect(stats.diffs).toBe(0)
    }
  })

  test('should run field hooks of every return kind like upstream', async ({ payload }) => {
    const ids = new Map<string, string>()
    const hitsBefore = { ...fuseWriteStats()?.hits }
    const returnsData = (title: string, trap: string, boom = 'ok') => ({
      title,
      same: { a: `${title} a` },
      fresh: { b: `${title} b` },
      later: `${title} later`,
      thenable: `${title} thenable`,
      kept: 5,
      trap,
      boom,
      cells: [{ c: 'x' }, { c: 'y' }],
      parts: [
        { blockType: 'part', p: `${title} p` },
        { blockType: 'part', p: 'same' },
      ],
    })
    const create = (name: string, data: Record<string, unknown>) =>
      payload
        .create({ collection: 'returns', data, depth: 0, overrideAccess: true })
        .then((doc: any) => {
          ids.set(String(doc.id), name)
          return doc
        })
        .catch((error: Error) => `thrown ${error.name}: ${error.message}`)
    const update = (name: string, data: Record<string, unknown>) =>
      payload
        .update({
          id: [...ids].find(([, label]) => label === name)![0],
          collection: 'returns',
          data,
          depth: 0,
          overrideAccess: true,
        })
        .catch((error: Error) => `thrown ${error.name}: ${error.message}`)

    const runs: [string, () => Promise<unknown>][] = [
      ['create', () => create('returns:first', returnsData('first', 'none'))],
      [
        'create with a getter on the data',
        () => create('returns:data', returnsData('data', 'data')),
      ],
      ['update', () => update('returns:first', { title: 'again', trap: 'none' })],
      ['update with a getter on the original', () => update('returns:first', { trap: 'original' })],
      [
        'update with a getter inside the original',
        () => update('returns:data', { trap: 'nested', same: { a: 'changed' } }),
      ],
      ['create throwing', () => create('returns:boom', returnsData('boom', 'none', 'throw'))],
      ['update throwing', () => update('returns:data', { boom: 'throw' })],
    ]

    // The write shadow runs the database step twice (the native one, then upstream's), so a getter
    // on the stored data is read once more right before `afterChange`: that read is dropped.
    const isWriteShadow = isHookedLane() && process.env.PAYLOAD_RS_FUSE_WRITES === 'shadow'
    const withoutShadowStepRead = (log: string[]) => {
      const end = log.findIndex((line) => line.startsWith('returns.afterChange'))
      return isWriteShadow &&
        end >= 2 &&
        log[end - 1]!.startsWith('getter ') &&
        log[end - 2] === log[end - 1]
        ? [...log.slice(0, end - 1), ...log.slice(end)]
        : log
    }
    const recorded: { log: string[]; name: string; result: unknown }[] = []
    for (const [name, run] of runs) {
      hookLog.length = 0
      const result = await run()
      const log = withoutShadowStepRead(normalizeLog([...hookLog], ids))
      recorded.push({ name, log, result: normalize(result, ids) })
    }
    const { docs } = await payload.db.find({
      collection: 'returns',
      limit: 0,
      pagination: false,
      sort: 'createdAt',
    })
    recorded.push({ name: 'stored', log: [], result: normalize(docs, ids) })

    const returnsGoldenPath = path.join(dirname, 'golden-returns.json')
    if (isRecording) {
      fs.writeFileSync(returnsGoldenPath, JSON.stringify(recorded, null, 2) + '\n')
    }
    const golden = JSON.parse(fs.readFileSync(returnsGoldenPath, 'utf8'))
    for (const [index, entry] of recorded.entries()) {
      expect(entry, entry.name).toEqual(golden[index])
    }
    expect(recorded).toHaveLength(golden.length)

    if (isHookedLane()) {
      const stats = fuseWriteStats()!
      const hits = (op: string) => (stats.hits[op] ?? 0) - (hitsBefore[op] ?? 0)

      expect(hits('create:hooked')).toBe(3)
      expect(hits('updateByID:hooked')).toBe(4)
      expect(stats.diffs).toBe(0)
    }
  })
})
