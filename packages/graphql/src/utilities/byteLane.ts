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
  isUnionType,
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
 * - every selected field: a default resolver or Payload's renaming / group / relationship
 *   resolvers (no joins, rich text, blocks: their resolvers populate or pick a type), output types
 *   built of `String`, `Int`, `Float`, `Boolean`, `ID`, Payload's `JSON` and `DateTime`, enums with
 *   string values, lists, non-null and object types without `isTypeOf`, and a polymorphic
 *   relationship's union; fragments only on the object type itself (or, on a union member, on the
 *   union and its members).
 *
 * Per request: the variables are coerced by graphql-js' own `getVariableValues` and the root
 * field's arguments by `getArgumentValues`, as are the relationship fields' (any error: not
 * served), then the resolver's own code builds the operation's arguments (`operationArgs`, on a
 * copy of the context: its changes to `req` repeat identically when graphql-js runs the resolver
 * after a bail) and the engine runs the fused read, the relationship fields' loads (section 14)
 * and writes the body.
 */

/** The engine's entry (`@payloadcms/engine-rs/ops` registers it when loaded). */
type Engine = {
  bytes: (args: {
    gql: string
    operation: 'find' | 'findByID' | 'findGlobal'
    operationArgs: Record<string, unknown>
    /** the plan's relationship fields (FUSE_CONTRACT.md section 14) */
    relations?: Relations
  }) => Body | Promise<Body>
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
  /** the collections the relationship fields load */
  relatedSlugs: string[]
  resolver: Extract<PayloadResolver, { kind: 'find' | 'findByID' | 'findGlobal' }>
  /** the relationship fields, by `site` (their arguments are coerced per request) */
  sites: Site[]
  variableDefinitions: readonly VariableDefinitionNode[]
}

/** A relationship field of the selection: its definition and first node (graphql-js' args). */
type Site = { fieldDef: GraphQLField<unknown, unknown>; fieldNode: FieldNode }

/** The relationship fields of a request: each site's arguments and the related collections. */
type Relations = { sites: Record<string, unknown>[]; slugs: string[] }

/** An output type as the engine completes it (crates/payload-fuse/src/graphql.rs). */
type TypePlan =
  | ['!', TypePlan]
  | ['[', TypePlan]
  | ['enum', string[]]
  | ['obj', EntryPlan[]]
  | ['u', [string, TypePlan][]]
  | string

/**
 * A response key of an object: a constant (`__typename`), `source[name]`, a group's value or a
 * relationship (`source[name]`'s documents: site, hasMany, polymorphic, the related collections).
 */
type EntryPlan =
  | ['c', string, string]
  | ['f' | 'g', string, string, TypePlan]
  | ['r', string, string, number, boolean, boolean, string[], TypePlan]

/** What building a plan collects besides the type plans. */
type Build = {
  fragments: Record<string, FragmentDefinitionNode>
  sites: Site[]
  slugs: Set<string>
}

/** The union a type's fields are collected for (fragments on it or on its members apply). */
type Abstract = { members: Set<string>; name: string }

/** A plan, or why the operation is not served. */
const plans = new WeakMap<DocumentNode, WeakMap<GraphQLSchema, Map<unknown, Plan | string>>>()

