/**
 * Differential corpus of the function compiler (crates/payload-fn-ir,
 * packages/engine-rs/src/compile): every case is compiled, then evaluated in Rust and called as
 * the real JS function on each argument set. Whenever the compiled evaluation returns a value it
 * must equal the JS result exactly (key order, `-0`, `NaN`, `undefined` properties); a bail is
 * always allowed (the real function then runs), but the `bails` column records how often.
 */
import { expect } from 'vitest'

import type { CompiledResult } from '../../../packages/engine-rs/src/compile/native.js'
import type { ArgSpec, CaptureSpec } from '../../../packages/engine-rs/src/compile/snapshot.js'

import {
  compileFunction,
  evaluateCompiled,
  installCompileGuards,
  isConstantCall,
} from '../../../packages/engine-rs/src/compile/index.js'
import { getFnIr } from '../../../packages/engine-rs/src/compile/native.js'
import {
  argsSnapshotText,
  capturedRequest,
  emptyCaptureSpec,
  encodeSnapshot,
  internCaptureSpec,
  requestSnapshotText,
  snapshotArgs,
  snapshotRequest,
} from '../../../packages/engine-rs/src/compile/snapshot.js'
import { callUserFunction } from '../../../packages/payload/src/utilities/callUserFunction.js'
import { test } from '../../__helpers/int/vitest.js'
import * as helpers from './helpers.js'
import { asyncIsAdmin, checkRole, isAdmin, roles, slugify, tenantField } from './helpers.js'

type Case = {
  args: unknown[][]
  /** `false`: the function must not compile (with this reason, when a string). */
  compiles?: false | string
  fn: Function
  name: string
}

const req = (user: unknown, extra: Record<string, unknown> = {}) => ({
  context: {},
  fallbackLocale: 'en',
  locale: 'en',
  payload: { find: () => ({ docs: [] }) },
  query: {},
  t: (key: string) => key,
  user,
  ...extra,
})

const admin = { id: 1, collection: 'users', roles: ['admin'] }
const editor = { id: 'abc', collection: 'users', roles: ['editor'] }
const users = [null, undefined, admin, editor, { id: 3 }, { id: 4, roles: [] }]
const accessArgs = users.map((user) => [{ id: undefined, data: undefined, req: req(user) }])

// A webpack / turbopack style module object: getters on a `Module`-tagged object, called as
// `(0, ns.fn)(...)`. The function is created where the namespace is a closure variable.
const webpackNamespace = (() => {
  const ns: Record<string, unknown> = {}
  Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' })
  Object.defineProperty(ns, '__esModule', { value: true })
  Object.defineProperty(ns, 'checkRole', { enumerable: true, get: () => checkRole })
  return ns
})()
// oxlint-disable-next-line typescript/no-implied-eval
const bundledAccess = new Function(
  '_access_checkRole__WEBPACK_IMPORTED_MODULE_0__',
  `return ({ req: { user } }) => { if (user) return (0, _access_checkRole__WEBPACK_IMPORTED_MODULE_0__.checkRole)(['admin'], user); return false }`,
)(webpackNamespace) as Function
// Turbopack: a null-prototype namespace with getters, members read with string keys.
const turbopackNamespace = (() => {
  const ns = Object.create(null) as Record<string, unknown>
  Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' })
  Object.defineProperty(ns, 'checkRole', { enumerable: true, get: () => checkRole })
  Object.defineProperty(ns, 'roles', { enumerable: true, get: () => roles })
  return ns
})()
// oxlint-disable-next-line typescript/no-implied-eval
const turbopackAccess = new Function(
  '__TURBOPACK__imported__module__access__',
  `return ({ req }) => (0, __TURBOPACK__imported__module__access__["checkRole"])([__TURBOPACK__imported__module__access__["roles"].editor], req.user)`,
)(turbopackNamespace) as Function
// esbuild / rollup scope hoisting: helpers are plain variables of the bundle's scope.
// oxlint-disable-next-line typescript/no-implied-eval
const hoistedAccess = new Function(`
  function checkRole2(allRoles = [], user) {
    return Boolean(user && allRoles.some((role) => user.roles?.includes(role)))
  }
  var isAdmin2 = (user) => checkRole2(["admin"], user);
  return ({ req: { user } }) => isAdmin2(user) || (user ? { owner: { equals: user.id } } : false)
`)() as Function

const factory =
  (field: string) =>
  ({ req: { user } }: any) =>
    user ? { [field]: { equals: user.id } } : false

/** Payload's authorship hook helpers (fields/baseFields/authorship): their arguments passed whole. */
const isNewDoc = (context: any) => context._isNewDoc === true
const wasSubmitted = (name: string, context: any) => context._submitted?.[name] === true
const userToRelation = (r: any) =>
  r.user?.collection && r.user.id !== undefined && r.user.id !== null
    ? { relationTo: r.user.collection, value: r.user.id }
    : undefined
const hasTitle = (data: any) => typeof data?.title === 'string'

