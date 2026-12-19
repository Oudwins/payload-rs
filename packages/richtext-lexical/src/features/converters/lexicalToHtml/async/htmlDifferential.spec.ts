/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Differential test for the lexical -> HTML (async) converter: renders every lexical editor state found in the repo's
 * test fixtures (JSON files and the TS fixture generators), a synthetic corpus covering every default node type and
 * option, and optionally an external corpus (LEXICAL_HTML_DIFF_CORPUS: a dir of *.json / *.jsonl / *.jsonl.gz files,
 * EJSON allowed, e.g. the proxy bench's fixture/data), through both
 *   - the reference walker: a frozen copy of convertLexicalToHTMLAsync / findConverterForNode as of perf/integration
 *     9379cce1, and
 *   - the current implementation,
 * under several converter configurations (defaults, a bench-like converters function with an internal-link href,
 * custom block / inline-block / unknown / async / throwing / falsy converters, disableIndent / disableTextAlign /
 * disableContainer / className), with populated and unpopulated uploads. For every render it compares the HTML bytes,
 * the sequence of populate() calls, the console.error calls and the number of microtask ticks until the render
 * settles.
 */
import type { SerializedEditorState, SerializedLexicalNode } from 'lexical'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { SerializedLexicalNodeWithParent } from '../shared/types.js'
import type { HTMLConverterAsync, HTMLConvertersAsync, HTMLPopulateFn } from './types.js'

import { hasText } from '../../../../validate/hasText.js'
import { findConverterForNode } from '../shared/findConverterForNode.js'
import { LinkHTMLConverterAsync } from './converters/link.js'
import { defaultHTMLConvertersAsync } from './defaultConverters.js'
import { convertLexicalToHTMLAsync, type ConvertLexicalToHTMLAsyncArgs } from './index.js'

// check-list items get a uuid per render: make it deterministic and reset it before each render
let uuidCounter = 0
vi.mock('uuid', () => ({ v4: () => `uuid-${uuidCounter++}` }))

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../..')

// ---------------------------------------------------------------------------------------------------------------
// Reference implementation: verbatim copy of the walker and findConverterForNode at 9379cce1.
// ---------------------------------------------------------------------------------------------------------------

function refFindConverterForNode({
  converters,
  disableIndent,
  disableTextAlign,
  node,
  unknownConverter,
}: {
  converters: HTMLConvertersAsync
  disableIndent?: boolean | string[]
  disableTextAlign?: boolean | string[]
  node: SerializedLexicalNode
  unknownConverter: HTMLConverterAsync<any>
}) {
  let converterForNode: HTMLConverterAsync<any> | undefined
  if (node.type === 'block') {
    converterForNode = converters?.blocks?.[(node as any)?.fields?.blockType] as any
    if (!converterForNode && !unknownConverter) {
      console.error(
        `Lexical => HTML converter: Blocks converter: found ${(node as any)?.fields?.blockType} block, but no converter is provided`,
      )
    }
  } else if (node.type === 'inlineBlock') {
    converterForNode = converters?.inlineBlocks?.[(node as any)?.fields?.blockType] as any
    if (!converterForNode && !unknownConverter) {
      console.error(
        `Lexical => HTML converter: Inline Blocks converter: found ${(node as any)?.fields?.blockType} inline block, but no converter is provided`,
      )
    }
  } else {
    converterForNode = converters[node.type] as any
  }

  const style: Record<string, string> = {}

  if (
    !disableTextAlign &&
    (!Array.isArray(disableTextAlign) || !disableTextAlign?.includes(node.type))
  ) {
    if ('format' in node && node.format) {
      switch (node.format) {
        case 'center':
          style['text-align'] = 'center'
          break
        case 'end':
          style['text-align'] = 'end'
          break
        case 'justify':
          style['text-align'] = 'justify'
          break
        case 'left':
          style['text-align'] = 'left'
          break
        case 'right':
          style['text-align'] = 'right'
          break
        case 'start':
          style['text-align'] = 'start'
          break
      }
    }
  }

  if (!disableIndent && (!Array.isArray(disableIndent) || !disableIndent?.includes(node.type))) {
    if ('indent' in node && node.indent && node.type !== 'listitem') {
      style['padding-inline-start'] = `${Number(node.indent) * 40}px`
    }
  }

  let providedCSSString: string = ''
  for (const key of Object.keys(style)) {
    providedCSSString += `${key}: ${style[key]};`
  }
  const providedStyleTag = providedCSSString?.length ? ` style="${providedCSSString}"` : ''

  return {
    converterForNode: converterForNode ?? unknownConverter,
    providedCSSString,
    providedStyleTag,
  }
}

async function refConvertLexicalToHTMLAsync({
  className,
  converters,
  data,
  disableContainer,
  disableIndent,
  disableTextAlign,
  populate,
}: ConvertLexicalToHTMLAsyncArgs): Promise<string> {
  if (hasText(data)) {
    let finalConverters: HTMLConvertersAsync = {}
    if (converters) {
      if (typeof converters === 'function') {
        finalConverters = converters({ defaultConverters: defaultHTMLConvertersAsync })
      } else {
        finalConverters = converters
      }
    } else {
      finalConverters = defaultHTMLConvertersAsync
    }

    const html = (
      await refConvertLexicalNodesToHTMLAsync({
        converters: finalConverters,
        disableIndent,
        disableTextAlign,
        nodes: data?.root?.children,
        parent: data?.root,
        populate,
      })
    ).join('')

    if (disableContainer) {
      return html
    } else {
      return `<div class="${className ?? 'payload-richtext'}">${html}</div>`
    }
  }
  if (disableContainer) {
    return ''
  } else {
    return `<div class="${className ?? 'payload-richtext'}"></div>`
  }
}

async function refConvertLexicalNodesToHTMLAsync({
  converters,
  disableIndent,
  disableTextAlign,
  nodes,
  parent,
  populate,
}: {
  converters: HTMLConvertersAsync
  disableIndent?: boolean | string[]
  disableTextAlign?: boolean | string[]
  nodes: SerializedLexicalNode[]
  parent: SerializedLexicalNodeWithParent
  populate?: HTMLPopulateFn
}): Promise<string[]> {
  const unknownConverter: HTMLConverterAsync<any> = converters.unknown as HTMLConverterAsync<any>

  const htmlArray: string[] = []

  let i = -1
  for (const node of nodes) {
    i++
    const { converterForNode, providedCSSString, providedStyleTag } = refFindConverterForNode({
      converters,
      disableIndent,
      disableTextAlign,
      node,
      unknownConverter,
    })

    try {
      let nodeHTML: string

      if (converterForNode) {
        const converted =
          typeof converterForNode === 'function'
            ? await converterForNode({
                childIndex: i,
                converters,
                node,
                populate,

                nodesToHTML: async (args) => {
                  return await refConvertLexicalNodesToHTMLAsync({
                    converters: args.converters ?? converters,
                    disableIndent: args.disableIndent ?? disableIndent,
                    disableTextAlign: args.disableTextAlign ?? disableTextAlign,
                    nodes: args.nodes,
                    parent: args.parent ?? {
                      ...node,
                      parent,
                    },
                    populate,
                  })
                },
                parent,
                providedCSSString,
                providedStyleTag,
              })
            : converterForNode
        nodeHTML = converted
      } else {
        nodeHTML = '<span>unknown node</span>'
      }

      htmlArray.push(nodeHTML)
    } catch (error) {
      console.error('Error converting lexical node to HTML:', error, 'node:', node)
      htmlArray.push('')
    }
  }

  return htmlArray.filter(Boolean)
}

// ---------------------------------------------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------------------------------------------

type Source = { name: string; state: SerializedEditorState }

const isEditorState = (v: any): v is SerializedEditorState =>
  !!v && typeof v === 'object' && !!v.root && typeof v.root === 'object' && v.root.type === 'root'

function collectStates(value: any, name: string, out: Source[], seen = new Set<any>()) {
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return
  }
  seen.add(value)
  if (isEditorState(value)) {
    out.push({ name, state: value })
    return
  }
  for (const key of Object.keys(value)) {
    collectStates(value[key], name, out, seen)
  }
}

