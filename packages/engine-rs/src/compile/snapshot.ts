import { types } from 'node:util'

/**
 * Snapshots of JS values for the function compiler (crates/payload-fn-ir): fresh plain objects,
 * arrays and primitives only. Everything the interpreter does not model becomes one of the
 * `opaque*` sentinels; reading a snapshot never runs user code (no getters, no proxy traps).
 */
/** Any JS function (the compiler accepts every kind). */
// oxlint-disable-next-line typescript/no-explicit-any
export type AnyFunction = (...args: any[]) => unknown

export const opaqueObject = Object.freeze({ opaque: 'object' })
export const opaqueFunction = Object.freeze({ opaque: 'function' })
export const opaquePrimitive = Object.freeze({ opaque: 'primitive' })

/** A compiled function inside a snapshot. */
export class FnRef {
  constructor(readonly id: number) {}
}

/** A partial object: only its listed properties are known (reading others bails). */
export class Partial {
  constructor(readonly value: Record<string, unknown>) {}
}

/** A `Headers` object as its iterator yields it (`[name, value]` pairs, names lower-case). */
export class HeadersSnapshot {
  constructor(readonly entries: [string, string][]) {}
}

export const createNullProto = () => Object.create(null) as object

const pristineHeaders = typeof Headers === 'function' ? Headers : undefined
const pristineHeadersEntries = pristineHeaders?.prototype.entries
const pristineRequest = typeof Request === 'function' ? Request : undefined
/** `Request.prototype` getters a compiled function may read through `req` (REST requests). */
const pristineRequestGetters = new Map<string, () => unknown>(
  (['headers', 'method'] as const).flatMap((key) => {
    const get = pristineRequest
      ? Object.getOwnPropertyDescriptor(pristineRequest.prototype, key)?.get
      : undefined
    return get ? [[key, get] as [string, () => unknown]] : []
  }),
)

/** A snapshot of a `Headers` object, or `undefined` when it is not a plain built-in one. */
const snapshotHeaders = (value: unknown): HeadersSnapshot | undefined => {
  if (
    !pristineHeaders ||
    !pristineHeadersEntries ||
    typeof value !== 'object' ||
    value === null ||
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== pristineHeaders.prototype ||
    Reflect.ownKeys(value).length > 0
  ) {
    return undefined
  }
  const entries: [string, string][] = []
  for (const [k, v] of Reflect.apply(pristineHeadersEntries, value, []) as Iterable<
    [string, string]
  >) {
    entries.push([k, v])
  }
  return new HeadersSnapshot(entries)
}

/**
 * The parts of `req` a compiled function can read: `true` leaves are snapshotted, objects are
 * partial snapshots of the listed members. Reading anything else of `req` bails. The config
 * paths are what Payload's own access wrappers read (`withBaseAccess`); the sanitized config is
 * immutable, so a fused lane can provide them once.
 */
export const capturedRequest = {
  context: true,
  fallbackLocale: true,
  headers: true,
  locale: true,
  method: true,
  operation: true,
  payload: { config: { admin: { user: true }, baseAccess: true } },
  query: true,
  user: true,
} as const

/** What a snapshot of `req` holds: `true` leaves whole, objects as partial snapshots. */
export type CaptureSpec = { readonly [key: string]: CaptureSpec | true }

const captureSpecs = new Map<string, CaptureSpec>([
  [JSON.stringify(capturedRequest), capturedRequest],
])

/**
 * One object per distinct capture spec (the compiler's `reqReads` of every function), so specs
 * compare by identity (the request text memos are keyed by them); the whole capture is
 * `capturedRequest` itself.
 */
export const internCaptureSpec = (spec: CaptureSpec) => {
  const key = JSON.stringify(spec)
  let interned = captureSpecs.get(key)
  if (!interned) {
    interned = spec
    captureSpecs.set(key, spec)
  }
  return interned
}

const unions = new WeakMap<CaptureSpec, WeakMap<CaptureSpec, CaptureSpec>>()

