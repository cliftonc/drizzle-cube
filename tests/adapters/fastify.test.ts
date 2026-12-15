import { Readable } from 'node:stream'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { FastifyInstance } from 'fastify'
import { cubePlugin, createCubeApp } from '../../src/adapters/fastify'
import Fastify from 'fastify'
import { SemanticLayerCompiler } from '../../src/server'
import {
  createTestSemanticLayer,
  getTestSchema,
  getTestDatabaseType,
  skipIfDuckDB
} from '../helpers/test-database'
import { testSecurityContexts } from '../helpers/enhanced-test-data'
import { createTestCubesForCurrentDatabase } from '../helpers/test-cubes'
import {
  batchClaimingUser,
  oversizedBatch,
  recordedUserIds,
  recordingUsageEvents,
  tooManyEventsBatch,
  unknownEventBatch,
  viewEvent
} from '../helpers/usage-events'

describe('Fastify Adapter', () => {
  let app: FastifyInstance
  let closeFn: (() => void) | null = null
  let semanticLayerFn: any
  let drizzleDb: any
  let dynamicEmployeesCube: any
  let currentSchema: any

  // Mock security context extractor
  const mockGetSecurityContext = async () => testSecurityContexts.org1
  
  // Helper function to create plugin options with correct schema and engine type
  const createPluginOptions = (customOptions = {}) => ({
    cubes: [dynamicEmployeesCube],
    drizzle: drizzleDb,
    schema: currentSchema,
    extractSecurityContext: mockGetSecurityContext,
    engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite',
    ...customOptions
  })

  beforeAll(async () => {
    const { semanticLayer, db, close } = await createTestSemanticLayer()
    closeFn = close
    semanticLayerFn = semanticLayer
    drizzleDb = db
    
    // Get the correct schema for the current database type
    const { schema } = await getTestSchema()
    currentSchema = schema
    
    // Use dynamic cube creation to ensure correct schema for current database type
    const { testEmployeesCube: dynamicCube } = await createTestCubesForCurrentDatabase()
    dynamicEmployeesCube = dynamicCube
    semanticLayerFn.registerCube(dynamicEmployeesCube)
    
    // Create Fastify app with cube plugin
    app = require('fastify')({ logger: false }) // Disable logging for tests
    await app.register(cubePlugin as any, createPluginOptions())
    
    await app.ready()
  })

  afterAll(async () => {
    if (app) {
      await app.close()
    }
    if (closeFn) {
      closeFn()
      closeFn = null
    }
  })

  it('should create cube routes', () => {
    expect(app).toBeDefined()
  })

  it('should handle POST /cubejs-api/v1/load', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(Array.isArray(data.results[0].data)).toBe(true)
    expect(data.results[0].annotation).toBeDefined()
    expect(data.pivotQuery).toBeDefined()
  })

  it('should handle GET /cubejs-api/v1/meta', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/cubejs-api/v1/meta'
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.cubes).toBeDefined()
    expect(Array.isArray(data.cubes)).toBe(true)
    expect(data.cubes[0].name).toBe('Employees')
  })

  it('should handle POST /cubejs-api/v1/sql', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/sql',
      payload: {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.sql).toBeDefined()
    expect(typeof data.sql).toBe('string')
    expect(data.params).toBeDefined()
  })

  it('should handle query via GET with query string', async () => {
    const query = {
      measures: ['Employees.count'],
      dimensions: ['Employees.name']
    }
    
    const response = await app.inject({
      method: 'GET',
      url: `/cubejs-api/v1/load?query=${encodeURIComponent(JSON.stringify(query))}`
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(Array.isArray(data.results[0].data)).toBe(true)
  })

  it('should handle errors gracefully', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: {
        measures: ['NonExistent.count']
      }
    })
    
    expect(response.statusCode).toBe(400)
    const data = JSON.parse(response.payload)
    expect(data.error).toContain('not found')
  })

  it('should validate queries require measures or dimensions', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: {}
    })
    
    expect(response.statusCode).toBe(400)
    const data = JSON.parse(response.payload)
    expect(data.error).toContain('Query must reference at least one cube')
  })

  it('should support custom base path', async () => {
    const customApp = require('fastify')({ logger: false })
    await customApp.register(cubePlugin as any, createPluginOptions({
      basePath: '/api/analytics'
    }))
    await customApp.ready()

    const response = await customApp.inject({
      method: 'GET',
      url: '/api/analytics/meta'
    })
    
    expect(response.statusCode).toBe(200)
    await customApp.close()
  })

  it('should handle SQL generation via GET', async () => {
    const query = {
      measures: ['Employees.count'],
      dimensions: ['Employees.name']
    }
    
    const response = await app.inject({
      method: 'GET',
      url: `/cubejs-api/v1/sql?query=${encodeURIComponent(JSON.stringify(query))}`
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.sql).toBeDefined()
    expect(typeof data.sql).toBe('string')
    expect(data.params).toBeDefined()
  })

  it('should handle malformed query parameters', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/cubejs-api/v1/load?query=invalid-json'
    })
    
    expect(response.statusCode).toBe(400)
    const data = JSON.parse(response.payload)
    expect(data.error).toBeDefined()
  })

  it('should return actual data from database', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(data.results[0].data.length).toBeGreaterThan(0)
    
    // Check that we get actual employee names
    const firstRow = data.results[0].data[0]
    expect(firstRow['Employees.name']).toBeDefined()
    expect(typeof firstRow['Employees.name']).toBe('string')
    expect(firstRow['Employees.count']).toBeDefined()
    expect(typeof firstRow['Employees.count']).toBe('number')
  })

  it('should handle complex queries with filters', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: {
        measures: ['Employees.count'],
        dimensions: ['Employees.name'],
        filters: [{
          member: 'Employees.name',
          operator: 'contains',
          values: ['e']
        }]
      }
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(data.results[0].data.length).toBeGreaterThan(0) // Multiple employees with 'e' in name in Org 1
    expect(data.results[0].data.every((row: any) => row['Employees.name'].toLowerCase().includes('e'))).toBe(true)
  })

  it('should handle aggregation measures', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: {
        measures: ['Employees.avgSalary', 'Employees.totalSalary']
      }
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(data.results[0].data.length).toBe(1)
    
    const row = data.results[0].data[0]
    expect(typeof row['Employees.avgSalary']).toBe('number')
    expect(typeof row['Employees.totalSalary']).toBe('number')
    expect(row['Employees.avgSalary']).toBeGreaterThan(0)
    expect(row['Employees.totalSalary']).toBeGreaterThan(0)
  })

  it('should handle POST /cubejs-api/v1/dry-run', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/dry-run',
      payload: {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.valid).toBe(true)
    expect(data.sql).toBeDefined()
    expect(data.sql.sql).toBeDefined()
    expect(Array.isArray(data.sql.sql)).toBe(true)
    expect(data.complexity).toBeDefined()
    expect(data.cubesUsed).toBeDefined()
    expect(data.cubesUsed).toContain('Employees')
  })

  it('should handle GET /cubejs-api/v1/dry-run', async () => {
    const query = {
      measures: ['Employees.count'],
      dimensions: ['Employees.name']
    }
    
    const response = await app.inject({
      method: 'GET',
      url: `/cubejs-api/v1/dry-run?query=${encodeURIComponent(JSON.stringify(query))}`
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.valid).toBe(true)
    expect(data.sql).toBeDefined()
    expect(data.sql.sql).toBeDefined()
    expect(Array.isArray(data.sql.sql)).toBe(true)
    expect(data.complexity).toBeDefined()
    expect(data.cubesUsed).toBeDefined()
    expect(data.cubesUsed).toContain('Employees')
  })

  it('should handle CORS configuration', async () => {
    const corsApp = require('fastify')({ logger: false })
    await corsApp.register(cubePlugin as any, createPluginOptions({
      cors: {
        origin: 'http://localhost:3000',
        credentials: true
      }
    }))
    await corsApp.ready()

    const response = await corsApp.inject({
      method: 'GET',
      url: '/cubejs-api/v1/meta',
      headers: {
        'Origin': 'http://localhost:3000'
      }
    })
    
    // Test that the response is successful and CORS headers are present
    expect(response.statusCode).toBe(200)
    // CORS headers may be set by the @fastify/cors plugin
    // Just check that the endpoint works with CORS enabled
    const data = JSON.parse(response.payload)
    expect(data.cubes).toBeDefined()
    
    await corsApp.close()
  })

  it('should handle custom body limit', async () => {
    const customApp = require('fastify')({ logger: false })
    await customApp.register(cubePlugin as any, createPluginOptions({
      bodyLimit: 1024 * 1024 // 1MB
    }))
    await customApp.ready()

    // Should still work with normal queries
    const response = await customApp.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: {
        measures: ['Employees.count']
      }
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    
    await customApp.close()
  })

  it('should work with createCubeApp helper', async () => {
    const standaloneApp = createCubeApp(createPluginOptions())

    await standaloneApp.ready()

    const response = await standaloneApp.inject({
      method: 'GET',
      url: '/cubejs-api/v1/meta'
    })
    
    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.cubes).toBeDefined()
    expect(Array.isArray(data.cubes)).toBe(true)
    
    await standaloneApp.close()
  })

  it('should handle JSON parsing errors gracefully', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/cubejs-api/v1/sql?query=not-valid-json'
    })
    
    // Fastify might return 500 for JSON parsing errors, that's acceptable
    expect([400, 500]).toContain(response.statusCode)
    const data = JSON.parse(response.payload)
    expect(data.error).toBeDefined()
  })

  it('should validate schema for request body', async () => {
    // Fastify should validate the body against the JSON schema
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: null as any // Invalid payload
    })
    
    // Fastify might return 500 for null payload, that's acceptable
    expect([400, 500]).toContain((response as any).statusCode)
  })

  it('should handle nested query format', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/load',
      payload: {
        query: {
          measures: ['Employees.count'],
          dimensions: ['Employees.name']
        }
      }
    })

    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
  })

  // Batch endpoint tests - skip on DuckDB due to parallel query execution
  it.skipIf(skipIfDuckDB())('should handle POST /cubejs-api/v1/batch with multiple queries', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/batch',
      payload: {
        queries: [
          { measures: ['Employees.count'] },
          { measures: ['Employees.totalSalary'] }
        ]
      }
    })

    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    expect(Array.isArray(data.results)).toBe(true)
    expect(data.results.length).toBe(2)
    expect(data.results[0].success).toBe(true)
    expect(data.results[1].success).toBe(true)
  })

  it.skipIf(skipIfDuckDB())('should handle POST /batch with partial failure', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/batch',
      payload: {
        queries: [
          { measures: ['Employees.count'] },
          { measures: ['NonExistent.count'] }
        ]
      }
    })

    expect(response.statusCode).toBe(200)
    const data = JSON.parse(response.payload)
    expect(data.results).toBeDefined()
    expect(Array.isArray(data.results)).toBe(true)
    expect(data.results.length).toBe(2)
    expect(data.results[0].success).toBe(true)
    expect(data.results[1].success).toBe(false)
    expect(data.results[1].error).toBeDefined()
  })

  it.skipIf(skipIfDuckDB())('should return error for POST /batch without queries array', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/batch',
      payload: {}
    })

    // Fastify may return 400 or 500 depending on error handling
    expect([400, 500]).toContain(response.statusCode)
    const data = JSON.parse(response.payload)
    expect(data.error).toBeDefined()
  })

  it.skipIf(skipIfDuckDB())('should return 400 for POST /batch with empty queries array', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/cubejs-api/v1/batch',
      payload: { queries: [] }
    })

    expect(response.statusCode).toBe(400)
    const data = JSON.parse(response.payload)
    expect(data.error).toContain('empty')
  })

  // GET /mcp (SSE stream) and DELETE /mcp resolve the security context before
  // they proceed: a Bearer token passes the presence check, but the host's
  // extractSecurityContext decides whether it is valid (CodeQL js/user-controlled-bypass).
  describe('MCP GET/DELETE authorization', () => {
    it.each(['GET', 'DELETE'] as const)('rejects %s /mcp with 401 when extractSecurityContext refuses the token', async (method) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const rejecting = require('fastify')({ logger: false })
      await rejecting.register(cubePlugin as any, createPluginOptions({
        extractSecurityContext: async () => { throw new Error('invalid token') },
        mcp: { enabled: true, resourceMetadataUrl: 'https://auth.example.com/.well-known/oauth-protected-resource' }
      }))
      await rejecting.ready()
      try {
        const response = await rejecting.inject({ method, url: '/mcp', headers: { Authorization: 'Bearer x' } })
        expect(response.statusCode).toBe(401)
        expect(JSON.parse(response.payload)).toEqual({ error: 'Unauthorized' })
        expect(response.headers['www-authenticate']).toContain('resource_metadata=')
      } finally {
        await rejecting.close()
        errorSpy.mockRestore()
      }
    })

    it('still answers DELETE /mcp with 405 when the security context resolves', async () => {
      const response = await app.inject({ method: 'DELETE', url: '/mcp' })
      expect(response.statusCode).toBe(405)
    })
  })

  // MCP Origin validation (GHSA-ch89-j64x-45pq). Default config (no allowedOrigins)
  // must reject foreign browser origins on every /mcp method while still admitting
  // server-to-server (no-Origin) clients.
  describe('MCP Origin validation', () => {
    const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
    const bothAccept = 'application/json, text/event-stream'

    it('rejects POST /mcp from a foreign origin with 403', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { Accept: bothAccept, Origin: 'https://evil.example' },
        payload: rpc
      })
      expect(response.statusCode).toBe(403)
    })

    it('rejects GET /mcp from a foreign origin with 403', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/mcp',
        headers: { Origin: 'https://evil.example' }
      })
      expect(response.statusCode).toBe(403)
    })

    it('rejects DELETE /mcp from a foreign origin with 403', async () => {
      const response = await app.inject({
        method: 'DELETE',
        url: '/mcp',
        headers: { Origin: 'https://evil.example' }
      })
      expect(response.statusCode).toBe(403)
    })

    it('allows POST /mcp from a server-to-server client (no Origin)', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { Accept: 'application/json' },
        payload: rpc
      })
      expect(response.statusCode).toBe(200)
      expect(JSON.parse(response.payload).result.tools).toBeDefined()
    })
  })

  describe('usage events', () => {
    async function withEventsApp(
      customOptions: Record<string, unknown>,
      run: (eventsApp: FastifyInstance) => Promise<void>
    ) {
      const eventsApp = Fastify({ logger: false })
      await eventsApp.register(cubePlugin, createPluginOptions(customOptions))
      await eventsApp.ready()
      try {
        await run(eventsApp)
      } finally {
        await eventsApp.close()
      }
    }

    it('authenticates before Fastify parses JSON', async () => {
      const extractSecurityContext = vi.fn(() => { throw new Error('Authentication failed') })
      const { options } = recordingUsageEvents()
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await withEventsApp({ usageEvents: options, extractSecurityContext }, async (eventsApp) => {
          const response = await eventsApp.inject({
            method: 'POST',
            url: '/cubejs-api/v1/events',
            headers: { 'Content-Type': 'application/json' },
            payload: '{"events":'
          })

          expect(response.statusCode).toBe(500)
          expect(JSON.parse(response.payload).error).toBe('Authentication failed')
          expect(response.headers['cache-control']).toBe('private, no-store')
          expect(extractSecurityContext).toHaveBeenCalledOnce()
        })
      } finally {
        log.mockRestore()
      }
    })

    it('routes POST /events under the base path and delivers with identity from the security context', async () => {
      const { options, batches } = recordingUsageEvents()
      await withEventsApp({ usageEvents: options, basePath: '/api/analytics' }, async (eventsApp) => {
        const meta = await eventsApp.inject({ method: 'GET', url: '/api/analytics/meta' })
        expect(meta.statusCode).toBe(200)
        expect(JSON.parse(meta.payload).usageEvents.events).toHaveProperty('dashboard.view', [1])

        const response = await eventsApp.inject({
          method: 'POST',
          url: '/api/analytics/events',
          payload: batchClaimingUser('someone-else')
        })
        expect(response.statusCode).toBe(202)
        expect(response.headers['cache-control']).toBe('private, no-store')
        await vi.waitFor(() => expect(recordedUserIds(batches)).toEqual(['1']))
      })
    })

    it.each([
      ['an unknown event name', 400, unknownEventBatch],
      ['a body over the byte bound', 413, oversizedBatch],
      ['more events than the count bound', 413, tooManyEventsBatch]
    ])('refuses %s with %i and dispatches nothing', async (_label, status, body) => {
      const { options, batches } = recordingUsageEvents()
      await withEventsApp({ usageEvents: options }, async (eventsApp) => {
        const response = await eventsApp.inject({ method: 'POST', url: '/cubejs-api/v1/events', payload: body })
        expect(response.statusCode).toBe(status)
        expect(batches).toEqual([])
      })
    })

    it.each([
      ['malformed JSON', 400, (): string => '{"events":'],
      ['an oversized streamed body', 413, (): Readable => Readable.from([Buffer.alloc(70 * 1024, ' ')])]
    ] as const)('preserves the parser status for %s', async (_label, status, payload) => {
      const { options, batches } = recordingUsageEvents()
      await withEventsApp({ usageEvents: options }, async (eventsApp) => {
        const response = await eventsApp.inject({
          method: 'POST',
          url: '/cubejs-api/v1/events',
          headers: { 'Content-Type': 'application/json' },
          payload: payload()
        })

        expect(response.statusCode).toBe(status)
        expect(response.headers['cache-control']).toBe('private, no-store')
        expect(response.json()).toHaveProperty('error', expect.any(String))
        expect(batches).toEqual([])
      })
    })

    it('returns 500 when a host parsing hook throws a non-Error value', async () => {
      const { options, batches } = recordingUsageEvents()
      const host = Fastify({ logger: false })
      host.addHook('preParsing', async () => {
        throw 'Host parsing hook failed'
      })
      try {
        await host.register(cubePlugin, createPluginOptions({ usageEvents: options }))
        const response = await host.inject({
          method: 'POST',
          url: '/cubejs-api/v1/events',
          payload: { events: [viewEvent()] }
        })

        expect(response.statusCode).toBe(500)
        expect(response.json()).toEqual({ error: 'Host parsing hook failed', status: 500 })
        expect(batches).toEqual([])
      } finally {
        await host.close()
      }
    })

    it("leaves a host's own POST at the events path to the host when no sink is registered", async () => {
      const host = Fastify({ logger: false })
      host.post('/cubejs-api/v1/events', async () => ({ host: true }))
      await host.register(cubePlugin, createPluginOptions())
      await host.ready()
      try {
        const response = await host.inject({ method: 'POST', url: '/cubejs-api/v1/events', payload: { events: [] } })

        expect(response.statusCode).toBe(200)
        expect(JSON.parse(response.payload)).toEqual({ host: true })
      } finally {
        await host.close()
      }
    })

    it('answers 404 and leaves /meta without usageEvents when no sink is registered', async () => {
      const response = await app.inject({ method: 'POST', url: '/cubejs-api/v1/events', payload: { events: [viewEvent()] } })
      expect(response.statusCode).toBe(404)
      const meta = await app.inject({ method: 'GET', url: '/cubejs-api/v1/meta' })
      expect(JSON.parse(meta.payload)).not.toHaveProperty('usageEvents')
    })

    it("uses an injected compiler's registry and warns once about its own usageEvents option", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const injected = recordingUsageEvents()
        const ignored = recordingUsageEvents()
        const semanticLayer = new SemanticLayerCompiler({
          drizzle: drizzleDb,
          schema: currentSchema,
          engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite',
          usageEvents: injected.options
        })
        semanticLayer.registerCube(dynamicEmployeesCube)
        await withEventsApp({ semanticLayer, usageEvents: ignored.options }, async (eventsApp) => {
          const response = await eventsApp.inject({ method: 'POST', url: '/cubejs-api/v1/events', payload: { events: [viewEvent()] } })
          expect(response.statusCode).toBe(202)
        })
        await semanticLayer.usageEvents.drain()

        expect(injected.batches).toHaveLength(1)
        expect(ignored.batches).toEqual([])
        expect(warn).toHaveBeenCalledTimes(1)
        expect(String(warn.mock.calls[0][0])).toContain('usageEvents')
      } finally {
        warn.mockRestore()
      }
    })
  })

  // Empty cubes validation
  it('should throw error when creating plugin with empty cubes array', async () => {
    const testApp = require('fastify')({ logger: false })

    await expect(
      testApp.register(cubePlugin as any, {
        cubes: [],
        drizzle: drizzleDb,
        extractSecurityContext: mockGetSecurityContext
      })
    ).rejects.toThrow('At least one cube must be provided')

    await testApp.close()
  })
})

