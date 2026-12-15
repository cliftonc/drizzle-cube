/**
 * UsageEventsProvider - the browser side of drizzle-cube's usage events.
 *
 * Components report events through `useUsageEvents().emit(name, attributes)`.
 * The provider adds each event's ID, timestamp, schema version and the host's
 * client context, and sends it to the server's `POST /events`, which hands it
 * to the host's sinks.
 *
 * It sends only when `/meta` carries a `usageEvents` field, which the server
 * adds only when it has a sink, so a host without a sink sees no request.
 * Events captured before `/meta` loads are held and go out as one batch once it
 * reports a sink. After that each event goes out at once, so no event waits for
 * the page to unload. Each event is sent through the client in effect when it
 * happened, so an event captured before a token or workspace change keeps the
 * credentials it was captured under.
 *
 * It never logs: a failed request follows the response policy in `deliver`,
 * and an event that can't be sent is dropped.
 */

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CubeQueryError, type CubeClient } from '../client/CubeClient.js'
import { CUBE_META_QUERY_KEY } from '../hooks/queries/useCubeMetaQuery.js'
import {
  USAGE_EVENT_LIMITS,
  usageEventBodyBytes,
  usageEventSchemas,
  type UsageEventInput,
  type UsageEventName
} from '../../shared/usage-events/catalog.js'
import { hasUsageEventControlCharacter, validateUsageEvent } from '../../shared/usage-events/validate.js'
import { randomUuid } from '../usage-events/randomUuid.js'
import type { CubeMeta, UsageEventPayload, UsageEventsClientOptions } from '../types.js'
import { useCubeApi } from './CubeApiProvider.js'
import { useCubeMeta } from './CubeMetaContext.js'

/** An event's attributes, keyed by the catalog's attribute names. */
export type UsageEventAttributes = UsageEventPayload['attributes']

/** How components report usage events. */
export interface UsageEventEmitter {
  /**
   * Report one usage event. The emitter adds the event's ID, timestamp, schema
   * version and the host's client context, and keeps the credentials in effect
   * now. An event the catalog would refuse is dropped. Never throws.
   */
  emit(name: UsageEventName, attributes: UsageEventAttributes): void
  /**
   * Returns a sender that keeps the credentials in effect now, for an event
   * that goes out after the viewer acted, such as a filter change that waits
   * to settle or an export whose file is still being written. The event's ID,
   * timestamp and client context are taken when it is sent.
   */
  bind(): UsageEventSend
}

/** Sends one usage event with the credentials its sender was bound to. */
export type UsageEventSend = (name: UsageEventName, attributes: UsageEventAttributes) => void

// Outside a UsageEventsProvider, events go nowhere.
const UsageEventsContext = createContext<UsageEventEmitter>({ emit: () => {}, bind: () => () => {} })

export function useUsageEvents(): UsageEventEmitter {
  return useContext(UsageEventsContext)
}

/** Event names with the schema versions of each that the server accepts. */
type SupportedEvents = ReadonlyMap<string, ReadonlySet<number>>

interface CapturedEvent {
  /** The client in effect when the event happened. It holds the API URL, headers and token. */
  client: CubeClient
  event: UsageEventInput
}