/** The capture spec holding everything `a` and `b` hold (interned specs in, interned out). */
export const unionCaptureSpecs = (a: CaptureSpec, b: CaptureSpec) => {
  if (a === b || b === emptyCaptureSpec) {
    return a
  }
  if (a === emptyCaptureSpec) {
    return b
  }
  if (a === capturedRequest || b === capturedRequest) {
    return capturedRequest
  }
  let byB = unions.get(a)
  if (!byB) {
    byB = new WeakMap()
    unions.set(a, byB)
  }
  let union = byB.get(b)
  if (!union) {
    union = internCaptureSpec(mergeCaptureSpecs(a, b))
    byB.set(b, union)
  }
  return union
}

const mergeCaptureSpecs = (a: CaptureSpec, b: CaptureSpec): CaptureSpec => {
  const out: Record<string, CaptureSpec | true> = { ...a }
  for (const [key, sub] of Object.entries(b)) {
    const existing = out[key]
    out[key] =
      existing === undefined
        ? sub
        : existing === true || sub === true
          ? true
          : mergeCaptureSpecs(existing, sub)
  }
  return out
}

/** A function that reads nothing of `req`. */
export const emptyCaptureSpec = internCaptureSpec({})

/**
 * What a function reads of one argument (the compiler's `argReads`, `compile::arg_capture`):
 * `true` when it may read any of it, else a capture spec below a captured leaf (a spec object is
 * a partial snapshot of a plain object's own data properties, any other value is copied whole).
 * The argument's `req` member is captured by its `reqReads` instead.
 */
export type ArgSpec = CaptureSpec | true

/**
 * `PAYLOAD_RS_FN_ARG_READS=off`: snapshots copy every argument whole (`argReads` ignored), the
 * call-site guard also `req` (measurements; perf variant `rs-arg-reads-off`).
 */
export const isArgReadsOff = process.env.PAYLOAD_RS_FN_ARG_READS === 'off'

const maxNodes = 20_000

type SnapshotOptions = {
  /** Compile time: compiles functions found in captured values. Guard time: absent (opaque). */
  functionRef?: (fn: AnyFunction) => FnRef | undefined
}

/** A snapshot of `value`. */
export const snapshot = (value: unknown, options: SnapshotOptions = {}): unknown => {
  const state = { nodes: 0, options, seen: new Set<object>() }
  return copy(value, state)
}

type State = { nodes: number; options: SnapshotOptions; seen: Set<object> }

const copy = (value: unknown, state: State): unknown => {
  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'undefined':
      return value
    case 'function':
      return state.options.functionRef?.(value as AnyFunction) ?? opaqueFunction
    case 'object':
      break
    case 'string':
      return (value as { isWellFormed: () => boolean } & string).isWellFormed()
        ? value
        : opaquePrimitive
    default:
      return opaquePrimitive
  }
  if (value === null) {
    return null
  }
  if (++state.nodes > maxNodes || state.seen.has(value) || types.isProxy(value)) {
    return opaqueObject
  }
  const proto = Object.getPrototypeOf(value)
  const isArray = Array.isArray(value)
  if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    return opaqueObject
  }
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  state.seen.add(value)
  try {
    if (isArray) {
      const length = (value as unknown[]).length
      // Exactly the indices and `length`: no holes, no extra properties.
      if (keys.length !== length + 1) {
        return opaqueObject
      }
      const out: unknown[] = new Array(length)
      for (let i = 0; i < length; i++) {
        const d = descriptors[i as unknown as string]
        if (!d || !('value' in d)) {
          return opaqueObject
        }
        out[i] = copy(d.value, state)
      }
      return out
    }
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {}
    for (const key of keys) {
      const d = descriptors[key as string]!
      if (typeof key === 'symbol' || !d.enumerable || !('value' in d)) {
        return opaqueObject
      }
      out[key] = copy(d.value, state)
    }
    return out
  } finally {
    state.seen.delete(value)
  }
}

/**
 * A data property of `object` without running user code: `{ found, value }`, or `{ found:
 * false }` for a missing one, `undefined` when it cannot be read safely (an accessor, a proxy,
 * an inherited property).
 */
