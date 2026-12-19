/**
 * afterRead's `traverseFields` driven by the plans the Rust core runtime decodes from the
 * sanitized config (crates/payload-core-runtime config.rs `FieldsDesc::js_plan`, `fast_kind`).
 *
 * The Rust engine decides, once per fields array and per `overrideAccess` / parent-localized
 * combination, which branches of upstream's `promise()` (fields/hooks/afterRead/promise.ts) a
 * field can reach. For the kinds it classifies (plain leaves, relationship-like fields, named
 * groups, arrays, blocks, named and unnamed tabs, tabs, unnamed rows / collapsibles / groups, and
 * the localized variants of leaves, groups, arrays, blocks and named tabs) every remaining branch is a fixed
 * sequence of sibling doc operations; `fastField` performs exactly that sequence, in upstream's
 * order, as an `async` function with upstream's awaits (the field hooks loop and the default
 * value step), and recurses into nested fields with the same plans. A `LOCALIZED` kind adds
 * upstream's value hoisting and its localized branches, and runs this way only with a truthy
 * `flattenLocales` and a `locale` other than `'all'`. A `tabs` field runs this way only when all
 * its tabs do (upstream hands its tabs fresh `{ ...tab, type: 'tab' }` objects). Every other
 * field (virtual fields, read access to await, localized relationships, `locale: 'all'`, rich
 * text, points, tabs with hooks) runs upstream's own `promise()` with the args literal upstream's
 * `traverseFields` builds, so its behaviour is upstream's by construction.
 *
 * What the plans skip is config work only: argument literals, `getFieldPaths` and path segment
 * arrays nobody reads, `fieldAffectsData` / `fieldShouldBeLocalized` / `stripUnselectedFields`
 * calls whose results the config decides. Every doc, select and request read, write, delete and
 * call happens as in upstream, and every field pushes one promise onto `fieldPromises`, created
 * where upstream's is and settled the same way (so `Promise.all` schedules the same reactions).
 * A field's `promise()` runs as a plain function up to its first await (a field that completes
 * without awaiting pushes a fresh fulfilled promise), and a relationship field with nothing to
 * populate at this depth (single, `hasMany`, polymorphic, `join` or a localized map) pushes a
 * population promise that settles in upstream's jobs (`unpopulated`).
 *
 * Like the Rust port, a traversal iterates the decoded fields (RUST_CORE_DESIGN.md section 7:
 * config mutations after the first traversal are not seen).
 */

import {
  fieldHasMaxDepth,
  fieldShouldBeLocalized,
  tabHasName,
} from '../../../payload/src/fields/config/types.js'
import { getDefaultValue } from '../../../payload/src/fields/getDefaultValue.js'
import { relationshipPopulationPromise } from '../../../payload/src/fields/hooks/afterRead/relationshipPopulationPromise.js'
import { callUserFunction } from '../../../payload/src/utilities/callUserFunction.js'
import { getBlockSelect } from '../../../payload/src/utilities/getBlockSelect.js'
import { skipCompilation } from '../../../payload/src/utilities/skipCompilation.js'

/** A fields array decoded by Rust (`FieldsDesc::js_plan`). */
export type AfterReadPlan = {
  /** nested plans, `children[fieldIndex * 4 + variant]` (filled by `childPlan`) */
  children: (AfterReadPlan | undefined)[]
  /** the fields array itself (`siblingFields`) */
  fields: any
  /** `leaf_flags` bits per field */
  flags: number[]
  isArray: boolean
  /** `field.name` per field */
  keys: PropertyKey[]
  /** `fast_kind` per field */
  kinds: number[]
}

/** The arguments of one `traverseFields` call that vary between calls. */
type Trav = {
  blockData: unknown
  fieldDepth: number
  /** `getFieldPaths`' `parentPathToUse` is empty (a field named `id` gets the path `'id'`) */
  isIDPath: boolean
  parentIndexPath: string
  parentIsLocalized: unknown
  parentPath: string
  parentSchemaPath: string
  select: any
  selectMode: any
  siblingDoc: any
}

// Indices of the `afterReadArgs` array (crates/payload-core-runtime after_read.rs `arg`).
const ARG_COLLECTION = 0
const ARG_CONTEXT = 1
const ARG_CURRENT_DEPTH = 2
const ARG_DEPTH = 3
const ARG_DOC = 4
const ARG_DRAFT = 5
const ARG_FALLBACK_LOCALE = 6
const ARG_FIND_MANY = 7
const ARG_FLATTEN_LOCALES = 8
const ARG_GLOBAL = 9
const ARG_LOCALE = 10
const ARG_OVERRIDE_ACCESS = 11
const ARG_POPULATE = 12
const ARG_REQ = 13
const ARG_SHOW_HIDDEN_FIELDS = 15
const ARG_FIELD_PROMISES = 16
const ARG_POPULATION_PROMISES = 17

// config.rs `leaf_flags`
const AFFECTS_DATA = 1
const HIDDEN = 2
const NAME_IS_ID = 4
const NAME_TRUTHY = 8
const HAS_DEFAULT_VALUE = 16
const HIDDEN_IS_TRUE = 64
const HAS_HOOKS = 128

