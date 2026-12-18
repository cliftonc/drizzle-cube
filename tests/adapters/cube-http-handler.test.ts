import { describe, it, expect, vi } from 'vitest'
import { createCubeHttpHandler } from '../../src/adapters/core'
import type { HttpPort } from '../../src/adapters/core'
import { QueryValidationError, USAGE_EVENT_ATTRIBUTE } from '../../src/server'
import type { UsageEventRequestContext, UsageEventsOptions } from '../../src/server'
import { UsageEventRegistry, usageEventRegistryKey } from '../../src/server/usage-events/registry'
import {
  batchClaimingUser,
  oversizedBatch,
  recordedUserIds,
  recordingUsageEvents,
  tooManyEventsBatch,
  unknownEventBatch,
  viewEvent
} from '../helpers/usage-events'

/**
 * Unit tests for the framework-agnostic REST /load core.
 * No server, no DB — a stub semanticLayer and a fake port exercise the flow.
 */

/** Minimal stub of the bits of SemanticLayerCompiler the load core touches. */
function createStubSemanticLayer(overrides: Record<string, any> = {}) {
  return {
    getEngineType: () => 'postgres',
    validateQuery: vi.fn(() => ({ isValid: true, errors: [] })),
    executeMultiCubeQuery: vi.fn(async () => ({ data: [{ 'Employees.count': 5 }], annotation: { measures: {} } })),
    usageEvents: new UsageEventRegistry(),
    ...overrides
  } as any
}

/** Records send() calls and exposes headers/body/query for the handler to read. */
function createFakePort(opts: {
  headers?: Record<string, string>
  body?: unknown
  queryParams?: Record<string, string>
} = {}): HttpPort<{ status: number; body: unknown }> & {
  sent: Array<{ status: number; body: unknown }>
  headersSet: Record<string, string>
} {
  const sent: Array<{ status: number; body: unknown }> = []
  const headersSet: Record<string, string> = {}
  return {
    sent,
    headersSet,
    setHeader: (name: string, value: string) => { headersSet[name] = value },
    getHeader: (name: string) => opts.headers?.[name.toLowerCase()],
    getBody: async () => opts.body,
    getQueryParam: (name: string) => opts.queryParams?.[name],
    send: (status: number, body: unknown) => {
      const result = { status, body }
      sent.push(result)
      return result
    }
  }
}

