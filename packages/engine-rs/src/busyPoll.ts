import { availableParallelism } from 'node:os'
import { setImmediate } from 'node:timers'

/**
 * Busy polling of the event loop while the engine's off-thread work is pending.
 *
 * A MongoDB call of the Rust engine runs on the driver runtime's threads and settles its promise
 * by waking the JS thread (a threadsafe-function call). While it waits, the JS thread blocks in
 * the event loop's poll, and an idle core drops into a deep idle state whose exit latency (about 1
 * ms for C3 on the measured machine) is longer than the database round trip it waited for. Upstream
 * waits for its socket on the JS thread itself and pays that wake-up far less often.
 *
 * While at least one wrapped call is pending, `setImmediate` keeps the loop polling without
 * blocking (the poll phase then waits 0 ms), for at most `PAYLOAD_RS_BUSY_POLL_US` microseconds
 * after the latest call started (default 2000; `0` turns it off). Nothing else changes: the
 * immediates run no user code, and the promises are returned as the addon made them. Only on
 * machines with at least 4 cores: on fewer, the polling thread would take CPU time from the
 * threads doing the work it waits for.
 */
const budget = BigInt(
  Math.max(0, Math.round(Number(process.env.PAYLOAD_RS_BUSY_POLL_US ?? 2000) || 0)) * 1000,
)

const isEnabled = budget > 0n && availableParallelism() >= 4

/** captured at load: a suite faking `process.hrtime` must not stop the budget */
const { hrtime } = process

let pending = 0
let isPolling = false
let lastStart = 0n

const poll = () => {
  if (pending > 0 && hrtime.bigint() - lastStart < budget) {
    setImmediate(poll)
  } else {
    isPolling = false
  }
}

/**
 * Runs after each polled call settles, ahead of its caller's continuation (the read cache takes
 * the Rust client's write notes there: mongo-driver/readCache.ts); unset without a read cache.
 */
let afterSettle: (() => void) | undefined

export const setAfterSettle = (hook: (() => void) | undefined) => {
  afterSettle = hook
}

const settle = () => {
  pending--
  afterSettle?.()
}

const settled = () => {
  afterSettle?.()
}

/** `promise` (returned as is), with the event loop polled while it is pending. */
export const busyPoll = <Result>(promise: Promise<Result>) => {
  if (!isEnabled) {
    if (afterSettle) {
      void promise.then(settled, settled)
    }
    return promise
  }
  pending++
  lastStart = hrtime.bigint()
  if (!isPolling) {
    isPolling = true
    setImmediate(poll)
  }
  void promise.then(settle, settle)
  return promise
}

/** `fn`, with the event loop polled while the promises it returns are pending. */
export const busyPolled =
  <Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>) =>
  (...args: Args) =>
    busyPoll(fn(...args))