// config.rs `fast_kind`
const UPSTREAM = 0
const RELATIONSHIP = 2
const GROUP = 3
const ARRAY = 4
const UNNAMED = 5
const BLOCKS = 6
const TAB_NAMED = 7
const TAB_UNNAMED = 8
const TABS = 9
/** bit on LEAF / GROUP / ARRAY / BLOCKS / TAB_NAMED: localized under a non-localized parent */
const LOCALIZED = 16

/** A fulfilled promise (reactions to it run in one job). */
const FULFILLED: Promise<void> = Promise.resolve()

/**
 * The promise of a field whose `promise()` completed without awaiting: a fresh fulfilled promise,
 * as an `async` function's (editor hooks see `fieldPromises`).
 */
const fulfilled: () => Promise<void> = Promise.resolve.bind(Promise)

/** The promise of a field whose `promise()` threw before its first await. */
// eslint-disable-next-line @typescript-eslint/require-await
const rejected = async (error: unknown): Promise<void> => {
  throw error
}

const reflectApply = Reflect.apply
// eslint-disable-next-line @typescript-eslint/unbound-method -- called through `reflectApply`
const promiseThen = Promise.prototype.then
const noop = (): void => {}

/** A promise settled by one reaction job of `promise`, queued now (as `await promise`). */
const afterJob = (promise: Promise<unknown>, onFulfilled: () => void = noop): Promise<void> =>
  reflectApply(promiseThen, promise, [onFulfilled])

/**
 * A promise settled by the last of `jobs` (at least 1) chained reaction jobs queued from now, with
 * `onFulfilled`'s outcome: the code after an async function's last await, `jobs` jobs on.
 */
const afterJobs = (jobs: number, onFulfilled: () => void = noop) => {
  let promise = FULFILLED
  for (let i = 1; i < jobs; i++) {
    promise = afterJob(promise)
  }
  return afterJob(promise, onFulfilled)
}

/** relationshipPopulationPromise.ts's `notNull` of a `hasMany` field's `filter` */
const notNull = (v: unknown) => v !== null
const notNullValue = (v: any) => v !== null && v?.value !== null

/**
 * relationshipPopulationPromise.ts's `populate()` when it does not load (`shouldPopulate`
 * false), verbatim but for the load: it has no await then, so upstream runs all of it
 * synchronously, writing the id (through `toString()` for other primitives) back in place.
 */
const populateID = (
  c: any[],
  field: any,
  data: any,
  dataToUpdate: any,
  index: number | undefined,
  key: string | undefined,
) => {
  let relation
  if (field.type === 'join') {
    relation = Array.isArray(field.collection) ? data.relationTo : field.collection
  } else {
    relation = Array.isArray(field.relationTo) ? data.relationTo : field.relationTo
  }

  const relatedCollection = c[ARG_REQ].payload.collections[relation]

  if (relatedCollection) {
    let id: any

    if (field.type === 'join' && Array.isArray(field.collection)) {
      id = data.value
    } else if (field.type !== 'join' && Array.isArray(field.relationTo)) {
      id = data.value
    } else {
      id = data
    }

    if (
      typeof id !== 'string' &&
      typeof id !== 'number' &&
      typeof id?.toString === 'function' &&
      typeof id !== 'object'
    ) {
      id = id.toString()
    }

    // `if (relatedCollection.config.trash && relationshipValue)`, `relationshipValue` unset:
    // `relationshipValue = id`
    void relatedCollection.config.trash
    const relationshipValue = id
    if (typeof index === 'number' && typeof key === 'string') {
      if (field.type !== 'join' && Array.isArray(field.relationTo)) {
        dataToUpdate[field.name][key][index].value = relationshipValue
      } else {
        if (field.type === 'join' && Array.isArray(field.collection)) {
          dataToUpdate[field.name][key][index].value = relationshipValue
        } else {
          dataToUpdate[field.name][key][index] = relationshipValue
        }
      }
    } else if (typeof index === 'number' || typeof key === 'string') {
      if (field.type === 'join') {
        if (!Array.isArray(field.collection)) {
          dataToUpdate[field.name].docs[index ?? key!] = relationshipValue
        } else {
          dataToUpdate[field.name].docs[index ?? key!].value = relationshipValue
        }
      } else if (Array.isArray(field.relationTo)) {
        dataToUpdate[field.name][index ?? key!].value = relationshipValue
      } else {
        dataToUpdate[field.name][index ?? key!] = relationshipValue
      }
    } else if (field.type !== 'join' && Array.isArray(field.relationTo)) {
      dataToUpdate[field.name].value = relationshipValue
    } else {
      if (field.type === 'join' && Array.isArray(field.collection)) {
        dataToUpdate[field.name].value = relationshipValue
      } else {
        dataToUpdate[field.name] = relationshipValue
      }
    }
  }
}

/**
 * The row promises of an upstream `rowPromises` array that `populate()` does not load, counted
 * as they are created. A row whose `rowPromise()` throws before calling `populate()` is rejected
 * at once (`syncError`); every other row awaits its `populate()` promise, one job
 * (`pendingRows`), and rejects then when `populate()` threw (`jobError`). A falsy `hasMany` row
 * is fulfilled at once.
 */
type Rows = {
  count: number
  hasJobError: boolean
  hasSyncError: boolean
  jobError: unknown
  pendingRows: number
  syncError: unknown
}

const newRows = (): Rows => ({
  count: 0,
  hasJobError: false,
  hasSyncError: false,
  jobError: undefined,
  pendingRows: 0,
  syncError: undefined,
})