type EmitterState =
  // `/meta` hasn't loaded: events wait, up to one batch of them.
  | { kind: 'waiting'; held: readonly CapturedEvent[] }
  // `/meta` reports a sink: events go out at once.
  | { kind: 'sending'; supported: SupportedEvents }
  // `/meta` reports no sink.
  | { kind: 'inert' }
  // The server answered 404, so it has no sink after all: off for the rest of the session.
  | { kind: 'off' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads `/meta`'s usage-event field. `null` means the server has no sink. */
function parseSupportedEvents(field: unknown): SupportedEvents | null {
  if (!isRecord(field) || !isRecord(field.events)) return null
  return new Map(Object.entries(field.events).map(([name, versions]) => [
    name,
    new Set(Array.isArray(versions) ? versions.filter((version: unknown) => typeof version === 'number') : [])
  ]))
}

function isSupported(supported: SupportedEvents, event: UsageEventInput): boolean {
  return supported.get(event.name)?.has(event.schemaVersion) ?? false
}

/** Whether the events fit in one request the event endpoint accepts. */
function fitsOneBatch(held: readonly CapturedEvent[]): boolean {
  if (held.length > USAGE_EVENT_LIMITS.maxEventsPerBatch) return false
  return usageEventBodyBytes({ events: held.map(({ event }) => event) }) <= USAGE_EVENT_LIMITS.maxBatchBytes
}

/** One batch per set of credentials, each in capture order. */
function batchesByCredentials(held: readonly CapturedEvent[]): { client: CubeClient; events: UsageEventInput[] }[] {
  const batches: { client: CubeClient; events: UsageEventInput[] }[] = []
  for (const { client, event } of held) {
    const batch = batches.find(candidate => candidate.client.hasSameCredentials(client))
    if (batch) batch.events.push(event)
    else batches.push({ client, events: [event] })
  }
  return batches
}

/** The host's client context for one event, kept within the endpoint's bounds, or undefined when none is left. */
function readClientContext(getClientContext: UsageEventsClientOptions['getClientContext']): Record<string, string> | undefined {
  try {
    const context: unknown = getClientContext?.()
    if (!isRecord(context)) return undefined

    const entries = Object.entries(context)
      .filter((entry): entry is [string, string] => {
        const [key, value] = entry
        return key.length > 0
          && key.length <= USAGE_EVENT_LIMITS.maxClientContextKeyLength
          && !hasUsageEventControlCharacter(key)
          && typeof value === 'string'
          && value.length > 0
          && value.length <= USAGE_EVENT_LIMITS.maxClientContextValueLength
          && !hasUsageEventControlCharacter(value)
      })
      .slice(0, USAGE_EVENT_LIMITS.maxClientContextEntries)
    return entries.length > 0 ? Object.fromEntries(entries) : undefined
  } catch {
    // A failing host hook, or a context that throws when read, costs the event its context, not the event.
    return undefined
  }
}

function latestSchemaVersion(name: UsageEventName): number {
  return Math.max(...Object.keys(usageEventSchemas(name)).map(Number))
}

/** The event as the endpoint expects it, or null when the catalog would refuse it. */
function captureEvent(
  name: UsageEventName,
  attributes: UsageEventAttributes,
  getClientContext: UsageEventsClientOptions['getClientContext']
): UsageEventInput | null {
  const clientContext = readClientContext(getClientContext)
  const result = validateUsageEvent({
    name,
    id: randomUuid(),
    timestamp: new Date().toISOString(),
    schemaVersion: latestSchemaVersion(name),
    attributes,
    ...(clientContext && { clientContext })
  })
  return result.ok ? result.event : null
}

class UsageEventQueue {
  private state: EmitterState = { kind: 'waiting', held: [] }

  get awaitingMetadata(): boolean {
    return this.state.kind === 'waiting'
  }

  /** Whether an event captured now could still be sent. */
  get accepting(): boolean {
    return this.state.kind === 'waiting' || this.state.kind === 'sending'
  }

  /** Applies what `/meta` says: `undefined` while it hasn't loaded, `null` when it reports no sink. */
  setSupportedEvents(supported: SupportedEvents | null | undefined): void {
    const previous = this.state
    if (previous.kind === 'off') return
    if (supported === undefined) {
      if (previous.kind !== 'waiting') this.state = { kind: 'waiting', held: [] }
      return
    }
    if (supported === null) {
      this.state = { kind: 'inert' }
      return
    }

    this.state = { kind: 'sending', supported }
    if (previous.kind !== 'waiting') return
    const held = previous.held.filter(({ event }) => isSupported(supported, event))
    for (const batch of batchesByCredentials(held)) {
      void this.deliver(batch.client, batch.events)
    }
  }

  capture(captured: CapturedEvent): void {
    const { state } = this
    if (state.kind === 'waiting') {
      // Held events stay within one request's bounds, so the request for each set of
      // credentials fits too; an event that would overflow them is dropped.
      const held = [...state.held, captured]
      if (fitsOneBatch(held)) this.state = { kind: 'waiting', held }
    } else if (state.kind === 'sending' && isSupported(state.supported, captured.event)) {
      void this.deliver(captured.client, [captured.event])
    }
  }

  /**
   * Sends one batch. A 404 turns the emitter off for the session, and a network
   * error or 5xx retries once with the same event IDs so sinks can deduplicate.
   * Server failures wait briefly so clients don't immediately retry a full queue.
   * Any other refusal, such as 401, 403 or 429, drops the batch: it is never
   * resent with newer credentials, because its events belong to the caller who
   * was refused.
   */
  private async deliver(client: CubeClient, events: UsageEventInput[], isRetry = false): Promise<void> {
    try {
      await client.sendEvents(events)
    } catch (error) {
      const status = error instanceof CubeQueryError ? error.status : undefined
      if (status === 404) {
        this.state = { kind: 'off' }
      } else if (!isRetry && (status === undefined || status >= 500)) {
        if (status !== undefined) {
          await new Promise(resolve => setTimeout(resolve, 1000 + Math.random() * 1000))
        }
        if (this.state.kind !== 'off') await this.deliver(client, events, true)
      }
    }
  }
}

interface UsageEventsProviderProps extends UsageEventsClientOptions {
  children: ReactNode
}

/** Mounted inside the meta provider, because whether it sends anything depends on `/meta`. */
export function UsageEventsProvider({ getClientContext, children }: UsageEventsProviderProps) {
  const { cubeApi } = useCubeApi()
  const { meta } = useCubeMeta()
  const queryClient = useQueryClient()
  const [queue] = useState(() => new UsageEventQueue())

  // Read through refs: a sender takes the client of the moment it is bound,
  // and each event the host hook of the moment it is sent.
  const cubeApiRef = useRef(cubeApi)
  cubeApiRef.current = cubeApi
  const getClientContextRef = useRef(getClientContext)
  getClientContextRef.current = getClientContext

  useEffect(() => {
    queue.setSupportedEvents(meta ? parseSupportedEvents(meta.usageEvents) : undefined)
  }, [queue, meta])

  const generation = useRef(0)
  useEffect(() => {
    // Only the last effect may finish the queue. A cache replacement or
    // StrictMode replay invalidates any earlier cleanup, even after unmount.
    const current = generation.current + 1
    generation.current = current
    return () => {
      // A workspace switch may unmount us before /meta resolves. Even an
      // empty queue may receive a filter change during child cleanup.
      if (!queue.awaitingMetadata) return
      const query = queryClient.getQueryCache().find<{ meta: CubeMeta }>({ queryKey: CUBE_META_QUERY_KEY })
      if (!query) return
      const result = query.state.data ?? (query.state.fetchStatus === 'fetching' ? query.promise : undefined)
      if (!result) return
      void Promise.resolve(result).then(
        ({ meta: resolved }) => {
          if (generation.current === current && queue.awaitingMetadata) {
            queue.setSupportedEvents(parseSupportedEvents(resolved?.usageEvents))
          }
        },
        () => {} // A failed or cancelled request never confirms a sink.
      )
    }
  }, [queryClient, queue])

  const [emitter] = useState<UsageEventEmitter>(() => {
    const bind = (): UsageEventSend => {
      const client = cubeApiRef.current
      return (name, attributes) => {
        if (!queue.accepting) return
        const event = captureEvent(name, attributes, getClientContextRef.current)
        if (event) queue.capture({ client, event })
      }
    }
    return { emit: (name, attributes) => bind()(name, attributes), bind }
  })

  return (
    <UsageEventsContext.Provider value={emitter}>
      {children}
    </UsageEventsContext.Provider>
  )
}
