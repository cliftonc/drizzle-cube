import { USAGE_EVENT_ATTRIBUTE, USAGE_EVENT_IDENTITY_ATTRIBUTES } from '../../shared/usage-events/catalog.js'
import type { UsageEventInput, UsageEventSource } from '../../shared/usage-events/catalog.js'
import type { SecurityContext } from '../types/core.js'
import type {
  UsageEvent,
  UsageEventFailure,
  UsageEventIdentity,
  UsageEventRequestContext,
  UsageEventSink,
  UsageEventsOptions
} from '../types/usage-events.js'

export const SINK_TIMEOUT_MS = 5_000

export const MAX_IN_FLIGHT_DISPATCHES = 100
export const MAX_UNSETTLED_CALLS_PER_SINK = 100

/** Shared by the separately bundled server and adapters. */
export const usageEventRegistryKey = Symbol.for('drizzle-cube.usage-event-registry')

export function getUsageEventRegistry(compiler: {
  readonly [usageEventRegistryKey]: UsageEventRegistry
}): UsageEventRegistry {
  return compiler[usageEventRegistryKey]
}

function warn(message: string, error?: unknown): void {
  if (error === undefined) console.warn(`[drizzle-cube] ${message}`)
  else console.warn(`[drizzle-cube] ${message}`, error)
}

function isSink(value: unknown): value is UsageEventSink {
  return typeof value === 'object' && value !== null
    && 'name' in value && typeof value.name === 'string' && value.name.length > 0
    && 'handle' in value && typeof value.handle === 'function'
}

function hookOrWarn<T>(name: string, hook: T | undefined): T | undefined {
  if (hook === undefined || typeof hook === 'function') return hook
  warn(`usageEvents.${name} is not a function and was ignored.`)
  return undefined
}

function limitOrDefault(name: string, value: number | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback
  if (Number.isSafeInteger(value) && value > 0 && value <= max) return value
  warn(`usageEvents.${name} must be a positive integer at most ${max}; using ${fallback}.`)
  return fallback
}

function identityId(value: string | number | undefined): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function stamp(event: UsageEventInput, identity: UsageEventIdentity, source: UsageEventSource): UsageEvent {
  const attributes = Object.fromEntries(
    Object.entries(event.attributes).filter(([key]) => !USAGE_EVENT_IDENTITY_ATTRIBUTES.has(key))
  )
  const userId = identityId(identity.userId)
  const tenantId = identityId(identity.tenantId)
  if (userId !== undefined) attributes[USAGE_EVENT_ATTRIBUTE.userId] = userId
  if (tenantId !== undefined) attributes[USAGE_EVENT_ATTRIBUTE.tenantId] = tenantId

  return {
    name: event.name,
    id: event.id,
    timestamp: event.timestamp,
    schemaVersion: event.schemaVersion,
    source,
    attributes,
    identityAttributes: { ...identity.attributes },
    untrustedClientContext: { ...event.clientContext }
  }
}

export class UsageEventRegistry {
  /** True when at least one valid sink is registered. When false, `dispatch` does nothing. */
  readonly enabled: boolean

  private readonly sinks: readonly UsageEventSink[]
  private readonly identify?: UsageEventsOptions['identify']
  private readonly allowRequestHook?: UsageEventsOptions['allowRequest']
  private readonly onError?: UsageEventsOptions['onError']
  private readonly waitUntil?: UsageEventsOptions['waitUntil']
  private readonly sinkTimeoutMs: number
  private readonly maxInFlightDispatches: number
  private readonly maxUnsettledCallsPerSink: number
  private readonly inFlight = new Set<Promise<void>>()
  /**
   * Each sink's calls that have not settled, including calls still running
   * past their timeout. A sink at its limit is skipped until some settle, so a
   * sink that never settles holds back only itself.
   */
  private readonly unsettled = new Map<UsageEventSink, Set<Promise<void>>>()

  constructor(options?: UsageEventsOptions) {
    const candidates: readonly unknown[] = Array.isArray(options?.sinks) ? options.sinks : []
    if (options && !Array.isArray(options.sinks)) warn('usageEvents.sinks is not an array; no sinks were registered.')

    const sinks: UsageEventSink[] = []
    candidates.forEach((candidate, index) => {
      if (isSink(candidate)) sinks.push(candidate)
      else warn(`usageEvents.sinks[${index}] needs a non-empty name and a handle function; it was skipped.`)
    })
    this.sinks = sinks
    this.enabled = this.sinks.length > 0
    this.identify = typeof options?.identify === 'function' ? options.identify : undefined
    if (this.enabled && !this.identify) {
      warn('usageEvents.identify is not a function; events will carry no user or tenant ID.')
    }
    this.allowRequestHook = hookOrWarn('allowRequest', options?.allowRequest)
    this.onError = hookOrWarn('onError', options?.onError)
    this.waitUntil = hookOrWarn('waitUntil', options?.waitUntil)
    this.sinkTimeoutMs = limitOrDefault('sinkTimeoutMs', options?.sinkTimeoutMs, SINK_TIMEOUT_MS, 2_147_483_647)
    this.maxInFlightDispatches = limitOrDefault('maxInFlightDispatches', options?.maxInFlightDispatches, MAX_IN_FLIGHT_DISPATCHES)
    this.maxUnsettledCallsPerSink = limitOrDefault('maxUnsettledCallsPerSink', options?.maxUnsettledCallsPerSink, MAX_UNSETTLED_CALLS_PER_SINK)
  }