export const readDataProperty = (
  object: object,
  key: string,
): { found: boolean; value?: unknown } | undefined => {
  if (types.isProxy(object)) {
    return undefined
  }
  const own = Object.getOwnPropertyDescriptor(object, key)
  if (own) {
    return 'value' in own ? { found: true, value: own.value } : undefined
  }
  for (let p = Object.getPrototypeOf(object); p; p = Object.getPrototypeOf(p)) {
    if (types.isProxy(p) || Object.getOwnPropertyDescriptor(p, key)) {
      return undefined
    }
  }
  return { found: false }
}

/**
 * `req.headers` / `req.method` of a REST request (a Fetch `Request`): the pristine built-in
 * `Request.prototype` getter, called when it is the one the property resolves to.
 */
const readRequestGetter = (
  value: object,
  key: string,
): { found: boolean; value?: unknown } | undefined => {
  const pristine = pristineRequestGetters.get(key)
  if (!pristine || !pristineRequest || !(value instanceof pristineRequest)) {
    return undefined
  }
  for (let p: null | object = value; p; p = Object.getPrototypeOf(p)) {
    if (types.isProxy(p)) {
      return undefined
    }
    const d = Object.getOwnPropertyDescriptor(p, key)
    if (d) {
      return d.get === pristine
        ? { found: true, value: Reflect.apply(pristine, value, []) }
        : undefined
    }
  }
  return undefined
}

/**
 * `req` as a partial snapshot of the properties compiled functions may read (`spec`: of those,
 * the ones a function's `reqReads` reach).
 */
export const snapshotRequest = (req: unknown, spec: CaptureSpec = capturedRequest): unknown =>
  capture(req, spec)

/** What payload's `isolateObjectProperty` recorded for each proxy it created. */
const isolatedObjects = ((globalThis as Record<symbol, unknown>)[
  Symbol.for('payload.isolateObjectProperty')
] ??= new WeakMap()) as WeakMap<object, { delegate: object; keys: PropertyKey[]; target: object }>

/**
 * `object[key]` as `readDataProperty` / `readRequestGetter` read it, also through Payload's own
 * `isolateObjectProperty` proxies (GraphQL resolvers' `req`): their handler reads isolated keys
 * from a plain delegate and every other key from the target.
 */
export const readRequestProperty = (
  object: object,
  key: string,
  depth = 0,
): { found: boolean; value?: unknown } | undefined => {
  const isolated = depth < 8 ? isolatedObjects.get(object) : undefined
  if (isolated) {
    const source = isolated.keys.includes(key) ? isolated.delegate : isolated.target
    return readRequestProperty(source, key, depth + 1)
  }
  return readDataProperty(object, key) ?? readRequestGetter(object, key)
}

/**
 * An object `capture(value, spec, cap)` copies whole. `cap`: where `value` is in
 * `capturedRequest` (`true`: at or below one of its leaves, where a spec object is a partial
 * snapshot of a plain object's own data properties, `req.user`'s for `{ user: { id: true } }`;
 * any other object is copied whole there, as for `true`).
 */
const isWholeBelowLeaf = (value: object, cap: CaptureSpec | true) => {
  if (cap !== true) {
    return false
  }
  if (types.isProxy(value) || Array.isArray(value)) {
    return true
  }
  const proto = Object.getPrototypeOf(value)
  return proto !== Object.prototype && proto !== null
}

const readCaptured = (value: object, key: string, cap: CaptureSpec | true) =>
  cap === true ? readDataProperty(value, key) : readRequestProperty(value, key)

const capture = (
  value: unknown,
  spec: CaptureSpec,
  cap: CaptureSpec | true = capturedRequest,
): unknown => {
  if (typeof value !== 'object' || value === null || isWholeBelowLeaf(value, cap)) {
    return snapshot(value)
  }
  const out: Record<string, unknown> = {}
  for (const [key, sub] of Object.entries(spec)) {
    const read = readCaptured(value, key, cap)
    if (!read) {
      // Not safely readable: leave it out, reading it bails.
      continue
    }
    out[key] = !read.found
      ? undefined
      : sub === true
        ? (snapshotHeaders(read.value) ?? snapshot(read.value))
        : capture(read.value, sub, cap === true ? true : (cap[key] ?? true))
  }
  return new Partial(out)
}

