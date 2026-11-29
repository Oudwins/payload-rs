import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Upload collections on the fused writes (packages/engine-rs/FUSED_WRITES.md section 13): updates
 * without a file are fused, creates stage their file between the prepare and the statements,
 * deletes clean their files up after the commit, updates touching the file stay on the exact lane.
 * `media` is the perf suite's upload collection (with versions, the default); `unversioned` has no
 * versions.
 */
export default buildConfigWithDefaults({
  suite: 'fuse-writes-lane-uploads',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      {
        slug: 'media',
        access: { create: () => true, delete: () => true, read: () => true, update: () => true },
        fields: [{ name: 'alt', type: 'text' }],
        upload: { staticDir: path.resolve(dirname, 'media') },
      },
      {
        slug: 'unversioned',
        access: { create: () => true, delete: () => true, read: () => true, update: () => true },
        fields: [{ name: 'alt', type: 'text' }],
        upload: { staticDir: path.resolve(dirname, 'unversioned') },
        versions: false,
      },
    ],
  },
})