/** The arguments of a field node without any (`getArgumentValues` gives `{}`). */
const noArguments = Object.freeze({})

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

  // the relationship fields' arguments, as graphql-js passes them to their resolvers
  let relations: Relations | undefined

  if (plan.sites.length > 0) {
    const sites: Record<string, unknown>[] = []

    for (const { fieldDef, fieldNode } of plan.sites) {
      if (!fieldNode.arguments?.length) {
        sites.push(noArguments)
        continue
      }
      try {
        sites.push(getArgumentValues(fieldDef, fieldNode, variables.coerced))
      } catch {
        engine.note('bails', 'arguments')
        return undefined
      }
    }
    relations = { sites, slugs: plan.relatedSlugs }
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
        relations,
      }),
    })
  }

  const operation = resolver.kind
  const operationArgs = resolver.operationArgs(input)

  // the collection's read access decided here, without user code, as the REST byte lanes do
  // (payload's `isAccessFusable` / `isAccessGranted`): the read runs with `overrideAccess` when
  // that changes nothing else, and its body is dropped unless the access is `true`. A collection
  // with joins is left out by `isAccessFusable` (`sanitizeJoinQuery` evaluates the joined
  // collections' access). Taken
  // where the fused lane's own access path would not serve the read (a `where` path other than
  // `id`, a sort) or costs more (Payload's default access, decided without the compiler).
  const { config } = operationArgs.collection
  const isFusable =
    (isDefaultReadAccess({ collection: operationArgs.collection, req: operationArgs.req }) ||
      operationArgs.sort ||
      config.defaultSort ||
      !isIDWhere(operationArgs.where)) &&
    isAccessFusable({ operation, operationArgs })

  if (!isFusable) {
    return served({ engine, pending: engine.bytes({ gql, operation, operationArgs, relations }) })
  }

  if (relations) {
    // decided before the read: a denied read must not run the relationship loads, whose nested
    // finds change the request
    if (!isAccessGranted({ operation, operationArgs })) {
      engine.note('bails', 'access')
      return undefined
    }
    return served({
      engine,
      pending: engine.bytes({
        gql,
        operation,
        operationArgs: { ...operationArgs, overrideAccess: true },
        relations,
      }),
    })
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

  const build: Build = { fragments, sites: [], slugs: new Set() }
  const gql: { p: string; s: string; t: TypePlan } = {
    p: `{"data":{${prefix.join(',')}`,
    s: `${suffix.map((entry) => `,${entry}`).join('')}}}`,
    t: typePlan({ type: root.fieldDef.type, build, fieldNodes: root.fieldNodes }),
  }

  return {
    fieldDef: root.fieldDef,
    fieldNode: root.fieldNodes[0],
    gql: JSON.stringify(gql),
    relatedSlugs: [...build.slugs],
    resolver,
    sites: build.sites,
    variableDefinitions: operation.variableDefinitions ?? [],
  }
}

/**
 * graphql-js' `collectFields` / `collectSubfields` for an object type: the field nodes per
 * response key, in first-appearance order, fragments spread once per call.
 */
