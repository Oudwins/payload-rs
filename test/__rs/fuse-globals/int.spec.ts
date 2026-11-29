import type { Payload } from 'payload'

import { expect, vi } from 'vitest'

import { fuseStats } from '../../../packages/engine-rs/src/fuse/index.js'
import { fuseWriteStats } from '../../../packages/engine-rs/src/fuse-write/index.js'
import { test } from '../../__helpers/int/vitest.js'

/** Whether the fused read lanes run in this process (the Rust engine with them on). */
const isFused = () => process.env.PAYLOAD_ENGINE !== 'ts' && process.env.PAYLOAD_RS_FUSE !== 'off'

const findGlobalHits = () => fuseStats.hits.findGlobal ?? 0

/**
 * Upstream's global reads (globals/operations/findOne.ts, db-mongodb `findGlobal`), which the fused
 * lanes reproduce (FUSE_CONTRACT.md section 10). Run with `PAYLOAD_RS_FUSE=shadow` (and
 * `PAYLOAD_RS_FUSE_WRITES=shadow`) every read and write here is also compared with the exact lane.
 */
const seed = async (payload: Payload) => {
  const author = await payload.create({
    collection: 'authors',
    data: { name: 'Ada' },
    overrideAccess: true,
  })
  const post = await payload.create({
    collection: 'posts',
    data: { author: author.id, title: 'first' },
    overrideAccess: true,
  })
  await payload.updateGlobal({
    slug: 'settings',
    data: { featured: post.id, postsPerPage: 10, siteName: 'perf' },
    overrideAccess: true,
  })
  return { author, post }
}

test.suite('fuse-globals reads', { config: './config.ts' }, () => {
  test('should read a global without a stored document', async ({ payload }) => {
    const hitsBefore = findGlobalHits()

    const site = await payload.findGlobal({ slug: 'site', depth: 0, overrideAccess: true })
    const asUser = await payload.findGlobal({ slug: 'site', depth: 0, overrideAccess: false })

    expect(site).toMatchObject({ enabled: true, meta: { count: 0 }, title: 'untitled' })
    expect(site).not.toHaveProperty('id')
    expect(site).not.toHaveProperty('secret')
    expect(asUser).toStrictEqual(site)
    if (isFused()) {
      expect(findGlobalHits() - hitsBefore).toBeGreaterThanOrEqual(1)
    }
  })

  test('should read a stored global', async ({ payload }) => {
    const { post } = await seed(payload)
    const hitsBefore = findGlobalHits()

    const settings = await payload.findGlobal({ slug: 'settings', depth: 0, overrideAccess: true })

    expect(Object.keys(settings)).toStrictEqual([
      'createdAt',
      'updatedAt',
      'globalType',
      'siteName',
      'postsPerPage',
      'featured',
      'id',
    ])
    expect(settings).toMatchObject({
      featured: post.id,
      globalType: 'settings',
      postsPerPage: 10,
      siteName: 'perf',
    })
    if (isFused()) {
      expect(findGlobalHits() - hitsBefore).toBe(1)
    }
  })

  test('should populate a global', async ({ payload }) => {
    const { author, post } = await seed(payload)
    const hitsBefore = findGlobalHits()

    const depth1 = await payload.findGlobal({ slug: 'settings', depth: 1, overrideAccess: true })
    const depth2 = await payload.findGlobal({ slug: 'settings', depth: 2, overrideAccess: true })

    expect(depth1.featured).toMatchObject({ id: post.id, author: author.id, title: 'first' })
    expect(depth2.featured).toMatchObject({ author: { id: author.id, name: 'Ada' } })
    if (isFused()) {
      expect(findGlobalHits() - hitsBefore).toBe(2)
    }
  })

  test('should select fields of a global', async ({ payload }) => {
    const { post } = await seed(payload)

    const included = await payload.findGlobal({
      slug: 'settings',
      depth: 0,
      overrideAccess: true,
      select: { siteName: true },
    })
    const excluded = await payload.findGlobal({
      slug: 'settings',
      depth: 0,
      overrideAccess: true,
      select: { postsPerPage: false },
    })

    expect(included).toStrictEqual({ id: included.id, siteName: 'perf' })
    expect(excluded).not.toHaveProperty('postsPerPage')
    expect(excluded).toMatchObject({ featured: post.id, globalType: 'settings' })
  })

  test('should read hidden fields and access-checked globals', async ({ payload }) => {
    await payload.updateGlobal({
      slug: 'site',
      data: { links: [{ label: 'a' }], secret: 's', tags: ['a', 'c'], title: 'Site' },
      overrideAccess: true,
    })
    const hitsBefore = findGlobalHits()

    const hidden = await payload.findGlobal({ slug: 'site', depth: 0, overrideAccess: true })
    const shown = await payload.findGlobal({
      slug: 'site',
      depth: 0,
      overrideAccess: true,
      showHiddenFields: true,
    })
    // compiled read access: guard sampling verifies the first calls on the exact lane
    const reads = []
    for (let i = 0; i < 40; i++) {
      reads.push(await payload.findGlobal({ slug: 'site', depth: 0, overrideAccess: false }))
    }

    expect(hidden).not.toHaveProperty('secret')
    expect(shown).toMatchObject({ secret: 's', tags: ['a', 'c'], title: 'Site' })
    expect(shown.links).toHaveLength(1)
    for (const read of reads) {
      expect(read).toStrictEqual(hidden)
    }
    if (isFused()) {
      expect(findGlobalHits() - hitsBefore).toBeGreaterThan(2)
    }
  })

  test('should run the hooks of a global with hooks', async ({ payload }) => {
    await payload.updateGlobal({ slug: 'hooked', data: { value: 'v' }, overrideAccess: true })
    const hitsBefore = findGlobalHits()

    const hooked = await payload.findGlobal({ slug: 'hooked', overrideAccess: true })

    expect(hooked.value).toBe('v!')
    expect(findGlobalHits()).toBe(hitsBefore)
  })
})

