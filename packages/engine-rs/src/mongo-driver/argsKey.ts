/**
 * Canonical text of the arguments of a driver lane read (lane.ts, raw-args memo): a text that
 * tells apart every value the lane's read pipeline (upstream's `buildSortParam`, `buildQuery`,
 * `buildProjectionFromSelect`, mongoose's cast, the args BSON) could treat differently, for the
 * values it admits, and `undefined` for any other value.
 *
 * Admitted: primitives (numbers by `Object.is`: `-0` apart), and objects whose every own property
 * is a plain data property (no getter or setter, writable, enumerable, configurable) of admitted
 * values, on an extensible object that is not a Proxy:
 *
 * - plain objects (prototype `Object.prototype`, or `null`: apart), string keys only, in order,
 * - arrays (prototype `Array.prototype`) without holes or other own properties,
 * - `Date`s and `RegExp`s without own properties (a `RegExp`'s own `lastIndex` aside), by value,
 * - instances of the given `ObjectId` classes, by class and own fields.
 *
 * Reading such a value runs no code but the walk's own (no accessor, no Proxy trap), so the walk
 * reads exactly what the pipeline reads, and any write the pipeline could make to it either
 * shows in the text or the object identities afterwards, or succeeds without effect. Values of
 * any other kind (functions, symbols, class instances, typed arrays, `toJSON` holders...) are not
 * admitted: the caller runs the full pipeline.
 */

import { types } from 'node:util'

/* eslint-disable @typescript-eslint/no-explicit-any -- arbitrary argument values */
type Any = any

const { isProxy } = types
const ObjectPrototype = Object.prototype
const ArrayPrototype = Array.prototype
const DatePrototype = Date.prototype
const RegExpPrototype = RegExp.prototype
const { getOwnPropertyDescriptor, getPrototypeOf, isExtensible, ownKeys } = Reflect
const stringify = JSON.stringify
const dateTime = Date.prototype.getTime
const regExpSource = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')!.get!
const regExpFlags = Object.getOwnPropertyDescriptor(RegExp.prototype, 'flags')!.get!

const isPlainData = (descriptor: PropertyDescriptor | undefined) =>
  descriptor !== undefined &&
  descriptor.get === undefined &&
  descriptor.set === undefined &&
  descriptor.writable === true &&
  descriptor.enumerable === true &&
  descriptor.configurable === true

/** The text of the own string-keyed plain data properties of `value`, `undefined` if any other. */
const propertiesKey = (
  value: object,
  keys: (string | symbol)[],
  classes: readonly unknown[],
): string | undefined => {
  let key = ''
  for (let i = 0; i < keys.length; i++) {
    const name = keys[i]!
    if (typeof name !== 'string') {
      return undefined
    }
    const descriptor = getOwnPropertyDescriptor(value, name)
    if (!isPlainData(descriptor)) {
      return undefined
    }
    const inner = argsKey(descriptor!.value, classes)
    if (inner === undefined) {
      return undefined
    }
    key += `${stringify(name)}:${inner},`
  }
  return key
}

/** The canonical text of `value` (see the module comment), or `undefined`. */
export const argsKey = (value: unknown, classes: readonly unknown[]): string | undefined => {
  switch (typeof value) {
    case 'bigint':
      return `b${value}`
    case 'boolean':
      return value ? 't' : 'f'
    case 'number':
      return Object.is(value, -0) ? 'm0' : `n${value}`
    case 'object':
      break
    case 'string':
      return stringify(value)
    case 'undefined':
      return 'u'
    default:
      return undefined
  }
  if (value === null) {
    return 'n'
  }
  if (isProxy(value) || !isExtensible(value)) {
    return undefined
  }
  const prototype = getPrototypeOf(value)
  const keys = ownKeys(value)
  if (prototype === ArrayPrototype) {
    const array = value as unknown[]
    const length = array.length
    // indices first, then `length`: no hole, no other own property
    if (keys.length !== length + 1 || keys[length] !== 'length') {
      return undefined
    }
    if (getOwnPropertyDescriptor(array, 'length')!.writable !== true) {
      return undefined
    }
    let key = '['
    for (let i = 0; i < length; i++) {
      const descriptor = getOwnPropertyDescriptor(array, i)
      if (!isPlainData(descriptor)) {
        return undefined
      }
      const inner = argsKey(descriptor!.value, classes)
      if (inner === undefined) {
        return undefined
      }
      key += `${inner},`
    }
    return `${key}]`
  }
  if (prototype === ObjectPrototype || prototype === null) {
    const inner = propertiesKey(value, keys, classes)
    return inner === undefined ? undefined : `${prototype === null ? '{0' : '{'}${inner}}`
  }
  if (prototype === DatePrototype) {
    return keys.length === 0 ? `D${reflectCall(dateTime, value)}` : undefined
  }
  if (prototype === RegExpPrototype) {
    if (keys.length !== 1 || keys[0] !== 'lastIndex') {
      return undefined
    }
    const lastIndex = getOwnPropertyDescriptor(value, 'lastIndex')!.value
    return typeof lastIndex === 'number'
      ? `R${stringify(reflectCall(regExpSource, value))}${reflectCall(regExpFlags, value)}:${lastIndex}`
      : undefined
  }
  for (let i = 0; i < classes.length; i++) {
    if (prototype === (classes[i] as Any)?.prototype) {
      const inner = propertiesKey(value, keys, classes)
      return inner === undefined ? undefined : `O${i}{${inner}}`
    }
  }
  return undefined
}

