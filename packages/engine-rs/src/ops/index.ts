/**
 * Rust ports of the collection read operations (crates/payload-core-ops, exported by the main
 * addon as `coreOpsBinding()`), as drop-ins with the upstream signatures of
 * `packages/payload/src/collections/operations/*.ts`. Payload's operation modules load this file
 * (dynamic import) when the Rust core engine is selected (`PAYLOAD_ENGINE=rs`, overridable with
 * `PAYLOAD_CORE_ENGINE=rs|ts`), see RUST_OPS_DESIGN.md.
 *
 * The exports are plain functions returning the engine task's promise (not `async` wrappers),
 * so a caller awaiting them takes the same microtask ticks as awaiting the TS `async` function;
 * a failure to load the engine rejects the returned promise like a throw inside the TS function.
 *
 * - `PAYLOAD_OPS_AFTER_READ=ts`: the Rust operations call the TS `afterRead` instead of the Rust
 *   traversal (isolates the operations in differential runs).
 * - `PAYLOAD_RS_OPS_STATS_DIR=<dir>`: every process writes `<dir>/ops-<pid>.json` with the number of
 *   calls each Rust operation served (throttled, and at exit) so suite runs can prove the engine ran.
 * - `RS_OPS_MUTANT=<n>`: harness sensitivity checks only; needs an addon built with the
 *   `payload-core-ops/mutants` feature (the shipped addon rejects it at init).
 */
import { writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Access, AccessResult } from '../../../payload/src/config/types.js'

import { afterRead as tsAfterRead } from '../../../payload/src/fields/hooks/afterRead/index.js'
import { coreRuntimeAddonPath, loadCoreRuntimeAddon } from '../addon.js'
import { hookedRead } from '../fuse/hooked.js'
import { fuseCount, fusedGraphQLBytes, fuseFind, fuseFindByID } from '../fuse/index.js'
import { count, recordDiff, stats } from '../fuse/stats.js'

export { fusedOperationText } from '../fuse/index.js'

/**
 * The GraphQL byte lane's engine entry (FUSE_CONTRACT.md section 13), found by
 * @payloadcms/graphql (`utilities/byteLane.ts`) and the GraphQL route on `globalThis`: the fused
 * response body, and the lane's counters in the fused lanes' stats (`graphql:<reason>`).
 */
Reflect.set(globalThis, Symbol.for('payload.graphql.byteLane'), {
  bytes: fusedGraphQLBytes,
  diff: (entry: Record<string, unknown>) => recordDiff({ kind: 'graphql-bytes', ...entry }),
  note: (kind: 'bails' | 'hits' | 'ineligible', reason: string) =>
    count(stats[kind], `graphql:${reason}`),
})
import { getCoreQueryBinding } from '../query/index.js'
import { getCoreRuntime } from '../runtime/index.js'
import { createOpsHost } from './host.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- drop-ins keep the upstream generics */
type Any = any

export type CoreOpsBinding = {
  /** Host-helper contract version (crates/payload-core-ops/src/binding.rs `API_VERSION`), checked
   * at load against `CORE_OPS_API_VERSION`. */
  apiVersion?: number
  /** `afterBeforeOperation`: continue after the `beforeOperation` hooks (the hooked read lane ran them) */
  count: (args: unknown, afterBeforeOperation?: boolean) => Promise<unknown>
  countVersions: (args: unknown) => Promise<unknown>
  docAccess: (args: unknown) => Promise<unknown>
  executeAccess: (args: unknown, access?: Access) => Promise<AccessResult>
  find: (args: unknown, afterBeforeOperation?: boolean) => Promise<unknown>
  findByID: (args: unknown, afterBeforeOperation?: boolean) => Promise<unknown>
  findDistinct: (args: unknown) => Promise<unknown>
  findVersionByID: (args: unknown) => Promise<unknown>
  findVersions: (args: unknown) => Promise<unknown>
  init: (host: Record<string, unknown>) => void
  sanitizeSortQuery: (args: unknown) => unknown
}

type OperationName = Exclude<keyof CoreOpsBinding, 'apiVersion' | 'init' | 'sanitizeSortQuery'>

let binding: CoreOpsBinding | undefined

/** The binding contract this host implements (crates/payload-core-ops/src/binding.rs `API_VERSION`). */
const CORE_OPS_API_VERSION = 4

