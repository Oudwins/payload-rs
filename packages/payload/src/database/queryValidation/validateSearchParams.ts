import type { CollectionPermission, FieldsPermissions, GlobalPermission } from '../../auth/types.js'
import type { SanitizedCollectionConfig } from '../../collections/config/types.js'
import type { Field, FlattenedField, Tab } from '../../fields/config/types.js'
import type { SanitizedGlobalConfig } from '../../globals/config/types.js'
import type { HasManyRelationshipOperator, PayloadRequest, WhereField } from '../../types/index.js'
import type { EntityPolicies, PathToQuery } from './types.js'

import { fieldAffectsData, tabHasName } from '../../fields/config/types.js'
import { hasManyRelationshipOperatorSet, SAFE_FIELD_PATH_REGEX } from '../../types/constants.js'
import { getEntityPermissions } from '../../utilities/getEntityPermissions/getEntityPermissions.js'
import { populateFieldPermissions } from '../../utilities/getEntityPermissions/populateFieldPermissions.js'
import { isolateObjectProperty } from '../../utilities/isolateObjectProperty.js'
import { getLocalizedPaths } from '../getLocalizedPaths.js'
import { isNestedRelationshipQuery } from '../isNestedRelationshipQuery.js'
import { prefixWherePaths } from '../prefixWherePaths.js'
import { validateQueryPaths } from './validateQueryPaths.js'

type Args = {
  collectionConfig?: SanitizedCollectionConfig
  constraint: WhereField
  errors: { path: string }[]
  fields: FlattenedField[]
  globalConfig?: SanitizedGlobalConfig
  operator: string
  overrideAccess: boolean
  parentIsLocalized?: boolean
  path: string
  // TODO: Rename to permissions or entityPermissions in 4.0
  policies: EntityPolicies
  polymorphicJoin?: boolean
  req: PayloadRequest
  showHiddenFields?: boolean
  val: unknown
  versionFields?: FlattenedField[]
}

type ReadPermissions = CollectionPermission | GlobalPermission

/**
 * Per `policies` (one query) and entity config: the entity's own read access, resolved once, the
 * request its access functions get, and the permissions built per query path on top of it.
 */
const pendingReadPermissions = new WeakMap<
  EntityPolicies,
  Map<
    object,
    {
      entity: Promise<ReadPermissions>
      paths: Map<string, Promise<ReadPermissions>>
      req: PayloadRequest
    }
  >
>()

/**
 * An entity's read permissions for one query path. The entity's `access.read` runs once per
 * `policies` (as the single upstream build did); the paths of one query are validated concurrently
 * and share it, and each path's field permissions are built once per `policies` and path. Only the
 * fields the path can reach get permissions (see `pruneFieldsToPath`), so their field access
 * functions are the only ones called.
 */
const getReadPermissions = ({
  collection,
  global,
  path,
  policies,
  req,
}: {
  collection: null | SanitizedCollectionConfig
  global: null | SanitizedGlobalConfig
  path: string
  policies: EntityPolicies
  req: PayloadRequest
}) => {
  const entity = (collection ?? global)!
  let byEntity = pendingReadPermissions.get(policies)
  if (!byEntity) {
    byEntity = new Map()
    pendingReadPermissions.set(policies, byEntity)
  }
  let pending = byEntity.get(entity)
  if (!pending) {
    const accessReq = collection ? isolateObjectProperty(req, 'transactionID') : req
    pending = {
      entity: collection
        ? getEntityPermissions({
            blockReferencesPermissions: {},
            entity: collection,
            entityType: 'collection',
            fetchData: false,
            fields: [],
            operations: ['read'],
            req: accessReq,
          })
        : getEntityPermissions({
            blockReferencesPermissions: {},
            entity: global!,
            entityType: 'global',
            fetchData: false,
            fields: [],
            operations: ['read'],
            req: accessReq,
          }),
      paths: new Map(),
      req: accessReq,
    }
    byEntity.set(entity, pending)
  }
  const accessReq = pending.req
  let permissions = pending.paths.get(path)
  if (permissions) {
    return permissions
  }
  permissions = pending.entity.then(async (entityPermissions) => {
    const fields: FieldsPermissions = {}
    const promises: Promise<void>[] = []
    populateFieldPermissions({
      blockReferencesPermissions: {},
      collection,
      data: undefined,
      fields: getPrunedFields(entity, path, req.payload),
      global,
      operations: ['read'],
      parentPermissionsObject: entityPermissions,
      permissionsObject: fields,
      promises,
      req: accessReq,
    })
    // as in getEntityPermissions: promises can add more promises
    let iterations = 0
    while (promises.length > 0) {
      await Promise.all(promises.splice(0, promises.length))
      iterations++
      if (iterations >= 100) {
        throw new Error('Infinite getEntityPermissions promise loop detected.')
      }
    }
    return { ...entityPermissions, fields }
  })
  pending.paths.set(path, permissions)
  return permissions
}

