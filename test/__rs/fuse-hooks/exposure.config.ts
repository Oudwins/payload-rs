import type { RichTextAdapterProvider } from 'payload'

import { lexicalEditor, LinkFeature, ParagraphFeature } from '@payloadcms/richtext-lexical'
import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * afterRead's `fieldPromises` / `populationPromises` as rich text editor hooks see them
 * (packages/engine-rs/src/runtime/afterReadPlan.ts `MODE_CLEAN`, `isInertField`). `notes` has a
 * lexical field whose editor hook only pushes onto the arrays (paragraphs and links), between
 * plain, localized, hooked, relationship, group and array fields; `probes` has a lexical field
 * with a user `afterRead` editor hook appended, which records how many entries the arrays hold a few jobs
 * after it runs, when the hooked array's rows have pushed their entries (upstream: one entry per
 * field). Field hooks append to `exposureLog`.
 */
// one log for every instance of this module (the suite and the spec may import it separately)
export const exposureLog: string[] = ((globalThis as any).__fuseHooksExposureLog ??= [])

const editor = () =>
  lexicalEditor({ features: [ParagraphFeature(), LinkFeature({ enabledCollections: ['notes'] })] })

/** The lexical editor with a user editor `afterRead` hook after lexical's own. */
const probedEditor: RichTextAdapterProvider = (args) => {
  const adapter = editor()(args)
  adapter.hooks = {
    ...adapter.hooks,
    afterRead: [
      ...(adapter.hooks?.afterRead ?? []),
      // looks at the arrays a few jobs later, after hooked fields' nested traversals pushed
      async ({ fieldPromises, populationPromises, value }: any) => {
        for (let i = 0; i < 6; i++) {
          await null
        }
        exposureLog.push(
          `probe fieldPromises=${fieldPromises.length} populationPromises=${populationPromises.length}`,
        )
        return value
      },
    ],
  }
  return adapter
}

/** Logs when it starts and, two jobs later, when it ends (its order against other jobs shows). */
const logHook =
  (name: string) =>
  async ({ value }: any) => {
    exposureLog.push(`${name} start ${JSON.stringify(value)}`)
    await null
    await null
    exposureLog.push(`${name} end`)
    return value
  }

const fields = (rich: any): any[] => [
  { name: 'title', type: 'text', localized: true, hooks: { afterRead: [logHook('title')] } },
  { name: 'plain', type: 'text' },
  { name: 'body', type: 'richText', editor: rich },
  { name: 'after', type: 'text', hooks: { afterRead: [logHook('after')] } },
  { name: 'ref', type: 'relationship', relationTo: 'notes' },
  { name: 'group', type: 'group', fields: [{ name: 'inner', type: 'text', localized: true }] },
  {
    name: 'items',
    type: 'array',
    fields: [{ name: 'label', type: 'text' }],
    hooks: { afterRead: [logHook('items')] },
  },
  { name: 'last', type: 'text', hooks: { afterRead: [logHook('last')] } },
]

export default buildConfigWithDefaults({
  suite: 'fuse-hooks-exposure',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    localization: { defaultLocale: 'en', fallback: true, locales: ['en', 'de'] },
    collections: [
      { slug: 'notes', fields: fields(editor()) },
      { slug: 'probes', fields: fields(probedEditor) },
    ],
  },
})