// EJSON (canonical or relaxed) -> the plain JSON a read returns: numbers, ObjectId hex strings, ISO dates
const ejsonReviver = (_key: string, v: any) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const keys = Object.keys(v)
    if (keys.length === 1) {
      const k = keys[0]!
      if (k === '$numberInt' || k === '$numberLong' || k === '$numberDouble') {
        return Number(v[k])
      }
      if (k === '$oid') {
        return v[k]
      }
      if (k === '$date') {
        const d = v[k]
        return new Date(typeof d === 'object' ? Number(d.$numberLong) : d).toISOString()
      }
    }
  }
  return v
}

function walkFiles(dir: string, filter: (file: string) => boolean, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
      continue
    }
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, filter, out)
    } else if (filter(full)) {
      out.push(full)
    }
  }
  return out
}

function readJSONLike(file: string, name: string, out: Source[]) {
  let text = file.endsWith('.gz')
    ? zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')
    : fs.readFileSync(file, 'utf8')
  if (!text.includes('"root"')) {
    return
  }
  const lines = /\.jsonl(\.gz)?$/.test(file) ? text.split('\n').filter(Boolean) : [text]
  text = ''
  for (const line of lines) {
    try {
      collectStates(JSON.parse(line, ejsonReviver), name, out)
    } catch {
      // not JSON (e.g. a template): skip
    }
  }
}

