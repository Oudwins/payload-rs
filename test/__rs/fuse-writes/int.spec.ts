import { expect } from 'vitest'

/**
 * Differential corpus of the fused writes' write-side library (packages/engine-rs/FUSED_WRITES.md
 * section 12): every case runs upstream's `create` / `update` on the TS engine and
 * `fuseWritePrepare` on the same input with the same clock and row id readings; the BSON mongoose
 * sends, the stored document, the caller's data, `req.context` and validation errors must be equal
 * or the library must bail.
 *
 *   PAYLOAD_ENGINE=ts PAYLOAD_DATABASE=mongodb MONGODB_URL='mongodb://.../<db>?...' \
 *     pnpm test:int --config test/__rs/mongo-harness/vitest.config.ts test/__rs/fuse-writes/int.spec.ts
 */
import type { Case, Fixtures } from './corpus.js'

import { buildWritePlan } from '../../../packages/engine-rs/src/fuse-write/writePlan.js'
import { test } from '../../__helpers/int/vitest.js'
import { requireTsEngine } from '../requireTsEngine.js'
import { finish, fixtures, runAll } from './corpus.js'

requireTsEngine({ file: 'test/__rs/fuse-writes/int.spec.ts' })

const storedSlugs = (n: number) => ({ raw: { title: 'r', slug: `s${n}`, plainSlug: `p${n}` } })

const slugCases = (): Case[] => [
  ...[
    { name: 'create (looks up)', data: { title: 'Fresh' } },
    { name: 'update keeping the stored slugs', data: { title: 't' }, seed: storedSlugs(1) },
    { name: 'update with a value slugifying to it', data: { slug: ' S2 ' }, seed: storedSlugs(2) },
    { name: 'update with an empty slug', data: { slug: '' }, seed: storedSlugs(3) },
    { name: 'update with a slug of symbols', data: { slug: '!!!' }, seed: storedSlugs(4) },
    { name: 'update with a null slug', data: { slug: null }, seed: storedSlugs(5) },
    { name: 'update with a new slug (looks up)', data: { slug: 'other' }, seed: storedSlugs(6) },
    { name: 'update with a number slug', data: { slug: 7 }, seed: storedSlugs(7) },
    {
      name: 'raw: update without stored slugs (looks up)',
      data: { title: 't' },
      seed: { raw: { title: 'r' } },
    },
    {
      name: 'update of a created document',
      data: { title: 'later' },
      seed: { data: { title: 'Hello World' } },
    },
  ].map((c) => ({ ...c, collection: 'slugs' })),
  ...[
    { name: 'custom slugify: create', data: { title: 'c' } },
    {
      name: 'custom slugify: update',
      data: { title: 't' },
      seed: { raw: { title: 'r', customSlug: 'R' } },
    },
  ].map((c) => ({ ...c, collection: 'customSlugs' })),
]

const minimalCreates = (f: Fixtures): Case[] =>
  [
    { name: 'title only', data: { title: 'a' } },
    { name: 'all fields', data: { title: 'a', views: 5, revision: '7', author: f.author } },
    { name: 'number title', data: { title: 7 } },
    { name: 'padded number string', data: { title: 'x', views: '  12 ' } },
    { name: 'empty number string', data: { title: 'x', views: '' } },
    { name: 'empty relationship', data: { title: 'x', author: '' } },
    { name: 'none relationship', data: { title: 'x', author: 'none' } },
    { name: 'null relationship', data: { title: 'x', author: null } },
    { name: 'invalid relationship', data: { title: 'x', author: 'not-an-id' } },
    { name: 'missing required', data: {} },
    { name: 'empty required', data: { title: '' } },
    { name: 'negative zero', data: { title: 'x', views: -0 } },
    { name: 'double', data: { title: 'x', views: 1.5, revision: 2 ** 31 } },
    { name: 'large integer', data: { title: 'x', views: 2 ** 53 } },
    { name: 'unknown key', data: { title: 'x', extra: 'unknown', nested: { a: 1 } } },
    { name: 'given createdAt', data: { title: 'x', createdAt: '2020-01-01T00:00:00.000Z' } },
    { name: 'given updatedAt', data: { title: 'x', updatedAt: '2020-01-01T00:00:00.000Z' } },
    { name: 'null updatedAt', data: { title: 'x', updatedAt: null } },
    { name: 'date updatedAt', data: { title: 'x', createdAt: new Date(1_600_000_000_000) } },
    { name: 'populated relationship', data: { title: 'x', author: { id: f.author, name: 'a' } } },
    { name: 'undefined values', data: { title: 'x', views: undefined, author: undefined } },
    { name: 'boolean views', data: { title: 'x', views: true } },
    { name: 'object views', data: { title: 'x', views: { $inc: 1 } } },
    { name: 'user', data: { title: 'x' }, user: true },
    {
      name: 'user, createdBy given',
      data: { title: 'x', createdBy: { relationTo: 'users', value: f.author } },
      user: true,
    },
    { name: 'createdBy without user', data: { title: 'x', updatedBy: null } },
    { name: 'id given', data: { id: f.author, title: 'x' } },
    { name: 'dotted key', data: { title: 'x', 'a.b': 1 } },
  ].map((c) => ({ ...c, collection: 'minimal' }))

const minimalUpdates = (f: Fixtures): Case[] =>
  [
    { name: 'title', data: { title: 'b' }, seed: { data: { title: 'a', views: 3 } } },
    { name: 'views string', data: { views: '9' }, seed: { data: { title: 'a' } } },
    {
      name: 'author',
      data: { author: f.author2 },
      seed: { data: { title: 'a', author: f.author } },
    },
    {
      name: 'author null',
      data: { author: null },
      seed: { data: { title: 'a', author: f.author } },
    },
    { name: 'empty data', data: {}, seed: { data: { title: 'a' } } },
    { name: 'clear required', data: { title: '' }, seed: { data: { title: 'a' } } },
    { name: 'user', data: { revision: 1 }, seed: { data: { title: 'a' } }, user: true },
    { name: 'unknown key', data: { title: 'b', other: 1 }, seed: { data: { title: 'a' } } },
    {
      name: 'raw: double views, unknown key, string date',
      data: { revision: 2 },
      seed: {
        raw: {
          title: 'raw',
          views: 5.0,
          unknown: 'kept?',
          createdAt: '2020-01-01T00:00:00.000Z',
          updatedAt: new Date(1_500_000_000_000),
        },
      },
    },
    {
      name: 'raw: negative zero and missing fields',
      data: { title: 'b' },
      seed: { raw: { title: 'raw', views: -0 } },
    },
    {
      name: 'raw: string author id',
      data: { views: 1 },
      seed: { raw: { title: 'raw', author: f.author, createdAt: new Date(1_500_000_000_000) } },
    },
  ].map((c) => ({ ...c, collection: 'minimal' }))

let slugs = 0

/** The perf suite's rich text (test/__rs/perf/configs.mjs `richText`). */
const richText = (text: string) => ({
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text, version: 1 },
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

const emptyParagraph = {
  root: { type: 'root', children: [{ type: 'paragraph', children: [], version: 1 }], version: 1 },
}

const list = {
  root: {
    type: 'root',
    children: [
      {
        type: 'list',
        listType: 'bullet',
        tag: 'ul',
        children: [
          {
            type: 'listitem',
            value: 1,
            children: [{ type: 'text', text: 'a', version: 1 }],
            version: 1,
          },
          { type: 'listitem', value: 2, children: [], version: 1 },
        ],
        version: 1,
      },
      {
        type: 'heading',
        tag: 'h2',
        children: [{ type: 'text', text: 'h', version: 1 }],
        version: 1,
      },
      { type: 'quote', children: [{ type: 'linebreak', version: 1 }], version: 1 },
    ],
    version: 1,
  },
}

const headings = {
  root: {
    type: 'root',
    children: [
      {
        type: 'heading',
        tag: 'h2',
        children: [{ type: 'text', text: 'h', version: 1 }],
        version: 1,
      },
      { type: 'quote', children: [{ type: 'linebreak', version: 1 }], version: 1 },
      { type: 'paragraph', children: [], version: 1 },
      { type: 'horizontalrule', version: 1 },
    ],
    version: 1,
  },
}

const link = (url: string) => ({
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            children: [{ type: 'text', text: 'l', version: 1 }],
            fields: { linkType: 'custom', newTab: false, url },
            version: 3,
          },
        ],
        version: 1,
      },
    ],
    version: 1,
  },
})

const block = {
  root: {
    type: 'root',
    children: [
      {
        type: 'block',
        fields: { id: '65f000000000000000000001', blockType: 'myBlock', someTextRequired: 'x' },
        version: 2,
      },
    ],
    version: 1,
  },
}

const typicalDoc = (f: Fixtures) => ({
  title: 'Post',
  views: 10,
  author: f.author,
  slug: `post-${++slugs}`,
  excerpt: 'An excerpt',
  content: richText('Body text'),
  stage: 'published',
  publishedAt: '2024-05-06T07:08:09.000Z',
  featured: true,
  categories: [f.category, f.category2],
  tags: [{ tag: 'one' }, { tag: 'two' }],
  seo: { title: 'SEO', description: 'Desc' },
})