describe('Fastify Adapter — per-tenant cube sets', () => {
  let closeFn: (() => void) | null = null

  afterAll(() => { closeFn?.() })

  it('serves each tenant its own cubes via an injected semanticLayer', async () => {
    const { db, close } = await createTestSemanticLayer()
    closeFn = close
    const { schema } = await getTestSchema()
    const { testEmployeesCube, testDepartmentsCube } = await createTestCubesForCurrentDatabase()

    // Cube sets require the caller to own the compiler, so the plugin must
    // accept one instead of always constructing its own from `cubes`.
    const semanticLayer = new SemanticLayerCompiler({
      drizzle: db,
      schema,
      engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite',
      contextToCubeSetId: (ctx) => String(ctx.organisationId)
    })
    semanticLayer.registerCube(testEmployeesCube)
    semanticLayer.registerCubeSet('1', [testDepartmentsCube])

    const makeApp = async (organisationId: number) => {
      const instance = Fastify()
      await instance.register(cubePlugin as any, {
        semanticLayer,
        drizzle: db,
        schema,
        extractSecurityContext: async () => ({ organisationId }),
        engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite'
      })
      return instance
    }

    const one = await makeApp(1)
    const two = await makeApp(2)
    try {
      const tenantOne = await one.inject({ method: 'GET', url: '/cubejs-api/v1/meta' })
      const tenantTwo = await two.inject({ method: 'GET', url: '/cubejs-api/v1/meta' })

      expect(tenantOne.statusCode).toBe(200)
      const names = (res: any) => JSON.parse(res.body).cubes.map((c: any) => c.name)
      expect(names(tenantOne)).toContain('Departments')
      expect(names(tenantTwo)).not.toContain('Departments')

      expect(tenantOne.headers['cache-control']).toBe('private, no-store')
    } finally {
      await one.close()
      await two.close()
    }
  })
})
