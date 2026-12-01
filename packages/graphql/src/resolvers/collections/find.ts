import type { GraphQLResolveInfo } from 'graphql'
import type { Collection, PaginatedDocs, Where } from 'payload'

import { findOperation, isolateObjectProperty } from 'payload'

import type { Context } from '../types.js'

import { registerPayloadResolver } from '../../utilities/payloadResolvers.js'
import { registerReadProjection } from '../../utilities/readProjection.js'
import { buildSelectForCollectionMany } from '../../utilities/select.js'

export type Resolver = (
  _: unknown,
  args: {
    data: Record<string, unknown>
    draft: boolean
    fallbackLocale?: string
    limit?: number
    locale?: string
    page?: number
    pagination?: boolean
    select?: boolean
    sort?: string
    trash?: boolean
    where?: Where
  },
  context: Context,
  info: GraphQLResolveInfo,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Promise<PaginatedDocs<any>>

export function findResolver(collection: Collection): Resolver {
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
      args.select && info ? buildSelectForCollectionMany(info, context) : undefined)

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

    const { sort } = args

    return {
      collection,
      depth: 0,
      draft: args.draft,
      limit: args.limit,
      page: args.page,
      pagination: args.pagination,
      req,
      select,
      sort: sort && typeof sort === 'string' ? sort.split(',') : undefined,
      trash: args.trash,
      where: args.where,
    }
  }

  const resolver: Resolver = async function resolver(_, args, context, info) {
    const options = operationArgs({ args, context, info })

    registerReadProjection({ info, isPaginated: true, operationArgs: options, resolver })

    const result = await findOperation(options)
    return result
  }

  return registerPayloadResolver(resolver, { kind: 'find', operationArgs })
}
