/**
 * payload's `deepCopyObjectSimple` (utilities/deepCopyObject.ts) with the same reads, writes and
 * results, step for step, without its per-property `setClonedValue({ key, target, value })` call:
 * a property that the fresh target does not inherit is written with an ordinary assignment, which
 * is the `Reflect.set` that `setClonedValue` makes there (the same OrdinarySet, and it cannot fail
 * on a fresh extensible object); `__proto__` and inherited keys get the same `defineProperty`.
 * About 2.5x faster on stored documents.
 */
import { deepCopyObjectSimple as upstreamDeepCopyObjectSimple } from '../../../payload/src/utilities/deepCopyObject.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- JSON values of any shape, typed by the export */
type Any = any

const copy: typeof upstreamDeepCopyObjectSimple = (value: Any, filterUndefined = false) => {
  if (typeof value !== 'object' || value === null) {
    return value
  } else if (Array.isArray(value)) {
    const clone = new Array(value.length)

    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) {
        continue
      }

      const element = value[index]
      const cloned =
        typeof element !== 'object' || element === null ? element : copy(element, filterUndefined)
      if (!Object.hasOwn(clone, index) && index in clone) {
        Object.defineProperty(clone, index, {
          configurable: true,
          enumerable: true,
          value: cloned,
          writable: true,
        })
      } else {
        clone[index] = cloned
      }
    }

    return clone
  } else {
    if (value instanceof Date) {
      return new Date(value)
    }
    if ('_bsontype' in value && typeof value.toHexString === 'function') {
      return value.toHexString()
    }
    const ret: Record<string, Any> = {}
    for (const k of Object.keys(value)) {
      const v = value[k]
      if (filterUndefined && v === undefined) {
        continue
      }
      const cloned = typeof v !== 'object' || v === null ? v : copy(v, filterUndefined)
      if (k === '__proto__' || (!Object.hasOwn(ret, k) && k in ret)) {
        Object.defineProperty(ret, k, {
          configurable: true,
          enumerable: true,
          value: cloned,
          writable: true,
        })
      } else {
        ret[k] = cloned
      }
    }
    return ret
  }
}

/** `PAYLOAD_RS_DEEP_COPY=upstream`: payload's own function (measurement). */
export const deepCopyObjectSimple =
  process.env.PAYLOAD_RS_DEEP_COPY === 'upstream' ? upstreamDeepCopyObjectSimple : copy
