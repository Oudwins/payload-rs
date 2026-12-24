import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Set while the Rust driver lane builds a read's arguments a second time on its own copy of them
 * (packages/engine-rs/src/mongo-driver/lane.ts, raw-args memo): a query that needs a sub-query (a
 * database read of related documents) is not memoised, and that run must not read.
 */
export const subQueriesForbidden = new AsyncLocalStorage<boolean>()

/** Thrown instead of a sub-query's read inside `subQueriesForbidden`. */
export class SubQueryForbidden extends Error {}

/** Called before every database read `buildQuery` makes. */
export const beforeSubQuery = () => {
  if (subQueriesForbidden.getStore()) {
    throw new SubQueryForbidden('sub-query')
  }
}
