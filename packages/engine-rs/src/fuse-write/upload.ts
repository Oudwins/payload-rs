/**
 * The file steps of an upload collection's fused create (FUSED_WRITES.md section 13, "Upload
 * collections"), in upstream's order (collections/operations/create.ts): the file operation scope
 * opens, `sanitizeUploadData` rewrites the data of a call without `overrideAccess`, then
 * `generateFileData` (in JS: sharp, image sizes, the safe file name) gives the data and the files
 * to write. The Rust prepare runs on that data (`prepareCreate` with `isSplit`), and only once it
 * can no longer bail are the files staged (`stageLocalUploadFiles`, exclusive writes, as
 * `runFileCreationPlan` stages them before `payload.db.create`); then the fused statements, the
 * result read and the commit run, and the scope completes.
 *
 * A bail before the staging restores what `generateFileData` changed on `req` (`req.file`,
 * `req.payloadUploadSizes`) so the exact lane starts from the same request; a bail after it also
 * removes the staged files first (upstream never wrote them on that path). An error upstream
 * throws from these steps (a missing file, a refused file type, a staging failure) is thrown
 * after upstream's cleanup (staged files removed, scope aborted).
 */
import {
  collectStoredFiles,
  collectVersionFiles,
  scheduleUnreferencedFileCleanup,
} from '../../../payload/src/uploads/fileVersioning/cleanup.js'
import {
  abortFileOperationScope,
  beginFileOperationScope,
  completeFileOperationScope,
  stageLocalUploadFiles,
} from '../../../payload/src/uploads/fileVersioning/fileOperationManager.js'
import { withLegacyUploadFileData } from '../../../payload/src/uploads/fileVersioning/storedFiles.js'
import { generateFileData } from '../../../payload/src/uploads/generateFileData.js'
import { generateFilePathOrURL } from '../../../payload/src/uploads/generateFilePathOrURL.js'
import {
  getExternalUploadSource,
  getUploadDestination,
  sanitizeUploadData,
} from '../../../payload/src/uploads/sanitizeUploadData.js'
import { isPlainObject } from '../fuse/inert.js'

/* eslint-disable @typescript-eslint/no-explicit-any -- operation args keep upstream's generics */
type Any = any

/** An error upstream's create throws from its file steps (`error`), after upstream's cleanup. */
export class UpstreamError extends Error {
  constructor(readonly error: unknown) {
    super('upload file steps threw')
  }
}

/** What a create of an upload collection works on: its `data` after `sanitizeUploadData`. */
export type UploadCreate = { data: Any }

/**
 * Why an upload create stays on the exact lane, or its data. Fused: one in-memory `req.file`
 * (no temp file, no client upload reference) or none, no temp files in `req.files` (so
 * `unlinkTempFiles` has nothing to remove), no draft save, no remote source
 * (`generateFileData` would fetch one: an external URL without `overrideAccess`, or a create
 * without a file whose data names a file), no provider-verified original.
 */
export const uploadCreateGuard = (args: Any): string | UploadCreate => {
  const { data, req } = args
  if (req.operation === 'validate') {
    return 'upload:validate'
  }
  if (args.draft) {
    return 'upload:draft'
  }
  // `unlinkTempFiles` removes the temp files of `req.files` (a multipart request's files)
  const requestFiles = Object.values(req.files ?? {}).flat()
  if (requestFiles.some((file: Any) => typeof file !== 'object' || file?.tempFilePath)) {
    return 'file:files'
  }
  if (req.context?._payloadVerifiedProviderOriginal !== undefined) {
    return 'upload:provider'
  }
  const file = req.file
  if (file !== undefined) {
    if (
      !isPlainObject(file) ||
      !Buffer.isBuffer(file.data) ||
      file.tempFilePath ||
      file.uploadReference !== undefined
    ) {
      return 'upload:file'
    }
  } else if ('filename' in data || 'url' in data) {
    return 'upload:source'
  }
  if (args.overrideAccess) {
    return { data }
  }
  if (getExternalUploadSource(data)) {
    return 'upload:external'
  }
  let sanitizedData: Any
  try {
    sanitizedData = sanitizeUploadData(data, 'create')
  } catch {
    // a refused filename: the exact lane throws upstream's error
    return 'upload:data'
  }
  const { objectKey, prefix } = getUploadDestination({ data, file })
  return {
    data: {
      ...sanitizedData,
      ...(prefix !== undefined ? { prefix } : {}),
      ...(objectKey !== undefined ? { _objectKey: objectKey } : {}),
    },
  }
}

