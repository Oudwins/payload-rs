import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as setTimeoutReal } from 'node:timers'
import { inspect, types } from 'node:util'

import type { CompiledResult } from './native.js'
import type { AnyFunction, ArgSpec, CaptureSpec } from './snapshot.js'

import { setUserFunctionGuard } from '../../../payload/src/utilities/callUserFunction.js'
import { compileFunction, setCompileOnFirstUse } from './compileFunction.js'
import { configFunctions } from './configFunctions.js'
import { getFnIr } from './native.js'
import { isArgReadsOff, snapshot, snapshotArgs } from './snapshot.js'

/**
 * Guard mode: verification of compiled functions at their call sites. The config is not touched:
 * Payload calls access functions, hooks and validators through `callUserFunction` (payload
 * `utilities/callUserFunction.ts`, both engines' JS call sites) and the Rust core calls every JS
 * function through `js::call`; with guards installed both go through `guardCall`, which looks the
 * function up by identity. For a compiled function and the calls the policy selects
 * (`fnIrShouldVerify`) it evaluates the IR on a snapshot of the arguments taken before the call,
 * calls the real function (the authority: same `this`, arguments, result, errors, promise) and
 * compares. A mismatch de-optimises the function permanently and is logged.
 *
 * `PAYLOAD_FN_COMPILE_GUARD=all` verifies every call; `=sample` the policy default (first 32
 * calls, then 1 in 256). The policy is applied here, on the function's JS call count, so a call
 * that is not verified does not cross into the addon (`fnIrIsActive` is asked only for the calls
 * the policy selects; a de-optimisation is permanent). `PAYLOAD_FN_COMPILE_STATS=<dir>` writes `<dir>/<pid>.json`: every
 * function seen (once per function object, with all its config labels), compiled or not (and
 * why), with its counters, bail reasons and mismatches.
 *
 * With `isLazy` (payload's `init`), a config function compiles on its first use instead of at
 * install: its first guarded call, or a lane's lookup of it (`getCompiledFunction`). Either comes
 * before any compiled evaluation of it, so verification still starts at its first call; the scopes
 * it captures are read then (a later point than install, so D5's no-reassignment assumption covers
 * less time). With `PAYLOAD_FN_COMPILE_STATS` set every function compiles at install, so the
 * report lists all of them.
 */
type Tracked = {
  bailReasons: Record<string, number>
  calls: number
  compiled: boolean
  id?: number
  kind: string
  label: string
  labels: string[]
  mismatches: { args: string; compiled: string; js: string }[]
  reason?: string
}

type Guarded = {
  argKeys: (null | string[])[]
  /** What the function reads of each argument (`undefined`: all of it). */
  argReads?: ArgSpec[]
  id: number
  record: Tracked
  reqReads?: CaptureSpec[]
}

const tracked: Tracked[] = []
const trackedByFunction = new WeakMap<AnyFunction, Tracked>()
const guarded = new WeakMap<AnyFunction, Guarded>()
/** Config functions of a lazy install that have not been compiled yet. */
const pendingCompile = new WeakMap<AnyFunction, Tracked>()
const guardedConfigs = new WeakSet<object>()
let installed = false
/** `fnIrSetPolicy`'s values: verify the first `first` calls of a function, then 1 in `sampleEvery`. */
let verifyPolicy = { first: 32, sampleEvery: 256 }
let scheduleFlush: () => void = () => {}
let flushTimer: ReturnType<typeof setTimeoutReal> | undefined
let testFile: string | undefined