describe('createCubeHttpHandler — REST /load core', () => {
  const baseSecurityContext = { organisationId: 'org1' }
  const getBaseSC = async () => baseSecurityContext

  it('POST happy path returns a 200 Cube.js envelope', async () => {
    const semanticLayer = createStubSemanticLayer()
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })
    const port = createFakePort({ body: { measures: ['Employees.count'] } })

    await handler.handleLoadPost(port, getBaseSC)

    expect(port.sent).toHaveLength(1)
    expect(port.sent[0].status).toBe(200)
    const envelope = port.sent[0].body as any
    expect(envelope.queryType).toBe('regularQuery')
    expect(envelope.results[0].data).toEqual([{ 'Employees.count': 5 }])
  })

  it('POST validation failure returns a 400 without executing', async () => {
    const semanticLayer = createStubSemanticLayer({
      validateQuery: vi.fn(() => ({ isValid: false, errors: ['Unknown member Foo.bar'] }))
    })
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })
    const port = createFakePort({ body: { measures: ['Foo.bar'] } })

    await handler.handleLoadPost(port, getBaseSC)

    expect(port.sent).toHaveLength(1)
    expect(port.sent[0].status).toBe(400)
    expect((port.sent[0].body as any).error).toContain('Query validation failed')
    expect(semanticLayer.executeMultiCubeQuery).not.toHaveBeenCalled()
  })

  it('GET happy path parses the query param and returns a 200 envelope', async () => {
    const semanticLayer = createStubSemanticLayer()
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })
    const port = createFakePort({
      queryParams: { query: JSON.stringify({ measures: ['Employees.count'] }) }
    })

    await handler.handleLoadGet(port, getBaseSC)

    expect(port.sent[0].status).toBe(200)
    expect(semanticLayer.executeMultiCubeQuery).toHaveBeenCalledWith(
      { measures: ['Employees.count'] },
      expect.anything(),
      expect.anything()
    )
  })

  it('GET with missing query param returns 400 "Query parameter is required"', async () => {
    const semanticLayer = createStubSemanticLayer()
    const onError = vi.fn()
    const handler = createCubeHttpHandler({ semanticLayer, onError })
    const port = createFakePort({ queryParams: {} })

    await handler.handleLoadGet(port, getBaseSC)

    expect(port.sent[0].status).toBe(400)
    expect((port.sent[0].body as any).error).toBe('Query parameter is required')
    expect(semanticLayer.executeMultiCubeQuery).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('GET with invalid JSON returns 400 "Invalid JSON in query parameter"', async () => {
    const semanticLayer = createStubSemanticLayer()
    const onError = vi.fn()
    const handler = createCubeHttpHandler({ semanticLayer, onError })
    const port = createFakePort({ queryParams: { query: '{not valid json' } })

    await handler.handleLoadGet(port, getBaseSC)

    expect(port.sent[0].status).toBe(400)
    expect((port.sent[0].body as any).error).toBe('Invalid JSON in query parameter')
    expect(semanticLayer.executeMultiCubeQuery).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('a thrown executor error returns 500 and calls onError exactly once', async () => {
    const boom = new Error('connection refused')
    const semanticLayer = createStubSemanticLayer({
      executeMultiCubeQuery: vi.fn(async () => { throw boom })
    })
    const onError = vi.fn()
    const handler = createCubeHttpHandler({ semanticLayer, onError })
    const port = createFakePort({ body: { measures: ['Employees.count'] } })

    await handler.handleLoadPost(port, getBaseSC)

    expect(port.sent[0].status).toBe(500)
    expect((port.sent[0].body as any).error).toBe('connection refused')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(boom)
  })

  it('merges the X-DC-Locale header into the security context the executor receives', async () => {
    const semanticLayer = createStubSemanticLayer()
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })
    const port = createFakePort({
      body: { measures: ['Employees.count'] },
      headers: { 'x-dc-locale': 'nl-NL' }
    })

    await handler.handleLoadPost(port, getBaseSC)

    const [, securityContext] = semanticLayer.executeMultiCubeQuery.mock.calls[0]
    expect(securityContext).toMatchObject({ organisationId: 'org1', locale: 'nl-NL' })
  })
})

describe('createCubeHttpHandler — tenant scoping and cache headers', () => {
  const securityContext = { organisationId: 'org1' }
  const getBaseSC = async () => securityContext

  it('resolves the security context for /meta and returns that tenant\'s cubes', async () => {
    const semanticLayer = createStubSemanticLayer({
      getMetadata: vi.fn(() => [{ name: 'Employees', measures: [], dimensions: [] }])
    })
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })
    const port = createFakePort()

    await handler.handleMetaGet(port, getBaseSC)

    // /meta never touched the extractor before this release.
    expect(semanticLayer.getMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ organisationId: 'org1' })
    )
    expect(port.sent[0].status).toBe(200)
    expect((port.sent[0].body as any).cubes).toHaveLength(1)
  })

  it('sets Cache-Control: private, no-store on every REST response', async () => {
    const semanticLayer = createStubSemanticLayer({
      getMetadata: vi.fn(() => []),
      generateMultiCubeSQL: vi.fn(async () => ({ sql: 'SELECT 1', params: [] })),
      dryRun: vi.fn(async () => ({ sql: 'SELECT 1', params: [] })),
      explainQuery: vi.fn(async () => ({ plan: [] }))
    })
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })
    const body = { measures: ['Employees.count'] }

    const calls: Array<[string, () => Promise<unknown>]> = []
    const ports: Record<string, ReturnType<typeof createFakePort>> = {}
    for (const name of ['load', 'meta', 'sql', 'dryRun', 'batch', 'explain']) {
      ports[name] = createFakePort({ body: name === 'batch' ? { queries: [body] } : body })
    }
    calls.push(['load', () => handler.handleLoadPost(ports.load, getBaseSC)])
    calls.push(['meta', () => handler.handleMetaGet(ports.meta, getBaseSC)])
    calls.push(['sql', () => handler.handleSqlPost(ports.sql, getBaseSC)])
    calls.push(['dryRun', () => handler.handleDryRunPost(ports.dryRun, getBaseSC)])
    calls.push(['batch', () => handler.handleBatchPost(ports.batch, getBaseSC)])
    calls.push(['explain', () => handler.handleExplainPost(ports.explain, getBaseSC)])

    for (const [, invoke] of calls) await invoke()

    // Tenant-scoped data must never be heuristically cached by a shared cache.
    for (const [name] of calls) {
      expect(ports[name].headersSet['Cache-Control'], `${name} response`).toBe('private, no-store')
    }
  })

  it('sets the cache header on error responses too', async () => {
    const semanticLayer = createStubSemanticLayer({
      validateQuery: vi.fn(() => ({ isValid: false, errors: ['nope'] }))
    })
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })
    const port = createFakePort({ body: { measures: ['Foo.bar'] } })

    await handler.handleLoadPost(port, getBaseSC)

    expect(port.sent[0].status).toBe(400)
    expect(port.headersSet['Cache-Control']).toBe('private, no-store')
  })
})

