import type { CollectionConfig, GlobalConfig } from 'payload'

import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * What user code observed while GraphQL read (access calls, hook arguments), in call order: the
 * projected reads (FUSE_CONTRACT.md section 12) must leave it as upstream's path does.
 */
export const observed: string[] = Reflect.get(globalThis, Symbol.for('graphql-lane.observed')) ?? []
Reflect.set(globalThis, Symbol.for('graphql-lane.observed'), observed)

/**
 * The GraphQL request path of the Rust engine (packages/next/src/routes/graphql/handler.ts,
 * `PAYLOAD_RS_GRAPHQL`) against upstream's: `posts` with scalars, a JSON field, a relationship and a
 * hasMany relationship, a `categories` collection whose read access is a query, and a global.
 * For the read projections: `posts` also has a group, a named tab, an unnamed tab, a collapsible
 * and a row, an array, blocks, rich text, a field whose GraphQL name differs from its name and a
 * join of `comments`; `authors` (read access observed) link back to `posts`; `notes` has read
 * hooks that see the whole document.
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
      { name: 'sub-title', type: 'text' },
      {
        name: 'details',
        type: 'group',
        fields: [
          { name: 'summary', type: 'text' },
          { name: 'inner', type: 'group', fields: [{ name: 'depth', type: 'number' }] },
        ],
      },
      {
        type: 'tabs',
        tabs: [
          { name: 'extra', fields: [{ name: 'note', type: 'text' }] },
          { fields: [{ name: 'flat', type: 'text' }], label: 'Flat' },
        ],
      },
      {
        type: 'collapsible',
        fields: [{ type: 'row', fields: [{ name: 'rowed', type: 'number' }] }],
        label: 'More',
      },
      { name: 'tags', type: 'array', fields: [{ name: 'label', type: 'text' }] },
      {
        name: 'layout',
        type: 'blocks',
        blocks: [
          { slug: 'quote', fields: [{ name: 'text', type: 'text' }] },
          { slug: 'figure', fields: [{ name: 'caption', type: 'text' }] },
        ],
      },
      { name: 'content', type: 'richText' },
      { name: 'comments', type: 'join', collection: 'comments', on: 'post' },
    ],
  },
  {
    slug: 'authors',
    access: {
      read: ({ req }) => {
        observed.push(`authors:read:${req.payloadAPI}`)
        return true
      },
    },
    fields: [
      { name: 'name', type: 'text' },
      { name: 'bestPost', type: 'relationship', relationTo: 'posts' },
    ],
  },
  {
    slug: 'categories',
    access: { read: () => ({ name: { not_equals: 'hidden' } }) },
    fields: [{ name: 'name', type: 'text' }],
  },
  {
    slug: 'comments',
    access: { read: () => true },
    fields: [
      { name: 'text', type: 'text' },
      { name: 'post', type: 'relationship', relationTo: 'posts' },
    ],
  },
  {
    slug: 'notes',
    access: { read: () => true },
    fields: [
      { name: 'title', type: 'text' },
      {
        name: 'body',
        type: 'text',
        hooks: {
          afterRead: [
            ({ siblingData, value }) => {
              observed.push(`notes.body:afterRead:${Object.keys(siblingData).join(',')}`)
              return value
            },
          ],
        },
      },
    ],
    hooks: {
      afterRead: [
        ({ doc }) => {
          observed.push(`notes:afterRead:${Object.keys(doc).join(',')}`)
          return doc
        },
      ],
    },
  },
]

export const globals: GlobalConfig[] = [
  {
    slug: 'settings',
    access: { read: () => true, update: () => true },
    fields: [
      { name: 'siteName', type: 'text' },
      { name: 'postsPerPage', type: 'number' },
      { name: 'footer', type: 'group', fields: [{ name: 'line', type: 'text' }] },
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
    graphQL: {
      queries: (_GraphQL, { Query }) => ({
        // a custom query returning the built-in resolver's result, after reading every key of it
        PostsSeen: {
          type: Query.fields.Posts.type,
          args: Query.fields.Posts.args,
          resolve: async (source, args, context, info) => {
            const result = await Query.fields.Posts.resolve(source, args, context, info)
            for (const doc of result.docs) {
              observed.push(`PostsSeen:${Object.keys(doc).join(',')}`)
            }
            return result
          },
        },
      }),
    },
  },
})