/**
 * Jobs until `Promise.all(rowPromises)` of `rows` settles: at once without rows, else when its
 * last row settles (the job of a pending row's await, then Promise.all's job per row), or at the
 * first rejection.
 */
const allJobs = (rows: Rows) =>
  rows.count === 0 ? 0 : rows.hasSyncError ? 1 : rows.pendingRows > 0 ? 2 : 1

/** The rejection of `Promise.all(rowPromises)` of `rows`, if any. */
const rowsError = (rows: Rows) => {
  if (!rows.hasSyncError && !rows.hasJobError) {
    return undefined
  }
  const error = rows.hasSyncError ? rows.syncError : rows.jobError
  return () => {
    throw error
  }
}

/** One row of `rows`: `populate()` of `data` (no load) as its `rowPromise()` awaits it. */
const populateRow = (
  rows: Rows,
  c: any[],
  field: any,
  data: any,
  siblingDoc: any,
  index: number | undefined,
  key: string | undefined,
) => {
  rows.pendingRows++
  try {
    populateID(c, field, data, siblingDoc, index, key)
  } catch (error) {
    if (!rows.hasJobError) {
      rows.hasJobError = true
      rows.jobError = error
    }
  }
}

/** A row of `rows` whose `rowPromise()` threw before calling `populate()`. */
const rejectRow = (rows: Rows, error: unknown) => {
  if (!rows.hasSyncError) {
    rows.hasSyncError = true
    rows.syncError = error
  }
}

/**
 * relationshipPopulationPromise.ts's `join` / `hasMany` branch (not localized with `locale:
 * 'all'`) when nothing is loaded: the rows of the value (or of its `docs`) run `populate()` in
 * order, then `await Promise.all(rowPromises)` and the `filter(notNull)` of a `hasMany` value.
 */
const unpopulatedRows = (c: any[], field: any, siblingDoc: any) => {
  const rows = newRows()
  try {
    if (Array.isArray(siblingDoc[field.name]) || Array.isArray(siblingDoc[field.name]?.docs)) {
      const isPolymorphicJoin = field.type === 'join' && Array.isArray(field.collection)
      ;(Array.isArray(siblingDoc[field.name])
        ? siblingDoc[field.name]
        : siblingDoc[field.name].docs
      ).forEach((relatedDoc: any, index: number) => {
        rows.count++
        if (relatedDoc) {
          let data
          try {
            data = !isPolymorphicJoin && relatedDoc?.id ? relatedDoc.id : relatedDoc
          } catch (error) {
            rejectRow(rows, error)
            return
          }
          populateRow(rows, c, field, data, siblingDoc, index, undefined)
        }
      })
    }
  } catch (error) {
    return rejected(error)
  }
  const fail = rowsError(rows)
  if (fail || field.type === 'join') {
    return afterJobs(allJobs(rows) + 1, fail)
  }
  return afterJobs(allJobs(rows) + 1, () => {
    if (Array.isArray(siblingDoc[field.name])) {
      siblingDoc[field.name] = siblingDoc[field.name].filter(
        Array.isArray(field.relationTo) ? notNullValue : notNull,
      )
    }
  })
}

/**
 * relationshipPopulationPromise.ts's localized branch (`localized` with `locale: 'all'`, an
 * object value) when nothing is loaded: one row per locale, then `await
 * Promise.all(rowPromises)` twice.
 */
const unpopulatedLocales = (c: any[], field: any, siblingDoc: any) => {
  const rows = newRows()
  Object.keys(siblingDoc[field.name]).forEach((localeKey) => {
    rows.count++
    let data
    try {
      data = siblingDoc[field.name][localeKey]
    } catch (error) {
      rejectRow(rows, error)
      return
    }
    populateRow(rows, c, field, data, siblingDoc, undefined, localeKey)
  })
  const fail = rowsError(rows)
  if (fail) {
    return afterJobs(allJobs(rows) + 1, fail)
  }
  // the second `Promise.all` of the settled rows: a job per row, then the await's
  return afterJobs(allJobs(rows) + 1 + (rows.count > 0 ? 2 : 1))
}

/**
 * `relationshipPopulationPromise(...)` of a relationship, upload or join field (`fast_kind`
 * RELATIONSHIP) whose value is not populated at this depth (`populateDepth && currentDepth <=
 * populateDepth` false), for every branch but a `join` / `hasMany` field localized with `locale:
 * 'all'`. Upstream then allocates a closure and an async row promise per row and runs
 * `populate()`, which writes the id back synchronously; this makes the same doc reads and writes
 * in the same order and settles (or rejects) its promise in the same job, through chained
 * reactions instead of the row promises. `undefined` (and no doc read) for other fields.
 */