async function repoSources(): Promise<Source[]> {
  const out: Source[] = []
  for (const file of walkFiles(path.join(REPO_ROOT, 'test'), (f) => f.endsWith('.json'))) {
    readJSONLike(file, path.relative(REPO_ROOT, file), out)
  }
  const gen = async (rel: string, call: (mod: any) => unknown[]) => {
    const mod = await import(path.join(REPO_ROOT, rel))
    for (const value of call(mod)) {
      collectStates(value, rel, out)
    }
  }
  await gen('test/lexical/collections/Lexical/generateLexicalRichText.ts', (m) => [
    m.generateLexicalRichText(),
  ])
  await gen('test/lexical/collections/LexicalLocalized/generateLexicalRichText.ts', (m) => [
    m.generateLexicalLocalizedRichText('Shared text', 'Localized <b>& text', 'block-id-1'),
  ])
  await gen('test/lexical/collections/RichText/generateLexicalRichText.ts', (m) => [
    m.generateLexicalRichText(),
  ])
  await gen('test/versions/collections/Diff/generateLexicalData.ts', (m) => [
    m.generateRelationshipLexicalData('text-1'),
    m.generateLexicalData({ mediaID: 'media-1', textID: 'text-1', updated: false }),
    m.generateLexicalData({ mediaID: 'media-1', textID: 'text-1', updated: true }),
  ])
  await gen('test/v4/seed/richTextData.ts', (m) => [
    m.getUpdatedRichTextContent('"upload-1"', '"user-1"'),
    m.getRichTextContent('"upload-1"', '"user-1"'),
    m.getTypographyContent('"user-1"'),
    m.getUpdatedTypographyContent('"user-1"'),
    m.listsContent,
    m.tableContent,
    m.codeContent,
    m.updatedListsContent,
    m.updatedCodeContent,
  ])
  await gen('test/plugin-import-export/seed/richTextData.ts', (m) => [m.richTextData])
  await gen('test/lexical-mdx/textToRichText.ts', (m) => [m.textToRichText('some <mdx> & text')])
  return out
}