describe('createCubeHttpHandler — x-cache-max-age', () => {
  const getBaseSC = async () => ({ organisationId: 'org1' })
  const query = { measures: ['Employees.count'] }

  /** Run one request through the named endpoint and return the ExecutionOptions it passed. */
  async function optionsFor(endpoint: 'loadPost' | 'loadGet' | 'batch', headers: Record<string, string>) {
    const semanticLayer = createStubSemanticLayer()
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })
    if (endpoint === 'loadPost') {
      await handler.handleLoadPost(createFakePort({ body: query, headers }), getBaseSC)
    } else if (endpoint === 'loadGet') {
      await handler.handleLoadGet(
        createFakePort({ queryParams: { query: JSON.stringify(query) }, headers }),
        getBaseSC
      )
    } else {
      await handler.handleBatchPost(createFakePort({ body: { queries: [query, query] }, headers }), getBaseSC)
    }
    const calls = semanticLayer.executeMultiCubeQuery.mock.calls
    expect(calls.length).toBeGreaterThan(0)
    return calls.map((call: unknown[]) => call[2])
  }

  for (const endpoint of ['loadPost', 'loadGet', 'batch'] as const) {
    describe(endpoint, () => {
      it('maps the header (seconds) to maxAgeMs', async () => {
        for (const [value, maxAgeMs] of [['30', 30000], ['0', 0]] as const) {
          for (const options of await optionsFor(endpoint, { 'x-cache-max-age': value })) {
            expect(options, `x-cache-max-age: ${value}`).toEqual(expect.objectContaining({ maxAgeMs }))
          }
        }
      })

      it('ignores invalid values', async () => {
        for (const value of ['-5', '1.5', 'abc', '', '10s', '1e3']) {
          for (const options of await optionsFor(endpoint, { 'x-cache-max-age': value })) {
            expect(options?.maxAgeMs, `x-cache-max-age: ${JSON.stringify(value)}`).toBeUndefined()
          }
        }
      })

      it('sends no max-age when neither header is present', async () => {
        for (const options of await optionsFor(endpoint, {})) {
          expect(options?.maxAgeMs).toBeUndefined()
        }
      })

      // Precedence (skipCache wins) is resolved by the result cache; see cache-max-age.test.ts
      it('forwards both x-cache-control: no-cache and max-age', async () => {
        for (const options of await optionsFor(endpoint, { 'x-cache-max-age': '60', 'x-cache-control': 'no-cache' })) {
          expect(options).toEqual({ skipCache: true, maxAgeMs: 60000 })
        }
      })
    })
  }
})

