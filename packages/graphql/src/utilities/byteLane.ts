import type {
  DocumentNode,
  ExecutionArgs,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLField,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLSchema,
  OperationDefinitionNode,
  SelectionSetNode,
  VariableDefinitionNode,
} from 'graphql'
import type { SanitizedCollectionConfig } from 'payload'

import {
  getArgumentValues,
  getVariableValues,
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  GraphQLString,
  isEnumType,
  isListType,
  isNonNullType,
  isObjectType,
  Kind,
  OperationTypeNode,
} from 'graphql'
import { DateTimeResolver } from 'graphql-scalars'
import { isAccessFusable, isAccessGranted, isDefaultReadAccess } from 'payload/internal'

import type { Context } from '../resolvers/types.js'
import type { PayloadResolver } from './payloadResolvers.js'

import { GraphQLJSON } from '../packages/graphql-type-json/index.js'
import { payloadResolvers } from './payloadResolvers.js'

/**
 * The GraphQL byte lane (Rust engine, packages/engine-rs/FUSE_CONTRACT.md section 13): a query
 * whose one root field is Payload's own read resolver (`find`, `findByID`, a global's `findOne`)
 * and whose selection graphql-js completes without user code is answered with the response body
 * the fused read writes natively, the bytes graphql-http would send. Everything else, and any
 * request the lane cannot serve, runs on graphql-js as before.
 *
 * What a request must be is decided once per (schema, document, operation name) (`getPlan`):
 * - a `query`, without directives anywhere (`@include` / `@skip` depend on variables);
 * - its root selection: `__typename` and exactly one field, whose `resolve` is a registered
 *   Payload read resolver (`payloadResolvers`; a custom query, a replaced resolver: not served);
 * - every selected field: a default resolver or Payload's renaming / group resolvers (no
 *   relationships, uploads, joins, rich text, blocks: their resolvers load, populate or pick a
 *   type), output types built of `String`, `Int`, `Float`, `Boolean`, `ID`, Payload's `JSON` and
 *   `DateTime`, enums with string values, lists, non-null and object types without `isTypeOf`;
 *   fragments only on the object type itself.
 *
 * Per request: the variables are coerced by graphql-js' own `getVariableValues` and the root
 * field's arguments by `getArgumentValues` (any error: not served), then the resolver's own code
 * builds the operation's arguments (`operationArgs`, on a copy of the context: its changes to
 * `req` repeat identically when graphql-js runs the resolver after a bail) and the engine runs the
 * fused read and writes the body.
 */

/** The engine's entry (`@payloadcms/engine-rs/ops` registers it when loaded). */
type Engine = {
  bytes: (args: {
    gql: string
    operation: 'find' | 'findByID' | 'findGlobal'
    operationArgs: Record<string, unknown>
  }) => Promise<string | Uint8Array<ArrayBuffer> | undefined> | string | undefined
  /** records a difference of the lane's body from graphql-http's (shadow mode) */
  diff: (entry: Record<string, unknown>) => void
  /** counts a request (`hits`: compared in shadow mode, else not served), per reason */
  note: (kind: 'bails' | 'hits' | 'ineligible', reason: string) => void
}

const engineKey = Symbol.for('payload.graphql.byteLane')

type Plan = {
  fieldDef: GraphQLField<unknown, unknown>
  fieldNode: FieldNode
  /** the response plan for the engine (crates/payload-fuse/src/graphql.rs), JSON */
  gql: string
  resolver: Extract<PayloadResolver, { kind: 'find' | 'findByID' | 'findGlobal' }>
  variableDefinitions: readonly VariableDefinitionNode[]
}

/** An output type as the engine completes it (crates/payload-fuse/src/graphql.rs). */
type TypePlan =
  | ['!', TypePlan]
  | ['[', TypePlan]
  | ['enum', string[]]
  | ['obj', EntryPlan[]]
  | string

/** A response key of an object: a constant (`__typename`), `source[name]` or a group's value. */
type EntryPlan = ['c', string, string] | ['f' | 'g', string, string, TypePlan]

/** A plan, or why the operation is not served. */
const plans = new WeakMap<DocumentNode, WeakMap<GraphQLSchema, Map<unknown, Plan | string>>>()

/** Keys every object reads through `Object.prototype` when it lacks them. */
const prototypeKeys = new Set(Object.getOwnPropertyNames(Object.prototype))

/** Thrown while a plan is built: the operation is not served (`reason`). */
class Ineligible extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

/**
 * The response body of the request `args` (graphql-http's `execute` arguments), or `undefined`
 * when the lane does not serve it (nothing observable ran).
 */
