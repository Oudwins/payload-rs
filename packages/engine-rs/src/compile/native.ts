import type { ArgSpec, CaptureSpec } from './snapshot.js'

import { getNativeEngine } from '../native.js'
import {
  createNullProto,
  FnRef,
  HeadersSnapshot,
  opaqueFunction,
  opaqueObject,
  opaquePrimitive,
  Partial,
} from './snapshot.js'

/** A free identifier's member paths (`crates/payload-fn-ir` `PathTrie`). */
export type PathTrie = { members: Record<string, PathTrie>; value: boolean }

export type Analysis =
  | {
      argKeys: (null | string[])[]
      /**
       * Per parameter, what the function can read of the argument (`compile::arg_capture`): a
       * capture spec for `snapshotArgs`.
       */
      argReads: ArgSpec[]
      free: Record<string, PathTrie>
      isAsync: boolean
      params: number
      /**
       * Per parameter, the part of `capturedRequest` the function can read of the argument's
       * `req` (`compile::req_capture`): a capture spec for `snapshotRequest`.
       */
      reqReads: CaptureSpec[]
    }
  | { reject: string }

export type Resolution =
  | { id: number; kind: 'function' }
  | { kind: 'builtin'; path: string }
  | { kind: 'namespace'; members: Record<string, Resolution> }
  | { kind: 'unresolved'; reason: string }
  | { kind: 'value'; value: unknown }

/** An evaluation result held in Rust. */
export type CompiledResult = { readonly __compiledResult: unique symbol }

/** `crates/payload-node/src/fn_ir.rs`. */
export type FnIrBinding = {
  fnIrAnalyze: (source: string) => Analysis
  fnIrCompare: (result: CompiledResult, jsResult: unknown) => 0 | 1 | 2
  fnIrCompile: (
    id: number,
    source: string,
    resolutions: Record<string, Resolution>,
    label: string,
  ) => null | string
  fnIrDeoptimize: (id: number) => void
  fnIrDescribe: (id: number) => null | string
  /**
   * `guard::due_flags` over the addon's memory, once per process (`null` afterwards): not 0 for a
   * function id while `fnIrTakeVerify(id)` may return true. Absent on an addon without it.
   */
  fnIrDueFlags?: () => null | Uint8Array
  /** The result, or the reason the evaluation handed the call back to JS. */
  fnIrEvaluate: (id: number, args: unknown[]) => CompiledResult | string
  /**
   * `fnIrEvaluate` on `JSON.stringify(encodeSnapshot(args))`; `null` when the text is not such an
   * encoding of an array.
   */
  fnIrEvaluateText: (id: number, text: string) => CompiledResult | null | string
  fnIrInit: (deps: Record<string, unknown>) => void
  fnIrIsActive: (id: number) => boolean
  /**
   * `fnIrLaneEvaluateText`'s checks for a call whose result is known without evaluating:
   * 2 `laneID` not active, 1 left to the exact lane (counts a lane call), 3 `evalID` not active,
   * 0 the call takes the known result.
   */
  fnIrLaneCheck: (laneID: number, evalID: number) => 0 | 1 | 2 | 3
  /**
   * A lane call of `laneID` in one crossing: `null` when it is not active, `false` when the guard
   * leaves the call to the exact lane (counts a lane call), else `evalID` evaluated on the
   * `encodeSnapshot` JSON `text`: `[fnIrResultToJs(result)]`, the bail reason, or `true` when the
   * text is not such an encoding of an array.
   */
  fnIrLaneEvaluateText: (
    laneID: number,
    evalID: number,
    text: string,
  ) => [unknown] | boolean | null | string
  fnIrLaneInWarmup: (id: number) => boolean
  fnIrLaneShouldVerify: (id: number) => boolean
  /** A function the compiler rejected: the Rust core calls it without the call guard. */
  fnIrMarkUnguarded: (fn: unknown) => void
  /**
   * A function's parameters, its body not analysed (`compile::parameters`): `argKeys` per
   * parameter as in `Analysis`; `hasRest`: a rest parameter.
   */
  fnIrParameters: (
    source: string,
  ) => { argKeys: (null | string[])[]; hasRest: boolean; params: number } | { reject: string }
  fnIrRecord: (id: number, outcome: 0 | 1 | 2) => void
  fnIrReserve: () => number
  fnIrResultToJs: (result: CompiledResult) => unknown
  /** The Rust core's call guard (`js::call`), or `undefined` to remove it. */
  fnIrSetCallGuard: (
    guard: ((fn: never, thisArg: unknown, args: unknown[]) => unknown) | undefined,
  ) => void
  fnIrSetPolicy: (first: number, sampleEvery: number) => void
  fnIrShouldVerify: (id: number) => boolean
  fnIrStats: (id: number) => {
    bails: number
    calls: number
    deoptimized: boolean
    mismatches: number
    verified: number
  }
  /** Whether the call-site guard verifies this call besides its policy's (`guard::take_verify`). */
  fnIrTakeVerify: (id: number) => boolean
}

let binding: FnIrBinding | undefined

export const getFnIr = (): FnIrBinding => {
  if (!binding) {
    const native = getNativeEngine() as unknown as FnIrBinding
    native.fnIrInit({
      createNullProto,
      FnRef,
      HeadersSnapshot,
      opaqueFunction,
      opaqueObject,
      opaquePrimitive,
      Partial,
    })
    binding = native
  }
  return binding
}
