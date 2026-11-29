/* eslint-disable @typescript-eslint/no-explicit-any -- sanitized config and request shapes */
import type { RequestText } from '../compile/index.js'

import { getAccessOperationRequest } from '../../../payload/src/utilities/getAccessOperationRequest.js'
import { skipCompilation } from '../../../payload/src/utilities/skipCompilation.js'
import { getCompiledFunction } from '../compile/compileFunction.js'
import { evaluateOnLane, laneFunction } from '../compile/index.js'
import { requestTextMemo } from '../compile/snapshot.js'
import { isInertTree } from './inert.js'
import { noteAccessWhere } from './joins.js'

type Any = any

/**
 * Access functions on the fused lanes (FUSE_CONTRACT.md section 2): compiled functions evaluated
 * through `evaluateOnLane`, shared by the reads (index.ts), their population (populate.ts) and
 * the fused writes (src/fuse-write).
 */

/**
 * A draft read's `validateQueryPaths` of the version paths without `overrideAccess` (find.ts,
 * findByID.ts): a query path makes `validateSearchParam` compute `getEntityPermissions({ entity:
 * collectionConfig, fetchData: false, operations: ['read'] })`, which calls the collection's
 * `access.read` (`{ id, slug, data, req, skipCompilation }`, no document) and the field
 * `access.read` functions (`{ id, collection, data, doc, req }`, no document), each with
 * `getAccessOperationRequest({ operation: 'read', req })`. The lanes accept `id` paths only
 * without `overrideAccess`, whose version path `parent` reads none of the permissions (its
 * segments are empty): the read then only depends on these calls settling without throwing.
 * Each function compiled and evaluated on the lane (`evaluateOnLane`, guard sampling: a sampled
 * call runs the exact lane), the field functions the read plan's (`fieldAccess`). `undefined`: the
 * read may run on the lane; a string: the guard reason.
 */
export const draftReadPermissions = (collectionConfig: Any, fieldAccess: Any[], req: Any) => {
  const operationReq = getAccessOperationRequest({ operation: 'read', req })
  const requestText = requestTextMemo()
  const read = collectionConfig.access?.read
  if (typeof read === 'function') {
    const evaluated = evaluateOnLane(
      read,
      [
        {
          id: undefined,
          slug: collectionConfig.slug,
          data: undefined,
          req: operationReq,
          skipCompilation,
        },
      ],
      requestText,
    )
    if (!evaluated.ok) {
      return `draft:access:${evaluated.reason}`
    }
  }
  for (const fn of fieldAccess) {
    const evaluated = evaluateOnLane(
      fn,
      [
        {
          id: undefined,
          collection: collectionConfig,
          data: undefined,
          doc: undefined,
          req: operationReq,
        },
      ],
      requestText,
    )
    if (!evaluated.ok) {
      return `draft:access:field:${evaluated.reason}`
    }
  }
  return undefined
}

/**
 * `executeAccess({ id, slug, req }, collectionConfig.access.read)` by the function compiler
 * (FN_COMPILE_CONTRACT.md): only with call-site guards installed, for an active compiled function
 * whose calls the guard does not need to see now (`lane_should_verify`). The result: `true` (no
 * constraint) or a where constraint; anything else (falsy: `Forbidden` or empty results, a bail,
 * no access function: the default `Boolean(req.user)` wrapper's absence) runs the exact lane.
 */
export const compiledAccess = (
  access: Any,
  id: unknown,
  collectionConfig: Any,
  req: Any,
  data?: unknown,
  requestText?: RequestText,
): { reason: string; value?: undefined } | { reason?: undefined; value: unknown } => {
  if (typeof access !== 'function') {
    return { reason: 'access:none' }
  }
  const evaluated = evaluateOnLane(
    access,
    [
      {
        id,
        slug: collectionConfig.slug,
        data,
        isReadingStaticFile: false,
        req,
        skipCompilation,
      },
    ],
    requestText,
  )
  if (!evaluated.ok) {
    return { reason: `access:${evaluated.reason}` }
  }
  const value = evaluated.value
  if (!value) {
    return { reason: 'access:denied' }
  }
  if (typeof value === 'object') {
    if (!isInertTree(value, true)) {
      return { reason: 'access:where' }
    }
    noteAccessWhere(access)
  }
  return { value }
}

/**
 * A field access function's result for a whole call (`Boolean(await fn({ ..., req, ... }))`):
 * compiled, reading nothing but `req` (`argKeys`), so the same for every document, row and field
 * it is called for; through `evaluateOnLane` (guard sampling). A string: the guard reason (the
 * call runs on the exact lane). Also used by the fused writes (src/fuse-write).
 */
export const evaluateRequestOnlyAccess = (
  fn: Any,
  req: Any,
  requestText?: RequestText,
): boolean | string => {
  if (typeof fn !== 'function') {
    return 'access:field:shape'
  }
  const compiled = getCompiledFunction(fn)
  if (compiled?.ok && !readsOnlyReq(compiled.argKeys)) {
    return 'access:field:args'
  }
  const evaluated = evaluateOnLane(fn, [{ req }], requestText)
  if (!evaluated.ok) {
    return `access:field:${evaluated.reason}`
  }
  return Boolean(evaluated.value)
}

const readsOnlyReq = (argKeys: (null | string[])[]) => {
  const [keys] = argKeys
  return argKeys.length <= 1 && keys !== null && (keys ?? []).every((key) => key === 'req')
}

/**
 * The `FnId` of compiled function `fn` for a lane that evaluates it in Rust (the fused
 * `afterRead`'s field read access, population's nested access), or the guard reason: compiled
 * and active (`laneFunction`). Guard sampling is the lane's: the first call of each function in an
 * operation asks `lane_should_verify` (the first 32 checked calls, then 1 in 256 lane calls bail
 * to the exact lane, where the call-site guard verifies the JS result). `ids`: the functions of
 * this operation (the request then carries `accessReq`).
 */
export const laneFunctionID = (fn: Any, ids: Map<unknown, number>) => {
  const known = ids.get(fn)
  if (known !== undefined) {
    return known
  }
  if (typeof fn !== 'function') {
    return 'shape'
  }
  const { entry, reason } = laneFunction(fn)
  if (!entry) {
    return reason
  }
  ids.set(fn, entry.id)
  return entry.id
}

/** `laneFunctionID` of a plan's field `access.read` functions (`plan.fieldAccess`). */
export const laneFieldAccess = (functions: Any[], ids: Map<unknown, number>) => {
  const out: number[] = []
  for (const fn of functions) {
    const id = laneFunctionID(fn, ids)
    if (typeof id === 'string') {
      return `access:field:${id}`
    }
    out.push(id)
  }
  return out
}