const typicalCreates = (f: Fixtures): Case[] =>
  [
    { name: 'full', data: typicalDoc(f) },
    { name: 'title only', data: { title: 't' } },
    { name: 'checkbox strings', data: { title: 't', featured: 'false' } },
    { name: 'empty checkbox string', data: { title: 't', featured: '' } },
    { name: 'invalid select', data: { title: 't', stage: 'nope' } },
    { name: 'select null', data: { title: 't', stage: null } },
    { name: 'date forms', data: { title: 't', publishedAt: '2024-05-06' } },
    { name: 'date local form', data: { title: 't', publishedAt: '2024-05-06T07:08:09' } },
    { name: 'invalid date', data: { title: 't', publishedAt: 'not a date' } },
    { name: 'date number', data: { title: 't', publishedAt: 1_700_000_000_000 } },
    {
      name: 'categories populated',
      data: { title: 't', categories: [{ id: f.category }, f.category2] },
    },
    { name: 'categories empty string', data: { title: 't', categories: '' } },
    { name: 'categories single string', data: { title: 't', categories: f.category } },
    { name: 'categories with null', data: { title: 't', categories: [f.category, null] } },
    {
      name: 'tags with ids',
      data: { title: 't', tags: [{ id: '64b7f0f0f0f0f0f0f0f0f0f0', tag: 'x' }] },
    },
    { name: 'tags zero', data: { title: 't', tags: 0 } },
    { name: 'tags string', data: { title: 't', tags: 'abc' } },
    { name: 'tags with null row', data: { title: 't', tags: [null, { tag: 'a' }] } },
    { name: 'tag id null', data: { title: 't', tags: [{ id: null, tag: 'a' }] } },
    { name: 'tag numeric id', data: { title: 't', tags: [{ id: 5, tag: 'a' }] } },
    { name: 'tag unknown key', data: { title: 't', tags: [{ tag: 'a', other: 1 }] } },
    { name: 'seo partial', data: { title: 't', seo: { title: 's' } } },
    { name: 'seo string', data: { title: 't', seo: 'x' } },
    { name: 'seo null', data: { title: 't', seo: null } },
    { name: 'seo unknown key', data: { title: 't', seo: { title: 's', z: 1 } } },
    { name: 'user', data: typicalDoc(f), user: true },
  ].map((c) => ({ ...c, collection: 'typical' }))

const typicalUpdates = (f: Fixtures): Case[] =>
  [
    {
      name: 'whole document',
      data: { ...typicalDoc(f), title: 'b' },
      seed: { data: typicalDoc(f) },
    },
    { name: 'scalar', data: { revision: 3 }, seed: { data: typicalDoc(f) } },
    { name: 'relationship', data: { author: f.author2 }, seed: { data: typicalDoc(f) } },
    { name: 'categories', data: { categories: [f.category2] }, seed: { data: typicalDoc(f) } },
    { name: 'tags replaced', data: { tags: [{ tag: 'new' }] }, seed: { data: typicalDoc(f) } },
    { name: 'seo partial', data: { seo: { description: 'd2' } }, seed: { data: typicalDoc(f) } },
    { name: 'invalid stage', data: { stage: 'bad' }, seed: { data: typicalDoc(f) } },
    { name: 'user', data: { title: 'u' }, seed: { data: typicalDoc(f) }, user: true },
    {
      name: 'raw: rows without ids, missing group',
      data: { title: 'b' },
      seed: { raw: { title: 'raw', tags: [{ tag: 'a' }], featured: 'yes' } },
    },
    {
      name: 'raw: unknown keys everywhere',
      data: { views: 2 },
      seed: {
        raw: {
          title: 'raw',
          seo: { title: 's', junk: 1 },
          tags: [{ id: 'x1', tag: 'a', junk: 2 }],
          junk: { deep: true },
        },
      },
    },
  ].map((c) => ({ ...c, collection: 'typical' }))

const kindsCreates = (f: Fixtures): Case[] =>
  [
    { name: 'defaults only', data: {} },
    { name: 'text too long', data: { text: 'x'.repeat(11) } },
    { name: 'text too short', data: { text: 'x' } },
    { name: 'texts too many', data: { texts: ['a', 'b', 'c', 'd'] } },
    { name: 'texts', data: { texts: ['a', 'b'] } },
    { name: 'textarea long', data: { textarea: 'y'.repeat(21) } },
    { name: 'email invalid', data: { email: 'nope' } },
    { name: 'email', data: { email: 'a@b.co' } },
    { name: 'number over max', data: { number: 101 } },
    { name: 'number under min', data: { number: -101 } },
    { name: 'number ok', data: { number: 50, numbers: [1, 2.5, -0] } },
    { name: 'numbers empty', data: { numbers: [] } },
    { name: 'numbers strings', data: { numbers: ['1', '2'] } },
    { name: 'checkbox true string', data: { checkbox: 'true' } },
    { name: 'checkbox yes', data: { checkbox: 'yes' } },
    { name: 'date', data: { date: '2020-02-03T04:05:06.007Z' } },
    { name: 'select', data: { select: 'c', selects: ['a', 'b'] } },
    { name: 'select invalid', data: { select: 'z' } },
    { name: 'selects duplicates', data: { selects: ['a', 'a'] } },
    { name: 'rel', data: { rel: f.author, rels: [f.category] } },
    { name: 'poly', data: { poly: { relationTo: 'authors', value: f.author } } },
    { name: 'poly categories', data: { poly: { relationTo: 'categories', value: f.category } } },
    {
      name: 'polys',
      data: {
        polys: [
          { relationTo: 'authors', value: f.author },
          { relationTo: 'categories', value: { id: f.category } },
        ],
      },
    },
    { name: 'polys single object', data: { polys: { relationTo: 'authors', value: f.author } } },
    { name: 'group', data: { group: { a: 'x', n: 2, inner: { deep: 'd' } } } },
    { name: 'group empty', data: { group: {} } },
    {
      name: 'rows',
      data: {
        rows: [
          { label: 'r1', children: [{ name: 'c1' }, { name: 'c2' }] },
          { label: 'r2', count: 3, meta: { note: 'n' } },
        ],
      },
    },
    { name: 'rows missing label', data: { rows: [{ count: 2 }] } },
    {
      name: 'rows too many',
      data: {
        rows: [{ label: 'a' }, { label: 'b' }, { label: 'c' }, { label: 'd' }, { label: 'e' }],
      },
    },
    { name: 'row and collapsible', data: { inRow: 'r', inCollapsible: 9, inTab: true } },
    {
      name: 'errors everywhere',
      data: { text: 'x', number: 1000, select: 'q', rows: [{}], email: 'x' },
    },
    { name: 'textRequired cleared', data: { textRequired: '' } },
  ].map((c) => ({ ...c, collection: 'kinds' }))

const node = (n: Record<string, unknown>) => ({
  root: { type: 'root', children: [{ type: 'paragraph', children: [n], version: 1 }], version: 1 },
})

const richCreates = (f: Fixtures): Case[] =>
  [
    { name: 'paragraph', data: { required: richText('r'), body: richText('b') } },
    { name: 'required missing', data: { body: richText('b') } },
    { name: 'required empty paragraph', data: { required: emptyParagraph } },
    { name: 'required empty text', data: { required: richText('') } },
    { name: 'lists, headings, quotes', data: { required: list, body: list } },
    { name: 'link', data: { required: link('https://payloadcms.com') } },
    {
      name: 'relationship node',
      data: {
        required: node({
          type: 'relationship',
          format: '',
          relationTo: 'authors',
          value: f.author,
          version: 2,
        }),
      },
    },
    {
      name: 'relationship node, collection not enabled',
      data: {
        required: node({
          type: 'relationship',
          format: '',
          relationTo: 'nope',
          value: f.author,
          version: 2,
        }),
      },
    },
    {
      name: 'upload node, no upload collections',
      data: {
        required: node({
          type: 'upload',
          fields: null,
          format: '',
          relationTo: 'media',
          value: f.author,
          version: 3,
        }),
      },
    },
    {
      name: 'link in body',
      data: { required: richText('r'), body: link('https://payloadcms.com') },
    },
    { name: 'block with id', data: { required: richText('r'), body: block } },
    {
      name: 'nested and rows',
      data: { required: richText('r'), nested: { text: list }, items: [{ text: richText('i') }] },
    },
    {
      name: 'nested and rows, no lists',
      data: {
        required: richText('r'),
        nested: { text: headings },
        items: [{ text: richText('i') }, {}],
      },
    },
    { name: 'headings and quotes', data: { required: headings, body: headings } },
    {
      name: 'invalid heading tag',
      data: {
        required: {
          root: { type: 'root', children: [{ type: 'heading', tag: 'h9', children: [] }] },
        },
      },
    },
    {
      name: 'list without tag, deep',
      data: {
        required: richText('r'),
        nested: {
          text: {
            root: {
              type: 'root',
              children: [{ type: 'quote', children: [{ type: 'list', children: [] }] }],
            },
          },
        },
      },
    },
    {
      name: 'list item value string',
      data: {
        required: {
          root: {
            type: 'root',
            children: [
              {
                type: 'list',
                tag: 'ol',
                children: [{ type: 'listitem', value: '1', children: [] }],
              },
            ],
          },
        },
      },
    },
    { name: 'string state', data: { required: JSON.stringify(richText('s')) } },
    { name: 'null state', data: { required: richText('r'), body: null } },
    { name: 'root without children', data: { required: { root: { type: 'root' } } } },
  ].map((c) => ({ ...c, collection: 'rich' }))

