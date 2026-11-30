/**
 * Eligibility of a collection for the hooked write lane (FUSED_WRITES.md section 16): its write
 * path holds user hooks, which run in JS while the operation's transaction is a Rust-owned one
 * (D4). Owner decision D3 / D4: a transaction user code can share stays on mongoose. User code
 * shares a transaction through `req` (its `transactionID`, or `req` passed to a nested Payload
 * call), so every user function the operation may call while the Rust-owned transaction is open
 * must be unable to reach `req`:
 *
 * - its source parses as a function (crates/payload-fn-ir `parameters`) without a rest parameter,
 *   and does not name `arguments`, `eval` or `this`, and
 * - the argument object that holds `req` is destructured with fixed keys (not `args`, whose `req`
 *   the operation hooks pass), or the function does not take it; with a `req` key the function
 *   must analyse (crates/payload-fn-ir `analyze`) and read `req` only through members the analysis
 *   captures (`req.user`, `req.locale`, `req.context`, ...: it rejects reading any other,
 *   `req.payload` and `req.transactionID` included), never as a whole value;
 * - or it is Payload's own (`payloadOwnFunctions`), or a compiled user function a lane may use
 *   (D5: pure, it reads `req` only through its snapshot).
 *
 * `beforeOperation` hooks run before the Rust-owned transaction begins (in upstream's mongoose
 * transaction; the lane checks afterwards that they did not use it), so they may read anything.
 *
 * The functions checked: the collection hooks of the operation (create / update: `beforeValidate`,
 * `beforeChange`, `afterRead`, `afterChange`, `afterOperation`; delete: `beforeDelete`,
 * `afterDelete`, `afterRead`, `afterOperation`), the fields' hooks, access, `validate`,
 * `defaultValue` and `filterOptions` functions, the collection's access, and the read path of
 * every collection the result's population may reach through relationship and upload fields
 * (transitively), whose find operations run inside the transaction. Rich text nodes may reference
 * any collection: the plan lists those whose read path cannot reach `req` (`richTextReach`), and
 * the lane checks each document's rich text against it before the database step. Decided once per collection config object, re-verified per call through
 * `volatile` triples like the write plan (plan.ts).
 */
import { defaultFieldValidators } from '../../../payload/src/fields/config/defaultFieldValidators.js'
import { payloadOwnFunctions } from '../../../payload/src/fields/config/payloadOwnFunctions.js'
import { laneFunction } from '../compile/index.js'
import { getFnIr } from '../compile/native.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- sanitized configs are untyped here */
type Any = any

type Volatile = [Any, PropertyKey, unknown]

export type HookedWritePlan =
  | { eligible: false; reason: string; volatile: Volatile[] }
  | {
      eligible: true
      /** The collection has rich text fields (`richTextReach` applies). */
      hasRichText: boolean
      /** The first user hook found on the write path (the reason the fused lane gives). */
      hooked: string
      /**
       * Every `beforeOperation` hook is unable to reach `req`: the Rust-owned transaction can
       * begin before them (else they run in upstream's mongoose transaction, `hooked.ts`).
       */
      isBeforeOperationBlind: boolean
      /**
       * The collections rich text nodes may reference (their read path cannot reach `req`): a
       * document whose rich text references another one runs its database step and population in
       * upstream's mongoose transaction (hooked.ts `referencesOthers`).
       */
      richTextReach: Set<string>
      volatile: Volatile[]
    }

export type HookedOperation = 'delete' | 'write'

class Ineligible extends Error {}

const ineligible = (reason: string): never => {
  throw new Ineligible(reason)
}

type Builder = {
  /** A rich text field was seen (its population may reach any collection). */
  hasRichText: boolean
  hooked?: string
  isBeforeOperationBlind: boolean
  payload: Any
  /** Collections whose read path was checked (population). */
  read: Set<string>
  /** Collections population may reach, still to check. */
  related: Set<string>
  volatile: Volatile[]
}

const watch = (builder: Builder, object: Any, key: PropertyKey) => {
  const value = object[key]
  builder.volatile.push([object, key, value])
  if (Array.isArray(value)) {
    builder.volatile.push([value, 'length', value.length])
  }
  return value
}

/** Identifiers through which a function body reaches its call's arguments or receiver. */
const callIdentifiers = /\b(?:arguments|eval|this)\b/

const blindness = new WeakMap<object, Map<string, boolean>>()

/**
 * Whether `fn`, called with its argument object (the one holding `req`) at `argIndex`, cannot reach
 * `req`: see the header. `excluded`: keys of that object that lead to `req`. Cached per function.
 */
