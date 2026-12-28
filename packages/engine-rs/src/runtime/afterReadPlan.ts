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
 * populate at this depth pushes a population promise that settles in upstream's jobs
 * (`unpopulated`).
 *
 * Like the Rust port, a traversal iterates the decoded fields (RUST_CORE_DESIGN.md section 7:
 * config mutations after the first traversal are not seen).
 */

import { fieldHasMaxDepth, tabHasName } from '../../../payload/src/fields/config/types.js'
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
/** How this call's sync-completed fields and unpopulated relationships settle (`MODE_*`). */
export const ARG_PROMISE_MODE = 18

/**
 * `fieldPromises` / `populationPromises` are visible to nobody but `afterReadLoop` until a field
 * runs upstream's `promise()` (`hookedLeaf`), which hands both arrays to rich text editor hooks.
 * Until then a field whose `promise()` completed pushes the shared `SETTLED` instead of a fresh
 * fulfilled promise; `afterReadLoop` awaits one `SETTLED` in place of all of them (fulfilled
 * elements of `Promise.all` only count down: their jobs are queued together when `Promise.all`
 * runs, so how many there are and where they sit changes no other job's order). When a field
 * exposes the arrays, the `SETTLED` entries become fresh fulfilled promises first (`expose`), and
 * fields push fresh ones from then on.
 */
const MODE_LAZY = 0
/**
 * `MODE_LAZY`, and no field reachable from the root plan can expose the arrays to code that reads
 * their entries (`canExpose`): an unpopulated relationship's promise, which settles one or two
 * jobs after it is created and therefore before `afterReadLoop` awaits `populationPromises` (its
 * field's own entry in `fieldPromises` is awaited first), is `SETTLED` too. A field that runs
 * upstream's `promise()` here hands the arrays only to code that pushes onto them or passes them
 * on (`isInertField`), so the `SETTLED` entries stay (no `expose`).
 */
const MODE_CLEAN = 1
const MODE_EXPOSED = 2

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

/** The entry of a field whose `promise()` completed, while the arrays are not exposed. */
export const SETTLED: Promise<void> = Promise.resolve()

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
const isArray = Array.isArray
const objectValues = Object.values
// eslint-disable-next-line @typescript-eslint/unbound-method -- called through `reflectApply`
const promiseThen = Promise.prototype.then
const noop = (): void => {}

const reflectGet = Reflect.get
/**
 * `doc[key]`, the same `[[Get]]` (receiver `doc`) as `Reflect.get(doc, key)` for an object (a
 * proxy's `get` trap and a getter see the same arguments). The difference is V8's: a megamorphic
 * `doc[key]` of a key `doc` does not own probes the global stub cache and calls into the runtime on
 * a miss, which the traversal's many (doc shape, absent field) pairs make the common case, while
 * `Reflect.get` walks the prototype chain in its builtin. Non-objects keep `doc[key]` (its
 * primitive lookup and its error for `null` / `undefined`).
 */
const docGet = (doc: any, key: PropertyKey): any =>
  typeof doc === 'object' && doc !== null ? reflectGet(doc, key) : doc[key]

/** A promise settled by one reaction job of `promise`, queued now (as `await promise`). */
const afterJob = (promise: Promise<unknown>, onFulfilled: () => void = noop): Promise<void> =>
  reflectApply(promiseThen, promise, [onFulfilled])

/**
 * `relationshipPopulationPromise(...)` of a relationship or upload field (`fast_kind`
 * RELATIONSHIP) whose value is not populated at this depth: no `hasMany`, one `relationTo`, not
 * `locale: 'all'` with `localized`, and `populateDepth && currentDepth <= populateDepth` false.
 * Upstream then reads the value; when it is truthy it reads it again as `populate()`'s `data`
 * and `populate()` writes it back (as `id`, through `toString()` for other primitives) when
 * `relationTo` is a collection. Its promise settles after one awaited job (`await
 * Promise.all(rowPromises)` of no rows), or two with a value (`await populate(...)` first), and
 * rejects as upstream's when a step throws (`SETTLED` instead of a promise that settles, with
 * `MODE_CLEAN`). `undefined` (and no doc read) for other fields.
 */
