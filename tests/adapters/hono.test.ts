import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { Hono } from 'hono'
import { createCubeRoutes, mountCubeRoutes, createCubeApp } from '../../src/adapters/hono'
import { MemoryCacheProvider, SemanticLayerCompiler, type Cube, type CubeMetadata, type QueryResult } from '../../src/server'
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

describe('Hono Adapter', () => {
  let app: Hono
  let closeFn: (() => void) | null = null
  let semanticLayerFn: any
  let drizzleDb: any
  let dynamicEmployeesCube: any
  let currentSchema: any

  // Mock security context extractor
  const mockGetSecurityContext = async (_c: any) => testSecurityContexts.org1
  
  // Helper function to create routes options with correct schema and engine type
  const createRoutesOptions = (customOptions = {}) => ({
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
    
    app = createCubeRoutes(createRoutesOptions())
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

  it('should handle POST /cubejs-api/v1/load', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(200)
    
    const data = await res.json() as any
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(Array.isArray(data.results[0].data)).toBe(true)
    expect(data.results[0].annotation).toBeDefined()
    expect(data.pivotQuery).toBeDefined()
  })

  it('should handle GET /cubejs-api/v1/meta', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/meta')
    const res = await app.request(req)
    
    expect(res.status).toBe(200)
    
    const data = await res.json() as any
    expect(data.cubes).toBeDefined()
    expect(Array.isArray(data.cubes)).toBe(true)
    expect(data.cubes[0].name).toBe('Employees')
  })

  it('serves category metadata on fresh and cached REST and MCP responses for each cube set', async () => {
    const member = 'Employees.name'
    const rawId = 'Alex Chen'
    const legacy = 'Employees.legacyName'
    const hidden = 'Employees.hiddenName'
    const defaultOnly = 'Employees.defaultName'
    const query = {
      dimensions: [member, legacy, hidden, defaultOnly],
      filters: [{ or: [
        { member, operator: 'contains', values: ['Label'] },
        { member, operator: 'equals', values: [
          ...Array.from({ length: 450 }, (_, index) => `employee-${String(index).padStart(32, '0')}`),
          rawId
        ] }
      ] }],
      limit: 25
    }
    const provider = new MemoryCacheProvider()
    const cacheEvents: string[] = []
    const semanticLayer = new SemanticLayerCompiler({
      ...createRoutesOptions(),
      contextToCubeSetId: ctx => String(ctx.cubeSet),
      cache: {
        provider,
        securityContextSerializer: ctx => String(ctx.organisationId),
        onCacheEvent: event => cacheEvents.push(event.type)
      }
    })
    const cube: Cube = dynamicEmployeesCube
    const withCategories = (label: string): Cube => ({
      ...cube,
      dimensions: {
        ...cube.dimensions,
        name: {
          ...cube.dimensions.name,
          categories: { [rawId]: { label, color: '#123456' }, invalid: { color: 'invalid' } },
          unmappedValueDisplay: { label, color: 'invalid' }
        },
        defaultName: { ...cube.dimensions.name, name: 'defaultName', unmappedValueDisplay: { label } },
        legacyName: { ...cube.dimensions.name, name: 'legacyName', meta: { categories: ['internal'], unmappedValueDisplay: { label: 'Private' } } },
        hiddenName: { ...cube.dimensions.name, name: 'hiddenName', shown: false, categories: { [rawId]: { label: 'Hidden' } }, unmappedValueDisplay: { label: 'Private' } }
      }
    })
    semanticLayer.registerCubeSet('a', [withCategories('Label A')])
    semanticLayer.registerCubeSet('b', [withCategories('Label B')])
    const categoryApp = createCubeRoutes({
      semanticLayer,
      extractSecurityContext: (c: import('hono').Context) => ({ ...testSecurityContexts.org1, cubeSet: c.req.header('x-test-set') })
    })

    try {
      for (const [set, label] of [['a', 'Label A'], ['b', 'Label B']]) {
        const headers = { 'x-test-set': set }
        const expected = { categories: { [rawId]: { label, color: '#123456' } }, unmappedValueDisplay: { label } }
        const meta = await categoryApp.request('/cubejs-api/v1/meta', { headers })
        expect(meta.status).toBe(200)
        const catalog: { cubes: CubeMetadata[] } = JSON.parse(await meta.text())
        expect(catalog.cubes[0].dimensions).toContainEqual(expect.objectContaining({ name: member, meta: expected }))
        expect(catalog.cubes[0].dimensions).toContainEqual(expect.objectContaining({ name: defaultOnly, meta: { unmappedValueDisplay: { label } } }))
        expect(catalog.cubes[0].dimensions.find(dimension => dimension.name === legacy)?.meta).toBeUndefined()
        expect(catalog.cubes[0].dimensions).not.toContainEqual(expect.objectContaining({ name: hidden }))

        const loadRest = async () => {
          const response = await categoryApp.request('/cubejs-api/v1/load', {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ query })
          })
          expect(response.status).toBe(200)
          const payload: { results: QueryResult[] } = JSON.parse(await response.text())
          return payload.results[0]
        }
        const loadMcp = async () => {
          const response = await categoryApp.request('/mcp', {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'load', arguments: { query } } })
          })
          expect(response.status).toBe(200)
          const payload: { result: { isError: boolean; content: Array<{ text: string }> } } = JSON.parse(await response.text())
          expect(payload.result.isError).toBe(false)
          const result: QueryResult = JSON.parse(payload.result.content[0].text)
          return result
        }
        const loads = set === 'a' ? [loadRest, loadRest, loadMcp] : [loadMcp, loadMcp, loadRest]
        for (const [index, load] of loads.entries()) {
          cacheEvents.length = 0
          const { data, annotation } = await load()
          expect(cacheEvents[0]).toBe(index === 0 ? 'miss' : 'hit')
          expect(data).toEqual([{ [member]: rawId, [legacy]: rawId, [hidden]: rawId, [defaultOnly]: rawId }])
          expect(annotation.dimensions[member].meta).toEqual(expected)
          expect(annotation.dimensions[defaultOnly].meta).toEqual({ unmappedValueDisplay: { label } })
          expect(annotation.dimensions[legacy].meta).toBeUndefined()
          expect(annotation.dimensions[hidden].meta).toBeUndefined()
        }
      }
    } finally {
      await provider.close()
    }
  })

  it('should handle POST /cubejs-api/v1/sql', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/sql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(200)
    
    const data = await res.json() as any
    expect(data.sql).toBeDefined()
    expect(typeof data.sql).toBe('string')
    expect(data.params).toBeDefined()
  })

  it('should handle query via GET with query string', async () => {
    const query = {
      measures: ['Employees.count'],
      dimensions: ['Employees.name']
    }
    
    const req = new Request(`http://localhost/cubejs-api/v1/load?query=${encodeURIComponent(JSON.stringify(query))}`)
    const res = await app.request(req)
    
    expect(res.status).toBe(200)
    
    const data = await res.json() as any
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(Array.isArray(data.results[0].data)).toBe(true)
  })

  it('should handle errors gracefully', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        measures: ['NonExistent.count']
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(400)
    
    const data = await res.json() as any
    expect(data.error).toContain('not found')
  })

  it('should validate queries require measures or dimensions', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })

    const res = await app.request(req)
    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.error).toContain('Query must reference at least one cube')
  })

  // Hono now shares the core's error shape with Express/Fastify/Next.js:
  // REST validation/execution errors carry both `error` and `status`.
  it('should return the uniform { error, status } error shape', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })

    const res = await app.request(req)
    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.error).toContain('Query must reference at least one cube')
    expect(data.status).toBe(400)
  })

  it('should support custom base path', async () => {
    // Cube already registered in beforeAll
    
    const customApp = createCubeRoutes({
      cubes: [dynamicEmployeesCube],
      drizzle: drizzleDb,
      extractSecurityContext: mockGetSecurityContext,
      basePath: '/api/analytics'
    })

    const req = new Request('http://localhost/api/analytics/meta')
    const res = await customApp.request(req)
    
    expect(res.status).toBe(200)    
  })

  it('should handle SQL generation via GET', async () => {
    const query = {
      measures: ['Employees.count'],
      dimensions: ['Employees.name']
    }
    
    const req = new Request(`http://localhost/cubejs-api/v1/sql?query=${encodeURIComponent(JSON.stringify(query))}`)
    const res = await app.request(req)
    
    expect(res.status).toBe(200)
    
    const data = await res.json() as any
    expect(data.sql).toBeDefined()
    expect(typeof data.sql).toBe('string')
    expect(data.params).toBeDefined()
  })

  it('should handle malformed query parameters', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/load?query=invalid-json')
    const res = await app.request(req)
    
    expect(res.status).toBe(400)
    
    const data = await res.json() as any
    expect(data.error).toBeDefined()
  })

  it('should return actual data from database', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(200)
    
    const data = await res.json() as any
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
    const req = new Request('http://localhost/cubejs-api/v1/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        measures: ['Employees.count'],
        dimensions: ['Employees.name'],
        filters: [{
          member: 'Employees.name',
          operator: 'contains',
          values: ['e']
        }]
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(200)
    
    const data = await res.json() as any
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(data.results[0].data.length).toBeGreaterThan(0) // Multiple employees with 'e' in name in Org 1
    expect(data.results[0].data.every((row: any) => row['Employees.name'].toLowerCase().includes('e'))).toBe(true)
  })

  it('should handle aggregation measures', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        measures: ['Employees.avgSalary', 'Employees.totalSalary']
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(200)

    const data = await res.json() as any
    expect(data.results).toBeDefined()
    expect(data.results[0].data).toBeDefined()
    expect(data.results[0].data.length).toBe(1)

    const row = data.results[0].data[0]
    expect(typeof row['Employees.avgSalary']).toBe('number')
    expect(typeof row['Employees.totalSalary']).toBe('number')
    expect(row['Employees.avgSalary']).toBeGreaterThan(0)
    expect(row['Employees.totalSalary']).toBeGreaterThan(0)
  })

  // Dry-run endpoint tests
  it('should handle POST /cubejs-api/v1/dry-run', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/dry-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(200)

    const data = await res.json() as any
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

    const req = new Request(`http://localhost/cubejs-api/v1/dry-run?query=${encodeURIComponent(JSON.stringify(query))}`)
    const res = await app.request(req)

    expect(res.status).toBe(200)

    const data = await res.json() as any
    expect(data.valid).toBe(true)
    expect(data.sql).toBeDefined()
    expect(data.sql.sql).toBeDefined()
    expect(Array.isArray(data.sql.sql)).toBe(true)
    expect(data.complexity).toBeDefined()
    expect(data.cubesUsed).toBeDefined()
    expect(data.cubesUsed).toContain('Employees')
  })

  it('should return 400 for GET /dry-run without query param', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/dry-run')
    const res = await app.request(req)

    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.error).toBe('Query parameter is required')
    expect(data.valid).toBe(false)
  })

  it('should handle dry-run with invalid query', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/dry-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        measures: ['NonExistent.count']
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.valid).toBe(false)
    expect(data.error).toBeDefined()
  })

  // Batch endpoint tests - skip on DuckDB due to parallel query execution
  it.skipIf(skipIfDuckDB())('should handle POST /cubejs-api/v1/batch with multiple queries', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        queries: [
          { measures: ['Employees.count'] },
          { measures: ['Employees.totalSalary'] }
        ]
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(200)

    const data = await res.json() as any
    expect(data.results).toBeDefined()
    expect(Array.isArray(data.results)).toBe(true)
    expect(data.results.length).toBe(2)
    expect(data.results[0].success).toBe(true)
    expect(data.results[1].success).toBe(true)
  })

  it.skipIf(skipIfDuckDB())('should handle POST /batch with partial failure', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        queries: [
          { measures: ['Employees.count'] },
          { measures: ['NonExistent.count'] }
        ]
      })
    })

    const res = await app.request(req)
    expect(res.status).toBe(200)

    const data = await res.json() as any
    expect(data.results).toBeDefined()
    expect(Array.isArray(data.results)).toBe(true)
    expect(data.results.length).toBe(2)
    expect(data.results[0].success).toBe(true)
    expect(data.results[1].success).toBe(false)
    expect(data.results[1].error).toBeDefined()
  })

  it.skipIf(skipIfDuckDB())('should return 400 for POST /batch without queries array', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })

    const res = await app.request(req)
    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.error).toContain('queries')
  })

  it.skipIf(skipIfDuckDB())('should return 400 for POST /batch with empty queries array', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queries: [] })
    })

    const res = await app.request(req)
    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.error).toContain('empty')
  })

  // GET /sql missing query param
  it('should return 400 for GET /sql without query param', async () => {
    const req = new Request('http://localhost/cubejs-api/v1/sql')
    const res = await app.request(req)

    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.error).toBe('Query parameter is required')
  })

  it('should allow prompt overrides derived from defaults for MCP endpoints', async () => {
    const customApp = createCubeRoutes(createRoutesOptions({
      mcp: {
        enabled: true,
        prompts: (defaults: import('../../src/adapters/mcp-transport').MCPPrompt[]) => [
          ...defaults,
          {
            name: 'custom-prompt',
            description: 'Custom prompt',
            messages: [{
              role: 'user',
              content: { type: 'text', text: 'custom instructions' }
            }]
          }
        ]
      }
    }))

    const req = new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'prompts/list' })
    })

    const res = await customApp.request(req)
    expect(res.status).toBe(200)

    const data = await res.json() as any
    expect(data.result.prompts.some((prompt: any) => prompt.name === 'custom-prompt')).toBe(true)
  })

  // Helper function tests
  it('should work with mountCubeRoutes helper', async () => {
    const existingApp = new Hono()
    existingApp.get('/health', (c) => c.json({ status: 'ok' }))

    const mountedApp = mountCubeRoutes(existingApp, createRoutesOptions())

    // Test original route still works
    const healthRes = await mountedApp.request(new Request('http://localhost/health'))
    expect(healthRes.status).toBe(200)

    // Test cube routes work
    const metaRes = await mountedApp.request(new Request('http://localhost/cubejs-api/v1/meta'))
    expect(metaRes.status).toBe(200)
    const data = await metaRes.json() as any
    expect(data.cubes).toBeDefined()
  })

  it('should work with createCubeApp helper', async () => {
    const standaloneApp = createCubeApp(createRoutesOptions())

    const req = new Request('http://localhost/cubejs-api/v1/meta')
    const res = await standaloneApp.request(req)

    expect(res.status).toBe(200)
    const data = await res.json() as any
    expect(data.cubes).toBeDefined()
    expect(Array.isArray(data.cubes)).toBe(true)
  })

  // GET /mcp (SSE stream) and DELETE /mcp resolve the security context before
  // they proceed: a Bearer token passes the presence check, but the host's
  // extractSecurityContext decides whether it is valid (CodeQL js/user-controlled-bypass).
  describe('MCP GET/DELETE authorization', () => {
    it.each(['GET', 'DELETE'])('rejects %s /mcp with 401 when extractSecurityContext refuses the token', async (method) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const rejecting = createCubeRoutes(createRoutesOptions({
        extractSecurityContext: async () => { throw new Error('invalid token') },
        mcp: { enabled: true, resourceMetadataUrl: 'https://auth.example.com/.well-known/oauth-protected-resource' }
      }))
      const res = await rejecting.request(new Request('http://localhost/mcp', {
        method,
        headers: { Authorization: 'Bearer x' }
      }))
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'Unauthorized' })
      expect(res.headers.get('www-authenticate')).toContain('resource_metadata=')
      errorSpy.mockRestore()
    })

    it('still answers DELETE /mcp with 405 when the security context resolves', async () => {
      const res = await app.request(new Request('http://localhost/mcp', { method: 'DELETE' }))
      expect(res.status).toBe(405)
    })
  })

  // MCP Origin validation (GHSA-ch89-j64x-45pq). Default config (no allowedOrigins)
  // must reject foreign browser origins on every /mcp method while still admitting
  // server-to-server (no-Origin) clients.
  describe('MCP Origin validation', () => {
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const bothAccept = 'application/json, text/event-stream'

    it('rejects POST /mcp from a foreign origin with 403', async () => {
      const res = await app.request(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: bothAccept, Origin: 'https://evil.example' },
        body: rpc
      }))
      expect(res.status).toBe(403)
    })

    it('rejects GET /mcp from a foreign origin with 403', async () => {
      const res = await app.request(new Request('http://localhost/mcp', {
        method: 'GET',
        headers: { Origin: 'https://evil.example' }
      }))
      expect(res.status).toBe(403)
    })

    it('rejects DELETE /mcp from a foreign origin with 403', async () => {
      const res = await app.request(new Request('http://localhost/mcp', {
        method: 'DELETE',
        headers: { Origin: 'https://evil.example' }
      }))
      expect(res.status).toBe(403)
    })

    it('allows POST /mcp from a server-to-server client (no Origin)', async () => {
      const res = await app.request(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: rpc
      }))
      expect(res.status).toBe(200)
      const data = await res.json() as any
      expect(data.result.tools).toBeDefined()
    })
  })

  describe('usage events', () => {
    const postEvents = (target: Hono, path: string, body: unknown) =>
      target.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })

    it('gives the current Hono execution context that request’s delivery promise', async () => {
      const compilerWaitUntil = vi.fn()
      const { options, batches } = recordingUsageEvents({ waitUntil: compilerWaitUntil })
      const eventsApp = createCubeRoutes(createRoutesOptions({ usageEvents: options }))
      const firstWaitUntil = vi.fn<(work: Promise<void>) => void>()
      const secondWaitUntil = vi.fn<(work: Promise<void>) => void>()
      const request = () => new Request('http://localhost/cubejs-api/v1/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: [viewEvent()] })
      })
      const firstContext = { waitUntil: firstWaitUntil, passThroughOnException: vi.fn(), props: {} }
      const secondContext = { waitUntil: secondWaitUntil, passThroughOnException: vi.fn(), props: {} }

      const firstResponse = await eventsApp.fetch(request(), undefined, firstContext)
      const secondResponse = await eventsApp.fetch(request(), undefined, secondContext)

      expect(firstResponse.status).toBe(202)
      expect(secondResponse.status).toBe(202)
      expect(firstWaitUntil).toHaveBeenCalledOnce()
      expect(secondWaitUntil).toHaveBeenCalledOnce()
      expect(firstWaitUntil.mock.calls[0][0]).not.toBe(secondWaitUntil.mock.calls[0][0])
      await Promise.all([firstWaitUntil.mock.calls[0][0], secondWaitUntil.mock.calls[0][0]])
      expect(compilerWaitUntil).not.toHaveBeenCalled()
      expect(batches).toHaveLength(2)
    })

    it('routes POST /events under the base path and delivers with identity from the security context', async () => {
      const { options, batches } = recordingUsageEvents()
      const eventsApp = createCubeRoutes(createRoutesOptions({ usageEvents: options, basePath: '/api/analytics' }))

      const meta = await eventsApp.request('/api/analytics/meta')
      expect(meta.status).toBe(200)
      const metaBody = await meta.json() as { usageEvents: { events: Record<string, number[]> } }
      expect(metaBody.usageEvents.events).toHaveProperty('dashboard.view', [1])

      const response = await postEvents(eventsApp, '/api/analytics/events', batchClaimingUser('someone-else'))
      expect(response.status).toBe(202)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      await vi.waitFor(() => expect(recordedUserIds(batches)).toEqual(['1']))
    })

    it('keeps the parsed event body readable by host middleware after the route', async () => {
      const { options } = recordingUsageEvents()
      const host = new Hono()
      const read = vi.fn()
      host.use('*', async (c, next) => {
        await next()
        read(await c.req.json())
      })
      host.route('/', createCubeRoutes(createRoutesOptions({ usageEvents: options })))
      const body = { events: [viewEvent()] }

      expect((await postEvents(host, '/cubejs-api/v1/events', body)).status).toBe(202)
      expect(read).toHaveBeenCalledWith(body)
    })

    it('rejects an oversized raw batch with a small parsed body', async () => {
      const { options, batches } = recordingUsageEvents()
      const eventsApp = createCubeRoutes(createRoutesOptions({ usageEvents: options }))
      const response = await eventsApp.request('/cubejs-api/v1/events', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: paddedEventBody
      })
      expect(response.status).toBe(413)
      expect(batches).toEqual([])
    })

    it.each(invalidEventBatches)('refuses %s with %i and dispatches nothing', async (_label, status, body) => {
      const { options, batches } = recordingUsageEvents()
      const eventsApp = createCubeRoutes(createRoutesOptions({ usageEvents: options }))

      const response = await postEvents(eventsApp, '/cubejs-api/v1/events', body)
      expect(response.status).toBe(status)
      expect(batches).toEqual([])
    })

    it('refuses a cross-site text/plain batch with 415 and dispatches nothing', async () => {
      const { options, batches } = recordingUsageEvents()
      const eventsApp = createCubeRoutes(createRoutesOptions({ usageEvents: options }))

      const response = await eventsApp.request('/cubejs-api/v1/events', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8', Origin: 'https://evil.example', Cookie: 'session=victim' },
        body: JSON.stringify({ events: [viewEvent()] })
      })

      expect(response.status).toBe(415)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(batches).toEqual([])
    })

    it("leaves a host's own POST at the events path to the host when no sink is registered", async () => {
      const host = new Hono()
      host.route('/', createCubeRoutes(createRoutesOptions()))
      host.post('/cubejs-api/v1/events', (c) => c.json({ host: true }))

      const response = await postEvents(host, '/cubejs-api/v1/events', { events: [] })

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ host: true })
    })

    it('answers 404 and leaves /meta without usageEvents when no sink is registered', async () => {
      const response = await postEvents(app, '/cubejs-api/v1/events', { events: [viewEvent()] })
      expect(response.status).toBe(404)
      const meta = await app.request('/cubejs-api/v1/meta')
      expect(await meta.json()).not.toHaveProperty('usageEvents')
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
        const eventsApp = createCubeRoutes(createRoutesOptions({ semanticLayer, usageEvents: ignored.options }))

        const response = await postEvents(eventsApp, '/cubejs-api/v1/events', { events: [viewEvent()] })
        expect(response.status).toBe(202)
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
  it('should throw error when creating routes with empty cubes array', () => {
    expect(() => {
      createCubeRoutes({
        cubes: [],
        drizzle: drizzleDb,
        extractSecurityContext: mockGetSecurityContext
      })
    }).toThrow('Either semanticLayer or a non-empty cubes array must be provided')
  })
})

