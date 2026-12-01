import type { Payload } from 'payload'

import { expect } from 'vitest'

import {
  evaluateOnLane,
  getCompiledFunction,
  guardStats,
  laneConstantStats,
} from '../../../packages/engine-rs/src/compile/index.js'
import { getFnIr } from '../../../packages/engine-rs/src/compile/native.js'
import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { isolateObjectProperty } from '../../../packages/payload/src/utilities/isolateObjectProperty.js'
import { test } from '../../__helpers/int/vitest.js'
import { toggle } from './constantConfig.js'

/** Whether the fused lanes run in this process (the Rust engine with them on). */
const isFused = () => process.env.PAYLOAD_ENGINE !== 'ts' && process.env.PAYLOAD_RS_FUSE !== 'off'

/** Whether `evaluateOnLane` serves argument-free functions from their known value. */
const isConstantOn = () => isFused() && process.env.PAYLOAD_RS_FN_CONSTANT !== 'off'

const total = (counts: Record<string, number> | undefined) =>
  Object.values(counts ?? {}).reduce((sum, n) => sum + n, 0)

/**
 * More lane calls than guard mode's first 32 verified calls plus one sampling period (1 in 256):
 * every collection's access is sampled at least once after its warm-up.
 */
const rounds = 400

const read = (
  payload: Payload,
  slug: 'always' | 'signed-in' | 'staged' | 'toggled',
  id?: string,
) =>
  id === undefined
    ? payload.find({ collection: slug, depth: 0, overrideAccess: false })
    : payload.findByID({ id, collection: slug, depth: 0, overrideAccess: false })

const accessOf = (payload: Payload, slug: string) => payload.collections[slug]!.config.access.read!

