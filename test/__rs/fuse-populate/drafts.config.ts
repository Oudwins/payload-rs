import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Draft reads in the fused lanes (FUSE_CONTRACT.md sections 8 and 9), shaped like the perf suite's
 * complex shape: `articles` has drafts, `writers` joins the `articles` that point to them, and
 * `articles` relates to `writers`; `notes` has drafts and a join to `articles` (a join of a
 * drafts collection read through `queryDrafts`).
 */
export default buildConfigWithDefaults({
  suite: 'fuse-populate-drafts',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      {
        slug: 'writers',
        fields: [
          { name: 'name', type: 'text', required: true },
          { name: 'articles', type: 'join', collection: 'articles', on: 'writer', defaultLimit: 3 },
        ],
      },
      {
        slug: 'articles',
        fields: [
          { name: 'title', type: 'text' },
          { name: 'rank', type: 'number' },
          { name: 'writer', type: 'relationship', relationTo: 'writers' },
          { name: 'note', type: 'relationship', relationTo: 'notes' },
          {
            name: 'meta',
            type: 'group',
            fields: [{ name: 'summary', type: 'text' }],
          },
        ],
        versions: { drafts: true, maxPerDoc: 5 },
      },
      {
        slug: 'notes',
        fields: [
          { name: 'text', type: 'text' },
          { name: 'articles', type: 'join', collection: 'articles', on: 'note' },
        ],
        versions: { drafts: true },
      },
    ],
  },
})
