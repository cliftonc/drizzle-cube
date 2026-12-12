import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { CubeClient } from '../../src/client/client/CubeClient'
import type { CubeQuery, CubeResultSet, UsageEventPayload } from '../../src/client/types'
import { server } from '../client-setup/msw-server'
import { BatchCoordinator } from '../../src/client/client/BatchCoordinator'

// This is a unit test file that mocks fetch directly
// We need to close MSW server to prevent it from intercepting requests
beforeAll(() => {
  server.close()
})

afterAll(() => {
  server.listen()
})

// Mock fetch for API calls
const mockFetch = vi.fn()
global.fetch = mockFetch

describe('CubeClient', () => {
  let client: CubeClient

  beforeEach(() => {
    vi.clearAllMocks()
    client = new CubeClient(undefined, {
      apiUrl: 'http://localhost:4000/cubejs-api/v1'
    })
  })

  describe('constructor', () => {
    it('should create client with API URL', () => {
      expect(client).toBeInstanceOf(CubeClient)
    })

    it('should create client with API URL and token', () => {
      const clientWithToken = new CubeClient('test-token', {
        apiUrl: 'http://localhost:4000/cubejs-api/v1'
      })
      expect(clientWithToken).toBeInstanceOf(CubeClient)
    })
  })

  describe('load method', () => {
    it('should make GET request to /load endpoint with query param', async () => {
      const mockResponse = {
        data: [{ 'Users.count': 5 }],
        query: { measures: ['Users.count'] }
      }
      
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      })

      const query: CubeQuery = {
        measures: ['Users.count']
      }

      const result = await client.load(query)

      const expectedUrl = 'http://localhost:4000/cubejs-api/v1/load?query=' + encodeURIComponent(JSON.stringify(query))
      
      expect(mockFetch).toHaveBeenCalledWith(
        expectedUrl,
        expect.objectContaining({
          method: 'GET',
          credentials: 'include'
        })
      )

      expect(result.rawData()).toEqual(mockResponse.data)
    })

    it('should include authorization header when token is provided', async () => {
      const clientWithToken = new CubeClient('test-token', {
        apiUrl: 'http://localhost:4000/cubejs-api/v1'
      })

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ data: [], query: {} })
      })

      await clientWithToken.load({ measures: ['Users.count'] })

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          method: 'GET',
          credentials: 'include',
          headers: {
            'Authorization': 'test-token'
          }
        })
      )
    })

    it('posts long queries with every value and the same request options', async () => {
      const authorized = new CubeClient('test-token', {
        apiUrl: 'http://localhost:4000/cubejs-api/v1',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'text/plain', 'content-type': 'text/html', 'X-Tenant': 'sample' }
      })
      const query: CubeQuery = {
        dimensions: ['Users.name'],
        filters: [{ member: 'Users.name', operator: 'equals', values: Array.from({ length: 450 }, (_, i) => `value-${i}`) }],
        limit: 25
      }
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ 'Users.name': 'value-449' }] }) })

      const result = await authorized.load(query, { maxAgeSeconds: 30 })

      expect(mockFetch).toHaveBeenCalledWith('http://localhost:4000/cubejs-api/v1/load', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'test-token', 'X-Cache-Max-Age': '30', 'X-Tenant': 'sample' },
        credentials: 'same-origin',
        body: JSON.stringify({ query })
      })
      expect(result.rawData()).toEqual([{ 'Users.name': 'value-449' }])
    })

    it('should throw error when API request fails', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error'
      })

      await expect(
        client.load({ measures: ['Users.count'] })
      ).rejects.toThrow('Cube query failed: 500')
    })

    it('should carry the reasons of a refused query on the error', async () => {
      const reasons = [
        { code: 'server.validation.query.filterValuesRequired', members: ['Users.name'], operator: 'equals' }
      ]
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () => Promise.resolve(JSON.stringify({ error: 'Query validation failed', status: 400, reasons }))
      })

      await expect(
        client.load({ measures: ['Users.count'], filters: [{ member: 'Users.name', operator: 'equals', values: [] }] })
      ).rejects.toMatchObject({ name: 'CubeQueryError', status: 400, reasons })
    })
  })

  describe('batchLoad method', () => {
    const issues = [
      { source: 'dimension', member: 'Users.removed', message: "Dimension 'Users.removed' not found" }
    ]
    const reasons = [{ code: 'server.validation.query.dimensionNotFound', members: ['Users.removed'] }]

    function mockBatchResponse() {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          results: [
            { success: true, data: [{ 'Users.count': 5 }], annotation: {} },
            {
              success: false,
              error: "Dimension 'Users.removed' not found",
              issues,
              reasons,
              query: { dimensions: ['Users.removed'] }
            }
          ]
        })
      })
    }

    it('should keep the error and the validation issues of a failed query', async () => {
      mockBatchResponse()

      const [succeeded, failed] = await client.batchLoad([
        { measures: ['Users.count'] },
        { dimensions: ['Users.removed'] }
      ])

      expect(succeeded.rawData()).toEqual([{ 'Users.count': 5 }])
      expect(failed).toMatchObject({ error: "Dimension 'Users.removed' not found", issues })
    })

    it('should reject a batched query with the validation issues of its failed result', async () => {
      mockBatchResponse()
      const coordinator = new BatchCoordinator(queries => client.batchLoad(queries), 0)

      const succeeded = coordinator.register({ measures: ['Users.count'] })
      const failed = coordinator.register({ dimensions: ['Users.removed'] })

      await expect(failed).rejects.toMatchObject({ name: 'CubeQueryError', status: 400, issues })
      await expect(succeeded.then(result => result.rawData())).resolves.toEqual([{ 'Users.count': 5 }])
    })

    it('should keep the reasons of a refused query', async () => {
      mockBatchResponse()

      const [, failed] = await client.batchLoad([{ measures: ['Users.count'] }, { dimensions: ['Users.removed'] }])

      expect(failed).toMatchObject({ reasons })
    })

    it('should reject a batched query with the reasons of its refused result', async () => {
      mockBatchResponse()
      const coordinator = new BatchCoordinator(queries => client.batchLoad(queries), 0)

      coordinator.register({ measures: ['Users.count'] }).catch(() => undefined)
      const failed = coordinator.register({ dimensions: ['Users.removed'] })

      await expect(failed).rejects.toMatchObject({ name: 'CubeQueryError', reasons })
    })
  })

  describe('sql method', () => {
    it('should make GET request to /sql endpoint with query param', async () => {
      const mockResponse = {
        sql: 'SELECT COUNT(*) as "Users.count" FROM users'
      }
      
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      })

      const query: CubeQuery = {
        measures: ['Users.count']
      }

      const result = await client.sql(query)

      const expectedUrl = 'http://localhost:4000/cubejs-api/v1/sql?query=' + encodeURIComponent(JSON.stringify(query))

      expect(mockFetch).toHaveBeenCalledWith(
        expectedUrl,
        expect.objectContaining({
          method: 'GET',
          credentials: 'include'
        })
      )

      expect(result).toEqual(mockResponse)
    })
  })

  describe('meta method', () => {
    it('should make GET request to /meta endpoint', async () => {
      const mockResponse = {
        cubes: [
          {
            name: 'Users',
            measures: [{ name: 'Users.count', type: 'count' }],
            dimensions: []
          }
        ]
      }
      
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      })

      const result = await client.meta()

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:4000/cubejs-api/v1/meta',
        expect.objectContaining({
          method: 'GET',
          credentials: 'include'
        })
      )

      expect(result).toEqual(mockResponse)
    })
  })

  describe('sendEvents method', () => {
    const events: UsageEventPayload[] = [{
      name: 'dashboard.view',
      id: '6f1c2a4e-8b3d-4c5e-9f7a-1b2c3d4e5f60',
      timestamp: '2026-12-08T10:00:00.000Z',
      schemaVersion: 1,
      attributes: { 'drizzle_cube.dashboard.id': 'dash-1' }
    }]

    it('posts the events to /events with the client headers, token and credentials', async () => {
      const tokenClient = new CubeClient('token-a', {
        apiUrl: 'http://localhost:4000/cubejs-api/v1',
        headers: { 'X-Workspace': 'w1' },
        credentials: 'same-origin'
      })
      mockFetch.mockResolvedValueOnce({ ok: true, status: 202 })

      await tokenClient.sendEvents(events)

      expect(mockFetch).toHaveBeenCalledWith('http://localhost:4000/cubejs-api/v1/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workspace': 'w1', Authorization: 'token-a' },
        credentials: 'same-origin',
        body: JSON.stringify({ events })
      })
    })

    it('rejects with the status of a refused batch', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 429,
        text: () => Promise.resolve(JSON.stringify({ error: 'Too many usage-event requests' }))
      })

      await expect(client.sendEvents(events)).rejects.toMatchObject({
        name: 'CubeQueryError',
        status: 429,
        message: 'Too many usage-event requests'
      })
    })
  })

  describe('hasSameCredentials method', () => {
    const apiUrl = 'http://localhost:4000/cubejs-api/v1'

    it('matches a client built with the same URL, headers, token and credentials', () => {
      const a = new CubeClient('token-a', { apiUrl, headers: { 'X-Workspace': 'w1', 'X-DC-Locale': 'en-GB' } })
      const b = new CubeClient('token-a', { apiUrl, headers: { 'X-DC-Locale': 'en-GB', 'X-Workspace': 'w1' } })

      expect(a.hasSameCredentials(b)).toBe(true)
    })

    it('tells apart clients that differ in token, header, URL or credentials', () => {
      const base = new CubeClient('token-a', { apiUrl, headers: { 'X-Workspace': 'w1' } })

      expect(base.hasSameCredentials(new CubeClient('token-b', { apiUrl, headers: { 'X-Workspace': 'w1' } }))).toBe(false)
      expect(base.hasSameCredentials(new CubeClient('token-a', { apiUrl, headers: { 'X-Workspace': 'w2' } }))).toBe(false)
      expect(base.hasSameCredentials(new CubeClient('token-a', { apiUrl, headers: { 'X-Workspace': 'w1', 'X-Extra': '1' } }))).toBe(false)
      expect(base.hasSameCredentials(new CubeClient('token-a', { apiUrl: '/other', headers: { 'X-Workspace': 'w1' } }))).toBe(false)
      expect(base.hasSameCredentials(new CubeClient('token-a', { apiUrl, headers: { 'X-Workspace': 'w1' }, credentials: 'omit' }))).toBe(false)
    })
  })

  describe('max-age headers', () => {
    function okResponse(body: unknown) {
      return { ok: true, json: () => Promise.resolve(body) }
    }

    function headersOfCall(index = 0): Headers {
      const init: { headers: Record<string, string> } = mockFetch.mock.calls[index][1]
      return new Headers(init.headers)
    }

    const query: CubeQuery = { measures: ['Users.count'] }

    it('sends no max-age header by default', async () => {
      mockFetch.mockResolvedValueOnce(okResponse({ data: [] }))
      await client.load(query)

      const headers = headersOfCall()
      expect(headers.get('x-cache-max-age')).toBeNull()
      expect(headers.get('x-cache-control')).toBeNull()
    })

    it('sends x-cache-max-age on load', async () => {
      mockFetch.mockResolvedValueOnce(okResponse({ data: [] }))
      await client.load(query, { maxAgeSeconds: 30 })

      const headers = headersOfCall()
      expect(headers.get('x-cache-max-age')).toBe('30')
      expect(headers.get('x-cache-control')).toBeNull()
    })

    it('sends max-age 0 (and no-cache for older servers) for a bust on load', async () => {
      mockFetch.mockResolvedValueOnce(okResponse({ data: [] }))
      await client.load(query, { bustCache: true })

      const headers = headersOfCall()
      expect(headers.get('x-cache-max-age')).toBe('0')
      expect(headers.get('x-cache-control')).toBe('no-cache')
    })

    it('rounds fractional max-ages down and ignores negative ones', async () => {
      mockFetch.mockResolvedValue(okResponse({ data: [] }))
      await client.load(query, { maxAgeSeconds: 12.9 })
      await client.load(query, { maxAgeSeconds: -1 })

      expect(headersOfCall(0).get('x-cache-max-age')).toBe('12')
      expect(headersOfCall(1).get('x-cache-max-age')).toBeNull()
    })

    it('sends x-cache-max-age on batchLoad', async () => {
      mockFetch.mockResolvedValueOnce(okResponse({ results: [{ success: true, data: [] }] }))
      await client.batchLoad([query], { maxAgeSeconds: 10 })

      const [url] = mockFetch.mock.calls[0]
      expect(url).toBe('http://localhost:4000/cubejs-api/v1/batch')
      const headers = headersOfCall()
      expect(headers.get('x-cache-max-age')).toBe('10')
      expect(headers.get('content-type')).toBe('application/json')
    })

    it('sends max-age 0 for a bust on batchLoad', async () => {
      mockFetch.mockResolvedValueOnce(okResponse({ results: [{ success: true, data: [] }] }))
      await client.batchLoad([query], { bustCache: true })

      const headers = headersOfCall()
      expect(headers.get('x-cache-max-age')).toBe('0')
      expect(headers.get('x-cache-control')).toBe('no-cache')
    })
  })

  describe('result set freshness', () => {
    it('exposes lastRefreshTime and cache info from the nested response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          results: [{
            data: [],
            lastRefreshTime: '2026-10-23T10:00:30.000Z',
            cache: { hit: true, cachedAt: '2026-10-23T10:00:00.000Z', ttlMs: 300000, ttlRemainingMs: 270000 }
          }]
        })
      })

      const resultSet = await client.load({ measures: ['Users.count'] })

      expect(resultSet.lastRefreshTime?.()).toBe('2026-10-23T10:00:30.000Z')
      expect(resultSet.cacheInfo?.()?.cachedAt).toBe('2026-10-23T10:00:00.000Z')
    })
  })

  describe('subscribe (issue #271, Phase 0)', () => {
    const query: CubeQuery = { measures: ['Users.count'] }
    const calls: Array<{ error: Error | null; rows: unknown[] | null }> = []
    const callback = (error: Error | null, resultSet: CubeResultSet | null) => {
      calls.push({ error, rows: resultSet ? resultSet.rawData() : null })
    }

    function respondWith(rows: unknown[]) {
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ data: rows }) })
    }

    function maxAgeOfCall(index: number): string | undefined {
      const init: { headers: Record<string, string> } = mockFetch.mock.calls[index][1]
      return init.headers['X-Cache-Max-Age']
    }

    async function advanceSeconds(seconds: number) {
      await vi.advanceTimersByTimeAsync(seconds * 1000)
    }

    beforeEach(() => {
      vi.useFakeTimers()
      calls.length = 0
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('delivers the initial load, then refetches every 10 s with max-age 10', async () => {
      respondWith([{ n: 1 }])
      respondWith([{ n: 2 }])
      respondWith([{ n: 3 }])
      const subscription = client.subscribe(query, null, callback)

      await advanceSeconds(0)
      expect(calls).toEqual([{ error: null, rows: [{ n: 1 }] }])
      expect(maxAgeOfCall(0)).toBeUndefined()

      await advanceSeconds(9)
      expect(mockFetch).toHaveBeenCalledTimes(1)

      await advanceSeconds(1)
      expect(calls[1]).toEqual({ error: null, rows: [{ n: 2 }] })
      expect(maxAgeOfCall(1)).toBe('10')

      await advanceSeconds(10)
      expect(calls[2]).toEqual({ error: null, rows: [{ n: 3 }] })
      expect(maxAgeOfCall(2)).toBe('10')

      subscription.unsubscribe()
    })

    it('lowers the tick max-age under the age of the rows last delivered', async () => {
      // A fresh execution each time: at the next tick the rows are 10 s old
      mockFetch.mockImplementation(() => Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: [], lastRefreshTime: new Date().toISOString() })
      }))
      const subscription = client.subscribe(query, null, callback)

      await advanceSeconds(10)
      expect(maxAgeOfCall(1)).toBe('9')

      subscription.unsubscribe()
    })

    it('applies options to the initial load only', async () => {
      mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [] }) })
      const subscription = client.subscribe(query, { bustCache: true }, callback)

      await advanceSeconds(10)
      expect(maxAgeOfCall(0)).toBe('0')
      expect(maxAgeOfCall(1)).toBe('10')

      subscription.unsubscribe()
    })

    it('stops refetching on unsubscribe', async () => {
      mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [] }) })
      const subscription = client.subscribe(query, null, callback)

      await advanceSeconds(10)
      expect(mockFetch).toHaveBeenCalledTimes(2)

      subscription.unsubscribe()
      await advanceSeconds(60)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(calls).toHaveLength(2)
    })

    it('drops a result still in flight when unsubscribed', async () => {
      let resolveLoad: (value: unknown) => void = () => {}
      mockFetch.mockReturnValueOnce(new Promise(resolve => { resolveLoad = resolve }))
      const subscription = client.subscribe(query, null, callback)

      subscription.unsubscribe()
      resolveLoad({ ok: true, json: () => Promise.resolve({ data: [{ n: 1 }] }) })
      await advanceSeconds(30)

      expect(calls).toHaveLength(0)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('delivers errors to the callback and keeps refetching', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500, text: () => Promise.resolve('{"error":"boom"}') })
      respondWith([{ n: 2 }])
      const subscription = client.subscribe(query, null, callback)

      await advanceSeconds(0)
      expect(calls).toHaveLength(1)
      expect(calls[0].error).toBeInstanceOf(Error)
      expect(calls[0].error?.message).toBe('boom')
      expect(calls[0].rows).toBeNull()

      await advanceSeconds(10)
      expect(calls[1]).toEqual({ error: null, rows: [{ n: 2 }] })

      subscription.unsubscribe()
    })

    it('skips a tick while the previous load is still in flight', async () => {
      let resolveLoad: (value: unknown) => void = () => {}
      mockFetch.mockReturnValueOnce(new Promise(resolve => { resolveLoad = resolve }))
      mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [{ n: 2 }] }) })
      const subscription = client.subscribe(query, null, callback)

      await advanceSeconds(10)
      expect(mockFetch).toHaveBeenCalledTimes(1)

      resolveLoad({ ok: true, json: () => Promise.resolve({ data: [{ n: 1 }] }) })
      await advanceSeconds(10)
      expect(calls.map(call => call.rows)).toEqual([[{ n: 1 }], [{ n: 2 }]])

      subscription.unsubscribe()
    })

    it('floors the interval by minSubscribeIntervalSeconds', async () => {
      const slowClient = new CubeClient(undefined, {
        apiUrl: 'http://localhost:4000/cubejs-api/v1',
        minSubscribeIntervalSeconds: 30
      })
      mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [] }) })
      const subscription = slowClient.subscribe(query, null, callback)

      await advanceSeconds(29)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await advanceSeconds(1)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(maxAgeOfCall(1)).toBe('30')

      subscription.unsubscribe()
    })
  })
})