const unpopulated = (c: any[], field: any, siblingDoc: any): Promise<void> | undefined => {
  if (
    field.type === 'join' ||
    field.hasMany ||
    Array.isArray(field.relationTo) ||
    (field.localized && c[ARG_LOCALE] === 'all')
  ) {
    return undefined
  }
  const depth = c[ARG_DEPTH]
  const populateDepth = fieldHasMaxDepth(field) && field.maxDepth < depth ? field.maxDepth : depth
  if (populateDepth && c[ARG_CURRENT_DEPTH] <= populateDepth) {
    return undefined
  }
  let data
  try {
    if (!docGet(siblingDoc, field.name)) {
      return c[ARG_PROMISE_MODE] === MODE_CLEAN ? SETTLED : afterJob(FULFILLED)
    }
    data = docGet(siblingDoc, field.name)
  } catch (error) {
    return rejected(error)
  }
  try {
    const relatedCollection = c[ARG_REQ].payload.collections[field.relationTo]
    if (relatedCollection) {
      let id = data
      if (
        typeof id !== 'string' &&
        typeof id !== 'number' &&
        typeof id?.toString === 'function' &&
        typeof id !== 'object'
      ) {
        id = id.toString()
      }
      // `if (relatedCollection.config.trash && relationshipValue)`, `relationshipValue` unset
      void relatedCollection.config.trash
      siblingDoc[field.name] = id
    }
  } catch (error) {
    return afterJob(FULFILLED, () => {
      throw error
    })
  }
  return c[ARG_PROMISE_MODE] === MODE_CLEAN ? SETTLED : afterJob(afterJob(FULFILLED))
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

const lexicalAfterReadMarker = Symbol.for('payload.engine-rs.lexicalAfterRead')
const lexicalStaticSubFieldsMarker = Symbol.for('payload.engine-rs.lexicalStaticSubFields')
// eslint-disable-next-line @typescript-eslint/unbound-method -- called through `reflectApply`
const mapForEach = Map.prototype.forEach

/**
 * Whether upstream's `promise()` of `field` hands `fieldPromises` / `populationPromises` only to
 * code that pushes onto them or passes them on, never reading their entries. In promise.ts the
 * arrays go only to the nested `traverseFields` of `array`, `blocks` (every block a row could
 * match: `configBlocks` and `field.blocks`), `collapsible`, `group`, `row`, `tab` and `tabs`
 * fields, whose `promise()` calls are the same, and to a `richText` field's editor `afterRead`
 * hooks (`isInertEditor`); field hooks and field access get neither. `false` when unsure.
 */
const isInertField = (field: any, configBlocks: unknown, seen: Set<unknown>): boolean => {
  if (typeof field !== 'object' || field === null) {
    return false
  }
  switch (field.type) {
    case 'array':
    case 'collapsible':
    case 'group':
    case 'row':
    case 'tab':
      return isInertFields(field.fields, configBlocks, seen)
    case 'blocks': {
      if (typeof configBlocks !== 'object' || configBlocks === null || !isArray(field.blocks)) {
        return false
      }
      const candidates = objectValues(configBlocks)
      for (let b = 0; b < candidates.length + field.blocks.length; b++) {
        const block = b < candidates.length ? candidates[b] : field.blocks[b - candidates.length]
        if (
          typeof block === 'object' &&
          block !== null &&
          !isInertFields((block as any).fields, configBlocks, seen)
        ) {
          return false
        }
      }
      return true
    }
    case 'richText':
      return isInertEditor(field.editor, configBlocks, seen)
    case 'tabs': {
      const tabs = field.tabs
      if (!isArray(tabs)) {
        return false
      }
      for (let tab = 0; tab < tabs.length; tab++) {
        if (
          typeof tabs[tab] !== 'object' ||
          tabs[tab] === null ||
          !isInertFields(tabs[tab].fields, configBlocks, seen)
        ) {
          return false
        }
      }
      return true
    }
    default:
      return true
  }
}

const isInertFields = (fields: unknown, configBlocks: unknown, seen: Set<unknown>): boolean => {
  if (!isArray(fields)) {
    return false
  }
  if (seen.has(fields)) {
    return true
  }
  seen.add(fields)
  for (let i = 0; i < fields.length; i++) {
    if (!isInertField(fields[i], configBlocks, seen)) {
      return false
    }
  }
  return true
}

/**
 * promise.ts runs `editor.hooks.afterRead` when it has a `length`. Inert: none, or only lexical's
 * own hook (richtext-lexical hooks.ts, marked with its editor config) with no feature `afterRead`
 * hooks and no node `afterRead` hooks (both receive the arrays); it passes them only to the
 * `afterReadTraverseFields` of node sub-fields, which must be static (marked by the feature with
 * the fields `getSubFields` returns) and inert themselves.
 */
const isInertEditor = (editor: any, configBlocks: unknown, seen: Set<unknown>): boolean => {
  if (typeof editor !== 'object' || editor === null) {
    return false
  }
  const hooks = editor.hooks?.afterRead
  if (!hooks?.length) {
    return true
  }
  if (!isArray(hooks)) {
    return false
  }
  for (let h = 0; h < hooks.length; h++) {
    const editorConfig =
      typeof hooks[h] === 'function' ? hooks[h][lexicalAfterReadMarker] : undefined
    const features = editorConfig?.features
    if (typeof features !== 'object' || features === null || features.hooks?.afterRead?.length) {
      return false
    }
    const nodeHooks = features.nodeHooks?.afterRead
    if (nodeHooks !== undefined && !(nodeHooks instanceof Map && nodeHooks.size === 0)) {
      return false
    }
    const getSubFields = features.getSubFields
    if (getSubFields === undefined) {
      continue
    }
    if (!(getSubFields instanceof Map)) {
      return false
    }
    let inert = true
    reflectApply(mapForEach, getSubFields, [
      (fn: any) => {
        inert &&=
          typeof fn === 'function' &&
          isInertFields(fn[lexicalStaticSubFieldsMarker], configBlocks, seen)
      },
    ])
    if (!inert) {
      return false
    }
  }
  return true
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
        if (c[ARG_PROMISE_MODE] === MODE_LAZY) {
          expose(c)
        }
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
        fieldPromises.push(
          promise ?? (c[ARG_PROMISE_MODE] === MODE_EXPOSED ? fulfilled() : SETTLED),
        )
      }
    }
  }

  /** The arrays become visible to user code: `SETTLED` entries become fresh fulfilled promises. */
  const expose = (c: any[]): void => {
    const fieldPromises = c[ARG_FIELD_PROMISES]
    for (let j = 0; j < fieldPromises.length; j++) {
      if (fieldPromises[j] === SETTLED) {
        fieldPromises[j] = fulfilled()
      }
    }
    c[ARG_PROMISE_MODE] = MODE_EXPOSED
  }

  /** `canExpose` per root plan, for calls with `isLocalizedFast` arguments. */
  const exposure = new WeakMap<AfterReadPlan, boolean>()

  /**
   * Whether a traversal of `root` can reach a field that runs upstream's `promise()` and hands the
   * arrays to code that may read their entries (not `isInertField`): walks every nested plan the
   * traversal could use (group / tab / row / array row plans, every block a row could match:
   * `req.payload.blocks` and `field.blocks`), creating them as the traversal would. `true` when
   * unsure (a plan that is not an array, a lookup that throws).
   */
  const canExpose = (c: any[], root: AfterReadPlan): boolean => {
    const seen = new Set<AfterReadPlan>()
    const inertSeen = new Set<unknown>()
    // no live built-ins (`Array.prototype.push`, iterators): user code may observe those
    const stack: [AfterReadPlan, boolean][] = [[root, false]]
    try {
      const configBlocks = c[ARG_REQ].payload.blocks
      while (stack.length > 0) {
        const [plan, parentIsLocalized] = stack[stack.length - 1]!
        stack.length--
        if (seen.has(plan)) {
          continue
        }
        seen.add(plan)
        if (!plan.isArray) {
          return true
        }
        const kinds = plan.kinds
        for (let i = 0; i < kinds.length; i++) {
          const kind = kinds[i]!
          if (!isFastKind(c, kind)) {
            if (!isInertField(plan.fields[i], configBlocks, inertSeen)) {
              return true
            }
            continue
          }
          const base = kind & ~LOCALIZED
          if (base === GROUP || base === TAB_NAMED || base === ARRAY || base === TAB_UNNAMED) {
            const field = plan.fields[i]
            const localized = Boolean(parentIsLocalized || field.localized)
            stack[stack.length] = [childPlan(c, plan, i, field, localized), localized]
          } else if (base === UNNAMED) {
            stack[stack.length] = [
              childPlan(c, plan, i, plan.fields[i], parentIsLocalized),
              parentIsLocalized,
            ]
          } else if (base === TABS) {
            const tabs = tabsPlan(c, plan, i, parentIsLocalized)
            let allFast = tabs !== undefined
            for (let tab = 0; allFast && tab < tabs!.kinds.length; tab++) {
              allFast = isFastKind(c, tabs!.kinds[tab]!)
            }
            if (!allFast) {
              // the whole `tabs` field runs upstream's `promise()` (`areTabsFast`)
              if (!isInertField(plan.fields[i], configBlocks, inertSeen)) {
                return true
              }
              continue
            }
            stack[stack.length] = [tabs!, parentIsLocalized]
          } else if (base === BLOCKS) {
            const field = plan.fields[i]
            const localized = Boolean(parentIsLocalized || field.localized)
            const blocks = c[ARG_REQ].payload.blocks
            if (typeof blocks !== 'object' || blocks === null || !isArray(field.blocks)) {
              return true
            }
            const candidates = objectValues(blocks)
            for (let b = 0; b < candidates.length + field.blocks.length; b++) {
              const block =
                b < candidates.length ? candidates[b] : field.blocks[b - candidates.length]
              if (typeof block === 'object' && block !== null) {
                stack[stack.length] = [blockPlan(c, block, localized), localized]
              }
            }
          }
        }
      }
    } catch {
      return true
    }
    return false
  }

  /** The `ARG_PROMISE_MODE` a call starts with. */
  const promiseMode = (c: any[], plan: AfterReadPlan): number => {
    if (!isLocalizedFast(c)) {
      return MODE_LAZY
    }
    let exposes = exposure.get(plan)
    if (exposes === undefined) {
      exposes = canExpose(c, plan)
      exposure.set(plan, exposes)
    }
    return exposes ? MODE_LAZY : MODE_CLEAN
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
      typeof docGet(siblingDoc, key) !== 'undefined' &&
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
      typeof docGet(siblingDoc, key) === 'object' &&
      docGet(siblingDoc, key) !== null &&
      kind & LOCALIZED &&
      c[ARG_LOCALE] !== 'all' &&
      c[ARG_REQ].payload.config.localization
    ) {
      shouldHoistLocalizedValue = true
      hoistLocalizedValue(c, plan.fields[i], key, siblingDoc)
    }

    // Sanitize outgoing field value
    if (base === GROUP && typeof docGet(siblingDoc, key) === 'undefined') {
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
        typeof docGet(siblingDoc, key) === 'undefined' &&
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
            value: docGet(siblingDoc, key),
          },
        ],
        'hook',
      )

      if (hookedValue !== undefined) {
        siblingDoc[key] = hookedValue
      }
    }

    // no virtual population; read access (if any) is skipped by `overrideAccess`
    if (
      !removedFieldValue &&
      typeof docGet(siblingDoc, key) === 'undefined' &&
      flags & HAS_DEFAULT_VALUE
    ) {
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
      unpopulated(c, plan.fields[i], t.siblingDoc) ??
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
      const rows = docGet(siblingDoc, key)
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
      const rows = docGet(siblingDoc, key)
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
        Object.values(docGet(siblingDoc, key) || {}).forEach((localizedData) => {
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
            typeof docGet(siblingDoc, key) !== 'object' ? {} : docGet(siblingDoc, key),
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

  return (c: any[], plan: AfterReadPlan, siblingDoc: any, select: any, selectMode: unknown) => {
    c[ARG_PROMISE_MODE] = promiseMode(c, plan)
    traverse(c, plan, trav(siblingDoc, select, selectMode, undefined, 0, false, '', '', ''))
  }
}