/** A collection's read permissions for one query path (see `getReadPermissions`). */
export const getCollectionReadPermissions = ({
  collectionSlug,
  path,
  policies,
  req,
}: {
  collectionSlug: string
  path: string
  policies: EntityPolicies
  req: PayloadRequest
}) =>
  getReadPermissions({
    collection: req.payload.collections[collectionSlug]!.config,
    global: null,
    path,
    policies,
    req,
  })

/** A global's read permissions for one query path (see `getReadPermissions`). */
export const getGlobalReadPermissions = ({
  globalConfig,
  path,
  policies,
  req,
}: {
  globalConfig: SanitizedGlobalConfig
  path: string
  policies: EntityPolicies
  req: PayloadRequest
}) =>
  getReadPermissions({
    collection: null,
    global: globalConfig,
    path,
    policies,
    req,
  })

/** `[object, key, expected]`: a pruned field list assumed `object[key] === expected`. */
type Volatile = [object: any, key: PropertyKey, expected: unknown]

/**
 * Pruned field lists per entity config and query path. They depend on the config only, so they
 * are kept across requests and rebuilt when a config property they read changed (the volatile
 * discipline of engine-rs `fuse/plan.ts`). Nothing writes to them: `populateFieldPermissions` only
 * reads fields.
 */
const prunedFields = new WeakMap<object, Map<string, { fields: Field[]; volatile: Volatile[] }>>()

const MAX_PRUNED_PATHS = 512

const isCurrent = (volatile: Volatile[]) => {
  for (let i = 0; i < volatile.length; i++) {
    const entry = volatile[i]!
    if (entry[0][entry[1]] !== entry[2]) {
      return false
    }
  }
  return true
}

/** Reads `object[key]` and records it (and an array's length) as an assumption. */
const watch = (volatile: Volatile[], object: any, key: PropertyKey): any => {
  const value = object[key]
  volatile.push([object, key, value])
  if (Array.isArray(value)) {
    volatile.push([value, 'length', value.length])
  }
  return value
}

const getPrunedFields = (
  entity: SanitizedCollectionConfig | SanitizedGlobalConfig,
  path: string,
  payload: PayloadRequest['payload'],
) => {
  let byPath = prunedFields.get(entity)
  if (!byPath) {
    byPath = new Map()
    prunedFields.set(entity, byPath)
  }
  const cached = byPath.get(path)
  if (cached && isCurrent(cached.volatile)) {
    return cached.fields
  }
  const segments = path.split('.')
  const volatile: Volatile[] = []
  const fields = pruneFieldsToPath({
    depth: segments.length,
    fields: watch(volatile, entity, 'fields'),
    names: new Set(segments),
    payload,
    volatile,
  })
  if (!cached && byPath.size >= MAX_PRUNED_PATHS) {
    byPath.clear()
  }
  byPath.set(path, { fields, volatile })
  return fields
}

/**
 * The fields a query path can reach: those named by one of its segments, at most `depth` levels
 * down, and the unnamed containers around them. The permissions walk of `validateSearchParam` only
 * reads these, and their permissions are the ones of the whole tree (a field's permission depends
 * on its own access function and its parents' permissions only). Blocks become pruned inline
 * copies with their slugs; `depth` also bounds the recursion through self-referencing blocks.
 * Every config property the result depends on is recorded in `volatile`.
 */
