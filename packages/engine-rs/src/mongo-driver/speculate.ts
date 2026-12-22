/**
 * Speculative reads of the driver lane (opt-in: the mongo adapter's `speculativeReads`, or
 * `PAYLOAD_MONGO_SPECULATIVE_READS=true`; MongoDB docs "Speculative reads").
 *
 * The lane reads of a REST API `GET` request are recorded under its signature: the path and query
 * string, and a hash of its credentials (the `Authorization` header and the auth cookie,
 * which decide the auth strategy's read and the access constraints of every later read). A read is
 * recorded as its exact command: read method, transform plan, argument bytes. The next request with
 * that signature sends the recorded commands early on the Rust client, starting at its own first
 * lane read (the auth strategy's): up to `width` at a time, the next one as soon as an earlier one
 * lands, in the recorded order, while the request's JS (access, hooks, population) runs as it
 * always does. Nothing of the app runs early: only the recorded bytes are sent.
 *
 * A lane read of the request uses an early result only when its command is byte-equal to the early
 * one and none of the collections the read touches changed since the early read was sent: the read
 * cache's write generations (readCache.ts: every write of this process through mongoose and the
 * Rust client, and with `readCache` other processes' writes through Redis). Otherwise (another
 * command, a write, an early read that failed or bailed) it runs the read as without speculation;
 * an early read's error never reaches the request. Reads in a transaction never get here (lane.ts
 * `driverRead`).
 *
 * A used result settles like a lane read: one still in flight resolves its caller in its own settle
 * (a settle port callback scope), one that already landed is handed out through the settle port
 * (`mongoDriverSettle`, like a read cache hit), so a read never completes in the macrotask that
 * issued it. With `readCache`, an early read goes through the cache like the real one (it fills
 * it), and a command the cache would serve is not sent early.
 *
 * Bounded: `maxSignatures` signatures and `maxRecordedBytes` of recorded commands (least recently
 * used dropped first), `maxCommands` per request, `width` early reads in flight per request and
 * `maxInFlight` in the process (the rest of the client's pool stays with real reads), and
 * `maxHeldBytes` of landed, not yet used results per request. A signature whose last speculation
 * used less than half of its early reads skips the next 1, 2, 4 ... 64 requests' speculation.
 */
import { hash } from 'node:crypto'

import { parseCookies } from '../../../payload/src/utilities/parseCookies.js'
import { busyPoll } from '../busyPoll.js'
import { type DriverBinding } from './binding.js'
import {
  isBail,
  type ReadCache,
  readKey,
  type ReadMethod,
  type Stamp,
  uncachedCollections,
} from './readCache.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- requests are untyped here */
type Any = any

type Value = string | Uint8Array

/** Limits (mutable for tests and experiments). */
export const speculationTuning = {
  /** recorded command bytes per command (a larger command is not recorded) */
  maxCommandBytes: 64 * 1024,
  /** recorded commands per request */
  maxCommands: 512,
  /** landed, not yet used early results per request (bytes) */
  maxHeldBytes: 32 * 1024 * 1024,
  /** early reads in flight in the process */
  maxInFlight: 8,
  /** recorded bytes (keys and commands) of every signature */
  maxRecordedBytes: 16 * 1024 * 1024,
  maxSignatures: 1024,
  /** early reads in flight per request */
  width: 4,
}

/** Counters (tests, the engine stats file's `driverLane.speculation`). */
export const speculationStats = {
  /** early reads not sent: the read cache serves the command */
  cached: 0,
  /** early results not used: a write since, a bail, an error */
  discarded: 0,
  /** early reads sent */
  fired: 0,
  /** requests that sent early reads */
  requests: 0,
  /** requests whose speculation was skipped (backoff) */
  skipped: 0,
  /** real reads with no recorded command left to match */
  unpredicted: 0,
  /** real reads served by an early result */
  used: 0,
}

type Command = {
  bytes: Uint8Array
  collections: readonly string[]
  key: string
  method: ReadMethod
  plan: number
}

type Recording = { bytes: number; commands: Command[]; isRetired: boolean }

/** How a request's speculation went (scored when the next request of its signature starts). */
type Score = { fired: number; isScored: boolean; used: number }

type Signature = {
  backoff: number
  /** the latest request that sent early reads */
  last?: Score
  penalty: number
  recording: Recording
}

type Early = {
  bytes: number
  isTaken: boolean
  promise: Promise<Value>
  stamp: Stamp
  status: 'failed' | 'landed' | 'pending'
  value?: Value
}

type RequestState = {
  early: Map<string, Early[]>
  heldBytes: number
  inFlight: number
  isStopped: boolean
  next: number
  plan: Command[]
  planLength: number
  recording: Recording
  score: Score
  /** plan indexes a real read took before they were sent */
  taken: Uint8Array
  unfired: Map<string, number[]>
  unpredicted: number
}

