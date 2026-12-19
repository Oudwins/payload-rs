import { fileURLToPath } from 'node:url'
import path from 'path'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * `?draftRelations=false`: a draft read populates its relationships with `draft && req.query?.
 * draftRelations !== 'false'` (relationshipPopulationPromise), so the related documents load
 * published. `children` has drafts (a published version and a newer draft); `parents` relates to
 * it (single and polymorphic `hasMany`); `hubs` joins the `children` that point to it. Read
 * access is open (`() => true`, compiled) so the fused lanes serve REST reads too.
 */
export default buildConfigWithDefaults({
  suite: 'fuse-populate-draft-relations',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      {
        slug: 'children',
        access: { read: () => true },
        fields: [
          { name: 'title', type: 'text' },
          { name: 'hub', type: 'relationship', relationTo: 'hubs' },
        ],
        versions: { drafts: true },
      },
      {
        slug: 'parents',
        access: { read: () => true },
        fields: [
          { name: 'name', type: 'text' },
          { name: 'child', type: 'relationship', relationTo: 'children' },
          {
            name: 'many',
            type: 'relationship',
            hasMany: true,
            relationTo: ['children', 'hubs'],
          },
        ],
      },
      {
        slug: 'hubs',
        access: { read: () => true },
        fields: [
          { name: 'name', type: 'text' },
          { name: 'children', type: 'join', collection: 'children', on: 'hub' },
        ],
      },
    ],
  },
})
