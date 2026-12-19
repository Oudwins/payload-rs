/**
 * Locale pruning of the driver lane (packages/engine-rs/src/mongo-driver/localePrune.ts), on a real
 * server with the default engine: every find result equals the unpruned one (JSON text, key order
 * included) over a matrix of locales, fallback locales, selects and depths, on collections whose
 * functions admit pruning (and it ran: counters) and on collections whose functions could see
 * other locales (it did not run). The pruned runs also run the lane differential in strict mode
 * (the mongoose result pruned in JS equals the lane's).
 *
 *     PAYLOAD_DATABASE=mongodb MONGODB_URL=... pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts \
 *       test/__rs/mongo-driver/localePrune.int.spec.ts
 */
import type { CollectionConfig, Field, Payload } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { lexicalEditor, lexicalHTMLField } from '@payloadcms/richtext-lexical'
import { buildConfig, getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  dropDatabases,
  mongoUrlFor,
} from '../../../packages/engine-rs/scripts/mongo/mongoDatabases.mjs'
import { getDriverLaneStats } from '../../../packages/engine-rs/src/mongo-driver/index.js'
import { refreshLocalePrune } from '../../../packages/engine-rs/src/mongo-driver/localePrune.js'
import {
  refreshVerifyMode,
  verifyStats,
} from '../../../packages/engine-rs/src/mongo-driver/verify.js'

if (process.env.PAYLOAD_ENGINE) {
  throw new Error('localePrune.int.spec.ts runs the default engine: unset PAYLOAD_ENGINE')
}

const baseName = new URL(process.env.MONGODB_URL!).pathname.replace(/^\//, '') || 'wpblane'
const dbName = `${baseName}_lp`
// not compilable (a loop): the reads run on the exact lane, whose find calls `payload.db.find`
const allow = () => {
  for (let i = 0; i < 0; i++) {
    // nothing
  }
  return true
}

const fields = (slug: string): Field[] => [
  { name: 'title', type: 'text', localized: true },
  { name: 'slug', type: 'text' },
  { name: 'summary', type: 'textarea', localized: true },
  { name: 'count', type: 'number', localized: true },
  { name: 'when', type: 'date', localized: true },
  { name: 'data', type: 'json', localized: true },
  { name: 'flag', type: 'checkbox' },
  {
    name: 'kind',
    type: 'select',
    hooks: { afterRead: [({ value }) => value] },
    options: ['a', 'b'],
  },
  { name: 'related', type: 'relationship', localized: true, relationTo: slug },
  { name: 'plainRelated', type: 'relationship', relationTo: slug },
  {
    name: 'meta',
    type: 'group',
    fields: [
      { name: 'description', type: 'text', localized: true },
      { name: 'inner', type: 'group', fields: [{ name: 'deep', type: 'text', localized: true }] },
    ],
  },
  { name: 'locGroup', type: 'group', fields: [{ name: 'a', type: 'text' }], localized: true },
  {
    name: 'items',
    type: 'array',
    fields: [
      { name: 'label', type: 'text', localized: true },
      { name: 'sub', type: 'array', fields: [{ name: 'deep', type: 'text', localized: true }] },
    ],
  },
  { name: 'locItems', type: 'array', fields: [{ name: 'label', type: 'text' }], localized: true },
  {
    name: 'layout',
    type: 'blocks',
    blocks: [
      {
        slug: 'hero',
        fields: [
          { name: 'heading', type: 'text', localized: true },
          { name: 'rows', type: 'array', fields: [{ name: 't', type: 'text', localized: true }] },
        ],
      },
      'shared',
    ],
  },
  {
    name: 'locLayout',
    type: 'blocks',
    blocks: [{ slug: 'plain', fields: [{ name: 'p', type: 'text' }] }],
    localized: true,
  },
  {
    type: 'tabs',
    tabs: [
      { name: 'seo', fields: [{ name: 'keywords', type: 'text', localized: true }] },
      { fields: [{ name: 'unnamedTabText', type: 'text', localized: true }], label: 'Unnamed' },
      { name: 'locTab', fields: [{ name: 'lt', type: 'text' }], localized: true },
    ],
  },
  { type: 'row', fields: [{ name: 'rowText', type: 'text', localized: true }] },
  {
    type: 'collapsible',
    fields: [{ name: 'collapsibleText', type: 'text', localized: true }],
    label: 'C',
  },
  { name: 'body', type: 'richText', localized: true },
  lexicalHTMLField({ htmlFieldName: 'bodyHTML', lexicalFieldName: 'body' }),
  lexicalHTMLField({ htmlFieldName: 'notesHTML', lexicalFieldName: 'notes' }),
  { name: 'notes', type: 'richText' },
]

const collection = (slug: string, extra: Partial<CollectionConfig> = {}): CollectionConfig => ({
  slug,
  access: { create: allow, read: allow, update: allow },
  fields: fields(slug),
  ...extra,
})

const collections: CollectionConfig[] = [
  collection('pages'),
  // a field hook that can read the whole document
  collection('dataHook', {
    fields: [
      ...fields('dataHook'),
      {
        name: 'peek',
        type: 'text',
        hooks: { afterRead: [({ data }) => (data?.title ? JSON.stringify(data.title) : null)] },
      },
    ],
  }),
  // a container hook whose value holds localized fields not hoisted yet
  collection('containerHook', {
    fields: fields('containerHook').map((field) =>
      'name' in field && field.name === 'meta'
        ? { ...field, hooks: { afterRead: [({ value }) => value] } }
        : field,
    ),
  }),
  collection('beforeReadHook', { hooks: { beforeRead: [({ doc }) => doc] } }),
  // an HTML field before its localized source: it reads the source before afterRead hoists it
  collection('htmlBefore', {
    fields: [
      lexicalHTMLField({ htmlFieldName: 'earlyHTML', lexicalFieldName: 'body' }),
      ...fields('htmlBefore'),
    ],
  }),
]

const slugs = collections.map(({ slug }) => slug)
const locales = ['en', 'es', 'de', 'fr']
let payload: Payload

const richText = (text: string) => ({
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text, version: 1 },
          {
            type: 'link',
            children: [
              {
                type: 'text',
                detail: 0,
                format: 0,
                mode: 'normal',
                style: '',
                text: 'x',
                version: 1,
              },
            ],
            direction: 'ltr',
            fields: {
              linkType: 'custom',
              newTab: false,
              url: `https://example.com/${text.replaceAll(' ', '-')}`,
            },
            format: '',
            indent: 0,
            version: 3,
          },
        ],
        direction: 'ltr',
        format: '',
        indent: 0,
        textFormat: 0,
        version: 1,
      },
    ],
    direction: 'ltr',
    format: '',
    indent: 0,
    version: 1,
  },
})

