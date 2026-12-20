/**
 * The driver lane's read cache (opt-in: the mongo adapter's `readCache` option, or
 * `PAYLOAD_MONGO_READ_CACHE=<redis url>`): the results of the lane's Rust driver reads
 * (`paginate`, `findOne`, `count`, `aggregate`, findDistinct's `aggregateRaw`), kept across
 * requests by the call's exact arguments (method, transform plan, argument bytes) and served again
 * while no write may have changed the collections the read touches. Only the I/O is skipped: the
 * cached value is the lane's own output (JSON text, or BSON bytes), parsed into fresh objects on
 * every hit exactly as a miss is, and every hook, access check and query build runs as before.
 *
 * Invalidation is per collection, by generation counters:
 *
 * - every write the adapter's Node driver client (mongoose) sends is seen through its command
 *   monitoring (`monitorCommands`, set by the adapter's `connect` when the cache is configured),
 *   when it starts and when it ends; a write inside a transaction also when its transaction commits
 *   (again at both ends),
 * - every command of the Rust client (lane writes, fused writes, Rust-owned transactions and their
 *   commits) is noted in Rust (crates/payload-mongo-driver/src/written.rs) and taken before every
 *   lookup / fill and after every engine call settles,
 * - writes of other processes arrive through Redis pub/sub (each write is published once it ended;
 *   a commit too), and drop this process's entries of those collections.
 *
 * A read records its collections' generations when it starts and fills only when they are
 * unchanged once it settled, so a result read concurrently with a write is never kept. Reads in a
 * transaction (a mongoose session or a Rust-owned transaction) bypass the cache. While Redis is
 * unreachable (either connection down, or the subscription not confirmed) the cache is off and
 * empty: nothing is served that another process may have changed meanwhile; writes this process
 * could not publish are followed by a flush-everything message once Redis is back.
 *
 * Hits settle through the engine's settle port (`mongoDriverSettle`), the path every lane result
 * takes: a hit reaches its caller in its own macrotask, like a lane result, never synchronously or
 * as an already resolved promise.
 */
import { createRequire } from 'node:module'

import { setAfterSettle } from '../busyPoll.js'
import { type DriverBinding } from './binding.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- driver events / redis clients are untyped here */
type Any = any

/** The adapter option (`mongooseAdapter({ readCache })`). */
export type ReadCacheOptions = {
  /** Upper bound of the cached results' size, in bytes (least recently used dropped first). */
  maxBytes?: number
  /** A Redis URL, or an ioredis client (the cache uses two `duplicate()`s of it). */
  redis: Any
}

export const defaultMaxBytes = 128 * 1024 * 1024

export type ReadMethod = 'aggregate' | 'aggregateRaw' | 'count' | 'findOne' | 'paginate'

type Value = string | Uint8Array

type Entry = {
  bytes: number
  epoch: number
  /** the generation of each collection the read touched, when it started */
  gens: number[]
  names: string[]
  value: Value
}

/** Every collection: a `$out` / `$merge` stage, `dropDatabase`, an unknown command. */
const ALL = '*'

/** Commands that change no document (crates/payload-mongo-driver/src/written.rs `READS`). */
const readCommands = new Set([
  'abortTransaction',
  'buildInfo',
  'collMod',
  'collStats',
  'commitTransaction',
  'connectionStatus',
  'count',
  'create',
  'createIndexes',
  'dbStats',
  'distinct',
  'dropIndexes',
  'endSessions',
  'explain',
  'find',
  'getMore',
  'getParameter',
  'hello',
  'hostInfo',
  'isMaster',
  'ismaster',
  'killCursors',
  'listCollections',
  'listDatabases',
  'listIndexes',
  'ping',
  'saslContinue',
  'saslStart',
  'serverStatus',
])
const writeCommands = new Set([
  'delete',
  'drop',
  'findAndModify',
  'findandmodify',
  'insert',
  'update',
])

const hasOutStage = (pipeline: unknown) =>
  !Array.isArray(pipeline) ||
  pipeline.some((stage) => stage == null || '$out' in stage || '$merge' in stage)

/** What a Node driver command may change: `undefined` nothing, `ALL`, or its collection. */
export const touchedBy = (name: string, command: Any): string | undefined => {
  if (name === 'aggregate') {
    return hasOutStage(command.pipeline) ? ALL : undefined
  }
  if (readCommands.has(name)) {
    return undefined
  }
  const collection = command[name]
  return writeCommands.has(name) && typeof collection === 'string' ? collection : ALL
}

/**
 * The collections an aggregation pipeline reads besides its own (`$lookup` / `$graphLookup`
 * `from`, `$unionWith`), at any depth; `null` when it may write (`$out`, `$merge`) or names one the
 * cache cannot tell (another database).
 */