export const unpopulated = (
  c: any[],
  field: any,
  siblingDoc: any,
  parentIsLocalized: unknown,
): Promise<void> | undefined => {
  const depth = c[ARG_DEPTH]
  const populateDepth = fieldHasMaxDepth(field) && field.maxDepth < depth ? field.maxDepth : depth
  if (populateDepth && c[ARG_CURRENT_DEPTH] <= populateDepth) {
    return undefined
  }
  if (field.type === 'join' || field.hasMany) {
    if (
      fieldShouldBeLocalized({ field, parentIsLocalized: Boolean(parentIsLocalized) }) &&
      c[ARG_LOCALE] === 'all'
    ) {
      return undefined
    }
    return unpopulatedRows(c, field, siblingDoc)
  }
  let data
  try {
    if (
      field.localized &&
      c[ARG_LOCALE] === 'all' &&
      typeof siblingDoc[field.name] === 'object' &&
      siblingDoc[field.name] !== null
    ) {
      return unpopulatedLocales(c, field, siblingDoc)
    }
    if (!siblingDoc[field.name]) {
      return afterJob(FULFILLED)
    }
    data = siblingDoc[field.name]
  } catch (error) {
    return rejected(error)
  }
  try {
    populateID(c, field, data, siblingDoc, undefined, undefined)
  } catch (error) {
    return afterJob(FULFILLED, () => {
      throw error
    })
  }
  return afterJob(afterJob(FULFILLED))
}

/** A localized kind runs in the host only with these arguments (no hooks per locale). */
const isLocalizedFast = (c: any[]): boolean =>
  Boolean(c[ARG_FLATTEN_LOCALES]) && c[ARG_LOCALE] !== 'all'

/** Whether `kind` runs as `fastField` for these arguments. */
const isFastKind = (c: any[], kind: number): boolean =>
  kind !== UPSTREAM && (!(kind & LOCALIZED) || isLocalizedFast(c))

/**
 * promise.ts's localized value hoisting (`if (fieldAffectsDataResult && shouldHoistLocalizedValue)`),
 * verbatim: `{ [locale]: value }` -> the value of `locale`, or of the fallback locale(s) when that
 * is missing (or empty, for text-like fields).
 */
const hoistLocalizedValue = (c: any[], field: any, key: PropertyKey, siblingDoc: any): void => {
  const locale = c[ARG_LOCALE]
  const fallbackLocale = c[ARG_FALLBACK_LOCALE]
  const value = siblingDoc[key][locale]

  let hoistedValue = value

  if (fallbackLocale && fallbackLocale !== locale) {
    let fallbackValue
    const isNullOrUndefined = typeof value === 'undefined' || value === null

    if (Array.isArray(fallbackLocale)) {
      for (const locale of fallbackLocale) {
        const val = siblingDoc[key]?.[locale]
        if (val !== undefined && val !== null && val !== '') {
          fallbackValue = val
          break
        }
      }
    } else {
      fallbackValue = siblingDoc[key][fallbackLocale]
    }

    if (fallbackValue) {
      switch (field.type) {
        case 'slug':
        case 'text':
        case 'textarea': {
          if (value === '' || isNullOrUndefined) {
            hoistedValue = fallbackValue
          }
          break
        }

        default: {
          if (isNullOrUndefined) {
            hoistedValue = fallbackValue
          }
          break
        }
      }
    }
  }

  siblingDoc[key] = hoistedValue
}

/**
 * `getFieldPaths({ field, index, parentIndexPath, parentPath, parentSchemaPath })` of the
 * traversal `t` (fields/getFieldPaths.ts), the same strings without its `split` segment arrays.
 */
const fieldPaths = (field: any, index: number, t: Trav) => {
  const parentIndexPath = t.parentIndexPath
  const parentPath = t.parentPath
  const parentSchemaPath = t.parentSchemaPath
  // the last `.` segment of `parentPath` starts with `_index-`: the path without it
  const lastDot = parentPath.lastIndexOf('.')
  const parentPathToUse = parentPath.startsWith('_index-', lastDot + 1)
    ? lastDot < 0
      ? ''
      : parentPath.slice(0, lastDot)
    : parentPath

  if ('name' in field) {
    return {
      indexPath: '',
      path: `${parentPathToUse ? parentPathToUse + '.' : ''}${field.name}`,
      schemaPath: `${parentSchemaPath ? parentSchemaPath + '.' : ''}${field.name}`,
    }
  }

  const indexSuffix = `_index-${`${parentIndexPath ? parentIndexPath + '-' : ''}${index}`}`

  const parentSchemaPathIsUnnamed = parentSchemaPath.startsWith(
    '_index-',
    parentSchemaPath.lastIndexOf('.') + 1,
  )

  return {
    indexPath: `${parentIndexPath ? parentIndexPath + '-' : ''}${index}`,
    path: `${parentPathToUse ? parentPathToUse + '.' : ''}${indexSuffix}`,
    schemaPath: parentSchemaPathIsUnnamed
      ? `${parentSchemaPath}-${index}`
      : `${parentSchemaPath ? parentSchemaPath + '.' : ''}${indexSuffix}`,
  }
}

/** after_read.rs `parent_path_to_use_is_empty` */
const isIDPathOf = (parentPath: string): boolean =>
  parentPath === '' || (!parentPath.includes('.') && parentPath.startsWith('_index-'))

export type AfterReadTraverseDeps = {
  /** `fields.forEach(() => {})` (V8's TypeError for a fields value that is not an array) */
  forEachFields: (fields: unknown) => void
  /** upstream's `promise()` for field `fieldIndex` with upstream `traverseFields`' args literal */
  hookedLeaf: (
    c: any[],
    blockData: unknown,
    fields: any[],
    fieldIndex: number,
    fieldDepth: number,
    parentIndexPath: string,
    parentIsLocalized: unknown,
    parentPath: string,
    parentSchemaPath: string,
    select: unknown,
    selectMode: unknown,
    siblingDoc: any,
  ) => Promise<void>
  /** the Rust plan of a fields array (`afterReadPlan` of the core runtime binding) */
  planFor: (fields: unknown, variant: number) => AfterReadPlan
  /** the Rust plan of the tabs of the `tabs` field `fields[index]` (`afterReadTabsPlan`) */
  tabsPlanFor: (fields: unknown, index: number, variant: number) => AfterReadPlan | undefined
}

