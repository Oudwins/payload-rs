import type { CollectionPermission } from '../../auth/types.js'
import type { SanitizedCollectionConfig } from '../../collections/config/types.js'
import type { Field, FlattenedField, Tab } from '../../fields/config/types.js'
import type { SanitizedGlobalConfig } from '../../globals/config/types.js'
import type { HasManyRelationshipOperator, PayloadRequest, WhereField } from '../../types/index.js'
import type { EntityPolicies, PathToQuery } from './types.js'

import { fieldAffectsData, tabHasName } from '../../fields/config/types.js'
import { hasManyRelationshipOperatorSet, SAFE_FIELD_PATH_REGEX } from '../../types/constants.js'
import { getEntityPermissions } from '../../utilities/getEntityPermissions/getEntityPermissions.js'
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

const pendingCollectionPermissions = new WeakMap<
  EntityPolicies,
  Record<string, Promise<CollectionPermission>>
>()

/**
 * A collection's read permissions for one query path, built once per `policies` and path: the
 * paths of one query are validated concurrently and share the build. Only the fields the path can
 * reach get permissions (see `pruneFieldsToPath`), so their field access functions are the only
 * ones called.
 */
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
}) => {
  let pending = pendingCollectionPermissions.get(policies)
  if (!pending) {
    pending = {}
    pendingCollectionPermissions.set(policies, pending)
  }
  const entity = req.payload.collections[collectionSlug]!.config
  const segments = path.split('.')
  return (pending[`${collectionSlug}:${path}`] ??= getEntityPermissions({
    blockReferencesPermissions: {},
    entity,
    entityType: 'collection',
    fetchData: false,
    fields: pruneFieldsToPath({
      depth: segments.length,
      fields: entity.fields,
      names: new Set(segments),
      req,
    }),
    operations: ['read'],
    req: isolateObjectProperty(req, 'transactionID'),
  }))
}

/**
 * The fields a query path can reach: those named by one of its segments, at most `depth` levels
 * down, and the unnamed containers around them. The permissions walk of `validateSearchParam` only
 * reads these, and their permissions are the ones of the whole tree (a field's permission depends
 * on its own access function and its parents' permissions only). Blocks become pruned inline
 * copies with their slugs; `depth` also bounds the recursion through self-referencing blocks.
 */
const pruneFieldsToPath = ({
  depth,
  fields,
  names,
  req,
}: {
  depth: number
  fields: Field[]
  names: Set<string>
  req: PayloadRequest
}): Field[] => {
  if (depth <= 0) {
    return []
  }
  const pruned: Field[] = []
  for (const field of fields) {
    if (field.type === 'tabs') {
      const tabs: Tab[] = []
      for (const tab of field.tabs) {
        if (!tabHasName(tab)) {
          tabs.push({
            ...tab,
            fields: pruneFieldsToPath({ depth, fields: tab.fields, names, req }),
          })
        } else if (names.has(tab.name)) {
          tabs.push({
            ...tab,
            fields: pruneFieldsToPath({ depth: depth - 1, fields: tab.fields, names, req }),
          })
        }
      }
      pruned.push({ ...field, tabs })
    } else if ('name' in field && field.name) {
      if (!names.has(field.name)) {
        continue
      }
      const copy = { ...field }
      if ('fields' in copy && copy.fields) {
        copy.fields = pruneFieldsToPath({ depth: depth - 1, fields: copy.fields, names, req })
      }
      if (copy.type === 'blocks') {
        copy.blocks = copy.blocks.map((reference) => {
          const block = typeof reference === 'string' ? req.payload.blocks[reference] : reference
          return block
            ? {
                ...block,
                fields: pruneFieldsToPath({ depth: depth - 1, fields: block.fields, names, req }),
              }
            : reference
        })
      }
      pruned.push(copy)
    } else if ('fields' in field && field.fields) {
      pruned.push({
        ...field,
        fields: pruneFieldsToPath({ depth, fields: field.fields, names, req }),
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
  const { slug } = (collectionConfig || globalConfig)!

  const blockReferencesPermissions = {}

  if (globalConfig && !policies.globals![slug]) {
    policies.globals![slug] = await getEntityPermissions({
      blockReferencesPermissions,
      entity: globalConfig,
      entityType: 'global',
      fetchData: false,
      operations: ['read'],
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
        let collectionPermissions: CollectionPermission | undefined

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

        // a collection's permissions are the ones built for this path
        const entityPermissions =
          collectionPermissions && !globalConfig
            ? collectionPermissions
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
