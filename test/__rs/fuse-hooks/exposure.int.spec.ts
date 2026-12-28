import type { Payload } from 'payload'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'

import { test } from '../../__helpers/int/vitest.js'
import { exposureLog } from './exposure.config.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const goldenPath = path.join(dirname, 'exposure.golden.json')

/**
 * afterRead with a lexical field whose editor hook only pushes onto `fieldPromises` /
 * `populationPromises` (`notes`: the plan traversal keeps its shared settled entries,
 * packages/engine-rs/src/runtime/afterReadPlan.ts `MODE_CLEAN`) and with a user editor hook that
 * reads them (`probes`: fresh entries, as upstream). Results, the field hooks' order against each
 * other's jobs and what the user editor hook sees must be upstream's: `exposure.golden.json`,
 * recorded with the TS engine (`PAYLOAD_ENGINE=ts RECORD_GOLDEN=1`).
 */
const isRecording = process.env.RECORD_GOLDEN === '1'

const richText = (text: string, linkTo?: string) => ({
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text, version: 1 },
          ...(linkTo
            ? [
                {
                  type: 'link',
                  children: [
                    {
                      type: 'text',
                      detail: 0,
                      format: 0,
                      mode: 'normal',
                      style: '',
                      text: 'link',
                      version: 1,
                    },
                  ],
                  direction: 'ltr',
                  fields: { doc: { relationTo: 'notes', value: linkTo }, linkType: 'internal' },
                  format: '',
                  indent: 0,
                  version: 3,
                },
              ]
            : []),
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
  const ids: Record<string, string> = {}
  for (const collection of ['notes', 'probes'] as const) {
    let previous: string | undefined
    for (const name of ['one', 'two', 'three']) {
      const doc = await payload.create({
        collection,
        locale: 'en',
        overrideAccess: true,
        data: {
          title: `${name} en`,
          plain: `${name} plain`,
          body: richText(`${name} body`, previous && collection === 'notes' ? previous : undefined),
          after: `${name} after`,
          ref: previous && collection === 'notes' ? previous : undefined,
          group: { inner: `${name} inner` },
          items: [{ label: `${name} a` }, { label: `${name} b` }],
          last: `${name} last`,
        } as any,
      })
      await payload.update({
        collection,
        id: doc.id,
        locale: 'de',
        overrideAccess: true,
        data: { title: `${name} de` } as any,
      })
      ids[String(doc.id)] = `${collection}:${name}`
      previous = String(doc.id)
    }
  }
  return ids
}

const normalize = (value: unknown, ids: Record<string, string>): unknown =>
  JSON.parse(
    JSON.stringify(value === undefined ? null : value, (key, item) => {
      if (typeof item === 'string' && ids[item]) {
        return `<${ids[item]}>`
      }
      if (typeof item === 'string' && /^[0-9a-f]{24}$/.test(item)) {
        return '<generated id>'
      }
      if (['createdAt', 'updatedAt'].includes(key)) {
        return `<${key}>`
      }
      return item
    }),
  )

test.suite('fuse-hooks afterRead array exposure', { config: './exposure.config.ts' }, () => {
  test('should give hooks upstream order and editor hooks upstream arrays', async ({ payload }) => {
    const ids = await seed(payload)
    const runs: [string, () => Promise<unknown>][] = []
    for (const collection of ['notes', 'probes'] as const) {
      runs.push(
        [
          `${collection} depth 0`,
          () => payload.find({ collection, depth: 0, overrideAccess: true, sort: 'createdAt' }),
        ],
        [
          `${collection} depth 1`,
          () => payload.find({ collection, depth: 1, overrideAccess: true, sort: 'createdAt' }),
        ],
        [
          `${collection} depth 2 de`,
          () =>
            payload.find({
              collection,
              depth: 2,
              locale: 'de',
              overrideAccess: true,
              sort: 'createdAt',
            }),
        ],
        [
          `${collection} depth 1 select`,
          () =>
            payload.find({
              collection,
              depth: 1,
              overrideAccess: true,
              select: { body: true, last: true, ref: true, title: true },
              sort: 'createdAt',
            }),
        ],
      )
    }
    const recorded: { log: string[]; name: string; result: unknown }[] = []
    for (const [name, run] of runs) {
      exposureLog.length = 0
      const result = await run()
      recorded.push({
        name,
        log: exposureLog.map((line) =>
          line.replace(/[0-9a-f]{24}/g, (id) => (ids[id] ? `<${ids[id]}>` : '<generated id>')),
        ),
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
  })
})
