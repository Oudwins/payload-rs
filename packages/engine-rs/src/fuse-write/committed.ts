/**
 * The result path of a fused write whose result read bailed after its commit (owner decision D11,
 * FUSED_WRITES.md section 13 "The result read beside the commit"): the write is committed, so it
 * is never run again; instead upstream's own steps after the write run on the committed documents,
 * in the operation's `req`, as the operation would after its `payload.db` write:
 *
 * - create (collections/operations/create.ts): `afterRead`, then `afterChange` with the caller's
 *   `data` after `beforeValidate` and `previousDoc: {}`;
 * - updateByID and update-many (utilities/update.ts, per document, concurrently like update.ts):
 *   `afterRead`, then `afterChange` with the document's `data` after `beforeValidate` and its
 *   `originalDoc`; update-many reports a document whose steps throw in `errors`, as update.ts does;
 * - restoreVersion (restoreVersion.ts): `afterRead` with `draft: undefined`, then `afterChange`
 *   with the result as `data` and `prevDocWithLocales` as `previousDoc`;
 * - deleteByID and delete-many (deleteByID.ts, delete.ts): `afterRead` with `draft: undefined`
 *   (delete-many's result read never runs beside the commit; covered for completeness).
 *
 * Eligible collections have no collection hooks, so none of those steps run. Upstream runs these
 * steps inside the operation's transaction: its population keys carry the transaction's id and
 * `commitTransaction` deletes `req.transactionID` afterwards; here `req.transactionID` is a fresh
 * id no session has (its reads run without one, on the committed state, as D11 accepts) for the
 * same steps, deleted after them.
 */
import { randomUUID } from 'node:crypto'

import { afterChange } from '../../../payload/src/fields/hooks/afterChange/index.js'
import { afterRead } from '../../../payload/src/fields/hooks/afterRead/index.js'
import { isErrorPublic } from '../../../payload/src/utilities/isErrorPublic.js'
import { resolveSelect } from '../../../payload/src/utilities/resolveSelect.js'
import { sanitizeSelect } from '../../../payload/src/utilities/sanitizeSelect.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

type Committed = { afterChange?: [Any, Any][]; docs: Any[] }

type Name = 'create' | 'delete' | 'deleteByID' | 'restoreVersion' | 'update' | 'updateByID'

export const committedResult = async ({
  name,
  args,
  committed,
}: {
  args: Any
  committed: Committed
  name: Name
}) => {
  const { req } = args
  req.transactionID = randomUUID()
  try {
    if (name === 'update' || name === 'delete') {
      const errors: { id: unknown; isPublic: boolean; message: string }[] = []
      const docs = await Promise.all(
        committed.docs.map(async (doc, index) => {
          try {
            return await documentResult({ name, args, doc, inputs: committed.afterChange?.[index] })
          } catch (error) {
            errors.push({
              id: doc.id,
              isPublic: error instanceof Error ? isErrorPublic(error, req.payload.config) : false,
              message: error instanceof Error ? error.message : 'Unknown error',
            })
            return null
          }
        }),
      )
      return { docs: docs.filter(Boolean), errors }
    }
    return await documentResult({
      name,
      args,
      doc: committed.docs[0],
      inputs: committed.afterChange?.[0],
    })
  } finally {
    // upstream's `commitTransaction` (a failed step kills the transaction, which deletes it too)
    delete req.transactionID
  }
}

/** One document's `afterRead` and (create, update) `afterChange`. */
const documentResult = async ({
  name,
  args,
  doc,
  inputs,
}: {
  args: Any
  doc: Any
  inputs?: [Any, Any]
  name: Name
}) => {
  const { req } = args
  const collectionConfig = args.collection.config
  const operation =
    name === 'create' ? 'create' : name === 'delete' || name === 'deleteByID' ? 'delete' : 'update'
  const isRestore = name === 'restoreVersion'
  const select = sanitizeSelect({
    fields: collectionConfig.flattenedFields,
    select: resolveSelect({
      config: collectionConfig.select,
      operation: isRestore ? 'restoreVersion' : operation,
      req,
      select: args.select,
    }),
  })
  const result = await afterRead({
    collection: collectionConfig,
    context: req.context,
    depth: args.depth,
    doc,
    draft: operation === 'delete' || isRestore ? undefined : (args.draft ?? false),
    fallbackLocale: req.fallbackLocale,
    global: null,
    locale: req.locale,
    overrideAccess: args.overrideAccess,
    populate: args.populate,
    req,
    select,
    showHiddenFields: args.showHiddenFields,
  })
  if (operation === 'delete') {
    return result
  }
  return afterChange({
    collection: collectionConfig,
    context: req.context,
    data: operation === 'create' ? args.data : isRestore ? result : inputs?.[0],
    doc: result,
    global: null,
    operation,
    previousDoc: operation === 'create' ? {} : inputs?.[1],
    req,
  })
}
