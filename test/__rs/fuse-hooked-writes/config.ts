import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * The hooked write lane (packages/engine-rs/FUSED_WRITES.md section 16): collections whose write
 * path holds user hooks with side effects. Every hook appends to `hookLog` what it saw (its name,
 * the operation, the document and data it got, the field path, value and sibling data), so the
 * spec compares the calls, their order and their arguments with upstream's (a golden recorded
 * with `PAYLOAD_ENGINE=ts`). The hooks the lane serves do not take `req` (hookedPlan.ts).
 *
 * `probe` hooks start a chain of microtasks that logs when it ends: where those lines land among
 * the hook calls is the number of ticks between the calls, so an extra `await` between two hooks
 * moves them.
 */
export const hookLog: string[] = []

const label = (doc: any) =>
  typeof doc?.title === 'string' ? doc.title : doc?.name !== undefined ? String(doc.name) : '-'

const keys = (value: any) =>
  value && typeof value === 'object' ? Object.keys(value).sort().join(',') : String(value)

/** Logs `probe <name> <n>` after `n` microtask ticks, for n = 1..4. */
const probe = (name: string) => {
  for (let n = 1; n <= 4; n++) {
    let left = n
    const step = () => {
      left -= 1
      if (left === 0) {
        hookLog.push(`probe ${name} ${n}`)
      } else {
        void Promise.resolve().then(step)
      }
    }
    void Promise.resolve().then(step)
  }
}

const collectionHooks = (slug: string, { blindBeforeOperation = false } = {}) => ({
  afterChange: [
    ({ data, doc, operation, previousDoc }: any) => {
      hookLog.push(
        `${slug}.afterChange#1 ${operation} doc=${label(doc)} keys=${keys(doc)} data=${keys(data)} previous=${label(previousDoc)}`,
      )
      probe(`${slug}.afterChange#1`)
      return { ...doc, afterChangeMark: `${slug}:${label(doc)}` }
    },
    async ({ doc }: any) => {
      hookLog.push(`${slug}.afterChange#2 start ${label(doc)} mark=${doc.afterChangeMark}`)
      await Promise.resolve()
      hookLog.push(`${slug}.afterChange#2 end ${label(doc)}`)
    },
  ],
  afterDelete: [
    async ({ doc, id }: any) => {
      hookLog.push(
        `${slug}.afterDelete start ${label(doc)} id=${typeof id} mark=${doc.afterReadMark}`,
      )
      await Promise.resolve()
      hookLog.push(`${slug}.afterDelete end`)
      return { ...doc, afterDeleteMark: true }
    },
  ],
  afterOperation: [
    ({ operation, result }: any) => {
      hookLog.push(
        `${slug}.afterOperation ${operation} doc=${label(result)} mark=${result?.afterChangeMark}`,
      )
      return result
    },
  ],
  afterRead: [
    ({ doc, overrideAccess }: any) => {
      hookLog.push(
        `${slug}.afterRead#1 ${label(doc)} override=${String(overrideAccess)} keys=${keys(doc)}`,
      )
      probe(`${slug}.afterRead#1`)
      return { ...doc, afterReadMark: `${slug}:${label(doc)}` }
    },
  ],
  beforeChange: [
    ({ data, operation, originalDoc }: any) => {
      hookLog.push(
        `${slug}.beforeChange ${operation} data=${keys(data)} title=${data.title} original=${label(originalDoc)}`,
      )
      probe(`${slug}.beforeChange`)
      return { ...data, changedBy: 'beforeChange' }
    },
  ],
  beforeDelete: [
    ({ id }: any) => {
      hookLog.push(`${slug}.beforeDelete id=${typeof id}`)
      probe(`${slug}.beforeDelete`)
    },
  ],
  beforeOperation: [
    blindBeforeOperation
      ? ({ operation }: any) => {
          hookLog.push(`${slug}.beforeOperation ${operation}`)
        }
      : ({ args, operation }: any) => {
          hookLog.push(
            `${slug}.beforeOperation ${operation} depth=${String(args.depth)} transaction=${typeof args.req.transactionID}`,
          )
          return args
        },
  ],
  beforeValidate: [
    async ({ context, data, operation, originalDoc }: any) => {
      context.seen = (context.seen ?? 0) + 1
      hookLog.push(
        `${slug}.beforeValidate#1 start ${operation} data=${keys(data)} original=${label(originalDoc)} seen=${context.seen}`,
      )
      await Promise.resolve()
      hookLog.push(`${slug}.beforeValidate#1 end`)
      probe(`${slug}.beforeValidate#1`)
      return data
    },
    ({ data }: any) => {
      hookLog.push(`${slug}.beforeValidate#2 title=${data.title}`)
      return { ...data, title: typeof data.title === 'string' ? data.title.trim() : data.title }
    },
  ],
})

