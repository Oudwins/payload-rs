/**
 * Locale pruning of the driver lane: a collection `find` whose documents go only through the find
 * operation's afterRead with a single locale (+ fallback) gets them from the Rust transform
 * without the other locales' values (crates/payload-mongo-driver/src/transform.rs
 * `prune_locales`), so they are neither serialized, parsed, nor traversed.
 *
 * Why it is exact. Between `payload.db.find` and its hoisting by afterRead (promise.ts:
 * `siblingDoc[field.name] = value[locale]`, else the fallback locale(s)), a localized value of a
 * read document is reachable only by
 *
 * - the collection's `beforeRead` hooks: pruning needs none (checked per call),
 * - user functions afterRead calls before it reaches the value: field `afterRead` hooks and field
 *   `access.read` receive the document (`data`, `originalDoc`, `doc`, `siblingData`,
 *   `blockData`), and a container's `value` holds its not yet hoisted descendants. Pruning needs
 *   every such function in the collection's fields (and in every config block, which afterRead
 *   finds by `blockType`, and in lexical's sub-fields, whose hooks get the document as `data`) to
 *   be one that cannot read them: an arrow function whose only parameter is an object pattern of
 *   plain shorthand keys reads exactly those keys of its argument (it has no `arguments` of its
 *   own and the argument object is bound to no name), and those keys must be safe ones. Payload's
 *   own functions that read more are admitted by what they read: lexical's `afterRead` editor
 *   hook (its `value` only, with no feature hooks and only static sub-fields), and
 *   `lexicalHTMLField`'s hook (`siblingData[lexicalFieldName]`: a field that is not pruned, or a
 *   localized one afterRead hoisted before, earlier at the same level).
 *
 * The db result itself is seen by nothing else: the hint is set only when `payload.db.find` is the
 * lane's own method (no spy or wrapper), and only for the find operation's own db call
 * (`findDbArgs`), whose result goes to afterRead with the locale and fallback locale captured with
 * it. In verify mode the mongoose result is pruned the same way (`pruneLocales`) before comparing.
 *
 * `PAYLOAD_MONGO_DRIVER_LOCALE_PRUNE=off` disables it.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- config objects are walked generically */
type Any = any

const objectPrototypeKeys = new Set(Object.getOwnPropertyNames(Object.prototype))

const lexicalAfterReadMarker = Symbol.for('payload.engine-rs.lexicalAfterRead')
const lexicalHTMLFieldMarker = Symbol.for('payload.engine-rs.lexicalHTMLField')
const lexicalStaticSubFieldsMarker = Symbol.for('payload.engine-rs.lexicalStaticSubFields')

let enabled = process.env.PAYLOAD_MONGO_DRIVER_LOCALE_PRUNE !== 'off'

/** Re-reads `PAYLOAD_MONGO_DRIVER_LOCALE_PRUNE` (tests that change it at runtime). */
export const refreshLocalePrune = () => {
  enabled = process.env.PAYLOAD_MONGO_DRIVER_LOCALE_PRUNE !== 'off'
}

/**
 * What a find keeps: `mask` has bit `i` for `localization.localeCodes[i]` of the requested and
 * fallback locales, `primary` is the requested locale's index.
 */
export type LocaleKeep = { mask: number; primary: number }

/** The locales a find's db arguments (`findDbArgs`) keep. */
export const localeKeepOf = new WeakMap<object, LocaleKeep>()

/** The `find` methods the driver lane installed (`createLaneMethod`). */
export const laneFindMethods = new WeakSet<object>()

export const localePruneStats = { pruned: 0 }

// ------------------------------------------------------------------------------------------
// which functions may run before a localized value is hoisted

// eslint-disable-next-line @typescript-eslint/unbound-method -- called through `Reflect.apply`
const fnToString = Function.prototype.toString
const arrowWithPattern = /^(?:async\s*)?\(\s*(?:(?:\{([\w$\s,]*)\})\s*)?\)\s*=>/
const identifier = /^[A-Z_$][\w$]*$/i

/**
 * The keys of its argument `fn` can read: those of an arrow function's only parameter when it is
 * an object pattern of plain shorthand keys (none without a parameter); `undefined` (any) for
 * every other function.
 */
const readKeys = (fn: unknown): string[] | undefined => {
  if (typeof fn !== 'function') {
    return undefined
  }
  let source: string
  try {
    source = Reflect.apply(fnToString, fn, []) as string
  } catch {
    return undefined
  }
  const match = arrowWithPattern.exec(source)
  if (!match) {
    return undefined
  }
  if (match[1] === undefined) {
    return []
  }
  const keys = match[1].split(',').map((key) => key.trim())
  // `{ a, b, }`: one trailing comma
  if (keys.length > 1 && keys[keys.length - 1] === '') {
    keys.pop()
  }
  return keys.every((key) => identifier.test(key)) ? keys : undefined
}

