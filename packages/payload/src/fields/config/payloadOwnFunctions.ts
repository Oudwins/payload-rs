/**
 * What Payload's own function does, for the Rust engine's fused write lanes
 * (packages/engine-rs/FUSED_WRITES.md section 4): each kind names the Rust implementation of the
 * same behaviour.
 */
export type PayloadOwnFunction =
  | {
      /**
       * A lexical node validation of richtext-lexical's own features: `heading` (`allowed`: the
       * enabled heading tags, in order), `list`, `listItem`, `relationship` / `upload` (`allowed`:
       * the enabled collection slugs).
       */
      allowed?: string[]
      /** `upload`: the collections whose upload fields the validation checks through form state. */
      formState?: string[]
      kind: 'lexicalNodeValidation'
      validation: 'heading' | 'list' | 'listItem' | 'relationship' | 'upload'
    }
  | {
      /**
       * A lexical rich text editor hook (`@payloadcms/richtext-lexical` `getLexicalHooks`); its
       * work depends on the editor config's features (`editorConfig.features.hooks`, node hooks).
       */
      editorConfig: unknown
      hook: 'afterChange' | 'afterRead' | 'beforeChange' | 'beforeValidate'
      kind: 'lexicalHook'
    }
  | {
      /**
       * Auth collections' own functions (auth/baseFields): `authEmailBeforeChange` the `email`
       * field's `beforeChange` (`value.toLowerCase().trim()` of a truthy value),
       * `authSessionCreatedAtDefault` the `sessions` rows' `createdAt` default (`new Date()`).
       */
      kind: 'authEmailBeforeChange' | 'authSessionCreatedAtDefault'
    }
  | {
      /**
       * The default `beforeDuplicate` of a unique field (`setDefaultBeforeDuplicate`): `unique`
       * appends ` - Copy` to a non-blank string, `localizedUnique` ` - ${req.t('general:copy')}`,
       * `undefined` (unique email, number, point, relationship, select, upload) returns `undefined`.
       */
      kind: 'defaultBeforeDuplicate'
      variant: 'localizedUnique' | 'undefined' | 'unique'
    }
  | {
      /** `slug` field `beforeChange` (`generateSlug`), with the options it closes over. */
      kind: 'slugBeforeChange'
      options: { localized?: boolean; name: string; slugify?: unknown; useAsSlug?: string }
    }
  | {
      /** `slug` field `beforeDuplicate` (`generateSlugBeforeDuplicate`). */
      kind: 'slugBeforeDuplicate'
      options: { name: string }
    }
  | {
      /** Array / block row `id` field (`baseIDField`). */
      kind: 'rowIdBeforeChange' | 'rowIdBeforeDuplicate' | 'rowIdDefaultValue'
    }
  | {
      /** Authorship (`createdBy` / `updatedBy`) hooks. */
      field: 'createdBy' | 'updatedBy'
      kind: 'authorshipBeforeChange' | 'authorshipBeforeDuplicate' | 'authorshipBeforeValidate'
    }
  | {
      /** The lexical editor's `validate` (`richTextValidateHOC`), with its editor config. */
      editorConfig: unknown
      kind: 'lexicalValidate'
    }
  | UploadOwnFunction

/** Payload's own functions of upload collections (uploads/getBaseFields.ts, collections/config/sanitize.ts). */
type UploadOwnFunction =
  | {
      /**
       * An upload collection's `beforeRead` hook (collections/config/sanitize.ts):
       * `withLegacyCloudUploadFileData`.
       */
      kind: 'uploadLegacyFileDataBeforeRead'
    }
  | {
      /**
       * An upload collection's `url` (`path: 'url'`) or `original.url` (`path: 'original.url'`)
       * field `beforeChange` hook (uploads/getBaseFields.ts): `generateFilePathOrURL` with
       * `relative: true`.
       */
      kind: 'uploadURLBeforeChange'
      path: 'original.url' | 'url'
    }
  | {
      /**
       * An upload collection's `url` / `original.url` field `afterRead` hook:
       * `generateFilePathOrURL` with `relative: false`.
       */
      kind: 'uploadURLAfterRead'
      path: 'original.url' | 'url'
    }
  | {
      /**
       * An upload collection's image size `url` field (`variants.<variant>.url`) `afterRead`
       * hook: `generateFilePathOrURL` of the size's filename with `relative: false`.
       */
      kind: 'uploadVariantURLAfterRead'
      variant: string
    }
  | {
      /** An upload collection's `filename` field `validate` (`validateUploadFilename`). */
      kind: 'uploadFilenameValidate'
    }
  | {
      /** An upload collection's `thumbnailURL` field `afterRead` hook. */
      kind: 'uploadThumbnailURLAfterRead'
    }
  | {
      /** The same field's `beforeChange` hook (`relative: true`). */
      kind: 'uploadVariantURLBeforeChange'
      variant: string
    }

/**
 * Functions Payload itself installs in sanitized configs (field hooks and default values), by
 * identity, so the Rust engine can tell them from user code (owner decision 2026-11-24,
 * RUST_PERF_PLAN.md section 0). Default validators are in `defaultFieldValidators`. Internal and
 * additive: nothing reads it on the TS engine.
 */
export const payloadOwnFunctions = new WeakMap<object, PayloadOwnFunction>()

/** Registers `fn` as Payload's own and returns it. */
export const registerPayloadOwnFunction = <T extends object>(
  fn: T,
  description: PayloadOwnFunction,
): T => {
  payloadOwnFunctions.set(fn, description)
  return fn
}
