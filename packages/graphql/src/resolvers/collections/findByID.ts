import type { GraphQLResolveInfo } from 'graphql'
import type { Collection, CollectionSlug, DataFromCollectionSlug } from 'payload'

import { findByIDOperation, isolateObjectProperty } from 'payload'

import type { Context } from '../types.js'

import { registerPayloadResolver } from '../../utilities/payloadResolvers.js'
import { registerReadProjection } from '../../utilities/readProjection.js'
import { buildSelectForCollection } from '../../utilities/select.js'

export type Resolver<TData> = (
  _: unknown,
  args: {
    draft: boolean
    fallbackLocale?: string
    id: string
    locale?: string
    select?: boolean
    trash?: boolean
  },
  context: Context,
  info: GraphQLResolveInfo,
) => Promise<TData>

export function findByIDResolver<TSlug extends CollectionSlug>(
  collection: Collection,
): Resolver<DataFromCollectionSlug<TSlug>> {
  const operationArgs = ({
    args,
    context,
    info,
  }: {
    args: Parameters<Resolver<DataFromCollectionSlug<TSlug>>>[1]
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

    req.locale = args.locale || req.locale
    req.fallbackLocale = args.fallbackLocale || req.fallbackLocale
    req.query = req.query || {}

    const draft: boolean =
      (args.draft ?? req.query?.draft === 'false')
        ? false
        : req.query?.draft === 'true'
          ? true
          : undefined
    if (typeof draft === 'boolean') {
      req.query.draft = String(draft)
    }

    return {
      id: args.id,
      collection,
      depth: 0,
      draft: args.draft,
      req,
      select,
      trash: args.trash,
    }
  }

  const resolver: Resolver<DataFromCollectionSlug<TSlug>> = async function resolver(
    _,
    args,
    context,
    info,
  ) {
    const options = operationArgs({ args, context, info })

    registerReadProjection({ info, isPaginated: false, operationArgs: options, resolver })

    const result = await findByIDOperation(options)
    return result
  }

  return registerPayloadResolver(resolver, { kind: 'findByID', operationArgs })
}