const pruneFieldsToPath = ({
  depth,
  fields,
  names,
  payload,
  volatile,
}: {
  depth: number
  fields: Field[]
  names: Set<string>
  payload: PayloadRequest['payload']
  volatile: Volatile[]
}): Field[] => {
  if (depth <= 0) {
    return []
  }
  const pruned: Field[] = []
  for (let i = 0; i < fields.length; i++) {
    const field: Field = watch(volatile, fields, i)
    const name = watch(volatile, field, 'name')
    watch(volatile, field, 'type')
    const children: Field[] | undefined = watch(volatile, field, 'fields')
    if (field.type === 'tabs') {
      const tabs: Tab[] = []
      const fieldTabs: Tab[] = watch(volatile, field, 'tabs')
      for (let j = 0; j < fieldTabs.length; j++) {
        const tab: Tab = watch(volatile, fieldTabs, j)
        const tabName = watch(volatile, tab, 'name')
        const tabFields: Field[] = watch(volatile, tab, 'fields')
        if (!tabHasName(tab)) {
          tabs.push({
            ...tab,
            fields: pruneFieldsToPath({ depth, fields: tabFields, names, payload, volatile }),
          })
        } else if (names.has(tabName)) {
          tabs.push({
            ...tab,
            fields: pruneFieldsToPath({
              depth: depth - 1,
              fields: tabFields,
              names,
              payload,
              volatile,
            }),
          })
        }
      }
      pruned.push({ ...field, tabs })
    } else if ('name' in field && name) {
      if (!names.has(name)) {
        continue
      }
      // the copy holds the field's own `access` (populateFieldPermissions reads it)
      watch(volatile, field, 'access')
      const copy = { ...field }
      if ('fields' in copy && children) {
        copy.fields = pruneFieldsToPath({
          depth: depth - 1,
          fields: children,
          names,
          payload,
          volatile,
        })
      }
      if (copy.type === 'blocks') {
        const blocks = watch(volatile, field, 'blocks')
        const blocksByReference = watch(volatile, payload, 'blocks')
        copy.blocks = blocks.map((_: unknown, j: number) => {
          const reference = watch(volatile, blocks, j)
          const block =
            typeof reference === 'string'
              ? watch(volatile, blocksByReference, reference)
              : reference
          if (!block) {
            return reference
          }
          watch(volatile, block, 'slug')
          return {
            ...block,
            fields: pruneFieldsToPath({
              depth: depth - 1,
              fields: watch(volatile, block, 'fields'),
              names,
              payload,
              volatile,
            }),
          }
        })
      }
      pruned.push(copy)
    } else if ('fields' in field && children) {
      pruned.push({
        ...field,
        fields: pruneFieldsToPath({ depth, fields: children, names, payload, volatile }),
      })
    }
  }
  return pruned
}

/**
 * Validate the Payload key / value / operator
 */
