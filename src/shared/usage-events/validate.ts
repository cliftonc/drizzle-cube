import {
  USAGE_EVENT_IDENTITY_ATTRIBUTES,
  USAGE_EVENT_LIMITS,
  isUsageEventName,
  usageEventSchemas,
  type UsageEventAttributeSpec,
  type UsageEventAttributeValue,
  type UsageEventInput,
  type ValidatedUsageEvent
} from './catalog.js'

export type UsageEventValidationResult =
  | { readonly ok: true; readonly event: ValidatedUsageEvent }
  | { readonly ok: false; readonly error: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The form `Date.prototype.toISOString` produces. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const TOKEN = /^[^\s\p{C}]+$/u
const MEMBER = /^[^\s\p{C}.]+\.[^\s\p{C}.]+$/u
const CONTROL_CHARACTER = /\p{Cc}/u

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isUsageEventToken(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= USAGE_EVENT_LIMITS.maxAttributeLength
    && TOKEN.test(value)
}

function matchesSpec(value: unknown, spec: UsageEventAttributeSpec): value is UsageEventAttributeValue {
  switch (spec.kind) {
    case 'token':
      return isUsageEventToken(value)
    case 'member':
      return isUsageEventToken(value) && MEMBER.test(value)
    case 'count':
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    case 'tokenList':
      return Array.isArray(value)
        && value.length <= USAGE_EVENT_LIMITS.maxListItems
        && value.every(isUsageEventToken)
    case 'enum':
      return typeof value === 'string' && spec.values.includes(value)
  }
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

function parseAttributes(
  value: unknown,
  eventLabel: string,
  schema: Readonly<Record<string, UsageEventAttributeSpec>>
): Parsed<Record<string, UsageEventAttributeValue>> {
  if (!isRecord(value)) return { ok: false, error: `${eventLabel}: attributes must be an object` }

  const attributes: [string, UsageEventAttributeValue][] = []
  for (const [key, attribute] of Object.entries(value)) {
    if (USAGE_EVENT_IDENTITY_ATTRIBUTES.has(key)) continue
    const spec = Object.hasOwn(schema, key) ? schema[key] : undefined
    if (!spec) return { ok: false, error: `${eventLabel}: unknown attribute "${key}"` }
    if (!matchesSpec(attribute, spec)) {
      return { ok: false, error: `${eventLabel}: attribute "${key}" must be a ${spec.kind} within the catalog bounds` }
    }
    attributes.push([key, attribute])
  }

  for (const [key, spec] of Object.entries(schema)) {
    if (spec.required && !Object.hasOwn(value, key)) {
      return { ok: false, error: `${eventLabel}: missing attribute "${key}"` }
    }
  }
  return { ok: true, value: Object.fromEntries(attributes) }
}

export function parseClientContextEntry(key: string, entry: unknown): Parsed<string> {
  if (CONTROL_CHARACTER.test(key) ||
      (typeof entry === 'string' && CONTROL_CHARACTER.test(entry))) {
    return { ok: false, error: 'clientContext keys and values cannot contain control characters' }
  }
  if (key.length === 0 || key.length > USAGE_EVENT_LIMITS.maxClientContextKeyLength) {
    return { ok: false, error: `clientContext key "${key.slice(0, USAGE_EVENT_LIMITS.maxClientContextKeyLength)}" is empty or too long` }
  }
  if (typeof entry !== 'string' || entry.length > USAGE_EVENT_LIMITS.maxClientContextValueLength) {
    return { ok: false, error: `clientContext "${key}" must be a string of at most ${USAGE_EVENT_LIMITS.maxClientContextValueLength} characters` }
  }
  return { ok: true, value: entry }
}

function parseClientContext(value: unknown): Parsed<Record<string, string>> {
  if (!isRecord(value)) return { ok: false, error: 'clientContext must be an object of strings' }

  const entries = Object.entries(value)
  if (entries.length > USAGE_EVENT_LIMITS.maxClientContextEntries) {
    return { ok: false, error: `clientContext has more than ${USAGE_EVENT_LIMITS.maxClientContextEntries} entries` }
  }

  const context: [string, string][] = []
  for (const [key, entry] of entries) {
    const result = parseClientContextEntry(key, entry)
    if (!result.ok) return result
    context.push([key, result.value])
  }
  return { ok: true, value: Object.fromEntries(context) }
}

export function validateUsageEvent(value: unknown): UsageEventValidationResult {
  if (!isRecord(value)) return { ok: false, error: 'event must be an object' }

  const { name, schemaVersion, id, timestamp } = value
  if (typeof name !== 'string') return { ok: false, error: 'event name must be a string' }
  if (!isUsageEventName(name)) return { ok: false, error: `unknown event name "${name}"` }

  const schemas = usageEventSchemas(name)
  if (typeof schemaVersion !== 'number' || !Object.hasOwn(schemas, schemaVersion)) {
    return { ok: false, error: `event "${name}" has no schema version ${String(schemaVersion)}` }
  }
  const schema = schemas[schemaVersion]

  const eventLabel = `${name}@${schemaVersion}`
  if (typeof id !== 'string' || !UUID.test(id)) {
    return { ok: false, error: `${eventLabel}: id must be a UUID` }
  }
  if (typeof timestamp !== 'string' || !ISO_INSTANT.test(timestamp) || Number.isNaN(Date.parse(timestamp))) {
    return { ok: false, error: `${eventLabel}: timestamp must be an ISO 8601 UTC instant` }
  }

  const attributes = parseAttributes(value.attributes, eventLabel, schema)
  if (!attributes.ok) return attributes

  const event: UsageEventInput = { name, id, timestamp, schemaVersion, attributes: attributes.value }
  if (value.clientContext !== undefined) {
    const clientContext = parseClientContext(value.clientContext)
    if (!clientContext.ok) return { ok: false, error: `${eventLabel}: ${clientContext.error}` }
    event.clientContext = clientContext.value
  }
  // parseAttributes checked this exact name/version pair. TypeScript loses
  // that relationship when looking up the schema by two dynamic keys.
  return { ok: true, event: event as ValidatedUsageEvent }
}
