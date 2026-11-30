import type { Payload } from 'payload'

import { expect } from 'vitest'

import { fuseWriteStats } from '../../../packages/engine-rs/src/fuse-write/index.js'
import { test } from '../../__helpers/int/vitest.js'

/** Whether the fused writes run in this process (the Rust engine with them on). */
const isFused = () =>
  process.env.PAYLOAD_ENGINE !== 'ts' &&
  process.env.PAYLOAD_RS_FUSE_WRITES !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_AUTH !== 'off'

const hits = (name: 'logout' | 'refresh') => fuseWriteStats.hits[name] ?? 0

const password = 'fuse-auth-password'

/**
 * Upstream's refresh and logout (auth/operations/refresh.ts, logout.ts) through REST and GraphQL,
 * which the fused session updates reproduce (FUSED_WRITES.md section 15). Run with
 * `PAYLOAD_RS_FUSE_WRITES=shadow` every refresh and logout here is also compared with the exact
 * lane (results, stored documents, clock readings).
 */
const createUser = async (payload: Payload, slug: string, email: string, data = {}) => {
  await payload.create({
    collection: slug,
    data: { email, password, ...data },
    overrideAccess: true,
  })
  return payload.login({ collection: slug, data: { email, password } })
}

const storedSessions = async (payload: Payload, slug: string, id: number | string) => {
  const user = await payload.db.findOne<{ sessions?: { expiresAt: string; id: string }[] }>({
    collection: slug,
    where: { id: { equals: id } },
  })
  return user?.sessions ?? []
}