const reflectCall = (fn: (...args: Any[]) => unknown, self: unknown) => Reflect.apply(fn, self, [])

/**
 * A copy of `value` (admitted by `argsKey`) that no other code holds: new plain objects and
 * arrays with the same properties in the same order, new `Date`s / `RegExp`s, `ObjectId`s made by
 * their class from their hex text. Its `argsKey` is `value`'s (the caller checks).
 */
export const cloneArgs = (value: unknown, classes: readonly unknown[]): unknown => {
  if (value === null || typeof value !== 'object') {
    return value
  }
  const prototype = getPrototypeOf(value)
  if (prototype === ArrayPrototype) {
    const array = value as unknown[]
    const copy = new Array(array.length)
    for (let i = 0; i < array.length; i++) {
      copy[i] = cloneArgs(array[i], classes)
    }
    return copy
  }
  if (prototype === ObjectPrototype || prototype === null) {
    const copy: Record<string, unknown> = prototype === null ? Object.create(null) : {}
    for (const key of Object.keys(value)) {
      copy[key] = cloneArgs((value as Record<string, unknown>)[key], classes)
    }
    return copy
  }
  if (prototype === DatePrototype) {
    return new Date(reflectCall(dateTime, value) as number)
  }
  if (prototype === RegExpPrototype) {
    const copy = new RegExp(value as RegExp)
    copy.lastIndex = (value as RegExp).lastIndex
    return copy
  }
  const ObjectId = (prototype as Any).constructor
  return new ObjectId((value as Any).toHexString())
}

/** Every object of `value` (admitted by `argsKey`), in walk order. */
export const objectsOf = (value: unknown, out: unknown[] = []): unknown[] => {
  if (value !== null && typeof value === 'object') {
    out.push(value)
    const prototype = getPrototypeOf(value)
    if (prototype === ArrayPrototype) {
      for (const item of value as unknown[]) {
        objectsOf(item, out)
      }
    } else if (prototype !== DatePrototype && prototype !== RegExpPrototype) {
      for (const key of Object.keys(value)) {
        objectsOf((value as Record<string, unknown>)[key], out)
      }
    }
  }
  return out
}

export const sameObjects = (a: unknown[], b: unknown[]) =>
  a.length === b.length && a.every((object, i) => object === b[i])

const objectPrototypeKeys = ownKeys(ObjectPrototype).length
const arrayPrototypeKeys = ownKeys(ArrayPrototype).length
const hasEnumerable = (prototype: object) =>
  ownKeys(prototype).some((key) => getOwnPropertyDescriptor(prototype, key)!.enumerable)
/** Whether `Object.prototype` / `Array.prototype` had an enumerable property when this loaded. */
const wasPolluted = hasEnumerable(ObjectPrototype) || hasEnumerable(ArrayPrototype)

/**
 * Whether `Object.prototype` and `Array.prototype` have the own properties they had when this
 * module loaded, which had no enumerable one (no prototype pollution: an inherited property the
 * pipeline could read on an argument, e.g. `val.relationTo`). Replacing a built-in function is
 * out of scope (like every other cache of the lane).
 */
export const prototypesIntact = () =>
  !wasPolluted &&
  ownKeys(ObjectPrototype).length === objectPrototypeKeys &&
  ownKeys(ArrayPrototype).length === arrayPrototypeKeys

const ids = new WeakMap<object, number>()
const symbolIDs = new Map<symbol, number>()
let nextID = 0

const symbolID = (symbol: symbol) => {
  let id = symbolIDs.get(symbol)
  if (id === undefined) {
    id = nextID++
    symbolIDs.set(symbol, id)
  }
  return id
}

/**
 * A text of a settings object (adapter collation, mongoose options) that changes whenever an own
 * property (string or symbol key) is added, removed or set: primitives by value, objects and
 * functions by identity plus, for plain data, their `argsKey`.
 */
export const settingsKey = (value: unknown, classes: readonly unknown[]): string | undefined => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return argsKey(value, classes)
  }
  let id = ids.get(value as object)
  if (id === undefined) {
    id = nextID++
    ids.set(value as object, id)
  }
  if (typeof value === 'function') {
    return `#${id}`
  }
  if (isProxy(value)) {
    return undefined
  }
  let key = `#${id}{`
  for (const name of ownKeys(value)) {
    const descriptor = getOwnPropertyDescriptor(value, name)!
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return undefined
    }
    const inner = settingsKey(descriptor.value, classes)
    if (inner === undefined) {
      return undefined
    }
    key += `${typeof name === 'symbol' ? `@${symbolID(name)}` : stringify(name)}:${inner},`
  }
  return `${key}}`
}
