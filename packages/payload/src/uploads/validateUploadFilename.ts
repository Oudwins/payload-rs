import path from 'path'

import type { Validate } from '../fields/config/types.js'

import { registerPayloadOwnFunction } from '../fields/config/payloadOwnFunctions.js'

export const validateUploadFilename: Validate = registerPayloadOwnFunction(
  (value: null | string | undefined) => {
    if (!value) {
      return true
    }

    const normalizedFilename = value.replaceAll('\\', '/')

    if (
      path.posix.isAbsolute(normalizedFilename) ||
      path.win32.isAbsolute(value) ||
      normalizedFilename.split('/').includes('..')
    ) {
      return 'Invalid filename'
    }

    return true
  },
  { kind: 'uploadFilenameValidate' },
)