const richUpdates = (): Case[] =>
  [
    {
      name: 'replace',
      data: { required: richText('new') },
      seed: { data: { required: richText('old') } },
    },
    {
      name: 'other field',
      data: { items: [] },
      seed: { data: { required: richText('r'), body: richText('b') } },
    },
    {
      name: 'stored block with id',
      data: { required: richText('x') },
      seed: { data: { required: richText('r'), body: block } },
    },
    {
      name: 'raw: numbers as doubles',
      data: { body: richText('b') },
      seed: {
        raw: {
          required: {
            root: {
              type: 'root',
              children: [
                { type: 'paragraph', children: [{ type: 'text', text: 't', version: 1.5 }] },
              ],
            },
          },
        },
      },
    },
  ].map((c) => ({ ...c, collection: 'rich' }))

const hero = (heading: string) => ({ blockType: 'hero', heading })

const pagesCreates = (f: Fixtures): Case[] =>
  [
    {
      name: 'blocks',
      data: {
        layout: [hero('h'), { blockType: 'gallery', items: [{ caption: 'c' }], author: f.author }],
      },
    },
    { name: 'content block', data: { layout: [{ blockType: 'content', body: richText('b') }] } },
    { name: 'missing required in block', data: { layout: [hero('h'), { blockType: 'hero' }] } },
    {
      name: 'too many blocks',
      data: { layout: [hero('1'), hero('2'), hero('3'), hero('4'), hero('5')] },
    },
    { name: 'unknown block type', data: { layout: [{ blockType: 'nope', x: 1 }, hero('h')] } },
    { name: 'no block type', data: { layout: [{ heading: 'h' }] } },
    { name: 'block with id', data: { layout: [{ ...hero('h'), id: '64b7f0f0f0f0f0f0f0f0f0aa' }] } },
    { name: 'block unknown key', data: { layout: [{ ...hero('h'), junk: 1 }] } },
    { name: 'layout zero', data: { layout: 0 } },
    { name: 'layout object', data: { layout: { blockType: 'hero' } } },
    { name: 'gallery invalid author', data: { layout: [{ blockType: 'gallery', author: 'x' }] } },
  ].map((c) => ({ ...c, collection: 'pages' }))

const pagesUpdates = (f: Fixtures): Case[] =>
  [
    {
      name: 'replace blocks',
      data: { layout: [hero('new')] },
      seed: { data: { layout: [hero('old'), { blockType: 'gallery' }] } },
    },
    {
      name: 'title only',
      data: { title: 't' },
      seed: { data: { layout: [hero('old'), { blockType: 'gallery', author: f.author }] } },
    },
    { name: 'clear layout', data: { layout: [] }, seed: { data: { layout: [hero('old')] } } },
    {
      name: 'raw: unknown blocks and keys',
      data: { title: 't' },
      seed: {
        raw: {
          layout: [{ blockType: 'hero', heading: 'h', junk: 1 }, { blockType: 'gone', a: 1 }, null],
        },
      },
    },
  ].map((c) => ({ ...c, collection: 'pages' }))

const kindsUpdates = (f: Fixtures): Case[] =>
  [
    {
      name: 'rows kept by id',
      data: { rows: [{ label: 'changed' }] },
      seed: { data: { rows: [{ label: 'r1', children: [{ name: 'c' }] }] } },
    },
    {
      name: 'group partial',
      data: { group: { n: 5 } },
      seed: { data: { group: { a: 'x', inner: { deep: 'd' } } } },
    },
    {
      name: 'poly change',
      data: { poly: { relationTo: 'categories', value: f.category } },
      seed: { data: { poly: { relationTo: 'authors', value: f.author } } },
    },
    { name: 'numbers', data: { numbers: [9] }, seed: { data: { numbers: [1, 2] } } },
    {
      name: 'raw: group as string, rows null',
      data: { text: 'ok' },
      seed: { raw: { group: 'str', rows: null, numbers: [1] } },
    },
  ].map((c) => ({ ...c, collection: 'kinds' }))

/** Collections with drafts: creates, draft saves (version only), publishes over drafts. */
const draftCases = (f: Fixtures): Case[] => [
  { name: 'create, default status', collection: 'drafts', data: { title: 'a' } },
  {
    name: 'create published',
    collection: 'drafts',
    data: { _status: 'published', author: f.author, items: [{ label: 'x' }], title: 'b' },
  },
  { name: 'create draft without title', collection: 'drafts', data: { views: 3 }, draft: true },
  {
    name: 'create draft with status published',
    collection: 'drafts',
    data: { _status: 'published', title: 'c' },
    draft: true,
  },
  { name: 'create invalid (publish)', collection: 'drafts', data: { views: 1 } },
  {
    name: 'create draft, validated, invalid',
    collection: 'validatedDrafts',
    data: { count: 11 },
    draft: true,
  },
  {
    name: 'create draft, validated',
    collection: 'validatedDrafts',
    data: { title: 'v' },
    draft: true,
  },
  {
    name: 'draft save over published',
    collection: 'drafts',
    data: { items: [{ label: 'new' }], title: 'next' },
    draft: true,
    seed: { data: { _status: 'published', items: [{ label: 'old' }], title: 'live' } },
  },
  {
    name: 'draft save over a draft',
    collection: 'drafts',
    data: { meta: { note: 'n' } },
    draft: true,
    seed: { data: { title: 'd1' }, draft: true, updates: [{ data: { title: 'd2' }, draft: true }] },
  },
  {
    name: 'draft save without required title',
    collection: 'drafts',
    data: { title: null },
    draft: true,
    seed: { data: { title: 'x' } },
  },
  {
    name: 'publish over the latest draft',
    collection: 'drafts',
    data: { _status: 'published' },
    seed: { data: { title: 'p1' }, updates: [{ data: { title: 'p2', views: 7 }, draft: true }] },
  },
  {
    name: 'draft update sending published',
    collection: 'drafts',
    data: { _status: 'published', title: 'q2' },
    draft: true,
    seed: { data: { title: 'q1' } },
  },
  {
    name: 'update without draft keeps the draft status',
    collection: 'drafts',
    data: { views: 9 },
    seed: { data: { title: 'r1' }, updates: [{ data: { title: 'r2' }, draft: true }] },
  },
  {
    name: 'validated draft save, invalid',
    collection: 'validatedDrafts',
    data: { count: 12 },
    draft: true,
    seed: { data: { title: 'w' } },
  },
]

/** restoreVersion of a seeded document's versions (`restore`: the version's index, oldest first). */
const restoreCases = (f: Fixtures): Case[] => [
  {
    name: 'restore the first published version',
    collection: 'drafts',
    data: {},
    restore: 0,
    seed: {
      data: { _status: 'published', author: f.author, items: [{ label: 'a' }], title: 'v1' },
      updates: [{ data: { items: [], meta: { note: 'n' }, title: 'v2', views: 4 } }],
    },
  },
  {
    name: 'restore a draft version',
    collection: 'drafts',
    data: {},
    restore: 1,
    seed: {
      data: { _status: 'published', title: 'p' },
      updates: [{ data: { title: 'd', views: 2 }, draft: true }, { data: { title: 'p2' } }],
    },
  },
  {
    name: 'restore as a draft',
    collection: 'drafts',
    data: {},
    draft: true,
    restore: 0,
    seed: { data: { _status: 'published', title: 'old' }, updates: [{ data: { title: 'new' } }] },
  },
  {
    name: 'restore the latest version',
    collection: 'drafts',
    data: {},
    restore: 1,
    seed: { data: { title: 'a' }, updates: [{ data: { title: 'b' }, draft: true }] },
  },
  {
    name: 'restore by a user',
    collection: 'drafts',
    data: {},
    restore: 0,
    seed: { data: { title: 'u1' }, updates: [{ data: { title: 'u2' } }] },
    user: true,
  },
  {
    name: 'restore, validated drafts',
    collection: 'validatedDrafts',
    data: {},
    restore: 0,
    seed: { data: { count: 3, title: 'v' }, updates: [{ data: { count: 4 } }] },
  },
  {
    name: 'restore an invalid draft (draft validation)',
    collection: 'validatedDrafts',
    data: {},
    restore: 1,
    seed: { data: { title: 'w' }, updates: [{ data: { count: 3 }, draft: true }] },
  },
  {
    name: 'restore without drafts (array and block defaults)',
    collection: 'defaultRows',
    data: {},
    restore: 0,
    seed: { data: { title: 'r1' }, updates: [{ data: { rows: [], title: 'r2' } }] },
  },
  {
    name: 'restore without drafts, beyond maxPerDoc',
    collection: 'defaultRows',
    data: {},
    restore: 2,
    seed: {
      data: { title: 'm1' },
      updates: [2, 3, 4, 5, 6].map((n) => ({ data: { title: `m${n}` } })),
    },
  },
  {
    name: 'restore, unnamed groups and radios (invalid)',
    collection: 'grouped',
    data: {},
    restore: 0,
    seed: { data: {}, draft: true, updates: [{ data: {}, draft: true }] },
  },
]

