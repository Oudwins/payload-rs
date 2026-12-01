import { types } from 'node:util'

import type { CompiledFunction } from './compileFunction.js'
import type { FunctionKind } from './configFunctions.js'
/**
 * The function compiler's JS side (RUST_PERF_PLAN.md S6, crates/payload-fn-ir).
 *
 * - `compileFunction(fn)`: compiles one function (memoized per function object) and returns its
 *   handle (`id`, the `FnId` Rust code evaluates with `payload_fn_ir::evaluate`), or why it stays
 *   JS. `getCompiledFunction(fn)` / `isCompiled(fn)` look the memo up without compiling.
 * - `compileConfig(config)`: compiles every access function, hook and validator of a sanitized
 *   config and reports the result per function.
 * - `installCompileGuards(config)`: guard mode (see guard.ts: verification at the call sites, the
 *   config is not modified), installed by payload's `init` when `PAYLOAD_FN_COMPILE_GUARD` is set.
 *
 * Users opt a function out by mentioning `skipCompilation` in it: Payload passes a no-op
 * `skipCompilation` in the arguments of access functions, hooks and validators, so
 * `args.skipCompilation?.()` keeps that function in JS.
 */
import type { AnyFunction, CaptureSpec, RequestText } from './snapshot.js'

import { compileFunction, getCompiledFunction } from './compileFunction.js'
import { configFunctions } from './configFunctions.js'
import { compileGuardsInstalled } from './guard.js'
import { getFnIr } from './native.js'
import {
  argsSnapshotText,
  capturedRequest,
  emptyCaptureSpec,
  internCaptureSpec,
  readDataProperty,
  readRequestProperty,
  snapshotArgs,
  unionCaptureSpecs,
} from './snapshot.js'

export type { CompiledFunction } from './compileFunction.js'
export { compileFunction, getCompiledFunction } from './compileFunction.js'
export { configFunctions } from './configFunctions.js'
export { compileGuardsInstalled, guardStats, installCompileGuards } from './guard.js'
export type { CaptureSpec, RequestText } from './snapshot.js'
export {
  capturedRequest,
  emptyCaptureSpec,
  encodeSnapshot,
  requestSnapshotText,
  snapshotRequest,
  unionCaptureSpecs,
} from './snapshot.js'

/** Whether `fn` was compiled and is still active (not de-optimised by guard mode). */
export const isCompiled = (fn: AnyFunction): boolean => {
  const entry = getCompiledFunction(fn)
  return entry?.ok === true && getFnIr().fnIrIsActive(entry.id)
}

export type ConfigCompileReport = {
  kind: FunctionKind
  label: string
  name: string
  result: CompiledFunction
}[]

export const compileConfig = (config: Record<string, any>): ConfigCompileReport =>
  configFunctions(config).map(({ fn, kind, label }) => ({
    name: fn.name,
    kind,
    label,
    result: compileFunction(fn, label),
  }))

/**
 * Evaluates compiled `fn` on `args` from JS (tests and diagnostics; fused lanes evaluate from
 * Rust). `{ ok: true, value }`, or `{ ok: false, reason }` when the call must run in JS.
 */
export const evaluateCompiled = (
  fn: AnyFunction,
  args: unknown[],
): { ok: false; reason: string } | { ok: true; value: unknown } => {
  const entry = getCompiledFunction(fn)
  if (!entry?.ok) {
    return { ok: false, reason: entry ? entry.reason : 'not compiled' }
  }
  const fnIr = getFnIr()
  const result = fnIr.fnIrEvaluate(
    entry.id,
    snapshotArgs(args, entry.argKeys, entry.reqReads, entry.argReads),
  )
  if (typeof result === 'string') {
    return { ok: false, reason: result }
  }
  return { ok: true, value: fnIr.fnIrResultToJs(result) }
}

/**
 * A fused lane's call of `fn` (FN_COMPILE_CONTRACT.md "Lanes"): the compiled function evaluated on
 * `args` only with call-site guards installed, for an active function whose call the guard does
 * not need to see now (`lane_should_verify`, which counts this call as a lane call).
 * `{ ok: false, reason }`: the call runs on the exact lane. A function whose evaluation reads
 * nothing (`isConstantCall`) takes the value its first lane evaluation gave (`constantResults`).
 */