test.suite('fuse-access constant results', { config: './constantConfig.ts' }, () => {
  test('should serve argument-free access from its known value with guard sampling', async ({
    payload,
  }) => {
    const shown = await payload.create({
      overrideAccess: true,
      collection: 'staged',
      data: { stage: 'draft', title: 'a' },
    })
    await payload.create({
      overrideAccess: true,
      collection: 'staged',
      data: { stage: 'archived', title: 'b' },
    })
    const always = await payload.create({
      overrideAccess: true,
      collection: 'always',
      data: { title: 'c' },
    })
    const hitsBefore = laneConstantStats().hits
    const fusedBefore = total(fuseStats.hits)

    // one collection after the other: a sample of one marks the other, when it is halfway due,
    // for verification at its next JS call (guard::mark_halfway_due), which a lane never makes
    for (let i = 0; i < rounds; i++) {
      const staged = await read(payload, 'staged')
      expect(staged.docs.map((doc) => doc.id)).toEqual([shown.id])
    }
    for (let i = 0; i < rounds; i++) {
      const found = await read(payload, 'always', always.id)
      expect(found.id).toBe(always.id)
    }

    if (isFused()) {
      expect(total(fuseStats.hits) - fusedBefore).toBeGreaterThan(rounds)
      for (const slug of ['always', 'staged']) {
        const stats = guardStats(accessOf(payload, slug))!
        // the warm-up's 32 calls, then at least one sampled call verified on the exact lane
        expect(stats.verified, `${slug} ${JSON.stringify(stats)}`).toBeGreaterThan(32)
        expect(stats.mismatches, slug).toBe(0)
      }
    }
    if (isConstantOn()) {
      // both functions after their warm-up, less the sampled calls
      expect(laneConstantStats().hits - hitsBefore).toBeGreaterThan(rounds)
    }
  })

  test('should give every caller its own copy of a known where', async ({ payload }) => {
    const access = accessOf(payload, 'staged')
    const args = () => [
      {
        id: undefined,
        slug: 'staged',
        data: undefined,
        isReadingStaticFile: false,
        req: { payload, user: null },
      },
    ]
    // past the warm-up
    for (let i = 0; i < rounds; i++) {
      await read(payload, 'staged')
    }
    let served = 0
    for (let i = 0; i < 20; i++) {
      const evaluated = evaluateOnLane(access, args())
      if (!evaluated.ok) {
        continue
      }
      served++
      expect(evaluated.value).toEqual({ stage: { not_equals: 'archived' } })
      // a caller changing its result changes no other call's
      ;(evaluated.value as { stage: Record<string, unknown> }).stage.not_equals = 'changed'
    }
    if (isFused()) {
      expect(served).toBeGreaterThan(0)
    }
  })

  test('should take the known value through the GraphQL request proxy', async ({ payload }) => {
    const access = accessOf(payload, 'staged')
    for (let i = 0; i < rounds; i++) {
      await read(payload, 'staged')
    }
    const hitsBefore = laneConstantStats().hits
    let served = 0
    for (let i = 0; i < 20; i++) {
      // the GraphQL resolvers' `req`: Payload's own proxy, its `transactionID` isolated
      const req = isolateObjectProperty({ payload, transactionID: undefined, user: null }, [
        'transactionID',
      ])
      const evaluated = evaluateOnLane(access, [
        { id: undefined, slug: 'staged', data: undefined, isReadingStaticFile: false, req },
      ])
      if (evaluated.ok) {
        served++
        expect(evaluated.value).toEqual({ stage: { not_equals: 'archived' } })
      }
    }
    if (isFused()) {
      expect(served).toBeGreaterThan(0)
    }
    if (isConstantOn()) {
      // the wrapper is unwrapped through the proxy: its access function's known value
      expect(laneConstantStats().hits - hitsBefore).toBe(served)
    }
  })

  test('should evaluate access that reads its arguments per call', async ({ payload }) => {
    const doc = await payload.create({
      overrideAccess: true,
      collection: 'signed-in',
      data: { title: 'd' },
    })
    const user = await payload.create({
      overrideAccess: true,
      collection: 'users',
      data: { email: 'constant@payloadcms.com', password: 'test' },
    })
    const hitsBefore = laneConstantStats().hits

    for (let i = 0; i < 100; i++) {
      await expect(read(payload, 'signed-in')).rejects.toThrow()
      const found = await payload.find({
        collection: 'signed-in',
        depth: 0,
        overrideAccess: false,
        user,
      })
      expect(found.docs.map((d) => d.id)).toEqual([doc.id])
    }

    // `({ req: { user } }) => Boolean(user)` is never a known value
    expect(laneConstantStats().hits).toBe(hitsBefore)
  })

  test('should de-optimise a known value whose captured object changed', async ({ payload }) => {
    const doc = await payload.create({
      overrideAccess: true,
      collection: 'toggled',
      data: { title: 'e' },
    })
    const access = accessOf(payload, 'toggled')
    try {
      for (let i = 0; i < 100; i++) {
        expect((await read(payload, 'toggled', doc.id)).id).toBe(doc.id)
      }
      toggle.isOpen = false
      // the lane keeps the compiled value until guard mode samples a call: the exact lane's JS
      // call returns `false` (Forbidden), the comparison de-optimises the function, and from then
      // on every call runs the real function (in shadow mode every call runs the exact lane, and
      // the policy's next verified call de-optimises it)
      const compiled = getCompiledFunction(access)
      const isActive = () => compiled?.ok === true && getFnIr().fnIrIsActive(compiled.id)
      let firstDenied = -1
      for (let i = 0; i < 2000 && (firstDenied < 0 || (isFused() && isActive())); i++) {
        try {
          await read(payload, 'toggled', doc.id)
          expect(firstDenied, 'allowed after a denied call').toBe(-1)
        } catch (error) {
          expect(String(error)).toContain('not allowed')
          firstDenied = firstDenied < 0 ? i : firstDenied
        }
      }
      expect(firstDenied).toBeGreaterThanOrEqual(0)
      for (let i = 0; i < 50; i++) {
        await expect(read(payload, 'toggled', doc.id)).rejects.toThrow('not allowed')
      }
      if (isFused()) {
        expect(isActive()).toBe(false)
        expect(guardStats(access)!.mismatches).toBeGreaterThan(0)
      }
    } finally {
      toggle.isOpen = true
    }
  })

  test('should not use a known value for a replaced access function', async ({ payload }) => {
    const shown = await payload.create({
      overrideAccess: true,
      collection: 'staged',
      data: { stage: 'draft', title: 'f' },
    })
    const archived = await payload.create({
      overrideAccess: true,
      collection: 'staged',
      data: { stage: 'archived', title: 'g' },
    })
    const config = payload.collections.staged.config
    const original = config.access.read
    for (let i = 0; i < rounds; i++) {
      expect((await read(payload, 'staged')).docs.map((doc) => doc.id)).toEqual([shown.id])
    }
    try {
      // a config change (HMR): another function object, the opposite constraint
      config.access.read = () => ({ stage: { equals: 'archived' } })
      for (let i = 0; i < 50; i++) {
        expect((await read(payload, 'staged')).docs.map((doc) => doc.id)).toEqual([archived.id])
      }
    } finally {
      config.access.read = original
    }
    expect((await read(payload, 'staged')).docs.map((doc) => doc.id)).toEqual([shown.id])
  })
})