const uploadCases = (f: Fixtures): Case[] =>
  [
    { name: 'single', data: { required: f.author } },
    { name: 'missing required', data: { image: f.author } },
    { name: 'empty string', data: { required: f.author, image: '' } },
    { name: 'populated', data: { required: { id: f.author2 } } },
    { name: 'gallery', data: { required: f.author, gallery: [f.author, { id: f.author2 }] } },
    {
      name: 'gallery too long',
      data: { required: f.author, gallery: [f.author, f.author, f.author] },
    },
    {
      name: 'poly',
      data: { required: f.author, either: { relationTo: 'authors', value: f.author } },
    },
    {
      name: 'poly unknown',
      data: { required: f.author, either: { relationTo: 'other', value: 'x' } },
    },
    { name: 'invalid id', data: { required: 'nope' } },
    { name: 'number id', data: { required: 5 } },
  ].map((c) => ({ ...c, collection: 'withUploads' }))

/** Updates of an upload collection without a file (stored documents as upload creates leave them). */
const uploadUpdates = (): Case[] => {
  const stored = (filename: string, extra: Record<string, unknown> = {}) => ({
    raw: {
      alt: 'a',
      filename,
      filesize: 10,
      mimeType: 'text/plain',
      url: `/api/media/file/${encodeURIComponent(filename)}`,
      createdAt: new Date('2026-01-02T03:04:05.000Z'),
      updatedAt: new Date('2026-01-02T03:04:05.000Z'),
      ...extra,
    },
  })
  return [
    { name: 'alt', data: { alt: 'b' }, seed: stored('1-a.txt') },
    { name: 'alt cleared', data: { alt: null }, seed: stored('2-a.txt') },
    { name: 'encoded filename', data: { alt: 'b' }, seed: stored("a b#?%ü€'(x).txt") },
    { name: 'no stored url', data: { alt: 'b' }, seed: stored('3-a.txt', { url: null }) },
    { name: 'no url key', data: { alt: 'b' }, seed: { raw: { alt: 'a', filename: '4-a.txt' } } },
    {
      name: 'external url',
      data: { alt: 'b' },
      seed: stored('5-a.txt', { url: 'https://cdn.example.com/a.txt' }),
    },
    { name: 'no filename', data: { alt: 'b' }, seed: { raw: { alt: 'a' } } },
    {
      name: 'original group',
      data: { alt: 'b' },
      seed: stored('6-a.txt', { original: { filename: 'o b.txt', filesize: 5 } }),
    },
    {
      name: 'original without filename',
      data: { alt: 'b' },
      seed: stored('7-a.txt', { original: { mimeType: 'text/plain' } }),
    },
    { name: 'invalid stored filename', data: { alt: 'b' }, seed: stored('../a.txt') },
    { name: 'windows absolute filename', data: { alt: 'b' }, seed: stored('C:\\a.txt') },
    { name: 'empty data', data: {}, seed: stored('8-a.txt') },
  ].map((c) => ({ ...c, collection: 'media' }))
}

/**
 * Creates of an upload collection with a file, from the data `generateFileData` gives the Rust
 * prepare (the split prepare of src/fuse-write/upload.ts): the file's name, type and size, its
 * original, focal point and dimensions (`fileData` creates without a file, where upstream's
 * `generateFileData` returns the data as it is).
 */
const uploadFileCreates = (): Case[] => {
  const fileData = (filename: string, extra: Record<string, unknown> = {}) => ({
    alt: 'a',
    filename,
    filesize: 10,
    focalX: 50,
    focalY: 50,
    mimeType: 'text/plain',
    original: {
      _objectKey: undefined,
      filename,
      filesize: 10,
      mimeType: 'text/plain',
      prefix: undefined,
      url: `/api/fileData/file/${encodeURIComponent(filename)}`,
    },
    ...extra,
  })
  return [
    { name: 'text file', data: fileData('a-original.txt') },
    { name: 'encoded filename', data: fileData("a b#?%ü€'(x)-original.txt") },
    {
      name: 'image dimensions',
      data: fileData('i-original.png', {
        height: 20,
        mimeType: 'image/png',
        width: 10,
      }),
    },
    { name: 'no focal point', data: { ...fileData('f-original.txt'), focalX: undefined } },
    { name: 'prefix', data: fileData('p-original.txt', { prefix: 'folder' }) },
    { name: 'no original', data: { ...fileData('n-original.txt'), original: undefined } },
    { name: 'no file', data: { alt: 'only metadata' } },
    { name: 'refused filename', data: fileData('../a.txt') },
    { name: 'windows absolute filename', data: fileData('C:\\a.txt') },
  ].map((c) => ({ ...c, collection: 'fileData' }))
}

const jsonCases = (): Case[] =>
  [
    { name: 'object', data: { data: { a: 1, b: [true, null, 'x'] }, required: { r: 1 } } },
    { name: 'array', data: { data: [1, 2.5, -0, { n: {} }], required: [0] } },
    { name: 'scalars', data: { data: 'text', required: 5 } },
    { name: 'missing required', data: { data: {} } },
    { name: 'empty object required', data: { required: {} } },
    { name: 'null', data: { data: null, required: false } },
    { name: 'large numbers', data: { required: { big: 2 ** 40, neg: -(2 ** 31) - 1 } } },
    { name: 'rows', data: { required: 1, rows: [{ payload: { k: 'v' } }, {}] } },
    { name: 'dollar key', data: { required: { $set: 1 } } },
    { name: 'dotted key', data: { required: { 'a.b': 1 } } },
    { name: 'nested empty', data: { required: { a: {}, b: [] } } },
  ].map((c) => ({ ...c, collection: 'jsons' }))

const jsonUpdates = (): Case[] =>
  [
    { name: 'replace', data: { data: { z: 1 } }, seed: { data: { required: 1, data: { a: 1 } } } },
    { name: 'clear', data: { data: null }, seed: { data: { required: 1, data: { a: 1 } } } },
    { name: 'clear required', data: { required: null }, seed: { data: { required: 1 } } },
    { name: 'untouched', data: { rows: [] }, seed: { data: { required: { deep: [1] } } } },
  ].map((c) => ({ ...c, collection: 'jsons' }))

const codeCases = (): Case[] =>
  [
    { name: 'full', data: { required: 'a()', rows: [{ line: 'b' }, {}], snippet: 'let x' } },
    { name: 'missing required', data: { snippet: 'y' } },
    { name: 'empty required', data: { required: '' } },
    { name: 'ui keys in data', data: { banner: 'b', conditional: 1, required: 'r' } },
    { name: 'null code', data: { required: 'r', snippet: null } },
    { name: 'number code', data: { required: 5 } },
    { name: 'condition false', data: { required: 'r', snippet: '' } },
  ].map((c) => ({ ...c, collection: 'codes' }))

const codeUpdates = (): Case[] =>
  [
    { name: 'replace', data: { snippet: 'z' }, seed: { data: { required: 'r', snippet: 'a' } } },
    { name: 'clear required', data: { required: '' }, seed: { data: { required: 'r' } } },
    { name: 'untouched', data: { rows: [] }, seed: { data: { required: 'r', withDefault: 'q' } } },
    { name: 'ui key', data: { banner: 'x' }, seed: { data: { required: 'r' } } },
  ].map((c) => ({ ...c, collection: 'codes' }))