export const pipelineCollections = (pipeline: unknown, into: Set<string>): boolean => {
  const visit = (value: unknown): boolean => {
    if (Array.isArray(value)) {
      return value.every(visit)
    }
    if (value === null || typeof value !== 'object') {
      return true
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      // ObjectId, Date, Buffer, RegExp...: values, not stages
      return true
    }
    for (const key of Object.keys(value)) {
      const inner = (value as Record<string, unknown>)[key]
      if (key === '$out' || key === '$merge') {
        return false
      }
      if (key === '$lookup' || key === '$graphLookup') {
        const from = (inner as Any)?.from
        if (typeof from !== 'string') {
          return false
        }
        into.add(from)
      } else if (key === '$unionWith') {
        const coll = typeof inner === 'string' ? inner : (inner as Any)?.coll
        if (typeof coll !== 'string') {
          return false
        }
        into.add(coll)
      }
      if (!visit(inner)) {
        return false
      }
    }
    return true
  }
  return visit(pipeline)
}

const isBail = (value: Value) => typeof value === 'string' && value.charCodeAt(0) === 33 /* ! */

const valueBytes = (value: Value) => (typeof value === 'string' ? value.length : value.byteLength)

/** ioredis, as packages/kv-redis (Payload's Redis KV adapter) depends on it. */
const redisClass = () =>
  createRequire(new URL('../../../kv-redis/package.json', import.meta.url))('ioredis').Redis

/** The read caches of this process (the Rust notes are per client, taken for each). */
const caches = new Set<ReadCache>()

/** The counters of this process's read caches, summed (`undefined`: none). */
export const readCacheStats = () => {
  if (caches.size === 0) {
    return undefined
  }
  const sum: Record<string, number> = {}
  for (const cache of caches) {
    for (const [key, value] of Object.entries({ ...cache.stats, ...cache.size() })) {
      sum[key] = (sum[key] ?? 0) + value
    }
  }
  return sum
}

/** Takes the Rust client's write notes of every cache (after each engine call settles). */
const takeAllWrites = () => {
  for (const cache of caches) {
    cache.takeWrites()
  }
}

let podCounter = 0

/**
 * With a read preference other than `primary`, a read may be served by a secondary that has not
 * applied a write yet: such reads do not fill for this long after a write to one of their
 * collections (a lagging secondary's result would otherwise stay cached until the next write).
 */
export const secondaryLagMs = 5_000

export class ReadCache {
  private bytes = 0
  private readonly channel: string
  private readonly entries = new Map<string, Entry>()
  /** bumped whenever the cache is cleared / turned off: fills started before it are dropped */
  private epoch = 0
  private readonly gens = new Map<string, number>()
  private isNodeWatched = false
  private isPublisherReady = false
  private isSubscribed = false
  /** reads may come from secondaries: the time of each collection's latest write (`ALL`: any) */
  private readonly lastWrites?: Map<string, number>
  private readonly maxBytes: number
  private mustPublishAll = false
  /** Node driver writes in flight: request id -> what they may change */
  private readonly nodeRequests = new Map<number, { touched: string; txn?: string }>()
  /** Node driver transactions' writes: session id + txnNumber -> what they may change */
  private readonly nodeTxns = new Map<string, Set<string>>()
  private readonly podID: string
  private publisher: Any
  private subscriber: Any
  private readonly watched = new WeakSet<object>()

  isActive = false

  /** Hit / miss / fill counters (tests, the engine stats file). */
  readonly stats = {
    bypassed: 0,
    dropped: 0,
    evicted: 0,
    fills: 0,
    hits: 0,
    invalidations: 0,
    misses: 0,
    received: 0,
  }

  constructor(
    private readonly binding: DriverBinding,
    private readonly clientID: number,
    options: ReadCacheOptions,
    database: string,
    readPreference: string,
  ) {
    if (readPreference !== 'primary') {
      this.lastWrites = new Map()
    }
    this.maxBytes = Math.max(0, Number(options.maxBytes ?? defaultMaxBytes) || 0)
    this.channel = `payload:read-cache:${database}`
    this.podID = `${process.pid}.${Date.now().toString(36)}.${(podCounter++).toString(36)}.${Math.random().toString(36).slice(2)}`
    caches.add(this)
    binding.trackWrites!(true)
    setAfterSettle(takeAllWrites)
  }

