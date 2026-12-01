/**
 * Upstream's `afterRead` field traversal (`packages/payload/src/fields/hooks/afterRead/{index,
 * traverseFields,promise}.ts`) for the hooked read lane (`./hooked.ts`): the same statements in
 * the same order with the same `await`s, so every user function (field hooks, field read access,
 * default value functions, rich text editor hooks, population) is called in upstream's order, with
 * upstream's arguments, at upstream's microtask tick.
 *
 * What differs is only how the traversal reaches each field: no per-field argument object for
 * `promise()` (the per-call and per-level values are shared), the field paths are built from a
 * per-level prefix, and the `path` / `schemaPath` / `indexPath` segments are split only when a
 * hook receives them. A field that cannot reach an `await` (no hooks, no field read access without
 * `overrideAccess`, no default value, not rich text) runs as a plain function and pushes an already
 * fulfilled promise, which `Promise.all` treats exactly like the fulfilled promise of upstream's
 * `promise()` call.
 */
import { MissingEditorProp } from '../../../payload/src/errors/index.js'
import { getDefaultValue } from '../../../payload/src/fields/getDefaultValue.js'
import { getFieldPaths } from '../../../payload/src/fields/getFieldPaths.js'
import { relationshipPopulationPromise } from '../../../payload/src/fields/hooks/afterRead/relationshipPopulationPromise.js'
import { virtualFieldPopulationPromise } from '../../../payload/src/fields/hooks/afterRead/virtualFieldPopulationPromise.js'
import { callUserFunction } from '../../../payload/src/utilities/callUserFunction.js'
import { getBlockSelect } from '../../../payload/src/utilities/getBlockSelect.js'
import { getSelectMode } from '../../../payload/src/utilities/getSelectMode.js'
import { skipCompilation } from '../../../payload/src/utilities/skipCompilation.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- sanitized config and document shapes */
type Any = any

/** The values every field of one `afterRead` call sees. */
type Call = {
  collection: Any
  context: Any
  currentDepth: number
  depth: number
  doc: Any
  draft: Any
  fallbackLocale: Any
  fieldPromises: Promise<void>[]
  findMany: Any
  flattenLocales: Any
  global: Any
  isLocalized: boolean
  locale: Any
  overrideAccess: Any
  populate: Any
  populationPromises: Promise<void>[]
  req: Any
  showHiddenFields: Any
}

/** One `traverseFields` call. */
type Level = {
  blockData: Any
  fieldDepth: number
  fields: Any[]
  parentIndexPath: string
  parentIsLocalized: Any
  parentPath: string
  parentSchemaPath: string
  /** `getFieldPaths`' path prefix of a named field (the parent path without a trailing `_index-`) */
  pathPrefix: string
  /** `pathPrefix` without its trailing `.`, split (`[]` when empty): computed on first use */
  pathPrefixSegments: string[] | undefined
  schemaPathPrefix: string
  /** `schemaPathPrefix` without its trailing `.`, split (`[]` when empty): computed on first use */
  schemaPathPrefixSegments: string[] | undefined
  select: Any
  selectMode: Any
  siblingDoc: Any
  triggerAccessControl: boolean
  triggerHooks: boolean
}

const fulfilled = Promise.resolve()

/** `PAYLOAD_RS_FUSE_HOOKED_TRIM=off` (a measurement switch): every hook's path segments split. */
const isTrimmed = process.env.PAYLOAD_RS_FUSE_HOOKED_TRIM !== 'off'

type LevelArgs = Omit<
  Level,
  | 'pathPrefix'
  | 'pathPrefixSegments'
  | 'schemaPathPrefix'
  | 'schemaPathPrefixSegments'
  | 'triggerAccessControl'
  | 'triggerHooks'
>

