/**
 * The usage-event catalog: every event drizzle-cube emits, the schema versions
 * the server accepts for each, and the attributes each version allows.
 *
 * The browser components and the server both import this file, so the event
 * the dashboard builds and the event the endpoint accepts are defined once.
 *
 * Attribute names follow OpenTelemetry semantic conventions where one exists
 * (`user.id`, `session.id`) and carry the `drizzle_cube.` prefix otherwise.
 * Attributes hold only identifiers, enum values, counts and cube member names:
 * never titles, labels, query text, filter values or result rows.
 *
 * Versioning: changing an event's meaning or attributes adds a schema version.
 * Keep every version that has shipped, so a tab still running an older build
 * keeps working after a release.
 */

/** Attribute keys used by the catalog and stamped by the server. */
export const USAGE_EVENT_ATTRIBUTE = {
  /** The person behind the request. Set by the server from the host's `identify`, never by the browser. */
  userId: 'user.id',
  /** The tenant behind the request. Set by the server from the host's `identify`, never by the browser. */
  tenantId: 'drizzle_cube.tenant.id',
  /** Conventional client-context key for the host's analytics session ID. */
  sessionId: 'session.id',
  dashboardId: 'drizzle_cube.dashboard.id',
  visitId: 'drizzle_cube.visit.id',
  entryType: 'drizzle_cube.entry_type',
  filterMember: 'drizzle_cube.filter.member',
  filterOperator: 'drizzle_cube.filter.operator',
  filterValueCount: 'drizzle_cube.filter.value_count',
  filterRangeDays: 'drizzle_cube.filter.range_days',
  filterPortletIds: 'drizzle_cube.filter.portlet_ids',
  portletId: 'drizzle_cube.portlet.id',
  exportFormat: 'drizzle_cube.export.format',
  exportRowCount: 'drizzle_cube.export.row_count'
} as const

/** Identity the server stamps from the security context. Sent by a browser, it is dropped rather than refused. */
export const USAGE_EVENT_IDENTITY_ATTRIBUTES: ReadonlySet<string> = new Set([USAGE_EVENT_ATTRIBUTE.userId, USAGE_EVENT_ATTRIBUTE.tenantId])

const DASHBOARD_ENTRY_TYPES = ['automatic', 'navigated'] as const
/**
 * How the viewer reached a dashboard: `automatic` when the app chose it for
 * them, such as a redirect to the last-viewed dashboard; `navigated` otherwise.
 */
export type DashboardEntryType = typeof DASHBOARD_ENTRY_TYPES[number]

/** Where an event was captured. The server stamps it; the browser never sends it. */
export type UsageEventSource = 'browser' | 'server'

/** Bounds shared by the event endpoint, which enforces them, and the browser emitter, which stays inside them. */
export const USAGE_EVENT_LIMITS = {
  /** Largest request body the event endpoint reads, in bytes. */
  maxBatchBytes: 64 * 1024,
  /** Most events in one request. */
  maxEventsPerBatch: 50,
  /** Longest string attribute value, in characters. */
  maxAttributeLength: 128,
  /** Most items in a list attribute. */
  maxListItems: 100,
  /** Most client-context entries on one event. */
  maxClientContextEntries: 8,
  /** Longest client-context key, in characters. */
  maxClientContextKeyLength: 64,
  /** Longest client-context value, in characters. */
  maxClientContextValueLength: 256
} as const

/** A request body's size in bytes once serialized as JSON, the size `maxBatchBytes` bounds. */
export function usageEventBodyBytes(body: unknown): number {
  return new TextEncoder().encode(JSON.stringify(body)).length
}

/**
 * What an attribute may hold.
 * - `token`: an identifier or code, such as a dashboard ID or a filter operator. No whitespace.
 * - `member`: a cube member name, `Cube.member`.
 * - `count`: a non-negative integer.
 * - `tokenList`: a list of tokens.
 * - `enum`: one of a fixed set of values.
 */
export type UsageEventAttributeSpec =
  | { readonly kind: 'token' | 'member' | 'count' | 'tokenList'; readonly required: boolean }
  | { readonly kind: 'enum'; readonly values: readonly string[]; readonly required: boolean }

/** The attributes one schema version of an event allows, keyed by attribute name. */
export type UsageEventSchema = Readonly<Record<string, UsageEventAttributeSpec>>

