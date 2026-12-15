/**
 * The browser's usage-event emitter, driven through CubeProvider against MSW:
 * it sends only when `/meta` reports a sink, holds events captured before
 * `/meta` loads, sends each event with the credentials it was captured under,
 * and applies one response policy without logging errors.
 */

import { act, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'

import { CubeClient, CubeQueryError } from '../../../src/client/client/CubeClient'
import { CUBE_META_QUERY_KEY } from '../../../src/client/hooks/queries/useCubeMetaQuery'
import { useCubeApi } from '../../../src/client/providers/CubeApiProvider'
import { CubeProvider } from '../../../src/client/providers/CubeProvider'
import { useCubeMeta } from '../../../src/client/providers/CubeMetaContext'
import { useUsageEvents, type UsageEventAttributes, type UsageEventEmitter } from '../../../src/client/providers/UsageEventsProvider'
import type { CubeApiOptions, UsageEventsClientOptions } from '../../../src/client/types'
import { USAGE_EVENT_ATTRIBUTE as A, USAGE_EVENT_LIMITS, type UsageEventName } from '../../../src/shared/usage-events/catalog'
import { createTestQueryClient, server } from '../../client-setup/test-utils'
import {
  createHeldMetaHandler,
  createUsageEventsHandler,
  mockUsageEventsMeta
} from '../../client-setup/msw-handlers'

const API_URL = 'http://localhost:4000/cubejs-api/v1'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const VIEW: UsageEventAttributes = {
  [A.dashboardId]: 'dash-1',
  [A.visitId]: 'visit-1',
  [A.entryType]: 'navigated'
}
const FILTER_CHANGE: UsageEventAttributes = {
  [A.dashboardId]: 'dash-1',
  [A.visitId]: 'visit-1',
  [A.filterMember]: 'Employees.name',
  [A.filterOperator]: 'equals',
  [A.filterValueCount]: 1,
  [A.filterPortletIds]: ['portlet-1']
}
const EXPORT: UsageEventAttributes = {
  [A.dashboardId]: 'dash-1',
  [A.visitId]: 'visit-1',
  [A.portletId]: 'portlet-1',
  [A.exportFormat]: 'xlsx',
  [A.exportRowCount]: 12
}

/** Metadata the meta query accepts, without the usage-event field. */
const baseMeta = {
  cubes: [{
    name: 'Employees',
    title: 'Employees',
    measures: [{ name: 'Employees.count', type: 'number', title: 'Count', shortTitle: 'Count' }],
    dimensions: [{ name: 'Employees.name', type: 'string', title: 'Name', shortTitle: 'Name' }],
    segments: []
  }]
}
const metaWithSink = { ...baseMeta, usageEvents: mockUsageEventsMeta }

interface ProviderProps {
  queryClient?: ReturnType<typeof createTestQueryClient>
  token?: string
  apiOptions?: CubeApiOptions
  usageEvents?: UsageEventsClientOptions
}

/** Renders CubeProvider with a probe that hands back the emitter and whether `/meta` has loaded. */
function renderEmitter(initial: ProviderProps = {}, strict = false) {
  const queryClient = initial.queryClient ?? createTestQueryClient()
  const probe: { emitter: UsageEventEmitter | null; metaLoaded: boolean } = { emitter: null, metaLoaded: false }

  let updateApiConfig: ReturnType<typeof useCubeApi>['updateApiConfig']
  function Probe() {
    updateApiConfig = useCubeApi().updateApiConfig
    probe.emitter = useUsageEvents()
    probe.metaLoaded = useCubeMeta().meta !== null
    return null
  }

  function tree({ token, apiOptions = { apiUrl: API_URL }, usageEvents, queryClient: cache = queryClient }: ProviderProps) {
    return (
      <CubeProvider apiOptions={apiOptions} token={token} usageEvents={usageEvents} queryClient={cache} enableBatching={false}>
        <Probe />
      </CubeProvider>
    )
  }

  const view = render(tree(initial), { reactStrictMode: strict })
  return {
    unmount: view.unmount,
    updateToken: (token: string) => act(() => updateApiConfig({ apiUrl: API_URL }, token)),
    cancel: () => queryClient.cancelQueries(),
    bind: () => probe.emitter?.bind(),
    rerender: (next: ProviderProps) => view.rerender(tree(next)),
    emit: (name: UsageEventName, attributes: UsageEventAttributes) => {
      act(() => probe.emitter?.emit(name, attributes))
    },
    metaLoaded: () => waitFor(() => expect(probe.metaLoaded).toBe(true))
  }
}

function pendingMeta(client: ReturnType<typeof createTestQueryClient>) {
  const request = client.getQueryCache().find({ queryKey: CUBE_META_QUERY_KEY })?.promise
  if (!request) throw new Error('Expected a pending metadata request')
  return request
}

/** Lets in-flight event requests and their responses finish. */
function settle() {
  return act(() => new Promise(resolve => setTimeout(resolve, 30)))
}

function serveMeta(meta: object) {
  server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(meta)))
}