/** The file data of a create past `uploadCreateGuard`, and how to undo its `req` changes. */
export type UploadFileData = {
  /** Upstream's `abortFileOperationScope` (the operation throws). */
  abort: () => Promise<void>
  data: Any
  files: Any[]
  /** Restores `req.file` / `req.payloadUploadSizes` and aborts the scope (the exact lane runs). */
  restore: () => Promise<void>
}

/**
 * Opens the file operation scope and runs `generateFileData` as upstream's create does; `thrown`:
 * its error (`{ error }`), after upstream's cleanup (the scope aborted).
 */
export const uploadFileData = async (args: Any, { data }: UploadCreate) => {
  const { collection, req } = args
  const hadSizes = 'payloadUploadSizes' in req
  const { file, payloadUploadSizes } = req
  beginFileOperationScope({ req })
  const abort = () => abortFileOperationScope({ req })
  const restore = () => {
    req.file = file
    if (hadSizes) {
      req.payloadUploadSizes = payloadUploadSizes
    } else {
      delete req.payloadUploadSizes
    }
    return abort()
  }
  try {
    const generated = await generateFileData({
      collection,
      config: req.payload.config,
      data,
      draft: false,
      externalUploadSource: undefined,
      isDuplicating: false,
      operation: 'create',
      originalDoc: {},
      overwriteExistingFiles: args.overwriteExistingFiles ?? false,
      req,
      throwOnMissingFile: collection.config.upload.filesRequiredOnCreate !== false,
    })
    const fileData: UploadFileData = {
      abort,
      data: generated.data,
      files: generated.files,
      restore,
    }
    return fileData
  } catch (error) {
    await abort()
    return { thrown: { error } }
  }
}

/** A staged file: its path and the object `stageLocalUploadFiles` tracked for its removal. */
type Staged = { key: string; remove: () => Promise<void> }

/**
 * Stages the files of a prepared create as upstream does before `payload.db.create`:
 * `runFileCreationPlan`'s `stageLocalUploadFiles` when the collection stores files locally and the
 * document keeps an original, nothing without local storage. `thrown`: a staging error, after
 * upstream's compensation (the files staged so far removed, the scope aborted). `undefined`:
 * upstream would write them another way (`uploadFiles`), the caller restores and runs the exact
 * lane.
 */
export const stageUploadFiles = async (args: Any, { data, files }: UploadFileData) => {
  const upload = args.collection.config.upload
  if (upload.disableLocalStorage || files.length === 0) {
    return { staged: [] }
  }
  if (!data.original) {
    return undefined
  }
  const staged: Staged[] = []
  try {
    await stageLocalUploadFiles({
      files,
      staticDir: upload.staticDir,
      trackStagedObject: (object) => {
        staged.push(object)
      },
    })
    return { staged }
  } catch (error) {
    await removeStaged(args.req, staged)
    await abortFileOperationScope({ req: args.req })
    return { thrown: { error } }
  }
}

/** Removes staged files, last first (`fileOperationManager`'s `compensate`). */
export const removeStaged = async (req: Any, staged: Staged[]) => {
  for (const object of [...staged].reverse()) {
    try {
      await object.remove()
    } catch (err) {
      req.payload.logger.error({ err, msg: `Failed to remove staged upload file ${object.key}` })
    }
  }
}

/** Upstream's `completeFileOperationScope` after the commit. */
export const completeUploadScope = (req: Any) => completeFileOperationScope({ req })