export const graphQLByteLane = ({
  args: { document, operationName, schema, variableValues },
  context,
}: {
  args: ExecutionArgs
  /** the request's GraphQL context (`args.contextValue`) */
  context: Omit<Context, 'select'>
}) => {
  const engine: Engine | undefined = Reflect.get(globalThis, engineKey)

  if (!engine) {
    return undefined
  }

  const plan = getPlan({ document, operationName, schema })

  if (typeof plan === 'string') {
    engine.note('ineligible', plan)
    return undefined
  }

  // graphql-js asserts an object (or nothing); a list is coerced as one
  if (
    (variableValues !== undefined &&
      variableValues !== null &&
      typeof variableValues !== 'object') ||
    Array.isArray(variableValues)
  ) {
    engine.note('bails', 'request')
    return undefined
  }

  const variables = getVariableValues(schema, plan.variableDefinitions, variableValues ?? {}, {
    maxErrors: 50,
  })

  if (!variables.coerced) {
    engine.note('bails', 'variables')
    return undefined
  }

  let fieldArgs: Record<string, unknown>

  try {
    fieldArgs = getArgumentValues(plan.fieldDef, plan.fieldNode, variables.coerced)
  } catch {
    engine.note('bails', 'arguments')
    return undefined
  }

  if (fieldArgs.select) {
    // the resolver's select reads the resolve info
    engine.note('bails', 'select')
    return undefined
  }

  const { gql, resolver } = plan
  const input = { args: fieldArgs, context: { ...context, select: undefined }, info: undefined }

  if (resolver.kind === 'findGlobal') {
    return served({
      engine,
      pending: engine.bytes({
        gql,
        operation: 'findGlobal',
        operationArgs: resolver.operationArgs(input),
      }),
    })
  }

  const operation = resolver.kind
  const operationArgs = resolver.operationArgs(input)

  // the collection's read access decided here, without user code, as the REST byte lanes do
  // (payload's `isAccessFusable` / `isAccessGranted`): the read runs with `overrideAccess` when
  // that changes nothing else, and its body is dropped unless the access is `true`. A collection
  // with joins is left out (`sanitizeJoinQuery` evaluates the joined collections' access). Taken
  // where the fused lane's own access path would not serve the read (a `where` path other than
  // `id`, a sort) or costs more (Payload's default access, decided without the compiler).
  const { config } = operationArgs.collection
  const isFusable =
    (isDefaultReadAccess({ collection: operationArgs.collection, req: operationArgs.req }) ||
      operationArgs.sort ||
      config.defaultSort ||
      !isIDWhere(operationArgs.where)) &&
    hasNoJoins(config) &&
    isAccessFusable({ operation, operationArgs })

  if (!isFusable) {
    return served({ engine, pending: engine.bytes({ gql, operation, operationArgs }) })
  }

  return served({
    engine,
    isAccessGranted: () => isAccessGranted({ operation, operationArgs }),
    pending: engine.bytes({
      gql,
      operation,
      operationArgs: { ...operationArgs, overrideAccess: true },
    }),
  })
}

type Body = string | Uint8Array<ArrayBuffer> | undefined

/**
 * The engine's body when the lane serves the request (`isAccessGranted`: the read ran with
 * `overrideAccess` and the access decides), counted as `graphql:served`.
 */
const served = ({
  engine,
  isAccessGranted,
  pending,
}: {
  engine: Engine
  isAccessGranted?: () => boolean
  pending: Body | Promise<Body>
}) => {
  const decide = (body: Body) => {
    if (body === undefined) {
      return undefined
    }
    if (isAccessGranted && !isAccessGranted()) {
      engine.note('bails', 'access')
      return undefined
    }
    engine.note('hits', 'served')
    return body
  }

  return typeof pending === 'object' && 'then' in pending ? pending.then(decide) : decide(pending)
}

/** No `where`, or one whose paths are all `id` (through `and` / `or`). */
const isIDWhere = (where: unknown): boolean =>
  where === undefined ||
  where === null ||
  (typeof where === 'object' &&
    Object.entries(where).every(([key, value]) =>
      key === 'and' || key === 'or' ? Array.isArray(value) && value.every(isIDWhere) : key === 'id',
    ))

const hasNoJoins = (config: SanitizedCollectionConfig) =>
  Object.keys(config.joins).length === 0 && config.polymorphicJoins.length === 0

const decoder = new TextDecoder()

/**
 * Shadow mode (`PAYLOAD_RS_GRAPHQL_BYTES=shadow`): the body the lane wrote for a request (`lane`)
 * against the response graphql-http built from graphql-js' result (`body`, `status`), which is the
 * one sent. A difference is a lane difference in the fused lanes' stats (`kind: graphql-bytes`).
 */