test.suite('fuse-auth sessions', { config: './config.ts' }, () => {
  test('should refresh a token and extend its session', async ({ payload, restClient }) => {
    const { token, user } = await createUser(payload, 'users', 'refresh@payloadcms.com', {
      name: 'Ada',
    })
    const before = await storedSessions(payload, 'users', user.id)
    const hitsBefore = hits('refresh')

    const response = await restClient.POST('/users/refresh-token', {
      headers: { Authorization: `JWT ${token}` },
    })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.refreshedToken).toEqual(expect.any(String))
    expect(body.user).toMatchObject({
      collection: 'users',
      email: 'refresh@payloadcms.com',
      id: user.id,
      name: 'Ada',
    })
    expect(body.user).not.toHaveProperty('hash')
    const after = await storedSessions(payload, 'users', user.id)
    expect(after).toHaveLength(before.length)
    expect(new Date(after[0]!.expiresAt).getTime()).toBeGreaterThanOrEqual(
      new Date(before[0]!.expiresAt).getTime(),
    )
    if (isFused()) {
      expect(hits('refresh') - hitsBefore).toBe(1)
    }
  })

  test('should drop expired sessions on refresh', async ({ payload, restClient }) => {
    const { token, user } = await createUser(payload, 'members', 'expired@payloadcms.com', {
      links: [{ label: 'home', url: '/' }],
      profile: { bio: 'bio', joined: '2020-01-01T00:00:00.000Z' },
      role: 'editor',
      score: 1.5,
    })
    const current = await storedSessions(payload, 'members', user.id)
    await payload.db.updateOne({
      id: user.id,
      collection: 'members',
      data: {
        sessions: [
          {
            id: 'expired',
            createdAt: new Date('2020-01-01T00:00:00.000Z'),
            expiresAt: new Date('2020-01-01T01:00:00.000Z'),
          },
          ...current,
        ],
      },
      returning: false,
    })
    const hitsBefore = hits('refresh')

    const response = await restClient.POST('/members/refresh-token', {
      headers: { Authorization: `JWT ${token}` },
    })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.user.profile).toStrictEqual({ bio: 'bio', joined: '2020-01-01T00:00:00.000Z' })
    const after = await storedSessions(payload, 'members', user.id)
    expect(after.map(({ id }) => id)).toStrictEqual(current.map(({ id }) => id))
    if (isFused()) {
      expect(hits('refresh') - hitsBefore).toBe(1)
    }
  })

  test('should refresh through GraphQL', async ({ payload, restClient }) => {
    const { token } = await createUser(payload, 'users', 'graphql@payloadcms.com')
    const hitsBefore = hits('refresh')

    const { data } = await restClient
      .GRAPHQL_POST({
        body: JSON.stringify({
          query: `mutation { refreshTokenUser { refreshedToken user { email } } }`,
        }),
        headers: { Authorization: `JWT ${token}` },
      })
      .then((res) => res.json())

    expect(data.refreshTokenUser.refreshedToken).toEqual(expect.any(String))
    expect(data.refreshTokenUser.user.email).toBe('graphql@payloadcms.com')
    if (isFused()) {
      expect(hits('refresh') - hitsBefore).toBe(1)
    }
  })

  test('should log out one session', async ({ payload, restClient }) => {
    const first = await createUser(payload, 'members', 'logout@payloadcms.com')
    const second = await payload.login({
      collection: 'members',
      data: { email: 'logout@payloadcms.com', password },
    })
    expect(await storedSessions(payload, 'members', first.user.id)).toHaveLength(2)
    const hitsBefore = hits('logout')

    const response = await restClient.POST('/members/logout', {
      headers: { Authorization: `JWT ${first.token}` },
    })

    expect(response.status).toBe(200)
    const after = await storedSessions(payload, 'members', first.user.id)
    expect(after).toHaveLength(1)
    const refreshed = await restClient.POST('/members/refresh-token', {
      headers: { Authorization: `JWT ${second.token}` },
    })
    expect(refreshed.status).toBe(200)
    if (isFused()) {
      expect(hits('logout') - hitsBefore).toBe(1)
    }
  })

  test('should log out every session', async ({ payload, restClient }) => {
    const first = await createUser(payload, 'users', 'all@payloadcms.com')
    await payload.login({ collection: 'users', data: { email: 'all@payloadcms.com', password } })
    const hitsBefore = hits('logout')

    const response = await restClient.POST('/users/logout?allSessions=true', {
      headers: { Authorization: `JWT ${first.token}` },
    })

    expect(response.status).toBe(200)
    expect(await storedSessions(payload, 'users', first.user.id)).toStrictEqual([])
    if (isFused()) {
      expect(hits('logout') - hitsBefore).toBe(1)
    }
  })

  test('should refuse a refresh of a logged out session', async ({ payload, restClient }) => {
    const { token } = await createUser(payload, 'users', 'gone@payloadcms.com')
    await restClient.POST('/users/logout', { headers: { Authorization: `JWT ${token}` } })

    const response = await restClient.POST('/users/refresh-token', {
      headers: { Authorization: `JWT ${token}` },
    })

    expect(response.status).toBe(403)
  })

  test('should run hooked collections on the exact lane', async ({ payload, restClient }) => {
    const { token, user } = await createUser(payload, 'hooked', 'hooked@payloadcms.com')
    const refreshesBefore = hits('refresh')
    const logoutsBefore = hits('logout')

    const refreshed = await restClient.POST('/hooked/refresh-token', {
      headers: { Authorization: `JWT ${token}` },
    })
    const loggedOut = await restClient.POST('/hooked/logout', {
      headers: { Authorization: `JWT ${token}` },
    })

    expect(refreshed.status).toBe(200)
    expect(loggedOut.status).toBe(200)
    expect(await storedSessions(payload, 'hooked', user.id)).toStrictEqual([])
    expect(hits('refresh')).toBe(refreshesBefore)
    expect(hits('logout')).toBe(logoutsBefore)
  })

  test('should fuse refreshes with compiled field read access', async ({ payload, restClient }) => {
    const { token, user } = await createUser(payload, 'readers', 'reader@payloadcms.com', {
      secret: 'kept',
    })
    const refreshesBefore = hits('refresh')
    const logoutsBefore = hits('logout')

    const refreshed = await restClient.POST('/readers/refresh-token', {
      headers: { Authorization: `JWT ${token}` },
    })
    const body = await refreshed.json()
    const loggedOut = await restClient.POST('/readers/logout', {
      headers: { Authorization: `JWT ${token}` },
    })

    expect(body.user.secret).toBe('kept')
    expect(loggedOut.status).toBe(200)
    expect(await storedSessions(payload, 'readers', user.id)).toStrictEqual([])
    if (isFused()) {
      expect(hits('refresh') - refreshesBefore).toBe(1)
      expect(hits('logout') - logoutsBefore).toBe(1)
    }
  })

  test('should keep refreshes with uncompiled field read access exact', async ({
    payload,
    restClient,
  }) => {
    const { token } = await createUser(payload, 'opted', 'opted@payloadcms.com', {
      secret: 'kept',
    })
    const refreshesBefore = hits('refresh')

    const refreshed = await restClient.POST('/opted/refresh-token', {
      headers: { Authorization: `JWT ${token}` },
    })
    const body = await refreshed.json()

    expect(body.user.secret).toBe('kept')
    expect(hits('refresh')).toBe(refreshesBefore)
  })
})
