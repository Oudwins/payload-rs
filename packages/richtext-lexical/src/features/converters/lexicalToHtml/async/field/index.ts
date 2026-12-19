import type { SerializedEditorState } from 'lexical'
import type { Field } from 'payload'

import type { HTMLConvertersAsync, HTMLConvertersFunctionAsync } from '../types.js'

import { getPayloadPopulateFn } from '../../../utilities/payloadPopulateFn.js'
import { convertLexicalToHTMLAsync } from '../index.js'

type Args = {
  converters?: HTMLConvertersAsync | HTMLConvertersFunctionAsync
  /**
   * Whether the lexicalHTML field should be hidden in the admin panel
   *
   * @default true
   */
  hidden?: boolean
  htmlFieldName: string
  /**
   * A string which matches the lexical field name you want to convert to HTML.
   *
   * This has to be a sibling field of this lexicalHTML field - otherwise, it won't be able to find the lexical field.
   **/
  lexicalFieldName: string
  /**
   * Whether the HTML should be stored in the database
   *
   * @default false
   */
  storeInDB?: boolean
}

/**
 * Marks the field's `afterRead` hook (a non-enumerable symbol property): it reads no argument but
 * `siblingData[lexicalFieldName]` and the request, depth and access flags.
 */
const markLexicalHTMLField = <T extends object>(lexicalFieldName: string, hook: T): T =>
  Object.defineProperty(hook, Symbol.for('payload.engine-rs.lexicalHTMLField'), {
    value: { lexicalFieldName },
  })

/**
 *
 * Field that converts a sibling lexical field to HTML
 *
 * @todo will be renamed to lexicalHTML in 4.0, replacing the deprecated `lexicalHTML` converter
 */
export const lexicalHTMLField: (args: Args) => Field = (args) => {
  const { converters, hidden = true, htmlFieldName, lexicalFieldName, storeInDB = false } = args
  const field: Field = {
    name: htmlFieldName,
    type: 'code',
    admin: {
      editorOptions: {
        language: 'html',
      },
      hidden,
    },
    hooks: {
      afterRead: [
        // marked with the sibling field it reads for the Rust engine's driver lane (packages/
        // engine-rs/src/mongo-driver/localePrune.ts). Nothing else changes.
        markLexicalHTMLField(
          lexicalFieldName,
          async ({
            currentDepth,
            depth,
            draft,
            overrideAccess,
            req,
            showHiddenFields,
            siblingData,
          }) => {
            const lexicalFieldData: SerializedEditorState = siblingData[lexicalFieldName]

            if (!lexicalFieldData) {
              return ''
            }

            const htmlPopulateFn = await getPayloadPopulateFn({
              currentDepth: currentDepth ?? 0,
              depth: depth ?? req.payload.config.defaultDepth,
              draft: draft ?? false,
              overrideAccess: overrideAccess ?? false,
              req,
              showHiddenFields: showHiddenFields ?? false,
            })

            return await convertLexicalToHTMLAsync({
              converters,
              data: lexicalFieldData,
              populate: htmlPopulateFn,
            })
          },
        ),
      ],
    },
  }

  if (!storeInDB) {
    field.hooks = field.hooks ?? {}
    field.hooks.beforeChange = [
      ({ siblingData }) => {
        delete siblingData[htmlFieldName]
        return null
      },
    ]
  }

  return field
}