  /** Invalidates the entries of `names` (`ALL`: every entry). */
  private bump(names: readonly string[]) {
    this.stats.invalidations++
    if (this.lastWrites) {
      const now = Date.now()
      for (const name of names) {
        this.lastWrites.set(name, now)
      }
    }
    if (names.includes(ALL)) {
      this.clear()
      return
    }
    for (const name of names) {
      this.gens.set(name, this.gen(name) + 1)
    }
  }

  private clear() {
    this.entries.clear()
    this.bytes = 0
    this.epoch++
  }

  private fill(key: string, entry: Entry) {
    if (entry.bytes > this.maxBytes / 4) {
      this.stats.dropped++
      return
    }
    const previous = this.entries.get(key)
    if (previous) {
      this.remove(key, previous)
    }
    this.entries.set(key, entry)
    this.bytes += entry.bytes
    this.stats.fills++
    for (const [oldest, old] of this.entries) {
      if (this.bytes <= this.maxBytes) {
        break
      }
      this.remove(oldest, old)
      this.stats.evicted++
    }
  }

  private gen(name: string) {
    return this.gens.get(name) ?? 0
  }

  /** Whether a secondary may not have applied the latest write to one of `names` yet. */
  private isLagging(names: readonly string[]) {
    const since = Date.now() - secondaryLagMs
    return [ALL, ...names].some((name) => (this.lastWrites!.get(name) ?? 0) > since)
  }

  private onCommandEnded(event: Any) {
    const request = this.nodeRequests.get(event.requestId)
    if (!request) {
      return
    }
    this.nodeRequests.delete(event.requestId)
    const names = request.touched.split('\u0000')
    this.bump(names)
    this.publish(names.includes(ALL) ? ALL : names)
    if (request.txn !== undefined && event.reply !== undefined && event.failure === undefined) {
      // committed
      this.nodeTxns.delete(request.txn)
    }
  }

  private onCommandStarted(event: Any) {
    const { command, commandName, requestId } = event
    const txn =
      command?.lsid?.id != null && command.txnNumber != null
        ? `${command.lsid.id.toString('hex')}:${String(command.txnNumber)}`
        : undefined
    if (commandName === 'commitTransaction' || commandName === 'abortTransaction') {
      const touched = txn === undefined ? undefined : this.nodeTxns.get(txn)
      if (!touched) {
        return
      }
      if (commandName === 'abortTransaction') {
        this.nodeTxns.delete(txn!)
        return
      }
      const names = [...touched]
      this.bump(names)
      this.nodeRequests.set(requestId, { touched: names.join('\u0000'), txn })
      return
    }
    const touched = touchedBy(commandName, command)
    if (touched === undefined) {
      return
    }
    this.bump([touched])
    this.nodeRequests.set(requestId, { touched })
    if (txn !== undefined && command.autocommit === false) {
      let names = this.nodeTxns.get(txn)
      if (!names) {
        names = new Set()
        this.nodeTxns.set(txn, names)
      }
      names.add(touched)
    }
  }

  private publish(names: readonly string[] | typeof ALL) {
    if (!this.isPublisherReady) {
      this.mustPublishAll = true
      return
    }
    const message = `${this.podID}\n${names === ALL ? ALL : names.join('\n')}`
    this.publisher.publish(this.channel, message).catch(() => {
      this.mustPublishAll = true
    })
  }

  private receive(message: string) {
    const at = message.indexOf('\n')
    if (at < 0 || message.slice(0, at) === this.podID) {
      return
    }
    this.stats.received++
    this.bump(message.slice(at + 1).split('\n'))
  }

  private remove(key: string, entry: Entry) {
    this.entries.delete(key)
    this.bytes -= entry.bytes
  }

  /** On only with Redis up (both connections, subscription confirmed) and mongoose watched. */
  private update() {
    const isActive = this.isPublisherReady && this.isSubscribed && this.isNodeWatched
    if (isActive !== this.isActive) {
      this.clear()
      this.isActive = isActive
    }
  }

  close() {
    caches.delete(this)
    if (caches.size === 0) {
      this.binding.trackWrites!(false)
      setAfterSettle(undefined)
    }
    this.isPublisherReady = false
    this.isSubscribed = false
    this.update()
    const { publisher, subscriber } = this
    this.publisher = this.subscriber = undefined
    for (const client of [publisher, subscriber]) {
      client?.disconnect?.()
    }
  }

