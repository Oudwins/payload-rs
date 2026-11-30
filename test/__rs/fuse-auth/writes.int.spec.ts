import type { Payload } from 'payload'

import { Types } from 'mongoose'
import { expect } from 'vitest'

import { test } from '../../__helpers/int/vitest.js'

/**
 * Auth collections' creates and updates on the fused lane (FUSED_WRITES.md section 17): the
 * registered-email lookup and the password hash of a create, the email's lowercase / trim hook,
 * a password update's new hash and kept session, the account lock fields. Run with
 * `PAYLOAD_RS_FUSE_WRITES=shadow` every fused write here is also run on the exact lane and
 * compared (results, the stored BSON, the readings, the salt); the last test checks that the
 * lane served them and found no difference.
 */
type FuseWriteStats = {
  bails: Record<string, number>
  diffs: number
  hits: Record<string, number>
}

const fuseWriteStats = (): FuseWriteStats | undefined =>
  Reflect.get(globalThis, Symbol.for('@payloadcms/engine-rs/fuse-write-stats'))

const isLaneOn = () =>
  process.env.PAYLOAD_ENGINE !== 'ts' &&
  process.env.PAYLOAD_RS_FUSE_WRITES !== 'off' &&
  process.env.PAYLOAD_RS_FUSE_AUTH_COLLECTIONS !== 'off'

const hits = (name: string) => fuseWriteStats()?.hits[name] ?? 0

const password = 'fuse-auth-password'

/** The stored user document as the server holds it (BSON types kept). */
const storedUser = async (payload: Payload, slug: string, id: number | string) =>
  payload.db.connection
    .collection(payload.db.collections[slug]!.collection.name)
    .findOne({ _id: new Types.ObjectId(String(id)) })

const hashPattern = /^pbkdf2-sha256-(?:100k-)?v1:[0-9a-f]{64}$/

