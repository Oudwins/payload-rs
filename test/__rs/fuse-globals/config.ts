import type { CollectionConfig, GlobalConfig } from 'payload'

import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Globals in the fused lanes (FUSE_CONTRACT.md section 10, FUSED_WRITES.md section 14), shaped
 * like the perf suite's `settings` global: `settings` has versions (`max: 3`) and a relationship to
 * `posts`; `site` has no versions, defaults, a group and an array, a hidden field and compiled
 * read / update access; `linked` relates to `notes`, whose hook the fused population does not
 * serve; `hooked` has a global hook (ineligible: the exact lane).
 */
export const collections: CollectionConfig[] = [
  {
    slug: 'posts',
    fields: [
      { name: 'title', type: 'text' },
      { name: 'author', type: 'relationship', relationTo: 'authors' },
    ],
  },
  {
    slug: 'authors',
    fields: [{ name: 'name', type: 'text' }],
  },
  {
    // a collection hook: the fused reads do not serve it (a global's population of it bails)
    slug: 'notes',
    fields: [{ name: 'text', type: 'text' }],
    hooks: { afterRead: [({ doc }) => ({ ...doc, text: `${doc.text ?? ''}?` })] },
  },
]

export const globals: GlobalConfig[] = [
  {
    slug: 'settings',
    access: { read: () => true, readVersions: () => true, update: () => true },
    fields: [
      { name: 'siteName', type: 'text' },
      { name: 'postsPerPage', type: 'number' },
      { name: 'featured', type: 'relationship', relationTo: 'posts' },
    ],
    versions: { max: 3 },
  },
  {
    slug: 'site',
    access: { read: () => true, update: () => true },
    fields: [
      { name: 'title', type: 'text', defaultValue: 'untitled' },
      { name: 'enabled', type: 'checkbox', defaultValue: true },
      { name: 'secret', type: 'text', hidden: true },
      {
        name: 'meta',
        type: 'group',
        fields: [
          { name: 'description', type: 'textarea' },
          { name: 'count', type: 'number', defaultValue: 0 },
        ],
      },
      {
        name: 'links',
        type: 'array',
        fields: [
          { name: 'label', type: 'text' },
          { name: 'post', type: 'relationship', relationTo: 'posts' },
        ],
      },
      { name: 'tags', type: 'select', hasMany: true, options: ['a', 'b', 'c'] },
    ],
  },
  {
    slug: 'linked',
    fields: [{ name: 'note', type: 'relationship', relationTo: 'notes' }],
    versions: { max: 2 },
  },
  {
    slug: 'hooked',
    fields: [{ name: 'value', type: 'text' }],
    hooks: { afterRead: [({ doc }) => ({ ...doc, value: `${doc.value ?? ''}!` })] },
  },
]

export default buildConfigWithDefaults({
  suite: 'fuse-globals',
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
