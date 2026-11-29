import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'
import { mongodbArgs } from '../mongo-harness/args.js'
import { collections, globals } from './config.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * The write-side corpus of fused global updates (FUSED_WRITES.md section 14): the lane suite's
 * globals, run on the TS engine (`PAYLOAD_ENGINE=ts`), with the commands mongoose sends recorded.
 */
export default buildConfigWithDefaults({
  suite: 'fuse-globals-corpus',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    // the harness reads the commands mongoose sends
    db: mongooseAdapter({ ...mongodbArgs(), connectOptions: { monitorCommands: true } }),
    collections,
    globals,
  },
})