export const evaluateOnLane = (
  fn: AnyFunction,
  args: unknown[],
  requestText?: RequestText,
): { ok: false; reason: string } | { ok: true; value: unknown } => {
  if (!compileGuardsInstalled()) {
    return { ok: false, reason: 'no-guards' }
  }
  const entry = getCompiledFunction(fn)
  if (!entry?.ok) {
    return { ok: false, reason: 'not-compiled' }
  }
  const fnIr = getFnIr()
  const unwrapped = unwrapBaseAccess(fn, entry.id, args)
  const target = unwrapped ?? { args, entry, evaluated: fn, reqReads: requestReads(fn, entry) }
  const isConstant = !isConstantOff && isConstantCall(target.entry, target.args)
  if (isConstant) {
    const known = constantResults.get(target.evaluated)
    if (known) {
      // the checks of the crossing below, without the evaluation (whose value is known)
      switch (fnIr.fnIrLaneCheck(entry.id, target.entry.id)) {
        case 0:
          constantStats.hits++
          return { ok: true, value: copyConstant(known.value) }
        case 1:
          return { ok: false, reason: 'verify' }
        case 2:
          return { ok: false, reason: 'deoptimized' }
        default:
          return { ok: false, reason: 'bail:not compiled' }
      }
    }
  }
  // one crossing: the activity and guard checks of `fn`, then the evaluation on the snapshot as
  // one JSON text (far fewer Node-API calls than its objects); `req` holds what the function
  // reads of it (the compiler's report: reading anything else of the partial snapshot bails)
  const outcome = fnIr.fnIrLaneEvaluateText(
    entry.id,
    target.entry.id,
    argsSnapshotText(
      target.args,
      target.entry.argKeys,
      requestText,
      target.reqReads,
      target.entry.argReads,
    ),
  )
  if (outcome === null) {
    return { ok: false, reason: 'deoptimized' }
  }
  if (outcome === false) {
    return { ok: false, reason: 'verify' }
  }
  if (typeof outcome === 'string') {
    return { ok: false, reason: `bail:${outcome}` }
  }
  if (outcome === true) {
    const result = fnIr.fnIrEvaluate(
      target.entry.id,
      snapshotArgs(target.args, target.entry.argKeys, target.reqReads, target.entry.argReads),
    )
    return typeof result === 'string'
      ? { ok: false, reason: `bail:${result}` }
      : { ok: true, value: fnIr.fnIrResultToJs(result) }
  }
  const value = outcome[0]
  if (isConstant && isPlainConstant(value, 0)) {
    constantResults.set(target.evaluated, { value: copyConstant(value) })
  }
  return { ok: true, value }
}

/**
 * `PAYLOAD_RS_FN_CONSTANT=off`: `evaluateOnLane` evaluates argument-free functions on every call
 * (measurements; perf variant `rs-fn-constant-off`).
 */
const isConstantOff = process.env.PAYLOAD_RS_FN_CONSTANT === 'off'

/**
 * The lane results of compiled functions whose evaluation cannot depend on anything
 * (`isConstantCall`), by function: the IR evaluates on the values its free variables had when it
 * was compiled and on what it reads of its arguments, so a function reading none of its arguments
 * and calling no compiled helper (whose activity its evaluation would also depend on) evaluates to
 * the same value every time. Such a call still makes the evaluation's other checks per call (the
 * function's activity and the guard's sampling, `fnIrLaneCheck`) and returns a copy of the value,
 * as a new evaluation would. A function of another config (HMR) is another object.
 */
const constantResults = new WeakMap<AnyFunction, { value: unknown }>()

/** Calls served from `constantResults` (tests). */
const constantStats = { hits: 0 }

export const laneConstantStats = () => ({ ...constantStats })

/**
 * Whether evaluating `entry` on `args` reads nothing of them: every parameter is an object
 * pattern without keys (or there are none) whose argument is an object (destructuring it reads
 * nothing; `null` / `undefined` would throw), and the IR calls no compiled helper.
 */
export const isConstantCall = (
  entry: { argKeys: (null | string[])[]; callsHelpers: boolean },
  args: unknown[],
) => {
  if (entry.callsHelpers) {
    return false
  }
  const { argKeys } = entry
  for (let i = 0; i < argKeys.length; i++) {
    const arg = args[i]
    if (argKeys[i]?.length !== 0 || typeof arg !== 'object' || arg === null) {
      return false
    }
  }
  return true
}