/** `GET` requests of the REST API: `path?query credentials`, else `null`. */
const signatureOf = (req: Any): null | string => {
  if (req?.method !== 'GET' || req.payloadAPI !== 'REST' || typeof req.pathname !== 'string') {
    return null
  }
  const headers = req.headers
  const authorization = headers?.get?.('authorization') ?? ''
  const token = headers?.get?.('cookie')
    ? (parseCookies(headers).get(`${req.payload?.config?.cookiePrefix ?? 'payload'}-token`) ?? '')
    : ''
  const credentials =
    authorization || token ? hash('sha256', `${authorization}\n${token}`, 'base64') : ''
  return `${req.pathname}${req.search ?? ''}\n${credentials}`
}

const valueBytes = (value: Value) => (typeof value === 'string' ? value.length : value.byteLength)

/** The early reads of one driver client (its lane's `speculation`). */
export class Speculation {
  private inFlight = 0
  private recordedBytes = 0
  private readonly requests = new WeakMap<object, null | RequestState>()
  private readonly signatures = new Map<string, Signature>()
  /** requests waiting for the process-wide limits */
  private readonly waiting = new Set<RequestState>()

  constructor(
    private readonly binding: DriverBinding,
    private readonly clientID: number,
    /** the write generations (the read cache, or a tracking-only one) */
    private readonly fence: ReadCache,
    private readonly cache: ReadCache | undefined,
  ) {}

  private call(command: Command): Promise<Value> {
    const send = (): Promise<Value> =>
      command.method === 'count' || command.method === 'aggregateRaw'
        ? this.binding[command.method as 'count'](this.clientID, command.bytes)
        : this.binding[command.method as 'paginate'](this.clientID, command.plan, command.bytes)
    return this.cache
      ? this.cache.read(command.method, command.plan, command.bytes, command.collections, send)
      : send()
  }

  private discard<T>(read: () => Promise<T>) {
    speculationStats.discarded++
    return read()
  }

  private evict() {
    for (const [key, signature] of this.signatures) {
      if (
        this.recordedBytes <= speculationTuning.maxRecordedBytes &&
        this.signatures.size <= speculationTuning.maxSignatures
      ) {
        return
      }
      this.signatures.delete(key)
      this.retire(signature.recording)
    }
  }

  private isUsable(state: RequestState, early: Early, value: Value) {
    if (isBail(value) || !this.fence.isUnchanged(early.stamp)) {
      return false
    }
    state.score.used++
    speculationStats.used++
    return true
  }

  private land(state: RequestState, early: Early, value: undefined | Value) {
    state.inFlight--
    this.inFlight--
    if (value === undefined || isBail(value)) {
      early.status = 'failed'
    } else {
      early.status = 'landed'
      if (!early.isTaken) {
        early.value = value
        early.bytes = valueBytes(value)
        state.heldBytes += early.bytes
      }
    }
    this.pump(state)
    for (const waiting of this.waiting) {
      if (this.inFlight >= speculationTuning.maxInFlight) {
        break
      }
      this.waiting.delete(waiting)
      this.pump(waiting)
    }
  }

  /** Sends the plan's next commands, as far as the limits allow. */
  private pump(state: RequestState) {
    while (!state.isStopped && state.next < state.planLength) {
      if (
        state.inFlight >= speculationTuning.width ||
        state.heldBytes >= speculationTuning.maxHeldBytes
      ) {
        // resumed when one of its early reads lands / is used
        return
      }
      if (this.inFlight >= speculationTuning.maxInFlight) {
        this.waiting.add(state)
        return
      }
      const index = state.next++
      if (state.taken[index]) {
        continue
      }
      const command = state.plan[index]!
      const unfired = state.unfired.get(command.key)!
      unfired.splice(unfired.indexOf(index), 1)
      if (this.cache?.has(command.key)) {
        speculationStats.cached++
        continue
      }
      const stamp = this.fence.stamp(command.collections)
      if (stamp === undefined) {
        state.isStopped = true
        return
      }
      let promise: Promise<Value>
      try {
        promise = this.call(command)
      } catch {
        state.isStopped = true
        return
      }
      const early: Early = { bytes: 0, isTaken: false, promise, stamp, status: 'pending' }
      let list = state.early.get(command.key)
      if (list === undefined) {
        list = []
        state.early.set(command.key, list)
      }
      list.push(early)
      state.inFlight++
      this.inFlight++
      state.score.fired++
      speculationStats.fired++
      promise.then(
        (value) => this.land(state, early, value),
        () => this.land(state, early, undefined),
      )
    }
    this.waiting.delete(state)
  }