  /**
   * Stamps each event with its source and the identity `identify` returns for
   * the security context, then hands the batch to every sink. The returned
   * promise never rejects; failures go to `onError`. Returns null when the
   * compiler or all its sinks are at capacity.
   */
  dispatch(
    events: readonly UsageEventInput[],
    securityContext: SecurityContext,
    source: UsageEventSource,
    waitUntil = this.waitUntil
  ): Promise<void> | null {
    if (!this.enabled || events.length === 0) return Promise.resolve()
    if (this.inFlight.size >= this.maxInFlightDispatches) {
      this.report(
        new Error(`Dropped ${events.length} usage event(s): ${this.maxInFlightDispatches} dispatches are still running.`),
        { stage: 'capacity' }
      )
      return null
    }
    if (this.sinks.every((sink) => this.isSinkAtCapacity(sink))) {
      for (const sink of this.sinks) this.reportSinkCapacity(sink)
      return null
    }

    const run = this.run(events, securityContext, source)
    this.inFlight.add(run)
    void run.then(() => this.inFlight.delete(run))

    if (waitUntil) {
      try {
        waitUntil(run)
      } catch (error) {
        this.report(error, { stage: 'waitUntil' })
      }
    }
    return run
  }

  /** Asks the host's `allowRequest` whether to accept a browser event request; true when the host supplied none. */
  async allowRequest(context: UsageEventRequestContext): Promise<boolean> {
    if (!this.allowRequestHook) return true
    return (await this.allowRequestHook(context)) === true
  }

  /**
   * Resolves once every dispatch in flight has delivered or timed out, for a
   * graceful shutdown. It does not wait for a sink call past its timeout.
   */
  async drain(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all(this.inFlight)
    }
  }

  private async run(
    events: readonly UsageEventInput[],
    securityContext: SecurityContext,
    source: UsageEventSource
  ): Promise<void> {
    let stamped: UsageEvent[]
    try {
      const identity: UsageEventIdentity = this.identify ? this.identify(securityContext) : {}
      stamped = events.map((event) => stamp(event, identity, source))
    } catch (error) {
      this.report(error, { stage: 'identify' })
      return
    }

    await Promise.all(this.sinks.map((sink) => this.deliver(sink, stamped)))
  }

  private async deliver(sink: UsageEventSink, events: readonly UsageEvent[]): Promise<void> {
    if (this.isSinkAtCapacity(sink)) {
      this.reportSinkCapacity(sink)
      return
    }
    const calls = this.unsettled.get(sink) ?? new Set<Promise<void>>()
    // Each sink gets its own copy, taken as the batch is dispatched, so neither
    // another sink nor the caller can change what this sink receives
    let own: readonly UsageEvent[]
    try {
      own = structuredClone(events)
    } catch (error) {
      this.report(error, { stage: 'sink', sinkName: sink.name })
      return
    }
    this.unsettled.set(sink, calls)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`Usage-event sink "${sink.name}" timed out after ${this.sinkTimeoutMs}ms.`)
        controller.abort(error)
        reject(error)
      }, this.sinkTimeoutMs)
    })
    const call = Promise.resolve().then(() => sink.handle(own, { signal: controller.signal }))
    const settled = call.then(() => undefined, () => undefined)
    calls.add(settled)
    void settled.then(() => calls.delete(settled))
    try {
      await Promise.race([call, timeout])
    } catch (error) {
      this.report(error, { stage: 'sink', sinkName: sink.name })
    } finally {
      clearTimeout(timer)
    }
  }

  private isSinkAtCapacity(sink: UsageEventSink): boolean {
    return (this.unsettled.get(sink)?.size ?? 0) >= this.maxUnsettledCallsPerSink
  }

  private reportSinkCapacity(sink: UsageEventSink): void {
    this.report(
      new Error(`Skipped usage-event sink "${sink.name}": ${this.maxUnsettledCallsPerSink} of its calls have not settled.`),
      { stage: 'capacity', sinkName: sink.name }
    )
  }

  private report(error: unknown, failure: UsageEventFailure): void {
    if (!this.onError) {
      warn(`usage-event dispatch failed (${failure.stage === 'sink' ? `sink "${failure.sinkName}"` : failure.stage}):`, error)
      return
    }
    try {
      void Promise.resolve(this.onError(error, failure)).catch((hookError: unknown) => {
        warn('usageEvents.onError rejected:', hookError)
      })
    } catch (hookError) {
      warn('usageEvents.onError threw:', hookError)
    }
  }
}
