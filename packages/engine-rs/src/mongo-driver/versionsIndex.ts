/**
 * Owner decision D12 (packages/engine-rs/DB_LEVERS_PROPOSAL.md, on by default;
 * `PAYLOAD_RS_MONGO_VERSIONS_INDEX=off` creates nothing): on connect, every collection's versions
 * collection gets `{ parent: 1, updatedAt: -1, createdAt: -1 }`, the order of `enforceMaxVersions`'
 * find (`parent`, `sort: -updatedAt` plus the `-createdAt` fallback, `skip: max, limit: 1`), its
 * `deleteVersions` (`parent`, `updatedAt <=`) and the drafts' latest-version find.
 *
 * `createIndexes` of an index that exists with the same name and keys does nothing, so every
 * connect sends it; only the first connect after the index is missing builds it (MongoDB builds
 * without blocking the collection). Connect waits for it, at most `versionsIndexWait` ms, then
 * leaves the build to finish in the background: a transaction that wrote a collection while its
 * index build committed would fail with MongoDB's "catalog changes" error, which upstream never
 * sees, so the writes must start after the build. A failure (a conflicting index, a closed client,
 * missing privileges) is logged at debug level and ignored: init never fails because of it.
 */
import { setTimeout as delay } from 'node:timers/promises'

import type { DriverLane } from './lane.js'

import { getCollection } from '../../../db-mongodb/src/utilities/getEntity.js'

type Any = any

export const isVersionsIndexOn = process.env.PAYLOAD_RS_MONGO_VERSIONS_INDEX !== 'off'

export const versionsIndexName = 'payload_aux_parent_updatedAt_createdAt'

/** How long connect waits for the versions indexes (a first build on large collections). */
const versionsIndexWait = 10_000

/** `createVersionsIndexes`, waited for at most `versionsIndexWait` ms. */
export const awaitVersionsIndexes = async (args: { adapter: Any; lane: DriverLane }) => {
  const created = new AbortController()
  await Promise.race([
    createVersionsIndexes(args).finally(() => created.abort()),
    delay(versionsIndexWait, undefined, { ref: false, signal: created.signal }).catch(() => {}),
  ])
}

/** Starts the versions indexes' creation; settles once every `createIndexes` did, never rejects. */
export const createVersionsIndexes = ({ adapter, lane }: { adapter: Any; lane: DriverLane }) =>
  Promise.all(
    adapter.payload.config.collections
      .filter((collection: Any) => collection.versions)
      .map(async (collection: Any) => {
        try {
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
          await lane.binding.command(lane.clientID, null, lane.BSON.serialize(createIndexes))
        } catch (err) {
          adapter.payload.logger.debug({ err, msg: `versions index of ${collection.slug}` })
        }
      }),
  )