  private record(
    state: RequestState,
    key: string,
    method: ReadMethod,
    plan: number,
    bytes: Uint8Array,
    collections: readonly string[],
  ) {
    const recording = state.recording
    if (
      recording.isRetired ||
      recording.commands.length >= speculationTuning.maxCommands ||
      bytes.byteLength > speculationTuning.maxCommandBytes ||
      collections.some((name) => uncachedCollections.has(name))
    ) {
      return
    }
    recording.commands.push({ bytes: new Uint8Array(bytes), collections, key, method, plan })
    const size = key.length + bytes.byteLength
    recording.bytes += size
    this.recordedBytes += size
    if (this.recordedBytes > speculationTuning.maxRecordedBytes) {
      this.evict()
    }
  }

  /** Stops counting a recording (replaced or evicted); requests may still read it. */
  private retire(recording: Recording) {
    if (!recording.isRetired) {
      recording.isRetired = true
      this.recordedBytes -= recording.bytes
    }
  }

  /** The request's speculation state, created (and its early reads started) at its first read. */
  private stateOf(req: object): null | RequestState {
    const existing = this.requests.get(req)
    if (existing !== undefined) {
      return existing
    }
    const key = signatureOf(req)
    if (key === null) {
      this.requests.set(req, null)
      return null
    }
    const recording: Recording = { bytes: 0, commands: [], isRetired: false }
    let signature = this.signatures.get(key)
    let plan: Command[] = []
    if (signature === undefined) {
      signature = { backoff: 0, penalty: 0, recording }
    } else {
      // most recently used last
      this.signatures.delete(key)
      const last = signature.last
      if (last !== undefined && !last.isScored) {
        last.isScored = true
        if (last.used * 2 < last.fired) {
          signature.penalty = Math.min(signature.penalty + 1, 6)
          signature.backoff = 2 ** (signature.penalty - 1)
        } else {
          signature.penalty = 0
        }
      }
      if (signature.backoff > 0) {
        signature.backoff--
        speculationStats.skipped++
      } else {
        plan = signature.recording.commands
      }
      this.retire(signature.recording)
      signature.recording = recording
    }
    this.signatures.set(key, signature)
    this.evict()
    const unfired = new Map<string, number[]>()
    const planLength = plan.length
    for (let index = 0; index < planLength; index++) {
      const commandKey = plan[index]!.key
      const indexes = unfired.get(commandKey)
      if (indexes === undefined) {
        unfired.set(commandKey, [index])
      } else {
        indexes.push(index)
      }
    }
    const state: RequestState = {
      early: new Map(),
      heldBytes: 0,
      inFlight: 0,
      isStopped: false,
      next: 0,
      plan,
      planLength,
      recording,
      score: { fired: 0, isScored: false, used: 0 },
      taken: new Uint8Array(planLength),
      unfired,
      unpredicted: 0,
    }
    if (planLength > 0) {
      signature.last = state.score
      speculationStats.requests++
    }
    this.requests.set(req, state)
    return state
  }

  /**
   * The lane read `method` of `req` (outside any transaction): an early result of the same command
   * when one is usable, else `read()` (the read as without speculation).
   */
  read<T extends Value>(
    req: object,
    method: ReadMethod,
    plan: number,
    bytes: Uint8Array,
    collections: null | readonly string[],
    read: () => Promise<T>,
  ): Promise<T> {
    const state = collections === null ? null : this.stateOf(req)
    if (state === null) {
      return read()
    }
    const key = readKey(method, plan, bytes)
    this.record(state, key, method, plan, bytes, collections!)
    const early = state.early.get(key)?.shift()
    if (early === undefined) {
      const index = state.unfired.get(key)?.shift()
      if (index === undefined) {
        if (state.planLength > 0) {
          speculationStats.unpredicted++
        }
        if (state.planLength > 0 && ++state.unpredicted >= 2) {
          // the request went its own way: send nothing more
          state.isStopped = true
          this.waiting.delete(state)
        }
      } else {
        state.taken[index] = 1
      }
      const result = read()
      // the request's first read starts its early reads (alongside this one, sent first)
      this.pump(state)
      return result
    }
    if (early.status === 'pending') {
      early.isTaken = true
      return busyPoll(
        early.promise.then(
          (value) => (this.isUsable(state, early, value) ? (value as T) : this.discard(read)),
          () => this.discard(read),
        ),
      )
    }
    state.heldBytes -= early.bytes
    const value = early.value
    early.value = undefined
    this.pump(state)
    return value !== undefined && this.isUsable(state, early, value)
      ? (this.binding.settle!({ value }) as Promise<T>)
      : this.discard(read)
  }

  /** Signatures / recorded bytes held (tests). */
  size() {
    return { bytes: this.recordedBytes, signatures: this.signatures.size }
  }
}

/** Whether `adapter` speculates (its `speculativeReads`), if the binding can. */
export const speculativeReadsOf = (adapter: Any, binding: DriverBinding) =>
  adapter.speculativeReads === true &&
  Boolean(binding.settle && binding.takeWrites && binding.trackWrites)