export const compareByteLaneShadow = ({
  body,
  lane,
  status,
}: {
  body: null | string
  lane: string | Uint8Array<ArrayBuffer>
  status: number
}) => {
  const engine: Engine | undefined = Reflect.get(globalThis, engineKey)
  const laneText = typeof lane === 'string' ? lane : decoder.decode(lane)

  engine?.note('hits', 'shadow')

  if (status !== 200 || body !== laneText) {
    let at = 0
    while (at < laneText.length && laneText[at] === body?.[at]) {
      at++
    }
    engine?.diff({
      at,
      exact: body?.slice(Math.max(0, at - 40), at + 80),
      lane: laneText.slice(Math.max(0, at - 40), at + 80),
      status,
    })
  }
}

const getPlan = ({
  document,
  operationName,
  schema,
}: {
  document: DocumentNode
  operationName: null | string | undefined
  schema: GraphQLSchema
}) => {
  let bySchema = plans.get(document)

  if (!bySchema) {
    bySchema = new WeakMap()
    plans.set(document, bySchema)
  }

  let byName = bySchema.get(schema)

  if (!byName) {
    byName = new Map()
    bySchema.set(schema, byName)
  }

  let plan = byName.get(operationName)

  if (!plan) {
    try {
      plan = buildPlan({ document, operationName, schema })
    } catch (error) {
      if (!(error instanceof Ineligible)) {
        throw error
      }
      plan = error.reason
    }
    byName.set(operationName, plan)
  }

  return plan
}

const ineligible = (reason: string) => new Ineligible(reason)

const buildPlan = ({
  document,
  operationName,
  schema,
}: {
  document: DocumentNode
  operationName: null | string | undefined
  schema: GraphQLSchema
}): Plan => {
  let operation: OperationDefinitionNode | undefined
  const fragments: Record<string, FragmentDefinitionNode> = Object.create(null)

  for (const definition of document.definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) {
      if (operationName === null || operationName === undefined) {
        if (operation) {
          throw ineligible('operation')
        }
        operation = definition
      } else if (definition.name?.value === operationName) {
        operation = definition
      }
    } else if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments[definition.name.value] = definition
    }
  }

  if (!operation || operation.operation !== OperationTypeNode.QUERY) {
    throw ineligible('operation')
  }

  if (
    operation.directives?.length ||
    operation.variableDefinitions?.some((definition) => definition.directives?.length)
  ) {
    throw ineligible('directive')
  }

  const queryType = schema.getQueryType()

  if (!queryType) {
    throw ineligible('operation')
  }

  const rootFields = collectFields({
    type: queryType,
    fragments,
    selectionSets: [operation.selectionSet],
  })
  const prefix: string[] = []
  const suffix: string[] = []
  let root:
    | { fieldDef: GraphQLField<unknown, unknown>; fieldNodes: FieldNode[]; key: string }
    | undefined

  for (const [key, fieldNodes] of rootFields) {
    const name = fieldNodes[0].name.value

    if (name === '__typename') {
      ;(root ? suffix : prefix).push(`${JSON.stringify(key)}:${JSON.stringify(queryType.name)}`)
      continue
    }

    const fieldDef = queryType.getFields()[name]

    if (!fieldDef || root) {
      throw ineligible(fieldDef ? 'root:fields' : 'root:field')
    }

    root = { fieldDef, fieldNodes, key }
  }

  if (!root) {
    throw ineligible('root:field')
  }

  const resolver = root.fieldDef.resolve && payloadResolvers.get(root.fieldDef.resolve)

  if (
    !resolver ||
    (resolver.kind !== 'find' && resolver.kind !== 'findByID' && resolver.kind !== 'findGlobal')
  ) {
    throw ineligible('root:resolver')
  }

  prefix.push(`${JSON.stringify(root.key)}:`)

  const gql: { p: string; s: string; t: TypePlan } = {
    p: `{"data":{${prefix.join(',')}`,
    s: `${suffix.map((entry) => `,${entry}`).join('')}}}`,
    t: typePlan({ type: root.fieldDef.type, fieldNodes: root.fieldNodes, fragments }),
  }

  return {
    fieldDef: root.fieldDef,
    fieldNode: root.fieldNodes[0],
    gql: JSON.stringify(gql),
    resolver,
    variableDefinitions: operation.variableDefinitions ?? [],
  }
}

/**
 * graphql-js' `collectFields` / `collectSubfields` for an object type: the field nodes per
 * response key, in first-appearance order, fragments spread once per call.
 */