describe('UsageEventsProvider', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('holds events captured before /meta loads and sends them as one batch once /meta reports a sink', async () => {
    const meta = createHeldMetaHandler(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(meta.handler, events.handler)
    const { emit } = renderEmitter({ token: 'token-a' })

    emit('dashboard.view', VIEW)
    emit('portlet.export', EXPORT)
    await meta.started
    expect(events.requests).toHaveLength(0)

    meta.release()
    await waitFor(() => expect(events.requests).toHaveLength(1))
    await settle()

    expect(events.requests).toHaveLength(1)
    const [request] = events.requests
    expect(request.authorization).toBe('token-a')
    expect(request.events).toEqual([
      { name: 'dashboard.view', id: expect.stringMatching(UUID), timestamp: expect.any(String), schemaVersion: 1, attributes: VIEW },
      { name: 'portlet.export', id: expect.stringMatching(UUID), timestamp: expect.any(String), schemaVersion: 1, attributes: EXPORT }
    ])
    for (const event of request.events) {
      expect(new Date(String(event.timestamp)).toISOString()).toBe(event.timestamp)
    }
    expect(request.events[0].id).not.toBe(request.events[1].id)
  })

  it.each([true, false])('uses the departing provider’s own pending /meta on a workspace switch (sink: %s)', async (enabled) => {
    const first = createHeldMetaHandler(enabled ? metaWithSink : baseMeta)
    const events = createUsageEventsHandler()
    server.use(first.handler, events.handler)
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents')
    const queryClient = createTestQueryClient()
    const a = renderEmitter({ token: 'token-a', queryClient })
    a.emit('dashboard.view', VIEW)
    await first.started
    const request = pendingMeta(queryClient)
    a.unmount()

    serveMeta(enabled ? baseMeta : metaWithSink)
    const b = renderEmitter({ token: 'token-b' })
    await b.metaLoaded()
    b.emit('dashboard.view', { ...VIEW, [A.dashboardId]: 'dash-2' })
    expect(send).toHaveBeenCalledTimes(enabled ? 0 : 1)

    first.release()
    await act(async () => { await request })
    await waitFor(() => expect(events.requests).toHaveLength(1))
    expect(send).toHaveBeenCalledTimes(1)
    expect(events.requests).toMatchObject([{
      authorization: enabled ? 'token-a' : 'token-b',
      events: [{ attributes: { [A.dashboardId]: enabled ? 'dash-1' : 'dash-2' } }]
    }])
  })

  it('sends a filter first reported just after the provider unmounts', async () => {
    const meta = createHeldMetaHandler(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(meta.handler, events.handler)
    const a = renderEmitter({ token: 'token-a' })
    const send = a.bind()
    await meta.started
    a.unmount()
    send?.('dashboard.filter_change', FILTER_CHANGE)
    expect(events.requests).toHaveLength(0)
    meta.release()
    await waitFor(() => expect(events.requests).toMatchObject([{
      authorization: 'token-a',
      events: [{ name: 'dashboard.filter_change', attributes: FILTER_CHANGE }]
    }]))
  })

  it.each([true, false])('uses each cache’s own metadata when queryClient changes without a key (first sink: %s)', async firstEnabled => {
    const tokens: (string | null)[] = []
    let release = () => {}
    const pending = new Promise<void>(resolve => { release = resolve })
    const events = createUsageEventsHandler()
    server.use(http.get('*/cubejs-api/v1/meta', async ({ request }) => {
      const token = request.headers.get('authorization')
      tokens.push(token)
      const first = token === 'token-a'
      if (first) await pending
      const enabled = first ? firstEnabled : !firstEnabled
      return HttpResponse.json(enabled ? metaWithSink : baseMeta)
    }), events.handler)

    const send = vi.spyOn(CubeClient.prototype, 'sendEvents')
    const queryClient = createTestQueryClient()
    const provider = renderEmitter({ token: 'token-a', queryClient })
    provider.emit('dashboard.view', VIEW)
    await waitFor(() => expect(tokens).toEqual(['token-a']))
    const request = pendingMeta(queryClient)
    provider.rerender({ token: 'token-b', queryClient: createTestQueryClient() })
    const nextView = { ...VIEW, [A.dashboardId]: 'dash-2', [A.visitId]: 'visit-2' }
    provider.emit('dashboard.view', nextView)
    release()

    await request
    await provider.metaLoaded()
    await waitFor(() => expect(events.requests).toHaveLength(1))
    expect(send).toHaveBeenCalledTimes(1)
    expect(tokens).toEqual(['token-a', 'token-b'])
    expect(events.requests).toMatchObject([{
      authorization: firstEnabled ? 'token-a' : 'token-b',
      events: [{ attributes: firstEnabled ? VIEW : nextView }]
    }])
  })

  it.each(['token-a', 'token-b'])('clears updateApiConfig and uses the %s prop on client replacement', async token => {
    const events = createUsageEventsHandler()
    serveMeta(metaWithSink)
    server.use(events.handler)
    const apiOptions = { apiUrl: API_URL }
    const provider = renderEmitter({ apiOptions, token: 'token-a' })
    await provider.metaLoaded()
    provider.updateToken('override')
    provider.emit('dashboard.view', VIEW)
    await waitFor(() => expect(events.requests).toHaveLength(1))

    provider.rerender({ apiOptions, token, queryClient: createTestQueryClient() })
    await provider.metaLoaded()
    provider.emit('dashboard.view', VIEW)
    await waitFor(() => expect(events.requests.map(r => r.authorization)).toEqual(['override', token]))
  })

  it.each([true, false])('ignores replay cleanup if the host replaces the first metadata result (sink: %s)', async enabled => {
    const queryClient = createTestQueryClient()
    const first = createHeldMetaHandler(enabled ? metaWithSink : baseMeta)
    server.use(first.handler)
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents').mockResolvedValue(undefined)
    // Change the cache before React observes the network result. A StrictMode
    // cleanup listening to the old promise must not decide this queued view.
    const unsubscribe = queryClient.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'success') return
      unsubscribe()
      queryClient.setQueryData(CUBE_META_QUERY_KEY, { meta: enabled ? baseMeta : metaWithSink, labelMap: {} })
    })
    const provider = renderEmitter({ queryClient }, true)
    provider.emit('dashboard.view', VIEW)
    first.release()
    await provider.metaLoaded()
    expect(send).toHaveBeenCalledTimes(enabled ? 0 : 1)
  })

  it('stops using already loaded metadata as soon as queryClient changes', async () => {
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents')
    serveMeta(metaWithSink)
    const provider = renderEmitter({ token: 'token-a' })
    await provider.metaLoaded()

    const next = createHeldMetaHandler(baseMeta)
    server.use(next.handler)
    provider.rerender({ token: 'token-b', queryClient: createTestQueryClient() })
    provider.emit('dashboard.view', VIEW)
    await next.started
    next.release()
    await provider.metaLoaded()
    expect(send).not.toHaveBeenCalled()
  })

  it('ignores an old cache after replacing it and immediately unmounting', async () => {
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents')
    const old = createHeldMetaHandler(metaWithSink)
    server.use(old.handler)
    const a = createTestQueryClient()
    const b = createTestQueryClient()
    const provider = renderEmitter({ token: 'token-a', queryClient: a })
    await old.started
    const first = pendingMeta(a)
    serveMeta(baseMeta)
    provider.rerender({ token: 'token-b', queryClient: b })
    provider.emit('dashboard.view', VIEW)
    const second = pendingMeta(b)
    provider.unmount()
    old.release()
    await act(async () => { await Promise.all([first, second]) })
    expect(send).not.toHaveBeenCalled()
  })

  it('drops held events if the original metadata request is cancelled after unmount', async () => {
    const first = createHeldMetaHandler(metaWithSink)
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents')
    server.use(first.handler)
    const queryClient = createTestQueryClient()
    const a = renderEmitter({ token: 'token-a', queryClient })
    a.emit('dashboard.view', VIEW)
    await first.started
    const request = pendingMeta(queryClient)
    a.unmount()
    await a.cancel()
    first.release()
    await expect(request).rejects.toThrow('CancelledError')
    expect(send).not.toHaveBeenCalled()
  })

  it('sends nothing, before or after /meta loads, when /meta has no usageEvents field', async () => {
    serveMeta(baseMeta)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const { emit, metaLoaded } = renderEmitter()

    emit('dashboard.view', VIEW)
    await metaLoaded()
    emit('portlet.export', EXPORT)
    await settle()

    const eventRequests = fetchSpy.mock.calls.filter(([input]) => String(input).includes('/events'))
    expect(eventRequests).toHaveLength(0)
  })

  it('sends each held event with the token current when it was captured', async () => {
    const meta = createHeldMetaHandler(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(meta.handler, events.handler)
    const { emit, rerender } = renderEmitter({ token: 'token-a' })

    emit('dashboard.view', VIEW)
    rerender({ token: 'token-b' })
    emit('portlet.export', EXPORT)
    meta.release()
    await waitFor(() => expect(events.requests).toHaveLength(2))

    const byToken = Object.fromEntries(events.requests.map(request => [
      request.authorization,
      request.events.map(event => event.name)
    ]))
    expect(byToken).toEqual({ 'token-a': ['dashboard.view'], 'token-b': ['portlet.export'] })
  })

  it('keeps held events in one batch when the host re-renders with equal credentials', async () => {
    const meta = createHeldMetaHandler(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(meta.handler, events.handler)
    const { emit, rerender } = renderEmitter({ token: 'token-a', apiOptions: { apiUrl: API_URL } })

    emit('dashboard.view', VIEW)
    rerender({ token: 'token-a', apiOptions: { apiUrl: API_URL } })
    emit('portlet.export', EXPORT)
    meta.release()
    await waitFor(() => expect(events.requests).toHaveLength(1))
    await settle()

    expect(events.requests).toHaveLength(1)
    expect(events.requests[0].events.map(event => event.name)).toEqual(['dashboard.view', 'portlet.export'])
  })

  it('holds at most one batch of events while /meta loads', async () => {
    const meta = createHeldMetaHandler(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(meta.handler, events.handler)
    const { emit } = renderEmitter()

    for (let i = 0; i <= USAGE_EVENT_LIMITS.maxEventsPerBatch; i++) {
      emit('dashboard.view', { ...VIEW, [A.visitId]: `visit-${i}` })
    }
    meta.release()
    await waitFor(() => expect(events.requests).toHaveLength(1))
    await settle()

    expect(events.requests).toHaveLength(1)
    const visits = events.requests[0].events.map(event => (event.attributes as Record<string, unknown>)[A.visitId])
    expect(visits).toEqual(Array.from({ length: USAGE_EVENT_LIMITS.maxEventsPerBatch }, (_, i) => `visit-${i}`))
  })

  it('sends each event in its own request as soon as /meta reports a sink', async () => {
    serveMeta(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(events.handler)
    const { emit, metaLoaded } = renderEmitter()
    await metaLoaded()

    emit('dashboard.view', VIEW)
    emit('dashboard.filter_change', FILTER_CHANGE)
    emit('portlet.export', EXPORT)
    await waitFor(() => expect(events.requests).toHaveLength(3))

    expect(events.requests.map(request => request.events.map(event => event.name)).sort()).toEqual([
      ['dashboard.filter_change'],
      ['dashboard.view'],
      ['portlet.export']
    ])
  })

  it('sends only the events /meta lists', async () => {
    const meta = createHeldMetaHandler({ ...baseMeta, usageEvents: { events: { 'dashboard.view': [1] } } })
    const events = createUsageEventsHandler()
    server.use(meta.handler, events.handler)
    const { emit } = renderEmitter()

    emit('portlet.export', EXPORT)
    emit('dashboard.view', VIEW)
    meta.release()
    await waitFor(() => expect(events.requests).toHaveLength(1))
    emit('portlet.export', EXPORT)
    await settle()

    expect(events.requests).toHaveLength(1)
    expect(events.requests[0].events.map(event => event.name)).toEqual(['dashboard.view'])
  })

  it('turns off for the rest of the session after a 404', async () => {
    serveMeta(metaWithSink)
    const events = createUsageEventsHandler([404, 202])
    server.use(events.handler)
    const { emit, metaLoaded } = renderEmitter()
    await metaLoaded()

    emit('dashboard.view', VIEW)
    await waitFor(() => expect(events.requests).toHaveLength(1))
    await settle()
    emit('portlet.export', EXPORT)
    await settle()

    expect(events.requests).toHaveLength(1)
  })

  it('drops a batch refused with 401 and never resends it with newer credentials', async () => {
    serveMeta(metaWithSink)
    const events = createUsageEventsHandler([401, 202])
    server.use(events.handler)
    const { emit, rerender, metaLoaded } = renderEmitter({ token: 'token-a' })
    await metaLoaded()

    emit('dashboard.view', VIEW)
    await waitFor(() => expect(events.requests).toHaveLength(1))
    await settle()
    rerender({ token: 'token-b' })
    emit('portlet.export', EXPORT)
    await waitFor(() => expect(events.requests).toHaveLength(2))
    await settle()

    expect(events.requests.map(request => [request.authorization, request.events.map(event => event.name)])).toEqual([
      ['token-a', ['dashboard.view']],
      ['token-b', ['portlet.export']]
    ])
  })

  it('retries once with the same event IDs after a network error', async () => {
    serveMeta(metaWithSink)
    const events = createUsageEventsHandler(['network-error'])
    server.use(events.handler)
    const { emit, metaLoaded } = renderEmitter()
    await metaLoaded()

    emit('dashboard.view', VIEW)
    await waitFor(() => expect(events.requests).toHaveLength(2))
    await settle()

    expect(events.requests).toHaveLength(2)
    expect(events.requests[1].events).toEqual(events.requests[0].events)
  })

  it('backs off before retrying a full dispatch queue and keeps the original batch and client', async () => {
    serveMeta(metaWithSink)
    const { emit, metaLoaded, rerender } = renderEmitter({ token: 'token-a' })
    await metaLoaded()
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents')
      .mockRejectedValue(new CubeQueryError('Queue full', 503))
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    emit('dashboard.view', VIEW)
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenCalledTimes(1)
    rerender({ token: 'token-b' })

    await vi.advanceTimersByTimeAsync(1499)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
    expect(send.mock.contexts[1]).toBe(send.mock.contexts[0])

    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('cancels a delayed retry when a different batch gets a 404', async () => {
    serveMeta(metaWithSink)
    const { emit, metaLoaded } = renderEmitter()
    await metaLoaded()
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents')
      .mockRejectedValueOnce(new CubeQueryError('Queue full', 503))
      .mockRejectedValueOnce(new CubeQueryError('Not found', 404))
      .mockResolvedValue(undefined)
    vi.useFakeTimers()

    emit('dashboard.view', VIEW)
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenCalledTimes(1)

    emit('portlet.export', EXPORT)
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([401, 403, 429])('never schedules a delayed retry after a %i refusal', async status => {
    serveMeta(metaWithSink)
    const { emit, metaLoaded } = renderEmitter()
    await metaLoaded()
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents').mockRejectedValue(new CubeQueryError('Refused', status))
    vi.useFakeTimers()

    emit('dashboard.view', VIEW)
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('takes client context when the event is captured, not when it is sent', async () => {
    const meta = createHeldMetaHandler(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(meta.handler, events.handler)
    let sessionId = 'session-1'
    const { emit } = renderEmitter({ usageEvents: { getClientContext: () => ({ 'session.id': sessionId }) } })

    emit('dashboard.view', VIEW)
    sessionId = 'session-2'
    meta.release()
    await waitFor(() => expect(events.requests).toHaveLength(1))

    expect(events.requests[0].events[0].clientContext).toEqual({ 'session.id': 'session-1' })
  })

  it('drops invalid client-context entries and keeps at most the entry limit', async () => {
    serveMeta(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(events.handler)
    const numbered = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`key.${i}`, `value-${i}`]))
    const { emit, metaLoaded } = renderEmitter({
      usageEvents: {
        getClientContext: () => ({
          'session.id': 'session-1',
          'page.path': '',
          referrer: undefined,
          campaign: null,
          ['k'.repeat(USAGE_EVENT_LIMITS.maxClientContextKeyLength + 1)]: 'value',
          long: 'v'.repeat(USAGE_EVENT_LIMITS.maxClientContextValueLength + 1),
          'session\n.id': 'bad key',
          control: 'bad\nvalue',
          ...numbered
        })
      }
    })
    await metaLoaded()

    emit('dashboard.view', VIEW)
    await waitFor(() => expect(events.requests).toHaveLength(1))

    expect(events.requests[0].events[0].clientContext).toEqual({
      'session.id': 'session-1',
      'key.0': 'value-0',
      'key.1': 'value-1',
      'key.2': 'value-2',
      'key.3': 'value-3',
      'key.4': 'value-4',
      'key.5': 'value-5',
      'key.6': 'value-6'
    })
  })

  it.each([
    ['getClientContext throws', () => { throw new Error('analytics not ready') }],
    ['the context throws when read', () => ({
      get 'session.id'(): string { throw new Error('analytics not ready') }
    })]
  ])('sends the event without client context and logs no console error when %s', async (_label, getClientContext) => {
    const consoleError = vi.spyOn(console, 'error')
    serveMeta(metaWithSink)
    const events = createUsageEventsHandler()
    server.use(events.handler)
    const { emit, metaLoaded } = renderEmitter({ usageEvents: { getClientContext } })
    await metaLoaded()

    emit('dashboard.view', VIEW)
    await waitFor(() => expect(events.requests).toHaveLength(1))

    expect(events.requests[0].events[0]).not.toHaveProperty('clientContext')
    expect(events.requests[0].events[0].name).toBe('dashboard.view')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('logs no console error when the server refuses or never answers', async () => {
    const consoleError = vi.spyOn(console, 'error')
    serveMeta(metaWithSink)
    const events = createUsageEventsHandler(['network-error', 500, 401, 403, 429, 404])
    server.use(events.handler)
    const { emit, metaLoaded } = renderEmitter()
    await metaLoaded()

    for (const expected of [2, 3, 4, 5, 6]) {
      emit('dashboard.view', VIEW)
      await waitFor(() => expect(events.requests).toHaveLength(expected))
      await settle()
    }

    expect(consoleError).not.toHaveBeenCalled()
  })
})