/**
 * Snapshots of call arguments: for an args object (`{ req, data, ... }`), only `keys` when the
 * function destructures exactly those, and `req` as a partial snapshot (of `reqReads[i]`, the
 * compiler's report of what the function reads of argument `i`'s `req`, when given). With
 * `argReads` (the compiler's report of what it reads of each argument) every other member holds
 * only what the function reads of it, and an args object the function does not destructure only
 * the members it reads (a partial snapshot: reading anything left out bails).
 */
export const snapshotArgs = (
  args: unknown[],
  argKeys: (null | string[])[],
  reqReads?: CaptureSpec[],
  argReads?: ArgSpec[],
): unknown[] =>
  args.map((arg, i) => {
    // `argKeys` has one entry per parameter; a compiled function has no rest parameter and never
    // reads `arguments` (both rejected), so it cannot read the arguments past its parameters
    if (i >= argKeys.length) {
      return opaqueObject
    }
    if (typeof arg !== 'object' || arg === null || Array.isArray(arg) || types.isProxy(arg)) {
      return snapshot(arg)
    }
    const proto = Object.getPrototypeOf(arg)
    if (proto !== Object.prototype && proto !== null) {
      return opaqueObject
    }
    const spec = argSpec(argReads, i)
    const keys = argKeys[i] ?? (spec === true ? Object.keys(arg) : Object.keys(spec))
    const out: Record<string, unknown> = {}
    let complete = argKeys[i] !== null || spec === true
    for (const key of keys) {
      const sub = specMember(spec, key)
      if (sub === undefined) {
        // not read (the compiler lists every key a function destructures)
        complete = false
        continue
      }
      const read = readDataProperty(arg, key)
      if (!read) {
        complete = false
        continue
      }
      if (!read.found) {
        // Absent own property: `undefined` unless the destructured key is on the prototype.
        out[key] = undefined
        continue
      }
      out[key] =
        key === 'req'
          ? snapshotRequest(read.value, reqReads?.[i])
          : sub === true
            ? snapshot(read.value)
            : capture(read.value, sub, true)
    }
    // With an explicit key list the function reads nothing else, so the object is closed.
    return complete ? out : new Partial(out)
  })

/** What `spec` reads of member `key` (`undefined`: nothing). */
const specMember = (spec: ArgSpec, key: string) =>
  spec === true ? true : Object.hasOwn(spec, key) ? spec[key] : undefined

/** What the function reads of argument `i` (`true`: any of it). */
const argSpec = (argReads: ArgSpec[] | undefined, i: number) =>
  isArgReadsOff ? true : (argReads?.[i] ?? true)

/**
 * A snapshot (`snapshot` / `snapshotRequest`) as JSON for a lane that evaluates compiled functions
 * in Rust (`payload_fn_ir::lanes::from_typed`): `null`, booleans, strings and finite numbers other
 * than `-0` as themselves, every other value a `[tag, payload]` pair (`u` undefined, `n` a
 * non-finite number or `-0`, `a` an array, `o` / `z` / `p` an object, one with a `null`
 * prototype, a partial one, `h` headers, `x` opaque).
 */
export const encodeSnapshot = (value: unknown): unknown => {
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value
    case 'number':
      return Number.isFinite(value) && !Object.is(value, -0)
        ? value
        : ['n', Object.is(value, -0) ? '-0' : String(value)]
    case 'object':
      break
    case 'undefined':
      return ['u']
    default:
      return ['x', 'primitive']
  }
  if (value === null) {
    return null
  }
  if (value === opaqueObject) {
    return ['x', 'object']
  }
  if (value === opaqueFunction || value instanceof FnRef) {
    return ['x', 'function']
  }
  if (value === opaquePrimitive) {
    return ['x', 'primitive']
  }
  if (value instanceof Partial) {
    return ['p', encodeEntries(value.value)]
  }
  if (value instanceof HeadersSnapshot) {
    return ['h', value.entries]
  }
  if (Array.isArray(value)) {
    return ['a', value.map(encodeSnapshot)]
  }
  return [Object.getPrototypeOf(value) === null ? 'z' : 'o', encodeEntries(value)]
}