const collectFields = ({
  type,
  fragments,
  selectionSets,
}: {
  fragments: Record<string, FragmentDefinitionNode>
  selectionSets: SelectionSetNode[]
  type: GraphQLObjectType
}) => {
  const fields = new Map<string, FieldNode[]>()
  const visitedFragments = new Set<string>()

  const collect = (selectionSet: SelectionSetNode) => {
    for (const selection of selectionSet.selections) {
      if (selection.directives?.length) {
        throw ineligible('directive')
      }

      if (selection.kind === Kind.FIELD) {
        const key = selection.alias?.value ?? selection.name.value
        const nodes = fields.get(key)

        if (nodes) {
          nodes.push(selection)
        } else {
          fields.set(key, [selection])
        }
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        if (selection.typeCondition && selection.typeCondition.name.value !== type.name) {
          throw ineligible('fragment:type')
        }
        collect(selection.selectionSet)
      } else {
        const name = selection.name.value

        if (visitedFragments.has(name)) {
          continue
        }
        visitedFragments.add(name)

        const fragment = fragments[name]

        if (!fragment) {
          continue
        }
        if (fragment.directives?.length) {
          throw ineligible('directive')
        }
        if (fragment.typeCondition.name.value !== type.name) {
          throw ineligible('fragment:type')
        }
        collect(fragment.selectionSet)
      }
    }
  }

  for (const selectionSet of selectionSets) {
    collect(selectionSet)
  }

  return fields
}

const scalarNames = new Map<unknown, string>([
  [DateTimeResolver, 'DateTime'],
  [GraphQLBoolean, 'Boolean'],
  [GraphQLFloat, 'Float'],
  [GraphQLID, 'ID'],
  [GraphQLInt, 'Int'],
  [GraphQLJSON, 'JSON'],
  [GraphQLString, 'String'],
])

/** The engine's plan of `type` completed for `fieldNodes` (crates/payload-fuse/src/graphql.rs). */
const typePlan = ({
  type,
  fieldNodes,
  fragments,
}: {
  fieldNodes: FieldNode[]
  fragments: Record<string, FragmentDefinitionNode>
  type: GraphQLOutputType
}): TypePlan => {
  if (isNonNullType(type)) {
    return ['!', typePlan({ type: type.ofType, fieldNodes, fragments })]
  }

  if (isListType(type)) {
    return ['[', typePlan({ type: type.ofType, fieldNodes, fragments })]
  }

  const scalar = scalarNames.get(type)

  if (scalar) {
    return scalar
  }

  if (isEnumType(type)) {
    // `serialize` looks the value up in a `Map` of the values (the last of equal values wins)
    const names = new Map<unknown, string>()

    for (const value of type.getValues()) {
      names.set(value.value, value.name)
    }

    const pairs: string[] = []

    for (const [value, name] of names) {
      if (typeof value !== 'string') {
        throw ineligible('enum:value')
      }
      pairs.push(value, name)
    }

    return ['enum', pairs]
  }

  if (!isObjectType(type) || type.isTypeOf) {
    throw ineligible(`type:${type.name}`)
  }

  const subfields = collectFields({
    type,
    fragments,
    selectionSets: fieldNodes.flatMap((node) => (node.selectionSet ? [node.selectionSet] : [])),
  })
  const entries: EntryPlan[] = []

  for (const [key, nodes] of subfields) {
    const name = nodes[0].name.value
    const keyText = `${JSON.stringify(key)}:`

    if (name === '__typename') {
      entries.push(['c', keyText, JSON.stringify(type.name)])
      continue
    }

    const fieldDef = type.getFields()[name]

    if (!fieldDef) {
      throw ineligible('field')
    }

    const resolver = fieldDef.resolve ? payloadResolvers.get(fieldDef.resolve) : undefined

    if (fieldDef.resolve && resolver?.kind !== 'rename' && resolver?.kind !== 'group') {
      throw ineligible(`resolver:${type.name}.${name}`)
    }

    const source = resolver && 'name' in resolver ? resolver.name : name

    if (prototypeKeys.has(source)) {
      throw ineligible('field:name')
    }

    if (resolver?.kind === 'group') {
      // `{ ...source[name], _id }`: always an object, whose fields read the group's value
      if (!isObjectType(fieldDef.type)) {
        throw ineligible('group:type')
      }
      const group = typePlan({ type: fieldDef.type, fieldNodes: nodes, fragments })
      if (
        Array.isArray(group) &&
        group[0] === 'obj' &&
        group[1].some((entry) => entry[0] !== 'c' && entry[2] === '_id')
      ) {
        throw ineligible('group:_id')
      }
      entries.push(['g', keyText, source, group])
    } else {
      entries.push([
        'f',
        keyText,
        source,
        typePlan({ type: fieldDef.type, fieldNodes: nodes, fragments }),
      ])
    }
  }

  return ['obj', entries]
}
