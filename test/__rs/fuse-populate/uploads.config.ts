import { sharpTransformer } from '@payloadcms/transformer-sharp'
import { fileURLToPath } from 'node:url'
import path from 'path'
import sharp from 'sharp'

import { buildConfigWithDefaults } from '../../buildConfigWithDefaults.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Upload collections on the fused read lanes (packages/engine-rs/FUSE_CONTRACT.md section 2):
 * their own `beforeRead` hook (legacy file data) and the URL `afterRead` hooks of the file, its
 * original, its image sizes and the admin thumbnail. `media` is the perf suite's upload
 * collection; `images` has image sizes and a string `adminThumbnail`.
 */
export default buildConfigWithDefaults({
  suite: 'fuse-populate-uploads',
  config: {
    admin: {
      importMap: {
        baseDir: path.resolve(dirname),
      },
    },
    collections: [
      { slug: 'users', auth: true, fields: [] },
      {
        slug: 'media',
        access: { create: () => true, delete: () => true, read: () => true, update: () => true },
        fields: [{ name: 'alt', type: 'text' }],
        upload: { staticDir: path.resolve(dirname, 'media') },
      },
      {
        slug: 'images',
        access: { read: () => true },
        fields: [{ name: 'alt', type: 'text' }],
        upload: { adminThumbnail: 'small', staticDir: path.resolve(dirname, 'images') },
      },
      {
        slug: 'posts',
        access: { read: () => true },
        fields: [
          { name: 'title', type: 'text' },
          { name: 'media', type: 'upload', relationTo: 'media' },
          { name: 'image', type: 'upload', relationTo: 'images' },
          { name: 'gallery', type: 'upload', hasMany: true, relationTo: 'media' },
        ],
      },
    ],
    upload: {
      transformers: [
        sharpTransformer({
          collections: {
            images: {
              variants: [
                { name: 'small', height: 10, width: 10 },
                { name: 'medium', height: 20, width: 20 },
              ],
            },
          },
          sharp,
        }),
      ],
    },
  },
})