const level = (args: LevelArgs): Level => {
  const { parentPath, parentSchemaPath } = args
  const lastDot = parentPath.lastIndexOf('.')
  const parentPathToUse = parentPath.startsWith('_index-', lastDot + 1)
    ? parentPath.slice(0, Math.max(lastDot, 0))
    : parentPath
  return {
    ...args,
    pathPrefix: parentPathToUse ? parentPathToUse + '.' : '',
    pathPrefixSegments: undefined,
    schemaPathPrefix: parentSchemaPath ? parentSchemaPath + '.' : '',
    schemaPathPrefixSegments: undefined,
    triggerAccessControl: true,
    triggerHooks: true,
  }
}

/** `afterRead(args)` of upstream (`fields/hooks/afterRead/index.ts`). */
export const hookedAfterRead = async (args: Any): Promise<Any> => {
  const {
    collection,
    context,
    currentDepth: incomingCurrentDepth,
    depth: incomingDepth,
    doc: incomingDoc,
    draft,
    fallbackLocale,
    findMany,
    flattenLocales = true,
    global,
    locale,
    overrideAccess,
    populate,
    req,
    select,
    showHiddenFields,
  } = args

  const fieldPromises: Promise<void>[] = []
  const populationPromises: Promise<void>[] = []

  let depth =
    incomingDepth || incomingDepth === 0
      ? parseInt(String(incomingDepth), 10)
      : req.payload.config.defaultDepth
  if (depth > req.payload.config.maxDepth) {
    depth = req.payload.config.maxDepth
  }

  const currentDepth = incomingCurrentDepth || 1

  const call: Call = {
    collection,
    context,
    currentDepth,
    depth,
    doc: incomingDoc,
    draft,
    fallbackLocale,
    fieldPromises,
    findMany: findMany!,
    flattenLocales,
    global,
    isLocalized: false,
    locale,
    overrideAccess,
    populate,
    populationPromises,
    req,
    showHiddenFields,
  }
  traverse(
    call,
    level({
      blockData: undefined,
      fieldDepth: 0,
      fields: (collection?.fields || global?.fields)!,
      parentIndexPath: '',
      parentIsLocalized: false,
      parentPath: '',
      parentSchemaPath: '',
      select,
      selectMode: select ? getSelectMode(select) : undefined,
      siblingDoc: incomingDoc,
    }),
  )

  let iterations = 0
  while (fieldPromises.length > 0 || populationPromises.length > 0) {
    const currentFieldPromises = fieldPromises.splice(0, fieldPromises.length)
    const currentPopulationPromises = populationPromises.splice(0, populationPromises.length)

    await Promise.all(currentFieldPromises)
    await Promise.all(currentPopulationPromises)

    iterations++
    if (iterations >= 100) {
      throw new Error(
        'Infinite afterRead promise loop detected. A hook is likely adding field promises in an infinitely recursive way.',
      )
    }
  }
  return incomingDoc
}

/** `traverseFields`: `fields.forEach((field, fieldIndex) => fieldPromises.push(promise(...)))` */
const traverse = (call: Call, at: Level) => {
  const { fields } = at
  const length = fields.length
  for (let fieldIndex = 0; fieldIndex < length; fieldIndex++) {
    if (fieldIndex in fields) {
      call.fieldPromises.push(fieldPromise(call, at, fields[fieldIndex], fieldIndex))
    }
  }
}

/** Whether the field's `promise()` can reach an `await` (read where upstream reads them). */
const mayAwait = (call: Call, at: Level, field: Any): boolean => {
  if (field.type === 'richText') {
    return true
  }
  if (!('name' in field) || field.type === 'ui') {
    return false
  }
  if (at.triggerHooks && 'hooks' in field && field.hooks?.afterRead?.length) {
    return true
  }
  if (at.triggerAccessControl && field.access && field.access.read && !call.overrideAccess) {
    return true
  }
  return typeof field.defaultValue !== 'undefined'
}

const fieldPromise = (call: Call, at: Level, field: Any, fieldIndex: number): Promise<void> => {
  if (mayAwait(call, at, field)) {
    return promise(call, at, field, fieldIndex)
  }
  try {
    plainPromise(call, at, field, fieldIndex)
    return fulfilled
  } catch (error) {
    // the async `promise()` would have returned it rejected
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the thrown value, unchanged
    return Promise.reject(error)
  }
}