export const getCoreOps = (): CoreOpsBinding => {
  if (binding) {
    return binding
  }
  getCoreRuntime()
  // The operations call the live query port (crates/payload-core-query) directly: its host must
  // be installed on the same addon instance.
  getCoreQueryBinding()
  // Same resolution as `getCoreRuntime()`: all bindings must come from one addon instance.
  const addonPath = coreRuntimeAddonPath()
  const addon = loadCoreRuntimeAddon() as { coreOpsBinding?: () => CoreOpsBinding }
  if (typeof addon.coreOpsBinding !== 'function') {
    throw new Error(`The engine addon at ${addonPath} has no coreOpsBinding export`)
  }
  const created = addon.coreOpsBinding()
  if (created.apiVersion !== CORE_OPS_API_VERSION) {
    throw new Error(
      `The engine addon at ${addonPath} has core ops API version ${created.apiVersion}, expected ${CORE_OPS_API_VERSION}; rebuild it`,
    )
  }
  created.init({
    ...createOpsHost(
      process.env.PAYLOAD_OPS_AFTER_READ === 'ts' ? (tsAfterRead as Any) : undefined,
      getCoreRuntime().afterRead,
    ),
    ...(process.env.RS_OPS_MUTANT ? { mutant: Number(process.env.RS_OPS_MUTANT) } : {}),
  })
  binding = created
  return created
}

// ------------------------------------------------------------------------------------------
// stats

const statsDir = process.env.PAYLOAD_RS_OPS_STATS_DIR
const calls: Partial<Record<OperationName, number>> = {}
let deferredCalls = 0
let lastStatsWrite = 0

const writeStats = () => {
  writeFileSync(
    path.join(statsDir!, `ops-${process.pid}.json`),
    JSON.stringify({ calls, deferredCalls }),
  )
}

// Written synchronously (throttled, plus once more at exit): timers could be faked by the suite.
const recordCall = (name: OperationName) => {
  calls[name] = (calls[name] ?? 0) + 1
  if (!statsDir) {
    return
  }
  if (lastStatsWrite === 0) {
    process.once('exit', writeStats)
  }
  const now = performance.now()
  if (now - lastStatsWrite > 250) {
    lastStatsWrite = now
    writeStats()
  }
}

/** Calls served by the Rust operations in this process (harness guards). */
export const getOpsCallCount = (): number =>
  Object.values(calls).reduce((sum, n) => sum + (n ?? 0), 0)

/**
 * Called by payload's dispatch when an operation ran before this module finished loading (the call
 * then waits for the load, which adds microtask ticks upstream does not have).
 */
export const recordDeferredCall = (): void => {
  deferredCalls++
}

const operation =
  (name: OperationName) =>
  (args: Any): Promise<Any> => {
    let ops: CoreOpsBinding
    try {
      ops = getCoreOps()
    } catch (error) {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the caught value, unchanged
      return Promise.reject(error)
    }
    recordCall(name)
    return ops[name](args) as Promise<Any>
  }

/**
 * A read operation that first tries its fused lane (`../fuse`, FUSE_CONTRACT.md), then the hooked
 * read lane (`../fuse/hooked.ts`, FUSE_CONTRACT.md section 11): each returns the result's promise, or `undefined`
 * when the call runs on the exact lane (the Rust operation).
 */
const fusedOperation =
  (name: 'count' | 'find' | 'findByID', fuse: typeof fuseFind) =>
  (args: Any): Promise<Any> => {
    let ops: CoreOpsBinding
    try {
      ops = getCoreOps()
    } catch (error) {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the caught value, unchanged
      return Promise.reject(error)
    }
    const exact = () => {
      recordCall(name)
      return ops[name](args) as Promise<Any>
    }
    let fused: Promise<Any> | undefined
    try {
      fused = fuse(args, exact)
    } catch {
      // a defect of the lane's guards must not change the operation: run the exact lane
      fused = undefined
    }
    if (fused) {
      return fused
    }
    try {
      fused = hookedRead(name, args, (next) => {
        recordCall(name)
        return ops[name](next, true) as Promise<Any>
      })
    } catch {
      fused = undefined
    }
    return fused ?? exact()
  }

export const findOperation = fusedOperation('find', fuseFind)
export const findByIDOperation = fusedOperation('findByID', fuseFindByID)
export const countOperation = fusedOperation('count', fuseCount) as (
  args: Any,
) => Promise<{ totalDocs: number }>
export const countVersionsOperation = operation('countVersions') as (
  args: Any,
) => Promise<{ totalDocs: number }>
export const findDistinctOperation = operation('findDistinct')
export const findVersionsOperation = operation('findVersions')
export const findVersionByIDOperation = operation('findVersionByID')
export const docAccessOperation = operation('docAccess')
export const executeAccess = (args: Any, access?: Access): Promise<AccessResult> => {
  let ops: CoreOpsBinding
  try {
    ops = getCoreOps()
  } catch (error) {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the caught value, unchanged
    return Promise.reject(error)
  }
  recordCall('executeAccess')
  return ops.executeAccess(args, access)
}
export const sanitizeSortQuery = (args: Any): Any => getCoreOps().sanitizeSortQuery(args)