const A = USAGE_EVENT_ATTRIBUTE

/** Every event, keyed by name, then by every schema version that has shipped. */
const USAGE_EVENT_CATALOG = {
  /** A dashboard visit showed at least one usable result while the page was in the foreground. */
  'dashboard.view': {
    1: {
      [A.dashboardId]: { kind: 'token', required: true },
      [A.visitId]: { kind: 'token', required: true },
      [A.entryType]: { kind: 'enum', values: DASHBOARD_ENTRY_TYPES, required: true }
    }
  },
  /**
   * A viewer applied, changed or removed a dashboard filter in view mode.
   * Carries no filter values. The member is absent for the dashboard-wide
   * date filter, which narrows each portlet through its own date field.
   */
  'dashboard.filter_change': {
    1: {
      [A.dashboardId]: { kind: 'token', required: true },
      [A.visitId]: { kind: 'token', required: true },
      [A.filterMember]: { kind: 'member', required: false },
      [A.filterOperator]: { kind: 'token', required: true },
      [A.filterValueCount]: { kind: 'count', required: true },
      [A.filterRangeDays]: { kind: 'count', required: false },
      [A.filterPortletIds]: { kind: 'tokenList', required: true }
    }
  },
  /** A portlet's data was exported. */
  'portlet.export': {
    1: {
      [A.dashboardId]: { kind: 'token', required: true },
      [A.visitId]: { kind: 'token', required: true },
      [A.portletId]: { kind: 'token', required: true },
      [A.exportFormat]: { kind: 'token', required: true },
      [A.exportRowCount]: { kind: 'count', required: true }
    }
  }
} as const satisfies Record<string, Readonly<Record<number, UsageEventSchema>>>

type Catalog = typeof USAGE_EVENT_CATALOG
export type UsageEventName = keyof Catalog

type AttributeValue<Spec> =
  Spec extends { kind: 'enum'; values: readonly (infer V)[] } ? V :
  Spec extends { kind: 'count' } ? number :
  Spec extends { kind: 'tokenList' } ? readonly string[] :
  Spec extends { kind: 'token' | 'member' } ? string : never

type Attributes<Schema> = {
  readonly [Key in keyof Schema as Schema[Key] extends { required: true } ? Key : never]: AttributeValue<Schema[Key]>
} & {
  readonly [Key in keyof Schema as Schema[Key] extends { required: false } ? Key : never]?: AttributeValue<Schema[Key]>
}

/** Keep each name, schema version and set of validated attributes together. */
export type CatalogEvent = {
  [Name in UsageEventName]: {
    [Version in keyof Catalog[Name]]: {
      name: Name
      schemaVersion: Version
      attributes: Attributes<Catalog[Name][Version]>
    }
  }[keyof Catalog[Name]]
}[UsageEventName]

export type UsageEventAttributeValue = string | number | readonly string[]

/** An event as captured, before the server stamps its source and identity. */
export interface UsageEventInput {
  name: UsageEventName
  /** A UUID. Sinks use it as the deduplication key. */
  id: string
  /** When the event happened, as an ISO 8601 UTC instant. */
  timestamp: string
  schemaVersion: number
  attributes: Readonly<Record<string, UsageEventAttributeValue>>
  /** Context the host's client supplied, such as an analytics session ID. Untrusted. */
  clientContext?: Readonly<Record<string, string>>
}

export type ValidatedUsageEvent = CatalogEvent & Pick<UsageEventInput, 'id' | 'timestamp' | 'clientContext'>

export function isUsageEventName(value: string): value is UsageEventName {
  return Object.hasOwn(USAGE_EVENT_CATALOG, value)
}

/** The schemas of every shipped version of an event, keyed by version. */
export function usageEventSchemas(name: UsageEventName): Readonly<Record<number, UsageEventSchema>> {
  return USAGE_EVENT_CATALOG[name]
}

/** Every event name with the schema versions the server accepts, as `/meta` reports them. */
export function supportedUsageEventVersions(): Record<string, number[]> {
  return Object.fromEntries(
    Object.entries(USAGE_EVENT_CATALOG).map(([name, versions]) => [
      name,
      Object.keys(versions).map(Number)
    ])
  )
}
