/**
 * Usage-event fixtures shared by the event endpoint tests in the handler core
 * and in each framework adapter.
 */

import { randomUUID } from 'node:crypto'
import { USAGE_EVENT_ATTRIBUTE } from '../../src/server'
import { USAGE_EVENT_LIMITS } from '../../src/shared/usage-events/catalog'
import type { SecurityContext, UsageEvent, UsageEventsOptions } from '../../src/server'

const A = USAGE_EVENT_ATTRIBUTE

/** A browser-captured view event, as the emitter sends it. */
export function viewEvent(attributes: Record<string, unknown> = {}) {
  return {
    name: 'dashboard.view',
    id: randomUUID(),
    timestamp: '2026-12-07T21:55:00.000Z',
    schemaVersion: 1,
    attributes: {
      [A.dashboardId]: 'dash-42',
      [A.visitId]: 'visit-1',
      [A.entryType]: 'navigated',
      ...attributes
    }
  }
}

/** A batch whose only event claims a user ID of its own, which the server must ignore. */
export function batchClaimingUser(userId: string) {
  return { events: [viewEvent({ [A.userId]: userId })] }
}

/** A valid event followed by one with an unknown name, so a refusal must cover the whole batch. */
export const unknownEventBatch = { events: [viewEvent(), { ...viewEvent(), name: 'dashboard.deleted' }] }

export const tooManyEventsBatch = {
  events: Array.from({ length: USAGE_EVENT_LIMITS.maxEventsPerBatch + 1 }, () => viewEvent())
}

/** A batch over the byte bound, though its one event is valid. */
export const oversizedBatch = {
  events: [viewEvent()],
  padding: 'x'.repeat(USAGE_EVENT_LIMITS.maxBatchBytes)
}

export const invalidEventBatches = [
  ['an unknown event name', 400, unknownEventBatch],
  ['a body over the byte bound', 413, oversizedBatch],
  ['more events than the count bound', 413, tooManyEventsBatch]
] as const

// Whitespace counts on the wire but disappears when parsed. Without a
// Content-Length, only the adapter's raw body limit can reject this batch.
export const paddedEventBody = JSON.stringify({ events: [viewEvent()] }) + ' '.repeat(USAGE_EVENT_LIMITS.maxBatchBytes)

/** Options with one sink that records every batch, identifying people by `userId` and tenants by `organisationId`. */
export function recordingUsageEvents(overrides: Partial<UsageEventsOptions> = {}) {
  const batches: UsageEvent[][] = []
  const options: UsageEventsOptions = {
    sinks: [{ name: 'recorder', handle: (events) => { batches.push([...events]) } }],
    identify: (context: SecurityContext) => ({
      userId: String(context.userId),
      tenantId: String(context.organisationId)
    }),
    ...overrides
  }
  return { options, batches }
}

/** The `user.id` of every recorded event, in order. */
export function recordedUserIds(batches: UsageEvent[][]): unknown[] {
  return batches.flat().map((event) => event.attributes[A.userId])
}