const encodeEntries = (value: object) =>
  Object.entries(value).map(([key, item]) => [key, encodeSnapshot(item)])

/**
 * `JSON.stringify(encodeSnapshot(snapshotRequest(req)))` written in one pass: the same reads in the
 * same order (so the same node budget, cycles and opaque values), without the intermediate
 * snapshot and encoding trees. A value whose text would differ from the two-step result
 * (an own `__proto__` key, which `snapshot`'s copy cannot hold) takes the two-step path.
 */
export const requestSnapshotText = (req: unknown, spec: CaptureSpec = capturedRequest): string => {
  try {
    return captureText(req, spec)
  } catch (error) {
    if (error instanceof TwoStep) {
      return JSON.stringify(encodeSnapshot(snapshotRequest(req, spec)))
    }
    throw error
  }
}

/** `requestSnapshotText`, or a memo of it (`requestTextMemo`). */
export type RequestText = (req: unknown, spec?: CaptureSpec) => string

/**
 * `JSON.stringify(encodeSnapshot(snapshotArgs(args, argKeys, reqReads, argReads)))` in one pass
 * (as `requestSnapshotText`), with `req` as `requestText(req, spec)`'s text (the caller's memo of
 * `requestSnapshotText` for a request nothing mutated since).
 */
export const argsSnapshotText = (
  args: unknown[],
  argKeys: (null | string[])[],
  requestText: RequestText = requestSnapshotText,
  reqReads?: CaptureSpec[],
  argReads?: ArgSpec[],
): string => {
  try {
    return `["a",[${args.map((arg, i) => argText(arg, i, argKeys, requestText, reqReads?.[i], argSpec(argReads, i))).join(',')}]]`
  } catch (error) {
    if (error instanceof TwoStep) {
      return JSON.stringify(encodeSnapshot(snapshotArgs(args, argKeys, reqReads, argReads)))
    }
    throw error
  }
}

/** A value the one-pass writers leave to `snapshot` + `encodeSnapshot`. */
class TwoStep extends Error {}

const opaqueObjectText = '["x","object"]'
const opaqueFunctionText = '["x","function"]'
const opaquePrimitiveText = '["x","primitive"]'

/** `JSON.stringify(encodeSnapshot(copy(value)))`, `copy`'s reads in its order. */
const copyText = (value: unknown, state: State): string => {
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'function':
      return opaqueFunctionText
    case 'number':
      return Number.isFinite(value) && !Object.is(value, -0)
        ? String(value)
        : `["n",${Object.is(value, -0) ? '"-0"' : `"${String(value)}"`}]`
    case 'object':
      break
    case 'string':
      return (value as { isWellFormed: () => boolean } & string).isWellFormed()
        ? JSON.stringify(value)
        : opaquePrimitiveText
    case 'undefined':
      return '["u"]'
    default:
      return opaquePrimitiveText
  }
  if (value === null) {
    return 'null'
  }
  if (++state.nodes > maxNodes || state.seen.has(value) || types.isProxy(value)) {
    return opaqueObjectText
  }
  const proto = Object.getPrototypeOf(value)
  const isArray = Array.isArray(value)
  if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    return opaqueObjectText
  }
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  state.seen.add(value)
  try {
    if (isArray) {
      const length = (value as unknown[]).length
      if (keys.length !== length + 1) {
        return opaqueObjectText
      }
      let out = ''
      for (let i = 0; i < length; i++) {
        const d = descriptors[i as unknown as string]
        if (!d || !('value' in d)) {
          return opaqueObjectText
        }
        out += i === 0 ? copyText(d.value, state) : `,${copyText(d.value, state)}`
      }
      return `["a",[${out}]]`
    }
    let out = ''
    for (const key of keys) {
      const d = descriptors[key as string]!
      if (typeof key === 'symbol' || !d.enumerable || !('value' in d)) {
        return opaqueObjectText
      }
      if (key === '__proto__') {
        throw new TwoStep()
      }
      const entry = `[${JSON.stringify(key)},${copyText(d.value, state)}]`
      out += out === '' ? entry : `,${entry}`
    }
    return `[${proto === null ? '"z"' : '"o"'},[${out}]]`
  } finally {
    state.seen.delete(value)
  }
}

