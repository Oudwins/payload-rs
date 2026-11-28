/**
 * Measurement switch `PAYLOAD_RS_MONGO_VERSIONS_INDEX=on` (off by default; an additive index the
 * owner has not approved, packages/engine-rs/DB_LEVERS_PROPOSAL.md): on connect, every versions
 * collection gets `{ parent: 1, updatedAt: -1, createdAt: -1 }`, the order of `enforceMaxVersions`'
 * find (`parent`, `sort: -updatedAt` plus the `-createdAt` fallback, `skip: max, limit: 1`), its
 * `deleteVersions` (`parent`, `updatedAt <=`) and the drafts' latest-version find.
 */
import type { DriverLane } from './lane.js'

import { getCollection } from '../../../db-mongodb/src/utilities/getEntity.js'

type Any = any

export const isVersionsIndexOn = process.env.PAYLOAD_RS_MONGO_VERSIONS_INDEX === 'on'

export const versionsIndexName = 'payload_aux_parent_updatedAt_createdAt'

export const createVersionsIndexes = async ({
  adapter,
  lane,
}: {
  adapter: Any
  lane: DriverLane
}) => {
  const versioned = adapter.payload.config.collections.filter(
    (collection: Any) => collection.versions,
  )
  await Promise.all(
    versioned.map(async (collection: Any) => {
      const { Model } = getCollection({
        adapter: lane.view,
        collectionSlug: collection.slug,
        versions: true,
      })
      const createIndexes = {
        createIndexes: Model.collection.collectionName,
        // the key order is the index's: a Map (js-bson keeps it), not sorted
        /* oxlint-disable perfectionist/sort-maps */
        indexes: [
          {
            name: versionsIndexName,
            key: new Map([
              ['parent', 1],
              ['updatedAt', -1],
              ['createdAt', -1],
            ]),
          },
        ],
        /* oxlint-enable perfectionist/sort-maps */
      }
      try {
        await lane.binding.command(lane.clientID, null, lane.BSON.serialize(createIndexes))
      } catch (err) {
        adapter.payload.logger.error({ err, msg: `versions index of ${collection.slug}` })
      }
    }),
  )
}
