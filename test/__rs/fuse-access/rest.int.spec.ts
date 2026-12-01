import { headersWithCors } from 'payload'
import { expect } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { test } from '../../__helpers/int/vitest.js'
import { cardReadCalls } from './config.js'

/** Whether the byte lanes serve in this process (the Rust engine, its fused lanes not in shadow). */
const isServing = () =>
  process.env.PAYLOAD_ENGINE !== 'ts' &&
  process.env.PAYLOAD_RS_FUSE !== 'off' &&
  process.env.PAYLOAD_RS_FUSE !== 'shadow'

const textHits = () => ({ ...fuseStats.hits })

/** Enough calls for the compiled `() => true` to pass guard mode's first verified calls. */
const rounds = 40

/**
 * The REST byte lanes (packages/payload/src/collections/endpoints/fusedResponse.ts) on MongoDB:
 * every served response has the body `JSON.stringify` of the Local API's result for the same
 * read, and `Response.json`'s headers (the CORS headers, then `content-type`); `memos` has
 * Payload's default read access, `tags` a compiled `() => true`. The `*:text` hit counters show
 * the lanes served.
 */
test.suite('REST byte lanes', { config: './config.ts' }, () => {
  test('should send the exact body and headers for every served read', async ({
    payload,
    restClient,
  }) => {
    const user = await payload.create({
      overrideAccess: true,
      collection: 'users',
      data: { email: 'bytes@payloadcms.com', password: 'test' },
    })
    for (let i = 0; i < 4; i++) {
      await payload.create({
        collection: 'memos',
        data: { title: `memo ${i}` },
        overrideAccess: true,
      })
      await payload.create({ collection: 'tags', data: { name: `tag ${i}` }, overrideAccess: true })
    }
    await restClient.login({
      slug: 'users',
      credentials: { email: 'bytes@payloadcms.com', password: 'test' },
    })
    const corsJSONHeaders = JSON.stringify([
      ...headersWithCors({
        headers: new Headers({ 'content-type': 'application/json' }),
        req: { headers: new Headers(), payload },
      }),
    ])
    const before = textHits()

    for (let i = 0; i < rounds; i++) {
      for (const collection of ['memos', 'tags'] as const) {
        const local = await payload.find({
          collection,
          depth: 0,
          limit: 3,
          overrideAccess: false,
          sort: 'createdAt',
          user,
        })
        const response = await restClient.GET(`/${collection}`, {
          query: { depth: 0, limit: 3, sort: 'createdAt' },
        })

        expect(response.status).toBe(200)
        expect(JSON.stringify([...response.headers])).toBe(corsJSONHeaders)
        expect(await response.text()).toBe(JSON.stringify(local))

        const id = local.docs[0]!.id
        const byID = await restClient.GET(`/${collection}/${id}`, { query: { depth: 0 } })

        expect(byID.status).toBe(200)
        expect(JSON.stringify([...byID.headers])).toBe(corsJSONHeaders)
        expect(await byID.text()).toBe(
          JSON.stringify(
            await payload.findByID({ id, collection, depth: 0, overrideAccess: false, user }),
          ),
        )

        const counted = await restClient.GET(`/${collection}/count`)

        expect(counted.status).toBe(200)
        expect(JSON.stringify([...counted.headers])).toBe(corsJSONHeaders)
        expect(await counted.text()).toBe(
          JSON.stringify(await payload.count({ collection, overrideAccess: false, user })),
        )
      }
    }

    if (isServing()) {
      const after = textHits()

      for (const operation of ['find:text', 'findByID:text', 'count:text']) {
        expect((after[operation] ?? 0) - (before[operation] ?? 0)).toBeGreaterThan(rounds)
      }
    }
  })

  // `sanitizeJoinQuery` calls the joined collection's read access without overrideAccess
  test("should call the joined collections' read access like the Local API", async ({
    payload,
    restClient,
  }) => {
    const user = await payload.create({
      overrideAccess: true,
      collection: 'users',
      data: { email: 'joins@payloadcms.com', password: 'test' },
    })
    const board = await payload.create({
      collection: 'boards',
      data: { title: 'board' },
      overrideAccess: true,
    })
    await payload.create({
      collection: 'cards',
      data: { board: board.id, title: 'card' },
      overrideAccess: true,
    })
    await restClient.login({
      slug: 'users',
      credentials: { email: 'joins@payloadcms.com', password: 'test' },
    })

    for (let i = 0; i < rounds; i++) {
      cardReadCalls.length = 0
      const local = await payload.find({
        collection: 'boards',
        depth: 0,
        overrideAccess: false,
        user,
      })
      const localCalls = [...cardReadCalls]

      cardReadCalls.length = 0
      const response = await restClient.GET('/boards', { query: { depth: 0 } })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe(JSON.stringify(local))
      expect(cardReadCalls).toEqual(localCalls)

      cardReadCalls.length = 0
      const localByID = await payload.findByID({
        id: board.id,
        collection: 'boards',
        depth: 0,
        overrideAccess: false,
        user,
      })
      const localByIDCalls = [...cardReadCalls]

      cardReadCalls.length = 0
      const byID = await restClient.GET(`/boards/${board.id}`, { query: { depth: 0 } })

      expect(byID.status).toBe(200)
      expect(await byID.text()).toBe(JSON.stringify(localByID))
      expect(cardReadCalls).toEqual(localByIDCalls)
    }

    expect(cardReadCalls).toEqual(['joins@payloadcms.com'])
  })

  // the lane reads first and its text is dropped: the exact path answers
  test('should deny an anonymous read of the default access', async ({ payload, restClient }) => {
    await payload.create({ collection: 'memos', data: { title: 'hidden' }, overrideAccess: true })

    const response = await restClient.GET('/memos', { auth: false, query: { depth: 0 } })

    expect(response.status).toBe(403)
  })
})