const updateGlobalHits = () => fuseWriteStats.hits.updateGlobal ?? 0

/** Whether the fused write lanes run in this process. */
const isFusedWrites = () =>
  process.env.PAYLOAD_ENGINE !== 'ts' && process.env.PAYLOAD_RS_FUSE_WRITES !== 'off'

/**
 * Upstream's global updates (globals/operations/update.ts, db-mongodb `updateGlobal` /
 * `createGlobalVersion`), which the fused write lanes reproduce (FUSED_WRITES.md section 14).
 */
test.suite('fuse-globals writes', { config: './config.ts' }, () => {
  test('should update a global with versions', async ({ payload }) => {
    const { post } = await seed(payload)
    const hitsBefore = updateGlobalHits()

    const updated = await payload.updateGlobal({
      slug: 'settings',
      data: { siteName: 'renamed' },
      depth: 0,
      overrideAccess: true,
    })
    const read = await payload.findGlobal({ slug: 'settings', depth: 0, overrideAccess: true })
    const versions = await payload.findGlobalVersions({ slug: 'settings', overrideAccess: true })

    expect(Object.keys(updated)).toStrictEqual([
      'siteName',
      'postsPerPage',
      'featured',
      'updatedAt',
      'createdAt',
      'id',
      'globalType',
    ])
    expect(updated.id).toBeUndefined()
    expect(updated).toMatchObject({ featured: post.id, postsPerPage: 10, siteName: 'renamed' })
    expect(read.siteName).toBe('renamed')
    expect(read.updatedAt).toBe(updated.updatedAt)
    expect(versions.totalDocs).toBe(2)
    expect(versions.docs[0]!.version.siteName).toBe('renamed')
    if (isFusedWrites()) {
      expect(updateGlobalHits() - hitsBefore).toBe(1)
    }
  })

  test('should keep the latest versions of a global', async ({ payload }) => {
    await seed(payload)
    const hitsBefore = updateGlobalHits()

    for (let i = 0; i < 5; i++) {
      await payload.updateGlobal({
        slug: 'settings',
        data: { postsPerPage: i },
        depth: 0,
        overrideAccess: true,
      })
    }
    const versions = await payload.findGlobalVersions({ slug: 'settings', overrideAccess: true })

    expect(versions.totalDocs).toBe(3)
    expect(versions.docs.map((doc) => doc.version.postsPerPage)).toStrictEqual([4, 3, 2])
    if (isFusedWrites()) {
      expect(updateGlobalHits() - hitsBefore).toBe(5)
    }
  })

  test('should populate the result of a global update', async ({ payload }) => {
    const { author } = await seed(payload)
    const other = await payload.create({
      collection: 'posts',
      data: { author: author.id, title: 'second' },
      overrideAccess: true,
    })

    const updated = await payload.updateGlobal({
      slug: 'settings',
      data: { featured: other.id },
      depth: 2,
      overrideAccess: true,
    })
    const cleared = await payload.updateGlobal({
      slug: 'settings',
      data: { featured: null },
      overrideAccess: true,
    })

    expect(updated.featured).toMatchObject({
      id: other.id,
      author: { id: author.id, name: 'Ada' },
      title: 'second',
    })
    expect(cleared.featured).toBeNull()
  })

  test('should update a global without versions', async ({ payload }) => {
    const { post } = await seed(payload)
    await payload.updateGlobal({ slug: 'site', data: { title: 'first' }, overrideAccess: true })
    const hitsBefore = updateGlobalHits()

    const updated = await payload.updateGlobal({
      slug: 'site',
      data: {
        links: [{ label: 'one', post: post.id }, { label: 'two' }],
        meta: { description: 'about' },
        tags: ['b'],
      },
      depth: 0,
      overrideAccess: true,
    })
    const again = await payload.updateGlobal({
      slug: 'site',
      data: { links: [updated.links[1], { label: 'three' }], title: 'second' },
      depth: 1,
      overrideAccess: true,
    })

    expect(updated).toMatchObject({
      enabled: true,
      meta: { count: 0, description: 'about' },
      tags: ['b'],
      title: 'first',
    })
    expect(updated.links).toHaveLength(2)
    expect(typeof updated.links[0].id).toBe('string')
    expect(updated.links[0].post).toBe(post.id)
    expect(updated).not.toHaveProperty('secret')
    expect(again.links.map((link: { label: string }) => link.label)).toStrictEqual(['two', 'three'])
    expect(again.links[0].id).toBe(updated.links[1].id)
    expect(again.title).toBe('second')
    if (isFusedWrites()) {
      expect(updateGlobalHits() - hitsBefore).toBe(2)
    }
  })

  test('should check the access of a global update', async ({ payload }) => {
    await payload.updateGlobal({ slug: 'site', data: { title: 'first' }, overrideAccess: true })
    const hitsBefore = updateGlobalHits()

    // compiled update access: guard sampling verifies the first calls on the exact lane
    for (let i = 0; i < 40; i++) {
      const updated = await payload.updateGlobal({
        slug: 'site',
        data: { meta: { count: i } },
        depth: 0,
        overrideAccess: false,
      })
      expect(updated.meta.count).toBe(i)
    }

    if (isFusedWrites()) {
      expect(updateGlobalHits() - hitsBefore).toBeGreaterThan(0)
    }
  })

  test('should reject invalid global data', async ({ payload }) => {
    await seed(payload)

    await expect(
      payload.updateGlobal({
        slug: 'settings',
        data: { featured: 'not-an-id' },
        overrideAccess: true,
      }),
    ).rejects.toThrow()
    const read = await payload.findGlobal({ slug: 'settings', depth: 0, overrideAccess: true })

    expect(read.siteName).toBe('perf')
  })

  test('should populate a collection the fused reads do not serve', async ({ payload }) => {
    const note = await payload.create({
      collection: 'notes',
      data: { text: 'n' },
      overrideAccess: true,
    })
    await payload.updateGlobal({ slug: 'linked', data: {}, overrideAccess: true })

    const linked = await payload.updateGlobal({
      slug: 'linked',
      data: { note: note.id },
      depth: 1,
      overrideAccess: true,
    })
    const again = await payload.updateGlobal({
      slug: 'linked',
      data: {},
      depth: 1,
      overrideAccess: true,
    })
    const read = await payload.findGlobal({ slug: 'linked', depth: 1, overrideAccess: true })

    expect(linked.note).toMatchObject({ id: note.id, text: 'n?' })
    expect(again.note).toMatchObject({ id: note.id, text: 'n?' })
    expect(read.note).toMatchObject({ id: note.id, text: 'n?' })
  })

  test('should call replaced adapter methods', async ({ payload }) => {
    await seed(payload)
    const findGlobal = vi.spyOn(payload.db, 'findGlobal')

    try {
      await payload.updateGlobal({
        slug: 'settings',
        data: { siteName: 'spied' },
        overrideAccess: true,
      })
      await payload.findGlobal({ slug: 'settings', depth: 0, overrideAccess: true })

      expect(findGlobal).toHaveBeenCalledTimes(2)
    } finally {
      findGlobal.mockRestore()
    }
  })

  test('should run the update hooks of a global with hooks', async ({ payload }) => {
    await payload.updateGlobal({ slug: 'hooked', data: { value: 'a' }, overrideAccess: true })
    const hitsBefore = updateGlobalHits()

    const updated = await payload.updateGlobal({
      slug: 'hooked',
      data: { value: 'b' },
      overrideAccess: true,
    })

    expect(updated.value).toBe('b!')
    expect(updateGlobalHits()).toBe(hitsBefore)
  })
})

