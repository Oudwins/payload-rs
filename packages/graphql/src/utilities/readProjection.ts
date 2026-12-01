import type {
  FieldNode,
  GraphQLObjectType,
  GraphQLResolveInfo,
  GraphQLSchema,
  SelectionSetNode,
} from 'graphql'

import { getNamedType, isObjectType, Kind } from 'graphql'
import { isRustCoreEngine } from 'payload/internal'

/**
 * The top-level document keys GraphQL reads of a read operation's result (Rust engine only,
 * packages/engine-rs/FUSE_CONTRACT.md section 12). Registered for the operation's argument
 * object; the fused read lanes then write only these keys of each result document, so JS parses
 * only what the query selected.
 *
 * Every key a resolver of the document type reads is kept: each selected field's GraphQL name and
 * its config field's name, `id` and `_id` (group, named tab and join resolvers read them). A
 * selected rich text field keeps the whole document: its editor's GraphQL population promises
 * receive the document as `siblingDoc`.
 */
export type ReadProjection = readonly string[]

/**
 * Read once: `PAYLOAD_RS_GRAPHQL_PROJECT=off` is a process setting (perf variant
 * `rs-graphql-project-off`); `PAYLOAD_RS_GRAPHQL` is read per call, like the GraphQL route does.
 */
const isProjectionOn = isRustCoreEngine() && process.env.PAYLOAD_RS_GRAPHQL_PROJECT !== 'off'

/** `null`: the selection reads the whole document. */
type CachedProjection = { projection: null | ReadProjection; schema: GraphQLSchema }

/** Projections per (cached, so reused) field node of the root field. */
const projectionsByFieldNode = new WeakMap<FieldNode, CachedProjection>()

const registryKey = Symbol.for('payload.graphql.readProjections')

/** Shared with the engine (`globalThis`: every copy of this module and of the engine sees it). */
const readProjections: WeakMap<object, ReadProjection> =
  Reflect.get(globalThis, registryKey) ?? new WeakMap()

Reflect.set(globalThis, registryKey, readProjections)

/**
 * Registers the projection of `operationArgs` (the arguments the resolver passes to the
 * operation) when the resolver runs as the root field it is installed on (a resolver called by
 * other code, e.g. a custom query, returns the whole documents), with the Rust engine and its
 * GraphQL path on (`PAYLOAD_RS_GRAPHQL`, `PAYLOAD_RS_GRAPHQL_PROJECT`).
 */
export const registerReadProjection = ({
  info,
  isPaginated,
  operationArgs,
  resolver,
}: {
  info: GraphQLResolveInfo
  isPaginated: boolean
  operationArgs: object
  resolver: unknown
}) => {
  if (
    !isProjectionOn ||
    process.env.PAYLOAD_RS_GRAPHQL === 'off' ||
    info.path.prev !== undefined ||
    info.parentType.getFields()[info.fieldName]?.resolve !== resolver
  ) {
    return
  }

  const projection = getProjection({ info, isPaginated })

  if (projection) {
    readProjections.set(operationArgs, projection)
  }
}

const getProjection = ({
  info,
  isPaginated,
}: {
  info: GraphQLResolveInfo
  isPaginated: boolean
}) => {
  const fieldNode = info.fieldNodes.length === 1 ? info.fieldNodes[0] : undefined
  const cached = fieldNode && projectionsByFieldNode.get(fieldNode)

  if (cached && cached.schema === info.schema) {
    return cached.projection
  }

  const projection = buildProjection({ info, isPaginated })

  if (fieldNode) {
    projectionsByFieldNode.set(fieldNode, { projection, schema: info.schema })
  }

  return projection
}

const buildProjection = ({
  info,
  isPaginated,
}: {
  info: GraphQLResolveInfo
  isPaginated: boolean
}) => {
  const returnType = getNamedType(info.returnType)

  if (!isObjectType(returnType)) {
    return null
  }

  let documentType = returnType
  const documentSelections: SelectionSetNode[] = []

  if (isPaginated) {
    const docsType = getNamedType(returnType.getFields().docs?.type)

    if (!isObjectType(docsType)) {
      return null
    }

    documentType = docsType

    for (const fieldNode of info.fieldNodes) {
      if (fieldNode.selectionSet) {
        collectDocsSelections({
          info,
          selectionSet: fieldNode.selectionSet,
          sink: documentSelections,
        })
      }
    }
  } else {
    for (const fieldNode of info.fieldNodes) {
      if (fieldNode.selectionSet) {
        documentSelections.push(fieldNode.selectionSet)
      }
    }
  }

  const keys = new Set(['_id', 'id'])

  for (const selectionSet of documentSelections) {
    if (!collectKeys({ documentType, info, keys, selectionSet })) {
      return null
    }
  }

  return Object.freeze([...keys])
}

/** The selection sets of the `docs` fields of a paginated result's selection. */
const collectDocsSelections = ({
  info,
  selectionSet,
  sink,
}: {
  info: GraphQLResolveInfo
  selectionSet: SelectionSetNode
  sink: SelectionSetNode[]
}) => {
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      if (selection.name.value === 'docs' && selection.selectionSet) {
        sink.push(selection.selectionSet)
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      collectDocsSelections({ info, selectionSet: selection.selectionSet, sink })
    } else {
      const fragment = info.fragments[selection.name.value]

      if (fragment) {
        collectDocsSelections({ info, selectionSet: fragment.selectionSet, sink })
      }
    }
  }
}

/**
 * Adds the document keys the resolvers of `selectionSet`'s fields read to `keys`; `false` when a
 * selected field's resolver may read the whole document (rich text).
 */
const collectKeys = ({
  documentType,
  info,
  keys,
  selectionSet,
}: {
  documentType: GraphQLObjectType
  info: GraphQLResolveInfo
  keys: Set<string>
  selectionSet: SelectionSetNode
}) => {
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const name = selection.name.value

      if (name === '__typename') {
        continue
      }

      keys.add(name)

      const field = documentType.getFields()[name]?.extensions?.field

      if (field && typeof field === 'object') {
        if ('type' in field && field.type === 'richText') {
          return false
        }

        if ('name' in field && typeof field.name === 'string') {
          keys.add(field.name)
        }
      }
    } else {
      const fragmentSelectionSet =
        selection.kind === Kind.INLINE_FRAGMENT
          ? selection.selectionSet
          : info.fragments[selection.name.value]?.selectionSet

      if (
        fragmentSelectionSet &&
        !collectKeys({ documentType, info, keys, selectionSet: fragmentSelectionSet })
      ) {
        return false
      }
    }
  }

  return true
}