/** A large value the functions do not read (left out of their partial snapshots). */
const big = Array.from({ length: 200 }, (_, i) => ({ i, nested: { s: `v${i}` } }))

/** A sanitized collection config's shape: functions, arrays of fields, nested objects. */
const sanitizedCollection = {
  config: {
    access: { read: () => true, update: ({ req: r }: any) => Boolean(r.user) },
    fields: Array.from({ length: 40 }, (_, i) => ({
      name: `f${i}`,
      admin: { position: 'main' },
      hooks: { beforeChange: [({ value }: any) => value] },
      type: 'text',
    })),
    hooks: { afterRead: [], beforeChange: [() => undefined] },
    labels: { plural: 'Posts', singular: 'Post' },
    slug: 'posts',
    versions: { drafts: { autosave: false } },
  },
  customIDType: undefined,
}

/** A collection whose config has an accessor: the whole snapshot of it is opaque. */
const collectionWithGetter = {
  config: Object.defineProperty({ ...sanitizedCollection.config }, 'computed', {
    enumerable: true,
    get: () => 1,
  }),
}

/** Captured once, never mutated: an argument-free function reading it is a constant. */
const constantOptions = { isOpen: true, stages: ['draft', 'published'] }

const cases: Case[] = [
  { name: 'anyone', fn: () => true, args: [[]] },
  { name: 'anyone (access arguments)', fn: () => true, args: accessArgs },
  {
    name: 'constant where',
    fn: () => ({ stage: { not_equals: 'archived' } }),
    args: accessArgs,
  },
  // eslint-disable-next-line no-empty-pattern -- the pattern reads nothing of its argument
  { name: 'empty object pattern', fn: ({}: any) => 1, args: accessArgs },
  {
    name: 'constant from captured options',
    fn: () => (constantOptions.isOpen ? { stage: { in: constantOptions.stages } } : false),
    args: accessArgs,
  },
  {
    name: 'argument-free with a helper',
    fn: () => slugify('Hello World') === 'hello-world',
    args: accessArgs,
  },
  { name: 'authenticated', fn: ({ req: { user } }: any) => Boolean(user), args: accessArgs },
  {
    name: 'authenticatedOrPublished',
    fn: ({ req: { user } }: any) => {
      if (user) {
        return true
      }
      return { _status: { equals: 'published' } }
    },
    args: accessArgs,
  },
  {
    name: 'adminOrSelf (imported helper)',
    fn: ({ req: { user } }: any) => {
      if (user) {
        if (checkRole(['admin'], user)) {
          return true
        }
        return { id: { equals: user.id } }
      }
      return false
    },
    args: accessArgs,
  },
  {
    name: 'isDocumentOwner (req.user?.id)',
    fn: ({ req }: any) => {
      if (req.user && checkRole(['admin'], req.user)) {
        return true
      }
      if (req.user?.id) {
        return { customer: { equals: req.user.id } }
      }
      return false
    },
    args: accessArgs,
  },
  {
    name: 'namespace import',
    fn: ({ req }: any) => helpers.checkRole(['editor'], req.user),
    args: accessArgs,
  },
  { name: 'bundled (webpack namespace)', fn: bundledAccess, args: accessArgs },
  { name: 'bundled (turbopack namespace)', fn: turbopackAccess, args: accessArgs },
  { name: 'bundled (scope hoisting)', fn: hoistedAccess, args: accessArgs },
  { name: 'closure factory', fn: factory(tenantField), args: accessArgs },
  {
    name: 'function declaration helper',
    fn: ({ req }: any) => isAdmin(req.user),
    args: accessArgs,
  },
  {
    name: 'captured object member',
    fn: ({ req }: any) => req.user?.roles?.includes(roles.editor) ?? false,
    args: accessArgs,
  },
  {
    name: 'async with await of an async helper',
    fn: async ({ req }: any) => {
      const ok = await asyncIsAdmin(req.user)
      return ok ? true : { owner: { equals: req.user?.id ?? null } }
    },
    args: accessArgs,
  },
  {
    name: 'method shorthand',
    fn: {
      read({ req }: any) {
        return !!req.user
      },
    }.read,
    args: accessArgs,
  },
  {
    name: 'field access with doc / siblingData',
    fn: ({ doc, req, siblingData }: any) =>
      req.user?.id === doc?.owner || siblingData?.public === true,
    args: [
      [{ doc: { owner: 1 }, req: req(admin), siblingData: {} }],
      [{ doc: { owner: 2 }, req: req(admin), siblingData: { public: true } }],
      [{ doc: undefined, req: req(null), siblingData: undefined }],
    ],
  },
  {
    name: 'slug hook (regexp replace, imported)',
    fn: ({ value, data }: any) =>
      typeof value === 'string' ? slugify(value) : slugify(String(data?.title ?? '')),
    args: [
      [{ value: 'Hello World!' }],
      [{ value: undefined, data: { title: 'Ünïcode Títle 2' } }],
      [{ value: 42, data: {} }],
    ],
  },
  {
    name: 'trim hook',
    fn: ({ value }: any) => value?.trim(),
    args: [[{ value: '  a b  ' }], [{ value: ' ﻿x ' }], [{ value: undefined }], [{ value: 1 }]],
  },
  {
    name: 'validator (value, options)',
    fn: (value: any, { siblingData }: any) => {
      if (!value && siblingData?.required) {
        return 'This field is required'
      }
      if (typeof value === 'string' && value.length > 10) {
        return `Too long: ${value.length} > 10`
      }
      return true
    },
    args: [
      ['', { req: req(null), siblingData: { required: true } }],
      ['short', { req: req(null), siblingData: {} }],
      ['way too long string', { req: req(null), siblingData: {} }],
      ['😀😀😀😀😀😀', { req: req(null), siblingData: {} }],
    ],
  },
  {
    name: 'numbers and coercion',
    fn: (a: any, b: any) => [
      a + b,
      a - b,
      a * b,
      a / b,
      a % b,
      a == b,
      a < b,
      `${a}${b}`,
      typeof a,
      -a,
      +b,
    ],
    args: [
      [1, 2],
      [0.1, 0.2],
      ['3', 4],
      [-0, 0],
      [null, undefined],
      [true, '1'],
      [1e21, 7],
      ['', ' '],
      ['b', 'a'],
      [NaN, NaN],
    ],
  },
  {
    name: 'object literal key order and spread',
    fn: ({ data }: any) => ({ z: 1, ...data, 10: 'ten', a: data?.a, 2: 'two' }),
    args: [[{ data: { b: 1, 1: 'one', a: 0 } }], [{ data: undefined }], [{ data: { z: 9 } }]],
  },
  {
    name: 'array methods',
    fn: ({ data }: any) => ({
      every: data.items.every((i: any) => i.n > 0),
      filtered: data.items.filter((i: any) => i.n % 2 === 0).map((i: any) => i.n),
      found: data.items.find((i: any) => i.n === 3) ?? null,
      idx: data.items.findIndex((i: any) => i.n === 3),
      joined: data.items.map((i: any) => i.n).join('-'),
      keys: Object.keys(data.items[0] ?? {}),
      bool: data.flags.filter(Boolean),
    }),
    args: [
      [{ data: { flags: [0, 1, '', 'x', null], items: [{ n: 1 }, { n: 2 }, { n: 3 }] } }],
      [{ data: { flags: [], items: [] } }],
    ],
  },
  {
    name: 'switch on operation',
    fn: ({ operation, req }: any) => {
      switch (operation) {
        case 'create':
          return Boolean(req.user)
        case 'update':
        case 'delete':
          return checkRole(['admin'], req.user)
        default:
          return true
      }
    },
    args: ['create', 'update', 'delete', 'read'].flatMap((operation) =>
      [null, admin, editor].map((user) => [{ operation, req: req(user) }]),
    ),
  },
  {
    name: 'let reassignment',
    fn: ({ req }: any) => {
      let result: any = false
      if (req.user) {
        result = { owner: { equals: req.user.id } }
      }
      if (checkRole(['admin'], req.user)) {
        result = true
      }
      return result
    },
    args: accessArgs,
  },
  {
    name: 'reads req.locale and req.context',
    fn: ({ req }: any) => (req.context?.skip ? true : { locale: { equals: req.locale } }),
    args: [[{ req: req(null) }], [{ req: req(null, { context: { skip: 1 }, locale: 'de' }) }]],
  },
  {
    name: 'throws for some inputs',
    fn: ({ req }: any) => {
      if (!req.user) {
        throw new Error('nope')
      }
      return true
    },
    args: accessArgs,
  },
  {
    name: 'req.headers (Headers get / has) and req.method',
    fn: ({ req }: any) =>
      req.headers.get('X-Tenant') === 'a' ||
      (req.headers.has('authorization') && req.method === 'POST'),
    args: [
      [{ req: req(null, { headers: new Headers({ 'x-tenant': 'a' }) }) }],
      [{ req: req(null, { headers: new Headers({ Authorization: 'JWT 1' }), method: 'POST' }) }],
      [{ req: req(null, { headers: new Headers() }) }],
      // A REST request: `headers` / `method` are the Request.prototype getters.
      [
        {
          req: Object.assign(
            new Request('http://x/api', { headers: { authorization: 'a' }, method: 'POST' }),
            { user: null },
          ),
        },
      ],
    ],
  },
  {
    name: 'req.headers combined values',
    fn: ({ req }: any) => req.headers.get('accept'),
    args: [
      [
        {
          req: req(null, {
            headers: new Headers([
              ['accept', 'a'],
              ['Accept', 'b'],
            ]),
          }),
        },
      ],
    ],
  },
  {
    name: 'req.operation',
    fn: ({ req }: any) => (req.operation === 'validate' ? Boolean(req.user) : true),
    args: [
      [{ req: req(null, { operation: 'validate' }) }],
      [{ req: req(admin, { operation: 'validate' }) }],
      [{ req: req(null) }],
    ],
  },
  // What a function reads of its other arguments (`argReads`): a sanitized collection config, a
  // field, deep data paths, destructured or non-destructured parameters, whole values passed on.
  {
    name: 'authorship hook (setCreatedBy shape)',
    fn: ({ collection, context, data, operation, overrideAccess, previousValue, req }: any) => {
      const isFirstWrite =
        operation === 'create' || ((operation === 'validate' || !collection) && isNewDoc(context))
      if (!isFirstWrite) {
        return previousValue
      }
      if (overrideAccess && wasSubmitted('createdBy', context)) {
        return data?.createdBy
      }
      return userToRelation(req) ?? previousValue
    },
    args: [
      ['create', 'update', 'validate'].flatMap((operation) =>
        [sanitizedCollection, undefined, collectionWithGetter].flatMap((collection) =>
          [null, admin].map((user) => [
            {
              collection,
              context: { _isNewDoc: operation === 'validate' },
              data: { createdBy: { relationTo: 'users', value: 9 }, title: 'x' },
              operation,
              overrideAccess: false,
              previousValue: { relationTo: 'users', value: 2 },
              req: req(user),
            },
          ]),
        ),
      ),
      [
        [
          {
            collection: null,
            context: { _isNewDoc: true, _submitted: { createdBy: true } },
            data: { createdBy: { relationTo: 'users', value: 9 } },
            operation: 'update',
            overrideAccess: true,
            previousValue: undefined,
            req: req(admin),
          },
        ],
      ],
    ].flat(),
  },
  {
    name: 'deep collection config read',
    fn: ({ collection }: any) =>
      collection.config.versions?.drafts ? collection.config.slug : collection.config.labels.plural,
    args: [
      [{ collection: sanitizedCollection }],
      [{ collection: { config: { ...sanitizedCollection.config, versions: undefined } } }],
      [{ collection: collectionWithGetter }],
      [
        {
          collection: new (class Collection {
            config = sanitizedCollection.config
          })(),
        },
      ],
      [{ collection: { config: Object.create(null) } }],
    ],
  },
  {
    name: 'field config read (destructured)',
    fn: ({ field: { admin: fieldAdmin, name }, value }: any) =>
      fieldAdmin?.readOnly ? `${name}:${value}` : (fieldAdmin?.position ?? 'main'),
    args: [
      [{ field: { admin: { readOnly: true }, hooks: { a: [() => 1] }, name: 'title' }, value: 1 }],
      [{ field: { admin: { position: 'sidebar' }, name: 'title', type: 'text' }, value: 2 }],
      [{ field: { name: 'x' }, value: undefined }],
      [{ field: { admin: [true], name: 'y' }, value: 3 }],
    ],
  },
  {
    name: 'deep data paths',
    fn: ({ data, siblingData }: any) =>
      data?.group?.inner?.value > 1 ? data.group.inner.label : (siblingData?.title ?? null),
    args: [
      [{ data: { group: { inner: { label: 'L', value: 2 } }, other: big }, siblingData: {} }],
      [{ data: { group: { inner: { value: 0 } } }, siblingData: { title: 't' } }],
      [{ data: { group: null }, siblingData: undefined }],
      [{ data: { group: { inner: [1] } }, siblingData: { title: 'arr' } }],
      [{ data: undefined, siblingData: { title: 'no data' } }],
    ],
  },
  {
    name: 'nested destructuring',
    fn: ({
      data: {
        meta: { title },
      },
      req: {
        user: { roles },
      },
    }: any) => (roles?.includes('admin') ? (title ?? 'untitled') : null),
    args: [
      [{ data: { meta: { title: 't', other: big } }, req: req(admin) }],
      [{ data: { meta: {} }, req: req(admin) }],
      [{ data: { meta: { title: 't' } }, req: req(editor) }],
      [{ data: { meta: null }, req: req(admin) }],
    ],
  },
  {
    name: 'parameter not destructured',
    fn: (args: any) => args.operation === 'update' && Boolean(args.data?.meta?.title),
    args: [
      [{ data: { meta: { title: 'm' }, other: big }, operation: 'update', req: req(null) }],
      [{ data: { meta: {} }, operation: 'update' }],
      [{ data: undefined, operation: 'create' }],
    ],
  },
  {
    name: 'destructured through a local',
    fn: (args: any) => {
      const {
        data: { meta },
      } = args
      const doc = args.originalDoc
      return meta?.title?.trim() ?? doc?.meta?.title ?? null
    },
    args: [
      [{ data: { meta: { title: ' t ' } }, originalDoc: { meta: { title: 'o' } } }],
      [{ data: { meta: {} }, originalDoc: { meta: { title: 'o' }, other: big } }],
      [{ data: {}, originalDoc: undefined }],
    ],
  },
  {
    name: 'parameter passed whole to a helper',
    fn: ({ data, req: _req, siblingData }: any) => hasTitle(data) && Boolean(siblingData?.x?.y),
    args: [
      [{ data: { title: 'a', other: big }, req: req(admin), siblingData: { x: { y: 1 } } }],
      [{ data: {}, siblingData: { x: { y: 1 } } }],
      [{ data: { title: 'a' }, siblingData: { x: null } }],
    ],
  },
  {
    name: 'validator options read deep',
    fn: (value: any, { data, siblingData }: any) =>
      value === data?.a?.b ? true : (siblingData?.c?.message ?? value),
    args: [
      [1, { data: { a: { b: 1 } }, req: req(null), siblingData: {} }],
      [2, { data: { a: { b: 1 } }, siblingData: { c: { message: 'no' } } }],
      [{ x: 1 }, { data: { a: {} }, siblingData: { c: {} } }],
    ],
  },
  // Rejected shapes.
  {
    name: 'req.payload call',
    compiles: 'reads req.payload.find',
    fn: async ({ req }: any) => (await req.payload.find({})).docs.length > 0,
    args: accessArgs,
  },
  {
    name: 'payload config read through req (withBaseAccess shape)',
    fn: async (args: any) => {
      const accessArgs = { ...args, slug: 'posts' }
      const { baseAccess } = args.req.payload.config
      if (!baseAccess?.collections?.read) {
        return checkRole(['admin'], accessArgs.req.user) || { slug: { equals: accessArgs.slug } }
      }
      return false
    },
    args: users.map((user) => [
      {
        id: undefined,
        req: { ...req(user), payload: { config: { admin: {}, baseAccess: undefined } } },
      },
    ]),
  },
  {
    name: 'this',
    compiles: 'this',
    fn(this: any) {
      return this?.x
    },
    args: [[]],
  },
  {
    name: 'loop',
    compiles: 'loop',
    fn: (a: any[]) => {
      for (const x of a) {
        if (x) {
          return x
        }
      }
      return null
    },
    args: [[[1]]],
  },
  {
    name: 'mutates data',
    compiles: 'assignment to a property or pattern',
    fn: ({ data }: any) => {
      data.x = 1
      return data
    },
    args: [[{ data: {} }]],
  },
  { name: 'Date', compiles: 'new expression', fn: () => new Date().getTime(), args: [[]] },
  {
    name: 'opt-out',
    compiles: 'opted out (skipCompilation)',
    fn: (args: any) => {
      args.skipCompilation?.()
      return true
    },
    args: [[{ skipCompilation: () => {} }]],
  },
]

