import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Reads inside a write's transaction (FUSE_CONTRACT.md section 3, WP-BJ). `notes` has a write hook
 * the hooked write lane serves (it cannot reach `req`), so its writes run in a Rust-owned
 * transaction; the hook calls `inTransaction.run`, which the spec sets to read with the
 * operation's `req` (kept by the spec: a residual the lane allows). `authors` relate to
 * `categories` (population at depth 2), `hooked` has a read hook (the hooked read lane), and the
 * `settings` global relates to `categories`.
 */
let reads: ((doc: any) => Promise<void>) | undefined

/** `run` (a function the hook calls: not compiled, D5) calls the reads the spec `set`. */
export const inTransaction = {
  run: async (doc: any) => {
    await reads?.(doc)
  },
  set: (next: ((doc: any) => Promise<void>) | undefined) => {
    reads = next
  },
}

export default buildConfigWithDefaults({
  suite: 'fuse-populate-transaction',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      {
        slug: 'categories',
        fields: [{ name: 'title', type: 'text' }],
      },
      {
        slug: 'authors',
        fields: [
          { name: 'name', type: 'text' },
          { name: 'favorite', type: 'relationship', relationTo: 'categories' },
        ],
      },
      {
        slug: 'notes',
        hooks: {
          afterChange: [
            async ({ doc }: any) => {
              await inTransaction.run(doc)
              if (doc.title === 'aborted') {
                throw new Error('abort the transaction')
              }
            },
          ],
        },
        fields: [
          { name: 'title', type: 'text' },
          { name: 'author', type: 'relationship', relationTo: 'authors' },
        ],
      },
      {
        slug: 'hooked',
        hooks: {
          afterRead: [({ doc }: any) => ({ ...doc, seen: true })],
        },
        fields: [{ name: 'title', type: 'text' }],
      },
    ],
    globals: [
      {
        slug: 'settings',
        fields: [
          { name: 'label', type: 'text' },
          { name: 'category', type: 'relationship', relationTo: 'categories' },
        ],
      },
    ],
  },
})
