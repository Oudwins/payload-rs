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
 *   monitoring (`monitorCommands`, set by the adapter's `connect` when the cache is configured; the
 *   listeners are attached as soon as the connection is open, before `connect` drops the database
 *   or runs migrations), when it starts and when it ends; a write inside a transaction also when
 *   its transaction commits (again at both ends),
 * - every command of the Rust client (lane writes, fused writes, Rust-owned transactions and their
 *   commits) is noted in Rust (crates/payload-mongo-driver/src/written.rs) and taken before every
 *   lookup / fill and after every engine call settles,
 * - writes of other processes arrive through Redis.
 *
 * Redis carries every write that ended (a commit too) twice: one script increments the database's
 * write epoch (`payload:read-cache:<db>:epoch`) and publishes the epoch with the collections on
 * `payload:read-cache:<db>`. Subscribers drop their entries of those collections when the message
 * arrives (pub/sub latency). Every `pollMs` each process also reads the epoch: an increment whose
 * message did not arrive within `graceMs` (lost: a silent subscriber drop, a restart) clears the
 * whole cache. A write this process could not publish stays pending and is retried every `pollMs`
 * and flushed by `close()`. The cache is off and empty unless the publisher is ready, the
 * subscription confirmed (a heartbeat pings it every `heartbeatMs`) and the epoch was read within
 * `leaseMs`: a process that cannot see Redis stops serving within `leaseMs`.
 *
 * A read records its collections' generations when it starts and fills only when they are
 * unchanged once it settled, so a result read concurrently with a write is never kept.
 *
 * With a read preference other than `primary` a read may reach a secondary that has not applied a
 * write yet: the causal fill fence. Every write noted (this process's, another process's message,
 * an epoch whose message got lost, the cache turning on: writes made while it was off are unknown)
 * leaves its collections (`ALL`) unsynced until a sync point covers it: the primary's
 * `operationTime` after a `ping` sent once the note was taken (crates/payload-mongo-driver
 * causal.rs; the primary has applied every write acknowledged before the ping). A read that may
 * fill runs with the latest sync point of its collections and `ALL` as its fence: every statement
 * it sends outside a transaction carries `readConcern.afterClusterTime` = the fence in a causally
 * consistent session, so the server answering (any member) first applies every write up to it,
 * that is every write to the read's collections whose note was taken before the read started; a
 * write noted after that changes a generation, which the fill check and the entry check see. A
 * read issued while one of its collections is unsynced runs without a fence, does not fill, and
 * requests a sync (one at a time, sent when a read wants one). Without sync points (an addon
 * without them, a deployment that reports no operation time) the time rule applies instead: a
 * read that started within `secondaryLagMs` of a write to its collections (or of the cache
 * turning on) does not fill. Responses fill under the fence only when every read they recorded was
 * fenced (a mongoose read, a fused read of unknown collections or a bypassed read is not): else
 * the time rule.
 *
 * Reads in a
 * transaction (a mongoose session or a Rust-owned transaction) bypass the cache, as do reads of
 * the jobs collection (time-keyed polling queries that never repeat).
 *
 * Hits settle through the engine's settle port (`mongoDriverSettle`), the path every lane result
 * takes: a hit reaches its caller in its own macrotask, like a lane result, never synchronously or
 * as an already resolved promise.
 *
 * The response cache (Payload's opt-in per-collection `responseCache`, served by `handleEndpoints`:
 * packages/payload/src/utilities/responseCache.ts) keeps whole REST responses here, fenced by the
 * same generations: while a request runs (`beginResponse` .. `setResponse` / `endResponse`), every
 * read of this process is recorded with the generations of its collections when it was issued
 * (lane reads and the hooked fused lane's cached reads through `read`, mongoose's reads through
 * its command monitoring); a read whose collections are unknown (the fused lanes' `run`) makes the
 * response depend on every write. A response is kept only when none of them changed, no read ran
 * in a transaction and this process wrote nothing meanwhile, and served while that still holds.
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'

import { setAfterSettle } from '../busyPoll.js'
import { type DriverBinding } from './binding.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- driver events / redis clients are untyped here */
type Any = any

/**
 * The adapter option (`mongooseAdapter({ readCache })`). Without `redis` (speculative reads
 * without the cache: speculate.ts) it only tracks the writes of this process and caches nothing.
 */
export type ReadCacheOptions = {
  /** Upper bound of the cached results' size, in bytes (least recently used dropped first). */
  maxBytes?: number
  /** A Redis URL, or an ioredis client (the cache uses two `duplicate()`s of it). */
  redis: Any
  /** Upper bound of the cached REST responses' size (Payload's `responseCache`), in bytes. */
  responseMaxBytes?: number
}

/** The write generations of a read's collections when it started (`ReadCache.stamp`). */
export type Stamp = { epoch: number; gens: number[]; names: readonly string[] }

export const defaultMaxBytes = 128 * 1024 * 1024

/** A REST response as the response cache keeps it (payload's utilities/responseCache.ts). */
export type CachedResponse = {
  body: Uint8Array
  /** wall-clock time (ms) after which it is not served (an expiring credential) */
  expiresAt?: number
  headers: [string, string][]
  /** the copy of `body` hits hand out (payload's responseCache.ts): counted in the size too */
  shared?: Uint8Array
  status: number
  statusText: string
}

/** What one request read while its response was produced (`beginResponse`). */
type ResponseRecording = {
  epoch: number
  /** the generation of each collection read, when it was first read */
  gens: Map<string, number>
  /** a read of unknown collections: the response depends on every write */
  isAll: boolean
  /** a read inside a transaction */
  isTransaction: boolean
  /** a read without a causal fence (a mongoose read, a bypassed or unsynced one): the time rule */
  isUnfenced: boolean
  localWrites: number
  startedAt: number
  writeSeq: number
}

type ResponseEntry = {
  bytes: number
  epoch: number
  gens: number[]
  isAll: boolean
  names: string[]
  value: CachedResponse
  writeSeq: number
}

/** Mongoose commands that read the collection they name (`getMore`: its `collection`). */
const nodeReadCommands = new Set(['aggregate', 'count', 'distinct', 'find', 'getMore'])

/** The collections a mongoose read command reads (`null`: unknown). */
const nodeReadCollections = (name: string, command: Any): null | string[] => {
  const collection = name === 'getMore' ? command.collection : command[name]
  if (typeof collection !== 'string') {
    return null
  }
  if (name !== 'aggregate') {
    return [collection]
  }
  const names = new Set([collection])
  return pipelineCollections(command.pipeline, names) ? [...names] : null
}

/** Wall-clock milliseconds without `Date.now` (the engine's shadow traces record clock reads). */
const wallNow = () => performance.timeOrigin + performance.now()

/**
 * Timings (mutable for tests). `pollMs`: the epoch poll (measured ~0.6-0.8 ms of CPU per poll on
 * an idle, throttled process: 100 ms costs < 1% of a core); `graceMs`: how long an epoch increment
 * may wait for its message; `leaseMs`: how long after the last successful poll the cache serves;
 * `heartbeatMs`: the subscriber ping; `closeMs`: how long `close()` waits to flush pending writes;
 * `secondaryLagMs`: see `isLagging`.
 */
export const readCacheTuning = {
  closeMs: 3_000,
  graceMs: 25,
  heartbeatMs: 1_000,
  leaseMs: 1_000,
  pollMs: 100,
  secondaryLagMs: 5_000,
}

/** `fused`: a read of the hooked fused lane (fuse/mongo.ts `runCached`): its result JSON. */
export type ReadMethod = 'aggregate' | 'aggregateRaw' | 'count' | 'findOne' | 'fused' | 'paginate'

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

/**
 * Collections Payload itself reads with time-keyed queries (the jobs runner's `waitUntil` /
 * processing filters) and writes on every run: caching them only churns the cache.
 */
export const uncachedCollections = new Set(['payload-jobs'])

/** Commands that change no document (crates/payload-mongo-driver/src/written.rs `READS`). */
const readCommands = new Set([
  'abortTransaction',
  'buildInfo',
  'collStats',
  'commitTransaction',
  'connectionStatus',
  'count',
  'createIndexes',
  'dbStats',
  'distinct',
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
/** Commands that change the collection they name (written.rs `WRITES`). */
const writeCommands = new Set([
  'collMod',
  'delete',
  'drop',
  'dropIndexes',
  'findAndModify',
  'findandmodify',
  'insert',
  'update',
])

const hasOutStage = (pipeline: unknown) =>
  !Array.isArray(pipeline) ||
  pipeline.some((stage) => stage == null || '$out' in stage || '$merge' in stage)

/**
 * What a Node driver command may change: `undefined` nothing, `[ALL]`, or its collections
 * (`bulkWrite`: every `nsInfo` namespace; `create`: a view's name).
 */
export const touchedBy = (name: string, command: Any): string[] | undefined => {
  if (name === 'aggregate') {
    return hasOutStage(command.pipeline) ? [ALL] : undefined
  }
  if (name === 'create') {
    return command.viewOn === undefined && command.pipeline === undefined
      ? undefined
      : typeof command.create === 'string'
        ? [command.create]
        : [ALL]
  }
  if (name === 'bulkWrite') {
    const names = (Array.isArray(command.nsInfo) ? command.nsInfo : []).map((info: Any) =>
      typeof info?.ns === 'string' && info.ns.includes('.')
        ? info.ns.slice(info.ns.indexOf('.') + 1)
        : ALL,
    )
    return names.length > 0 ? names : [ALL]
  }
  if (readCommands.has(name)) {
    return undefined
  }
  const collection = command[name]
  return writeCommands.has(name) && typeof collection === 'string' ? [collection] : [ALL]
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

export const isBail = (value: Value) =>
  typeof value === 'string' && value.charCodeAt(0) === 33 /* ! */

/** A string's heap size: one byte per char when every char is Latin-1, else two. */
const valueBytes = (value: Value) =>
  typeof value !== 'string'
    ? value.byteLength
    : /[\u0100-\uffff]/.test(value)
      ? value.length * 2
      : value.length

/** The cache key of a lane read (method, transform plan, argument bytes). */
export const readKey = (method: ReadMethod, plan: number, args: Uint8Array) =>
  `${method}\u0000${plan}\u0000${Buffer.from(args.buffer, args.byteOffset, args.byteLength).toString('latin1')}`

/** A value as cached / handed out: bytes are copied (js-bson `Binary` values view them). */
const own = (value: Value): Value => (typeof value === 'string' ? value : value.slice())

/** ioredis (an optional peer dependency), loaded only when the cache is given a Redis URL. */
const redisClass = () => {
  try {
    return createRequire(import.meta.url)('ioredis').Redis
  } catch (error) {
    throw new Error(
      'The mongo adapter\'s `readCache` with a Redis URL needs the "ioredis" package: install it (or pass an ioredis client).',
      { cause: error },
    )
  }
}

/** Increments the epoch and publishes it with the message (one atomic step). */
const publishScript = `local e = redis.call('INCR', KEYS[1])
redis.call('PUBLISH', ARGV[1], e .. '\\n' .. ARGV[2])
return e`

/** The read caches of this process (the Rust notes are per client, taken for each). */
const caches = new Set<ReadCache>()

/** The counters of this process's read caches, summed (`undefined`: none). */
export const readCacheStats = () => {
  if (caches.size === 0) {
    return undefined
  }
  const sum: Record<string, number> = {}
  for (const cache of caches) {
    if (cache.isLocal) {
      continue
    }
    for (const [key, value] of Object.entries({ ...cache.stats, ...cache.size() })) {
      sum[key] = (sum[key] ?? 0) + value
    }
    if (cache.responseStats.fills + cache.responseStats.misses > 0) {
      const response = { ...cache.responseStats, ...cache.responseSize() }
      for (const [key, value] of Object.entries(response)) {
        const name = `response${key[0]!.toUpperCase()}${key.slice(1)}`
        sum[name] = (sum[name] ?? 0) + value
      }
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

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref?.()
  })

export class ReadCache {
  private bytes = 0
  /**
   * The causal fill fence (reads may come from secondaries, and the addon takes sync points;
   * `undefined`: the time rule).
   */
  private readonly causal?: {
    /** each collection's (`ALL`: every collection's) latest sync point, packed (causal.rs) */
    fences: Map<string, bigint>
    isSyncing: boolean
    /** the deployment reports no operation time: the time rule from then on */
    isUnsupported: boolean
    /** counts the notes */
    seq: number
    /** notes no sync point covers yet: collection (`ALL`) -> `seq` of its latest note */
    unsynced: Map<string, number>
  }
  private readonly channel: string
  private readonly entries = new Map<string, Entry>()
  /** bumped whenever the cache is cleared / turned off: fills started before it are dropped */
  private epoch = 0
  /** Redis write epochs at or below it are accounted for (or the cache was cleared since) */
  private epochBase = -1
  private readonly epochKey: string
  private readonly gens = new Map<string, number>()
  private heartbeat?: ReturnType<typeof setInterval>
  private isClosed = false
  private isFlushing = false
  /** the lease ran out while Redis stayed connected: not serving, entries kept until revalidated */
  private isLapsed = false
  private isNodeWatched = false
  private isPublisherReady = false
  private isSubscribed = false
  /** the time of the latest successful epoch poll (`performance.now()`) */
  private lastPollAt = -Infinity
  /**
   * reads may come from secondaries: the time (`performance.now()`) of each collection's latest
   * write (`ALL`: any)
   */
  private readonly lastWrites?: Map<string, number>
  /** writes seen from this process (mongoose's, the Rust client's) */
  private localWrites = 0
  private readonly maxBytes: number
  /** Node driver writes in flight: request id -> what they may change */
  private readonly nodeRequests = new Map<number, { touched: string[]; txn?: string }>()
  /** Node driver transactions' writes: session id + txnNumber -> what they may change */
  private readonly nodeTxns = new Map<string, Set<string>>()
  /** the watched Node driver client and its listeners */
  private nodeWatch?: { client: Any; listeners: [string, (event: Any) => void][] }
  /** writes not published yet (`ALL` in it: every collection) */
  private readonly pending = new Set<string>()
  private readonly podID: string
  private poller?: ReturnType<typeof setInterval>
  private publisher: Any
  /** Redis write epochs whose message arrived (or that this process published), above the base */
  private readonly received = new Set<number>()
  /** the requests whose reads are recorded now (`beginResponse`) */
  private readonly recordings = new Set<ResponseRecording>()
  private responseBytes = 0
  private readonly responseMaxBytes: number
  private readonly responses = new Map<string, ResponseEntry>()
  private subscriber: Any
  /** every invalidation (any collection, any process) */
  private writeSeq = 0

  isActive = false
  /** Without Redis: tracks this process's writes for speculate.ts, caches nothing. */
  readonly isLocal: boolean

  /** The response cache's counters (`readCacheStats`: prefixed `response`). */
  readonly responseStats = {
    dropped: 0,
    evicted: 0,
    fills: 0,
    hits: 0,
    misses: 0,
    /** responses kept that depend on every write (a read of unknown collections) */
    unknownReads: 0,
  }

  /** Hit / miss / fill counters (tests, the engine stats file). */
  readonly stats = {
    bypassed: 0,
    dropped: 0,
    evicted: 0,
    fills: 0,
    hits: 0,
    invalidations: 0,
    /** fills refused by the time rule (`secondaryLagMs`) */
    lagged: 0,
    /** the lease ran out while Redis stayed connected (an event-loop stall): entries kept */
    lapses: 0,
    lostMessages: 0,
    misses: 0,
    published: 0,
    received: 0,
    /** lapses after which every epoch was accounted for: the entries served again */
    revalidated: 0,
    /** sync points requested (the causal fill fence) */
    syncs: 0,
    /** misses read without a fence (a write not covered by a sync point yet): not filled */
    unsynced: 0,
  }

  constructor(
    private readonly binding: DriverBinding,
    private readonly clientID: number,
    options: ReadCacheOptions,
    database: string,
    readPreference: string,
  ) {
    this.isLocal = options.redis === undefined
    if (readPreference !== 'primary' && !this.isLocal) {
      this.lastWrites = new Map()
      if (binding.syncTime) {
        this.causal = {
          fences: new Map(),
          isSyncing: false,
          isUnsupported: false,
          seq: 0,
          unsynced: new Map(),
        }
      }
    }
    this.maxBytes = Math.max(0, Number(options.maxBytes ?? defaultMaxBytes) || 0)
    this.responseMaxBytes = Math.max(0, Number(options.responseMaxBytes ?? defaultMaxBytes) || 0)
    this.channel = `payload:read-cache:${database}`
    this.epochKey = `${this.channel}:epoch`
    // (no Date.now / Math.random: the engine's shadow traces record and replay those)
    this.podID = `${process.pid}.${(podCounter++).toString(36)}.${randomBytes(8).toString('hex')}`
    caches.add(this)
    binding.trackWrites!(true)
    setAfterSettle(takeAllWrites)
  }

  /** Invalidates the entries of `names` (`ALL`: every entry). */
  private bump(names: readonly string[]) {
    this.stats.invalidations++
    this.writeSeq++
    if (this.lastWrites) {
      const now = performance.now()
      for (const name of names) {
        this.lastWrites.set(name, now)
      }
    }
    this.noteUnsynced(names)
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
    this.responses.clear()
    this.responseBytes = 0
    this.epoch++
  }

  /** Checks the epochs up to `polled`: all accounted for, or the cache is cleared. */
  private explain(polled: number) {
    if (polled < this.epochBase || polled - this.epochBase > 10_000) {
      // the key was reset (a Redis restart / flush), or far too much to account for
      this.lostEpochs(polled)
      return
    }
    for (let epoch = this.epochBase + 1; epoch <= polled; epoch++) {
      if (!this.received.has(epoch)) {
        return false
      }
    }
    for (let epoch = this.epochBase + 1; epoch <= polled; epoch++) {
      this.received.delete(epoch)
    }
    this.epochBase = polled
    return true
  }

  /**
   * The fence of a read of `names` (the causal fill fence): the latest sync point of them and
   * `ALL`; `null` while a note of one of them is unsynced (a sync is requested).
   */
  private fenceOf(names: readonly string[]): bigint | null {
    const causal = this.causal!
    let fence = 0n
    for (const name of [ALL, ...names]) {
      if (causal.unsynced.has(name)) {
        this.sync()
        return null
      }
      const at = causal.fences.get(name)
      if (at !== undefined && at > fence) {
        fence = at
      }
    }
    return fence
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

  /** Publishes the pending writes (retried by the poll while Redis is unreachable). */
  private flush() {
    if (this.pending.size === 0 || this.isFlushing || !this.isPublisherReady) {
      return Promise.resolve()
    }
    const names = this.pending.has(ALL) ? [ALL] : [...this.pending]
    this.pending.clear()
    this.isFlushing = true
    return this.publisher
      .eval(publishScript, 1, this.epochKey, this.channel, `${this.podID}\n${names.join('\n')}`)
      .then(
        (epoch: number) => {
          this.stats.published++
          this.received.add(Number(epoch))
        },
        () => {
          for (const name of names) {
            this.pending.add(name)
          }
        },
      )
      .finally(() => {
        this.isFlushing = false
        if (this.pending.size > 0 && this.isPublisherReady) {
          return this.flush()
        }
      })
  }

  private gen(name: string) {
    return this.gens.get(name) ?? 0
  }

  /**
   * The time rule (no sync points, or a response with unfenced reads): with a read preference
   * other than `primary`, a read may be served by a secondary that has not applied a write yet: a
   * read that started within `secondaryLagMs` of a write to one of its collections (or of the
   * cache turning on, when earlier writes are unknown) does not fill.
   */
  private isLagging(names: readonly string[], startedAt: number) {
    const since = startedAt - readCacheTuning.secondaryLagMs
    return [ALL, ...names].some((name) => (this.lastWrites!.get(name) ?? -Infinity) > since)
  }

  private isServing() {
    return (
      this.isActive &&
      (this.isLocal || performance.now() - this.lastPollAt <= readCacheTuning.leaseMs)
    )
  }

  /** Epochs went missing: drop everything, account for them. */
  private lostEpochs(polled: number) {
    this.stats.lostMessages++
    this.bump([ALL])
    this.received.clear()
    this.epochBase = polled
  }

  /** `names` were (or may have been) written: unsynced until a sync point covers them. */
  private noteUnsynced(names: readonly string[]) {
    const causal = this.causal
    if (causal) {
      causal.seq++
      for (const name of names) {
        causal.unsynced.set(name, causal.seq)
      }
    }
  }

  private onCommandEnded(event: Any) {
    const request = this.nodeRequests.get(event.requestId)
    if (!request) {
      return
    }
    this.nodeRequests.delete(event.requestId)
    this.localWrites++
    this.bump(request.touched)
    this.publish(request.touched)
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
      this.localWrites++
      this.bump(names)
      this.nodeRequests.set(requestId, { touched: names, txn })
      return
    }
    if (this.recordings.size > 0 && nodeReadCommands.has(commandName)) {
      // a mongoose read (the mongoose lane, a model in a hook) while responses are recorded
      this.noteRead(nodeReadCollections(commandName, command), command.autocommit === false)
    }
    const touched = touchedBy(commandName, command)
    if (touched === undefined) {
      return
    }
    this.localWrites++
    this.bump(touched)
    this.nodeRequests.set(requestId, { touched })
    if (txn !== undefined && command.autocommit === false) {
      let names = this.nodeTxns.get(txn)
      if (!names) {
        names = new Set()
        this.nodeTxns.set(txn, names)
      }
      for (const name of touched) {
        names.add(name)
      }
    }
  }

  /** Reads the Redis write epoch: renews the lease, clears on epochs whose message got lost. */
  private poll() {
    void this.flush()
    if (!this.isPublisherReady) {
      this.update()
      return
    }
    this.publisher.get(this.epochKey).then(
      (text: null | string) => {
        if (this.isClosed) {
          return
        }
        const polled = Number(text ?? 0)
        this.lastPollAt = performance.now()
        if (this.isLapsed) {
          this.revalidate(polled)
          return
        }
        if (!this.isActive) {
          // turning on: the cache is empty, everything up to here is accounted for
          this.received.clear()
          this.epochBase = polled
          this.update()
          return
        }
        if (this.explain(polled) === false) {
          // an epoch without its message: wait `graceMs` for it, then drop everything
          void delay(readCacheTuning.graceMs).then(() => {
            if (!this.isClosed && this.explain(polled) === false) {
              this.lostEpochs(polled)
            }
          })
        }
      },
      () => {
        this.update()
      },
    )
    this.update()
  }

  /** Records `names` as written: published now, or as soon as Redis is reachable. */
  private publish(names: readonly string[]) {
    if (this.isLocal) {
      return
    }
    for (const name of names) {
      this.pending.add(name)
    }
    void this.flush()
  }

  private receive(message: string) {
    const [epochText, podID, ...names] = message.split('\n')
    const epoch = Number(epochText)
    if (Number.isFinite(epoch) && epoch > this.epochBase) {
      this.received.add(epoch)
    }
    if (podID === this.podID || names.length === 0) {
      return
    }
    this.stats.received++
    this.bump(names)
  }

  private remove(key: string, entry: Entry) {
    this.entries.delete(key)
    this.bytes -= entry.bytes
  }

  private removeResponse(key: string, entry: ResponseEntry) {
    this.responses.delete(key)
    this.responseBytes -= entry.bytes
  }

  /**
   * After a lapse (the lease ran out, Redis stayed connected): serves the kept entries again once
   * every epoch up to `polled` (read after the lapse) is accounted for, waiting `graceMs` for late
   * messages; an epoch whose message never arrived drops everything first, as when serving.
   */
  private revalidate(polled: number) {
    const resume = () => {
      if (this.isLapsed && !this.isClosed) {
        this.isLapsed = false
        this.isActive = true
        this.stats.revalidated++
        this.update()
      }
    }
    if (this.explain(polled) !== false) {
      resume()
      return
    }
    void delay(readCacheTuning.graceMs).then(() => {
      if (!this.isClosed && this.isLapsed && this.explain(polled) === false) {
        this.lostEpochs(polled)
      }
      resume()
    })
  }

  /**
   * Takes a sync point: the primary's operation time after a `ping` (causal.rs `sync_time`), which
   * covers every note taken before it was sent.
   */
  private sync() {
    const causal = this.causal!
    if (causal.isSyncing || causal.isUnsupported) {
      return
    }
    causal.isSyncing = true
    const sentAt = causal.seq
    this.stats.syncs++
    this.binding.syncTime!(this.clientID).then(
      (text) => {
        causal.isSyncing = false
        if (text === '') {
          causal.isUnsupported = true
          return
        }
        if (text.charCodeAt(0) === 33 /* ! */) {
          return
        }
        const time = BigInt(text)
        for (const [name, seq] of causal.unsynced) {
          if (seq <= sentAt) {
            causal.unsynced.delete(name)
            if (!((causal.fences.get(name) ?? -1n) >= time)) {
              causal.fences.set(name, time)
            }
          }
        }
      },
      () => {
        causal.isSyncing = false
      },
    )
  }

  private unwatchNodeClient() {
    const watch = this.nodeWatch
    this.nodeWatch = undefined
    for (const [event, listener] of watch?.listeners ?? []) {
      watch!.client.off(event, listener)
    }
  }

  /**
   * Serves only with Redis up (publisher ready, subscription confirmed, epoch polled within the
   * lease) and mongoose watched; turning on or off empties the cache. When only the lease ran out
   * (no epoch read for `leaseMs`, e.g. an event-loop stall, with every connection up) the cache
   * stops serving but keeps its entries: the next epoch read revalidates them (`revalidate`), and
   * a lost connection meanwhile empties it.
   */
  private update() {
    const isConnected =
      !this.isClosed &&
      this.isNodeWatched &&
      (this.isLocal || (this.isPublisherReady && this.isSubscribed))
    const isActive =
      isConnected &&
      (this.isLocal || performance.now() - this.lastPollAt <= readCacheTuning.leaseMs)
    if (this.isLapsed) {
      if (!isConnected) {
        this.isLapsed = false
        this.clear()
      }
      return
    }
    if (isActive === this.isActive) {
      return
    }
    if (!isActive && isConnected) {
      this.isActive = false
      this.isLapsed = true
      this.stats.lapses++
      return
    }
    this.clear()
    this.isActive = isActive
    if (isActive && this.lastWrites) {
      // writes made while the cache was off are unknown
      this.lastWrites.set(ALL, performance.now())
      this.noteUnsynced([ALL])
    }
  }

  /**
   * Starts recording what a request reads for its response (the response cache); `undefined`
   * while the cache does not serve. Ended by `setResponse` or `endResponse`.
   */
  beginResponse(): object | undefined {
    this.takeWrites()
    if (!this.isServing()) {
      this.update()
      if (!this.isServing()) {
        return undefined
      }
    }
    const recording: ResponseRecording = {
      epoch: this.epoch,
      gens: new Map(),
      isAll: false,
      isTransaction: false,
      isUnfenced: false,
      localWrites: this.localWrites,
      startedAt: performance.now(),
      writeSeq: this.writeSeq,
    }
    this.recordings.add(recording)
    return recording
  }

  /** Flushes the pending writes (waiting up to `closeMs` for Redis), then disconnects. */
  async close() {
    caches.delete(this)
    if (caches.size === 0) {
      this.binding.trackWrites!(false)
      setAfterSettle(undefined)
    } else {
      this.takeWrites()
    }
    clearInterval(this.poller)
    clearInterval(this.heartbeat)
    this.unwatchNodeClient()
    this.isClosed = true
    this.update()
    const end = performance.now() + readCacheTuning.closeMs
    while ((this.pending.size > 0 || this.isFlushing) && performance.now() < end) {
      if (!this.isFlushing) {
        void this.flush()
      }
      await delay(10)
    }
    this.nodeRequests.clear()
    this.nodeTxns.clear()
    const { publisher, subscriber } = this
    this.publisher = this.subscriber = undefined
    for (const client of [publisher, subscriber]) {
      client?.removeAllListeners?.()
      client?.on?.('error', () => {})
      client?.disconnect?.()
    }
  }

  /** Stops recording a request's reads (its response is not kept). */
  endResponse(recording: object) {
    this.recordings.delete(recording as ResponseRecording)
  }

  /**
   * The response kept under `key`, if the cache serves and nothing its request read changed since
   * (and its credential has not expired).
   */
  getResponse(key: string): CachedResponse | undefined {
    this.takeWrites()
    if (!this.isServing()) {
      this.update()
      if (!this.isServing()) {
        return undefined
      }
    }
    const entry = this.responses.get(key)
    if (entry === undefined) {
      this.responseStats.misses++
      return undefined
    }
    if (
      entry.epoch !== this.epoch ||
      (entry.isAll
        ? entry.writeSeq !== this.writeSeq
        : !entry.names.every((name, i) => this.gen(name) === entry.gens[i])) ||
      (entry.value.expiresAt !== undefined && wallNow() >= entry.value.expiresAt)
    ) {
      this.removeResponse(key, entry)
      this.responseStats.misses++
      return undefined
    }
    // most recently used last
    this.responses.delete(key)
    this.responses.set(key, entry)
    this.responseStats.hits++
    return entry.value
  }

  /**
   * Whether the read `key` would be served from the cache now (a filled entry none of whose
   * collections changed since).
   */
  has(key: string) {
    this.takeWrites()
    const entry = this.entries.get(key)
    return (
      entry !== undefined &&
      this.isServing() &&
      entry.epoch === this.epoch &&
      entry.names.every((name, i) => this.gen(name) === entry.gens[i])
    )
  }

  /** Whether none of the stamp's collections changed since it was taken (speculate.ts). */
  isUnchanged(stamp: Stamp) {
    this.takeWrites()
    return (
      this.isServing() &&
      stamp.epoch === this.epoch &&
      stamp.names.every((name, i) => this.gen(name) === stamp.gens[i])
    )
  }

  /**
   * A read of `names` (`null`: unknown collections) issued now, by any request: recorded for every
   * response being produced. `isFenced`: it ran with the causal fill fence (or the primary).
   */
  noteRead(names: null | readonly string[], isTransaction: boolean, isFenced = false) {
    for (const recording of this.recordings) {
      if (isTransaction) {
        recording.isTransaction = true
      }
      if (!isFenced) {
        recording.isUnfenced = true
      }
      if (names === null) {
        recording.isAll = true
        continue
      }
      for (const name of names) {
        if (!recording.gens.has(name)) {
          recording.gens.set(name, this.gen(name))
        }
      }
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
    /** sends the read; `after`: its causal fence (packed, causal.rs) */
    call: (after?: bigint) => Promise<T>,
    /** `readKey(method, plan, args)`, when the caller has it */
    key?: string,
  ): Promise<T> {
    this.takeWrites()
    if (!this.isServing()) {
      this.update()
    }
    if (
      !this.isServing() ||
      collections === null ||
      this.maxBytes === 0 ||
      collections.some((name) => uncachedCollections.has(name))
    ) {
      if (this.recordings.size > 0) {
        this.noteRead(collections, false, this.lastWrites === undefined)
      }
      this.stats.bypassed++
      return call()
    }
    key ??= readKey(method, plan, args)
    const entry = this.entries.get(key)
    if (entry !== undefined) {
      if (
        entry.epoch === this.epoch &&
        entry.names.every((name, i) => this.gen(name) === entry.gens[i])
      ) {
        if (this.recordings.size > 0) {
          // (an entry is filled only from a fenced read)
          this.noteRead(collections, false, true)
        }
        // most recently used last
        this.entries.delete(key)
        this.entries.set(key, entry)
        this.stats.hits++
        return this.binding.settle!({ value: own(entry.value) }) as Promise<T>
      }
      this.remove(key, entry)
    }
    this.stats.misses++
    const epoch = this.epoch
    const names = [...collections]
    const gens = names.map((name) => this.gen(name))
    const startedAt = this.lastWrites ? performance.now() : 0
    // the causal fill fence (`null`: unsynced, no fill), else the time rule
    const fence = this.causal && !this.causal.isUnsupported ? this.fenceOf(names) : undefined
    if (this.recordings.size > 0) {
      this.noteRead(
        collections,
        false,
        this.lastWrites === undefined || (fence !== undefined && fence !== null),
      )
    }
    const promise = fence === undefined || fence === null ? call() : call(fence)
    promise.then(
      (value) => {
        this.takeWrites()
        if (
          !this.isServing() ||
          epoch !== this.epoch ||
          isBail(value) ||
          names.some((name, i) => this.gen(name) !== gens[i])
        ) {
          this.stats.dropped++
          return
        }
        if (fence === null) {
          this.stats.unsynced++
          this.stats.dropped++
          return
        }
        if (
          fence === undefined &&
          this.lastWrites !== undefined &&
          this.isLagging(names, startedAt)
        ) {
          this.stats.lagged++
          this.stats.dropped++
          return
        }
        const cached = own(value)
        this.fill(key, {
          bytes: valueBytes(cached) + key.length,
          epoch,
          gens,
          names,
          value: cached,
        })
      },
      () => {},
    )
    return promise
  }

  /** Responses / bytes held (tests). */
  responseSize() {
    return { bytes: this.responseBytes, entries: this.responses.size }
  }

  /**
   * Keeps `response` under `key` when the recorded request's reads are still current: the cache
   * served throughout, none of the collections read changed since they were read (any write, for a
   * read of unknown collections), no read ran in a transaction, this process wrote nothing while
   * the request ran, and (reads from secondaries) every read ran with the causal fill fence, or
   * no write to them is recent (the time rule).
   */
  setResponse(key: string, recording: object, response: CachedResponse) {
    const rec = recording as ResponseRecording
    this.recordings.delete(rec)
    this.takeWrites()
    const names = [...rec.gens.keys()]
    const gens = [...rec.gens.values()]
    const bytes =
      response.body.byteLength +
      (response.shared?.byteLength ?? 0) +
      key.length +
      response.statusText.length +
      response.headers.reduce((sum, [name, value]) => sum + name.length + value.length, 0)
    if (
      !this.isServing() ||
      rec.epoch !== this.epoch ||
      rec.isTransaction ||
      rec.localWrites !== this.localWrites ||
      (rec.isAll
        ? rec.writeSeq !== this.writeSeq
        : names.some((name, i) => this.gen(name) !== gens[i])) ||
      (this.lastWrites !== undefined &&
        (rec.isUnfenced || !this.causal || this.causal.isUnsupported) &&
        this.isLagging(rec.isAll ? [...this.lastWrites.keys()] : names, rec.startedAt)) ||
      bytes > this.responseMaxBytes / 4
    ) {
      this.responseStats.dropped++
      return
    }
    const previous = this.responses.get(key)
    if (previous) {
      this.removeResponse(key, previous)
    }
    this.responses.set(key, {
      bytes,
      epoch: rec.epoch,
      gens,
      isAll: rec.isAll,
      names,
      value: response,
      writeSeq: rec.writeSeq,
    })
    this.responseBytes += bytes
    this.responseStats.fills++
    if (rec.isAll) {
      this.responseStats.unknownReads++
    }
    for (const [oldest, old] of this.responses) {
      if (this.responseBytes <= this.responseMaxBytes) {
        break
      }
      this.removeResponse(oldest, old)
      this.responseStats.evicted++
    }
  }

  /** Entries / bytes held (tests). */
  size() {
    return { bytes: this.bytes, entries: this.entries.size }
  }

  /**
   * The write generations of `names` now, for `isUnchanged` (speculate.ts); `undefined` while
   * writes cannot be told (not watching mongoose, Redis down: the cache is not serving).
   */
  stamp(names: readonly string[]): Stamp | undefined {
    this.takeWrites()
    if (!this.isServing()) {
      this.update()
      if (!this.isServing()) {
        return undefined
      }
    }
    return { epoch: this.epoch, gens: names.map((name) => this.gen(name)), names }
  }

  /** Connects the Redis publisher and subscriber (the cache turns on once both are up). */
  start(redis: ReadCacheOptions['redis']) {
    const options = {
      // a command while disconnected fails at once (never queued, never stale)
      enableOfflineQueue: false,
      keepAlive: 1_000,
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
      this.poll()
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
            this.poll()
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
    this.poller = setInterval(() => this.poll(), readCacheTuning.pollMs)
    this.poller.unref?.()
    // a subscriber whose connection died silently answers no ping: reconnect it
    this.heartbeat = setInterval(() => {
      if (!this.isSubscribed) {
        return
      }
      let isAnswered = false
      subscriber.ping().then(
        () => {
          isAnswered = true
        },
        () => {},
      )
      void delay(readCacheTuning.heartbeatMs).then(() => {
        if (!isAnswered && this.subscriber === subscriber && this.isSubscribed) {
          this.isSubscribed = false
          this.update()
          subscriber.disconnect(true)
        }
      })
    }, readCacheTuning.heartbeatMs)
    this.heartbeat.unref?.()
  }

  /** Takes the Rust client's notes (written.rs): bumps and publishes them. */
  takeWrites() {
    const notes = this.binding.takeWrites!(this.clientID)
    if (notes == null) {
      return
    }
    const names: string[] = notes === ALL ? [ALL] : JSON.parse(notes)
    this.localWrites++
    this.bump(names)
    this.publish(names)
  }

  /**
   * Watches the writes of mongoose's client (its command monitoring), replacing the client watched
   * before (a reconnect). A client without `monitorCommands` (a connection the adapter did not
   * open) keeps the cache off.
   */
  watchNodeClient(client: Any) {
    if (!client || this.nodeWatch?.client === client || this.isClosed) {
      return
    }
    this.unwatchNodeClient()
    if (client.options?.monitorCommands !== true) {
      this.isNodeWatched = false
      this.update()
      return
    }
    const listeners: [string, (event: Any) => void][] = [
      ['commandStarted', (event) => this.onCommandStarted(event)],
      ['commandSucceeded', (event) => this.onCommandEnded(event)],
      ['commandFailed', (event) => this.onCommandEnded(event)],
    ]
    for (const [event, listener] of listeners) {
      client.on(event, listener)
    }
    this.nodeWatch = { client, listeners }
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

/**
 * The key under which the engine hands the adapter's `connect` the read cache's watcher of the
 * mongoose client (db-mongodb connect.ts calls it as soon as the connection is open).
 */
export const readCacheWatcherKey = Symbol.for('payload.mongo.readCacheWatcher')

/**
 * The key under which the adapter carries its response cache store (`begin` / `end` / `get` /
 * `set`), read by Payload's `handleEndpoints` (packages/payload/src/utilities/responseCache.ts).
 */
export const responseCacheKey = Symbol.for('payload.responseCache')

/** The collections a lane read touches: its own and its pipeline's (`null`: not cacheable). */
export const readCollections = (args: Record<string, unknown>): null | string[] => {
  const collection = args.collection as string
  if (args.pipeline === undefined) {
    return [collection]
  }
  const names = new Set([collection])
  return pipelineCollections(args.pipeline, names) ? [...names] : null
}
