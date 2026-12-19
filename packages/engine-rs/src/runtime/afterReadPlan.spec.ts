/**
 * `unpopulated` (afterReadPlan.ts) against upstream's `relationshipPopulationPromise` on fields it
 * does not load: the same doc reads and writes (traced through proxies) in the same order, the
 * same final doc, and its promise settling (or rejecting, with the same error) in the same
 * microtask job, pinned by probe chains that log every job around it.
 */
import { describe, expect, it } from 'vitest'

import { relationshipPopulationPromise } from '../../../payload/src/fields/hooks/afterRead/relationshipPopulationPromise.js'
import { unpopulated } from './afterReadPlan.js'

// indices of the `afterReadArgs` array (crates/payload-core-runtime after_read.rs `arg`)
const ARG_CURRENT_DEPTH = 2
const ARG_DEPTH = 3
const ARG_LOCALE = 10
const ARG_REQ = 13

const req = {
  payload: {
    collections: {
      media: { config: { slug: 'media', trash: true } },
      posts: { config: { slug: 'posts' } },
    },
  },
  payloadDataLoader: {
    load: () => {
      throw new Error('loaded')
    },
  },
}

type Case = {
  currentDepth?: number
  depth?: number
  doc: () => Record<string, unknown>
  field: Record<string, unknown>
  locale?: string
  name: string
  parentIsLocalized?: boolean
}

/** Wraps every non-array object of `value` in a proxy logging its operations into `log`. */
const trace = (value: unknown, log: string[], ids = new Map<object, unknown>()): any => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return value
  }
  if (ids.has(value)) {
    return ids.get(value)
  }
  if (Array.isArray(value)) {
    ids.set(value, value)
    for (let i = 0; i < value.length; i++) {
      if (i in value) {
        value[i] = trace(value[i], log, ids)
      }
    }
    return value
  }
  const id = ids.size
  const record = (op: string, key?: PropertyKey) => log.push(`${op} ${String(key)}#${id}`)
  const proxy = new Proxy(value as Record<PropertyKey, unknown>, {
    defineProperty: (target, key, descriptor) => {
      record('define', key)
      return Reflect.defineProperty(target, key, descriptor)
    },
    deleteProperty: (target, key) => {
      record('delete', key)
      return Reflect.deleteProperty(target, key)
    },
    get: (target, key, receiver) => {
      record('get', key)
      return Reflect.get(target, key, receiver)
    },
    getOwnPropertyDescriptor: (target, key) => {
      record('getOwnProperty', key)
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
    has: (target, key) => {
      record('has', key)
      return Reflect.has(target, key)
    },
    ownKeys: (target) => {
      record('ownKeys')
      return Reflect.ownKeys(target)
    },
    set: (target, key, newValue, receiver) => {
      record('set', key)
      return Reflect.set(target, key, newValue, receiver)
    },
  })
  ids.set(value, proxy)
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor && 'value' in descriptor && descriptor.writable) {
      ;(value as Record<string, unknown>)[key] = trace(descriptor.value, log, ids)
    }
  }
  return proxy
}

/** Logs each of `n` jobs of a chain of awaits. */
const probe = async (log: string[], name: string, n = 8) => {
  for (let i = 0; i < n; i++) {
    log.push(`${name}${i}`)
    await undefined
  }
}

/** `value`'s content, reading through getters (a getter that throws reads as its message). */
const snapshot = (value: unknown): unknown => {
  if (typeof value === 'bigint') {
    return `${value}n`
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return Array.from(value, (item, i) => (i in value ? snapshot(item) : '$hole'))
  }
  return Object.fromEntries(
    Object.keys(value).map((key) => {
      try {
        return [key, snapshot((value as Record<string, unknown>)[key])]
      } catch (error) {
        return [key, `$threw ${(error as Error).message}`]
      }
    }),
  )
}

