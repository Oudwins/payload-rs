/**
 * The MongoDB driver lane (MONGO_DRIVER_CONTRACT.md): Payload's MongoDB reads run on a Rust
 * `mongodb` client (crates/payload-mongo-driver), installed on the adapter right after the live
 * engine's methods (`installDriverLane`); every read the lane cannot serve exactly runs on the
 * mongoose lane (the live engine's method).
 *
 * `PAYLOAD_MONGO_DRIVER=node` forces the Node driver (mongoose) for everything.
 */
import { createRequire } from 'node:module'

import { registerFusedMongoTarget } from '../fuse/mongo.js'
import { registerFusedMongoWriteTarget } from '../fuse-write/mongo.js'
import { resolveDbMongodbMongoose } from '../mongo-live/host.js'
import { getDriverBinding } from './binding.js'
import { createLaneMethod, type DriverLane, laneMethods, laneStats } from './lane.js'
import { connectLazily, createAdapterView, eagerReason, isMongooseUnopened } from './lazy.js'
import {
  type CachedResponse,
  ReadCache,
  readCacheOptionsOf,
  readCacheStats,
  readCacheWatcherKey,
  responseCacheKey,
} from './readCache.js'
import {
  installRustTransactions,
  isRustTransactionEnabled,
  rustTransactionStats,
} from './rustTxn.js'
import { Speculation, speculationStats, speculativeReadsOf } from './speculate.js'
import { verifyMode, verifyStats } from './verify.js'
import { awaitVersionsIndexes, isVersionsIndexOn } from './versionsIndex.js'
import { createWriteMethod, writeMethods } from './writes.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- adapter objects are untyped here */
type Any = any

const lanes = new WeakMap<object, DriverLane>()

/** Why adapters of this process have no driver client (reason -> adapters). */
const clientless: Record<string, number> = {}

/** Driver lane counters of this process (the engine stats file's `driverLane`). */
export const getDriverLaneStats = () => {
  const binding = getDriverBinding()
  const [calls, served, bailed] = binding?.stats() ?? [0, 0, 0]
  const readCache = readCacheStats()
  return {
    clientless: { ...clientless },
    clients: { bailed, calls, served },
    connects: { ...connects },
    fallback: laneStats.fallback,
    inTransaction: laneStats.inTransaction,
    ...(isRustTransactionEnabled ? { rustTransactions: rustTransactionStats } : {}),
    ...(readCache ? { readCache } : {}),
    served: laneStats.served,
    ...(speculationStats.requests > 0 ? { speculation: { ...speculationStats } } : {}),
    ...(verifyMode() !== 'off' ? { verify: verifyStats } : {}),
  }
}

/** The write tracking (readCache.ts) of each lane that has one: its read cache, or a tracking-only one. */
const writeTrackers = new WeakMap<DriverLane, ReadCache>()

/** The adapter's lane, if its driver client is up. */
export const getDriverLane = (adapter: object): DriverLane | undefined => lanes.get(adapter)

/** `connectOptions` keys the lane maps onto the Rust client, or that only affect mongoose. */
const mappedConnectOptions = new Set([
  'appName',
  'connectTimeoutMS',
  'dbName',
  'localThresholdMS',
  'maxIdleTimeMS',
  'maxPoolSize',
  'minPoolSize',
  'readPreference',
  'replicaSet',
  'retryReads',
  'serverSelectionTimeoutMS',
])
const mongooseOnlyConnectOptions = new Set(['autoCreate', 'autoIndex', 'bufferCommands'])
/**
 * `connectOptions` the Rust driver has no equivalent for: the Rust client ignores them, mongoose's
 * connection (the Node driver) still applies them, like `socketTimeoutMS` in the URL.
 */
const nodeDriverOnlyConnectOptions = new Set(['socketTimeoutMS', 'waitQueueTimeoutMS'])
/** The `readPreference` modes the Rust client maps (a mode string; tags etc. are not mapped). */
const readPreferenceModes = new Set([
  'nearest',
  'primary',
  'primaryPreferred',
  'secondary',
  'secondaryPreferred',
])

/** Connection string options the Rust driver parses with the Node driver's meaning. */
const supportedUrlOptions = new Set(
  [
    'appName',
    'authMechanism',
    'authSource',
    'connectTimeoutMS',
    'directConnection',
    'heartbeatFrequencyMS',
    'journal',
    'localThresholdMS',
    'maxIdleTimeMS',
    'maxPoolSize',
    'minPoolSize',
    'readConcernLevel',
    'readPreference',
    'replicaSet',
    'retryReads',
    'retryWrites',
    'serverSelectionTimeoutMS',
    'socketTimeoutMS',
    'ssl',
    'tls',
    'w',
    'wtimeoutMS',
  ].map((key) => key.toLowerCase()),
)