const localized = (locale: string, n: number) => ({
  body: locale === 'fr' ? null : richText(`body ${locale} ${n}`),
  collapsibleText: locale === 'fr' ? '' : `collapsible ${locale} ${n}`,
  count: locale === 'de' ? null : n,
  data: { locale, n },
  items: [
    { label: `label ${locale}`, sub: [{ deep: locale === 'es' ? '' : `deep ${locale}` }] },
    { label: locale === 'de' ? '' : `label2 ${locale}`, sub: [] },
  ],
  layout: [
    { blockType: 'hero', heading: `heading ${locale}`, rows: [{ t: `t ${locale}` }] },
    { blockType: 'shared', body: locale === 'fr' ? null : `body ${locale}` },
  ],
  locGroup: { a: `group ${locale}` },
  locItems: locale === 'es' ? [] : [{ label: `loc item ${locale}` }],
  locLayout: [{ blockType: 'plain', p: `plain ${locale}` }],
  locTab: { lt: `tab ${locale}` },
  meta: { description: `description ${locale}`, inner: { deep: `inner ${locale}` } },
  rowText: `row ${locale}`,
  seo: { keywords: locale === 'de' ? '' : `keywords ${locale}` },
  summary: `summary ${locale}`,
  title: locale === 'es' ? '' : `title ${locale} ${n}`,
  unnamedTabText: `unnamed ${locale}`,
  when: `2026-0${locales.indexOf(locale) + 1}-02T03:04:05.678Z`,
})

