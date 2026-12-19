import { lexicalEditor, LinkFeature } from '@payloadcms/richtext-lexical'
import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * A relationship / upload / join field's `custom.defaultPopulate`: the `select` of its loads when
 * `populate` does not name the related collection, before the related collection's own
 * `defaultPopulate` (relationshipPopulationPromise). `sources` holds such fields (and one set to
 * `null`, which falls through), a rich text link whose `doc` field has one, and `plain`, a field
 * without; `plainSources` has no such field at all; `hookedSources` reads through a user
 * `afterRead` hook (the hooked read lane); `hubs` has a join with one.
 */
export default buildConfigWithDefaults({
  suite: 'fuse-populate-field-default-populate',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      {
        slug: 'targets',
        defaultPopulate: { title: true },
        fields: [
          { name: 'title', type: 'text' },
          { name: 'slug', type: 'text' },
          { name: 'body', type: 'text' },
        ],
      },
      {
        slug: 'others',
        fields: [
          { name: 'slug', type: 'text' },
          { name: 'body', type: 'text' },
        ],
      },
      {
        slug: 'sources',
        fields: [
          { name: 'name', type: 'text' },
          { name: 'plain', type: 'relationship', relationTo: 'targets' },
          {
            name: 'picked',
            type: 'relationship',
            custom: { defaultPopulate: { slug: true } },
            relationTo: 'targets',
          },
          {
            name: 'poly',
            type: 'relationship',
            custom: { defaultPopulate: { slug: true } },
            hasMany: true,
            relationTo: ['targets', 'others'],
          },
          {
            name: 'nulled',
            type: 'relationship',
            custom: { defaultPopulate: null },
            relationTo: 'targets',
          },
          {
            name: 'content',
            type: 'richText',
            editor: lexicalEditor({
              features: ({ defaultFeatures }) => [
                ...defaultFeatures.filter((feature) => feature.key !== 'link'),
                LinkFeature({
                  enabledCollections: ['targets'],
                  fields: ({ defaultFields }) =>
                    defaultFields.map((field) =>
                      field.name === 'doc' && field.type === 'relationship'
                        ? { ...field, custom: { ...field.custom, defaultPopulate: { slug: true } } }
                        : field,
                    ),
                }),
              ],
            }),
          },
        ],
      },
      {
        slug: 'plainSources',
        fields: [
          { name: 'name', type: 'text' },
          { name: 'target', type: 'relationship', relationTo: 'targets' },
        ],
      },
      {
        slug: 'hookedSources',
        fields: [
          { name: 'name', type: 'text' },
          {
            name: 'picked',
            type: 'relationship',
            custom: { defaultPopulate: { slug: true } },
            relationTo: 'targets',
          },
        ],
        hooks: {
          afterRead: [({ doc }) => ({ ...doc, hooked: true })],
        },
      },
      {
        slug: 'hubs',
        fields: [
          { name: 'name', type: 'text' },
          {
            name: 'members',
            type: 'join',
            collection: 'members',
            custom: { defaultPopulate: { name: true } },
            on: 'hub',
          },
        ],
      },
      {
        slug: 'members',
        fields: [
          { name: 'name', type: 'text' },
          { name: 'note', type: 'text' },
          { name: 'hub', type: 'relationship', relationTo: 'hubs' },
        ],
      },
    ],
  },
})