test.suite('fuse-auth writes', { config: './config.ts' }, () => {
  test('should create a user with a hashed password', async ({ payload }) => {
    const before = hits('create')

    const user = await payload.create({
      collection: 'users',
      data: { name: 'Ada', email: '  Ada@PayloadCMS.com ', password },
      overrideAccess: true,
    })

    expect(user).toMatchObject({ collection: 'users', email: 'ada@payloadcms.com', name: 'Ada' })
    expect(user).not.toHaveProperty('hash')
    expect(user).not.toHaveProperty('salt')
    expect(user).not.toHaveProperty('password')
    const stored = await storedUser(payload, 'users', user.id)
    expect(stored?.email).toBe('ada@payloadcms.com')
    expect(stored?.hash).toMatch(hashPattern)
    expect(stored?.salt).toMatch(/^[0-9a-f]{64}$/)
    expect(stored).not.toHaveProperty('password')
    expect(stored?.loginAttempts).toBe(0)
    expect(stored?.createdAt).toBeInstanceOf(Date)
    const { user: loggedIn } = await payload.login({
      collection: 'users',
      data: { email: 'ada@payloadcms.com', password },
    })
    expect(loggedIn.id).toBe(user.id)
    if (isLaneOn()) {
      expect(hits('create') - before).toBe(1)
    }
  })

  test('should refuse a registered email like upstream', async ({ payload }) => {
    await payload.create({
      collection: 'users',
      data: { email: 'taken@payloadcms.com', password },
      overrideAccess: true,
    })
    const before = hits('create')

    await expect(
      payload.create({
        collection: 'users',
        data: { email: 'Taken@PayloadCMS.com', password },
        overrideAccess: true,
      }),
    ).rejects.toThrow('The following field is invalid: email')
    expect(hits('create')).toBe(before)
  })

  test('should refuse an invalid password like upstream', async ({ payload }) => {
    await expect(
      payload.create({
        collection: 'users',
        data: { email: 'short@payloadcms.com', password: 'ab' },
        overrideAccess: true,
      }),
    ).rejects.toThrow('The following field is invalid: password')
    await expect(
      payload.create({
        collection: 'users',
        data: { email: 'missing@payloadcms.com' },
        overrideAccess: true,
      }),
    ).rejects.toThrow('The following field is invalid: password')
  })

  test('should create a user through REST without the hidden fields', async ({
    payload,
    restClient,
  }) => {
    const { token } = await payload
      .create({
        collection: 'users',
        data: { email: 'admin@payloadcms.com', password },
        overrideAccess: true,
      })
      .then(() =>
        payload.login({ collection: 'users', data: { email: 'admin@payloadcms.com', password } }),
      )

    const response = await restClient.POST('/members', {
      body: JSON.stringify({
        email: 'member@payloadcms.com',
        hash: 'forged',
        lockUntil: '2099-01-01T00:00:00.000Z',
        loginAttempts: 9,
        name: 'Member',
        password,
        profile: { bio: 'bio', joined: '2020-01-01T00:00:00.000Z' },
      }),
      headers: { Authorization: `JWT ${token}` },
    })
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body.doc).toMatchObject({ email: 'member@payloadcms.com', name: 'Member' })
    const stored = await storedUser(payload, 'members', body.doc.id)
    // field access (`create: () => false`) drops what the request sent for these
    expect(stored?.hash).toMatch(hashPattern)
    expect(stored?.loginAttempts).toBe(0)
    expect(stored).not.toHaveProperty('lockUntil')
    expect(stored?.profile?.joined).toBeInstanceOf(Date)
  })

  test('should update a user and keep its password', async ({ payload }) => {
    const user = await payload.create({
      collection: 'users',
      data: { email: 'keep@payloadcms.com', password },
      overrideAccess: true,
    })
    const before = await storedUser(payload, 'users', user.id)
    const hitsBefore = hits('updateByID')

    const updated = await payload.update({
      id: user.id,
      collection: 'users',
      data: { name: 'Kept', email: 'Kept@PayloadCMS.com' },
      overrideAccess: true,
    })

    expect(updated).toMatchObject({
      collection: 'users',
      email: 'kept@payloadcms.com',
      name: 'Kept',
    })
    expect(updated).not.toHaveProperty('hash')
    const after = await storedUser(payload, 'users', user.id)
    expect(after?.hash).toBe(before?.hash)
    expect(after?.salt).toBe(before?.salt)
    expect(after?.updatedAt.getTime()).toBeGreaterThanOrEqual(before?.updatedAt.getTime())
    if (isLaneOn()) {
      expect(hits('updateByID') - hitsBefore).toBe(1)
    }
  })

  test('should update a password and end the sessions', async ({ payload }) => {
    const user = await payload.create({
      collection: 'users',
      data: { email: 'rotate@payloadcms.com', password },
      overrideAccess: true,
    })
    await payload.login({ collection: 'users', data: { email: 'rotate@payloadcms.com', password } })
    const before = await storedUser(payload, 'users', user.id)
    expect(before?.sessions).toHaveLength(1)
    const hitsBefore = hits('updateByID')

    await payload.update({
      id: user.id,
      collection: 'users',
      data: { password: 'a-new-password' },
      overrideAccess: true,
    })

    const after = await storedUser(payload, 'users', user.id)
    expect(after?.hash).toMatch(hashPattern)
    expect(after?.hash).not.toBe(before?.hash)
    expect(after?.salt).not.toBe(before?.salt)
    expect(after?.sessions).toStrictEqual([])
    expect(after).not.toHaveProperty('password')
    await expect(
      payload.login({ collection: 'users', data: { email: 'rotate@payloadcms.com', password } }),
    ).rejects.toThrow()
    await payload.login({
      collection: 'users',
      data: { email: 'rotate@payloadcms.com', password: 'a-new-password' },
    })
    if (isLaneOn()) {
      expect(hits('updateByID') - hitsBefore).toBe(1)
    }
  })

  test('should keep the current session on its own password update', async ({ payload }) => {
    const user = await payload.create({
      collection: 'members',
      data: { email: 'own@payloadcms.com', password },
      overrideAccess: true,
    })
    await payload.login({ collection: 'members', data: { email: 'own@payloadcms.com', password } })
    const { token } = await payload.login({
      collection: 'members',
      data: { email: 'own@payloadcms.com', password },
    })
    expect((await storedUser(payload, 'members', user.id))?.sessions).toHaveLength(2)
    const sid = JSON.parse(Buffer.from(token!.split('.')[1]!, 'base64url').toString()).sid
    const hitsBefore = hits('updateByID')

    // as the user itself (the JWT strategy's `req.user`; with `overrideAccess`: guard sampling
    // runs a compiled access function's first calls on the exact lane)
    const updated = await payload.update({
      id: user.id,
      collection: 'members',
      data: { name: 'Own', password: 'another-password' },
      overrideAccess: true,
      user: { ...user, _sid: sid, collection: 'members' },
    })

    expect(updated).toMatchObject({ id: user.id, name: 'Own' })
    expect(updated).not.toHaveProperty('hash')
    const after = await storedUser(payload, 'members', user.id)
    expect(after?.sessions.map((session: { id: string }) => session.id)).toStrictEqual([sid])
    expect(after?.name).toBe('Own')
    if (isLaneOn()) {
      expect(hits('updateByID') - hitsBefore).toBe(1)
    }
  })

  test('should write the account lock fields', async ({ payload }) => {
    const user = await payload.create({
      collection: 'members',
      data: { email: 'locked@payloadcms.com', password },
      overrideAccess: true,
    })

    await payload.update({
      id: user.id,
      collection: 'members',
      data: { lockUntil: '2099-01-01T00:00:00.000Z', loginAttempts: 3 },
      overrideAccess: true,
    })

    const stored = await storedUser(payload, 'members', user.id)
    expect(stored?.lockUntil).toStrictEqual(new Date('2099-01-01T00:00:00.000Z'))
    expect(stored?.loginAttempts).toBe(3)
    await expect(
      payload.login({ collection: 'members', data: { email: 'locked@payloadcms.com', password } }),
    ).rejects.toThrow()
    await payload.unlock({
      collection: 'members',
      data: { email: 'locked@payloadcms.com' },
      overrideAccess: true,
    })
    const unlocked = await storedUser(payload, 'members', user.id)
    expect(unlocked?.loginAttempts).toBe(0)
  })

  test('should keep reset tokens of forgotPassword', async ({ payload }) => {
    await payload.create({
      collection: 'users',
      data: { email: 'forgot@payloadcms.com', password },
      overrideAccess: true,
    })

    const token = await payload.forgotPassword({
      collection: 'users',
      data: { email: 'forgot@payloadcms.com' },
      disableEmail: true,
    })

    expect(token).toEqual(expect.any(String))
    await payload.resetPassword({
      collection: 'users',
      data: { password: 'reset-password', token: String(token) },
      overrideAccess: true,
    })
    await payload.login({
      collection: 'users',
      data: { email: 'forgot@payloadcms.com', password: 'reset-password' },
    })
  })

  test('should have served auth writes without lane differences', () => {
    if (!isLaneOn()) {
      return
    }
    const stats = fuseWriteStats()

    expect(stats?.hits.create, JSON.stringify(stats)).toBeGreaterThan(0)
    expect(stats?.hits.updateByID, JSON.stringify(stats)).toBeGreaterThan(0)
    expect(stats?.diffs).toBe(0)
  })
})