type Paths = { indexPath: string; path: string; schemaPath: string }

const paths = (at: Level, field: Any, fieldIndex: number): Paths =>
  'name' in field
    ? {
        indexPath: '',
        path: at.pathPrefix + field.name,
        schemaPath: at.schemaPathPrefix + field.name,
      }
    : getFieldPaths({
        field,
        index: fieldIndex,
        parentIndexPath: at.parentIndexPath,
        parentPath: at.parentPath,
        parentSchemaPath: at.parentSchemaPath,
      })

type Segments = { indexPath: number[]; path: string[]; schemaPath: string[] }

const segments = ({ indexPath, path, schemaPath }: Paths): Segments => ({
  indexPath: indexPath ? indexPath.split('-').filter(Boolean)?.map(Number) : [],
  path: path ? path.split('.') : [],
  schemaPath: schemaPath ? schemaPath.split('.') : [],
})

/**
 * `segments(paths(at, field))`, for a named field from the level's split prefixes: `prefix + name`
 * split at `.` is the prefix's segments followed by the name when the name holds no `.`. Fresh
 * arrays per call, as upstream's `split`.
 */
const fieldSegments = (at: Level, field: Any, fieldPaths: Paths): Segments => {
  const name: unknown = field.name
  if (!isTrimmed || !('name' in field) || typeof name !== 'string' || name.includes('.')) {
    return segments(fieldPaths)
  }
  const pathPrefixSegments = (at.pathPrefixSegments ??= at.pathPrefix
    ? at.pathPrefix.slice(0, -1).split('.')
    : [])
  const schemaPathPrefixSegments = (at.schemaPathPrefixSegments ??= at.schemaPathPrefix
    ? at.schemaPathPrefix.slice(0, -1).split('.')
    : [])
  return {
    indexPath: [],
    path: fieldPaths.path ? appended(pathPrefixSegments, name) : [],
    schemaPath: fieldPaths.schemaPath ? appended(schemaPathPrefixSegments, name) : [],
  }
}

/** A new array of `segments` followed by `name` (a plain copy: faster than spreading). */
const appended = (segments: string[], name: string) => {
  const length = segments.length
  const result: string[] = new Array(length + 1)
  for (let index = 0; index < length; index++) {
    result[index] = segments[index]!
  }
  result[length] = name
  return result
}

/**
 * The part of `promise()` before the hooks: hidden fields, select, locale hoisting, sanitizing.
 * `undefined`: `stripUnselectedFields` stopped the field.
 */
