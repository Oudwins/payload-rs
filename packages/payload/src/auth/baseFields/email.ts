import type { EmailField } from '../../fields/config/types.js'

import { registerPayloadOwnFunction } from '../../fields/config/payloadOwnFunctions.js'
import { email } from '../../fields/validations.js'

export const emailFieldConfig: EmailField = {
  name: 'email',
  type: 'email',
  admin: {
    components: {
      Field: false,
    },
  },
  hooks: {
    beforeChange: [
      registerPayloadOwnFunction(
        ({ value }) => {
          if (value) {
            return value.toLowerCase().trim()
          }
        },
        { kind: 'authEmailBeforeChange' },
      ),
    ],
  },
  label: ({ t }) => t('general:email'),
  required: true,
  unique: true,
  validate: email,
}