export const isReqBlind = (fn: Any, argIndex = 0, excluded: readonly string[] = []) => {
  if (typeof fn !== 'function') {
    return false
  }
  if (payloadOwnFunctions.has(fn) || laneFunction(fn).entry !== undefined) {
    return true
  }
  let byCall = blindness.get(fn)
  const key = `${argIndex}:${excluded.join(',')}`
  let isBlind = byCall?.get(key)
  if (isBlind === undefined) {
    isBlind = checkBlind(fn, argIndex, excluded)
    if (!byCall) {
      byCall = new Map()
      blindness.set(fn, byCall)
    }
    byCall.set(key, isBlind)
  }
  return isBlind
}

const checkBlind = (fn: Any, argIndex: number, excluded: readonly string[]) => {
  let source: string
  try {
    source = Function.prototype.toString.call(fn)
  } catch {
    return false
  }
  // (an identifier inside a string or a comment counts too: it only makes the check stricter)
  if (callIdentifiers.test(source)) {
    return false
  }
  const fnIr = getFnIr()
  const parameters = fnIr.fnIrParameters(source)
  if ('reject' in parameters || parameters.hasRest) {
    return false
  }
  if (parameters.params <= argIndex) {
    return true
  }
  const keys = parameters.argKeys[argIndex]
  if (!Array.isArray(keys) || keys.some((name) => excluded.includes(name))) {
    return false
  }
  if (!keys.includes('req')) {
    return true
  }
  // `req` read through captured members only (`req.user`, `req.locale`, ...: the analysis rejects
  // any other member, `req.payload` and `req.transactionID` included), never as a whole value
  const analysis = fnIr.fnIrAnalyze(source)
  return !('reject' in analysis) && JSON.stringify(analysis.reqReads[argIndex]) !== wholeRequest()
}

let wholeRequestText: string | undefined

/** `reqReads` of a function that uses `req` as a whole value (the whole capture spec). */
const wholeRequest = () => {
  if (wholeRequestText === undefined) {
    const analysis = getFnIr().fnIrAnalyze('({ req }) => wholeRequest(req)')
    wholeRequestText = 'reject' in analysis ? '' : JSON.stringify(analysis.reqReads[0])
  }
  return wholeRequestText
}

const isEmptyList = (list: unknown) =>
  list === undefined || list === null || (Array.isArray(list) && list.length === 0)

/** Every function of `owner.hooks[name]` passes `isAccepted`; records the first user hook. */
const hookList = (
  builder: Builder,
  hooks: Any,
  name: string,
  reason: string,
  isAccepted: (fn: unknown) => boolean,
) => {
  const list = watch(builder, hooks, name)
  if (isEmptyList(list)) {
    return
  }
  if (!Array.isArray(list)) {
    ineligible(`${reason}:shape`)
  }
  for (const fn of list) {
    if (!isAccepted(fn)) {
      ineligible(`${reason}:req`)
    }
    if (!payloadOwnFunctions.has(fn)) {
      builder.hooked ??= reason
    }
  }
}

const collectionHookNames: Record<HookedOperation, readonly string[]> = {
  delete: ['beforeDelete', 'afterDelete', 'afterRead'],
  write: ['beforeValidate', 'beforeChange', 'afterRead', 'afterChange'],
}

const fieldHookNames = ['beforeValidate', 'beforeChange', 'afterChange', 'afterRead'] as const

const readFieldHookNames = ['afterRead'] as const

/** `field.access[name]`: Payload's own, compiled, or unable to reach `req`. */
const accessFunction = (builder: Builder, access: Any, name: string, reason: string) => {
  const fn = watch(builder, access, name)
  if (fn !== undefined && !isReqBlind(fn)) {
    ineligible(`${reason}:req`)
  }
}

/** The fields of a write (`isRead`: of a populated collection, its read path only). */
const fieldsWalk = (builder: Builder, owner: Any, key: string, isRead: boolean) => {
  const fields = watch(builder, owner, key)
  if (!Array.isArray(fields)) {
    ineligible('fields:shape')
  }
  for (const field of fields) {
    fieldWalk(builder, field, isRead)
  }
}

