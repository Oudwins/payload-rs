import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * The hooked read lane (packages/engine-rs/FUSE_CONTRACT.md section 11): collections whose read
 * path holds user hooks with side effects. Every hook appends to `hookLog` what it saw (its name,
 * the document, the field path, the value and the arguments upstream passes), so the spec can
 * compare the calls, their order and their arguments with upstream's (a golden recorded with
 * `PAYLOAD_ENGINE=ts`).
 */
export const hookLog: string[] = []

const docLabel = (doc: any) => (typeof doc?.title === 'string' ? doc.title : String(doc?.name))

const describeArgs = (args: any) =>
  [
    args.context === args.req?.context ? 'ctx' : 'no-ctx',
    args.findMany === undefined ? '' : `findMany=${args.findMany}`,
    `override=${String(args.overrideAccess)}`,
    args.query === undefined ? '' : `query=${JSON.stringify(args.query)}`,
  ]
    .filter(Boolean)
    .join(' ')

const collectionHooks = (slug: string) => ({
  afterOperation: [
    ({ args, operation, result }: any) => {
      hookLog.push(
        `${slug}.afterOperation ${operation} depth=${String(args.depth)} ${
          Array.isArray(result?.docs) ? `docs=${result.docs.length}` : `doc=${docLabel(result)}`
        }`,
      )
      return result
    },
  ],
  afterRead: [
    ({ doc, ...args }: any) => {
      hookLog.push(`${slug}.afterRead#1 ${docLabel(doc)} ${describeArgs(args)}`)
      return { ...doc, afterReadMark: `${slug}:${docLabel(doc)}` }
    },
    async ({ doc }: any) => {
      hookLog.push(`${slug}.afterRead#2 start ${docLabel(doc)} ${doc.afterReadMark}`)
      await Promise.resolve()
      hookLog.push(`${slug}.afterRead#2 end ${docLabel(doc)}`)
    },
  ],
  beforeOperation: [
    ({ args, operation }: any) => {
      hookLog.push(`${slug}.beforeOperation ${operation} depth=${String(args.depth)}`)
      return args
    },
  ],
  beforeRead: [
    async ({ doc, ...args }: any) => {
      hookLog.push(`${slug}.beforeRead#1 start ${docLabel(doc)} ${describeArgs(args)}`)
      await Promise.resolve()
      hookLog.push(`${slug}.beforeRead#1 end ${docLabel(doc)}`)
      return doc
    },
    ({ doc }: any) => {
      hookLog.push(`${slug}.beforeRead#2 ${docLabel(doc)} keys=${Object.keys(doc).join(',')}`)
    },
  ],
})

const fieldHook =
  (name: string, isAsync = false) =>
  async ({ data, originalDoc, path, schemaPath, siblingData, value, ...args }: any) => {
    hookLog.push(
      `field ${name} ${docLabel(data)} path=${path.join('.')} schema=${schemaPath.join('.')} index=${JSON.stringify(
        args.indexPath,
      )} value=${JSON.stringify(value)} sibling=${Object.keys(siblingData).join(',')} op=${args.operation} same=${
        data === originalDoc
      } depth=${args.depth}/${args.currentDepth} findMany=${String(args.findMany)}`,
    )
    if (isAsync) {
      await Promise.resolve()
      hookLog.push(`field ${name} resumed ${docLabel(data)} path=${path.join('.')}`)
    }
    return typeof value === 'string' ? `${value}!` : value
  }

/** A synchronous field hook (its `await` takes one tick upstream). */
const syncFieldHook =
  (name: string) =>
  ({ data, path, value }: any) => {
    hookLog.push(
      `field ${name} ${docLabel(data)} path=${path.join('.')} value=${JSON.stringify(value)}`,
    )
    return undefined
  }

export default buildConfigWithDefaults({
  suite: 'fuse-hooks',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      {
        slug: 'notes',
        hooks: collectionHooks('notes'),
        fields: [
          { name: 'title', type: 'text', hooks: { afterRead: [syncFieldHook('title')] } },
          {
            name: 'body',
            type: 'text',
            hooks: { afterRead: [fieldHook('body'), fieldHook('body#2', true)] },
          },
          {
            name: 'views',
            type: 'number',
            defaultValue: 7,
            hooks: { afterRead: [syncFieldHook('views')] },
          },
          {
            name: 'hiddenNote',
            type: 'text',
            hidden: true,
            hooks: { afterRead: [syncFieldHook('hiddenNote')] },
          },
          {
            name: 'restricted',
            type: 'text',
            access: {
              read: ({ doc }: any) => {
                hookLog.push(`access restricted ${docLabel(doc)}`)
                return doc.title !== 'second'
              },
            },
          },
          { name: 'plain', type: 'text' },
          {
            name: 'author',
            type: 'relationship',
            relationTo: 'authors',
            hooks: { afterRead: [syncFieldHook('author')] },
          },
          {
            name: 'meta',
            type: 'group',
            hooks: { afterRead: [fieldHook('meta')] },
            fields: [
              { name: 'summary', type: 'text', hooks: { afterRead: [fieldHook('meta.summary')] } },
              { name: 'score', type: 'number' },
            ],
          },
          {
            name: 'rows',
            type: 'array',
            hooks: { afterRead: [syncFieldHook('rows')] },
            fields: [
              { name: 'cell', type: 'text', hooks: { afterRead: [fieldHook('rows.cell', true)] } },
              { name: 'extra', type: 'text' },
            ],
          },
          {
            name: 'layout',
            type: 'blocks',
            blocks: [
              {
                slug: 'quote',
                fields: [
                  { name: 'text', type: 'text', hooks: { afterRead: [fieldHook('quote.text')] } },
                ],
              },
            ],
          },
          {
            type: 'tabs',
            tabs: [
              {
                name: 'details',
                fields: [
                  {
                    name: 'note',
                    type: 'text',
                    hooks: { afterRead: [fieldHook('details.note')] },
                  },
                ],
              },
              {
                label: 'Unnamed',
                fields: [
                  {
                    name: 'flat',
                    type: 'text',
                    hooks: { afterRead: [syncFieldHook('flat')] },
                  },
                ],
              },
            ],
          },
          {
            type: 'row',
            fields: [{ name: 'inRow', type: 'text', hooks: { afterRead: [fieldHook('inRow')] } }],
          },
        ],
      },
      {
        slug: 'authors',
        hooks: collectionHooks('authors'),
        fields: [
          { name: 'name', type: 'text', hooks: { afterRead: [fieldHook('authors.name', true)] } },
          { name: 'bio', type: 'text' },
        ],
      },
      {
        slug: 'plainNotes',
        hooks: {
          beforeOperation: [
            ({ args, operation }: any) => {
              hookLog.push(`plainNotes.beforeOperation ${operation}`)
              // a new arguments object
              return { ...args }
            },
          ],
        },
        fields: [{ name: 'title', type: 'text' }],
      },
      {
        slug: 'members',
        auth: true,
        hooks: {
          afterRead: [
            ({ doc }: any) => {
              hookLog.push(`members.afterRead ${doc.email} collection=${doc.collection}`)
              return doc
            },
          ],
        },
        fields: [{ name: 'nick', type: 'text', hooks: { afterRead: [fieldHook('nick')] } }],
      },
    ],
  },
})