function externalSources(): Source[] {
  const out: Source[] = []
  const dirs = (process.env.LEXICAL_HTML_DIFF_CORPUS ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const file of walkFiles(dir, (f) => /\.(json|jsonl|jsonl\.gz)$/.test(f))) {
      readJSONLike(file, path.relative(dir, file), out)
    }
  }
  return out
}

const text = (t: string, format = 0, extra: Record<string, unknown> = {}) => ({
  type: 'text',
  detail: 0,
  format,
  mode: 'normal',
  style: '',
  text: t,
  version: 1,
  ...extra,
})
const element = (type: string, children: any[], extra: Record<string, unknown> = {}) => ({
  type,
  children,
  direction: 'ltr',
  format: '',
  indent: 0,
  version: 1,
  ...extra,
})
const root = (children: any[]): SerializedEditorState =>
  ({ root: element('root', children) }) as unknown as SerializedEditorState

function syntheticSources(): Source[] {
  const formats = ['', 'left', 'start', 'center', 'right', 'end', 'justify', 'bogus']
  const children: any[] = []
  // every text format bit combination
  for (let f = 0; f < 128; f++) {
    children.push(element('paragraph', [text(`t${f} <&>"'`, f)]))
  }
  // every alignment x indent on every element type that takes them
  for (const format of formats) {
    for (const indent of [0, 1, 2, '3']) {
      children.push(element('paragraph', [text('p')], { format, indent }))
      children.push(element('heading', [text('h')], { format, indent, tag: 'h2' }))
      children.push(element('heading', [text('h')], { format, indent, tag: 'h9' }))
      children.push(element('quote', [text('q')], { format, indent }))
    }
  }
  children.push(element('paragraph', []))
  children.push(
    element('paragraph', [
      { type: 'linebreak', version: 1 },
      { type: 'tab', detail: 2, format: 0, mode: 'normal', style: '', text: '\t', version: 1 },
    ]),
  )
  children.push({ type: 'horizontalrule', version: 1 })
  for (const listType of ['bullet', 'number', 'check', 'weird']) {
    for (const tag of ['ul', 'ol', 'menu']) {
      children.push(
        element(
          'list',
          [
            element('listitem', [text('a')], {
              checked: true,
              value: 1,
              indent: 1,
              format: 'center',
            }),
            element('listitem', [text('b')], { checked: false, value: 2 }),
            element(
              'listitem',
              [
                element('list', [element('listitem', [text('nested')], { value: 1 })], {
                  listType,
                  tag,
                  start: 1,
                }),
              ],
              { value: 3, indent: 2 },
            ),
          ],
          { listType, tag, start: 1, format: 'right', indent: 1 },
        ),
      )
    }
  }
  children.push(
    element(
      'table',
      [
        element('tablerow', [
          element('tablecell', [element('paragraph', [text('h')])], {
            headerState: 1,
            colSpan: 2,
            rowSpan: 1,
            backgroundColor: 'red',
          }),
          element('tablecell', [element('paragraph', [text('x')])], {
            headerState: 0,
            rowSpan: 3,
            backgroundColor: 'url(javascript:alert(1))',
          }),
          element('tablecell', [], { headerState: 3, format: 'center', indent: 1 }),
        ]),
      ],
      { format: 'center' },
    ),
  )
  for (const linkType of ['custom', 'internal']) {
    for (const newTab of [true, false]) {
      children.push(
        element('paragraph', [
          element('link', [text('link <x>')], {
            fields: {
              linkType,
              newTab,
              url: 'https://example.com/?a=1&b="2"',
              doc:
                linkType === 'internal'
                  ? {
                      relationTo: 'pages',
                      value: newTab ? 'page-id' : { id: 'page-obj', slug: 's' },
                    }
                  : undefined,
            },
            format: 'justify',
          }),
          element('link', [text('js')], {
            fields: { linkType: 'custom', newTab, url: 'javascript:alert(1)' },
          }),
          element('autolink', [text('auto')], {
            fields: { linkType: 'custom', newTab, url: 'www.example.com/<a>' },
          }),
        ]),
      )
    }
  }
  // uploads: unpopulated ids (go through populate), populated docs of every shape
  const imageWithSizes = {
    id: 'img-1',
    alt: 'alt <&>',
    filename: 'a.png',
    height: 10,
    mimeType: 'image/png',
    url: '/media/a.png?x=1&y=2',
    variants: {
      big: {
        filename: 'b.png',
        filesize: 9,
        height: 5,
        mimeType: 'image/png',
        url: '/b.png',
        width: 50,
      },
      broken: {
        filename: null,
        filesize: 9,
        height: 5,
        mimeType: 'image/png',
        url: '/c.png',
        width: 60,
      },
      empty: null,
    },
    width: 20,
  }
  for (const value of [
    'img-1',
    'pdf-1',
    'img-plain',
    'missing',
    42,
    imageWithSizes,
    { ...imageWithSizes, variants: {} },
    { ...imageWithSizes, variants: undefined, height: undefined, url: undefined },
    { id: 'pdf-2', filename: 'a&b.pdf', mimeType: 'application/pdf', url: '/a.pdf' },
  ]) {
    children.push({
      type: 'upload',
      fields: { alt: typeof value === 'string' && value === 'img-1' ? 'node alt' : undefined },
      format: 'center',
      relationTo: 'media',
      value,
      version: 3,
    })
  }
  // custom node types: blocks, inline blocks, unknown types
  children.push({
    type: 'block',
    fields: { blockType: 'known', id: 'b1', text: 'block <text>' },
    format: '',
    version: 2,
  })
  children.push({
    type: 'block',
    fields: { blockType: 'unknownBlock', id: 'b2' },
    format: '',
    version: 2,
  })
  children.push(
    element('paragraph', [
      { type: 'inlineBlock', fields: { blockType: 'known', id: 'ib1' }, version: 1 },
      { type: 'inlineBlock', fields: { blockType: 'missing', id: 'ib2' }, version: 1 },
      text('after'),
    ]),
  )
  children.push({
    type: 'mystery',
    version: 1,
    children: [text('kid')],
    format: 'center',
    indent: 1,
  })
  children.push({ type: 'throws', version: 1 })
  children.push({ type: 'falsy', version: 1 })
  children.push({ type: 'asyncPopulate', version: 1, value: 'pdf-1' })

  return [
    { name: 'synthetic:all', state: root(children) },
    { name: 'synthetic:empty', state: root([]) },
    { name: 'synthetic:empty-paragraph', state: root([element('paragraph', [])]) },
    { name: 'synthetic:whitespace', state: root([element('paragraph', [text('   ')])]) },
  ]
}