const schemaJsonCases = (): Case[] =>
  [
    { name: 'valid enum', data: { json: { foo: 'bar' }, typed: { name: 'ab' } } },
    { name: 'invalid enum', data: { json: { foo: 'bad' }, typed: { name: 'ab' } } },
    { name: 'number enum', data: { json: { number: 5, baz: 'kept' }, typed: { name: 'n' } } },
    { name: 'negative zero enum', data: { json: { number: -0 }, typed: { name: 'n' } } },
    {
      name: 'nested strict objects',
      data: {
        json: { array: [{ text: 'a', object: { array: [1, 2.5], text: 't' } }, {}] },
        typed: { name: 'n' },
      },
    },
    { name: 'strict extra key', data: { json: { array: [{ other: 1 }] }, typed: { name: 'n' } } },
    { name: 'not an object', data: { json: [1], typed: { name: 'n' } } },
    { name: 'empty values', data: { json: {}, typed: [] } },
    { name: 'null json', data: { json: null, typed: { name: 'n' } } },
    { name: 'missing required', data: { json: { foo: 'bar' } } },
    { name: 'empty required', data: { typed: {} } },
    {
      name: 'catchall integers',
      data: { typed: { name: 'n', score: 5, other: null, zero: 0, top: 100 } },
    },
    { name: 'catchall out of range', data: { typed: { name: 'n', score: 101 } } },
    { name: 'catchall fraction', data: { typed: { name: 'n', score: 1.5 } } },
    { name: 'catchall string', data: { typed: { name: 'n', score: '5' } } },
    { name: 'required key absent', data: { typed: { flag: true } } },
    { name: 'code points', data: { typed: { name: '😀😀😀😀' } } },
    { name: 'too long', data: { typed: { name: 'abcde' } } },
    { name: 'empty name', data: { typed: { name: '' } } },
    {
      name: 'every keyword',
      data: { typed: { name: 'abcd', tags: ['a', 'b'], flag: false, ratio: 0.5, kind: 'k' } },
    },
    { name: 'too many items', data: { typed: { name: 'n', tags: ['a', 'b', 'c'] } } },
    { name: 'too few items', data: { typed: { name: 'n', tags: [] } } },
    { name: 'exclusive bound', data: { typed: { name: 'n', ratio: 1 } } },
    { name: 'wrong const', data: { typed: { name: 'n', kind: 'x' } } },
    { name: 'scalar value', data: { typed: 5 } },
    { name: 'false value', data: { typed: false } },
    { name: 'string value', data: { typed: '{"name":"n"}' } },
  ].map((c) => ({ ...c, collection: 'schemaJsons' }))

const schemaJsonUpdates = (): Case[] =>
  [
    {
      name: 'replace valid',
      data: { typed: { name: 'm', flag: true } },
      seed: { data: { typed: { name: 'n' } } },
    },
    {
      name: 'replace invalid',
      data: { json: { foo: 'nope' } },
      seed: { data: { typed: { name: 'n' } } },
    },
    {
      name: 'untouched stored',
      data: { json: { foo: 'foobar' } },
      seed: { data: { typed: { name: 'n', score: 3 } } },
    },
    {
      name: 'invalid stored, untouched',
      data: { json: { foo: 'bar' } },
      seed: { raw: { typed: { name: 'toolong', score: -1 } } },
    },
    {
      name: 'clear',
      data: { json: null },
      seed: { data: { json: { foo: 'bar' }, typed: { name: 'n' } } },
    },
  ].map((c) => ({ ...c, collection: 'schemaJsons' }))

const defaultRowsCases = (): Case[] =>
  [
    { name: 'defaults', data: {} },
    { name: 'given rows', data: { rows: [{ text: 'x' }], layout: [], group: { items: [] } } },
    { name: 'null rows', data: { rows: null, layout: null, group: { items: null } } },
    { name: 'null group', data: { title: 't', group: null } },
  ].map((c) => ({ ...c, collection: 'defaultRows' }))

const defaultRowsUpdates = (): Case[] =>
  [
    { name: 'title', data: { title: 'u' }, seed: { data: {} } },
    { name: 'clear rows', data: { rows: null, layout: [] }, seed: { data: {} } },
    { name: 'stored without rows', data: { title: 'u' }, seed: { raw: { title: 'raw' } } },
  ].map((c) => ({ ...c, collection: 'defaultRows' }))

const zonedFull = () => ({
  plain: '2024-01-02T03:04:05.000Z',
  zoned: '2027-08-12T10:00:00.000+00:00',
  zoned_tz: 'Europe/London',
  zonedRequired: '2027-08-12T01:00:00.000Z',
  zonedRequired_tz: 'Asia/Tokyo',
  fixed: '2025-10-29T20:00:00.000+00:00',
  offsets: '2027-08-12T04:30:00.000Z',
  offsets_tz: '-08:00',
  rows: [{ at: '2025-01-31T09:00:00.549Z', at_tz: 'Europe/Berlin' }, { at: null }],
  group: { at: '2025-01-31T09:00:00.000Z', at_tz: 'Europe/Berlin' },
  blocks: [{ blockType: 'dated', at: '2025-01-31T09:00:00.000Z', at_tz: 'Europe/Berlin' }],
})

const zonedCreates = (): Case[] =>
  [
    { name: 'full', data: zonedFull() },
    {
      name: 'required only',
      data: { zonedRequired: '2027-08-12T01:00:00.000Z', zonedRequired_tz: 'Europe/London' },
    },
    { name: 'required timezone missing', data: { zonedRequired: '2027-08-12T01:00:00.000Z' } },
    {
      name: 'required timezone empty',
      data: { zonedRequired: '2027-08-12T01:00:00.000Z', zonedRequired_tz: '' },
    },
    { name: 'required date missing', data: { zonedRequired_tz: 'Europe/London' } },
    {
      name: 'unsupported timezone',
      data: { zonedRequired: '2027-08-12T01:00:00.000Z', zonedRequired_tz: 'UTC' },
    },
    {
      name: 'timezone without date',
      data: { ...zonedFull(), zoned: undefined, tzRequired_tz: 'America/New_York' },
    },
    { name: 'invalid date', data: { ...zonedFull(), zoned: 'not a date' } },
    { name: 'unsupported fixed timezone', data: { ...zonedFull(), fixed_tz: 'Asia/Tokyo' } },
    { name: 'given fixed timezone', data: { ...zonedFull(), fixed_tz: 'Europe/London' } },
    { name: 'null timezone', data: { ...zonedFull(), zoned_tz: null } },
    {
      name: 'block timezone missing',
      data: { ...zonedFull(), blocks: [{ blockType: 'dated', at: '2025-01-31T09:00:00.000Z' }] },
    },
    { name: 'block date missing', data: { ...zonedFull(), blocks: [{ blockType: 'dated' }] } },
    { name: 'tz required, no date', data: { ...zonedFull(), tzRequired_tz: null } },
  ].map((c) => ({ ...c, collection: 'zonedDates' }))

const zonedUpdates = (): Case[] =>
  [
    { name: 'date only', data: { zoned: '2030-01-01T00:00:00.000Z' }, seed: { data: zonedFull() } },
    { name: 'timezone only', data: { zoned_tz: 'Asia/Tokyo' }, seed: { data: zonedFull() } },
    {
      name: 'required date, stored timezone',
      data: { zonedRequired: '2030-01-01T00:00:00.000Z' },
      seed: { data: zonedFull() },
    },
    {
      name: 'required timezone cleared',
      data: { zonedRequired_tz: null },
      seed: { data: zonedFull() },
    },
    {
      name: 'stored without timezone',
      data: { plain: '2030-01-01T00:00:00.000Z' },
      seed: { raw: { zonedRequired: new Date(1_800_000_000_000) } },
    },
    {
      name: 'rows replaced',
      data: { rows: [{ at: '2030-01-01T00:00:00.000Z' }] },
      seed: { data: zonedFull() },
    },
  ].map((c) => ({ ...c, collection: 'zonedDates' }))

const tabbedFull = (f: Fixtures) => ({
  title: 't',
  details: { summary: 's', score: 3, author: f.author, links: [{ url: 'u1' }, { url: 'u2' }] },
  flat: 'flat',
  seo: { keywords: ['k1'], meta: { note: 'n' }, inner: { deep: 'x' } },
})

const tabbedCreates = (f: Fixtures): Case[] =>
  [
    { name: 'full', data: tabbedFull(f) },
    { name: 'title only (summary missing)', data: { title: 't' } },
    { name: 'details only', data: { title: 't', details: { summary: 's' } } },
    { name: 'details null', data: { title: 't', details: null } },
    { name: 'details string', data: { title: 't', details: 'nope' } },
    { name: 'details array', data: { title: 't', details: [] } },
    { name: 'score too large', data: { title: 't', details: { summary: 's', score: 11 } } },
    { name: 'link missing url', data: { title: 't', details: { summary: 's', links: [{}] } } },
    {
      name: 'too many keywords',
      data: { title: 't', details: { summary: 's' }, seo: { keywords: ['a', 'b', 'c'] } },
    },
    {
      name: 'inner deep empty',
      data: { title: 't', details: { summary: 's' }, seo: { inner: { deep: '' } } },
    },
    { name: 'author string', data: { title: 't', details: { summary: 's', author: '' } } },
    { name: 'unknown key in tab', data: { title: 't', details: { summary: 's', other: 1 } } },
    { name: 'user', data: { title: 't', details: { summary: 's' } }, user: true },
  ].map((c) => ({ ...c, collection: 'tabbed' }))