/** Field `afterRead` hook arguments that hold no part of the document. */
const hookKeys = new Set([
  'collection',
  'context',
  'currentDepth',
  'depth',
  'draft',
  'field',
  'findMany',
  'global',
  'indexPath',
  'operation',
  'overrideAccess',
  'path',
  'req',
  'schemaPath',
  'showHiddenFields',
  'siblingFields',
  'skipCompilation',
])
/** Field `access.read` arguments that hold no part of the document. */
const accessKeys = new Set(['collection', 'global', 'id', 'req', 'skipCompilation'])

const reads = (fn: unknown, allowed: Set<string>, extra: readonly string[]) => {
  const keys = readKeys(fn)
  return keys !== undefined && keys.every((key) => allowed.has(key) || extra.includes(key))
}

const isName = (name: unknown) =>
  typeof name === 'string' && name !== '' && !objectPrototypeKeys.has(name)

const containerTypes = new Set(['array', 'blocks', 'collapsible', 'group', 'row', 'tab', 'tabs'])

/** Whether `fields` (any depth, through containers) hold a localized field. */
const hasLocalized = (fields: Any, seen = new Set<object>()): boolean => {
  if (!Array.isArray(fields) || seen.has(fields)) {
    return !Array.isArray(fields)
  }
  seen.add(fields)
  return fields.some(
    (field: Any) =>
      field?.localized ||
      field?.type === 'blocks' ||
      (field?.fields && hasLocalized(field.fields, seen)) ||
      (Array.isArray(field?.tabs) &&
        field.tabs.some((tab: Any) => tab?.localized || hasLocalized(tab?.fields, seen))),
  )
}

/**
 * Whether a hook's `value` of `field` holds no value pruning removes: a leaf, a localized field
 * (hoisted before its hooks run), anything under a localized parent, or a container without
 * localized fields.
 */
const isValueSafe = (field: Any, underLocalized: boolean) =>
  underLocalized ||
  field.localized ||
  !containerTypes.has(field.type) ||
  (field.type !== 'blocks' &&
    !hasLocalized(field.fields ?? field.tabs?.flatMap?.((t: Any) => t?.fields ?? [])))

/** The data-level order of `fields` (unnamed containers flattened), as afterRead reaches them. */
const levelOrder = (fields: Any[], out: Any[] = []): Any[] => {
  for (const field of fields) {
    out.push(field)
    if (!('name' in field)) {
      if (Array.isArray(field.fields)) {
        levelOrder(field.fields, out)
      }
      if (field.type === 'tabs' && Array.isArray(field.tabs)) {
        for (const tab of field.tabs) {
          if (!('name' in tab)) {
            out.push(tab)
            levelOrder(tab.fields ?? [], out)
          }
        }
      }
    }
  }
  return out
}

type Walk = {
  /** inside a rich text value (lexical sub-fields): `value` / `siblingData` hold rich text data */
  inRichText: boolean
  seen: Set<object>
  underLocalized: boolean
}

/**
 * Whether the functions of `fields` are safe; `level` is the data level they are on when they
 * share their parent's (fields of rows, collapsibles, unnamed groups and tabs).
 */
const fieldsAreSafe = (fields: Any, walk: Walk, level?: Any[]): boolean => {
  if (!Array.isArray(fields)) {
    return false
  }
  if (level === undefined) {
    if (walk.seen.has(fields)) {
      return true
    }
    walk.seen.add(fields)
  }
  const order = level ?? levelOrder(fields)
  return fields.every((field: Any) => fieldIsSafe(field, order, walk))
}

const lexicalHTMLHookIsSafe = (marker: Any, field: Any, level: Any[], walk: Walk) => {
  if (walk.inRichText) {
    return true
  }
  const name = marker?.lexicalFieldName
  const index = level.findIndex((each) => 'name' in each && each.name === name)
  if (index < 0) {
    return true
  }
  const source = level[index]
  return source.localized ? index < level.indexOf(field) : isValueSafe(source, walk.underLocalized)
}