// ---------------------------------------------------------------------------------------------------------------
// Render configurations
// ---------------------------------------------------------------------------------------------------------------

type Recorder = { calls: string[] }

const populateDocs: Record<string, any> = {
  'img-1': {
    id: 'img-1',
    alt: 'populated alt',
    filename: 'p.png',
    height: 1,
    mimeType: 'image/png',
    url: '/p.png',
    variants: {
      s: {
        filename: 's.png',
        filesize: 1,
        height: 1,
        mimeType: 'image/png',
        url: '/s.png',
        width: 1,
      },
    },
    width: 2,
  },
  'img-plain': {
    id: 'img-plain',
    filename: 'q.jpg',
    height: 3,
    mimeType: 'image/jpeg',
    url: '/q.jpg',
    width: 4,
  },
  'pdf-1': { id: 'pdf-1', filename: 'f.pdf', mimeType: 'application/pdf', url: '/f.pdf' },
}

const makePopulate =
  (rec: Recorder): HTMLPopulateFn =>
  async ({ id, collectionSlug, select }) => {
    rec.calls.push(`${collectionSlug}:${String(id)}:${JSON.stringify(select ?? null)}`)
    await null
    return populateDocs[String(id)]
  }

const customConverters = (rec: Recorder): HTMLConvertersAsync => ({
  ...defaultHTMLConvertersAsync,
  ...LinkHTMLConverterAsync({
    internalDocToHref: async ({ linkNode, populate }) => {
      const value: any = linkNode.fields.doc?.value
      if (typeof value === 'string' && populate) {
        const doc: any = await populate({
          id: value,
          collectionSlug: 'pages',
          select: { slug: true },
        })
        return `/pages/${doc?.slug ?? value}`
      }
      return `/pages/${value?.slug ?? ''}`
    },
  }),
  asyncPopulate: async ({ node, populate, providedStyleTag }: any) => {
    const doc: any = await populate?.({ id: node.value, collectionSlug: 'media' })
    return `<i${providedStyleTag}>${doc?.filename ?? 'none'}</i>`
  },
  blocks: {
    known: async ({ childIndex, node, parent, providedCSSString }: any) => {
      rec.calls.push(`block:${childIndex}:${parent?.type}`)
      await Promise.resolve()
      return `<section data-css="${providedCSSString}">${node.fields.text}</section>`
    },
  },
  falsy: () => '' as any,
  inlineBlocks: {
    known: ({ childIndex, parent }: any) =>
      `<span data-i="${childIndex}" data-p="${parent?.type}"></span>`,
  },
  throws: () => {
    throw new Error('boom')
  },
  unknown: async ({ node, nodesToHTML, providedStyleTag }: any) =>
    `<div data-type="${node.type}"${providedStyleTag}>${(await nodesToHTML({ nodes: node.children ?? [] })).join('|')}</div>`,
})

