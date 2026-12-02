import type { CollectionConfig, GlobalConfig } from 'payload'

import os from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/** Where the `media` uploads go (the spec removes it). */
export const mediaDir = path.join(os.tmpdir(), `graphql-lane-media-${process.pid}`)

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
 * For the byte lane (FUSE_CONTRACT.md section 13): `measures` (every scalar kind, localized fields,
 * nested groups / arrays / a named tab), `drafted` (drafts), `secrets` (read access denied in
 * German) and `plain` (Payload's default access); the config is localized (`en`, `de`).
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
  // the byte lane (FUSE_CONTRACT.md section 13): scalars of every kind, nested groups / arrays /
  // named tabs, localized fields, enums
  {
    slug: 'measures',
    graphQL: { pluralName: 'Measures', singularName: 'Measure' },
    access: { read: () => true },
    fields: [
      { name: 'title', type: 'text', localized: true, required: true },
      { name: 'count', type: 'number' },
      { name: 'ratio', type: 'number' },
      { name: 'big', type: 'number' },
      { name: 'neg', type: 'number' },
      { name: 'when', type: 'date' },
      { name: 'flag', type: 'checkbox' },
      { name: 'kind', type: 'select', options: ['a', 'b', 'c-d'] },
      { name: 'kinds', type: 'select', hasMany: true, options: ['a', 'b', 'c-d'] },
      { name: 'labels', type: 'text', hasMany: true },
      { name: 'scores', type: 'number', hasMany: true },
      { name: 'loc', type: 'point' },
      { name: 'data', type: 'json' },
      { name: 'note', type: 'textarea' },
      { name: 'code', type: 'code' },
      { name: 'mail', type: 'email' },
      { name: 'localNote', type: 'text', localized: true },
      {
        name: 'info',
        type: 'group',
        fields: [
          { name: 'level', type: 'number' },
          { name: 'deep', type: 'group', fields: [{ name: 'text', type: 'text' }] },
          {
            name: 'items',
            type: 'array',
            fields: [
              { name: 'n', type: 'number' },
              { name: 'when', type: 'date' },
            ],
          },
        ],
      },
      {
        name: 'rows',
        type: 'array',
        fields: [
          { name: 'label', type: 'text', required: true },
          { name: 'sub', type: 'group', fields: [{ name: 'v', type: 'number' }] },
        ],
      },
      { type: 'tabs', tabs: [{ name: 'tab', fields: [{ name: 'x', type: 'text' }] }] },
    ],
  },
  {
    slug: 'drafted',
    graphQL: { pluralName: 'DraftedDocs', singularName: 'Drafted' },
    access: { read: () => true },
    fields: [{ name: 'title', type: 'text' }],
    versions: { drafts: true },
  },
  {
    slug: 'secrets',
    graphQL: { pluralName: 'Secrets', singularName: 'Secret' },
    // denied in German
    access: { read: ({ req }) => req.locale !== 'de' },
    fields: [{ name: 'title', type: 'text' }],
  },
  // Payload's default access: a user reads
  {
    slug: 'plain',
    fields: [{ name: 'title', type: 'text' }],
    graphQL: { pluralName: 'Plains', singularName: 'Plain' },
  },
  // the byte lane's relationship fields (FUSE_CONTRACT.md section 14): `reviews` relate to
  // `people` (compiled access, field access, localized fields, relationships to themselves, an
  // upload), `labels` (read access as a where), `vaults` (denied), `media` (uploads), and the
  // collections above (drafts, recorded access, default access, denied in German)
  {
    slug: 'people',
    graphQL: { pluralName: 'People', singularName: 'Person' },
    access: { read: () => true },
    fields: [
      { name: 'name', type: 'text' },
      { name: 'bio', type: 'text', localized: true },
      { name: 'secretNote', type: 'text', access: { read: ({ req }) => Boolean(req.user) } },
      { name: 'hiddenNote', type: 'text', hidden: true },
      { name: 'friend', type: 'relationship', relationTo: 'people' },
      { name: 'friends', type: 'relationship', hasMany: true, relationTo: 'people' },
      { name: 'avatar', type: 'upload', relationTo: 'media' },
      {
        name: 'profile',
        type: 'group',
        fields: [{ name: 'buddy', type: 'relationship', relationTo: 'people' }],
      },
      // the nested finds' `sanitizeJoinQuery` calls the read access of `reviews`
      { name: 'reviewsOf', type: 'join', collection: 'reviews', on: 'person' },
    ],
  },
  {
    slug: 'labels',
    graphQL: { pluralName: 'Labels', singularName: 'Label' },
    access: { read: () => ({ hidden: { not_equals: true } }) },
    fields: [
      { name: 'name', type: 'text' },
      { name: 'hidden', type: 'checkbox' },
    ],
  },
  {
    slug: 'vaults',
    graphQL: { pluralName: 'Vaults', singularName: 'Vault' },
    access: { read: () => false },
    fields: [{ name: 'name', type: 'text' }],
  },
  {
    slug: 'media',
    access: { read: () => true },
    fields: [{ name: 'alt', type: 'text' }],
    upload: { staticDir: mediaDir },
  },
  {
    slug: 'reviews',
    graphQL: { pluralName: 'Reviews', singularName: 'Review' },
    access: { read: () => true },
    fields: [
      { name: 'title', type: 'text' },
      { name: 'summary', type: 'text', localized: true },
      { name: 'person', type: 'relationship', relationTo: 'people' },
      { name: 'people', type: 'relationship', hasMany: true, relationTo: 'people' },
      { name: 'subject', type: 'relationship', relationTo: ['people', 'labels'] },
      { name: 'subjects', type: 'relationship', hasMany: true, relationTo: ['people', 'labels'] },
      { name: 'label', type: 'relationship', relationTo: 'labels' },
      { name: 'labels', type: 'relationship', hasMany: true, relationTo: 'labels' },
      { name: 'vault', type: 'relationship', relationTo: 'vaults' },
      { name: 'image', type: 'upload', relationTo: 'media' },
      { name: 'draftedDoc', type: 'relationship', relationTo: 'drafted' },
      { name: 'author', type: 'relationship', relationTo: 'authors' },
      { name: 'plainDoc', type: 'relationship', relationTo: 'plain' },
      { name: 'secret', type: 'relationship', relationTo: 'secrets' },
      { name: 'localPerson', type: 'relationship', localized: true, relationTo: 'people' },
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
      { name: 'featured', type: 'relationship', hasMany: true, relationTo: 'people' },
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
    localization: { defaultLocale: 'en', fallback: true, locales: ['en', 'de'] },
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
