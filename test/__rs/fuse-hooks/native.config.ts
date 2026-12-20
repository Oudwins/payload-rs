import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * The hooked read lane's native `afterRead` (packages/engine-rs/FUSE_CONTRACT.md section 11): finds
 * of collections whose only user functions on the read path are collection hooks, a `select`
 * function and an uncompiled read access, at a depth where nothing populates, read their
 * documents after the `beforeRead` (an upload collection's own) and the `afterRead` field
 * traversal natively. Every user function appends what it saw to `nativeLog`, so the spec can
 * compare the calls, their order and their arguments with upstream's (a golden recorded with
 * `PAYLOAD_ENGINE=ts`).
 */
export const nativeLog: string[] = []

const label = (doc: any) =>
  typeof doc?.filename === 'string' ? doc.filename : String(doc?.title ?? doc?.name)

/** An uncompiled function (the compiler refuses loops), like the bench's stand-ins. */
const readAccess =
  (slug: string) =>
  ({ req }: any) => {
    for (let i = 0; i < 0; i++) {
      // uncompiled
    }
    nativeLog.push(`${slug}.access user=${String(req.user?.email)}`)
    return Boolean(req.user)
  }

const collectionHooks = (slug: string) => ({
  afterOperation: [
    ({ operation, result }: any) => {
      nativeLog.push(
        `${slug}.afterOperation ${operation} ${
          Array.isArray(result?.docs)
            ? `docs=${result.docs.map(label).join(',')}`
            : `doc=${label(result)}`
        }`,
      )
      return result
    },
  ],
  afterRead: [
    ({ doc, findMany, query }: any) => {
      for (let i = 0; i < 0; i++) {
        // uncompiled
      }
      nativeLog.push(
        `${slug}.afterRead ${label(doc)} findMany=${String(findMany)} keys=${Object.keys(doc).join(',')} query=${JSON.stringify(query)}`,
      )
      // the bench's trim: a new document for every one but the first
      return label(doc).startsWith('a') ? doc : { ...doc, caption: '' }
    },
  ],
  beforeOperation: [
    ({ args, operation }: any) => {
      for (let i = 0; i < 0; i++) {
        // uncompiled
      }
      nativeLog.push(
        `${slug}.beforeOperation ${operation} depth=${String(args.depth)}/${String(args.currentDepth)}`,
      )
      return args
    },
  ],
})

export default buildConfigWithDefaults({
  suite: 'fuse-hooks-native',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    localization: {
      defaultLocale: 'en',
      fallback: true,
      locales: ['en', 'de', 'fr'],
    },
    collections: [
      {
        slug: 'readers',
        auth: true,
        fields: [{ name: 'name', type: 'text' }],
      },
      {
        slug: 'media',
        access: {
          create: () => true,
          delete: () => true,
          read: readAccess('media'),
          update: () => true,
        },
        hooks: collectionHooks('media'),
        // the form payload-rs's codemod writes for `forceSelect`
        select: ({ select }: any) => (select ? { ...select, filename: true } : undefined),
        upload: { staticDir: path.resolve(dirname, 'native-media') },
        fields: [
          { name: 'alt', type: 'text', localized: true },
          { name: 'caption', type: 'textarea' },
          { name: 'secret', type: 'text', hidden: true },
          {
            name: 'meta',
            type: 'group',
            fields: [
              { name: 'credit', type: 'text', localized: true },
              { name: 'size', type: 'number', defaultValue: 3 },
            ],
          },
          {
            name: 'tags',
            type: 'array',
            fields: [
              { name: 'label', type: 'text' },
              { name: 'ref', type: 'upload', relationTo: 'media' },
            ],
          },
          { name: 'related', type: 'upload', relationTo: 'media' },
          { name: 'owner', type: 'relationship', relationTo: 'readers' },
        ],
      },
      {
        slug: 'articles',
        access: { read: readAccess('articles') },
        hooks: collectionHooks('articles'),
        fields: [
          { name: 'title', type: 'text', localized: true },
          {
            name: 'caption',
            type: 'text',
            // a field hook: the articles' traversal stays in JS
            hooks: {
              afterRead: [
                ({ value }: any) => {
                  for (let i = 0; i < 0; i++) {
                    // uncompiled
                  }
                  return value
                },
              ],
            },
          },
          { name: 'cover', type: 'upload', relationTo: 'media' },
          { name: 'gallery', type: 'upload', hasMany: true, relationTo: 'media' },
          {
            name: 'sections',
            type: 'array',
            fields: [{ name: 'image', type: 'upload', relationTo: 'media' }],
          },
        ],
      },
    ],
  },
})