/**
 * Creates the host's `afterReadTraverse(c, plan, siblingDoc, select, selectMode)`: the root
 * `traverseFields` call of `afterRead` (`c` is the `afterReadArgs` array).
 */
export const createAfterReadTraverse = ({
  forEachFields,
  hookedLeaf,
  planFor,
  tabsPlanFor,
}: AfterReadTraverseDeps) => {
  const traverse = (c: any[], plan: AfterReadPlan, t: Trav): void => {
    if (!plan.isArray) {
      forEachFields(plan.fields)
      return
    }
    const kinds = plan.kinds
    const fieldPromises = c[ARG_FIELD_PROMISES]
    for (let i = 0; i < kinds.length; i++) {
      // `fieldPromises.push(promise({...}))`: `push` is read before the field runs
      const kind = kinds[i]!
      if (!isFastKind(c, kind) || (kind === TABS && !areTabsFast(c, plan, i, t))) {
        fieldPromises.push(
          hookedLeaf(
            c,
            t.blockData,
            plan.fields,
            i,
            t.fieldDepth,
            t.parentIndexPath,
            t.parentIsLocalized,
            t.parentPath,
            t.parentSchemaPath,
            t.select,
            t.selectMode,
            t.siblingDoc,
          ),
        )
      } else {
        // `promise()` as an `async` function: a field that completes without awaiting yields a
        // fulfilled promise, one that throws first a rejected one
        let promise: Promise<void> | undefined
        try {
          promise = fastField(c, plan, i, t)
        } catch (error) {
          promise = rejected(error)
        }
        fieldPromises.push(promise ?? fulfilled())
      }
    }
  }

  /** The plan of `field.fields` for the nested traversal (cached on the parent plan). */
  const childPlan = (
    c: any[],
    plan: AfterReadPlan,
    index: number,
    field: any,
    parentIsLocalized: unknown,
  ): AfterReadPlan => {
    const variant = (c[ARG_OVERRIDE_ACCESS] ? 1 : 0) | (parentIsLocalized ? 2 : 0)
    const slot = index * 4 + variant
    return (plan.children[slot] ??= planFor(field.fields, variant))
  }

  /**
   * The plan of the tabs of the `tabs` field `plan.fields[index]` (cached on the parent plan: a
   * `tabs` field has no `fields` of its own); `undefined` when `field.tabs` is not an array.
   */
  const tabsPlan = (
    c: any[],
    plan: AfterReadPlan,
    index: number,
    parentIsLocalized: unknown,
  ): AfterReadPlan | undefined => {
    const variant = (c[ARG_OVERRIDE_ACCESS] ? 1 : 0) | (parentIsLocalized ? 2 : 0)
    const slot = index * 4 + variant
    const cached = plan.children[slot] ?? tabsPlanFor(plan.fields, index, variant)
    plan.children[slot] = cached
    return cached?.isArray ? cached : undefined
  }

  /**
   * A `tabs` field runs in the host only when each of its tabs does: upstream passes the tabs as
   * fresh `{ ...tab, type: 'tab' }` objects to their `promise()`, which an upstream tab would see.
   */
  const areTabsFast = (c: any[], plan: AfterReadPlan, index: number, t: Trav): boolean => {
    const tabs = tabsPlan(c, plan, index, t.parentIsLocalized)
    return tabs !== undefined && tabs.kinds.every((kind) => isFastKind(c, kind))
  }

  /** Block plans per block config object and variant. */
  const blockPlans = new WeakMap<object, (AfterReadPlan | undefined)[]>()

  const blockPlan = (c: any[], block: any, parentIsLocalized: unknown): AfterReadPlan => {
    const variant = (c[ARG_OVERRIDE_ACCESS] ? 1 : 0) | (parentIsLocalized ? 2 : 0)
    let plans = blockPlans.get(block)
    if (!plans) {
      plans = []
      blockPlans.set(block, plans)
    }
    return (plans[variant] ??= planFor(block.fields, variant))
  }

  /** promise.ts `req.payload.blocks[blockType] ?? field.blocks.find(...)` */
  const findBlock = (c: any[], field: any, blockTypeToMatch: unknown): any =>
    c[ARG_REQ].payload.blocks[blockTypeToMatch as string] ??
    field.blocks.find(
      (curBlock: any) => typeof curBlock !== 'string' && curBlock.slug === blockTypeToMatch,
    )

  const trav = (
    siblingDoc: any,
    select: any,
    selectMode: any,
    blockData: unknown,
    fieldDepth: number,
    parentIsLocalized: unknown,
    parentIndexPath: string,
    parentPath: string,
    parentSchemaPath: string,
  ): Trav => ({
    blockData,
    fieldDepth,
    isIDPath: isIDPathOf(parentPath),
    parentIndexPath,
    parentIsLocalized,
    parentPath,
    parentSchemaPath,
    select,
    selectMode,
    siblingDoc,
  })

  /**
   * `promise()` of a field of a fast kind (see the module comment), synchronously up to its
   * first await: returns the promise of the rest of `promise()` when it awaits (field hooks, a
   * default value), else `undefined` (it completed). Throws what `promise()` throws before that.
   */
  const fastField = (
    c: any[],
    plan: AfterReadPlan,
    i: number,
    t: Trav,
  ): Promise<void> | undefined => {
    const kind = plan.kinds[i]!
    const base = kind & ~LOCALIZED
    const flags = plan.flags[i]!
    const key = plan.keys[i]!
    const siblingDoc = t.siblingDoc
    let removedFieldValue = false

    if (
      flags & AFFECTS_DATA &&
      flags & HIDDEN &&
      typeof siblingDoc[key] !== 'undefined' &&
      !c[ARG_SHOW_HIDDEN_FIELDS] &&
      !(flags & NAME_IS_ID && t.fieldDepth === 0)
    ) {
      removedFieldValue = true
      delete siblingDoc[key]
    }

    // `if (path !== 'id')` stripUnselectedFields
    if (!(flags & NAME_IS_ID && t.isIDPath)) {
      const select = t.select
      const selectMode = t.selectMode
      if (flags & AFFECTS_DATA && select && selectMode && flags & NAME_TRUTHY) {
        let shouldContinue = true
        if (selectMode === 'include') {
          if (!select[key]) {
            delete siblingDoc[key]
            shouldContinue = false
          }
        }
        if (selectMode === 'exclude') {
          if (select[key] === false) {
            delete siblingDoc[key]
            shouldContinue = false
          }
        }
        if (!shouldContinue) {
          return undefined
        }
      }
    }

    // shouldHoistLocalizedValue: `fieldShouldBeLocalized` is true exactly for the `LOCALIZED`
    // kinds, so for the others only the reads before it remain
    let shouldHoistLocalizedValue = false
    if (
      c[ARG_FLATTEN_LOCALES] &&
      flags & AFFECTS_DATA &&
      typeof siblingDoc[key] === 'object' &&
      siblingDoc[key] !== null &&
      kind & LOCALIZED &&
      c[ARG_LOCALE] !== 'all' &&
      c[ARG_REQ].payload.config.localization
    ) {
      shouldHoistLocalizedValue = true
      hoistLocalizedValue(c, plan.fields[i], key, siblingDoc)
    }

    // Sanitize outgoing field value
    if (base === GROUP && typeof siblingDoc[key] === 'undefined') {
      siblingDoc[key] = {}
    } else if (base === TABS) {
      plan.fields[i].tabs.forEach((tab: any) => {
        if (
          tabHasName(tab) &&
          (typeof siblingDoc[tab.name] === 'undefined' || siblingDoc[tab.name] === null)
        ) {
          siblingDoc[tab.name] = {}
        }
      })
    }

    if (flags & AFFECTS_DATA) {
      if (flags & HAS_HOOKS) {
        return hookedRest(c, plan, i, t, removedFieldValue, shouldHoistLocalizedValue)
      }
      // no virtual population; read access (if any) is skipped by `overrideAccess`
      if (
        !removedFieldValue &&
        typeof siblingDoc[key] === 'undefined' &&
        flags & HAS_DEFAULT_VALUE
      ) {
        return defaultValueRest(c, plan, i, t, shouldHoistLocalizedValue)
      }
      if (base === RELATIONSHIP) {
        populate(c, plan, i, t)
      }
    }

    containerRest(c, plan, i, t, shouldHoistLocalizedValue)
    return undefined
  }

  /** The rest of `promise()` from its field hooks loop (`HAS_HOOKS` data fields). */
  const hookedRest = async (
    c: any[],
    plan: AfterReadPlan,
    i: number,
    t: Trav,
    removedFieldValue: boolean,
    shouldHoistLocalizedValue: boolean,
  ): Promise<void> => {
    const flags = plan.flags[i]!
    const key = plan.keys[i]!
    const siblingDoc = t.siblingDoc
    // Execute hooks (`shouldRunHookOnAllLocales` is false for these kinds)
    const field = plan.fields[i]
    const { indexPath, path, schemaPath } = fieldPaths(field, i, t)
    const pathSegments = path ? path.split('.') : []
    const schemaPathSegments = schemaPath ? schemaPath.split('.') : []
    const indexPathSegments = indexPath ? indexPath.split('-').filter(Boolean)?.map(Number) : []
    for (const hook of field.hooks.afterRead) {
      const hookedValue = await callUserFunction(
        hook,
        undefined,
        [
          {
            blockData: t.blockData,
            collection: c[ARG_COLLECTION],
            context: c[ARG_CONTEXT],
            currentDepth: c[ARG_CURRENT_DEPTH],
            data: c[ARG_DOC],
            depth: c[ARG_DEPTH],
            draft: c[ARG_DRAFT],
            field,
            findMany: c[ARG_FIND_MANY],
            global: c[ARG_GLOBAL],
            indexPath: indexPathSegments,
            operation: 'read',
            originalDoc: c[ARG_DOC],
            overrideAccess: c[ARG_OVERRIDE_ACCESS],
            path: pathSegments,
            req: c[ARG_REQ],
            schemaPath: schemaPathSegments,
            showHiddenFields: c[ARG_SHOW_HIDDEN_FIELDS],
            siblingData: siblingDoc,
            siblingFields: plan.fields,
            skipCompilation,
            value: siblingDoc[key],
          },
        ],
        'hook',
      )

      if (hookedValue !== undefined) {
        siblingDoc[key] = hookedValue
      }
    }

    // no virtual population; read access (if any) is skipped by `overrideAccess`
    if (!removedFieldValue && typeof siblingDoc[key] === 'undefined' && flags & HAS_DEFAULT_VALUE) {
      siblingDoc[key] = await defaultValueOf(c, plan, i, t)
    }
    if ((plan.kinds[i]! & ~LOCALIZED) === RELATIONSHIP) {
      populate(c, plan, i, t)
    }
    containerRest(c, plan, i, t, shouldHoistLocalizedValue)
  }

  /** The rest of `promise()` from its default value step (data fields without hooks). */
  const defaultValueRest = async (
    c: any[],
    plan: AfterReadPlan,
    i: number,
    t: Trav,
    shouldHoistLocalizedValue: boolean,
  ): Promise<void> => {
    t.siblingDoc[plan.keys[i]!] = await defaultValueOf(c, plan, i, t)
    if ((plan.kinds[i]! & ~LOCALIZED) === RELATIONSHIP) {
      populate(c, plan, i, t)
    }
    containerRest(c, plan, i, t, shouldHoistLocalizedValue)
  }

  /** The `getDefaultValue({ ... })` call of `siblingDoc[field.name] = await getDefaultValue(...)` */
  const defaultValueOf = (c: any[], plan: AfterReadPlan, i: number, t: Trav) => {
    const req = c[ARG_REQ]
    return getDefaultValue({
      defaultValue: plan.fields[i].defaultValue,
      locale: c[ARG_LOCALE],
      req,
      user: req.user,
      value: t.siblingDoc[plan.keys[i]!],
    })
  }

  /** `populationPromises.push(relationshipPopulationPromise({ ... }))` */
  const populate = (c: any[], plan: AfterReadPlan, i: number, t: Trav): void => {
    c[ARG_POPULATION_PROMISES].push(
      unpopulated(c, plan.fields[i], t.siblingDoc, t.parentIsLocalized) ??
        relationshipPopulationPromise({
          currentDepth: c[ARG_CURRENT_DEPTH],
          depth: c[ARG_DEPTH],
          draft: c[ARG_DRAFT],
          fallbackLocale: c[ARG_FALLBACK_LOCALE],
          field: plan.fields[i],
          locale: c[ARG_LOCALE],
          overrideAccess: c[ARG_OVERRIDE_ACCESS],
          parentIsLocalized: t.parentIsLocalized as boolean,
          populate: c[ARG_POPULATE],
          req: c[ARG_REQ],
          showHiddenFields: c[ARG_SHOW_HIDDEN_FIELDS],
          siblingDoc: t.siblingDoc,
        }),
    )
  }

  /** The nested traversals of `promise()` (its `switch (field.type)` after population). */
  const containerRest = (
    c: any[],
    plan: AfterReadPlan,
    i: number,
    t: Trav,
    shouldHoistLocalizedValue: boolean,
  ): void => {
    const kind = plan.kinds[i]!
    const base = kind & ~LOCALIZED
    const flags = plan.flags[i]!
    const key = plan.keys[i]!
    const siblingDoc = t.siblingDoc
    if (base === ARRAY) {
      const field = plan.fields[i]
      const { path, schemaPath } = fieldPaths(field, i, t)
      const rows = siblingDoc[key]
      let arraySelect = t.select?.[key]
      if (t.selectMode === 'include' && typeof arraySelect === 'object') {
        arraySelect = {
          ...arraySelect,
          id: true,
        }
      }
      if (Array.isArray(rows) && rows.length > 0) {
        const parentIsLocalized = t.parentIsLocalized || field.localized
        const rowPlan = childPlan(c, plan, i, field, parentIsLocalized)
        const rowSelect = typeof arraySelect === 'object' ? arraySelect : undefined
        rows.forEach((row, rowIndex) => {
          traverse(
            c,
            rowPlan,
            trav(
              row || {},
              rowSelect,
              t.selectMode,
              t.blockData,
              t.fieldDepth + 1,
              parentIsLocalized,
              '',
              path + '.' + rowIndex,
              schemaPath,
            ),
          )
        })
      } else if (!shouldHoistLocalizedValue && typeof rows === 'object' && rows !== null) {
        Object.values(rows).forEach((localeRows) => {
          if (Array.isArray(localeRows)) {
            localeRows.forEach((row, rowIndex) => {
              const parentIsLocalized = t.parentIsLocalized || field.localized
              traverse(
                c,
                childPlan(c, plan, i, field, parentIsLocalized),
                trav(
                  row || {},
                  undefined,
                  undefined,
                  t.blockData,
                  t.fieldDepth + 1,
                  parentIsLocalized,
                  '',
                  path + '.' + rowIndex,
                  schemaPath,
                ),
              )
            })
          }
        })
      } else if (shouldHoistLocalizedValue && (!rows || rows.length === 0)) {
        siblingDoc[key] = null
      } else if (!(flags & HIDDEN_IS_TRUE) || c[ARG_SHOW_HIDDEN_FIELDS] === true) {
        siblingDoc[key] = []
      }
    } else if (base === BLOCKS) {
      const field = plan.fields[i]
      const { path, schemaPath } = fieldPaths(field, i, t)
      const rows = siblingDoc[key]
      if (Array.isArray(rows) && rows.length > 0) {
        rows.forEach((row, rowIndex) => {
          const blockTypeToMatch = row.blockType
          const block = findBlock(c, field, blockTypeToMatch)
          const { blockSelect, blockSelectMode } = getBlockSelect({
            block,
            select: t.select?.[key],
            selectMode: t.selectMode,
          })
          if (block) {
            const parentIsLocalized = t.parentIsLocalized || field.localized
            traverse(
              c,
              blockPlan(c, block, parentIsLocalized),
              trav(
                row || {},
                typeof blockSelect === 'object' ? blockSelect : undefined,
                blockSelectMode,
                row,
                t.fieldDepth + 1,
                parentIsLocalized,
                '',
                path + '.' + rowIndex,
                schemaPath + '.' + block.slug,
              ),
            )
          }
        })
      } else if (!shouldHoistLocalizedValue && typeof rows === 'object' && rows !== null) {
        Object.values(rows).forEach((localeRows) => {
          if (Array.isArray(localeRows)) {
            localeRows.forEach((row, rowIndex) => {
              const blockTypeToMatch = row.blockType
              const block = findBlock(c, field, blockTypeToMatch)
              if (block) {
                const parentIsLocalized = t.parentIsLocalized || field.localized
                traverse(
                  c,
                  blockPlan(c, block, parentIsLocalized),
                  trav(
                    row || {},
                    undefined,
                    undefined,
                    row,
                    t.fieldDepth + 1,
                    parentIsLocalized,
                    '',
                    path + '.' + rowIndex,
                    schemaPath + '.' + block.slug,
                  ),
                )
              }
            })
          }
        })
      } else if (shouldHoistLocalizedValue && (!rows || rows.length === 0)) {
        siblingDoc[key] = null
      } else if (!(flags & HIDDEN_IS_TRUE) || c[ARG_SHOW_HIDDEN_FIELDS] === true) {
        siblingDoc[key] = []
      }
    } else if (base === GROUP || base === TAB_NAMED) {
      const field = plan.fields[i]
      const { path, schemaPath } = fieldPaths(field, i, t)
      const groupSelect = typeof t.select?.[key] === 'object' ? t.select?.[key] : undefined
      // `shouldLocalizeField` is true exactly for the `LOCALIZED` kind
      if (kind & LOCALIZED && !shouldHoistLocalizedValue) {
        Object.values(siblingDoc[key] || {}).forEach((localizedData) => {
          const parentIsLocalized = t.parentIsLocalized || field.localized
          traverse(
            c,
            childPlan(c, plan, i, field, parentIsLocalized),
            trav(
              localizedData || {},
              groupSelect,
              t.selectMode,
              t.blockData,
              t.fieldDepth + 1,
              parentIsLocalized,
              '',
              path,
              schemaPath,
            ),
          )
        })
      } else {
        const parentIsLocalized = t.parentIsLocalized || field.localized
        traverse(
          c,
          childPlan(c, plan, i, field, parentIsLocalized),
          trav(
            typeof siblingDoc[key] !== 'object' ? {} : siblingDoc[key],
            groupSelect,
            t.selectMode,
            t.blockData,
            t.fieldDepth + 1,
            parentIsLocalized,
            '',
            path,
            schemaPath,
          ),
        )
      }
    } else if (base === TAB_UNNAMED) {
      const field = plan.fields[i]
      const { indexPath, schemaPath } = fieldPaths(field, i, t)
      const parentIsLocalized = t.parentIsLocalized || field.localized
      traverse(
        c,
        childPlan(c, plan, i, field, parentIsLocalized),
        trav(
          siblingDoc,
          t.select,
          t.selectMode,
          t.blockData,
          t.fieldDepth,
          parentIsLocalized,
          indexPath,
          t.parentPath,
          schemaPath,
        ),
      )
    } else if (base === TABS) {
      const field = plan.fields[i]
      const { indexPath, path, schemaPath } = fieldPaths(field, i, t)
      // `traverse` routed this field here only with a tabs plan whose tabs all run in the host
      traverse(
        c,
        tabsPlan(c, plan, i, t.parentIsLocalized)!,
        trav(
          siblingDoc,
          t.select,
          t.selectMode,
          t.blockData,
          t.fieldDepth,
          t.parentIsLocalized,
          indexPath,
          path,
          schemaPath,
        ),
      )
    } else if (base === UNNAMED) {
      const field = plan.fields[i]
      const { indexPath, schemaPath } = fieldPaths(field, i, t)
      traverse(
        c,
        childPlan(c, plan, i, field, t.parentIsLocalized),
        trav(
          siblingDoc,
          t.select,
          t.selectMode,
          t.blockData,
          t.fieldDepth,
          t.parentIsLocalized,
          indexPath,
          t.parentPath,
          schemaPath,
        ),
      )
    }
  }

  return (c: any[], plan: AfterReadPlan, siblingDoc: any, select: any, selectMode: unknown) =>
    traverse(c, plan, trav(siblingDoc, select, selectMode, undefined, 0, false, '', '', ''))
}