export async function validateSearchParam({
  collectionConfig,
  constraint,
  errors,
  fields,
  globalConfig,
  operator,
  overrideAccess,
  parentIsLocalized,
  path: incomingPath,
  policies,
  polymorphicJoin,
  req,
  showHiddenFields,
  val,
  versionFields,
}: Args): Promise<void> {
  // Replace GraphQL nested field double underscore formatting
  let sanitizedPath
  if (incomingPath === '_id') {
    sanitizedPath = 'id'
  } else {
    sanitizedPath = incomingPath.replace(/__/g, '.')
  }
  let paths: PathToQuery[] = []
  // upstream's `const { slug } = ...` (throws without a config); a global's permissions are built
  // per path below
  const { slug: _slug } = (collectionConfig || globalConfig)!

  let globalPermissions: ReadPermissions | undefined

  if (globalConfig) {
    // the fields of every path below are segments of `sanitizedPath`
    globalPermissions = await getGlobalReadPermissions({
      globalConfig,
      path: sanitizedPath,
      policies,
      req,
    })
  }

  if (sanitizedPath !== 'id') {
    paths = getLocalizedPaths({
      collectionSlug: collectionConfig?.slug,
      fields,
      globalSlug: globalConfig?.slug,
      incomingPath: sanitizedPath,
      locale: req.locale!,
      overrideAccess,
      parentIsLocalized,
      payload: req.payload,
      showHiddenFields,
    })
  }
  const promises: Promise<void>[] = []

  const relationshipField = paths.length === 1 ? paths[0]?.field : undefined
  const hasNestedWhere = isNestedRelationshipQuery(val)
  const relatedCollectionSlug =
    relationshipField &&
    (relationshipField.type === 'relationship' || relationshipField.type === 'upload') &&
    relationshipField.hasMany &&
    typeof relationshipField.relationTo === 'string'
      ? relationshipField.relationTo
      : undefined
  const isNestedHasManyQuery =
    hasManyRelationshipOperatorSet.has(operator as HasManyRelationshipOperator) &&
    hasNestedWhere &&
    Boolean(relatedCollectionSlug)

  if (operator === 'like' || operator === 'not_like' || operator === 'contains') {
    const isLegitimateNestedContains = operator === 'contains' && isNestedHasManyQuery
    const containsPlainObject =
      hasNestedWhere ||
      (Array.isArray(val) && val.some((entry) => isNestedRelationshipQuery(entry)))

    if (containsPlainObject && !isLegitimateNestedContains) {
      errors.push({ path: incomingPath })
      return
    }
  }

  if (isNestedHasManyQuery && relatedCollectionSlug) {
    // Validate the nested query against the related collection.
    promises.push(
      validateQueryPaths({
        collectionConfig: req.payload.collections[relatedCollectionSlug]!.config,
        errors,
        overrideAccess,
        policies,
        req,
        showHiddenFields,
        where: val,
      }),
    )
  }

  // Sanitize relation.otherRelation.id to relation.otherRelation
  if (paths.at(-1)?.path === 'id') {
    const previousField = paths.at(-2)?.field
    if (
      previousField &&
      (previousField.type === 'relationship' || previousField.type === 'upload') &&
      typeof previousField.relationTo === 'string'
    ) {
      paths.pop()
    }
  }

  promises.push(
    ...paths.map(async ({ collectionSlug, field, invalid, path }, i) => {
      if (invalid) {
        const isUnknownPolymorphicJoinField =
          polymorphicJoin && !field && SAFE_FIELD_PATH_REGEX.test(incomingPath)

        if (!isUnknownPolymorphicJoinField) {
          errors.push({ path })
        }

        return
      }

      // where: { relatedPosts: { equals: 1}} -> { 'relatedPosts.id': { equals: 1}}
      if (field.type === 'join' && path === incomingPath) {
        const mutableConstraint = constraint as Record<string, unknown>

        mutableConstraint[`${path}.id`] = mutableConstraint[path]
        delete mutableConstraint[path]
      }

      if ('virtual' in field && field.virtual) {
        if (field.virtual === true) {
          errors.push({ path })
        }
      }

      if (polymorphicJoin && path === 'relationTo') {
        return
      }

      if (!overrideAccess && fieldAffectsData(field)) {
        let collectionPermissions: ReadPermissions | undefined

        if (collectionSlug) {
          collectionPermissions = await getCollectionReadPermissions({
            collectionSlug,
            path,
            policies,
            req,
          })

          if (
            ['hash', 'salt'].includes(incomingPath) &&
            collectionConfig!.auth &&
            !collectionConfig!.auth?.disableLocalStrategy
          ) {
            errors.push({ path: incomingPath })
          }

          const relatedCollectionReadPermission = collectionPermissions.read
          const previousSegment = paths[i - 1]
          const traversedField = previousSegment?.field
          const isRelationshipHop =
            Boolean(traversedField) &&
            (traversedField!.type === 'relationship' ||
              traversedField!.type === 'upload' ||
              traversedField!.type === 'join')

          if (
            isRelationshipHop &&
            relatedCollectionReadPermission &&
            typeof relatedCollectionReadPermission === 'object' &&
            relatedCollectionReadPermission.where
          ) {
            const relationshipPath = paths
              .slice(0, i)
              .map(({ path: pathToRelationship }) => pathToRelationship)
              .join('.')

            const mutableWhere = constraint as Record<string, unknown>
            const existingAnd = Array.isArray(mutableWhere.and) ? mutableWhere.and : []

            // Has-many relationships and joins can point to many related documents, so the user's
            // filter and the access constraint must be satisfied by the SAME related document.
            // Scoping both into a single `contains` prevents a different, readable document from
            // masking one the user cannot read (a related-document oracle).
            const isHasManyRelationship =
              (traversedField!.type === 'relationship' || traversedField!.type === 'upload') &&
              traversedField!.hasMany
            const isJoin = traversedField!.type === 'join'

            if (isHasManyRelationship || isJoin) {
              const relatedFieldPath = paths.at(-1)?.path

              if (relatedFieldPath) {
                mutableWhere.and = [
                  ...existingAnd,
                  {
                    [relationshipPath]: {
                      contains: {
                        and: [
                          {
                            [relatedFieldPath]: {
                              [operator]: val,
                            },
                          },
                          relatedCollectionReadPermission.where,
                        ],
                      },
                    },
                  },
                ]

                // The scoped `contains` above fully replaces the user's original filter;
                // so we can remove it from the top-level where clause
                delete mutableWhere[incomingPath]
              }
            } else {
              const accessWhere = prefixWherePaths({
                prefix: relationshipPath,
                where: relatedCollectionReadPermission.where,
              })

              mutableWhere.and = [...existingAnd, accessWhere]
            }
          }
        }
        let fieldPath = path
        // remove locale from end of path
        if (path.endsWith(`.${req.locale}`)) {
          fieldPath = path.slice(0, -(req.locale!.length + 1))
        }
        // remove ".value" from ends of polymorphic relationship paths
        if (
          (field.type === 'relationship' || field.type === 'upload') &&
          Array.isArray(field.relationTo)
        ) {
          fieldPath = fieldPath.replace('.value', '')
        }

        const entityType: 'collections' | 'globals' = globalConfig ? 'globals' : 'collections'
        const entitySlug = collectionSlug || globalConfig!.slug
        const segments = fieldPath.split('.')

        // a collection's permissions are the ones built for this path, a global's the ones built
        // for `sanitizedPath`
        const entityPermissions =
          collectionPermissions && !globalConfig
            ? collectionPermissions
            : globalPermissions && !collectionSlug
              ? globalPermissions
              : policies[entityType]![entitySlug]!

        let fieldAccess: any

        if (versionFields) {
          fieldAccess = entityPermissions.fields

          if (
            segments[0] === 'parent' ||
            segments[0] === 'version' ||
            segments[0] === 'snapshot' ||
            segments[0] === 'latest'
          ) {
            segments.shift()
          }
        } else {
          fieldAccess = entityPermissions.fields
        }

        if (segments.length) {
          segments.forEach((segment) => {
            if (fieldAccess[segment]) {
              if ('fields' in fieldAccess[segment]) {
                fieldAccess = fieldAccess[segment].fields
              } else {
                fieldAccess = fieldAccess[segment]
              }
            }
          })

          if (!fieldAccess?.read?.permission) {
            errors.push({ path: fieldPath })
          }
        }
      }

      if (!isNestedHasManyQuery && i > 1) {
        // Remove top collection and reverse array
        // to work backwards from top
        const pathsToQuery = paths.slice(1).reverse()

        pathsToQuery.forEach(
          ({ collectionSlug: pathCollectionSlug, path: subPath }, pathToQueryIndex) => {
            // On the "deepest" collection,
            // validate query of the relationship
            if (pathToQueryIndex === 0) {
              promises.push(
                validateQueryPaths({
                  collectionConfig: req.payload.collections[pathCollectionSlug!]!.config,
                  errors,
                  globalConfig: undefined,
                  overrideAccess,
                  policies,
                  req,
                  showHiddenFields,
                  where: {
                    [subPath]: {
                      [operator]: val,
                    },
                  },
                }),
              )
            }
          },
        )
      }
    }),
  )
  await Promise.all(promises)
}
