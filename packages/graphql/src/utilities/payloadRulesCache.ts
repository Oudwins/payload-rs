import type { DocumentNode, GraphQLSchema, ValidationRule } from 'graphql'

import {
  getVariableValues,
  isInterfaceType,
  isObjectType,
  isScalarType,
  Kind,
  specifiedScalarTypes,
  validate,
} from 'graphql'
import { DateTimeResolver, EmailAddressResolver } from 'graphql-scalars'

import { GraphQLJSON, GraphQLJSONObject } from '../packages/graphql-type-json/index.js'

/** What a rule list of `configToSchema`'s `validationRules` holds, recorded when it is built. */
type PayloadRules = {
  isIntrospectionRuleIncluded: boolean
  maximumComplexity: number
  variables: null | Record<string, unknown> | undefined
}

/**
 * Upper bound of variable classes remembered per document. Past it, new classes are validated per
 * request without being remembered.
 */
const maxCachedVariableClasses = 64

/**
 * The rule list `configToSchema`'s `validationRules` built last, when it holds only Payload's own
 * rules (the query complexity rule and, when configured, the production introspection rule: the
 * config had no `graphQL.validationRules`), and what it holds. The GraphQL route asks about the
 * list right after building it; any other list is not decided here.
 */
let lastPayloadRules: ({ rules: readonly ValidationRule[] } & PayloadRules) | undefined

/** Whether a schema lets the outcome of Payload's own rules be remembered (`isCacheableSchema`). */
const cacheableSchemas = new WeakMap<GraphQLSchema, boolean>()

/** Remembered outcomes of Payload's own rules, per schema, document and `ruleKey`. */
const outcomes = new WeakMap<GraphQLSchema, WeakMap<DocumentNode, Map<string, boolean>>>()

/** Scalars whose parsing runs no user code and depends only on its input. */
const pureScalars = new Set([
  DateTimeResolver,
  EmailAddressResolver,
  GraphQLJSON,
  GraphQLJSONObject,
  ...specifiedScalarTypes,
])

/**
 * Counters of `isValidForPayloadRules`: `hit` (a remembered outcome), `miss` (the rules ran and
 * their outcome was remembered), `undecided` (not decided this way: the caller validates as usual).
 */
export const payloadRulesCacheStats = { hit: 0, miss: 0, undecided: 0 }

export const registerPayloadRules = (payloadRules: { rules: ValidationRule[] } & PayloadRules) => {
  lastPayloadRules = payloadRules

  return payloadRules.rules
}

/**
 * Whether `validate(schema, document, rules)` reports no error, for a rule list of
 * `configToSchema`'s `validationRules` that holds only Payload's own rules. Remembered per (schema,
 * document, rule key); `false` when it reports errors, throws or cannot be decided this way (the
 * caller then validates as usual).
 *
 * The outcome of Payload's rules is a pure function of the rule key:
 * - the query complexity rule (number and default estimators only, see `isCacheableSchema`) reads
 *   the document, the schema and the variables coerced against each operation's definitions.
 *   Field complexities do not depend on argument values; the variables matter only through their
 *   coercion errors (checked per request: any error is not decided here), the `@include` /
 *   `@skip` conditions (booleans) and whether a variable is missing or null (argument errors).
 *   The key holds exactly that per variable.
 * - the production introspection rule reads the document and `process.env.NODE_ENV`.
 */
export const isValidForPayloadRules = ({
  document,
  rules,
  schema,
}: {
  document: DocumentNode
  rules: readonly ValidationRule[]
  schema: GraphQLSchema
}) => {
  const payloadRules = lastPayloadRules?.rules === rules ? lastPayloadRules : undefined

  if (!payloadRules || !isCacheableSchema(schema)) {
    payloadRulesCacheStats.undecided++
    return false
  }

  const variableClasses = classifyVariables({ document, schema, variables: payloadRules.variables })

  if (variableClasses === undefined) {
    payloadRulesCacheStats.undecided++
    return false
  }

  const isProductionIntrospectionChecked =
    payloadRules.isIntrospectionRuleIncluded && process.env.NODE_ENV === 'production'
  const ruleKey = `${payloadRules.maximumComplexity}|${isProductionIntrospectionChecked}|${variableClasses}`

  let outcomesByDocument = outcomes.get(schema)

  if (!outcomesByDocument) {
    outcomesByDocument = new WeakMap()
    outcomes.set(schema, outcomesByDocument)
  }

  let outcomesByKey = outcomesByDocument.get(document)

  if (!outcomesByKey) {
    outcomesByKey = new Map()
    outcomesByDocument.set(document, outcomesByKey)
  }

  const cachedOutcome = outcomesByKey.get(ruleKey)

  if (cachedOutcome !== undefined) {
    payloadRulesCacheStats.hit++
    return cachedOutcome
  }

  const isValid = runRules({ document, rules, schema })

  if (isValid === undefined) {
    payloadRulesCacheStats.undecided++
    return false
  }

  payloadRulesCacheStats.miss++

  if (outcomesByKey.size < maxCachedVariableClasses) {
    outcomesByKey.set(ruleKey, isValid)
  }

  return isValid
}

/** Whether the rules report no error; `undefined` when validating throws. */
const runRules = ({
  document,
  rules,
  schema,
}: {
  document: DocumentNode
  rules: readonly ValidationRule[]
  schema: GraphQLSchema
}) => {
  try {
    return validate(schema, document, rules).length === 0
  } catch {
    return undefined
  }
}

/**
 * Field complexities are numbers or absent (no complexity function runs) and every scalar parses
 * without user code, so the complexity rule runs no user code and its outcome depends only on its
 * inputs.
 */
const isCacheableSchema = (schema: GraphQLSchema) => {
  let isCacheable = cacheableSchemas.get(schema)

  if (isCacheable === undefined) {
    isCacheable = Object.values(schema.getTypeMap()).every((type) => {
      if (isScalarType(type)) {
        return pureScalars.has(type)
      }

      if (isObjectType(type) || isInterfaceType(type)) {
        return Object.values(type.getFields()).every(
          (field) => typeof field.extensions?.complexity !== 'function',
        )
      }

      return true
    })
    cacheableSchemas.set(schema, isCacheable)
  }

  return isCacheable
}

/**
 * The variables as the complexity rule sees them: per operation with variable definitions, each
 * defined variable's class after coercion (`-` missing, `n` null, `t` / `f` a boolean, `v` any
 * other value). `undefined` when the coercion of an operation reports errors.
 */
const classifyVariables = ({
  document,
  schema,
  variables,
}: {
  document: DocumentNode
  schema: GraphQLSchema
  variables: PayloadRules['variables']
}) => {
  let classes = ''

  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION || !definition.variableDefinitions?.length) {
      continue
    }

    const { coerced, errors } = getVariableValues(
      schema,
      [...definition.variableDefinitions],
      variables ?? {},
    )

    if (errors?.length) {
      return undefined
    }

    classes += '|'

    for (const variableDefinition of definition.variableDefinitions) {
      const name = variableDefinition.variable.name.value
      const value = Object.prototype.hasOwnProperty.call(coerced, name) ? coerced[name] : undefined

      classes +=
        value === undefined
          ? '-'
          : value === null
            ? 'n'
            : value === true
              ? 't'
              : value === false
                ? 'f'
                : 'v'
    }
  }

  return classes
}