/**
 * REST and GraphQL reach the global operations without `overrideAccess` (the globals' compiled
 * access, `withBaseAccess`-wrapped by sanitization): guard sampling verifies the first calls.
 */
test.suite('fuse-globals rest and graphql', { config: './config.ts' }, () => {
  test('should read and update a global over REST', async ({ payload, restClient }) => {
    await seed(payload)
    const readHitsBefore = findGlobalHits()
    const writeHitsBefore = updateGlobalHits()

    for (let i = 0; i < 40; i++) {
      const read = await (await restClient.GET('/globals/settings')).json()
      const response = await restClient.POST('/globals/settings', {
        body: JSON.stringify({ postsPerPage: i }),
      })
      const { result } = await response.json()

      expect(read.siteName).toBe('perf')
      expect(response.status).toBe(200)
      expect(result.postsPerPage).toBe(i)
      expect(result).not.toHaveProperty('id')
    }

    if (isFused()) {
      expect(findGlobalHits() - readHitsBefore).toBeGreaterThan(0)
    }
    if (isFusedWrites()) {
      expect(updateGlobalHits() - writeHitsBefore).toBeGreaterThan(0)
    }
  })

  test('should read and update a global over GraphQL', async ({ payload, restClient }) => {
    await seed(payload)

    for (let i = 0; i < 40; i++) {
      const read = await (
        await restClient.GRAPHQL_POST({
          body: JSON.stringify({ query: '{ Setting { siteName postsPerPage } }' }),
        })
      ).json()
      const updated = await (
        await restClient.GRAPHQL_POST({
          body: JSON.stringify({
            query: `mutation { updateSetting(data: { postsPerPage: ${i} }) { postsPerPage } }`,
          }),
        })
      ).json()

      expect(read.data.Setting.siteName).toBe('perf')
      expect(updated.data.updateSetting.postsPerPage).toBe(i)
    }
  })
})