const tabbedUpdates = (f: Fixtures): Case[] =>
  [
    { name: 'title', data: { title: 'u' }, seed: { data: tabbedFull(f) } },
    { name: 'details summary', data: { details: { summary: 'u' } }, seed: { data: tabbedFull(f) } },
    { name: 'clear summary', data: { details: { summary: '' } }, seed: { data: tabbedFull(f) } },
    { name: 'seo meta', data: { seo: { meta: { note: 'm' } } }, seed: { data: tabbedFull(f) } },
    { name: 'details null', data: { details: null }, seed: { data: tabbedFull(f) } },
    {
      name: 'links by id',
      data: { details: { links: [{ url: 'only' }] } },
      seed: { data: tabbedFull(f) },
    },
    { name: 'empty data', data: {}, seed: { data: tabbedFull(f) } },
    {
      name: 'raw: tab missing and a tab scalar',
      data: { title: 'r' },
      seed: { raw: { title: 'raw', details: 'scalar', seo: { junk: 1, inner: { deep: 'q' } } } },
    },
  ].map((c) => ({ ...c, collection: 'tabbed' }))

const groupedFull = (f: Fixtures) => ({
  title: 'g',
  views: 3,
  summary: 'sum',
  deep: 'deeper',
  radio: 'one',
  choice: 'b',
  named: { inner: 'i' },
  rows: [{ cell: 'c1', author: f.author }, { cell: 'c2' }],
})

const groupedCreates = (f: Fixtures): Case[] =>
  [
    { name: 'full', data: groupedFull(f) },
    { name: 'title only (named inner missing)', data: { title: 't' } },
    { name: 'minimal valid', data: { title: 't', named: { inner: 'x' } } },
    { name: 'missing title', data: { named: { inner: 'x' } } },
    { name: 'views too large', data: { title: 't', views: 11, named: { inner: 'x' } } },
    { name: 'deep too short', data: { title: 't', deep: 'ab', named: { inner: 'x' } } },
    { name: 'radio three', data: { title: 't', radio: 'three', named: { inner: 'x' } } },
    { name: 'radio invalid', data: { title: 't', radio: 'four', named: { inner: 'x' } } },
    { name: 'radio empty string', data: { title: 't', radio: '', named: { inner: 'x' } } },
    { name: 'radio null', data: { title: 't', radio: null, named: { inner: 'x' } } },
    { name: 'choice null (required)', data: { title: 't', choice: null, named: { inner: 'x' } } },
    { name: 'radio number', data: { title: 't', radio: 1, named: { inner: 'x' } } },
    { name: 'row missing cell', data: { title: 't', named: { inner: 'x' }, rows: [{}] } },
    { name: 'several errors', data: { views: 20, deep: 'a', radio: 'z', rows: [{}] } },
    { name: 'views string', data: { title: 't', views: '4', named: { inner: 'x' } } },
    { name: 'unknown key', data: { title: 't', other: 1, named: { inner: 'x', junk: 2 } } },
    { name: 'draft', data: { views: 99 }, draft: true },
    { name: 'user', data: { title: 't', named: { inner: 'x' } }, user: true },
  ].map((c) => ({ ...c, collection: 'grouped' }))

const groupedUpdates = (f: Fixtures): Case[] =>
  [
    { name: 'title', data: { title: 'u' }, seed: { data: groupedFull(f) } },
    { name: 'clear title', data: { title: '' }, seed: { data: groupedFull(f) } },
    { name: 'deep', data: { deep: 'longer' }, seed: { data: groupedFull(f) } },
    { name: 'radio', data: { radio: 'two' }, seed: { data: groupedFull(f) } },
    { name: 'radio invalid', data: { radio: 'nope' }, seed: { data: groupedFull(f) } },
    { name: 'rows', data: { rows: [{ cell: 'only' }] }, seed: { data: groupedFull(f) } },
    { name: 'empty data', data: {}, seed: { data: groupedFull(f) } },
    { name: 'draft save', data: { title: 'd' }, draft: true, seed: { data: groupedFull(f) } },
    {
      name: 'publish over a draft',
      data: { views: 5 },
      seed: { data: groupedFull(f), updates: [{ data: { title: 'next' }, draft: true }] },
    },
    {
      name: 'raw: missing fields, unknown key',
      data: { summary: 'r' },
      seed: { raw: { title: 'raw', junk: 1, named: { inner: 'q' }, _status: 'published' } },
    },
  ].map((c) => ({ ...c, collection: 'grouped' }))

const validatedCreates = (f: Fixtures): Case[] =>
  [
    { name: 'filterOptions function, no value', data: { title: 't', filtered: null } },
    { name: 'filterOptions function, empty (bails)', data: { title: 't', filtered: [] } },
    { name: 'filterOptions function, value (bails)', data: { title: 't', filtered: [f.author] } },
    { name: 'title only', data: { title: 't' } },
    { name: 'whole rating', data: { title: 't', rating: 3 } },
    { name: 'fractional rating', data: { title: 't', rating: 2.5 } },
    { name: 'rating string', data: { title: 't', rating: '4' } },
    { name: 'rating null', data: { title: 't', rating: null } },
    { name: 'unchecked', data: { title: 't', mustCheck: false } },
    { name: 'checkbox string', data: { title: 't', mustCheck: 'false' } },
    { name: 'code on create', data: { title: 't', code: 'open' } },
    { name: 'short', data: { title: 't', short: 'abc' } },
    { name: 'too long', data: { title: 't', short: 'abcdefg' } },
    { name: 'needs user, anonymous', data: { title: 't', needsUser: 'x' } },
    { name: 'needs user, logged in', data: { title: 't', needsUser: 'x' }, user: true },
    { name: 'title echo', data: { title: 't', titleEcho: 't' } },
    { name: 'title echo differs', data: { title: 't', titleEcho: 'u' } },
    { name: 'list (source array kept)', data: { title: 't', list: ['a', 'b'] } },
    { name: 'range ok', data: { title: 't', range: { min: 1, max: 2 } } },
    { name: 'range below', data: { title: 't', range: { min: 3, max: 2 } } },
    { name: 'range number strings', data: { title: 't', range: { min: '3', max: '2' } } },
    { name: 'rows', data: { title: 't', rows: [{ label: 'ok' }, { label: 'bad' }] } },
    { name: 'block', data: { title: 't', layout: [{ blockType: 'a', text: 'bad' }] } },
    { name: 'async ok', data: { title: 't', asyncChecked: 'fine' } },
    { name: 'async error', data: { title: 't', asyncChecked: 'async' } },
    { name: 'awaited (bails)', data: { title: 't', awaited: 'wait' } },
    { name: 'awaited, no await', data: { title: 't', awaited: 'now' } },
    { name: 'throws (bails)', data: { title: 't', throws: null } },
    { name: 'several errors in order', data: { short: 'abcdefg', rating: 1.5, mustCheck: false } },
    { name: 'draft-like unknown key', data: { title: 't', extra: { nested: [1] } } },
  ].map((c) => ({ ...c, collection: 'validated' }))

const validatedUpdates = (): Case[] =>
  [
    { name: 'rating', data: { rating: 4 }, seed: { data: { title: 't', rating: 1 } } },
    { name: 'bad rating', data: { rating: 4.5 }, seed: { data: { title: 't' } } },
    { name: 'locked code', data: { code: 'open' }, seed: { data: { title: 't', code: 'locked' } } },
    {
      name: 'locked code kept',
      data: { code: 'locked' },
      seed: { data: { title: 't', code: 'locked' } },
    },
    {
      name: 'title echo against stored title',
      data: { titleEcho: 's' },
      seed: { data: { title: 's' } },
    },
    {
      name: 'title echo, stored differs',
      data: { titleEcho: 'x' },
      seed: { data: { title: 's' } },
    },
    {
      name: 'range max below stored min',
      data: { range: { max: 1 } },
      seed: { data: { title: 't', range: { min: 5 } } },
    },
    {
      name: 'rows merged with stored rows',
      data: { rows: [{ label: 'bad' }] },
      seed: { data: { title: 't', rows: [{ label: 'a' }, { label: 'b' }] } },
    },
    {
      name: 'stored list',
      data: { list: ['c'] },
      seed: { data: { title: 't', list: ['a'] } },
    },
    {
      name: 'stored filtered relation (bails)',
      data: { title: 'u' },
      seed: { raw: { title: 'raw', filtered: [] } },
    },
    {
      name: 'raw stored unchecked',
      data: { title: 'r' },
      seed: { raw: { title: 'raw', mustCheck: false } },
    },
  ].map((c) => ({ ...c, collection: 'validated' }))

const fieldHookCreates = (): Case[] =>
  [
    { name: 'title only', data: { title: '  Padded Title ' } },
    { name: 'given slug', data: { title: 't', slug: 'given' } },
    { name: 'number title', data: { title: 12 } },
    { name: 'kept on create', data: { title: 't', kept: 'k' } },
    { name: 'origin slug', data: { title: 't', origin: 'slug' } },
    { name: 'origin keep (create)', data: { title: 't', origin: 'keep' } },
    { name: 'tags kept (beforeChange copies: bails)', data: { title: 't', tags: ['a'] } },
    { name: 'count doubled', data: { title: 't', count: 3 } },
    { name: 'count doubled over the max', data: { title: 't', count: 60 } },
    { name: 'note', data: { title: 't', meta: { note: 'n' } } },
    {
      name: 'block (beforeValidate reads blockData: bails)',
      data: { title: 't', layout: [{ blockType: 'a', text: 'x' }] },
    },
    { name: 'missing title', data: { slug: 's' } },
    { name: 'user', data: { title: 't' }, user: true },
  ].map((c) => ({ ...c, collection: 'fieldHooks' }))