const strictEqual = (a: unknown, b: unknown): boolean => {
  if (typeof a === 'number' && typeof b === 'number') {
    return Object.is(a, b)
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return a === b
  }
  if (
    Array.isArray(a) !== Array.isArray(b) ||
    Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)
  ) {
    return false
  }
  const ka = Reflect.ownKeys(a)
  const kb = Reflect.ownKeys(b)
  return (
    ka.length === kb.length &&
    ka.every((k, i) => k === kb[i] && strictEqual((a as any)[k], (b as any)[k]))
  )
}

type JsOutcome = { error: unknown; ok: false } | { ok: true; value: unknown }

/**
 * Why evaluating `compiled` on the part of `args` that `reqReads` / `argReads` report is not
 * exact, or `undefined`: where the whole snapshot evaluates, the part must too, to the same value
 * (the analysis may not leave out a read), and wherever the part evaluates (also where the whole
 * snapshot bails: an accessor it would make opaque), the JS result. The lanes' JSON text
 * (`argsSnapshotText`) evaluates like the snapshot objects.
 */
const partFailure = (
  compiled: { argKeys: (null | string[])[]; id: number },
  args: unknown[],
  js: JsOutcome,
  reqReads: CaptureSpec[],
  argReads: ArgSpec[],
) => {
  const fnIr = getFnIr()
  const value = (result: CompiledResult | null | string) =>
    typeof result === 'string' || result === null
      ? { bail: String(result) }
      : { value: fnIr.fnIrResultToJs(result) }
  const whole = value(fnIr.fnIrEvaluate(compiled.id, snapshotArgs(args, compiled.argKeys)))
  const part = value(
    fnIr.fnIrEvaluate(compiled.id, snapshotArgs(args, compiled.argKeys, reqReads, argReads)),
  )
  const partText = value(
    fnIr.fnIrEvaluateText(
      compiled.id,
      argsSnapshotText(args, compiled.argKeys, undefined, reqReads, argReads),
    ),
  )
  if ('bail' in part !== 'bail' in partText || !strictEqual(part.value, partText.value)) {
    return `text ${JSON.stringify(partText)} / snapshot ${JSON.stringify(part)}`
  }
  if ('value' in whole && !('value' in part && strictEqual(part.value, whole.value))) {
    return `part ${JSON.stringify(part)} / whole ${JSON.stringify(whole)}`
  }
  if ('value' in part && !(js.ok && strictEqual(part.value, js.value))) {
    return `part ${JSON.stringify(part)} / js ${js.ok ? JSON.stringify(js.value) : 'threw'}`
  }
  return undefined
}

