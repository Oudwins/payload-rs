import type { CollectionConfig } from 'payload'

import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Auth collections in the fused session updates of refresh and logout (FUSED_WRITES.md section
 * 15): `users` is the perf suite's; `members` adds a group, an array, dates, a select and a
 * relationship (auth depth 0); `hooked` has an `afterRefresh` and an `afterLogout` hook
 * (ineligible: the exact lane); `readers` has a field with a compiled read access (a user
 * function in `applyUserReadAccess`: fused since WP-AX), `opted` the same function opted out of
 * compilation (refresh stays exact, logout is fused). The auth collections' creates and updates
 * (FUSED_WRITES.md section 16) use `users` and `members` (account locks: `maxLoginAttempts`).
 */
export const collections: CollectionConfig[] = [
  {
    slug: 'users',
    access: { read: () => true },
    auth: true,
    fields: [{ name: 'name', type: 'text' }],
  },
  {
    slug: 'members',
    auth: { depth: 0, maxLoginAttempts: 3, tokenExpiration: 600 },
    fields: [
      { name: 'name', type: 'text' },
      {
        name: 'profile',
        type: 'group',
        fields: [
          { name: 'bio', type: 'textarea' },
          { name: 'joined', type: 'date' },
        ],
      },
      {
        name: 'links',
        type: 'array',
        fields: [
          { name: 'label', type: 'text' },
          { name: 'url', type: 'text' },
        ],
      },
      { name: 'role', type: 'select', options: ['admin', 'editor'] },
      { name: 'favorite', type: 'relationship', relationTo: 'notes' },
      { name: 'score', type: 'number' },
    ],
  },
  {
    slug: 'hooked',
    auth: true,
    fields: [{ name: 'name', type: 'text' }],
    hooks: {
      afterLogout: [() => undefined],
      afterRefresh: [() => undefined],
    },
  },
  {
    slug: 'readers',
    auth: true,
    fields: [{ name: 'secret', type: 'text', access: { read: ({ req }) => Boolean(req.user) } }],
  },
  {
    slug: 'opted',
    auth: true,
    fields: [
      {
        name: 'secret',
        type: 'text',
        access: {
          read: ({ req, skipCompilation }) => {
            skipCompilation()
            return Boolean(req.user)
          },
        },
      },
    ],
  },
  {
    slug: 'notes',
    fields: [{ name: 'text', type: 'text' }],
  },
]

export default buildConfigWithDefaults({
  suite: 'fuse-auth',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
      user: 'users',
    },
    collections,
  },
})