const fieldWalk = (builder: Builder, field: Any, isRead: boolean) => {
  if (typeof field !== 'object' || field === null || typeof field.type !== 'string') {
    ineligible('field:shape')
  }
  const type = field.type
  if (type === 'join') {
    ineligible('field:join')
  }
  const hooks = watch(builder, field, 'hooks')
  if (hooks !== undefined && hooks !== null) {
    for (const name of isRead ? readFieldHookNames : fieldHookNames) {
      hookList(builder, hooks, name, `field:hooks:${name}`, (fn) => isReqBlind(fn))
    }
  }
  const access = watch(builder, field, 'access')
  if (access && typeof access === 'object') {
    for (const name of isRead ? ['read'] : ['create', 'read', 'update']) {
      accessFunction(builder, access, name, `field:access:${name}`)
    }
  }
  if (!isRead) {
    const validate = watch(builder, field, 'validate')
    // `validate(value, { req, ... })`
    if (
      validate !== undefined &&
      !defaultFieldValidators.has(validate) &&
      !isReqBlind(validate, 1)
    ) {
      ineligible('field:validate:req')
    }
    const defaultValue = watch(builder, field, 'defaultValue')
    if (typeof defaultValue === 'function' && !isReqBlind(defaultValue)) {
      ineligible('field:defaultValue:req')
    }
    const filterOptions = watch(builder, field, 'filterOptions')
    if (typeof filterOptions === 'function' && !isReqBlind(filterOptions)) {
      ineligible('field:filterOptions:req')
    }
  }
  if (type === 'relationship' || type === 'upload') {
    const relationTo = watch(builder, field, 'relationTo')
    for (const slug of Array.isArray(relationTo) ? relationTo : [relationTo]) {
      if (typeof slug === 'string' && !builder.read.has(slug)) {
        builder.related.add(slug)
      }
    }
  }
  if (type === 'richText') {
    builder.hasRichText = true
    const editor = watch(builder, field, 'editor')
    const editorHooks =
      editor && typeof editor === 'object' ? watch(builder, editor, 'hooks') : undefined
    for (const name of fieldHookNames) {
      const list = editorHooks ? watch(builder, editorHooks, name) : undefined
      if (
        !isEmptyList(list) &&
        (!Array.isArray(list) || !list.every((fn) => payloadOwnFunctions.has(fn)))
      ) {
        ineligible(`richText:hooks:${name}`)
      }
    }
    const features = (payloadOwnFunctions.get(editor?.validate) as Any)?.editorConfig?.features
    for (const name of fieldHookNames) {
      if (features?.hooks?.[name]?.length) {
        ineligible('richText:featureHooks')
      }
    }
  }
  if ('fields' in field) {
    fieldsWalk(builder, field, 'fields', isRead)
  }
  if (type === 'tabs') {
    const tabs = watch(builder, field, 'tabs')
    if (!Array.isArray(tabs)) {
      ineligible('tabs:shape')
    }
    for (const tab of tabs) {
      fieldsWalk(builder, tab, 'fields', isRead)
    }
  }
  if (type === 'blocks') {
    const blocks = watch(builder, field, 'blocks')
    if (!Array.isArray(blocks) || (field.blockReferences && field.blockReferences.length)) {
      ineligible('blocks:references')
    }
    for (const block of blocks) {
      const blockHooks = watch(builder, block, 'hooks')
      if (blockHooks && typeof blockHooks === 'object') {
        for (const name of isRead ? readFieldHookNames : fieldHookNames) {
          hookList(builder, blockHooks, name, `block:hooks:${name}`, (fn) => isReqBlind(fn))
        }
      }
      fieldsWalk(builder, block, 'fields', isRead)
    }
  }
}

/**
 * The read path of a collection a result's population reaches (its find operations, inside the
 * transaction): collection hooks, read access, field `afterRead` hooks and read access.
 */
const readPathWalk = (builder: Builder, slug: string) => {
  builder.read.add(slug)
  const collections = watch(builder, builder.payload, 'collections')
  const related = collections?.[slug]
  if (!related) {
    return
  }
  const config = related.config
  const hooks = watch(builder, config, 'hooks')
  if (hooks && typeof hooks === 'object') {
    hookList(builder, hooks, 'beforeOperation', 'related:hooks:beforeOperation', (fn) =>
      isReqBlind(fn, 0, ['args']),
    )
    for (const name of ['beforeRead', 'afterRead']) {
      hookList(builder, hooks, name, `related:hooks:${name}`, (fn) => isReqBlind(fn))
    }
    hookList(builder, hooks, 'afterOperation', 'related:hooks:afterOperation', (fn) =>
      isReqBlind(fn, 0, ['args']),
    )
  }
  const access = watch(builder, config, 'access')
  if (access && typeof access === 'object') {
    accessFunction(builder, access, 'read', 'related:access:read')
  }
  fieldsWalk(builder, config, 'fields', true)
}

/** Whether the read path of `slug` and of everything it populates cannot reach `req`. */
const isReadPathBlind = (builder: Builder, slug: string) => {
  const sub: Builder = {
    hasRichText: false,
    isBeforeOperationBlind: true,
    payload: builder.payload,
    read: new Set(),
    related: new Set([slug]),
    volatile: builder.volatile,
  }
  try {
    for (const related of sub.related) {
      if (!sub.read.has(related)) {
        readPathWalk(sub, related)
      }
    }
    // the rich text of a populated document populates further: not followed
    return !sub.hasRichText
  } catch (error) {
    if (error instanceof Ineligible) {
      return false
    }
    throw error
  }
}