type Config = {
  name: string
  args: (rec: Recorder) => Omit<ConvertLexicalToHTMLAsyncArgs, 'data'>
}

const configs: Config[] = [
  { name: 'defaults, no populate', args: () => ({}) },
  { name: 'defaults + populate', args: (rec) => ({ populate: makePopulate(rec) }) },
  {
    name: 'bench converters function',
    args: (rec) => ({
      converters: ({ defaultConverters }) => ({
        ...defaultConverters,
        ...LinkHTMLConverterAsync({
          internalDocToHref: ({ linkNode }) => {
            const value = linkNode.fields.doc?.value as { id?: unknown } | string | undefined
            return String(typeof value === 'object' && value ? value.id : (value ?? ''))
          },
        }),
      }),
      populate: makePopulate(rec),
    }),
  },
  {
    name: 'custom converters, async populate, nodesToHTML overrides',
    args: (rec) => ({
      className: 'custom "class"',
      converters: {
        ...customConverters(rec),
        // a converter that renders its children with overridden options and parent
        quote: async ({ node, nodesToHTML }: any) =>
          `<blockquote>${(
            await nodesToHTML({
              disableIndent: true,
              disableTextAlign: ['paragraph'],
              nodes: node.children,
              parent: { ...node, parent: undefined, marker: 'override' },
            })
          ).join('')}</blockquote>`,
      },
      populate: makePopulate(rec),
    }),
  },
  {
    name: 'disableIndent + disableTextAlign true',
    args: (rec) => ({
      converters: customConverters(rec),
      disableIndent: true,
      disableTextAlign: true,
      populate: makePopulate(rec),
    }),
  },
  {
    name: 'disable lists + no container',
    args: (rec) => ({
      converters: customConverters(rec),
      disableContainer: true,
      disableIndent: ['paragraph', 'list'],
      disableTextAlign: ['heading', 'upload', 'mystery'],
      populate: makePopulate(rec),
    }),
  },
]

type Outcome = { errors: string[]; html: string; populate: string[]; ticks: number }