const fieldHookUpdates = (): Case[] =>
  [
    { name: 'title', data: { title: ' New ' }, seed: { data: { title: 'old', kept: 'k' } } },
    { name: 'kept from stored', data: { slug: 'x' }, seed: { data: { title: 'old', kept: 'k' } } },
    { name: 'origin keep', data: { origin: 'keep' }, seed: { data: { title: 'stored' } } },
    {
      name: 'note from stored',
      data: { meta: {} },
      seed: { data: { title: 't', meta: { note: 'n' } } },
    },
    { name: 'empty data', data: {}, seed: { data: { title: 't', count: 2 } } },
  ].map((c) => ({ ...c, collection: 'fieldHooks' }))

const conditionCreates = (): Case[] =>
  [
    { name: 'nothing conditional', data: { onCreate: 'c', asyncHidden: 20 } },
    { name: 'detailed without detail', data: { kind: 'detailed', onCreate: 'c' } },
    { name: 'detailed with detail', data: { kind: 'detailed', detail: 'd', onCreate: 'c' } },
    { name: 'extra shown, no note', data: { showExtra: true, onCreate: 'c' } },
    { name: 'extra hidden, invalid', data: { extra: { short: 'long' }, onCreate: 'c' } },
    {
      name: 'extra shown, invalid',
      data: { extra: { note: 'n', short: 'long' }, onCreate: 'c', showExtra: true },
    },
    { name: 'missing onCreate', data: {} },
    { name: 'signed in without signedIn', data: { onCreate: 'c' }, user: true },
    { name: 'signed in with signedIn', data: { onCreate: 'c', signedIn: 's' }, user: true },
    { name: 'async condition validates', data: { onCreate: 'c', asyncHidden: 1 } },
    { name: 'row shown, short', data: { onCreate: 'c', inRow: 'x' } },
    { name: 'row hidden, short', data: { kind: 'rowless', onCreate: 'c', inRow: 'x' } },
    {
      name: 'rows',
      data: { onCreate: 'c', rows: [{ enabled: true }, { enabled: false }, { label: 'l' }] },
    },
    {
      name: 'blocks',
      data: {
        onCreate: 'c',
        layout: [{ blockType: 'a' }, { blockType: 'a', show: true }, { blockType: 'a', text: 't' }],
      },
    },
    { name: 'throwing condition (bails)', data: { kind: 'throw', onCreate: 'c' } },
  ].map((c) => ({ ...c, collection: 'conditions' }))

const conditionUpdates = (): Case[] =>
  [
    { name: 'onCreate not required', data: { kind: 'k' }, seed: { data: { onCreate: 'c' } } },
    {
      name: 'detailed now, stored detail',
      data: { kind: 'detailed' },
      seed: { data: { onCreate: 'c', detail: 'd' } },
    },
    {
      name: 'detailed now, no detail',
      data: { kind: 'detailed' },
      seed: { data: { onCreate: 'c' } },
    },
    {
      name: 'extra shown by the update',
      data: { showExtra: true },
      seed: { data: { onCreate: 'c', extra: { short: 'abc' } } },
    },
    {
      name: 'rows enabled by the update',
      data: { rows: [{ enabled: true }] },
      seed: { data: { onCreate: 'c' } },
    },
  ].map((c) => ({ ...c, collection: 'conditions' }))

let duplicates = 0

/** A `duplicates` document whose unique values are this seed's own. */
const duplicatesDoc = (f: Fixtures) => {
  const n = ++duplicates
  return {
    title: `Dup ${n}`,
    code: `code-${n}`,
    note: `note ${n}`,
    email: `dup${n}@example.com`,
    rank: n,
    ...(n === 1 ? { ref: f.author, stage: 'a' } : {}),
    secret: 's',
    rows: [{ label: 'r1', children: [{ name: 'c1' }, { name: 'c2' }] }, { label: 'r2' }],
    layout: [{ blockType: 'item', heading: 'h', parts: [{ part: 'p' }] }],
    meta: { key: `key-${n}`, hidden: 'x' },
    extra: { handle: `handle-${n}` },
    flat: `flat-${n}`,
    inRow: `row-${n}`,
  }
}

/** Duplicates (`createOperation({ duplicateFromID })`) of seeded documents. */
const duplicateCases = (f: Fixtures): Case[] => [
  { name: 'typical', collection: 'typical', data: {}, seed: { data: typicalDoc(f) } },
  {
    name: 'typical with data',
    collection: 'typical',
    data: { title: 'other', views: 1 },
    seed: { data: typicalDoc(f) },
  },
  {
    name: 'typical with new rows',
    collection: 'typical',
    data: { tags: [{ tag: 'new' }, { tag: 'newer' }] },
    seed: { data: typicalDoc(f) },
  },
  {
    name: 'typical with data slug',
    collection: 'typical',
    data: { slug: `given-${++slugs}` },
    seed: { data: typicalDoc(f) },
  },
  {
    name: 'typical as user',
    collection: 'typical',
    data: {},
    seed: { data: typicalDoc(f) },
    user: true,
  },
  { name: 'typical title only', collection: 'typical', data: {}, seed: { data: { title: 't' } } },
  {
    name: 'typical blank slug',
    collection: 'typical',
    data: { slug: `blank-${++slugs}` },
    seed: { raw: { title: 't', slug: '   ', tags: [] } },
  },
  {
    name: 'raw: rows without ids, no timestamps',
    collection: 'typical',
    data: {},
    seed: { raw: { title: 'raw', slug: `raw-${++slugs}`, tags: [{ tag: 'a' }, { tag: 'b' }] } },
  },
  {
    name: 'raw: null row (bails)',
    collection: 'typical',
    data: {},
    seed: { raw: { title: 'raw', slug: `raw-${++slugs}`, tags: [null, { tag: 'b' }] } },
  },
  {
    name: 'raw: invalid stored select',
    collection: 'typical',
    data: {},
    seed: { raw: { title: 'raw', slug: `raw-${++slugs}`, stage: 'nope' } },
  },
  {
    name: 'raw: missing required title',
    collection: 'typical',
    data: {},
    seed: { raw: { slug: `raw-${++slugs}` } },
  },
  // the copies of unique values `beforeDuplicate` keeps (email, number, select, relationship) are
  // replaced by `data` (the unique index would reject them)
  {
    name: 'every unique kind',
    collection: 'duplicates',
    data: { email: 'copy1@example.com', rank: 101, ref: f.author2, stage: 'b' },
    seed: { data: duplicatesDoc(f) },
  },
  {
    name: 'every unique kind with data',
    collection: 'duplicates',
    data: { code: 'given', email: 'copy2@example.com', rank: 102, secret: 'given' },
    seed: { data: duplicatesDoc(f) },
  },
  {
    name: 'unique values missing',
    collection: 'duplicates',
    data: {},
    seed: { data: { title: 'only' } },
  },
  {
    name: 'raw: unknown block, block without type',
    collection: 'duplicates',
    data: {},
    seed: {
      raw: {
        title: 'raw',
        layout: [{ blockType: 'gone', a: 1 }, { heading: 'h' }, { blockType: 'item', parts: [] }],
      },
    },
  },
  {
    name: 'blocks',
    collection: 'pages',
    data: {},
    seed: {
      data: {
        layout: [hero('h'), { blockType: 'gallery', items: [{ caption: 'c' }], author: f.author }],
      },
    },
  },
  {
    name: 'blocks over the limit',
    collection: 'pages',
    data: { layout: [hero('1'), hero('2'), hero('3'), hero('4'), hero('5')] },
    seed: { data: { layout: [hero('h')] } },
  },
  {
    name: 'kinds',
    collection: 'kinds',
    data: {},
    seed: { data: { rows: [{ label: 'r1', children: [{ name: 'c' }] }], group: { a: 'x' } } },
  },
  { name: 'rich text', collection: 'rich', data: {}, seed: { data: { required: richText('r') } } },
  {
    name: 'drafts: published',
    collection: 'drafts',
    data: {},
    seed: { data: { _status: 'published', items: [{ label: 'x' }], title: 'p' } },
  },
  {
    name: 'drafts: from the latest draft',
    collection: 'drafts',
    data: {},
    seed: {
      data: { _status: 'published', items: [{ label: 'x' }], title: 'p' },
      updates: [{ data: { items: [{ label: 'y' }, { label: 'z' }], title: 'd' }, draft: true }],
    },
  },
  {
    name: 'drafts: as a draft',
    collection: 'drafts',
    data: {},
    draft: true,
    seed: { data: { _status: 'published', title: 'p' } },
  },
  {
    name: 'drafts: draft source, published copy fails validation',
    collection: 'drafts',
    data: {},
    seed: { data: { views: 2 }, draft: true },
  },
]