/**
 * Specs that each drop one read of `spec` (a member and what is below it, or a whole use made a
 * test of presence), for the mutant check.
 */
const specMutants = (spec: ArgSpec): { mutant: ArgSpec; what: string }[] => {
  if (spec === true) {
    return [{ mutant: {}, what: 'whole -> presence' }]
  }
  return Object.entries(spec).flatMap(([key, sub]) => [
    { mutant: omitKey(spec, key), what: `drops ${key}` },
    ...specMutants(sub).map(({ mutant, what }) => ({
      mutant: { ...spec, [key]: mutant },
      what: `${key}: ${what}`,
    })),
  ])
}

const omitKey = (spec: CaptureSpec, key: string): CaptureSpec =>
  Object.fromEntries(Object.entries(spec).filter(([k]) => k !== key))

const runJs = async (fn: Function, args: unknown[]): Promise<JsOutcome> => {
  try {
    return { ok: true as const, value: await fn(...args) }
  } catch (error) {
    return { error, ok: false as const }
  }
}

test.suite('fn-compile corpus', {}, () => {
  for (const c of cases) {
    test(`should evaluate "${c.name}" exactly like JS`, async () => {
      const compiled = compileFunction(c.fn, c.name)
      if (c.compiles !== undefined) {
        expect(compiled.ok).toBe(false)
        if (typeof c.compiles === 'string' && !compiled.ok) {
          expect(compiled.reason).toBe(c.compiles)
        }
        return
      }
      expect(compiled).toMatchObject({ ok: true })
      for (const args of c.args) {
        const js = await runJs(c.fn, args)
        const rs = evaluateCompiled(c.fn, args)
        if (!rs.ok) {
          // Bails are allowed; a JS throw must bail.
          if (process.env.FN_COMPILE_CORPUS_VERBOSE) {
            process.stdout.write(
              `[corpus] ${c.name}: bail (${rs.reason}) js ${js.ok ? 'ok' : 'threw'}\n`,
            )
          }
          continue
        }
        expect(js.ok, `${c.name}: JS threw but Rust returned ${JSON.stringify(rs.value)}`).toBe(
          true,
        )
        if (js.ok && !strictEqual(rs.value, js.value)) {
          throw new Error(
            `${c.name} ${JSON.stringify(args.map((a) => ((a as any)?.req ? { ...(a as any), req: '<req>' } : a)))}: compiled ${JSON.stringify(rs.value)} !== js ${JSON.stringify(js.value)}`,
          )
        }
      }
    })
  }

  test('should evaluate argument-free functions to one value (evaluateOnLane constants)', () => {
    const fnIr = getFnIr()
    const constants: string[] = []
    for (const c of cases) {
      const compiled = compileFunction(c.fn, c.name)
      if (!compiled.ok) {
        continue
      }
      const constantArgs = c.args.filter((args) => isConstantCall(compiled, args))
      if (constantArgs.length === 0) {
        continue
      }
      constants.push(c.name)
      // what a lane evaluates (`argsSnapshotText`'s JSON) gives one value or one bail for every
      // argument set
      const outcomes = constantArgs.map((args) => {
        const result = fnIr.fnIrEvaluateText(
          compiled.id,
          argsSnapshotText(args, compiled.argKeys, undefined, compiled.reqReads),
        )
        return typeof result === 'string' || result === null ? result : fnIr.fnIrResultToJs(result)
      })
      for (const outcome of outcomes) {
        expect(strictEqual(outcome, outcomes[0]), c.name).toBe(true)
      }
    }
    expect(constants).toEqual(
      expect.arrayContaining([
        'anyone',
        'anyone (access arguments)',
        'constant where',
        'empty object pattern',
        'constant from captured options',
      ]),
    )
    // its evaluation also depends on the helper's activity
    expect(constants).not.toContain('argument-free with a helper')
    const withHelper = compileFunction(
      cases.find((c) => c.name === 'argument-free with a helper')!.fn,
    )
    expect(withHelper).toMatchObject({ callsHelpers: true, ok: true })
    // a parameter read, or an argument that destructuring would throw on, is not constant
    const reads = compileFunction(({ req }: any) => Boolean(req))
    expect(reads.ok && isConstantCall(reads, accessArgs[0]!)).toBe(false)
    // eslint-disable-next-line no-empty-pattern -- the pattern reads nothing of its argument
    const pattern = compileFunction(({}: any) => 1)
    expect(pattern.ok && isConstantCall(pattern, [undefined])).toBe(false)
    expect(pattern.ok && isConstantCall(pattern, [{}])).toBe(true)
  })

  test('should not bail on the template shapes', () => {
    for (const name of [
      'authenticated',
      'adminOrSelf (imported helper)',
      'bundled (webpack namespace)',
      'bundled (turbopack namespace)',
      'bundled (scope hoisting)',
      'req.headers (Headers get / has) and req.method',
      'req.operation',
    ]) {
      const c = cases.find((x) => x.name === name)!
      for (const args of c.args) {
        expect(evaluateCompiled(c.fn, args)).toMatchObject({ ok: true })
      }
    }
  })

  test('should evaluate on the part of the arguments the compiler reports as on the whole snapshot', async () => {
    let reducedReq = 0
    let reducedArgs = 0
    for (const c of cases) {
      const compiled = compileFunction(c.fn, c.name)
      if (!compiled.ok) {
        continue
      }
      for (const args of c.args) {
        const failure = partFailure(
          compiled,
          args,
          await runJs(c.fn, args),
          compiled.reqReads,
          compiled.argReads,
        )
        expect(failure, c.name).toBeUndefined()
      }
      if (compiled.reqReads.some((spec) => spec !== capturedRequest)) {
        reducedReq++
      }
      if (compiled.argReads.some((spec) => spec !== true)) {
        reducedArgs++
      }
    }
    expect(reducedReq).toBeGreaterThan(10)
    expect(reducedArgs).toBeGreaterThan(20)
  })

  test('should catch an analysis that drops a read (mutants of the reported parts)', async () => {
    let mutants = 0
    const survivors: string[] = []
    for (const c of cases) {
      const compiled = compileFunction(c.fn, c.name)
      if (!compiled.ok) {
        continue
      }
      const js = await Promise.all(c.args.map((args) => runJs(c.fn, args)))
      const text = (args: unknown[], reqReads: CaptureSpec[], argReads: ArgSpec[]) =>
        argsSnapshotText(args, compiled.argKeys, undefined, reqReads, argReads)
      const variants = [
        ...compiled.argReads.flatMap((spec, i) =>
          specMutants(spec).map(({ mutant, what }) => ({
            argReads: compiled.argReads.map((s, j) => (j === i ? mutant : s)),
            reqReads: compiled.reqReads,
            what: `argument ${i}: ${what}`,
          })),
        ),
        ...compiled.reqReads.flatMap((spec, i) =>
          // the whole capture is no report of reads (a use of `req` as a whole value)
          (spec === capturedRequest ? [] : specMutants(spec)).map(({ mutant, what }) => ({
            argReads: compiled.argReads,
            reqReads: compiled.reqReads.map((s, j) =>
              j === i ? (mutant === true ? capturedRequest : mutant) : s,
            ),
            what: `req of argument ${i}: ${what}`,
          })),
        ),
      ]
      for (const variant of variants) {
        // equivalent on these arguments: the mutant snapshots the same
        if (
          c.args.every(
            (args) =>
              text(args, variant.reqReads, variant.argReads) ===
              text(args, compiled.reqReads, compiled.argReads),
          )
        ) {
          continue
        }
        mutants++
        const isKilled = c.args.some(
          (args, k) =>
            partFailure(compiled, args, js[k]!, variant.reqReads, variant.argReads) !== undefined,
        )
        if (!isKilled) {
          survivors.push(`${c.name}: ${variant.what}`)
        }
      }
    }
    expect(survivors).toEqual([])
    expect(mutants).toBeGreaterThan(40)
  })

  test('should de-optimise a function whose captured binding was reassigned (guard mode)', async () => {
    const read = () => helpers.readsMutable() === 1
    const config = {
      collections: [{ access: { read }, fields: [], hooks: {}, slug: 'c' }],
      globals: [],
    }
    process.env.PAYLOAD_FN_COMPILE_GUARD ??= 'all'
    const result = installCompileGuards(config)
    expect(result).toEqual({ compiled: 1, total: 1 })
    // The config keeps the user's own function: verification happens at the call site.
    expect(config.collections[0]!.access.read).toBe(read)
    expect(callUserFunction(read, undefined, [], 'read')).toBe(true)
    helpers.bumpMutable()
    const errors: string[] = []
    const write = process.stderr.write
    process.stderr.write = ((chunk: string) => errors.push(String(chunk))) as typeof write
    try {
      expect(callUserFunction(read, undefined, [], 'read')).toBe(false)
    } finally {
      process.stderr.write = write
    }
    expect(errors.join('')).toContain('MISMATCH')
    const compiled = compileFunction(read)
    expect(compiled.ok && getFnIr().fnIrIsActive(compiled.id)).toBe(false)
  })

  test('should write request and argument snapshots as the JSON of encodeSnapshot', () => {
    const cyclic: Record<string, unknown> = { name: 'cyclic' }
    cyclic.self = cyclic
    const shared = { id: 'shared' }
    const withGetter = Object.defineProperty({ a: 1 }, 'b', { enumerable: true, get: () => 2 })
    const hidden = Object.defineProperty({ a: 1 }, 'b', { enumerable: false, value: 2 })
    const nullProto = Object.assign(Object.create(null), { a: 1, 'x-y': [1, , 3] })
    const ownProto = JSON.parse('{"__proto__":{"a":1},"b":2}')
    const values = [
      undefined,
      null,
      true,
      0,
      -0,
      1.5,
      1e21,
      NaN,
      -Infinity,
      'text "quoted"  ',
      'lone \ud800',
      10n,
      Symbol('s'),
      () => 1,
      new Date(0),
      new Map(),
      new Proxy({}, {}),
      [1, 'two', [3], { four: 4 }],
      [1, , 3],
      Object.assign([1, 2], { extra: true }),
      { 2: 'b', 1: 'a', z: 'z', a: [shared, shared] },
      cyclic,
      withGetter,
      hidden,
      nullProto,
      ownProto,
      { [Symbol('k')]: 1 },
      { deep: Array.from({ length: 30 }, (_, i) => ({ i, nested: { i } })) },
    ]
    const user = { id: 'u1', collection: 'users', email: 'a@b.c', roles: ['admin'], extra: -0 }
    const headers = new Headers({ authorization: 'JWT x', 'x-custom': 'a' })
    headers.append('x-custom', 'b')
    const requests: unknown[] = [
      undefined,
      'not an object',
      {},
      {
        context: { a: 1, f: () => 1 },
        fallbackLocale: undefined,
        headers,
        locale: 'en',
        method: 'POST',
        operation: 'create',
        payload: { config: { admin: { user: 'users' }, baseAccess: undefined } },
        query: { depth: '1', where: { a: { equals: NaN } } },
        user,
      },
      { headers: new Headers(), payload: 'not an object', user: null },
      { payload: { config: { admin: withGetter } }, query: ownProto, user: cyclic },
      Object.defineProperty({ locale: 'de' }, 'user', { get: () => user }),
      new Request('http://localhost/api/posts?depth=1', {
        headers: { authorization: 'JWT y' },
        method: 'PATCH',
      }),
      ...values.map((value) => ({ context: value, query: value, user: value })),
    ]
    const specs = [
      capturedRequest,
      emptyCaptureSpec,
      internCaptureSpec({ user: true }),
      internCaptureSpec({ payload: {} }),
      internCaptureSpec({ payload: { config: { baseAccess: true } } }),
      internCaptureSpec({ headers: true, locale: true, query: true }),
      internCaptureSpec({ user: {} }),
      internCaptureSpec({ user: { id: true, missing: true, roles: true } }),
      internCaptureSpec({ context: { a: true, f: {} }, query: { where: { a: {} } } }),
    ]
    for (const req of requests) {
      for (const spec of specs) {
        expect(requestSnapshotText(req, spec)).toBe(
          JSON.stringify(encodeSnapshot(snapshotRequest(req, spec))),
        )
      }
    }
    const argKeys: (null | string[])[][] = [
      [],
      [null],
      [['req']],
      [['req', 'data', 'missing']],
      [['b', 'a']],
      [['1', 'a']],
      [['__proto__']],
      [null, ['req']],
    ]
    const args: unknown[][] = [
      ...requests.map((req) => [{ data: { title: 'x', n: -0 }, id: 'i', req, slug: 'posts' }]),
      ...values.map((value) => [value, { req: requests[3], data: value }]),
      [Object.defineProperty({ a: 1 }, 'req', { enumerable: true, get: () => requests[3] })],
      [Object.assign(Object.create(null), { a: 1, b: 2, req: requests[3] })],
      [new Proxy({ req: requests[3] }, {})],
      [{ 1: 'one', a: 'a', __proto__: { b: 'inherited' } }],
    ]
    const argSpecs: ArgSpec[][] = [
      [true, true],
      [{}, {}],
      [
        { data: true, req: {} },
        { data: { title: true, n: {} }, req: true },
      ],
      [{ data: { title: {}, missing: { deep: true } }, id: {}, slug: true }],
      [{ a: true, b: { x: true }, 1: true }, { data: { a: { b: true } } }],
      [JSON.parse('{"__proto__":true,"a":{}}')],
      [{ data: { deep: { 0: true } }, req: { user: true } }],
    ]
    for (const keys of argKeys) {
      for (const list of args) {
        expect(argsSnapshotText(list, keys)).toBe(
          JSON.stringify(encodeSnapshot(snapshotArgs(list, keys))),
        )
        const reqReads = [specs[2]!, specs[4]!]
        expect(argsSnapshotText(list, keys, undefined, reqReads)).toBe(
          JSON.stringify(encodeSnapshot(snapshotArgs(list, keys, reqReads))),
        )
        for (const argReads of argSpecs) {
          expect(argsSnapshotText(list, keys, undefined, reqReads, argReads)).toBe(
            JSON.stringify(encodeSnapshot(snapshotArgs(list, keys, reqReads, argReads))),
          )
        }
      }
    }
  })

  test('should keep the call expression semantics of callUserFunction', () => {
    const receiver = {
      m(this: unknown, a: number) {
        return [this, a]
      },
    }
    expect(callUserFunction(receiver.m, receiver, [1], 'receiver.m')).toEqual([receiver, 1])
    expect(() => callUserFunction(undefined as never, undefined, [], 'hook')).toThrow(
      new TypeError('hook is not a function'),
    )
  })
})