const fieldHook =
  (name: string, isAsync = false) =>
  async ({ data, operation, originalDoc, path, previousValue, siblingData, value }: any) => {
    hookLog.push(
      `field ${name} ${operation} ${label(data)} path=${path.join('.')} value=${JSON.stringify(value)} previous=${JSON.stringify(previousValue)} sibling=${keys(siblingData)} original=${label(originalDoc)}`,
    )
    if (isAsync) {
      await Promise.resolve()
      hookLog.push(`field ${name} resumed path=${path.join('.')}`)
    }
    return typeof value === 'string' ? `${value}+` : value
  }

/** A synchronous field hook returning `undefined` (the value stays). */
const syncFieldHook =
  (name: string) =>
  ({ path, value }: any) => {
    hookLog.push(`field ${name} path=${path.join('.')} value=${JSON.stringify(value)}`)
    return undefined
  }

const writeHooks = (name: string) => ({
  afterChange: [syncFieldHook(`${name}.afterChange`)],
  afterRead: [fieldHook(`${name}.afterRead`)],
  beforeChange: [fieldHook(`${name}.beforeChange`, true)],
  beforeValidate: [fieldHook(`${name}.beforeValidate`)],
})

const noteFields = () => [
  { name: 'title', type: 'text', hooks: writeHooks('title') },
  {
    name: 'body',
    type: 'text',
    hooks: {
      beforeChange: [fieldHook('body.beforeChange'), fieldHook('body.beforeChange#2', true)],
      afterRead: [syncFieldHook('body.afterRead')],
    },
  },
  {
    name: 'views',
    type: 'number',
    defaultValue: () => 7,
    hooks: { beforeValidate: [syncFieldHook('views.beforeValidate')] },
  },
  {
    name: 'hiddenNote',
    type: 'text',
    hidden: true,
    hooks: { afterRead: [syncFieldHook('hiddenNote.afterRead')] },
  },
  {
    name: 'restricted',
    type: 'text',
    access: {
      read: ({ doc }: any) => {
        hookLog.push(`access restricted read ${label(doc)}`)
        return doc?.title !== 'second'
      },
      update: ({ data }: any) => {
        hookLog.push(`access restricted update ${label(data)}`)
        return true
      },
    },
  },
  {
    name: 'author',
    type: 'relationship',
    relationTo: 'authors',
    hooks: {
      afterChange: [syncFieldHook('author.afterChange')],
      afterRead: [syncFieldHook('author.afterRead')],
      beforeChange: [syncFieldHook('author.beforeChange')],
      beforeValidate: [syncFieldHook('author.beforeValidate')],
    },
  },
  {
    name: 'meta',
    type: 'group',
    hooks: { beforeChange: [fieldHook('meta.beforeChange')] },
    fields: [
      { name: 'summary', type: 'text', hooks: writeHooks('meta.summary') },
      { name: 'score', type: 'number' },
    ],
  },
  {
    name: 'rows',
    type: 'array',
    hooks: { afterChange: [syncFieldHook('rows.afterChange')] },
    fields: [
      { name: 'cell', type: 'text', hooks: writeHooks('rows.cell') },
      { name: 'extra', type: 'text' },
    ],
  },
  {
    name: 'layout',
    type: 'blocks',
    blocks: [
      {
        slug: 'quote',
        fields: [{ name: 'text', type: 'text', hooks: writeHooks('quote.text') }],
      },
    ],
  },
  {
    type: 'tabs',
    tabs: [
      {
        name: 'details',
        fields: [{ name: 'note', type: 'text', hooks: writeHooks('details.note') }],
      },
      {
        label: 'Unnamed',
        fields: [{ name: 'flat', type: 'text', hooks: writeHooks('flat') }],
      },
    ],
  },
  {
    type: 'row',
    fields: [{ name: 'inRow', type: 'text', hooks: writeHooks('inRow') }],
  },
  { name: 'changedBy', type: 'text' },
  {
    name: 'code',
    type: 'text',
    validate: (value: unknown) => value !== 'invalid' || 'invalid code',
  },
  {
    name: 'throwAfterChange',
    type: 'checkbox',
    hooks: {
      afterChange: [
        ({ value }: any) => {
          if (value) {
            throw new Error('afterChange threw')
          }
        },
      ],
    },
  },
]