/**
 * Why an upload collection's deleteByID stays on the exact lane, if it does: a request already
 * marking managed deletes (`_payloadManagedDeletedUploads`, whose entries upstream adds and
 * removes around the delete) or a validation request.
 */
export const uploadDeleteGuard = (args: Any) => {
  const { req } = args
  if ('_payloadManagedDeletedUploads' in req.context) {
    return 'upload:delete:managed'
  }
  if (req.operation === 'validate') {
    return 'upload:validate'
  }
  return undefined
}

const uploadURLSentinel = 'payloadUploadSentinel'

/**
 * What the fused deleteByID needs to collect the stored files (`uf`, crates/payload-fuse-write
 * `upload`): a stored file's relative URL around its encoded filename (`generateFilePathOrURL`,
 * `relative: true`), whether `withLegacyUploadFileData` gives a legacy file its original and
 * whether the collection has versions (whose files count too); `undefined` when the URL is not of
 * that form.
 */
export const storedFilesRequest = (collectionConfig: Any, config: Any) => {
  const url = generateFilePathOrURL({
    collectionSlug: collectionConfig.slug,
    config,
    filename: uploadURLSentinel,
    relative: true,
    urlOrPath: undefined,
  })
  const parts = typeof url === 'string' ? url.split(uploadURLSentinel) : []
  if (parts.length !== 2) {
    return undefined
  }
  const probed = withLegacyUploadFileData({
    collection: collectionConfig,
    config,
    doc: { filename: uploadURLSentinel, filesize: 0, mimeType: '', url },
  })
  return { l: Boolean(probed.original), u: parts, v: Boolean(collectionConfig.versions) }
}

/**
 * After a fused deleteByID of an upload collection committed: upstream's
 * `scheduleUnreferencedFileCleanup` of the deleted document's stored files (`candidates`, the
 * native `collectStoredFiles`) inside the file operation scope, whose completion runs the deferred
 * cleanup (the files nothing references any more are removed), with the delete marked in
 * `req.context._payloadManagedDeletedUploads` meanwhile, as upstream marks it.
 */
export const cleanUpDeletedFiles = async (args: Any, candidates: Any[]) => {
  const { id, collection, req } = args
  const collectionConfig = collection.config
  beginFileOperationScope({ req })
  let managedDeleteIdentity: string | undefined
  try {
    if (candidates.length) {
      managedDeleteIdentity = JSON.stringify([collectionConfig.slug, String(id)])
      const managedDeletedUploads = (req.context._payloadManagedDeletedUploads ??=
        new Set()) as Set<string>
      managedDeletedUploads.add(managedDeleteIdentity)
    }
    await scheduleUnreferencedFileCleanup({ candidates, collection: collectionConfig, req })
    await completeFileOperationScope({ req })
  } catch (error) {
    await abortFileOperationScope({ req })
    throw error
  } finally {
    if (managedDeleteIdentity) {
      const managedDeletedUploads = req.context?._payloadManagedDeletedUploads as
        | Set<string>
        | undefined
      managedDeletedUploads?.delete(managedDeleteIdentity)
      if (managedDeletedUploads?.size === 0) {
        delete req.context._payloadManagedDeletedUploads
      }
    }
  }
}

/**
 * The write lane-shadow's reference for the native stored files: upstream's `collectStoredFiles`
 * of the stored document and `collectVersionFiles` of its versions (`threw`: upstream throws, the
 * fused lane must bail).
 */
export const expectedStoredFiles = async (args: Any) => {
  const { id, collection, req } = args
  const doc = await req.payload.db.findOne({
    collection: collection.config.slug,
    where: { id: { equals: id } },
  })
  if (!doc) {
    return { files: undefined }
  }
  try {
    return {
      files: [
        ...(await collectStoredFiles({ collection: collection.config, doc, req })),
        ...(collection.config.versions
          ? await collectVersionFiles({ collection: collection.config, parentID: id, req })
          : []),
      ],
    }
  } catch {
    return { threw: true }
  }
}