describe('createCubeHttpHandler — the reasons of a refused query', () => {
  const getBaseSC = async () => ({ organisationId: 'org1' })
  const query = { measures: ['Employees.count'], filters: [{ member: 'Employees.name', operator: 'equals', values: [] }] }
  const reasons = [{ code: 'server.validation.query.filterValuesRequired', members: ['Employees.name'], operator: 'equals' }]
  const message = "Filter on 'Employees.name' needs a value"

  function createRefusingHandler() {
    return createCubeHttpHandler({
      semanticLayer: createStubSemanticLayer({
        validateQuery: vi.fn(() => ({ isValid: false, errors: [message], issues: [], reasons })),
        executeMultiCubeQuery: vi.fn(async () => {
          throw new QueryValidationError(`Query validation failed: ${message}`, [], reasons)
        })
      }),
      onError: vi.fn()
    })
  }

  it.each<[string, 'handleLoadPost' | 'handleSqlPost' | 'handleDryRunPost' | 'handleExplainPost']>([
    ['/load', 'handleLoadPost'],
    ['/sql', 'handleSqlPost'],
    ['/dry-run', 'handleDryRunPost'],
    ['/explain', 'handleExplainPost']
  ])('should answer 400 on %s with the reasons beside the message', async (_endpoint, handle) => {
    const port = createFakePort({ body: query })

    await createRefusingHandler()[handle](port, getBaseSC)

    expect(port.sent).toHaveLength(1)
    expect(port.sent[0].status).toBe(400)
    expect(port.sent[0].body).toMatchObject({ error: expect.stringContaining(message), reasons })
  })

  it('should put the reasons on the refused entry of a batch', async () => {
    const port = createFakePort({ body: { queries: [query] } })

    await createRefusingHandler().handleBatchPost(port, getBaseSC)

    expect(port.sent[0].status).toBe(200)
    expect((port.sent[0].body as { results: unknown[] }).results).toEqual([
      expect.objectContaining({ success: false, reasons })
    ])
  })

  it('should send no reasons with an error that is not a refused query', async () => {
    const port = createFakePort({ queryParams: {} })

    await createRefusingHandler().handleLoadGet(port, getBaseSC)

    expect(port.sent[0].status).toBe(400)
    expect(port.sent[0].body).not.toHaveProperty('reasons')
  })
})