/** The Rust client's options for `adapter`, or the reason it cannot have one. */
const clientSpec = (adapter: Any): { reason: string } | { spec: Record<string, unknown> } => {
  if (typeof adapter.url !== 'string') {
    return { reason: 'no url' }
  }
  if (!/^mongodb(?:\+srv)?:\/\//.test(adapter.url)) {
    return { reason: 'url scheme' }
  }
  const query = adapter.url.split('?')[1]?.split('#')[0]
  for (const pair of query ? query.split('&') : []) {
    const key = decodeURIComponent(pair.split('=')[0] ?? '').toLowerCase()
    if (key && !supportedUrlOptions.has(key)) {
      return { reason: `url option ${key}` }
    }
    if (key === 'authmechanism' && !/^SCRAM-SHA-(?:1|256)$/i.test(pair.split('=')[1] ?? '')) {
      return { reason: 'auth mechanism' }
    }
  }
  const spec: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(adapter.connectOptions ?? {})) {
    if (mongooseOnlyConnectOptions.has(key) || nodeDriverOnlyConnectOptions.has(key)) {
      continue
    }
    if (
      !mappedConnectOptions.has(key) ||
      (key === 'readPreference' && (typeof value !== 'string' || !readPreferenceModes.has(value)))
    ) {
      return { reason: `connect option ${key}` }
    }
    spec[key] = value
  }
  // the database mongoose's connection uses (URL path, `dbName`, else mongoose's `test`)
  if (typeof adapter.connection?.name === 'string' && adapter.connection.name) {
    spec.dbName = adapter.connection.name
  }
  return { spec }
}

/** Connects the Rust client of `adapter`; `undefined` when it has none (the reason is counted). */
const createLane = async (adapter: Any) => {
  const binding = getDriverBinding()
  const existing = lanes.get(adapter)
  if (!binding || existing) {
    return existing
  }
  const result = clientSpec(adapter)
  if ('reason' in result) {
    clientless[result.reason] = (clientless[result.reason] ?? 0) + 1
    return undefined
  }
  let info: {
    defaultDatabase: string
    id: number
    readPreference: string
    replicaSet: null | string
  }
  try {
    info = JSON.parse(await binding.connect(adapter.url, JSON.stringify(result.spec)))
  } catch {
    // the mongoose lane serves everything (and reports upstream's connection errors)
    clientless['connect failed'] = (clientless['connect failed'] ?? 0) + 1
    return undefined
  }
  const mongoose = resolveDbMongodbMongoose()
  const requireFromDbMongodb = createRequire(
    new URL('../../../db-mongodb/package.json', import.meta.url),
  )
  const readCacheOptions = readCacheOptionsOf(adapter, binding)
  const isSpeculating = speculativeReadsOf(adapter, binding)
  let readCache: ReadCache | undefined
  let writes: ReadCache | undefined
  if (readCacheOptions) {
    readCache = writes = new ReadCache(
      binding,
      info.id,
      readCacheOptions,
      info.defaultDatabase,
      info.readPreference,
    )
    readCache.start(readCacheOptions.redis)
    // Payload's response cache (packages/payload/src/utilities/responseCache.ts) keeps REST
    // responses of opted-in collections here, fenced like the read cache's entries
    const cache = readCache
    Object.defineProperty(adapter, responseCacheKey, {
      configurable: true,
      value: {
        begin: () => cache.beginResponse(),
        end: (recording: object) => cache.endResponse(recording),
        get: (key: string) => cache.getResponse(key),
        set: (key: string, recording: object, response: CachedResponse) =>
          cache.setResponse(key, recording, response),
      },
    })
  } else if (isSpeculating) {
    // tracking only: the write fence of the speculative reads
    writes = new ReadCache(
      binding,
      info.id,
      { maxBytes: 0, redis: undefined },
      info.defaultDatabase,
      info.readPreference,
    )
  }
  if (writes) {
    const tracker = writes
    // db-mongodb's connect hands it mongoose's client as soon as it is open (before it drops the
    // database or runs migrations)
    Object.defineProperty(adapter, readCacheWatcherKey, {
      configurable: true,
      value: (client: unknown) => tracker.watchNodeClient(client),
    })
  }
  const lane: DriverLane = {
    binding,
    BSON: mongoose.mongo.BSON,
    clientID: info.id,
    mongoose,
    paginate: requireFromDbMongodb('mongoose-paginate-v2').paginate,
    plans: new Map(),
    readCache,
    readPreference: info.readPreference,
    replicaSet: info.replicaSet,
    speculation:
      isSpeculating && writes ? new Speculation(binding, info.id, writes, readCache) : undefined,
    view: createAdapterView(adapter),
  }
  if (writes) {
    writeTrackers.set(lane, writes)
  }
  lanes.set(adapter, lane)
  return lane
}