export const buildHookedWritePlan = (
  collection: Any,
  payload: Any,
  operation: HookedOperation,
): HookedWritePlan => {
  const builder: Builder = {
    hasRichText: false,
    isBeforeOperationBlind: true,
    payload,
    read: new Set(),
    related: new Set(),
    volatile: [],
  }
  try {
    const config = collection.config
    if (watch(builder, config, 'auth')) {
      ineligible('auth')
    }
    if (watch(builder, config, 'upload')) {
      ineligible('upload')
    }
    if (watch(builder, payload.config, 'localization')) {
      ineligible('localization')
    }
    if (watch(builder, config, 'trash')) {
      ineligible('trash')
    }
    if (watch(builder, collection, 'customIDType')) {
      ineligible('customID')
    }
    if (typeof watch(builder, config, 'select') === 'function') {
      ineligible('select:function')
    }
    const versions = watch(builder, config, 'versions')
    if (versions && watch(builder, versions, 'drafts')) {
      ineligible('drafts')
    }
    const joins = watch(builder, config, 'joins')
    if (
      (joins && Object.keys(joins).length > 0) ||
      watch(builder, config, 'polymorphicJoins')?.length
    ) {
      ineligible('joins')
    }
    const rootHooks = watch(builder, payload.config, 'hooks')
    if (rootHooks && !isEmptyList(watch(builder, rootHooks, 'afterError'))) {
      ineligible('hooks:root:afterError')
    }
    const hooks = watch(builder, config, 'hooks')
    if (hooks && typeof hooks === 'object') {
      if (!isEmptyList(watch(builder, hooks, 'afterError'))) {
        ineligible('hooks:afterError')
      }
      const beforeOperation = watch(builder, hooks, 'beforeOperation')
      if (!isEmptyList(beforeOperation)) {
        if (
          !Array.isArray(beforeOperation) ||
          !beforeOperation.every((fn) => typeof fn === 'function')
        ) {
          ineligible('hooks:beforeOperation:shape')
        }
        builder.hooked = 'hooks:beforeOperation'
        builder.isBeforeOperationBlind = beforeOperation.every((fn: unknown) =>
          isReqBlind(fn, 0, ['args']),
        )
      }
      for (const name of collectionHookNames[operation]) {
        hookList(builder, hooks, name, `hooks:${name}`, (fn) => isReqBlind(fn))
      }
      hookList(builder, hooks, 'afterOperation', 'hooks:afterOperation', (fn) =>
        isReqBlind(fn, 0, ['args']),
      )
    }
    const access = watch(builder, config, 'access')
    if (access && typeof access === 'object') {
      for (const name of operation === 'delete' ? ['delete'] : ['create', 'update']) {
        accessFunction(builder, access, name, `access:${name}`)
      }
    }
    fieldsWalk(builder, config, 'fields', operation === 'delete')
    // population of the result (create / update; a delete's result too)
    for (const slug of builder.related) {
      if (!builder.read.has(slug)) {
        readPathWalk(builder, slug)
      }
    }
    if (builder.hooked === undefined) {
      ineligible('hooks:none')
    }
    // rich text populates the documents its nodes reference: the collections whose read path
    // (and what it populates in turn) cannot reach `req`; a document referencing any other runs
    // its database step and population in upstream's mongoose transaction (hooked.ts)
    const richTextReach = new Set<string>()
    if (builder.hasRichText) {
      const collections = watch(builder, payload, 'collections')
      for (const slug of Object.keys(collections ?? {})) {
        if (isReadPathBlind(builder, slug)) {
          richTextReach.add(slug)
        }
      }
    }
    return {
      eligible: true,
      hasRichText: builder.hasRichText,
      hooked: builder.hooked!,
      isBeforeOperationBlind: builder.isBeforeOperationBlind,
      richTextReach,
      volatile: builder.volatile,
    }
  } catch (error) {
    return {
      eligible: false,
      reason: error instanceof Ineligible ? error.message : 'plan:error',
      volatile: builder.volatile,
    }
  }
}

const plans: Record<HookedOperation, WeakMap<object, HookedWritePlan>> = {
  delete: new WeakMap(),
  write: new WeakMap(),
}

const isCurrent = ({ volatile }: HookedWritePlan) => {
  for (let i = 0; i < volatile.length; i++) {
    const entry = volatile[i]!
    if (entry[0][entry[1]] !== entry[2]) {
      return false
    }
  }
  return true
}

/** The hooked write plan of `collection`, rebuilt when a config property it assumed changed. */
export const getHookedWritePlan = (collection: Any, payload: Any, operation: HookedOperation) => {
  const byCollection = plans[operation]
  let plan = byCollection.get(collection)
  if (plan && isCurrent(plan)) {
    return plan
  }
  plan = buildHookedWritePlan(collection, payload, operation)
  byCollection.set(collection, plan)
  return plan
}
