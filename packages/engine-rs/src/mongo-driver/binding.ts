/**
 * The driver lane exports of the engine addon (crates/payload-mongo-driver/node/mod.rs), from the
 * one addon instance of the process (`loadCoreRuntimeAddon`).
 */
import { coreRuntimeAddonPath, loadCoreRuntimeAddon } from '../addon.js'
import { busyPolled } from '../busyPoll.js'

/** crates/payload-mongo-driver/node/mod.rs `API_VERSION`. */
const MONGO_DRIVER_API_VERSION = 2

/**
 * The reads take an optional last argument `after`: the read cache's causal fill fence
 * (readCache.ts; crates/payload-mongo-driver causal.rs), ignored by an addon without it.
 */
export type DriverBinding = {
  aggregate: (client: number, plan: number, args: Uint8Array, after?: bigint) => Promise<string>
  /** findDistinct's `Model.aggregate`: the documents as the BSON document `{ docs }` (rejects on a bail). */
  aggregateRaw: (client: number, args: Uint8Array, after?: bigint) => Promise<Uint8Array>
  close: (client: number) => Promise<void>
  command: (client: number, database: null | string, command: Uint8Array) => Promise<Uint8Array>
  connect: (url: string, specJson: string) => Promise<string>
  count: (client: number, args: Uint8Array, after?: bigint) => Promise<string>
  findOne: (client: number, plan: number, args: Uint8Array, after?: bigint) => Promise<string>
  paginate: (client: number, plan: number, args: Uint8Array, after?: bigint) => Promise<string>
  registerPlan: (planJson: string) => number
  /**
   * A promise resolved with `holder.value`, settled on the engine's settle port like every lane
   * call (the read cache's hits: readCache.ts). Absent on an addon without it.
   */
  settle?: (holder: { value: string | Uint8Array }) => Promise<string | Uint8Array>
  stats: () => number[]
  /**
   * The read cache's sync point (causal.rs `sync_time`): the primary's operation time packed as a
   * decimal, `''` when the deployment reports none, `!<error>`. Absent on an addon without it.
   */
  syncTime?: (client: number) => Promise<string>
  /** The Rust client's write notes (written.rs): `null`, `"*"` or a JSON array of collections. */
  takeWrites?: (client: number) => null | string
  /** Turns the Rust client's write notes on / off. */
  trackWrites?: (on: boolean) => void
  /** The read transform of `raw: true` documents (concatenated BSON): JSON documents or `!reason`. */
  transform: (
    plan: number,
    docs: Uint8Array,
    isLeanWithId: boolean,
    allowAdditionalKeys: boolean,
  ) => string
  /** Rust-owned transactions (RUST_PERF_PLAN.md D4 prototype, rustTxn.ts). */
  txnBegin: (client: number) => number
  txnCommand: (txn: number, database: null | string, command: Uint8Array) => Promise<Uint8Array>
  txnEnd: (txn: number, shouldCommit: boolean) => Promise<string>
  /**
   * A write of the lane's write methods (writes.ts), outside any transaction: the result text, or
   * `!<error JSON>` (never rejects). Absent on an addon without it.
   */
  write?: (
    client: number,
    database: null | string,
    command: Uint8Array,
    plan: null | number,
    result: number,
    allowAdditionalKeys: boolean,
  ) => Promise<string>
}

type DriverAddon = {
  mongoDriverAggregate?: DriverBinding['aggregate']
  mongoDriverAggregateRaw?: DriverBinding['aggregateRaw']
  mongoDriverApiVersion?: () => number
  mongoDriverClose?: DriverBinding['close']
  mongoDriverCommand?: DriverBinding['command']
  mongoDriverConnect?: DriverBinding['connect']
  mongoDriverCount?: DriverBinding['count']
  mongoDriverFindOne?: DriverBinding['findOne']
  mongoDriverPaginate?: DriverBinding['paginate']
  mongoDriverRegisterPlan?: DriverBinding['registerPlan']
  mongoDriverSettle?: DriverBinding['settle']
  mongoDriverStats?: DriverBinding['stats']
  mongoDriverSyncTime?: DriverBinding['syncTime']
  mongoDriverTakeWrites?: DriverBinding['takeWrites']
  mongoDriverTrackWrites?: DriverBinding['trackWrites']
  mongoDriverTransform?: DriverBinding['transform']
  mongoDriverTxnBegin?: DriverBinding['txnBegin']
  mongoDriverTxnCommand?: DriverBinding['txnCommand']
  mongoDriverTxnEnd?: DriverBinding['txnEnd']
  mongoDriverWrite?: DriverBinding['write']
}

let binding: DriverBinding | null | undefined

/** The driver binding, or `null` when the addon has none (the adapter stays on the mongoose lane). */
export const getDriverBinding = (): DriverBinding | null => {
  if (binding !== undefined) {
    return binding
  }
  const addon = loadCoreRuntimeAddon() as DriverAddon
  if (typeof addon.mongoDriverApiVersion !== 'function') {
    binding = null
    return binding
  }
  const version = addon.mongoDriverApiVersion()
  if (version !== MONGO_DRIVER_API_VERSION) {
    throw new Error(
      `The engine addon at ${coreRuntimeAddonPath()} has mongo driver API version ${version}, expected ${MONGO_DRIVER_API_VERSION}; rebuild it`,
    )
  }
  binding = {
    aggregate: busyPolled(addon.mongoDriverAggregate!),
    aggregateRaw: busyPolled(addon.mongoDriverAggregateRaw!),
    close: addon.mongoDriverClose!,
    command: busyPolled(addon.mongoDriverCommand!),
    connect: addon.mongoDriverConnect!,
    count: busyPolled(addon.mongoDriverCount!),
    findOne: busyPolled(addon.mongoDriverFindOne!),
    paginate: busyPolled(addon.mongoDriverPaginate!),
    registerPlan: addon.mongoDriverRegisterPlan!,
    settle: addon.mongoDriverSettle ? busyPolled(addon.mongoDriverSettle) : undefined,
    stats: addon.mongoDriverStats!,
    syncTime: addon.mongoDriverSyncTime ? busyPolled(addon.mongoDriverSyncTime) : undefined,
    takeWrites: addon.mongoDriverTakeWrites,
    trackWrites: addon.mongoDriverTrackWrites,
    transform: addon.mongoDriverTransform!,
    txnBegin: addon.mongoDriverTxnBegin!,
    txnCommand: busyPolled(addon.mongoDriverTxnCommand!),
    txnEnd: busyPolled(addon.mongoDriverTxnEnd!),
    write: addon.mongoDriverWrite ? busyPolled(addon.mongoDriverWrite) : undefined,
  }
  return binding
}