/**
 * Auth collections (FUSED_WRITES.md section 16): registerLocalStrategy's data and email lookup, the
 * email hook, the account lock and reset fields, a password update's hash and sessions.
 */
const authCases = (): Case[] => {
  const future = new Date('2099-01-01T00:00:00.000Z')
  const past = new Date('2001-01-01T00:00:00.000Z')
  let stored = 0
  const storedUser = (extra: Record<string, unknown> = {}) => ({
    raw: {
      createdAt: past,
      email: `stored${++stored}@writes.test`,
      hash: 'pbkdf2-sha256-v1:00',
      loginAttempts: 0,
      salt: 'aa',
      updatedAt: past,
      ...extra,
    },
  })
  const sessions = [
    { id: 'live', createdAt: past, expiresAt: future },
    { id: 'old', createdAt: past, expiresAt: past },
  ]
  const users: Omit<Case, 'collection'>[] = [
    { name: 'auth: create', data: { name: 'A', email: 'a@writes.test', password: 'secret' } },
    {
      name: 'auth: create trims and lowercases',
      data: { email: '  MiXed@Writes.TEST ', password: 'secret' },
    },
    {
      name: 'auth: create with hidden and lock fields',
      data: {
        email: 'hidden@writes.test',
        hash: 'h',
        lockUntil: '2099-01-01T00:00:00.000Z',
        loginAttempts: 7,
        password: 'secret',
        resetPasswordExpiration: '2099-01-01T00:00:00.000Z',
        resetPasswordToken: 't',
        salt: 's',
      },
    },
    {
      name: 'auth: create registered (other case)',
      data: { email: 'FUSE@writes.test', password: 'secret' },
    },
    { name: 'auth: create invalid email', data: { email: 'nope', password: 'secret' } },
    { name: 'auth: create short password', data: { email: 'short@writes.test', password: 'ab' } },
    { name: 'auth: create without password', data: { email: 'none@writes.test' } },
    { name: 'auth: create without email', data: { password: 'secret' } },
    {
      name: 'auth: create with a session row',
      data: {
        email: 'session@writes.test',
        password: 'secret',
        sessions: [
          {
            id: 's1',
            createdAt: '2020-01-01T00:00:00.000Z',
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        ],
      },
    },
    {
      name: 'auth: create with a session row without createdAt',
      data: {
        email: 'session2@writes.test',
        password: 'secret',
        sessions: [{ id: 's1', expiresAt: '2099-01-01T00:00:00.000Z' }],
      },
    },
    {
      name: 'auth: create non-ascii email',
      data: { email: 'Ünï@writes.test', password: 'secret' },
    },
    { name: 'auth: update name', data: { name: 'B' }, seed: storedUser() },
    { name: 'auth: update email', data: { email: ' New@Writes.TEST ' }, seed: storedUser() },
    { name: 'auth: update password', data: { password: 'new-secret' }, seed: storedUser() },
    {
      name: 'auth: update password ends the sessions',
      data: { password: 'new-secret' },
      seed: storedUser({ sessions }),
    },
    {
      name: 'auth: update password as another user',
      data: { password: 'new-secret' },
      seed: storedUser({ sessions }),
      user: true,
    },
    { name: 'auth: update empty password', data: { name: 'C', password: '' }, seed: storedUser() },
    { name: 'auth: update short password', data: { password: 'ab' }, seed: storedUser() },
    {
      name: 'auth: update lock fields',
      data: { lockUntil: '2030-01-01T00:00:00.000Z', loginAttempts: 2 },
      seed: storedUser({ sessions }),
    },
    {
      name: 'auth: update reset fields',
      data: { resetPasswordExpiration: '2030-01-01T00:00:00.000Z', resetPasswordToken: 'tok' },
      seed: storedUser(),
    },
    { name: 'auth: update clears the email', data: { email: '' }, seed: storedUser() },
    {
      name: 'auth: update of a user seeded through Payload',
      data: { name: 'D' },
      seed: { data: { email: 'seeded@writes.test', password: 'secret' } },
    },
  ]
  return [
    ...users.map((c) => ({ ...c, collection: 'users' })),
    { name: 'auth without local strategy: create', collection: 'accounts', data: { name: 'x' } },
    {
      name: 'auth without local strategy: update with a password',
      collection: 'accounts',
      data: { name: 'y', password: 'ignored' },
      seed: { data: { name: 'x' } },
    },
  ]
}

test.suite('fused writes: write-side corpus', { config: './config.ts' }, () => {
  test('auth collections', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'auth', authCases(), f)
    finish('auth')
  })

  test('compiled conditions: creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'conditions create', conditionCreates(), f)
    finish('conditions create')
  })

  test('compiled conditions: updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'conditions update', conditionUpdates(), f)
    finish('conditions update')
  })

  test('compiled field hooks: creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'field hooks create', fieldHookCreates(), f)
    finish('field hooks create')
  })

  test('compiled field hooks: updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'field hooks update', fieldHookUpdates(), f)
    finish('field hooks update')
  })

  test('compiled validators: creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'validated create', validatedCreates(f), f)
    finish('validated create')
  })

  test('compiled validators: updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'validated update', validatedUpdates(), f)
    finish('validated update')
  })

  test('upload field creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'upload create', uploadCases(f), f)
    finish('upload create')
  })

  test('upload collection updates without a file', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'upload update', uploadUpdates(), f)
    finish('upload update')
  })

  test('upload collection creates with a file', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'upload file create', uploadFileCreates(), f)
    finish('upload file create')
  })

  test('json creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'json create', jsonCases(), f)
    finish('json create')
  })

  test('json updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'json update', jsonUpdates(), f)
    finish('json update')
  })

  test('code and ui field creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'code create', codeCases(), f)
    finish('code create')
  })

  test('code and ui field updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'code update', codeUpdates(), f)
    finish('code update')
  })

  test('json schema creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'json schema create', schemaJsonCases(), f)
    finish('json schema create')
  })

  test('json schema updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'json schema update', schemaJsonUpdates(), f)
    finish('json schema update')
  })

  test('json schema keywords the prepare does not model make the collection ineligible', ({
    payload,
  }) => {
    expect(buildWritePlan({ collection: payload.collections.patternJsons, payload }).reason).toBe(
      'json:jsonSchema:pattern',
    )
  })

  test('array defaults: creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'array defaults create', defaultRowsCases(), f)
    finish('array defaults create')
  })

  test('array defaults: updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'array defaults update', defaultRowsUpdates(), f)
    finish('array defaults update')
  })

  test('timezone creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'timezone create', zonedCreates(), f)
    finish('timezone create')
  })

  test('timezone updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'timezone update', zonedUpdates(), f)
    finish('timezone update')
  })

  test('tabbed creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'tabbed create', tabbedCreates(f), f)
    finish('tabbed create')
  })

  test('tabbed updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'tabbed update', tabbedUpdates(f), f)
    finish('tabbed update')
  })

  test('unnamed groups and radios: creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'grouped create', groupedCreates(f), f)
    finish('grouped create')
  })

  test('unnamed groups and radios: updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'grouped update', groupedUpdates(f), f)
    finish('grouped update')
  })

  test('drafts creates and updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'drafts', draftCases(f), f)
    finish('drafts')
  })

  test('restores', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'restore', restoreCases(f), f)
    finish('restore')
  })

  test('minimal creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'minimal create', minimalCreates(f), f)
    finish('minimal create')
  })

  test('minimal updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'minimal update', minimalUpdates(f), f)
    finish('minimal update')
  })

  test('typical creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'typical create', typicalCreates(f), f)
    finish('typical create')
  })

  test('typical updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'typical update', typicalUpdates(f), f)
    finish('typical update')
  })

  test('kinds creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'kinds create', kindsCreates(f), f)
    finish('kinds create')
  })

  test('pages creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'pages create', pagesCreates(f), f)
    finish('pages create')
  })

  test('pages updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'pages update', pagesUpdates(f), f)
    finish('pages update')
  })

  test('rich creates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'rich create', richCreates(f), f)
    finish('rich create')
  })

  test('rich updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'rich update', richUpdates(), f)
    finish('rich update')
  })

  test('duplicates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(
      payload,
      'duplicate',
      duplicateCases(f).map((c) => ({ ...c, duplicate: true })),
      f,
    )
    finish('duplicate')
  })

  test("a slug field's beforeDuplicate keeps duplicates on the exact lane", ({ payload }) => {
    expect(buildWritePlan({ collection: payload.collections.slugs, payload }).duplicate).toBe(
      'duplicate:slug',
    )
    expect(buildWritePlan({ collection: payload.collections.duplicates, payload }).duplicate).toBe(
      undefined,
    )
  })

  test('slug fields', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'slugs', slugCases(), f)
    finish('slugs')
  })

  test('kinds updates', async ({ payload }) => {
    const f = await fixtures(payload)
    await runAll(payload, 'kinds update', kindsUpdates(f), f)
    finish('kinds update')
  })
})
