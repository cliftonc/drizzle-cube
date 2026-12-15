import type { SecurityContext } from './core.js'
import type {
  CatalogEvent,
  USAGE_EVENT_ATTRIBUTE,
  UsageEventInput,
  UsageEventSource
} from '../../shared/usage-events/catalog.js'

export type {
  DashboardEntryType,
  UsageEventAttributeValue,
  UsageEventInput,
  UsageEventName,
  UsageEventSource
} from '../../shared/usage-events/catalog.js'

/** A scalar the host's `identify` may attach to every event of a request. */
export type UsageEventIdentityValue = string | number | boolean

/** Who is behind a request, as the host's `identify` reports it. */
export interface UsageEventIdentity {
  /** Becomes the event's `user.id`. An event without one is not attributed to a person. */
  userId?: string | number
  /** Becomes the event's `drizzle_cube.tenant.id`. */
  tenantId?: string | number
  /** A few scalar values for sinks, such as the user's role. */
  attributes?: Readonly<Record<string, UsageEventIdentityValue>>
}

/** An event as a sink receives it: validated, with its source and identity stamped by the server. */
export type UsageEvent = CatalogEvent & Pick<UsageEventInput, 'id' | 'timestamp'> & {
  /** Where the event was captured. */
  source: UsageEventSource
  /**
   * The catalog attributes, plus `user.id` and `drizzle_cube.tenant.id` from
   * the host's `identify`. Identity in the captured event is always replaced.
   */
  attributes: {
    readonly [USAGE_EVENT_ATTRIBUTE.userId]?: string
    readonly [USAGE_EVENT_ATTRIBUTE.tenantId]?: string
  }
  /** The scalar attributes the host's `identify` returned. */
  identityAttributes: Readonly<Record<string, UsageEventIdentityValue>>
  /**
   * Context the browser sent from the host's client hook, such as an analytics
   * session ID. The server does not verify it: never let it set identity or
   * person properties.
   */
  untrustedClientContext: Readonly<Record<string, string>>
}

/** What a sink receives with each batch besides the events. */
export interface UsageEventSinkContext {
  /**
   * Aborted when the call times out. Pass it to `fetch` or your analytics
   * client so a hung call stops instead of holding resources.
   */
  signal: AbortSignal
}

/** A destination for usage events, such as an analytics client. */
export interface UsageEventSink {
  /** Names the sink in error reports. */
  name: string
  /**
   * Receives each dispatched batch, under a timeout. On Hono and Next.js its
   * synchronous part runs before the response goes out, so keep that part
   * quick. A throw or rejection goes to `onError` and
   * never reaches other sinks or the request. Each call counts against this
   * sink's own limit until it settles, even after its timeout.
   */
  handle(events: readonly UsageEvent[], context: UsageEventSinkContext): void | Promise<void>
}

/** Which step of a dispatch failed, as reported to `onError`. */
export type UsageEventFailure =
  /** The host's `identify` threw. The batch was not delivered to any sink. */
  | { stage: 'identify' }
  /** A sink threw, rejected or timed out. Other sinks were unaffected. */
  | { stage: 'sink'; sinkName: string }
  /**
   * Without `sinkName`: too many dispatches were already in flight, so this
   * batch was dropped for every sink. With `sinkName`: too many of that sink's
   * calls had not settled, so that sink was skipped for this batch and the
   * other sinks still received it.
   */
  | { stage: 'capacity'; sinkName?: string }
  /** The host's `waitUntil` threw. The dispatch itself still ran. */
  | { stage: 'waitUntil' }

/** What the host's `allowRequest` sees of a browser event request. */
export interface UsageEventRequestContext {
  /** The request's security context, as the adapter's `extractSecurityContext` returned it. */
  securityContext: SecurityContext
  /** Reads a request header by case-insensitive name, such as the client address a proxy forwards. */
  getHeader(name: string): string | undefined
}

/** The `usageEvents` option of {@link SemanticLayerCompiler}. */
export interface UsageEventsOptions {
  /**
   * Where events go. Each admitted batch goes to the sinks with capacity.
   * With no sinks, drizzle-cube emits nothing and serves no event traffic.
   */
  sinks: readonly UsageEventSink[]
  /**
   * Maps a request's security context to the person and tenant behind it.
   * Identity comes only from here, never from the browser payload.
   */
  identify: (securityContext: SecurityContext) => UsageEventIdentity
  /**
   * The host's rate limit for browser event requests. The event endpoint calls
   * it once a batch passes validation; any answer but `true` refuses the
   * request with 429 and drops the batch. drizzle-cube keeps no rate-limit
   * state of its own, so without it any valid batch can use shared capacity.
   */
  allowRequest?: (context: UsageEventRequestContext) => boolean | Promise<boolean>
  /** Milliseconds before a sink call is aborted. Defaults to 5,000. */
  sinkTimeoutMs?: number
  /** Maximum concurrent dispatches across this compiler. Defaults to 100. */
  maxInFlightDispatches?: number
  /** Maximum unsettled calls per sink, including timed-out calls. Defaults to 100. */
  maxUnsettledCallsPerSink?: number
  /**
   * Receives every dispatch failure: a throwing `identify`, a sink that throws,
   * rejects or times out, a batch dropped at capacity, or a throwing
   * `waitUntil`. Without it, failures are logged with `console.warn`. It may
   * return a promise; a rejection is logged, never thrown.
   */
  onError?: (error: unknown, failure: UsageEventFailure) => void | Promise<void>
  /**
   * Receives each dispatch's promise, for serverless platforms that stop work
   * once a response is sent, such as Vercel's `waitUntil`. A request-bound
   * hook supplied by the adapter takes precedence.
   */
  waitUntil?: (promise: Promise<void>) => void
}

/** Usage-event status and shutdown controls on a compiler. */
export interface UsageEventsLifecycle {
  readonly enabled: boolean
  /** Wait for in-flight dispatches to deliver or time out before shutdown. */
  drain(): Promise<void>
}