/** `JSON.stringify(encodeSnapshot(capture(value, spec, cap)))`. */
const captureText = (
  value: unknown,
  spec: CaptureSpec,
  cap: CaptureSpec | true = capturedRequest,
): string => {
  if (typeof value !== 'object' || value === null || isWholeBelowLeaf(value, cap)) {
    return copyText(value, { nodes: 0, options: {}, seen: new Set() })
  }
  let out = ''
  for (const [key, sub] of Object.entries(spec)) {
    const read = readCaptured(value, key, cap)
    if (!read) {
      continue
    }
    let text: string
    if (!read.found) {
      text = '["u"]'
    } else if (sub === true) {
      const headers = snapshotHeaders(read.value)
      text = headers
        ? `["h",${JSON.stringify(headers.entries)}]`
        : copyText(read.value, { nodes: 0, options: {}, seen: new Set() })
    } else {
      text = captureText(read.value, sub, cap === true ? true : (cap[key] ?? true))
    }
    const entry = `[${JSON.stringify(key)},${text}]`
    out += out === '' ? entry : `,${entry}`
  }
  return `["p",[${out}]]`
}

/** An array index key: `{}` orders these first (ascending), unlike `snapshotArgs`' key order. */
const arrayIndexKey = /^(?:0|[1-9]\d*)$/

/** `JSON.stringify(encodeSnapshot(...))` of `snapshotArgs`' entry for argument `i`. */
const argText = (
  arg: unknown,
  i: number,
  argKeys: (null | string[])[],
  requestText: RequestText,
  requestSpec: CaptureSpec | undefined,
  spec: ArgSpec,
): string => {
  if (i >= argKeys.length) {
    return opaqueObjectText
  }
  if (typeof arg !== 'object' || arg === null || Array.isArray(arg) || types.isProxy(arg)) {
    return copyText(arg, { nodes: 0, options: {}, seen: new Set() })
  }
  const proto = Object.getPrototypeOf(arg)
  if (proto !== Object.prototype && proto !== null) {
    return opaqueObjectText
  }
  const keys = argKeys[i] ?? (spec === true ? Object.keys(arg) : Object.keys(spec))
  const written = new Set<string>()
  let out = ''
  let complete = argKeys[i] !== null || spec === true
  for (const key of keys) {
    const sub = specMember(spec, key)
    if (sub === undefined) {
      complete = false
      continue
    }
    if (key === '__proto__' || arrayIndexKey.test(key) || written.has(key)) {
      // `snapshotArgs`' `out` would order, merge or drop these keys
      throw new TwoStep()
    }
    const read = readDataProperty(arg, key)
    if (!read) {
      complete = false
      continue
    }
    written.add(key)
    const text = !read.found
      ? '["u"]'
      : key === 'req'
        ? requestText(read.value, requestSpec)
        : sub === true
          ? copyText(read.value, { nodes: 0, options: {}, seen: new Set() })
          : captureText(read.value, sub, true)
    const entry = `[${JSON.stringify(key)},${text}]`
    out += out === '' ? entry : `,${entry}`
  }
  return `[${complete ? '"o"' : '"p"'},[${out}]]`
}

/**
 * `requestSnapshotText` remembered per request object and capture spec (interned), for one
 * caller's reads of a request that nothing changes in between (the fused writes' guards and
 * prepare in one synchronous run).
 */
export const requestTextMemo = (): RequestText => {
  const texts = new WeakMap<object, Map<CaptureSpec, string>>()
  return (req, spec = capturedRequest) => {
    if (typeof req !== 'object' || req === null) {
      return requestSnapshotText(req, spec)
    }
    let bySpec = texts.get(req)
    if (!bySpec) {
      bySpec = new Map()
      texts.set(req, bySpec)
    }
    let text = bySpec.get(spec)
    if (text === undefined) {
      text = requestSnapshotText(req, spec)
      bySpec.set(spec, text)
    }
    return text
  }
}