const run = async (engine: 'rs' | 'ts', testCase: Case) => {
  const log: string[] = []
  const raw = testCase.doc()
  const siblingDoc = trace(raw, log)
  const currentDepth = testCase.currentDepth ?? 3
  const depth = testCase.depth ?? 2
  const locale = testCase.locale ?? 'en'
  const parentIsLocalized = testCase.parentIsLocalized ?? false
  void probe(log, 'before:')
  log.push('call')
  let promise: Promise<void>
  if (engine === 'ts') {
    promise = relationshipPopulationPromise({
      currentDepth,
      depth,
      draft: false,
      fallbackLocale: null as any,
      field: testCase.field as any,
      locale,
      overrideAccess: true,
      parentIsLocalized,
      req: req as any,
      showHiddenFields: false,
      siblingDoc,
    })
  } else {
    const c: any[] = []
    c[ARG_CURRENT_DEPTH] = currentDepth
    c[ARG_DEPTH] = depth
    c[ARG_LOCALE] = locale
    c[ARG_REQ] = req
    const fast = unpopulated(c, testCase.field, siblingDoc, parentIsLocalized)
    expect(fast, 'unpopulated handles the case').toBeInstanceOf(Promise)
    promise = fast!
  }
  log.push('returned')
  void probe(log, 'after:')
  promise.then(
    () => log.push('settled'),
    (error: Error) => log.push(`rejected ${error?.constructor?.name}: ${error?.message}`),
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  return { doc: snapshot(raw), log }
}

const relationship = { name: 'rel', type: 'relationship', relationTo: 'posts' }
const hasMany = { ...relationship, hasMany: true }
const polymorphic = { ...relationship, relationTo: ['posts', 'media'] }
const polymorphicMany = { ...polymorphic, hasMany: true }
const join = { name: 'rel', type: 'join', collection: 'posts', on: 'ref' }
const polymorphicJoin = { ...join, collection: ['posts', 'media'] }
const localized = { ...relationship, localized: true }
const localizedPolymorphic = { ...polymorphic, localized: true }

const throwing = (key: string, value: Record<string, unknown> = {}) =>
  Object.defineProperty(value, key, {
    enumerable: true,
    get() {
      throw new Error(`getter ${key}`)
    },
  })

const cases: Case[] = [
  { name: 'single id', doc: () => ({ rel: 'a' }), field: relationship },
  { name: 'single null', doc: () => ({ rel: null }), field: relationship },
  { name: 'single missing', doc: () => ({}), field: relationship },
  { name: 'single number id', doc: () => ({ rel: 7 }), field: relationship },
  { name: 'single boolean id', doc: () => ({ rel: true }), field: relationship },
  { name: 'single bigint id', doc: () => ({ rel: 7n }), field: relationship },
  { name: 'single object', doc: () => ({ rel: { id: 'a', title: 't' } }), field: relationship },
  {
    name: 'single unknown collection',
    doc: () => ({ rel: 'a' }),
    field: { ...relationship, relationTo: 'nope' },
  },
  {
    name: 'single trash collection',
    doc: () => ({ rel: 'a' }),
    field: { ...relationship, relationTo: 'media' },
  },
  { name: 'single upload', doc: () => ({ rel: 'a' }), field: { ...relationship, type: 'upload' } },
  {
    name: 'single maxDepth',
    currentDepth: 2,
    depth: 3,
    doc: () => ({ rel: 'a' }),
    field: { ...relationship, maxDepth: 1 },
  },
  {
    name: 'single depth 0',
    currentDepth: 1,
    depth: 0,
    doc: () => ({ rel: 'a' }),
    field: relationship,
  },
  { name: 'single getter throws', doc: () => throwing('rel'), field: relationship },
  { name: 'single frozen doc', doc: () => Object.freeze({ rel: 'a' }), field: relationship },
  {
    name: 'polymorphic',
    doc: () => ({ rel: { relationTo: 'posts', value: 'a' } }),
    field: polymorphic,
  },
  {
    name: 'polymorphic unknown collection',
    doc: () => ({ rel: { relationTo: 'nope', value: 'a' } }),
    field: polymorphic,
  },
  { name: 'polymorphic string', doc: () => ({ rel: 'a' }), field: polymorphic },
  {
    name: 'polymorphic frozen value',
    doc: () => ({ rel: Object.freeze({ relationTo: 'posts', value: 'a' }) }),
    field: polymorphic,
  },
  { name: 'hasMany ids', doc: () => ({ rel: ['a', 'b', 'c'] }), field: hasMany },
  { name: 'hasMany empty', doc: () => ({ rel: [] }), field: hasMany },
  { name: 'hasMany missing', doc: () => ({}), field: hasMany },
  { name: 'hasMany null', doc: () => ({ rel: null }), field: hasMany },
  { name: 'hasMany all null', doc: () => ({ rel: [null, null] }), field: hasMany },
  // eslint-disable-next-line no-sparse-arrays
  { name: 'hasMany holes', doc: () => ({ rel: [, 'a', null, , 0, 'b'] }), field: hasMany },
  {
    name: 'hasMany objects',
    doc: () => ({ rel: [{ id: 'a', title: 't' }, { title: 'no id' }, 'c', { id: 0 }] }),
    field: hasMany,
  },
  { name: 'hasMany docs object', doc: () => ({ rel: { docs: ['a', null] } }), field: hasMany },
  { name: 'hasMany frozen rows', doc: () => ({ rel: Object.freeze(['a', 'b']) }), field: hasMany },
  {
    name: 'hasMany row getter throws',
    doc: () => ({ rel: ['a', throwing('id'), null, throwing('id')] }),
    field: hasMany,
  },
  {
    name: 'hasMany row getter throws, frozen rows',
    doc: () => ({ rel: Object.freeze(['a', throwing('id')]) }),
    field: hasMany,
  },
  { name: 'hasMany getter throws', doc: () => throwing('rel'), field: hasMany },
  {
    name: 'polymorphic hasMany',
    doc: () => ({
      rel: [
        { relationTo: 'posts', value: 'a' },
        null,
        { relationTo: 'media', value: null },
        { relationTo: 'nope', value: 'x' },
        'str',
      ],
    }),
    field: polymorphicMany,
  },
  {
    name: 'polymorphic hasMany frozen row',
    doc: () => ({ rel: [Object.freeze({ relationTo: 'posts', value: 'a' }), 'b'] }),
    field: polymorphicMany,
  },
  {
    name: 'join',
    doc: () => ({ rel: { docs: ['a', { id: 'b' }, null], hasNextPage: false } }),
    field: join,
  },
  { name: 'join missing', doc: () => ({}), field: join },
  { name: 'join array', doc: () => ({ rel: ['a'] }), field: join },
  {
    name: 'polymorphic join',
    doc: () => ({ rel: { docs: [{ relationTo: 'posts', value: 'a' }, null] } }),
    field: polymorphicJoin,
  },
  {
    name: 'localized all',
    doc: () => ({ rel: { de: null, en: 'a', es: 0 } }),
    field: localized,
    locale: 'all',
    parentIsLocalized: true,
  },
  {
    name: 'localized all empty',
    doc: () => ({ rel: {} }),
    field: localized,
    locale: 'all',
    parentIsLocalized: true,
  },
  {
    name: 'localized all string',
    doc: () => ({ rel: 'a' }),
    field: localized,
    locale: 'all',
    parentIsLocalized: true,
  },
  {
    name: 'localized all null',
    doc: () => ({ rel: null }),
    field: localized,
    locale: 'all',
    parentIsLocalized: true,
  },
  {
    name: 'localized all locale getter throws',
    doc: () => ({ rel: throwing('de', { en: 'a' }) }),
    field: localized,
    locale: 'all',
    parentIsLocalized: true,
  },
  {
    name: 'localized all polymorphic with null',
    doc: () => ({ rel: { de: null, en: { relationTo: 'posts', value: 'a' } } }),
    field: localizedPolymorphic,
    locale: 'all',
    parentIsLocalized: true,
  },
  {
    name: 'localized all polymorphic',
    doc: () => ({ rel: { en: { relationTo: 'posts', value: 'a' } } }),
    field: localizedPolymorphic,
    locale: 'all',
    parentIsLocalized: true,
  },
  {
    name: 'localized flattened',
    doc: () => ({ rel: 'a' }),
    field: localized,
    parentIsLocalized: true,
  },
  {
    name: 'localized hasMany under a localized parent, all',
    doc: () => ({ rel: ['a', null] }),
    field: { ...hasMany, localized: true },
    locale: 'all',
    parentIsLocalized: true,
  },
]

describe('afterReadPlan unpopulated', () => {
  for (const testCase of cases) {
    it(`matches relationshipPopulationPromise: ${testCase.name}`, async () => {
      const ts = await run('ts', testCase)
      const rs = await run('rs', testCase)
      expect(ts.log).toContain('call')
      expect(ts.log.some((e) => e === 'settled' || e.startsWith('rejected'))).toBe(true)
      expect(rs).toEqual(ts)
    })
  }

  it('leaves fields it would load, and localized hasMany fields with locale all, to upstream', () => {
    const c: any[] = []
    c[ARG_CURRENT_DEPTH] = 1
    c[ARG_DEPTH] = 2
    c[ARG_LOCALE] = 'en'
    c[ARG_REQ] = req
    const log: string[] = []
    const doc = trace({ rel: 'a' }, log)
    expect(unpopulated(c, relationship, doc, false)).toBeUndefined()
    c[ARG_CURRENT_DEPTH] = 3
    c[ARG_LOCALE] = 'all'
    expect(unpopulated(c, { ...hasMany, localized: true }, doc, false)).toBeUndefined()
    expect(log).toEqual([])
  })
})
