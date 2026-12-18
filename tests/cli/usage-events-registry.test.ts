/**
 * The usage-event sink registry on SemanticLayerCompiler: identity stamping,
 * per-sink isolation and timeouts, and the disabled state with no sinks.
 *
 * The governing invariant: dispatch never rejects and never waits on a broken
 * sink longer than its timeout, so usage events cannot fail or delay a query.
 *
 * Lives in the `cli` vitest project: the registry never opens a connection or
 * builds SQL. The check that queries keep running is in
 * tests/usage-events-registry.test.ts, which needs a database.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { SemanticLayerCompiler, USAGE_EVENT_ATTRIBUTE } from '../../src/server'
import type {
  SecurityContext,
  UsageEvent,
  UsageEventIdentity,
  UsageEventSink,
  UsageEventsOptions
} from '../../src/server'
import { getUsageEventRegistry, MAX_IN_FLIGHT_DISPATCHES, MAX_UNSETTLED_CALLS_PER_SINK, SINK_TIMEOUT_MS } from '../../src/server/usage-events/registry'

const A = USAGE_EVENT_ATTRIBUTE

const securityContext: SecurityContext = { organisationId: 1, userId: 'user-1', role: 'admin' }

const viewAttributes = {
  [A.dashboardId]: 'dash-42',
  [A.visitId]: 'visit-1',
  [A.entryType]: 'navigated'
} as const

const viewEvent = {
  name: 'dashboard.view',
  id: '0b6f3a52-6a4e-4f0e-9a51-0f0f6c1d2e3a',
  timestamp: '2026-12-07T21:55:00.000Z',
  schemaVersion: 1,
  attributes: viewAttributes,
  clientContext: { [A.sessionId]: 'session-9' }
} as const

function filterChange(portletIds: string[]) {
  return {
    ...viewEvent,
    name: 'dashboard.filter_change',
    attributes: {
      [A.dashboardId]: 'dash-42',
      [A.visitId]: 'visit-1',
      [A.filterOperator]: 'equals',
      [A.filterValueCount]: 1,
      [A.filterPortletIds]: portletIds
    }
  } as const
}

function identify(context: SecurityContext): UsageEventIdentity {
  return {
    userId: String(context.userId),
    tenantId: String(context.organisationId),
    attributes: { role: String(context.role) }
  }
}

const stampedView: UsageEvent = {
  name: 'dashboard.view',
  id: viewEvent.id,
  timestamp: viewEvent.timestamp,
  schemaVersion: 1,
  source: 'browser',
  attributes: { ...viewAttributes, 'user.id': 'user-1', 'drizzle_cube.tenant.id': '1' },
  identityAttributes: { role: 'admin' },
  untrustedClientContext: { [A.sessionId]: 'session-9' }
}

function recordingSink(name: string): { sink: UsageEventSink; batches: UsageEvent[][] } {
  const batches: UsageEvent[][] = []
  return { sink: { name, handle: (events) => { batches.push([...events]) } }, batches }
}

const hangingSink: UsageEventSink = { name: 'hangs', handle: () => new Promise<void>(() => {}) }

function registryWith(options: UsageEventsOptions) {
  return getUsageEventRegistry(new SemanticLayerCompiler({ usageEvents: options }))
}

describe('usage-event sink registry', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('delivers a dispatched batch to every sink, stamped with its source and identity', async () => {
    const first = recordingSink('first')
    const second = recordingSink('second')
    const registry = registryWith({ sinks: [first.sink, second.sink], identify })

    expect(registry.enabled).toBe(true)
    await registry.dispatch([viewEvent], securityContext, 'browser')

    expect(first.batches).toEqual([[stampedView]])
    expect(second.batches).toEqual([[stampedView]])
  })

  it('gives each sink its own copy, so a sink that changes the events leaves the others unaffected', async () => {
    const redacting: UsageEventSink = {
      name: 'redacts',
      handle: (events) => { for (const event of events) Reflect.deleteProperty(event.attributes, A.userId) }
    }
    const after = recordingSink('after')
    const registry = registryWith({ sinks: [redacting, after.sink], identify })

    await registry.dispatch([viewEvent], securityContext, 'browser')

    expect(after.batches).toEqual([[stampedView]])
  })

  it('gives sinks the events as dispatched, even when the caller reuses an array right after', async () => {
    const first = recordingSink('first')
    const registry = registryWith({ sinks: [first.sink], identify })
    const portletIds = ['p1']
    const event = filterChange(portletIds)

    const dispatched = registry.dispatch([event], securityContext, 'server')
    portletIds.length = 0
    await dispatched

    expect(first.batches[0][0].attributes).toMatchObject({ [A.filterPortletIds]: ['p1'] })
  })

  it('reports events it cannot copy as a sink error instead of rejecting the dispatch', async () => {
    const onError = vi.fn()
    const registry = registryWith({ sinks: [recordingSink('first').sink], identify, onError })
    const uncopyable = filterChange(new Proxy(['p1'], {}))

    await expect(registry.dispatch([uncopyable], securityContext, 'server')).resolves.toBeUndefined()
    await registry.drain()

    expect(onError.mock.calls.map(([, failure]) => failure)).toEqual([{ stage: 'sink', sinkName: 'first' }])
  })

  it('isolates a sink that throws and one that rejects, and reports each error', async () => {
    const thrown = new Error('sink threw')
    const rejected = new Error('sink rejected')
    const healthy = recordingSink('healthy')
    const onError = vi.fn()
    const registry = registryWith({
      sinks: [
        { name: 'throws', handle: () => { throw thrown } },
        { name: 'rejects', handle: () => Promise.reject(rejected) },
        healthy.sink
      ],
      identify,
      onError
    })

    await expect(registry.dispatch([viewEvent], securityContext, 'browser')).resolves.toBeUndefined()

    expect(healthy.batches).toEqual([[stampedView]])
    expect(onError.mock.calls).toEqual([
      [thrown, { stage: 'sink', sinkName: 'throws' }],
      [rejected, { stage: 'sink', sinkName: 'rejects' }]
    ])
  })

  it('cuts off a sink that never settles at the timeout, and drain resolves', async () => {
    vi.useFakeTimers()
    const onError = vi.fn()
    const registry = registryWith({ sinks: [hangingSink], identify, onError })

    void registry.dispatch([viewEvent], securityContext, 'browser')
    let drained = false
    const drain = registry.drain().then(() => { drained = true })

    await vi.advanceTimersByTimeAsync(SINK_TIMEOUT_MS - 1)
    expect(drained).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await drain
    expect(drained).toBe(true)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error)
    expect(String(onError.mock.calls[0][0].message)).toContain(`${SINK_TIMEOUT_MS}ms`)
    expect(onError.mock.calls[0][1]).toEqual({ stage: 'sink', sinkName: 'hangs' })
  })

  it('reports an identify that returns no identity object, without rejecting', async () => {
    const sink = recordingSink('sink')
    const onError = vi.fn()
    // @ts-expect-error a JavaScript host can return nothing from identify
    const registry = registryWith({ sinks: [sink.sink], identify: () => undefined, onError })

    await expect(registry.dispatch([viewEvent], securityContext, 'browser')).resolves.toBeUndefined()

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][1]).toEqual({ stage: 'identify' })
    expect(sink.batches).toEqual([])
  })

  it('takes identity from identify, replacing user and tenant IDs inside the event', async () => {
    const sink = recordingSink('sink')
    const identifySpy = vi.fn(identify)
    const registry = registryWith({ sinks: [sink.sink], identify: identifySpy })
    const spoofed = {
      ...viewEvent,
      attributes: { ...viewAttributes, [A.userId]: 'someone-else', [A.tenantId]: '999' }
    }

    await registry.dispatch([spoofed], securityContext, 'browser')

    expect(identifySpy).toHaveBeenCalledWith(securityContext)
    expect(sink.batches).toEqual([[stampedView]])
  })

  it('preserves zero as a user or tenant ID', async () => {
    const sink = recordingSink('sink')
    const registry = registryWith({ sinks: [sink.sink], identify: () => ({ userId: 0, tenantId: 0 }) })

    await registry.dispatch([viewEvent], securityContext, 'browser')

    expect(sink.batches[0][0].attributes).toMatchObject({ [A.userId]: '0', [A.tenantId]: '0' })
  })

  it('delivers an event with no user.id when the identity has no user ID', async () => {
    const sink = recordingSink('sink')
    const registry = registryWith({ sinks: [sink.sink], identify: () => ({ tenantId: '1' }) })
    const spoofed = { ...viewEvent, attributes: { ...viewAttributes, [A.userId]: 'someone-else' } }

    await registry.dispatch([spoofed], securityContext, 'server')

    expect(sink.batches).toEqual([[{
      ...stampedView,
      source: 'server',
      attributes: { ...viewAttributes, [A.tenantId]: '1' },
      identityAttributes: {}
    }]])
  })

  it('reports itself disabled with no sinks, and dispatch calls nothing', async () => {
    const identifySpy = vi.fn(identify)
    const withoutOption = new SemanticLayerCompiler().usageEvents
    const withoutSinks = registryWith({ sinks: [], identify: identifySpy })

    await withoutSinks.dispatch([viewEvent], securityContext, 'browser')

    expect(withoutOption.enabled).toBe(false)
    expect(withoutSinks.enabled).toBe(false)
    expect(identifySpy).not.toHaveBeenCalled()
  })

  it('logs one warning for each invalid sink or option at registration, and skips them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const valid = recordingSink('valid')
    const registry = registryWith({
      sinks: [
        valid.sink,
        // @ts-expect-error a JavaScript host can register a sink with no handle function
        { name: 'no-handle' }
      ],
      identify,
      // @ts-expect-error a JavaScript host can pass a hook that is not a function
      onError: 'not a function'
    })

    expect(warn).toHaveBeenCalledTimes(2)
    expect(registry.enabled).toBe(true)
    await registry.dispatch([viewEvent], securityContext, 'browser')
    expect(valid.batches).toEqual([[stampedView]])
  })

  it('hands each dispatch to waitUntil, settling once every sink has finished', async () => {
    const sink = recordingSink('sink')
    const waitUntil = vi.fn()
    const registry = registryWith({ sinks: [sink.sink], identify, waitUntil })

    const dispatched = registry.dispatch([viewEvent], securityContext, 'browser')

    expect(waitUntil).toHaveBeenCalledTimes(1)
    expect(waitUntil.mock.calls[0][0]).toBe(dispatched)
    await waitUntil.mock.calls[0][0]
    expect(sink.batches).toEqual([[stampedView]])
  })

  it('drops a dispatch past the in-flight cap and reports it', async () => {
    vi.useFakeTimers()
    const handle = vi.fn(hangingSink.handle)
    const onError = vi.fn()
    const registry = registryWith({ sinks: [{ name: 'hangs', handle }], identify, onError })

    for (let i = 0; i < MAX_IN_FLIGHT_DISPATCHES; i++) {
      void registry.dispatch([viewEvent], securityContext, 'browser')
    }
    expect(registry.dispatch([viewEvent], securityContext, 'browser')).toBeNull()

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][1]).toEqual({ stage: 'capacity' })
    await vi.advanceTimersByTimeAsync(0)
    expect(handle).toHaveBeenCalledTimes(MAX_IN_FLIGHT_DISPATCHES)

    await vi.advanceTimersByTimeAsync(SINK_TIMEOUT_MS)
    await registry.drain()
  })

  it('applies host limits and reopens capacity once a dispatch times out', async () => {
    vi.useFakeTimers()
    const handle = vi.fn(hangingSink.handle)
    const healthy = recordingSink('healthy')
    const onError = vi.fn()
    const registry = registryWith({
      sinks: [{ name: 'slow', handle }, healthy.sink],
      identify,
      onError,
      sinkTimeoutMs: 25,
      maxInFlightDispatches: 1,
      maxUnsettledCallsPerSink: 1
    })

    const first = registry.dispatch([viewEvent], securityContext, 'browser')
    expect(registry.dispatch([viewEvent], securityContext, 'browser')).toBeNull()
    await vi.advanceTimersByTimeAsync(24)
    expect(handle.mock.calls[0][1].signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await first
    expect(handle.mock.calls[0][1].signal.aborted).toBe(true)

    await registry.dispatch([viewEvent], securityContext, 'browser')
    expect(handle).toHaveBeenCalledTimes(1)
    expect(healthy.batches).toHaveLength(2)
    expect(onError.mock.calls.map(([, failure]) => failure)).toEqual([
      { stage: 'capacity' },
      { stage: 'sink', sinkName: 'slow' },
      { stage: 'capacity', sinkName: 'slow' }
    ])
  })

  it('still resolves dispatch when onError itself throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const registry = registryWith({
      sinks: [{ name: 'throws', handle: () => { throw new Error('sink threw') } }],
      identify,
      onError: () => { throw new Error('reporter threw') }
    })

    await expect(registry.dispatch([viewEvent], securityContext, 'browser')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('aborts the signal a sink receives when its call times out', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    const registry = registryWith({
      sinks: [{ name: 'hangs', handle: (_events, { signal }) => { signals.push(signal); return new Promise<void>(() => {}) } }],
      identify,
      onError: () => {}
    })

    void registry.dispatch([viewEvent], securityContext, 'browser')
    await vi.advanceTimersByTimeAsync(0)
    expect(signals).toHaveLength(1)
    expect(signals[0].aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(SINK_TIMEOUT_MS)
    expect(signals[0].aborted).toBe(true)
  })

  it('counts a sink\'s calls past their timeout against its own limit until they settle', async () => {
    vi.useFakeTimers()
    const pending: Array<() => void> = []
    const onError = vi.fn()
    const registry = registryWith({
      sinks: [{ name: 'slow', handle: () => new Promise<void>((resolve) => { pending.push(resolve) }) }],
      identify,
      onError
    })

    for (let i = 0; i < MAX_UNSETTLED_CALLS_PER_SINK; i++) {
      void registry.dispatch([viewEvent], securityContext, 'browser')
    }
    await vi.advanceTimersByTimeAsync(SINK_TIMEOUT_MS)
    await registry.drain()
    onError.mockClear()

    expect(registry.dispatch([viewEvent], securityContext, 'browser')).toBeNull()
    expect(onError.mock.calls.map(([, failure]) => failure)).toEqual([{ stage: 'capacity', sinkName: 'slow' }])
    await vi.advanceTimersByTimeAsync(0)
    expect(pending).toHaveLength(MAX_UNSETTLED_CALLS_PER_SINK)

    pending.forEach((resolve) => resolve())
    await vi.advanceTimersByTimeAsync(0)
    onError.mockClear()
    expect(registry.dispatch([viewEvent], securityContext, 'browser')).toBeInstanceOf(Promise)
    await vi.advanceTimersByTimeAsync(0)
    expect(pending).toHaveLength(MAX_UNSETTLED_CALLS_PER_SINK + 1)
    expect(onError).not.toHaveBeenCalled()
  })

  it('skips a stalled sink at its limit before its latest calls time out, so a burst still reaches the other sinks', async () => {
    vi.useFakeTimers()
    const handle = vi.fn(hangingSink.handle)
    const healthy = recordingSink('healthy')
    const onError = vi.fn()
    const registry = registryWith({ sinks: [{ name: 'hangs', handle }, healthy.sink], identify, onError })

    for (let i = 0; i < MAX_UNSETTLED_CALLS_PER_SINK - 1; i++) {
      void registry.dispatch([viewEvent], securityContext, 'browser')
    }
    await vi.advanceTimersByTimeAsync(SINK_TIMEOUT_MS)
    await registry.drain()

    // A burst inside the timeout: one call reaches the limit and the rest skip the stalled sink
    for (let i = 0; i < MAX_IN_FLIGHT_DISPATCHES; i++) {
      void registry.dispatch([viewEvent], securityContext, 'browser')
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(handle).toHaveBeenCalledTimes(MAX_UNSETTLED_CALLS_PER_SINK)

    onError.mockClear()
    await registry.dispatch([viewEvent], securityContext, 'browser')
    expect(onError.mock.calls.map(([, failure]) => failure)).toEqual([{ stage: 'capacity', sinkName: 'hangs' }])
    expect(healthy.batches).toHaveLength(MAX_UNSETTLED_CALLS_PER_SINK - 1 + MAX_IN_FLIGHT_DISPATCHES + 1)

    await vi.advanceTimersByTimeAsync(SINK_TIMEOUT_MS)
    await registry.drain()
  })

  it('keeps delivering to the other sinks while one sink is at its limit of calls past their timeout', async () => {
    vi.useFakeTimers()
    const healthy = recordingSink('healthy')
    const onError = vi.fn()
    const registry = registryWith({ sinks: [hangingSink, healthy.sink], identify, onError })

    for (let i = 0; i < MAX_UNSETTLED_CALLS_PER_SINK; i++) {
      void registry.dispatch([viewEvent], securityContext, 'browser')
    }
    await vi.advanceTimersByTimeAsync(SINK_TIMEOUT_MS)
    await registry.drain()
    onError.mockClear()

    await registry.dispatch([viewEvent], securityContext, 'browser')
    await registry.dispatch([viewEvent], securityContext, 'browser')

    expect(healthy.batches).toHaveLength(MAX_UNSETTLED_CALLS_PER_SINK + 2)
    expect(healthy.batches.at(-1)).toEqual([stampedView])
    expect(onError.mock.calls.map(([, failure]) => failure)).toEqual([
      { stage: 'capacity', sinkName: 'hangs' },
      { stage: 'capacity', sinkName: 'hangs' }
    ])
  })

  it('logs an onError that rejects, without an unhandled rejection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const registry = registryWith({
        sinks: [{ name: 'throws', handle: () => { throw new Error('sink threw') } }],
        identify,
        onError: async () => { throw new Error('reporter rejected') }
      })

      await expect(registry.dispatch([viewEvent], securityContext, 'browser')).resolves.toBeUndefined()
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('onError rejected')
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