/** An enumerable getter whose reads are logged (a merge of the graph holding it calls it). */
const loggedGetter = (target: any, key: string, value: unknown) =>
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() {
      hookLog.push(`getter ${key}`)
      return value
    },
  })

/**
 * Field hooks of every return kind (a primitive, the value object itself, a new object, a promise,
 * a thenable, `undefined`, a throw), in groups, array rows and blocks, and hooks that add getters
 * to the data or the original document (the validation merges then run, and call them).
 */
const returnFields = () => [
  {
    name: 'title',
    type: 'text',
    hooks: {
      beforeChange: [
        ({ value }: any) => {
          hookLog.push(`returns title value=${JSON.stringify(value)}`)
          probe('returns.title')
          return typeof value === 'string' ? `${value}!` : value
        },
      ],
    },
  },
  {
    name: 'same',
    type: 'group',
    hooks: {
      beforeChange: [
        ({ value }: any) => {
          hookLog.push(`returns same keys=${keys(value)}`)
          if (value && typeof value === 'object') {
            value.touched = 'yes'
          }
          return value
        },
      ],
    },
    fields: [
      { name: 'a', type: 'text', hooks: { beforeChange: [({ value }: any) => value] } },
      { name: 'touched', type: 'text' },
    ],
  },
  {
    name: 'fresh',
    type: 'group',
    hooks: {
      beforeChange: [
        ({ value }: any) => {
          hookLog.push(`returns fresh keys=${keys(value)}`)
          return { ...value, b: `${value?.b}+` }
        },
      ],
    },
    fields: [{ name: 'b', type: 'text' }],
  },
  {
    name: 'later',
    type: 'text',
    hooks: {
      beforeChange: [
        async ({ value }: any) => {
          hookLog.push(`returns later start ${JSON.stringify(value)}`)
          probe('returns.later')
          await Promise.resolve()
          hookLog.push('returns later end')
          return `${value}~`
        },
      ],
    },
  },
  {
    name: 'thenable',
    type: 'text',
    hooks: {
      beforeChange: [
        ({ value }: any) => ({
          then(resolve: (value: unknown) => void) {
            hookLog.push(`returns thenable then ${JSON.stringify(value)}`)
            resolve(`${value}^`)
          },
        }),
      ],
    },
  },
  {
    name: 'kept',
    type: 'number',
    hooks: {
      beforeChange: [
        ({ value }: any) => {
          hookLog.push(`returns kept ${String(value)}`)
          return undefined
        },
      ],
    },
  },
  {
    name: 'trap',
    type: 'text',
    hooks: {
      beforeChange: [
        ({ originalDoc, siblingData, value }: any) => {
          hookLog.push(`returns trap ${JSON.stringify(value)}`)
          if (value === 'data') {
            loggedGetter(siblingData, 'trapped', 'from data getter')
          }
          if (value === 'original' && originalDoc) {
            loggedGetter(originalDoc, 'originalTrap', 'from original getter')
          }
          if (value === 'nested' && originalDoc?.same) {
            loggedGetter(originalDoc.same, 'nestedTrap', 'from nested getter')
          }
          return value
        },
      ],
    },
  },
  { name: 'trapped', type: 'text' },
  {
    name: 'boom',
    type: 'text',
    hooks: {
      beforeChange: [
        ({ value }: any) => {
          if (value === 'throw') {
            hookLog.push('returns boom throws')
            throw new Error('boom threw')
          }
          return value
        },
      ],
    },
  },
  {
    name: 'cells',
    type: 'array',
    hooks: {
      beforeChange: [
        ({ value }: any) => {
          hookLog.push(`returns cells rows=${Array.isArray(value) ? value.length : String(value)}`)
          return Array.isArray(value) ? value.map((row: any) => ({ ...row })) : value
        },
      ],
    },
    fields: [
      {
        name: 'c',
        type: 'text',
        hooks: {
          beforeChange: [
            async ({ path, value }: any) => {
              hookLog.push(`returns cell path=${path.join('.')} value=${JSON.stringify(value)}`)
              return typeof value === 'string' ? value.toUpperCase() : value
            },
          ],
          beforeValidate: [({ siblingData, value }: any) => (siblingData.seen = value)],
        },
      },
      { name: 'seen', type: 'text' },
    ],
  },
  {
    name: 'parts',
    type: 'blocks',
    blocks: [
      {
        slug: 'part',
        fields: [
          {
            name: 'p',
            type: 'text',
            hooks: {
              beforeChange: [
                ({ path, siblingData, value }: any) => {
                  hookLog.push(`returns part path=${path.join('.')} keys=${keys(siblingData)}`)
                  return value === 'same' ? siblingData.p : `${value}#`
                },
              ],
            },
          },
        ],
      },
    ],
  },
]