  /**
   * The lane read `call` would make, served from the cache when the same read (method, plan,
   * argument bytes) was filled and none of `collections` changed since; `collections` `null`: not
   * cacheable.
   */
  read<T extends Value>(
    method: ReadMethod,
    plan: number,
    args: Uint8Array,
    collections: null | readonly string[],
    call: () => Promise<T>,
  ): Promise<T> {
    this.takeWrites()
    if (!this.isActive || collections === null || this.maxBytes === 0) {
      this.stats.bypassed++
      return call()
    }
    const key = `${method}\u0000${plan}\u0000${Buffer.from(args.buffer, args.byteOffset, args.byteLength).toString('latin1')}`
    const entry = this.entries.get(key)
    if (entry !== undefined) {
      if (
        entry.epoch === this.epoch &&
        entry.names.every((name, i) => this.gen(name) === entry.gens[i])
      ) {
        // most recently used last
        this.entries.delete(key)
        this.entries.set(key, entry)
        this.stats.hits++
        return this.binding.settle!({ value: entry.value }) as Promise<T>
      }
      this.remove(key, entry)
    }
    this.stats.misses++
    const epoch = this.epoch
    const names = [...collections]
    const gens = names.map((name) => this.gen(name))
    const promise = call()
    promise.then(
      (value) => {
        this.takeWrites()
        if (
          !this.isActive ||
          epoch !== this.epoch ||
          isBail(value) ||
          names.some((name, i) => this.gen(name) !== gens[i]) ||
          (this.lastWrites !== undefined && this.isLagging(names))
        ) {
          this.stats.dropped++
          return
        }
        this.fill(key, { bytes: valueBytes(value) + key.length, epoch, gens, names, value })
      },
      () => {},
    )
    return promise
  }

  /** Entries / bytes held (tests). */
  size() {
    return { bytes: this.bytes, entries: this.entries.size }
  }

  /** Connects the Redis publisher and subscriber (the cache turns on once both are up). */
  start(redis: ReadCacheOptions['redis']) {
    const options = {
      // a command while disconnected fails at once (never queued, never stale)
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    }
    const open = () =>
      typeof redis === 'string' ? new (redisClass())(redis, options) : redis.duplicate(options)
    this.publisher = open()
    this.subscriber = open()
    const { publisher, subscriber } = this
    publisher.on('error', () => {})
    subscriber.on('error', () => {})
    publisher.on('ready', () => {
      this.isPublisherReady = true
      if (this.mustPublishAll) {
        this.mustPublishAll = false
        this.publish(ALL)
      }
      this.update()
    })
    for (const event of ['close', 'end', 'reconnecting']) {
      publisher.on(event, () => {
        this.isPublisherReady = false
        this.update()
      })
      subscriber.on(event, () => {
        this.isSubscribed = false
        this.update()
      })
    }
    subscriber.on('ready', () => {
      subscriber.subscribe(this.channel).then(
        () => {
          if (subscriber.status === 'ready') {
            this.isSubscribed = true
            this.update()
          }
        },
        () => {},
      )
    })
    subscriber.on('message', (channel: string, message: string) => {
      if (channel === this.channel) {
        this.receive(message)
      }
    })
  }

  /** Takes the Rust client's notes (written.rs): bumps and publishes them. */
  takeWrites() {
    const notes = this.binding.takeWrites!(this.clientID)
    if (notes == null) {
      return
    }
    const names: string[] = notes === ALL ? [ALL] : JSON.parse(notes)
    this.bump(names)
    this.publish(names.includes(ALL) ? ALL : names)
  }

  /**
   * Watches the writes of mongoose's client (its command monitoring). A client without
   * `monitorCommands` (a connection the adapter did not open) keeps the cache off.
   */
  watchNodeClient(client: Any) {
    if (!client || this.watched.has(client)) {
      return
    }
    if (client.options?.monitorCommands !== true) {
      this.isNodeWatched = false
      this.update()
      return
    }
    this.watched.add(client)
    client.on('commandStarted', (event: Any) => this.onCommandStarted(event))
    client.on('commandSucceeded', (event: Any) => this.onCommandEnded(event))
    client.on('commandFailed', (event: Any) => this.onCommandEnded(event))
    this.isNodeWatched = true
    this.update()
  }
}

/** The read cache options of `adapter` (its `readCache`), if the binding can serve one. */
export const readCacheOptionsOf = (
  adapter: Any,
  binding: DriverBinding,
): ReadCacheOptions | undefined => {
  const options = adapter.readCache
  if (!options || !options.redis) {
    return undefined
  }
  if (!binding.settle || !binding.takeWrites || !binding.trackWrites) {
    // an addon without the cache's functions: no cache
    return undefined
  }
  return options
}

/** The collections a lane read touches: its own and its pipeline's (`null`: not cacheable). */
export const readCollections = (args: Record<string, unknown>): null | string[] => {
  const collection = args.collection as string
  if (args.pipeline === undefined) {
    return [collection]
  }
  const names = new Set([collection])
  return pipelineCollections(args.pipeline, names) ? [...names] : null
}