async function render(
  impl: (args: ConvertLexicalToHTMLAsyncArgs) => Promise<string>,
  config: Config,
  data: SerializedEditorState,
  errorLog: string[],
): Promise<Outcome> {
  const rec: Recorder = { calls: [] }
  const args = config.args(rec)
  uuidCounter = 0
  errorLog.length = 0
  let settled = false
  const promise = impl({ ...args, data }).finally(() => {
    settled = true
  })
  let ticks = 0
  while (!settled) {
    await null
    ticks++
  }
  const html = await promise
  return { errors: errorLog.map((e) => e), html, populate: rec.calls, ticks }
}

// ---------------------------------------------------------------------------------------------------------------

describe('lexical -> HTML (async) differential: current implementation vs reference', () => {
  const errorLog: string[] = []
  let sources: Source[] = []
  let externalCount = 0
  const errorSpy = vi.spyOn(console, 'error')

  beforeAll(async () => {
    errorSpy.mockImplementation((...args: unknown[]) => {
      errorLog.push(
        args
          .map((a) =>
            a instanceof Error
              ? `Error:${a.message}`
              : typeof a === 'string'
                ? a
                : JSON.stringify(a),
          )
          .join(' '),
      )
    })
    const external = externalSources()
    externalCount = external.length
    sources = [...syntheticSources(), ...(await repoSources()), ...external]
  }, 120_000)

  afterAll(() => {
    errorSpy.mockRestore()
  })

  it('finds the corpus', () => {
    const repo = sources.filter((s) => !s.name.startsWith('synthetic:')).length - externalCount
    // eslint-disable-next-line no-console
    console.log(
      `[htmlDifferential] ${sources.length} editor states (${repo} repo fixtures, ${externalCount} external)`,
    )
    expect(repo).toBeGreaterThan(20)
    if (process.env.LEXICAL_HTML_DIFF_CORPUS) {
      expect(externalCount).toBeGreaterThan(0)
    }
  })

  it('findConverterForNode returns the same converter, CSS string and style tag for every node', () => {
    const options: [boolean | string[] | undefined, boolean | string[] | undefined][] = [
      [undefined, undefined],
      [true, true],
      [
        ['paragraph', 'heading'],
        ['listitem', 'upload'],
      ],
    ]
    const converters = customConverters({ calls: [] })
    let n = 0
    const visit = (node: any) => {
      for (const [disableIndent, disableTextAlign] of options) {
        const args = {
          converters,
          disableIndent,
          disableTextAlign,
          node,
          unknownConverter: converters.unknown as any,
        }
        const a = refFindConverterForNode(args)
        const b = findConverterForNode(args)
        if (
          a.converterForNode !== b.converterForNode ||
          a.providedCSSString !== b.providedCSSString ||
          a.providedStyleTag !== b.providedStyleTag
        ) {
          expect({ node, ...b }).toEqual({ node, ...a })
        }
        n++
      }
      for (const child of node.children ?? []) {
        visit(child)
      }
    }
    for (const { state } of sources) {
      visit(state.root)
    }
    expect(n).toBeGreaterThan(0)
  })

  for (const config of configs) {
    it(`renders identical HTML, populate calls, errors and tick counts: ${config.name}`, async () => {
      let mismatches = 0
      for (const { name, state } of sources) {
        const ref = await render(refConvertLexicalToHTMLAsync, config, state, errorLog)
        const cur = await render(convertLexicalToHTMLAsync, config, state, errorLog)
        if (
          ref.html !== cur.html ||
          ref.ticks !== cur.ticks ||
          ref.populate.join('\n') !== cur.populate.join('\n') ||
          ref.errors.join('\n') !== cur.errors.join('\n')
        ) {
          mismatches++
          if (mismatches <= 3) {
            expect({ source: name, ...cur }).toEqual({ source: name, ...ref })
          }
        }
      }
      expect(mismatches).toBe(0)
    }, 600_000)
  }
})