describe('createCubeHttpHandler — a query the planner refuses', () => {
  const getBaseSC = async () => ({ organisationId: 'org1' })
  const query = { measures: ['Departments.totalBudget', 'Employees.count'], dimensions: ['Missing.name'] }
  const reasons = [{ code: 'server.errors.noJoinPath', members: [] }]
  const refuse = async () => {
    throw new QueryValidationError("No join path to Missing", [], reasons)
  }

  it.each<[string, 'handleLoadPost' | 'handleSqlPost' | 'handleExplainPost']>([
    ['/load', 'handleLoadPost'],
    ['/sql', 'handleSqlPost'],
    ['/explain', 'handleExplainPost']
  ])('should answer 400 on %s with the reasons, not 500', async (_endpoint, handle) => {
    const onError = vi.fn()
    const handler = createCubeHttpHandler({
      semanticLayer: createStubSemanticLayer({
        validateQuery: vi.fn(() => ({ isValid: true, errors: [], issues: [], reasons: [] })),
        executeMultiCubeQuery: vi.fn(refuse),
        generateMultiCubeSQL: vi.fn(refuse),
        explainQuery: vi.fn(refuse)
      }),
      onError
    })
    const port = createFakePort({ body: query })

    await handler[handle](port, getBaseSC)

    expect(port.sent).toHaveLength(1)
    expect(port.sent[0].status).toBe(400)
    expect(port.sent[0].body).toMatchObject({ error: expect.stringContaining('Missing'), reasons })
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('createCubeHttpHandler — the explain body', () => {
  const getBaseSC = async () => ({ organisationId: 'org1' })
  const query = { measures: ['Employees.count'] }
  const options = { analyze: true }

  it.each([
    ['a nested query', { query, options }],
    ['a direct query', { ...query, options }]
  ])('should validate and explain %s apart from its options', async (_shape, body) => {
    const semanticLayer = createStubSemanticLayer({ explainQuery: vi.fn(async () => ({ plan: [] })) })
    const handler = createCubeHttpHandler({ semanticLayer, onError: vi.fn() })

    await handler.handleExplainPost(createFakePort({ body }), getBaseSC)

    expect(semanticLayer.validateQuery).toHaveBeenCalledWith(query, expect.anything(), { buildSQL: false })
    expect(semanticLayer.explainQuery).toHaveBeenCalledWith(query, expect.anything(), options)
  })
})

describe('createCubeHttpHandler — POST /events', () => {
  const A = USAGE_EVENT_ATTRIBUTE
  const securityContext = { organisationId: 'org1', userId: 'user-1' }
  const getBaseSC = async () => securityContext

  /** A port for a request that declares a JSON body, as the browser emitter sends it. */
  function jsonPort(request: { body?: unknown; headers?: Record<string, string> } = {}) {
    return createFakePort({ ...request, headers: { 'content-type': 'application/json', ...request.headers } })
  }

  function handlerWith(options?: UsageEventsOptions) {
    const usageEvents = new UsageEventRegistry(options)
    const handler = createCubeHttpHandler({
      semanticLayer: createStubSemanticLayer({
        usageEvents,
        [usageEventRegistryKey]: usageEvents,
        getMetadata: vi.fn(() => [])
      }),
      onError: vi.fn()
    })
    return { handler, usageEvents }
  }

  it('answers 202 and delivers the batch with identity from the security context, not the payload', async () => {
    const { options, batches } = recordingUsageEvents()
    const { handler, usageEvents } = handlerWith(options)
    const port = jsonPort({ body: batchClaimingUser('someone-else') })

    await handler.handleEventsPost(port, getBaseSC)
    await usageEvents.drain()

    expect(port.sent).toEqual([{ status: 202, body: { accepted: 1 } }])
    expect(port.headersSet['Cache-Control']).toBe('private, no-store')
    expect(recordedUserIds(batches)).toEqual(['user-1'])
    expect(batches[0][0]).toMatchObject({ source: 'browser', attributes: { [A.tenantId]: 'org1' } })
  })

  it('answers before any sink has finished', async () => {
    let release = () => {}
    const sinkDone = new Promise<void>((resolve) => { release = resolve })
    const { handler, usageEvents } = handlerWith({
      sinks: [{ name: 'slow', handle: () => sinkDone }],
      identify: () => ({})
    })
    const port = jsonPort({ body: { events: [viewEvent()] } })

    // Well inside the sink timeout, so a handler that waits for the sink loses the race
    const answered = await Promise.race([
      handler.handleEventsPost(port, getBaseSC).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 100))
    ])

    expect(answered).toBe(true)
    expect(port.sent[0].status).toBe(202)
    release()
    await usageEvents.drain()
  })

  it('authenticates before trying to read the JSON body', async () => {
    const { handler } = handlerWith(recordingUsageEvents().options)
    const port = jsonPort()
    const readBody = vi.spyOn(port, 'getBody')
    const getSecurityContext = vi.fn(() => { throw new Error('Authentication failed') })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await handler.handleEventsPost(port, getSecurityContext)

      expect(response).toMatchObject({ status: 500, body: { error: 'Authentication failed' } })
      expect(getSecurityContext).toHaveBeenCalledOnce()
      expect(readBody).not.toHaveBeenCalled()
      expect(port.headersSet['Cache-Control']).toBe('private, no-store')
    } finally {
      log.mockRestore()
    }
  })

  it('returns 503 when the batch cannot enter the dispatch queue', async () => {
    let release = () => {}
    const pending = new Promise<void>((resolve) => { release = resolve })
    const { handler, usageEvents } = handlerWith({
      sinks: [{ name: 'slow', handle: () => pending }],
      identify: () => ({}),
      maxInFlightDispatches: 1,
      onError: () => {}
    })
    try {
      const first = await handler.handleEventsPost(jsonPort({ body: { events: [viewEvent()] } }), getBaseSC)
      const second = await handler.handleEventsPost(jsonPort({ body: { events: [viewEvent()] } }), getBaseSC)

      expect(first.status).toBe(202)
      expect(second).toMatchObject({ status: 503, body: { error: 'Usage-event dispatch is at capacity' } })
    } finally {
      release()
      await usageEvents.drain()
    }
  })

  it.each([
    ['an unknown event name', unknownEventBatch, 'dashboard.deleted'],
    ['a body without an events array', { event: viewEvent() }, 'events']
  ])('answers 400 for %s and dispatches nothing', async (_label, body, mentioned) => {
    const { options, batches } = recordingUsageEvents()
    const { handler, usageEvents } = handlerWith(options)
    const port = jsonPort({ body })

    await handler.handleEventsPost(port, getBaseSC)
    await usageEvents.drain()

    expect(port.sent[0].status).toBe(400)
    expect((port.sent[0].body as { error: string }).error).toContain(mentioned)
    expect(batches).toEqual([])
  })

  it.each([
    ['a declared content-length over the byte bound', {
      body: { events: [viewEvent()] },
      headers: { 'content-length': String(64 * 1024 + 1) }
    }],
    ['a parsed body over the byte bound', { body: oversizedBatch }],
    ['more events than the count bound', { body: tooManyEventsBatch }]
  ])('answers 413 for %s and dispatches nothing', async (_label, request) => {
    const { options, batches } = recordingUsageEvents()
    const { handler, usageEvents } = handlerWith(options)
    const port = jsonPort(request)

    await handler.handleEventsPost(port, getBaseSC)
    await usageEvents.drain()

    expect(port.sent[0].status).toBe(413)
    expect(batches).toEqual([])
  })

  it.each([
    ['no content type', {}],
    ['a text/plain body, as a cross-site form or sendBeacon sends', { 'content-type': 'text/plain;charset=UTF-8' }]
  ])('answers 415 for %s and dispatches nothing', async (_label, headers) => {
    const { options, batches } = recordingUsageEvents()
    const { handler, usageEvents } = handlerWith(options)
    const port = createFakePort({ body: { events: [viewEvent()] }, headers })

    const getSecurityContext = vi.fn(getBaseSC)
    await handler.handleEventsPost(port, getSecurityContext)
    await usageEvents.drain()

    expect(port.sent[0].status).toBe(415)
    expect(getSecurityContext).not.toHaveBeenCalled()
    expect(batches).toEqual([])
  })

  it('accepts a JSON content type with a charset parameter', async () => {
    const { options, batches } = recordingUsageEvents()
    const { handler, usageEvents } = handlerWith(options)
    const port = jsonPort({ body: { events: [viewEvent()] }, headers: { 'content-type': 'Application/JSON; charset=utf-8' } })

    await handler.handleEventsPost(port, getBaseSC)
    await usageEvents.drain()

    expect(port.sent[0].status).toBe(202)
    expect(batches).toHaveLength(1)
  })

  it('answers 429 when allowRequest refuses, after showing it the security context and request headers', async () => {
    const allowRequest = vi.fn(async (_context: UsageEventRequestContext) => false)
    const { options, batches } = recordingUsageEvents({ allowRequest })
    const { handler, usageEvents } = handlerWith(options)
    const port = jsonPort({ body: { events: [viewEvent()] }, headers: { 'x-forwarded-for': '203.0.113.7' } })

    await handler.handleEventsPost(port, getBaseSC)
    await usageEvents.drain()

    expect(port.sent[0].status).toBe(429)
    expect(batches).toEqual([])
    const [context] = allowRequest.mock.calls[0]
    expect(context.securityContext).toMatchObject(securityContext)
    expect(context.getHeader('x-forwarded-for')).toBe('203.0.113.7')
  })

  it('answers 404 with no sink registered, and /meta carries no usageEvents field', async () => {
    const { handler } = handlerWith()
    const events = jsonPort({ body: { events: [viewEvent()] } })
    const meta = createFakePort()

    await handler.handleEventsPost(events, getBaseSC)
    await handler.handleMetaGet(meta, getBaseSC)

    expect(events.sent[0].status).toBe(404)
    expect(meta.sent[0].body).not.toHaveProperty('usageEvents')
  })

  it('lists the supported event names and schema versions in /meta when a sink is registered', async () => {
    const { handler } = handlerWith(recordingUsageEvents().options)
    const meta = createFakePort()

    await handler.handleMetaGet(meta, getBaseSC)

    expect((meta.sent[0].body as { usageEvents?: unknown }).usageEvents).toEqual({
      events: {
        'dashboard.view': [1],
        'dashboard.filter_change': [1],
        'portlet.export': [1]
      }
    })
  })
})
