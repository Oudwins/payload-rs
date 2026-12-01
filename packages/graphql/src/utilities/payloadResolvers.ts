import type { GraphQLResolveInfo } from 'graphql'
import type { Collection, PayloadRequest } from 'payload'

import type { Context } from '../resolvers/types.js'

/**
 * Payload's own resolvers the GraphQL byte lane (`./byteLane.ts`) reproduces, recorded when the
 * schema is built: a field whose `resolve` is one of these runs exactly what is recorded here.
 * A resolver not in this registry (a custom query, a field resolver replaced on the schema) keeps
 * a request off the lane.
 */
export type PayloadResolver =
  | {
      /**
       * `{ ...source[name], _id: source._id ?? source.id }`: a group or a named tab
       */
      kind: 'group'
      name: string
    }
  | {
      /** `source[name]`: a field whose GraphQL name differs from its config name */
      kind: 'rename'
      name: string
    }
  | {
      /** a collection's root read resolver: the arguments it passes to its operation (its code) */
      kind: 'find' | 'findByID'
      operationArgs: (args: OperationArgsInput) => {
        collection: Collection
        req: PayloadRequest
      } & Record<string, unknown>
    }
  | {
      /** a global's root read resolver */
      kind: 'findGlobal'
      operationArgs: (args: OperationArgsInput) => Record<string, unknown>
    }

type OperationArgsInput = {
  // oxlint-disable-next-line typescript/no-explicit-any -- each resolver's own argument type
  args: any
  context: Context
  info: GraphQLResolveInfo | undefined
}

export const payloadResolvers = new WeakMap<object, PayloadResolver>()

/** `resolve`, registered as `resolver`. */
export const registerPayloadResolver = <T extends object>(
  resolve: T,
  resolver: PayloadResolver,
) => {
  payloadResolvers.set(resolve, resolver)

  return resolve
}
