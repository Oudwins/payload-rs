import type { CollectionConfig, GlobalConfig } from 'payload'

import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * The GraphQL request path of the Rust engine (packages/next/src/routes/graphql/handler.ts,
 * `PAYLOAD_RS_GRAPHQL`) against upstream's: `posts` with scalars, a JSON field, a relationship and a
 * hasMany relationship, a `categories` collection whose read access is a query, and a global.
 */
export const collections: CollectionConfig[] = [
  {
    slug: 'posts',
    access: { create: () => true, read: () => true, update: () => true },
    fields: [
      { name: 'title', type: 'text', required: true },
      { name: 'views', type: 'number' },
      { name: 'meta', type: 'json' },
      { name: 'stage', type: 'select', options: ['draft', 'live'] },
      { name: 'author', type: 'relationship', relationTo: 'authors' },
      { name: 'categories', type: 'relationship', hasMany: true, relationTo: 'categories' },
    ],
  },
  {
    slug: 'authors',
    access: { read: () => true },
    fields: [{ name: 'name', type: 'text' }],
  },
  {
    slug: 'categories',
    access: { read: () => ({ name: { not_equals: 'hidden' } }) },
    fields: [{ name: 'name', type: 'text' }],
  },
]

export const globals: GlobalConfig[] = [
  {
    slug: 'settings',
    access: { read: () => true, update: () => true },
    fields: [
      { name: 'siteName', type: 'text' },
      { name: 'postsPerPage', type: 'number' },
    ],
  },
]

export default buildConfigWithDefaults({
  suite: 'graphql-lane',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections,
    globals,
  },
})