/**
 * A value `copyConstant` copies exactly: primitives, dense arrays and plain objects of own
 * enumerable data properties (what `fnIrResultToJs` builds for JSON-like results).
 */
const isPlainConstant = (value: unknown, depth: number): boolean => {
  if (typeof value !== 'object' || value === null) {
    return typeof value !== 'function' && typeof value !== 'symbol'
  }
  if (depth > 32 || types.isProxy(value)) {
    return false
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return false
    }
    const descriptors = Object.getOwnPropertyDescriptors(value)
    if (Reflect.ownKeys(descriptors).length !== value.length + 1) {
      return false
    }
    for (let i = 0; i < value.length; i++) {
      const d = descriptors[i]
      if (!d || !('value' in d) || !isPlainConstant(d.value, depth + 1)) {
        return false
      }
    }
    return true
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return false
  }
  const descriptors = Object.getOwnPropertyDescriptors(value)
  for (const key of Reflect.ownKeys(descriptors)) {
    const d = descriptors[key as string]!
    if (
      typeof key !== 'string' ||
      key === '__proto__' ||
      !d.enumerable ||
      !('value' in d) ||
      !isPlainConstant(d.value, depth + 1)
    ) {
      return false
    }
  }
  return true
}

/** A fresh copy of a `isPlainConstant` value (a new evaluation's result is a new object). */
const copyConstant = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(copyConstant)
  }
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    out[key] = copyConstant((value as Record<string, unknown>)[key])
  }
  return out
}

/** payload's `withBaseAccess` wrappers (auth/withBaseAccess.ts): the access function each calls. */
const baseAccessWrappers = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('payload.withBaseAccess')
] ??= new WeakMap()) as WeakMap<AnyFunction, { documentAccess: AnyFunction; slug: string }>

/** Wrappers whose compiled form has matched JS on the policy's first calls (monotonic). */
const verifiedWrappers = new WeakSet<AnyFunction>()

/**
 * A `withBaseAccess` wrapper's call as the call of the access function it wraps: without
 * `req.payload.config.baseAccess` the wrapper returns `documentAccess({ ...args, slug })`, so the
 * compiled access function is evaluated on those arguments and the snapshot holds only what it
 * reads (the wrapper's spread makes its own snapshot copy the whole argument, `data` and `req`
 * included). Only for a wrapper whose compiled form, which evaluates the wrapped function's, has
 * been verified (its guard sampling covers the wrapped function: the lane call above counts on
 * the wrapper), a wrapped function that is compiled and active, and arguments read without
 * running code (plain data properties, as the snapshot would read them). `undefined`: evaluate
 * the wrapper itself.
 */
const unwrapBaseAccess = (fn: AnyFunction, id: number, args: unknown[]) => {
  const wrapped = baseAccessWrappers.get(fn)
  const [arg] = args
  if (!wrapped || args.length !== 1 || typeof arg !== 'object' || arg === null) {
    return undefined
  }
  const fnIr = getFnIr()
  if (!verifiedWrappers.has(fn)) {
    if (fnIr.fnIrStats(id).verified < 32) {
      return undefined
    }
    verifiedWrappers.add(fn)
  }
  const entry = getCompiledFunction(wrapped.documentAccess)
  if (!entry?.ok || Object.getPrototypeOf(arg) !== Object.prototype) {
    return undefined
  }
  const req = readDataProperty(arg, 'req')
  // the wrapper reads `args.req.payload`, also through Payload's own `isolateObjectProperty`
  // proxy of the request (GraphQL resolvers)
  const payload = isObjectRead(req)
    ? (isIsolatedUnwrapOff ? readDataProperty : readRequestProperty)(req.value, 'payload')
    : undefined
  const config = isObjectRead(payload) ? readDataProperty(payload.value, 'config') : undefined
  const baseAccess = isObjectRead(config) ? readDataProperty(config.value, 'baseAccess') : undefined
  if (!baseAccess || baseAccess.value !== undefined) {
    return undefined
  }
  // a known constant result needs no copy of the arguments, and its lane check
  // (`fnIrLaneCheck`) checks the wrapped function's activity
  const isKnownConstant =
    !isConstantOff && isConstantCall(entry, args) && constantResults.has(wrapped.documentAccess)
  if (!isKnownConstant && !fnIr.fnIrIsActive(entry.id)) {
    return undefined
  }
  const accessArgs: Record<string, unknown> = {}
  for (const key of Object.keys(arg)) {
    const read = readDataProperty(arg, key)
    if (!read?.found) {
      return undefined
    }
    if (!isKnownConstant) {
      accessArgs[key] = read.value
    }
  }
  accessArgs.slug = wrapped.slug
  return { args: [accessArgs], entry, evaluated: wrapped.documentAccess, reqReads: entry.reqReads }
}

