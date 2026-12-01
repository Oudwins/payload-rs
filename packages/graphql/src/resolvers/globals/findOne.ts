import type { GraphQLResolveInfo } from 'graphql'
import type { Document, SanitizedGlobalConfig } from 'payload'

import { findOneOperation, isolateObjectProperty } from 'payload'

import type { Context } from '../types.js'

import { registerPayloadResolver } from '../../utilities/payloadResolvers.js'
import { registerReadProjection } from '../../utilities/readProjection.js'
import { buildSelectForCollection } from '../../utilities/select.js'

export type Resolver = (
  _: unknown,
  args: {
    draft?: boolean
    fallbackLocale?: string
    id: number | string
    locale?: string
    select?: boolean
  },
  context: Context,
  info: GraphQLResolveInfo,
) => Promise<Document>

export function findOne(globalConfig: SanitizedGlobalConfig): Resolver {
  const operationArgs = ({
    args,
    context,
    info,
  }: {
    args: Parameters<Resolver>[1]
    context: Context
    info: GraphQLResolveInfo | undefined
  }) => {
    const req = (context.req = isolateObjectProperty(context.req, [
      'locale',
      'fallbackLocale',
      'transactionID',
    ]))
    const select = (context.select =
      args.select && info ? buildSelectForCollection(info, context) : undefined)
    const { slug } = globalConfig

    req.locale = args.locale || req.locale
    req.fallbackLocale = args.fallbackLocale || req.fallbackLocale
    req.query = req.query || {}

    return {
      slug,
      depth: 0,
      draft: args.draft,
      globalConfig,
      req,
      select,
    }
  }

  const resolver: Resolver = async function resolver(_, args, context, info) {
    const options = operationArgs({ args, context, info })

    registerReadProjection({ info, isPaginated: false, operationArgs: options, resolver })

    const result = await findOneOperation(options)
    return result
  }

  return registerPayloadResolver(resolver, { kind: 'findGlobal', operationArgs })
}