const richTextIsSafe = (field: Any, walk: Walk) => {
  const hooks = field.editor?.hooks?.afterRead
  if (hooks === undefined || hooks === null) {
    return true
  }
  if (!Array.isArray(hooks)) {
    return false
  }
  for (const hook of hooks) {
    const editorConfig = hook?.[lexicalAfterReadMarker]
    if (!editorConfig) {
      return false
    }
    const features = editorConfig.features
    if (features?.hooks?.afterRead?.length) {
      return false
    }
    const getSubFields = features?.getSubFields
    if (getSubFields === undefined || getSubFields === null) {
      continue
    }
    if (!(getSubFields instanceof Map)) {
      return false
    }
    for (const getter of getSubFields.values()) {
      const subFields = getter?.[lexicalStaticSubFieldsMarker]
      if (!fieldsAreSafe(subFields, { ...walk, inRichText: true })) {
        return false
      }
    }
  }
  return true
}

const fieldIsSafe = (field: Any, level: Any[], walk: Walk): boolean => {
  if (!field || typeof field !== 'object') {
    return false
  }
  if ('name' in field && !isName(field.name)) {
    return false
  }
  if ('virtual' in field && typeof field.virtual === 'string') {
    return false
  }
  const extra = walk.inRichText ? ['value', 'siblingData', 'blockData'] : []
  const afterRead = field.hooks?.afterRead
  if (afterRead !== undefined && afterRead !== null) {
    if (!Array.isArray(afterRead)) {
      return false
    }
    const valueKeys = !walk.inRichText && isValueSafe(field, walk.underLocalized) ? ['value'] : []
    for (const hook of afterRead) {
      const marker = hook?.[lexicalHTMLFieldMarker]
      if (
        marker
          ? !lexicalHTMLHookIsSafe(marker, field, level, walk)
          : !reads(hook, hookKeys, [...extra, ...valueKeys])
      ) {
        return false
      }
    }
  }
  const access = field.access
  if (access !== undefined && access !== null) {
    if (typeof access !== 'object') {
      return false
    }
    if (access.read !== undefined && !reads(access.read, accessKeys, [])) {
      return false
    }
  }
  if (field.type === 'richText' && !richTextIsSafe(field, walk)) {
    return false
  }
  const inner: Walk = field.localized ? { ...walk, underLocalized: true } : walk
  // fields of an unnamed container are on this data level
  if (
    'fields' in field &&
    !fieldsAreSafe(field.fields, inner, 'name' in field ? undefined : level)
  ) {
    return false
  }
  if (field.type === 'tabs') {
    if (!Array.isArray(field.tabs)) {
      return false
    }
    for (const tab of field.tabs) {
      if (!tab || typeof tab !== 'object' || !fieldIsSafe({ ...tab, type: 'tab' }, level, walk)) {
        return false
      }
    }
  }
  if ('blocks' in field) {
    if (!Array.isArray(field.blocks)) {
      return false
    }
    for (const block of field.blocks) {
      // slugs reference config blocks (checked with the config)
      if (typeof block !== 'string' && !fieldsAreSafe(block?.fields, inner)) {
        return false
      }
    }
  }
  return true
}

/** Per sanitized payload config: whether its blocks are safe (afterRead finds any by `blockType`). */
const safeConfigs = new WeakMap<object, boolean>()
/** Per collection config: whether its fields are safe. */
const safeCollections = new WeakMap<object, boolean>()

const configIsSafe = (config: Any): boolean => {
  let safe = safeConfigs.get(config)
  if (safe === undefined) {
    const blocks = config.blocks ?? []
    const localeCodes = config.localization?.localeCodes
    safe =
      Array.isArray(blocks) &&
      Array.isArray(localeCodes) &&
      localeCodes.length <= 52 &&
      localeCodes.every(isName) &&
      new Set(blocks.map((block: Any) => block?.slug)).size === blocks.length &&
      blocks.every(
        (block: Any) =>
          isName(block?.slug) &&
          fieldsAreSafe(block.fields, {
            inRichText: false,
            seen: new Set(),
            underLocalized: false,
          }),
      )
    safeConfigs.set(config, safe)
  }
  return safe
}

export const collectionIsSafe = (collectionConfig: Any, config: Any): boolean => {
  let safe = safeCollections.get(collectionConfig)
  if (safe === undefined) {
    safe =
      configIsSafe(config) &&
      fieldsAreSafe(collectionConfig.fields, {
        inRichText: false,
        seen: new Set(),
        underLocalized: false,
      })
    safeCollections.set(collectionConfig, safe)
  }
  return safe
}

/**
 * The `localeKeep` mask (bits over `config.localization.localeCodes`) of a find operation's db
 * call whose documents afterRead hoists to `locale` with `fallbackLocale`, or `undefined` when
 * nothing may be pruned.
 */
