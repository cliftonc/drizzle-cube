import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import express, { Express } from 'express'
import request from 'supertest'
import { createCubeRouter, mountCubeRoutes, createCubeApp } from '../../src/adapters/express'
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
  invalidEventBatches,
  paddedEventBody,
  recordedUserIds,
  recordingUsageEvents,
  viewEvent
} from '../helpers/usage-events'

describe('Express Adapter', () => {
  let app: Express
  let closeFn: (() => void) | null = null
  let semanticLayerFn: any
  let drizzleDb: any
  let dynamicEmployeesCube: any
  let currentSchema: any

  // Mock security context extractor
  const mockGetSecurityContext = async () => testSecurityContexts.org1
  
  // Helper function to create router options with correct schema and engine type
  const createRouterOptions = (customOptions = {}) => ({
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
    
    app = express()
    const cubeRouter = createCubeRouter(createRouterOptions())
    app.use('/', cubeRouter)
  })

  afterAll(() => {
    if (closeFn) {
      closeFn()
      closeFn = null
    }
  })

  it('should create cube routes', () => {
    expect(app).toBeDefined()
  })

  it.skipIf(getTestDatabaseType() !== 'sqlite')('preserves exact integer parameters in SQL previews', async () => {
    const id = '9007199254740993'
    const query = {
      measures: ['Employees.count'],
      filters: [{ member: 'Employees.id', operator: 'equals', values: [id] }]
    }
    const sql = await request(app).post('/cubejs-api/v1/sql').send(query).expect(200)
    expect(sql.body.params).toContain(id)
    const dryRun = await request(app).post('/cubejs-api/v1/dry-run').send(query).expect(200)
    expect(dryRun.body.sql.params).toContain(id)
  })

  it('returns the same mixed-mode reason for execution and SQL previews', async () => {
    const query = {
      measures: ['Employees.count'],
      funnel: { steps: [{ name: 'Start' }, { name: 'Finish' }] },
      timeDimensions: [{
        dimension: 'Employees.createdAt',
        granularity: 'day',
        compareDateRange: [['2024-01-01', '2024-01-07'], ['2024-01-08', '2024-01-14']]
      }]
    }
    const reasons = [{ code: 'server.validation.query.multipleQueryModes', members: [] }]
    for (const endpoint of ['load', 'sql', 'dry-run']) {
      const response = await request(app).post(`/cubejs-api/v1/${endpoint}`).send(query).expect(400)
      expect(response.body.reasons).toEqual(reasons)
    }
    const batch = await request(app).post('/cubejs-api/v1/batch').send({ queries: [query] }).expect(200)
    expect(batch.body.results[0].reasons).toEqual(reasons)
  })

  it('returns a server error when the cube SQL callback fails during explain', async () => {
    const brokenCube = {
      ...dynamicEmployeesCube,
      sql: () => { throw new Error('Failed to resolve the cube source') }
    }
    const brokenApp = createCubeApp(createRouterOptions({ cubes: [brokenCube] }))
    const response = await request(brokenApp).post('/cubejs-api/v1/explain')
      .send({ measures: ['Employees.count'] }).expect(500)
    expect(response.body.error).toContain('Failed to resolve the cube source')
  })

  it('should handle POST /cubejs-api/v1/load', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/load')
      .send({
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      })
      .expect(200)
    
    const data = response.body
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(Array.isArray(data.results[0].data)).toBe(true)
    expect(data.results[0].annotation).toBeDefined()
    expect(data.pivotQuery).toBeDefined()
  })

  it('should handle GET /cubejs-api/v1/meta', async () => {
    const response = await request(app)
      .get('/cubejs-api/v1/meta')
      .expect(200)
    
    const data = response.body
    expect(data.cubes).toBeDefined()
    expect(Array.isArray(data.cubes)).toBe(true)
    expect(data.cubes[0].name).toBe('Employees')
  })

  it('should handle POST /cubejs-api/v1/sql', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/sql')
      .send({
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      })
      .expect(200)
    
    const data = response.body
    expect(data.sql).toBeDefined()
    expect(typeof data.sql).toBe('string')
    expect(data.params).toBeDefined()
  })

  it('should handle query via GET with query string', async () => {
    const query = {
      measures: ['Employees.count'],
      dimensions: ['Employees.name']
    }
    
    const response = await request(app)
      .get(`/cubejs-api/v1/load?query=${encodeURIComponent(JSON.stringify(query))}`)
      .expect(200)
    
    const data = response.body
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(Array.isArray(data.results[0].data)).toBe(true)
  })

  it('should handle errors gracefully', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/load')
      .send({
        measures: ['NonExistent.count']
      })
      .expect(400)
    
    const data = response.body
    expect(data.error).toContain('not found')
  })

  it('should validate queries require measures or dimensions', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/load')
      .send({})
      .expect(400)
    
    const data = response.body
    expect(data.error).toContain('Query must reference at least one cube')
  })

  it('should support custom base path', async () => {
    const customApp = express()
    const customRouter = createCubeRouter({
      cubes: [dynamicEmployeesCube],
      drizzle: drizzleDb,
      extractSecurityContext: mockGetSecurityContext,
      basePath: '/api/analytics'
    })
    customApp.use('/', customRouter)

    await request(customApp)
      .get('/api/analytics/meta')
      .expect(200)
  })

  it('should handle SQL generation via GET', async () => {
    const query = {
      measures: ['Employees.count'],
      dimensions: ['Employees.name']
    }
    
    const response = await request(app)
      .get(`/cubejs-api/v1/sql?query=${encodeURIComponent(JSON.stringify(query))}`)
      .expect(200)
    
    const data = response.body
    expect(data.sql).toBeDefined()
    expect(typeof data.sql).toBe('string')
    expect(data.params).toBeDefined()
  })

  it('should handle malformed query parameters', async () => {
    const response = await request(app)
      .get('/cubejs-api/v1/load?query=invalid-json')
      .expect(400)
    
    const data = response.body
    expect(data.error).toBeDefined()
  })

  it('should return actual data from database', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/load')
      .send({
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      })
      .expect(200)
    
    const data = response.body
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
    const response = await request(app)
      .post('/cubejs-api/v1/load')
      .send({
        measures: ['Employees.count'],
        dimensions: ['Employees.name'],
        filters: [{
          member: 'Employees.name',
          operator: 'contains',
          values: ['e']
        }]
      })
      .expect(200)
    
    const data = response.body
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(data.results[0].data.length).toBeGreaterThan(0) // Multiple employees with 'e' in name in Org 1
    expect(data.results[0].data.every((row: any) => row['Employees.name'].toLowerCase().includes('e'))).toBe(true)
  })

  it('should handle aggregation measures', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/load')
      .send({
        measures: ['Employees.avgSalary', 'Employees.totalSalary']
      })
      .expect(200)
    
    const data = response.body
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
    const response = await request(app)
      .post('/cubejs-api/v1/dry-run')
      .send({
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      })
      .expect(200)
    
    const data = response.body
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
    
    const response = await request(app)
      .get(`/cubejs-api/v1/dry-run?query=${encodeURIComponent(JSON.stringify(query))}`)
      .expect(200)
    
    const data = response.body
    expect(data.valid).toBe(true)
    expect(data.sql).toBeDefined()
    expect(data.sql.sql).toBeDefined()
    expect(Array.isArray(data.sql.sql)).toBe(true)
    expect(data.complexity).toBeDefined()
    expect(data.cubesUsed).toBeDefined()
    expect(data.cubesUsed).toContain('Employees')
  })

  it('should handle CORS configuration', async () => {
    const corsApp = express()
    const corsRouter = createCubeRouter({
      cubes: [dynamicEmployeesCube],
      drizzle: drizzleDb,
      extractSecurityContext: mockGetSecurityContext,
      cors: {
        origin: 'http://localhost:3000',
        credentials: true
      }
    })
    corsApp.use('/', corsRouter)

    const response = await request(corsApp)
      .options('/cubejs-api/v1/meta')
      .set('Origin', 'http://localhost:3000')
      .expect(204)
    
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000')
    expect(response.headers['access-control-allow-credentials']).toBe('true')
  })

  it('should handle custom JSON limit', async () => {
    const customApp = express()
    const customRouter = createCubeRouter({
      cubes: [dynamicEmployeesCube],
      drizzle: drizzleDb,
      extractSecurityContext: mockGetSecurityContext,
      jsonLimit: '1mb'
    })
    customApp.use('/', customRouter)

    // Should still work with normal queries
    const response = await request(customApp)
      .post('/cubejs-api/v1/load')
      .send({
        measures: ['Employees.count']
      })
      .expect(200)

    expect(response.body.results).toBeDefined()
  })

  // Batch endpoint tests - skip on DuckDB due to parallel query execution
  it.skipIf(skipIfDuckDB())('should handle POST /cubejs-api/v1/batch with multiple queries', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/batch')
      .send({
        queries: [
          { measures: ['Employees.count'] },
          { measures: ['Employees.totalSalary'] }
        ]
      })
      .expect(200)

    const data = response.body
    expect(data.results).toBeDefined()
    expect(Array.isArray(data.results)).toBe(true)
    expect(data.results.length).toBe(2)
    expect(data.results[0].success).toBe(true)
    expect(data.results[1].success).toBe(true)
  })

  it.skipIf(skipIfDuckDB())('should handle POST /batch with partial failure', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/batch')
      .send({
        queries: [
          { measures: ['Employees.count'] },
          { measures: ['NonExistent.count'] }
        ]
      })
      .expect(200)

    const data = response.body
    expect(data.results).toBeDefined()
    expect(Array.isArray(data.results)).toBe(true)
    expect(data.results.length).toBe(2)
    expect(data.results[0].success).toBe(true)
    expect(data.results[1].success).toBe(false)
    expect(data.results[1].error).toBeDefined()
  })

  it.skipIf(skipIfDuckDB())('should return 400 for POST /batch without queries array', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/batch')
      .send({})
      .expect(400)

    const data = response.body
    expect(data.error).toContain('queries')
  })

  it.skipIf(skipIfDuckDB())('should return 400 for POST /batch with empty queries array', async () => {
    const response = await request(app)
      .post('/cubejs-api/v1/batch')
      .send({ queries: [] })
      .expect(400)

    const data = response.body
    expect(data.error).toContain('empty')
  })

  // Helper function tests
  it('should work with mountCubeRoutes helper', async () => {
    const existingApp = express()
    existingApp.get('/health', (_req, res) => res.json({ status: 'ok' }))

    const mountedApp = mountCubeRoutes(existingApp, createRouterOptions())

    // Test original route still works
    const healthRes = await request(mountedApp).get('/health').expect(200)
    expect(healthRes.body.status).toBe('ok')

    // Test cube routes work
    const metaRes = await request(mountedApp).get('/cubejs-api/v1/meta').expect(200)
    expect(metaRes.body.cubes).toBeDefined()
  })

  it('should work with createCubeApp helper', async () => {
    const standaloneApp = createCubeApp(createRouterOptions())

    const response = await request(standaloneApp)
      .get('/cubejs-api/v1/meta')
      .expect(200)

    expect(response.body.cubes).toBeDefined()
    expect(Array.isArray(response.body.cubes)).toBe(true)
  })

  // Empty cubes validation
  it('should throw error when creating router with empty cubes array', () => {
    expect(() => {
      createCubeRouter({
        cubes: [],
        drizzle: drizzleDb,
        extractSecurityContext: mockGetSecurityContext
      })
    }).toThrow('At least one cube must be provided')
  })

  // GET /mcp (SSE stream) and DELETE /mcp resolve the security context before
  // they proceed: a Bearer token passes the presence check, but the host's
  // extractSecurityContext decides whether it is valid (CodeQL js/user-controlled-bypass).
  describe('MCP GET/DELETE authorization', () => {
    const rejectingApp = () => {
      const rejecting = express()
      rejecting.use('/', createCubeRouter(createRouterOptions({
        extractSecurityContext: async () => { throw new Error('invalid token') },
        mcp: { enabled: true, resourceMetadataUrl: 'https://auth.example.com/.well-known/oauth-protected-resource' }
      })))
      return rejecting
    }

    it.each(['get', 'delete'] as const)('rejects %s /mcp with 401 when extractSecurityContext refuses the token', async (method) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const response = await request(rejectingApp())[method]('/mcp')
        .set('Authorization', 'Bearer x')
        .expect(401)
      expect(response.body).toEqual({ error: 'Unauthorized' })
      expect(response.headers['www-authenticate']).toContain('resource_metadata=')
      errorSpy.mockRestore()
    })

    it('still answers DELETE /mcp with 405 when the security context resolves', async () => {
      await request(app).delete('/mcp').expect(405)
    })
  })

  // MCP Origin validation (GHSA-ch89-j64x-45pq). Default config (no allowedOrigins)
  // must reject foreign browser origins on every /mcp method while still admitting
  // server-to-server (no-Origin) clients.
  describe('MCP Origin validation', () => {
    const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }

    it('rejects POST /mcp from a foreign origin with 403', async () => {
      await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Origin', 'https://evil.example')
        .send(rpc)
        .expect(403)
    })

    it('rejects GET /mcp from a foreign origin with 403', async () => {
      await request(app)
        .get('/mcp')
        .set('Origin', 'https://evil.example')
        .expect(403)
    })

    it('rejects DELETE /mcp from a foreign origin with 403', async () => {
      await request(app)
        .delete('/mcp')
        .set('Origin', 'https://evil.example')
        .expect(403)
    })

    it('allows POST /mcp from a server-to-server client (no Origin)', async () => {
      const response = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json')
        .send(rpc)
        .expect(200)
      expect(response.body.result.tools).toBeDefined()
    })
  })

  describe('usage events', () => {
    it('authenticates before the events route parses JSON', async () => {
      const extractSecurityContext = vi.fn(() => { throw new Error('Authentication failed') })
      const { options } = recordingUsageEvents()
      const eventsApp = createCubeApp(createRouterOptions({ usageEvents: options, extractSecurityContext }))
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const response = await request(eventsApp).post('/cubejs-api/v1/events')
          .set('Content-Type', 'application/json').send('{"events":').expect(500)

        expect(response.body.error).toBe('Authentication failed')
        expect(response.headers['cache-control']).toBe('private, no-store')
        expect(extractSecurityContext).toHaveBeenCalledOnce()
      } finally {
        log.mockRestore()
      }
    })

    it('routes POST /events under the base path and delivers with identity from the security context', async () => {
      const { options, batches } = recordingUsageEvents()
      const eventsApp = createCubeApp(createRouterOptions({ usageEvents: options, basePath: '/api/analytics' }))

      const meta = await request(eventsApp).get('/api/analytics/meta').expect(200)
      expect(meta.body.usageEvents.events).toHaveProperty('dashboard.view', [1])

      const response = await request(eventsApp).post('/api/analytics/events').send(batchClaimingUser('someone-else')).expect(202)
      expect(response.headers['cache-control']).toBe('private, no-store')
      await vi.waitFor(() => expect(recordedUserIds(batches)).toEqual(['1']))
    })

    it('rejects an oversized raw batch with a small parsed body', async () => {
      const { options, batches } = recordingUsageEvents()
      const eventsApp = createCubeApp(createRouterOptions({ usageEvents: options }))
      const req = request(eventsApp).post('/cubejs-api/v1/events').set('Content-Type', 'application/json')
      req.write(paddedEventBody)
      await req.expect(413)
      expect(batches).toEqual([])
    })

    it.each(invalidEventBatches)('refuses %s with %i and dispatches nothing', async (_label, status, body) => {
      const { options, batches } = recordingUsageEvents()
      const eventsApp = createCubeApp(createRouterOptions({ usageEvents: options }))

      await request(eventsApp).post('/cubejs-api/v1/events').send(body).expect(status)
      expect(batches).toEqual([])
    })

    it("leaves a host's own POST at the events path to the host when no sink is registered", async () => {
      const host = express()
      host.use('/', createCubeRouter(createRouterOptions()))
      host.post('/cubejs-api/v1/events', (_req, res) => { res.json({ host: true }) })

      const response = await request(host).post('/cubejs-api/v1/events').send({ events: [] }).expect(200)

      expect(response.body).toEqual({ host: true })
    })

    it('answers 404 and leaves /meta without usageEvents when no sink is registered', async () => {
      await request(app).post('/cubejs-api/v1/events').send({ events: [viewEvent()] }).expect(404)
      const meta = await request(app).get('/cubejs-api/v1/meta').expect(200)
      expect(meta.body).not.toHaveProperty('usageEvents')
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
        const eventsApp = createCubeApp(createRouterOptions({ semanticLayer, usageEvents: ignored.options }))

        await request(eventsApp).post('/cubejs-api/v1/events').send({ events: [viewEvent()] }).expect(202)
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
})

describe('Express Adapter — per-tenant cube sets', () => {
  let closeFn: (() => void) | null = null

  afterAll(() => { closeFn?.() })

  it('serves each tenant its own cubes via an injected semanticLayer', async () => {
    const { db, close } = await createTestSemanticLayer()
    closeFn = close
    const { schema } = await getTestSchema()
    const { testEmployeesCube, testDepartmentsCube } = await createTestCubesForCurrentDatabase()

    // Cube sets require the caller to own the compiler, so the adapter must
    // accept one rather than always building its own.
    const semanticLayer = new SemanticLayerCompiler({
      drizzle: db,
      schema,
      engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite',
      contextToCubeSetId: (ctx) => String(ctx.organisationId)
    })
    semanticLayer.registerCube(testEmployeesCube)
    semanticLayer.registerCubeSet('1', [testDepartmentsCube])

    const makeApp = (organisationId: number) => {
      const app = express()
      app.use('/', createCubeRouter({
        semanticLayer,
        drizzle: db,
        schema,
        extractSecurityContext: async () => ({ organisationId }),
        engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite'
      }))
      return app
    }

    const tenantOne = await request(makeApp(1)).get('/cubejs-api/v1/meta').expect(200)
    const tenantTwo = await request(makeApp(2)).get('/cubejs-api/v1/meta').expect(200)

    const names = (res: any) => res.body.cubes.map((c: any) => c.name).sort()
    expect(names(tenantOne)).toContain('Departments')
    expect(names(tenantTwo)).not.toContain('Departments')

    // /meta varies per tenant, so it must not be publicly cacheable.
    expect(tenantOne.headers['cache-control']).toBe('private, no-store')
  })
})

describe('Express Adapter — SQL of a query on two cubes', () => {
  let closeFn: (() => void) | null = null

  afterAll(() => { closeFn?.() })

  it('should return the SQL of a measure of one cube by a dimension of another', async () => {
    const { semanticLayer, db, close } = await createTestSemanticLayer()
    closeFn = close
    const { schema } = await getTestSchema()
    const { testEmployeesCube, testDepartmentsCube } = await createTestCubesForCurrentDatabase()
    semanticLayer.registerCube(testEmployeesCube)
    semanticLayer.registerCube(testDepartmentsCube)
    const app = express()
    app.use('/', createCubeRouter({
      semanticLayer,
      drizzle: db,
      schema,
      extractSecurityContext: async () => testSecurityContexts.org1,
      engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite'
    }))

    const response = await request(app)
      .post('/cubejs-api/v1/sql')
      .send({ measures: ['Employees.count'], dimensions: ['Departments.name'] })

    expect(response.status).toBe(200)
    expect(response.body.sql).toMatch(/join\W+departments\W/i)
  })
})