const collectFields = ({
  type,
  abstract,
  fragments,
  selectionSets,
}: {
  /** a union `type` is a member of: fragments on the union or another member apply as graphql-js' */
  abstract?: Abstract
  fragments: Record<string, FragmentDefinitionNode>
  selectionSets: SelectionSetNode[]
  type: GraphQLObjectType
}) => {
  const fields = new Map<string, FieldNode[]>()
  const visitedFragments = new Set<string>()

  // `doesFragmentConditionMatch`: the type itself or the union; another member never matches
  const matches = (condition: string) => {
    if (condition === type.name || condition === abstract?.name) {
      return true
    }
    if (abstract?.members.has(condition)) {
      return false
    }
    throw ineligible('fragment:type')
  }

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
        if (!selection.typeCondition || matches(selection.typeCondition.name.value)) {
          collect(selection.selectionSet)
        }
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
        if (matches(fragment.typeCondition.name.value)) {
          collect(fragment.selectionSet)
        }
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

/**
 * The engine's plan of `type` completed for `fieldNodes` (crates/payload-fuse/src/graphql.rs).
 * `relatedTypes`: a polymorphic relationship's collections (slug to type name), for its union;
 * `abstract`: the union an object type is completed as a member of.
 */
const typePlan = ({
  type,
  abstract,
  build,
  fieldNodes,
  relatedTypes,
}: {
  abstract?: Abstract
  build: Build
  fieldNodes: FieldNode[]
  relatedTypes?: Record<string, string>
  type: GraphQLOutputType
}): TypePlan => {
  if (isNonNullType(type)) {
    return ['!', typePlan({ type: type.ofType, build, fieldNodes, relatedTypes })]
  }

  if (isListType(type)) {
    return ['[', typePlan({ type: type.ofType, build, fieldNodes, relatedTypes })]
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

  if (isUnionType(type)) {
    // a polymorphic relationship's `value`: Payload's `resolveType` gives the type of
    // `value.collection`, one of the relationship's collections
    if (
      !relatedTypes ||
      !type.resolveType ||
      payloadResolvers.get(type.resolveType)?.kind !== 'relationshipUnion'
    ) {
      throw ineligible(`type:${type.name}`)
    }
    const members = type.getTypes()
    const union: Abstract = {
      name: type.name,
      members: new Set(members.map((member) => member.name)),
    }
    const plans: [string, TypePlan][] = []

    for (const [slug, typeName] of Object.entries(relatedTypes)) {
      const member = members.find((candidate) => candidate.name === typeName)
      if (!member) {
        throw ineligible('union:member')
      }
      plans.push([slug, typePlan({ type: member, abstract: union, build, fieldNodes })])
    }

    return ['u', plans]
  }

  if (!isObjectType(type) || type.isTypeOf) {
    throw ineligible(`type:${type.name}`)
  }

  const subfields = collectFields({
    type,
    abstract,
    fragments: build.fragments,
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

    if (resolver?.kind === 'relationship') {
      entries.push(relationshipPlan({ build, fieldDef, keyText, nodes, resolver }))
      continue
    }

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
      const group = typePlan({ type: fieldDef.type, build, fieldNodes: nodes })
      if (
        Array.isArray(group) &&
        group[0] === 'obj' &&
        group[1].some((entry) => entry[0] !== 'c' && entry[2] === '_id')
      ) {
        throw ineligible('group:_id')
      }
      entries.push(['g', keyText, source, group])
    } else {
      // a polymorphic relationship's object: its `value` union reads `relatedTypes`
      entries.push([
        'f',
        keyText,
        source,
        typePlan({ type: fieldDef.type, build, fieldNodes: nodes, relatedTypes }),
      ])
    }
  }

  return ['obj', entries]
}

/**
 * A relationship or upload field resolved by Payload's resolver: the related documents completed
 * for its selection, its node's arguments coerced per request (`site`).
 */
const relationshipPlan = ({
  build,
  fieldDef,
  keyText,
  nodes,
  resolver,
}: {
  build: Build
  fieldDef: GraphQLField<unknown, unknown>
  keyText: string
  nodes: FieldNode[]
  resolver: Extract<PayloadResolver, { kind: 'relationship' }>
}) => {
  const { field } = resolver

  // the relationship fields off (measurements; perf variant `rs-graphql-relations-off`)
  if (process.env.PAYLOAD_RS_GRAPHQL_RELATIONS === 'off') {
    throw ineligible('relationship:off')
  }

  if (prototypeKeys.has(field.name)) {
    throw ineligible('field:name')
  }

  const relatedTypes = resolver.relatedTypes()
  const slugs = Object.keys(relatedTypes)

  if (slugs.length === 0) {
    throw ineligible('relationship:collections')
  }

  const isPolymorphic = Array.isArray(field.relationTo)
  // graphql-js coerces a field's arguments from its first node
  const site = build.sites.push({ fieldDef, fieldNode: nodes[0] }) - 1

  for (const slug of slugs) {
    build.slugs.add(slug)
  }

  const entry: EntryPlan = [
    'r',
    keyText,
    field.name,
    site,
    Boolean(field.hasMany),
    isPolymorphic,
    slugs,
    typePlan({
      type: fieldDef.type,
      build,
      fieldNodes: nodes,
      relatedTypes: isPolymorphic ? relatedTypes : undefined,
    }),
  ]

  return entry
}