const seed = async (slug: string) => {
  const ids: (number | string)[] = []
  for (let n = 0; n < 3; n++) {
    const doc = await payload.create({
      collection: slug as 'pages',
      data: {
        ...localized('en', n),
        flag: n % 2 === 0,
        kind: 'a',
        notes: richText(`notes ${n}`),
        slug: `doc-${n}`,
      } as never,
      locale: 'en',
    })
    ids.push(doc.id)
    // `fr` is left without values on the last document (fallbacks hoist the other locales)
    for (const locale of n === 2 ? ['es', 'de'] : ['es', 'de', 'fr']) {
      const blocks = (await payload.findByID({
        collection: slug as 'pages',
        depth: 0,
        id: doc.id,
        locale,
      })) as never as {
        items: { id: string }[]
        layout: { id: string }[]
      }
      const data = localized(locale, n) as Record<string, any>
      // the same rows (ids) with this locale's localized values
      data.items = data.items.map((row: any, index: number) => ({
        ...row,
        id: blocks.items[index]?.id,
      }))
      data.layout = data.layout.map((row: any, index: number) => ({
        ...row,
        id: blocks.layout[index]?.id,
      }))
      await payload.update({ collection: slug as 'pages', data: data as never, id: doc.id, locale })
    }
  }
  await payload.update({
    collection: slug as 'pages',
    data: { plainRelated: ids[1], related: ids[2] } as never,
    id: ids[0]!,
    locale: 'en',
  })
  await payload.update({
    collection: slug as 'pages',
    data: { related: ids[0] } as never,
    id: ids[0]!,
    locale: 'de',
  })
}

beforeAll(async () => {
  const config = await buildConfig({
    blocks: [{ slug: 'shared', fields: [{ name: 'body', type: 'text', localized: true }] }],
    collections: [...collections],
    db: mongooseAdapter({ ensureIndexes: true, url: mongoUrlFor(dbName) }),
    // the upload feature's sub-fields are not known to be static: such an editor admits no pruning
    editor: lexicalEditor({
      features: ({ defaultFeatures }) =>
        defaultFeatures.filter((feature) => !['relationship', 'upload'].includes(feature.key)),
    }),
    localization: { defaultLocale: 'en', fallback: true, locales },
    secret: 'TEST_SECRET',
    telemetry: false,
    typescript: { autoGenerate: false },
  })
  const previousDrop = process.env.PAYLOAD_DROP_DATABASE
  process.env.PAYLOAD_DROP_DATABASE = 'true'
  try {
    payload = await getPayload({ config, cron: false, key: 'wpblane-localePrune' })
  } finally {
    if (previousDrop === undefined) {
      delete process.env.PAYLOAD_DROP_DATABASE
    } else {
      process.env.PAYLOAD_DROP_DATABASE = previousDrop
    }
  }
  for (const slug of slugs) {
    await seed(slug)
  }
})

afterAll(async () => {
  delete process.env.PAYLOAD_MONGO_DRIVER_LOCALE_PRUNE
  delete process.env.PAYLOAD_MONGO_DRIVER_VERIFY
  refreshLocalePrune()
  refreshVerifyMode()
  await payload?.destroy()
  await dropDatabases([dbName])
})

const run = async (prune: boolean, query: Record<string, unknown>) => {
  if (prune) {
    delete process.env.PAYLOAD_MONGO_DRIVER_LOCALE_PRUNE
    process.env.PAYLOAD_MONGO_DRIVER_VERIFY = 'strict'
  } else {
    process.env.PAYLOAD_MONGO_DRIVER_LOCALE_PRUNE = 'off'
    delete process.env.PAYLOAD_MONGO_DRIVER_VERIFY
  }
  refreshLocalePrune()
  refreshVerifyMode()
  const before = getDriverLaneStats().localePrune.pruned
  const result = await payload.find(query as never)
  return { pruned: getDriverLaneStats().localePrune.pruned - before, text: JSON.stringify(result) }
}

const fallbackLocales: unknown[] = [undefined, false, 'none', 'en', 'de', 'fr', ['de', 'es']]
const shapes: Record<string, unknown>[] = [
  { depth: 0 },
  { depth: 2 },
  { depth: 1, select: { meta: true, title: true } },
  { depth: 0, select: { items: false, layout: false } },
  { depth: 0, sort: 'title', where: { title: { exists: true } } },
]

describe('driver lane locale pruning', () => {
  it.each(slugs)('%s: results equal the unpruned ones', async (slug) => {
    let prunedCalls = 0
    for (const locale of [...locales, 'all']) {
      for (const fallbackLocale of fallbackLocales) {
        for (const shape of shapes) {
          const query = {
            collection: slug,
            fallbackLocale,
            locale,
            overrideAccess: false,
            ...shape,
          }
          const reference = await run(false, query)
          const pruned = await run(true, query)
          expect(reference.pruned).toBe(0)
          expect(pruned.text, JSON.stringify({ fallbackLocale, locale, shape })).toBe(
            reference.text,
          )
          prunedCalls += pruned.pruned
        }
      }
    }
    expect(verifyStats.divergent).toEqual({})
    if (slug === 'pages') {
      expect(prunedCalls).toBeGreaterThan(0)
    } else {
      expect(prunedCalls).toBe(0)
    }
  })
})