export default buildConfigWithDefaults({
  suite: 'fuse-hooked-writes',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      {
        // `beforeOperation` takes `args`: it runs in upstream's mongoose transaction
        slug: 'notes',
        hooks: collectionHooks('notes'),
        fields: noteFields(),
      },
      {
        // `beforeOperation` cannot reach `req`: the Rust-owned transaction begins before it
        slug: 'blindNotes',
        access: {
          create: ({ data }: any) => {
            hookLog.push(`blindNotes access create ${label(data)}`)
            return true
          },
          delete: ({ id }: any) => {
            hookLog.push(`blindNotes access delete ${typeof id}`)
            return true
          },
          read: () => true,
          update: ({ id }: any) => {
            hookLog.push(`blindNotes access update ${typeof id}`)
            return true
          },
        },
        hooks: collectionHooks('blindNotes', { blindBeforeOperation: true }),
        fields: noteFields(),
      },
      {
        slug: 'unversioned',
        versions: false,
        hooks: collectionHooks('unversioned', { blindBeforeOperation: true }),
        fields: [
          { name: 'title', type: 'text', hooks: writeHooks('title') },
          { name: 'author', type: 'relationship', relationTo: 'authors' },
        ],
      },
      {
        // a hook reading `req`: the exact lane
        slug: 'reqNotes',
        hooks: {
          beforeChange: [
            ({ data, req }: any) => {
              hookLog.push(`reqNotes.beforeChange transaction=${typeof req.transactionID}`)
              return data
            },
          ],
        },
        fields: [{ name: 'title', type: 'text', hooks: writeHooks('title') }],
      },
      {
        // `beforeOperation` shares upstream's transaction: the exact lane after it
        slug: 'sharing',
        hooks: {
          beforeOperation: [
            async ({ args, operation }: any) => {
              const found = await args.req.payload.find({
                collection: 'authors',
                depth: 0,
                limit: 1,
                req: args.req,
              })
              hookLog.push(`sharing.beforeOperation ${operation} authors=${found.totalDocs}`)
              return args
            },
          ],
          afterChange: [
            ({ doc }: any) => {
              hookLog.push(`sharing.afterChange ${label(doc)}`)
            },
          ],
        },
        fields: [{ name: 'title', type: 'text', hooks: writeHooks('title') }],
      },
      {
        // `beforeOperation` returns arguments the lane does not serve: the exact lane after it
        slug: 'argsChanging',
        hooks: {
          beforeOperation: [
            ({ args, operation }: any) => {
              hookLog.push(`argsChanging.beforeOperation ${operation}`)
              return { ...args, publishAllLocales: false }
            },
          ],
          beforeChange: [
            ({ data }: any) => {
              hookLog.push(`argsChanging.beforeChange ${data.title}`)
            },
          ],
        },
        fields: [{ name: 'title', type: 'text', hooks: writeHooks('title') }],
      },
      {
        slug: 'returns',
        hooks: {
          afterChange: [
            ({ doc }: any) => {
              hookLog.push(`returns.afterChange keys=${keys(doc)}`)
            },
          ],
        },
        fields: returnFields(),
      },
      {
        slug: 'authors',
        access: { read: () => true },
        hooks: {
          afterRead: [
            ({ doc }: any) => {
              hookLog.push(`authors.afterRead ${label(doc)}`)
              return doc
            },
          ],
        },
        fields: [
          { name: 'name', type: 'text', hooks: { afterRead: [fieldHook('authors.name', true)] } },
          { name: 'bio', type: 'text' },
        ],
      },
    ],
  },
})
