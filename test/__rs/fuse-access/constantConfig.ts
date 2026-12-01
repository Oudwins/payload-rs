import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/** Read by `toggled`'s access at call time; its compiled form holds the value it had then. */
export const toggle = { isOpen: true }

/**
 * Collection read access whose compiled form reads none of its arguments
 * (packages/engine-rs/src/compile/index.ts `isConstantCall`): `evaluateOnLane` serves it from the
 * value of its first lane evaluation, with the activity and guard-sampling checks per call.
 * `signed-in` reads `req`, so it is evaluated per call. `toggled` reads an object it captured,
 * which the suite changes (breaking owner decision D5's stated assumption on purpose): guard
 * mode's sampled verification must catch it.
 */
export default buildConfigWithDefaults({
  suite: 'fuse-access-constant',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      {
        slug: 'always',
        access: { read: () => true },
        fields: [{ name: 'title', type: 'text' }],
      },
      {
        slug: 'staged',
        access: { read: () => ({ stage: { not_equals: 'archived' } }) },
        fields: [
          { name: 'title', type: 'text' },
          { name: 'stage', type: 'text' },
        ],
      },
      {
        slug: 'signed-in',
        access: { read: ({ req: { user } }) => Boolean(user) },
        fields: [{ name: 'title', type: 'text' }],
      },
      {
        slug: 'toggled',
        access: { read: () => toggle.isOpen },
        fields: [{ name: 'title', type: 'text' }],
      },
    ],
  },
})
