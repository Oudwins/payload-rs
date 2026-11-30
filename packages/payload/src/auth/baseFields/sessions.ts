import type { ArrayField } from '../../fields/config/types.js'

import { registerPayloadOwnFunction } from '../../fields/config/payloadOwnFunctions.js'

export const sessionsFieldConfig: ArrayField = {
  name: 'sessions',
  type: 'array',
  access: {
    read: ({ doc, req: { user } }) => {
      return user?.id === doc?.id
    },
    update: () => false,
  },
  admin: {
    disabled: true,
  },
  fields: [
    {
      name: 'id',
      type: 'text',
      required: true,
    },
    {
      name: 'createdAt',
      type: 'date',
      defaultValue: registerPayloadOwnFunction(() => new Date(), {
        kind: 'authSessionCreatedAtDefault',
      }),
    },
    {
      name: 'expiresAt',
      type: 'date',
      required: true,
    },
  ],
}