export const installCompileGuards = (
  config: Record<string, any>,
  { isLazy = false }: { isLazy?: boolean } = {},
): { compiled: number; total: number } => {
  if (guardedConfigs.has(config)) {
    return { compiled: 0, total: 0 }
  }
  guardedConfigs.add(config)
  testFile ??= (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__
    ?.filepath
  const fnIr = getFnIr()
  const mode = process.env.PAYLOAD_FN_COMPILE_GUARD
  verifyPolicy =
    mode === 'all' ? { first: Infinity, sampleEvery: 1 } : { first: 32, sampleEvery: 256 }
  fnIr.fnIrSetPolicy(verifyPolicy.first, verifyPolicy.sampleEvery)
  const isCompiledNow = !isLazy || Boolean(process.env.PAYLOAD_FN_COMPILE_STATS)
  let compiledCount = 0
  const entries = configFunctions(config)
  for (const entry of entries) {
    const existing = trackedByFunction.get(entry.fn)
    if (existing) {
      existing.labels.push(entry.label)
      if (isCompiledNow) {
        compilePending(entry.fn)
      }
      compiledCount += existing.compiled ? 1 : 0
      continue
    }
    const record: Tracked = {
      bailReasons: {},
      calls: 0,
      compiled: false,
      kind: entry.kind,
      label: entry.label,
      labels: [entry.label],
      mismatches: [],
    }
    tracked.push(record)
    trackedByFunction.set(entry.fn, record)
    pendingCompile.set(entry.fn, record)
    if (isCompiledNow) {
      compilePending(entry.fn)
      compiledCount += record.compiled ? 1 : 0
    }
  }
  if (!installed) {
    installed = true
    setUserFunctionGuard(guardCall)
    fnIr.fnIrSetCallGuard(guardCall)
    setCompileOnFirstUse(compilePending)
    installStatsWriter()
  }
  return { compiled: compiledCount, total: entries.length }
}

/** Compiles `fn` if it is a config function still waiting for its first use. */
const compilePending = (fn: AnyFunction): Guarded | undefined => {
  const record = pendingCompile.get(fn)
  if (!record) {
    return undefined
  }
  pendingCompile.delete(fn)
  const result = compileFunction(fn, record.label)
  record.compiled = result.ok
  if (!result.ok) {
    record.reason = result.reason
    // final (compiling is memoized per function): the Rust core calls it without this guard
    getFnIr().fnIrMarkUnguarded(fn)
    return undefined
  }
  record.id = result.id
  // the snapshot of a verified call's arguments holds what the function reads of them (as on the
  // lanes): a read of anything else bails
  const entry = {
    id: result.id,
    argKeys: result.argKeys,
    record,
    ...(isArgReadsOff ? {} : { argReads: result.argReads, reqReads: result.reqReads }),
  }
  guarded.set(fn, entry)
  return entry
}

/**
 * Whether call-site guards are installed: a fused lane may only substitute a compiled function
 * then (FN_COMPILE_CONTRACT.md section 3).
 */
export const compileGuardsInstalled = (): boolean => installed

/** Guard counters of one config function (tests): `undefined` when guards never saw it. */
export const guardStats = (fn: AnyFunction) => {
  compilePending(fn)
  const record = trackedByFunction.get(fn)
  if (!record) {
    return undefined
  }
  return {
    bailReasons: record.bailReasons,
    compiled: record.compiled,
    mismatches: record.mismatches.length,
    ...(record.id !== undefined ? getFnIr().fnIrStats(record.id) : {}),
    calls: record.calls,
  }
}

const bail = (record: Tracked, reason: string) => {
  record.bailReasons[reason] = (record.bailReasons[reason] ?? 0) + 1
}

/** `Reflect.apply(fn, thisArg, args)`, verifying `fn` when it is a guarded compiled function. */
/**
 * `fnIrDueFlags()`: one byte per function id, not 0 while `fnIrTakeVerify(id)` may return true,
 * so a call that is not due does not cross into the addon (`null`: every call asks, also with
 * `PAYLOAD_RS_FN_DUE_FLAGS=off`).
 */
let dueFlags: null | Uint8Array | undefined

const loadDueFlags = () => {
  if (process.env.PAYLOAD_RS_FN_DUE_FLAGS === 'off') {
    return null
  }
  try {
    return getFnIr().fnIrDueFlags?.() ?? null
  } catch {
    // external buffers not allowed in this runtime
    return null
  }
}

const guardCall = (fn: AnyFunction, thisArg: unknown, args: unknown[]): unknown => {
  const entry = guarded.get(fn) ?? compilePending(fn)
  if (!entry) {
    return Reflect.apply(fn, thisArg, args)
  }
  const { id, record } = entry
  const fnIr = getFnIr()
  dueFlags ??= loadDueFlags()
  const calls = ++record.calls
  scheduleFlush()
  let compiled: CompiledResult | undefined
  let snapArgs: undefined | unknown[]
  // besides the policy's calls: the call a fused lane left to this (exact) lane for verification,
  // and calls of functions halfway due on the lanes (`fnIrTakeVerify`)
  const shouldVerify =
    calls <= verifyPolicy.first ||
    (verifyPolicy.sampleEvery > 0 && calls % verifyPolicy.sampleEvery === 0) ||
    ((dueFlags === null || id >= dueFlags.length || dueFlags[id] !== 0) && fnIr.fnIrTakeVerify(id))
  if (shouldVerify && fnIr.fnIrIsActive(id)) {
    snapArgs = snapshotArgs(args, entry.argKeys, entry.reqReads, entry.argReads)
    const evaluated = fnIr.fnIrEvaluate(id, snapArgs)
    if (typeof evaluated === 'string') {
      fnIr.fnIrRecord(id, 2)
      bail(record, evaluated)
    } else {
      compiled = evaluated
    }
  }
  let result: unknown
  try {
    result = Reflect.apply(fn, thisArg, args)
  } catch (error) {
    if (compiled) {
      fnIr.fnIrRecord(id, 1)
      logMismatch(record, snapArgs!, fnIr.fnIrResultToJs(compiled), `threw ${String(error)}`)
    }
    throw error
  }
  if (compiled) {
    const c = compiled
    const compare = (jsResult: unknown) => {
      const outcome = fnIr.fnIrCompare(c, snapshot(jsResult))
      fnIr.fnIrRecord(id, outcome)
      if (outcome === 1) {
        logMismatch(record, snapArgs!, fnIr.fnIrResultToJs(c), jsResult)
      } else if (outcome === 2) {
        bail(record, 'result not comparable')
      }
    }
    if (types.isPromise(result)) {
      result.then(compare, (error) => {
        fnIr.fnIrRecord(id, 1)
        logMismatch(record, snapArgs!, fnIr.fnIrResultToJs(c), `rejected ${String(error)}`)
      })
    } else {
      compare(result)
    }
  }
  return result
}

const show = (value: unknown) => inspect(value, { breakLength: Infinity, depth: 6 })

const logMismatch = (record: Tracked, args: unknown[], compiled: unknown, js: unknown) => {
  if (record.mismatches.length < 5) {
    record.mismatches.push({
      args: show(args).slice(0, 2000),
      compiled: show(compiled),
      js: show(js),
    })
  }
  process.stderr.write(
    `[payload fn-compile] MISMATCH ${record.label}: compiled ${show(compiled)} js ${show(js)}\n`,
  )
}

/**
 * Writes `<PAYLOAD_FN_COMPILE_STATS>/<pid>.json` (a directory) every second and at exit: test
 * workers are often terminated without an `exit` event.
 */
const installStatsWriter = () => {
  const dir = process.env.PAYLOAD_FN_COMPILE_STATS
  if (!dir) {
    return
  }
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${process.pid}.json`)
  const flush = () => {
    flushTimer = undefined
    const fnIr = getFnIr()
    const functions = tracked.map((t) => ({
      ...t,
      ...(t.id !== undefined ? { stats: { ...fnIr.fnIrStats(t.id), calls: t.calls } } : {}),
    }))
    writeFileSync(file, JSON.stringify({ functions, pid: process.pid, testFile: testFile ?? null }))
  }
  // Debounced after every guarded call (node:timers: not affected by a test's fake timers).
  scheduleFlush = () => {
    flushTimer ??= setTimeoutReal(flush, 20).unref()
  }
  flush()
  process.on('exit', flush)
}