/**
 * `PAYLOAD_RS_FN_ISOLATED_UNWRAP=off`: a wrapper called with Payload's `isolateObjectProperty`
 * proxy of the request is evaluated itself (measurements; part of perf variant `rs-wpbe-off`).
 */
const isIsolatedUnwrapOff = process.env.PAYLOAD_RS_FN_ISOLATED_UNWRAP === 'off'

/** What a `withBaseAccess` wrapper reads of `req` itself. */
const baseAccessReads = internCaptureSpec({ payload: { config: { baseAccess: true } } })

const wrapperReads = new WeakMap<AnyFunction, CaptureSpec[]>()

/**
 * `entry.reqReads` (compiled `fn`'s), except for a `withBaseAccess` wrapper: the compiler sees it
 * pass its whole argument on (`{ ...args, slug }`), so its report is every captured part of
 * `req`. The wrapper reads `req.payload.config.baseAccess`, then calls the access function it
 * wraps (or a `baseAccess` function, opaque in a snapshot: calling it bails) with the same `req`:
 * it reads that and what the wrapped function reads. A read outside the snapshot bails either
 * way, so this only decides how much is copied.
 */
const requestReads = (fn: AnyFunction, entry: { reqReads: CaptureSpec[] }) => {
  const wrapped = baseAccessWrappers.get(fn)
  if (!wrapped) {
    return entry.reqReads
  }
  let reads = wrapperReads.get(fn)
  if (!reads) {
    const documentAccess = getCompiledFunction(wrapped.documentAccess)
    reads = documentAccess?.ok
      ? [unionCaptureSpecs(baseAccessReads, documentAccess.reqReads[0] ?? emptyCaptureSpec)]
      : entry.reqReads
    wrapperReads.set(fn, reads)
  }
  return reads
}

/**
 * What a lane that evaluates `functions` in Rust on one shared `req` snapshot (the fused
 * `afterRead`'s `accessReq`: field read access, population's access) must capture of `req`:
 * what each reads of its first argument's `req` (`requestReads`; nothing for a function without
 * parameters, everything for one that is not compiled).
 */
export const laneRequestSpec = (functions: Iterable<unknown>) => {
  let spec = emptyCaptureSpec
  for (const fn of functions) {
    const entry = isFunction(fn) ? getCompiledFunction(fn) : undefined
    spec = unionCaptureSpecs(
      spec,
      isFunction(fn) && entry?.ok
        ? (requestReads(fn, entry)[0] ?? emptyCaptureSpec)
        : capturedRequest,
    )
  }
  return spec
}

const isFunction = (value: unknown): value is AnyFunction => typeof value === 'function'
const isObjectRead = (
  read: { found: boolean; value?: unknown } | undefined,
): read is { found: true; value: object } =>
  read?.found === true && typeof read.value === 'object' && read.value !== null

/**
 * `evaluateOnLane`'s checks for a lane that evaluates `fn` in Rust itself (the fused `afterRead`'s
 * field read access and population's nested access, crates/payload-fuse): guards installed,
 * compiled, active. The lane asks `lane_should_verify` itself when the operation first calls the
 * function (`after_read::lane_call`). `{ reason }`: the call runs on the exact lane.
 */
export const laneFunction = (fn: AnyFunction) => {
  if (!compileGuardsInstalled()) {
    return { reason: 'no-guards' }
  }
  const entry = getCompiledFunction(fn)
  if (!entry?.ok) {
    return { reason: 'not-compiled' }
  }
  const fnIr = getFnIr()
  if (!fnIr.fnIrIsActive(entry.id)) {
    return { reason: 'deoptimized' }
  }
  return { entry }
}
