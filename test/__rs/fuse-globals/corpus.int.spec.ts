/**
 * The write-side corpus of fused global updates (FUSED_WRITES.md section 14): every case runs
 * upstream's global `update` on the TS engine and WP-I's prepare (`op: 'updateGlobal'`) on the same
 * readings, and must be equal or a bail.
 *
 *   PAYLOAD_ENGINE=ts PAYLOAD_DATABASE=mongodb MONGODB_URL='mongodb://.../<db>?...' \
 *     pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts \
 *     test/__rs/fuse-globals/corpus.int.spec.ts
 */
import type { Payload } from 'payload'

import { writeFileSync } from 'node:fs'
import { expect } from 'vitest'

import { test } from '../../__helpers/int/vitest.js'
import { type CaseResult, ensureMonitoring, runGlobalCase } from '../fuse-writes/harness.js'

type GlobalCase = {
  data: Record<string, unknown>
  global: string
  name: string
  /** the global's stored document, written by an update first */
  seed: Record<string, unknown>
}

const fixtures = async (payload: Payload) => {
  const author = await payload.create({
    collection: 'authors',
    data: { name: 'a' },
    overrideAccess: true,
  })
  const posts = []
  for (const title of ['p1', 'p2']) {
    posts.push(
      await payload.create({
        collection: 'posts',
        data: { author: author.id, title },
        overrideAccess: true,
      }),
    )
  }
  return { post: String(posts[0]!.id), post2: String(posts[1]!.id) }
}

const settingsCases = ({ post, post2 }: Awaited<ReturnType<typeof fixtures>>): GlobalCase[] =>
  [
    { name: 'one scalar', data: { siteName: 'renamed' } },
    { name: 'a number', data: { postsPerPage: 25 } },
    { name: 'a number string', data: { postsPerPage: '7' } },
    { name: 'an empty number string', data: { postsPerPage: '' } },
    { name: 'a relationship', data: { featured: post2 } },
    { name: 'a relationship as an object', data: { featured: { id: post2 } } },
    { name: 'a null relationship', data: { featured: null } },
    { name: 'an empty relationship', data: { featured: '' } },
    { name: 'every field', data: { featured: post2, postsPerPage: 1, siteName: 'all' } },
    { name: 'nothing', data: {} },
    { name: 'an unknown key', data: { other: 1, siteName: 'x' } },
    { name: 'a malformed relationship', data: { featured: 'not-an-id' } },
    { name: 'timestamps', data: { createdAt: '2020-01-01T00:00:00.000Z', siteName: 't' } },
  ].map((c) => ({
    ...c,
    global: 'settings',
    seed: { featured: post, postsPerPage: 10, siteName: 'perf' },
  }))

const siteCases = ({ post }: Awaited<ReturnType<typeof fixtures>>): GlobalCase[] =>
  [
    { name: 'a title', data: { title: 'Site' } },
    { name: 'a null title', data: { title: null } },
    { name: 'a checkbox string', data: { enabled: 'false' } },
    { name: 'a group field', data: { meta: { description: 'about' } } },
    { name: 'new rows', data: { links: [{ label: 'one', post }, { label: 'two' }] } },
    { name: 'no rows', data: { links: [] } },
    { name: 'hasMany select', data: { tags: ['a', 'c'] } },
    { name: 'an invalid option', data: { tags: ['z'] } },
    { name: 'a hidden field', data: { secret: 's' } },
    { name: 'an invalid number', data: { meta: { count: 'many' } } },
  ].map((c) => ({ ...c, global: 'site', seed: { meta: { count: 3 }, title: 'seeded' } }))

const summary: Record<string, number> = {}
const report: string[] = []

const runAll = async (payload: Payload, group: string, cases: GlobalCase[]) => {
  ensureMonitoring(payload)
  for (const c of cases) {
    await payload.updateGlobal({ slug: c.global, data: c.seed, overrideAccess: true })
    let result: CaseResult
    try {
      result = await runGlobalCase({ data: c.data, global: c.global, payload })
    } catch (error) {
      result = { diffs: [`harness threw: ${String(error)}`], kind: 'diff' }
    }
    const key = result.kind === 'equal' ? `equal:${result.outcome}` : result.kind
    summary[key] = (summary[key] ?? 0) + 1
    if (result.kind === 'bail') {
      report.push(`${group} / ${c.name}: bail ${result.reason}`)
    }
    if (result.kind === 'diff') {
      report.push(`${group} / ${c.name}: DIFF\n${result.diffs.join('\n')}`)
    }
  }
  writeFileSync(
    `${process.env.PAYLOAD_RS_FUSE_WRITES_REPORT ?? '/tmp/fuse-writes-corpus.txt'}.globals`,
    `${JSON.stringify(summary, null, 1)}\n${report.join('\n')}\n`,
  )
  expect(
    report.filter((line) => line.startsWith(`${group} / `) && line.includes(': DIFF')),
  ).toEqual([])
}

test.suite('fused writes: global update corpus', { config: './corpus.config.ts' }, () => {
  test('global with versions', async ({ payload }) => {
    await runAll(payload, 'settings', settingsCases(await fixtures(payload)))
  })

  test('global without versions', async ({ payload }) => {
    await runAll(payload, 'site', siteCases(await fixtures(payload)))
  })
})
