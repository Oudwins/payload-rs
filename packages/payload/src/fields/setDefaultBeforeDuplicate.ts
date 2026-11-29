// @ts-strict-ignore
// default beforeDuplicate hook for required and unique fields
import { registerPayloadOwnFunction } from './config/payloadOwnFunctions.js'
import { type FieldAffectingData, type FieldHook, fieldShouldBeLocalized } from './config/types.js'

const isStringValue = (value: unknown) => typeof value === 'string' && value.trim() !== ''
const unique: FieldHook = registerPayloadOwnFunction(
  ({ value }) => (isStringValue(value) ? `${value} - Copy` : undefined),
  { kind: 'defaultBeforeDuplicate', variant: 'unique' },
)
const localizedUnique: FieldHook = registerPayloadOwnFunction(
  ({ req, value }) =>
    isStringValue(value) ? `${value} - ${req?.t('general:copy') ?? 'Copy'}` : undefined,
  { kind: 'defaultBeforeDuplicate', variant: 'localizedUnique' },
)
const returnsUndefined: FieldHook = registerPayloadOwnFunction(() => undefined, {
  kind: 'defaultBeforeDuplicate',
  variant: 'undefined',
})

export const setDefaultBeforeDuplicate = (
  field: FieldAffectingData,
  parentIsLocalized: boolean,
) => {
  if (
    (('required' in field && field.required) || field.unique) &&
    'hooks' in field &&
    (!field.hooks?.beforeDuplicate ||
      (Array.isArray(field.hooks.beforeDuplicate) && field.hooks.beforeDuplicate.length === 0))
  ) {
    if (field.unique) {
      if (['email', 'number', 'point', 'relationship', 'select', 'upload'].includes(field.type)) {
        field.hooks!.beforeDuplicate = [returnsUndefined]
      } else if (['code', 'json', 'slug', 'text', 'textarea'].includes(field.type)) {
        field.hooks!.beforeDuplicate = fieldShouldBeLocalized({ field, parentIsLocalized })
          ? [localizedUnique]
          : [unique]
      }
    }
  }
}