export const localeKeepFor = (
  collectionConfig: Any,
  req: Any,
  locale: unknown,
  fallbackLocale: unknown,
): LocaleKeep | undefined => {
  if (!enabled) {
    return undefined
  }
  const config = req?.payload?.config
  const codes: unknown = config?.localization?.localeCodes
  if (!Array.isArray(codes) || typeof locale !== 'string') {
    return undefined
  }
  const beforeRead = collectionConfig.hooks?.beforeRead
  if (beforeRead !== undefined && (!Array.isArray(beforeRead) || beforeRead.length > 0)) {
    return undefined
  }
  if (!laneFindMethods.has(req.payload.db?.find)) {
    return undefined
  }
  const kept = new Set<number>()
  const keep = (code: unknown) => {
    const index = codes.indexOf(code)
    kept.add(index)
    return index >= 0
  }
  if (!keep(locale)) {
    return undefined
  }
  if (fallbackLocale && fallbackLocale !== locale) {
    const fallbacks = Array.isArray(fallbackLocale) ? fallbackLocale : [fallbackLocale]
    if (!fallbacks.every(keep)) {
      return undefined
    }
  }
  if (!collectionIsSafe(collectionConfig, config)) {
    return undefined
  }
  let mask = 0
  for (const index of kept) {
    mask += 2 ** index
  }
  return { mask, primary: codes.indexOf(locale) }
}

// ------------------------------------------------------------------------------------------
// the same pruning on JS documents (verify mode)

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

const textLikeTypes = new Set(['slug', 'text', 'textarea'])

const pruneValue = (map: unknown, keep: Keep, type: string) => {
  if (isPlainObject(map)) {
    const value = map[keep.primary]
    const decisive =
      Object.hasOwn(map, keep.primary) &&
      value !== null &&
      value !== undefined &&
      !(textLikeTypes.has(type) && value === '')
    for (const key of Object.keys(map)) {
      if (decisive ? key !== keep.primary : !keep.locales.has(key)) {
        delete map[key]
      }
    }
  }
}

type Keep = { locales: Set<string>; primary: string }

const pruneFields = (fields: Any[], doc: Record<string, unknown>, keep: Keep, config: Any) => {
  for (const field of fields) {
    if (field.type === 'tabs') {
      for (const tab of field.tabs ?? []) {
        const named = 'name' in tab && tab.name
        if (named && tab.localized) {
          pruneValue(doc[tab.name], keep, 'tab')
        } else if (named) {
          if (isPlainObject(doc[tab.name])) {
            pruneFields(tab.fields, doc[tab.name] as Any, keep, config)
          }
        } else if (!tab.localized) {
          pruneFields(tab.fields, doc, keep, config)
        }
      }
      continue
    }
    if (!('name' in field)) {
      if (
        ['collapsible', 'group', 'row', 'tab'].includes(field.type) &&
        !field.localized &&
        field.fields
      ) {
        pruneFields(field.fields, doc, keep, config)
      }
      continue
    }
    if (['collapsible', 'join', 'row', 'tab', 'ui'].includes(field.type)) {
      continue
    }
    const value = doc[field.name]
    if (field.localized) {
      pruneValue(value, keep, field.type)
    } else if (field.type === 'group' && isPlainObject(value)) {
      pruneFields(field.fields, value, keep, config)
    } else if (field.type === 'array' && Array.isArray(value)) {
      for (const row of value) {
        if (isPlainObject(row)) {
          pruneFields(field.fields, row, keep, config)
        }
      }
    } else if (field.type === 'blocks' && Array.isArray(value)) {
      for (const row of value) {
        if (!isPlainObject(row) || typeof row.blockType !== 'string') {
          continue
        }
        const slug = row.blockType
        const block = objectPrototypeKeys.has(slug)
          ? undefined
          : ((config.blocks ?? []).find((each: Any) => each.slug === slug) ??
            field.blocks.find((each: Any) => typeof each !== 'string' && each.slug === slug))
        if (block) {
          pruneFields(block.fields, row, keep, config)
        }
      }
    }
  }
}

/** `prune_locales` of the Rust transform on `docs` (in place). */
export const pruneLocales = (
  docs: unknown,
  collectionConfig: Any,
  config: Any,
  { mask, primary }: LocaleKeep,
) => {
  const codes: string[] = config.localization.localeCodes
  const keep: Keep = {
    locales: new Set(codes.filter((_code, index) => Math.floor(mask / 2 ** index) % 2 === 1)),
    primary: codes[primary]!,
  }
  if (Array.isArray(docs)) {
    for (const doc of docs) {
      if (isPlainObject(doc)) {
        pruneFields(collectionConfig.fields, doc, keep, config)
      }
    }
  }
}