/** Adapters connected lazily / eagerly, and why eagerly (the stats file's `driverLane.connects`). */
const connects: Record<string, number> = {}

/**
 * Installs the driver lane on `adapter` (after the live engine's methods): its read methods try
 * the driver first and fall back to the methods installed before; `connect` starts the Rust client
 * next to mongoose (or, with `PAYLOAD_MONGO_DRIVER=lazy`, leaves mongoose unopened until something
 * touches it: lazy.ts), `destroy` closes both. No-op
 * with `PAYLOAD_MONGO_DRIVER=node` or an addon without the driver.
 */
export const installDriverLane = (adapter: Any): readonly string[] => {
  if (process.env.PAYLOAD_MONGO_DRIVER === 'node' || !getDriverBinding()) {
    return []
  }
  for (const method of laneMethods) {
    const fallback = adapter[method]
    if (typeof fallback === 'function') {
      adapter[method] = createLaneMethod({ fallback, lane: getDriverLane, method })
    }
  }
  // the writes Payload itself makes at the database level (jobs, preferences: writes.ts)
  if (process.env.PAYLOAD_MONGO_DRIVER_WRITES !== 'off') {
    for (const method of writeMethods) {
      const fallback = adapter[method]
      if (typeof fallback === 'function') {
        adapter[method] = createWriteMethod({ fallback, lane: getDriverLane, method })
      }
    }
  }
  if (isRustTransactionEnabled) {
    installRustTransactions(adapter, getDriverLane)
  }
  // the fused read lanes (FUSE_CONTRACT.md section 8) while these read methods are installed
  registerFusedMongoTarget({ adapter, getLane: getDriverLane })
  // the fused writes (FUSED_WRITES.md) while these and the adapter's write methods are installed
  registerFusedMongoWriteTarget({ adapter, getLane: getDriverLane })
  const upstreamConnect = adapter.connect
  adapter.connect = async function connect(this: Any, ...args: Any[]) {
    const hotReload = Boolean(args[0]?.hotReload)
    const existing = lanes.get(this)
    if (existing) {
      // a reconnect (hot reload): mongoose only if it was opened
      const writes = writeTrackers.get(existing)
      if (isMongooseUnopened(this) || !writes) {
        return isMongooseUnopened(this) ? undefined : upstreamConnect.apply(this, args)
      }
      await upstreamConnect.apply(this, args)
      writes.watchNodeClient(this.connection?.getClient?.())
      return
    }
    const eager = eagerReason(this, resolveDbMongodbMongoose())
    if (eager) {
      connects[`eager: ${eager}`] = (connects[`eager: ${eager}`] ?? 0) + 1
      let eagerLane: DriverLane | undefined
      if (this.readCache || this.speculativeReads) {
        // the read cache (and its watcher of mongoose's writes) exists before upstream's connect
        // writes anything (PAYLOAD_DROP_DATABASE, prodMigrations)
        eagerLane = await createLane(this)
        await upstreamConnect.apply(this, args)
        if (eagerLane) {
          writeTrackers.get(eagerLane)?.watchNodeClient(this.connection?.getClient?.())
        }
      } else {
        ;[, eagerLane] = await Promise.all([upstreamConnect.apply(this, args), createLane(this)])
      }
      if (isVersionsIndexOn && eagerLane) {
        await awaitVersionsIndexes({ adapter: this, lane: eagerLane })
      }
      return
    }
    const lane = await createLane(this)
    if (!lane) {
      connects['eager: no driver client'] = (connects['eager: no driver client'] ?? 0) + 1
      return upstreamConnect.apply(this, args)
    }
    connects.lazy = (connects.lazy ?? 0) + 1
    await connectLazily({ adapter: this, hotReload, lane })
    if (isVersionsIndexOn) {
      await awaitVersionsIndexes({ adapter: this, lane })
    }
  }
  const upstreamDestroy = adapter.destroy
  adapter.destroy = async function destroy(this: Any, ...args: unknown[]) {
    const lane = lanes.get(this)
    if (lane) {
      lanes.delete(this)
      const writes = writeTrackers.get(lane)
      if (writes) {
        delete this[readCacheWatcherKey]
        delete this[responseCacheKey]
        await writes.close()
      }
      await lane.binding.close(lane.clientID)
      // closes the (maybe never opened) mongoose connection without opening it
      return upstreamDestroy.apply(lane.view, args)
    }
    return upstreamDestroy.apply(this, args)
  }
  return laneMethods
}