const before = (call: Call, at: Level, field: Any, fieldPaths: Paths) => {
  const { siblingDoc } = at
  const fieldAffectsDataResult = 'name' in field && field.type !== 'ui'
  let removedFieldValue = false

  const isTopLevelIDField = fieldAffectsDataResult && field.name === 'id' && at.fieldDepth === 0

  if (
    fieldAffectsDataResult &&
    field.hidden &&
    typeof siblingDoc[field.name!] !== 'undefined' &&
    !call.showHiddenFields &&
    !isTopLevelIDField
  ) {
    removedFieldValue = true
    delete siblingDoc[field.name!]
  }

  if (fieldPaths.path !== 'id') {
    // stripUnselectedFields
    const { select, selectMode } = at
    if (fieldAffectsDataResult && select && selectMode && field.name) {
      if (selectMode === 'include') {
        if (!select[field.name]) {
          delete siblingDoc[field.name]
          return undefined
        }
      }
      if (selectMode === 'exclude') {
        if (select[field.name] === false) {
          delete siblingDoc[field.name]
          return undefined
        }
      }
    }
  }

  // fieldShouldBeLocalized
  const shouldLocalizeField = Boolean(field.localized) && !at.parentIsLocalized

  const { fallbackLocale, locale } = call
  const shouldHoistLocalizedValue: boolean = Boolean(
    call.flattenLocales &&
    fieldAffectsDataResult &&
    typeof siblingDoc[field.name!] === 'object' &&
    siblingDoc[field.name!] !== null &&
    shouldLocalizeField &&
    locale !== 'all' &&
    call.req.payload.config.localization,
  )

  if (fieldAffectsDataResult && shouldHoistLocalizedValue) {
    const value = siblingDoc[field.name!][locale!]

    let hoistedValue = value

    if (fallbackLocale && fallbackLocale !== locale) {
      let fallbackValue
      const isNullOrUndefined = typeof value === 'undefined' || value === null

      if (Array.isArray(fallbackLocale)) {
        for (const fallback of fallbackLocale) {
          const val = siblingDoc[field.name!]?.[fallback]
          if (val !== undefined && val !== null && val !== '') {
            fallbackValue = val
            break
          }
        }
      } else {
        fallbackValue = siblingDoc[field.name!][fallbackLocale]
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

    siblingDoc[field.name!] = hoistedValue
  }

  switch (field.type) {
    case 'group': {
      if (fieldAffectsDataResult && typeof siblingDoc[field.name] === 'undefined') {
        siblingDoc[field.name] = {}
      }
      break
    }
    case 'point': {
      const pointDoc = siblingDoc[field.name]
      if (Array.isArray(pointDoc?.coordinates) && pointDoc.coordinates.length === 2) {
        siblingDoc[field.name] = pointDoc.coordinates
      } else {
        siblingDoc[field.name] = undefined
      }
      break
    }
    case 'richText': {
      if (!field?.editor) {
        throw new MissingEditorProp(field)
      }
      if (typeof field?.editor === 'function') {
        throw new Error('Attempted to access unsanitized rich text editor.')
      }
      break
    }
    case 'tabs': {
      field.tabs.forEach((tab: Any) => {
        if (
          'name' in tab &&
          (typeof siblingDoc[tab.name] === 'undefined' || siblingDoc[tab.name] === null)
        ) {
          siblingDoc[tab.name] = {}
        }
      })
      break
    }
    default: {
      break
    }
  }

  const shouldRunHookOnAllLocales =
    locale === 'all' &&
    'name' in field &&
    typeof field.name === 'string' &&
    !shouldHoistLocalizedValue &&
    shouldLocalizeField &&
    typeof siblingDoc[field.name] === 'object'

  return {
    fieldAffectsDataResult,
    removedFieldValue,
    shouldHoistLocalizedValue,
    shouldLocalizeField,
    shouldRunHookOnAllLocales,
  }
}

type Before = Exclude<ReturnType<typeof before>, undefined>

/** `promise()` of a field that cannot reach an `await` (`mayAwait` is false). */
const plainPromise = (call: Call, at: Level, field: Any, fieldIndex: number) => {
  const fieldPaths = paths(at, field, fieldIndex)
  const state = before(call, at, field, fieldPaths)
  if (!state) {
    return
  }
  if (state.fieldAffectsDataResult) {
    pushPopulation(call, at, field)
  }
  children(call, at, field, fieldPaths, state)
}

/** Upstream's `promise()` (async: every `await` where upstream has it). */
const promise = async (call: Call, at: Level, field: Any, fieldIndex: number): Promise<void> => {
  const fieldPaths = paths(at, field, fieldIndex)
  let hookSegments: Segments | undefined
  const state = before(call, at, field, fieldPaths)
  if (!state) {
    return
  }
  const { siblingDoc } = at
  const { doc, overrideAccess } = call
  const { fieldAffectsDataResult, removedFieldValue, shouldRunHookOnAllLocales } = state

  if (fieldAffectsDataResult) {
    if (at.triggerHooks && 'hooks' in field && field.hooks?.afterRead) {
      hookSegments ??= fieldSegments(at, field, fieldPaths)
      for (const hook of field.hooks.afterRead) {
        if (shouldRunHookOnAllLocales) {
          const localesAndValues = Object.entries(siblingDoc[field.name])
          await Promise.all(
            localesAndValues.map(async ([localeKey, value]) => {
              const hookedValue = await callUserFunction(
                hook,
                undefined,
                [fieldHookArgs(call, at, field, hookSegments!, value)],
                'hook',
              )

              if (hookedValue !== undefined) {
                siblingDoc[field.name][localeKey] = hookedValue
              }
            }),
          )
        } else {
          const hookedValue = await callUserFunction(
            hook,
            undefined,
            [fieldHookArgs(call, at, field, hookSegments, siblingDoc[field.name])],
            'hook',
          )

          if (hookedValue !== undefined) {
            siblingDoc[field.name] = hookedValue
          }
        }
      }
    }

    if ('virtual' in field && typeof field.virtual === 'string') {
      pushVirtual(call, at, field)
    }

    let allowDefaultValue = true
    if (at.triggerAccessControl && field.access && field.access.read) {
      const { blockData } = at
      const { collection, global, req } = call
      const canReadField = overrideAccess
        ? true
        : await callUserFunction(
            field.access.read,
            field.access,
            [
              collection
                ? {
                    id: doc.id as number | string,
                    blockData,
                    collection,
                    data: doc,
                    doc,
                    req,
                    siblingData: siblingDoc,
                    skipCompilation,
                  }
                : {
                    id: doc.id as number | string,
                    blockData,
                    data: doc,
                    doc,
                    global: global!,
                    req,
                    siblingData: siblingDoc,
                    skipCompilation,
                  },
            ],
            'field.access.read',
          )

      if (!canReadField) {
        allowDefaultValue = false
        delete siblingDoc[field.name!]
      }
    }

    if (
      !removedFieldValue &&
      allowDefaultValue &&
      typeof siblingDoc[field.name!] === 'undefined' &&
      typeof field.defaultValue !== 'undefined'
    ) {
      siblingDoc[field.name!] = await getDefaultValue({
        defaultValue: field.defaultValue,
        locale: call.locale!,
        req: call.req,
        user: call.req.user,
        value: siblingDoc[field.name!],
      })
    }

    if (field.type === 'relationship' || field.type === 'upload' || field.type === 'join') {
      call.populationPromises.push(relationshipPopulation(call, at, field))
    }
  }

  if (field.type === 'richText') {
    // `promise()`'s `case 'richText'`: the editor's `afterRead` hooks
    const editor = field?.editor
    if (!editor) {
      throw new MissingEditorProp(field)
    }
    if (typeof editor === 'function') {
      throw new Error('Attempted to access unsanitized rich text editor.')
    }
    if (editor?.hooks?.afterRead?.length) {
      hookSegments ??= fieldSegments(at, field, fieldPaths)
      for (const hook of editor.hooks.afterRead) {
        if (shouldRunHookOnAllLocales) {
          const localesAndValues = Object.entries(siblingDoc[field.name])

          await Promise.all(
            localesAndValues.map(async ([locale, value]) => {
              const hookedValue = await callUserFunction(
                hook,
                undefined,
                [editorHookArgs(call, at, field, hookSegments!, locale, value)],
                'hook',
              )

              if (hookedValue !== undefined) {
                siblingDoc[field.name][locale] = hookedValue
              }
            }),
          )
        } else {
          const hookedValue = await callUserFunction(
            hook,
            undefined,
            [editorHookArgs(call, at, field, hookSegments, call.locale!, siblingDoc[field.name])],
            'hook',
          )

          if (hookedValue !== undefined) {
            siblingDoc[field.name] = hookedValue
          }
        }
      }
    }
    return
  }
  children(call, at, field, fieldPaths, state)
}

const fieldHookArgs = (call: Call, at: Level, field: Any, fieldSegments: Segments, value: Any) => ({
  blockData: at.blockData,
  collection: call.collection,
  context: call.context,
  currentDepth: call.currentDepth,
  data: call.doc,
  depth: call.depth,
  draft: call.draft,
  field,
  findMany: call.findMany,
  global: call.global,
  indexPath: fieldSegments.indexPath,
  operation: 'read',
  originalDoc: call.doc,
  overrideAccess: call.overrideAccess,
  path: fieldSegments.path,
  req: call.req,
  schemaPath: fieldSegments.schemaPath,
  showHiddenFields: call.showHiddenFields,
  siblingData: at.siblingDoc,
  siblingFields: at.fields,
  skipCompilation,
  value,
})

const editorHookArgs = (
  call: Call,
  at: Level,
  field: Any,
  fieldSegments: Segments,
  locale: Any,
  value: Any,
) => ({
  collection: call.collection,
  context: call.context,
  currentDepth: call.currentDepth,
  data: call.doc,
  depth: call.depth,
  draft: call.draft,
  fallbackLocale: call.fallbackLocale!,
  field,
  fieldPromises: call.fieldPromises,
  findMany: call.findMany,
  flattenLocales: call.flattenLocales,
  global: call.global,
  indexPath: fieldSegments.indexPath,
  locale,
  operation: 'read',
  originalDoc: call.doc,
  overrideAccess: call.overrideAccess,
  parentIsLocalized: at.parentIsLocalized!,
  path: fieldSegments.path,
  populate: call.populate,
  populationPromises: call.populationPromises,
  req: call.req,
  schemaPath: fieldSegments.schemaPath,
  showHiddenFields: call.showHiddenFields,
  siblingData: at.siblingDoc,
  triggerAccessControl: at.triggerAccessControl,
  triggerHooks: at.triggerHooks,
  value,
})

/** The steps after the hooks of a field that cannot await (no access call, no default value). */
const pushPopulation = (call: Call, at: Level, field: Any) => {
  if ('virtual' in field && typeof field.virtual === 'string') {
    pushVirtual(call, at, field)
  }
  if (field.type === 'relationship' || field.type === 'upload' || field.type === 'join') {
    call.populationPromises.push(relationshipPopulation(call, at, field))
  }
}

const pushVirtual = (call: Call, at: Level, field: Any) => {
  if (!field.hidden || call.showHiddenFields) {
    call.populationPromises.push(
      virtualFieldPopulationPromise({
        name: field.name,
        draft: call.draft,
        fallbackLocale: call.fallbackLocale!,
        fields: (call.collection || call.global)!.flattenedFields,
        locale: call.locale!,
        overrideAccess: call.overrideAccess,
        ref: call.doc,
        req: call.req,
        segments: field.virtual.split('.'),
        showHiddenFields: call.showHiddenFields,
        siblingDoc: at.siblingDoc,
      }),
    )
  }
}

const relationshipPopulation = (call: Call, at: Level, field: Any) =>
  relationshipPopulationPromise({
    currentDepth: call.currentDepth,
    depth: call.depth,
    draft: call.draft,
    fallbackLocale: call.fallbackLocale,
    field,
    locale: call.locale,
    overrideAccess: call.overrideAccess,
    parentIsLocalized: at.parentIsLocalized!,
    populate: call.populate,
    req: call.req,
    showHiddenFields: call.showHiddenFields,
    siblingDoc: at.siblingDoc,
  })

/** `promise()`'s final `switch (field.type)` (all but `richText`): the nested traversals. */
const children = (call: Call, at: Level, field: Any, fieldPaths: Paths, state: Before) => {
  const { blockData, fieldDepth, parentIsLocalized, select, selectMode, siblingDoc } = at
  const { indexPath, path, schemaPath } = fieldPaths
  const { fieldAffectsDataResult, shouldHoistLocalizedValue, shouldLocalizeField } = state
  const nested = (args: LevelArgs) => {
    const next = level(args)
    next.triggerAccessControl = at.triggerAccessControl
    next.triggerHooks = at.triggerHooks
    traverse(call, next)
  }
  switch (field.type) {
    case 'array': {
      const rows = siblingDoc[field.name]

      let arraySelect = select?.[field.name]

      if (selectMode === 'include' && typeof arraySelect === 'object') {
        arraySelect = {
          ...arraySelect,
          id: true,
        }
      }

      if (Array.isArray(rows) && rows.length > 0) {
        rows.forEach((row, rowIndex) => {
          nested({
            blockData,
            fieldDepth: fieldDepth + 1,
            fields: field.fields,
            parentIndexPath: '',
            parentIsLocalized: parentIsLocalized || field.localized,
            parentPath: path + '.' + rowIndex,
            parentSchemaPath: schemaPath,
            select: typeof arraySelect === 'object' ? arraySelect : undefined,
            selectMode,
            siblingDoc: row || {},
          })
        })
      } else if (!shouldHoistLocalizedValue && typeof rows === 'object' && rows !== null) {
        Object.values(rows).forEach((localeRows) => {
          if (Array.isArray(localeRows)) {
            localeRows.forEach((row, rowIndex) => {
              nested({
                blockData,
                fieldDepth: fieldDepth + 1,
                fields: field.fields,
                parentIndexPath: '',
                parentIsLocalized: parentIsLocalized || field.localized,
                parentPath: path + '.' + rowIndex,
                parentSchemaPath: schemaPath,
                select: undefined,
                selectMode: undefined,
                siblingDoc: row || {},
              })
            })
          }
        })
      } else if (shouldHoistLocalizedValue && (!rows || rows.length === 0)) {
        siblingDoc[field.name] = null
      } else if (field.hidden !== true || call.showHiddenFields === true) {
        siblingDoc[field.name] = []
      }
      break
    }

    case 'blocks': {
      const rows = siblingDoc[field.name]

      if (Array.isArray(rows) && rows.length > 0) {
        rows.forEach((row, rowIndex) => {
          const blockTypeToMatch = row.blockType

          const block =
            call.req.payload.blocks[blockTypeToMatch] ??
            field.blocks.find(
              (curBlock: Any) => typeof curBlock !== 'string' && curBlock.slug === blockTypeToMatch,
            )

          const { blockSelect, blockSelectMode } = getBlockSelect({
            block: block!,
            select: select?.[field.name],
            selectMode: selectMode!,
          })

          if (block) {
            nested({
              blockData: row,
              fieldDepth: fieldDepth + 1,
              fields: block.fields,
              parentIndexPath: '',
              parentIsLocalized: parentIsLocalized || field.localized,
              parentPath: path + '.' + rowIndex,
              parentSchemaPath: schemaPath + '.' + block.slug,
              select: typeof blockSelect === 'object' ? blockSelect : undefined,
              selectMode: blockSelectMode,
              siblingDoc: row || {},
            })
          }
        })
      } else if (!shouldHoistLocalizedValue && typeof rows === 'object' && rows !== null) {
        Object.values(rows).forEach((localeRows) => {
          if (Array.isArray(localeRows)) {
            localeRows.forEach((row, rowIndex) => {
              const blockTypeToMatch = row.blockType

              const block =
                call.req.payload.blocks[blockTypeToMatch] ??
                field.blocks.find(
                  (curBlock: Any) =>
                    typeof curBlock !== 'string' && curBlock.slug === blockTypeToMatch,
                )

              if (block) {
                nested({
                  blockData: row,
                  fieldDepth: fieldDepth + 1,
                  fields: block.fields,
                  parentIndexPath: '',
                  parentIsLocalized: parentIsLocalized || field.localized,
                  parentPath: path + '.' + rowIndex,
                  parentSchemaPath: schemaPath + '.' + block.slug,
                  select: undefined,
                  selectMode: undefined,
                  siblingDoc: row || {},
                })
              }
            })
          }
        })
      } else if (shouldHoistLocalizedValue && (!rows || rows.length === 0)) {
        siblingDoc[field.name] = null
      } else if (field.hidden !== true || call.showHiddenFields === true) {
        siblingDoc[field.name] = []
      }

      break
    }

    case 'collapsible':
    case 'row': {
      nested({
        blockData,
        fieldDepth,
        fields: field.fields,
        parentIndexPath: indexPath,
        parentIsLocalized,
        parentPath: at.parentPath,
        parentSchemaPath: schemaPath,
        select,
        selectMode,
        siblingDoc,
      })

      break
    }

    case 'group': {
      if (fieldAffectsDataResult) {
        const groupSelect =
          typeof select?.[field.name] === 'object' ? select?.[field.name] : undefined

        if (shouldLocalizeField && !shouldHoistLocalizedValue) {
          Object.values(siblingDoc[field.name] || {}).forEach((localizedData) => {
            nested({
              blockData,
              fieldDepth: fieldDepth + 1,
              fields: field.fields,
              parentIndexPath: '',
              parentIsLocalized: parentIsLocalized || field.localized,
              parentPath: path,
              parentSchemaPath: schemaPath,
              select: groupSelect,
              selectMode,
              siblingDoc: localizedData || {},
            })
          })
        } else {
          nested({
            blockData,
            fieldDepth: fieldDepth + 1,
            fields: field.fields,
            parentIndexPath: '',
            parentIsLocalized: parentIsLocalized || field.localized,
            parentPath: path,
            parentSchemaPath: schemaPath,
            select: groupSelect,
            selectMode,
            siblingDoc: typeof siblingDoc[field.name] !== 'object' ? {} : siblingDoc[field.name],
          })
        }
      } else {
        nested({
          blockData,
          fieldDepth,
          fields: field.fields,
          parentIndexPath: indexPath,
          parentIsLocalized,
          parentPath: at.parentPath,
          parentSchemaPath: schemaPath,
          select,
          selectMode,
          siblingDoc,
        })
      }

      break
    }

    case 'tab': {
      const tabDoc = siblingDoc

      const isNamedTab = 'name' in field

      if (isNamedTab) {
        const tabSelect =
          typeof select?.[field.name] === 'object' ? select?.[field.name] : undefined
        if (shouldLocalizeField && !shouldHoistLocalizedValue) {
          Object.values(siblingDoc[field.name] || {}).forEach((localizedData) => {
            nested({
              blockData,
              fieldDepth: fieldDepth + 1,
              fields: field.fields,
              parentIndexPath: '',
              parentIsLocalized: parentIsLocalized || field.localized,
              parentPath: path,
              parentSchemaPath: schemaPath,
              select: tabSelect,
              selectMode,
              siblingDoc: localizedData || {},
            })
          })
        } else {
          nested({
            blockData,
            fieldDepth: fieldDepth + 1,
            fields: field.fields,
            parentIndexPath: '',
            parentIsLocalized: parentIsLocalized || field.localized,
            parentPath: path,
            parentSchemaPath: schemaPath,
            select: tabSelect,
            selectMode,
            siblingDoc: typeof siblingDoc[field.name] !== 'object' ? {} : siblingDoc[field.name],
          })
        }
      } else {
        nested({
          blockData,
          fieldDepth,
          fields: field.fields,
          parentIndexPath: isNamedTab ? '' : indexPath,
          parentIsLocalized: parentIsLocalized || field.localized,
          parentPath: isNamedTab ? path : at.parentPath,
          parentSchemaPath: schemaPath,
          select,
          selectMode,
          siblingDoc: tabDoc,
        })
      }

      break
    }

    case 'tabs': {
      nested({
        blockData,
        fieldDepth,
        fields: field.tabs.map((tab: Any) => ({ ...tab, type: 'tab' })),
        parentIndexPath: indexPath,
        parentIsLocalized,
        parentPath: path,
        parentSchemaPath: schemaPath,
        select,
        selectMode,
        siblingDoc,
      })

      break
    }
    default: {
      break
    }
  }
}
