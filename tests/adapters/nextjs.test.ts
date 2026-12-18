/**
 * Next.js adapter tests
 * Tests route handler creation and functionality
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

// Mock Next.js modules
vi.mock('next/server', () => ({
  NextRequest: class MockNextRequest extends Request {
    nextUrl: any
  },
  NextResponse: {
    json: (data: any, init?: ResponseInit) => {
      const response = new Response(JSON.stringify(data), {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          ...init?.headers
        }
      })
      return response
    }
  }
}))

// Import after mocking
import { NextRequest } from 'next/server'
import {
  createLoadHandler,
  createMetaHandler,
  createSqlHandler,
  createDryRunHandler,
  createBatchHandler,
  createCubeHandlers,
  createEventsHandler,
  createMcpRpcHandler,
  createOptionsHandler,
  type NextAdapterOptions,
  type NextCorsOptions,
  type RouteContext
} from '../../src/adapters/nextjs'
import {
  createTestSemanticLayer,
  getTestSchema,
  getTestDatabaseType,
  skipIfDuckDB
} from '../helpers/test-database'
import { testSecurityContexts } from '../helpers/enhanced-test-data'
import { createTestCubesForCurrentDatabase } from '../helpers/test-cubes'
import { SemanticLayerCompiler } from '../../src/server'
import {
  batchClaimingUser,
  invalidEventBatches,
  paddedEventBody,
  recordedUserIds,
  recordingUsageEvents,
  viewEvent
} from '../helpers/usage-events'

// Mock Next.js environment
const mockNextUrl = {
  searchParams: new URLSearchParams()
}

function createMockNextRequest(
  method: string,
  body?: any,
  searchParams?: Record<string, string>,
  headers?: Record<string, string>
): NextRequest {
  const url = 'http://localhost:3000/api/cubejs'
  const request = new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'http://localhost:3000',
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  })

  const nextRequest = request as any as NextRequest
  ;(nextRequest as any).nextUrl = {
    ...mockNextUrl,
    searchParams: new URLSearchParams(searchParams || {})
  }
  ;(nextRequest as any).json = async () => body || {}

  return nextRequest
}

describe('Next.js Adapter', () => {
  let semanticLayer: any
  let drizzleDb: any
  let closeFn: (() => void) | null = null
  let adapterOptions: NextAdapterOptions
  let currentSchema: any

  beforeAll(async () => {
    const testSetup = await createTestSemanticLayer()
    semanticLayer = testSetup.semanticLayer
    drizzleDb = testSetup.db
    closeFn = testSetup.close

    // Get the correct schema for the current database type
    const { schema } = await getTestSchema()
    currentSchema = schema

    // Register test cubes
    const { testEmployeesCube: dynamicEmployeesCube } = await createTestCubesForCurrentDatabase()
    semanticLayer.registerCube(dynamicEmployeesCube)

    adapterOptions = {
      cubes: [dynamicEmployeesCube],
      drizzle: drizzleDb,
      schema: currentSchema,
      extractSecurityContext: async () => testSecurityContexts.org1,
      engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite',
      cors: {
        origin: '*',
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        credentials: true
      }
    }
  })

  afterAll(() => {
    if (closeFn) {
      closeFn()
      closeFn = null
    }
  })

  describe('Route Handler Creation', () => {
    it('should create load handler', () => {
      const handler = createLoadHandler(adapterOptions)
      expect(typeof handler).toBe('function')
    })

    it('should create meta handler', () => {
      const handler = createMetaHandler(adapterOptions)
      expect(typeof handler).toBe('function')
    })

    it('should create SQL handler', () => {
      const handler = createSqlHandler(adapterOptions)
      expect(typeof handler).toBe('function')
    })

    it('should create dry-run handler', () => {
      const handler = createDryRunHandler(adapterOptions)
      expect(typeof handler).toBe('function')
    })

    it('should create all handlers with convenience function', () => {
      const handlers = createCubeHandlers(adapterOptions)
      expect(handlers).toHaveProperty('load')
      expect(handlers).toHaveProperty('meta')
      expect(handlers).toHaveProperty('sql')
      expect(handlers).toHaveProperty('dryRun')
      expect(typeof handlers.load).toBe('function')
      expect(typeof handlers.meta).toBe('function')
      expect(typeof handlers.sql).toBe('function')
      expect(typeof handlers.dryRun).toBe('function')
    })
  })

  describe('Load Handler', () => {
    it('should handle POST requests with valid query', async () => {
      const handler = createLoadHandler(adapterOptions)
      const query = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
      
      const request = createMockNextRequest('POST', query)
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('queryType', 'regularQuery')
      expect(data).toHaveProperty('results')
      expect(Array.isArray(data.results)).toBe(true)
    })

    it('should handle POST requests with nested query format', async () => {
      const handler = createLoadHandler(adapterOptions)
      const body = {
        query: {
          measures: ['Employees.count'],
          dimensions: ['Employees.name']
        }
      }
      
      const request = createMockNextRequest('POST', body)
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('queryType', 'regularQuery')
    })

    it('should handle GET requests with query parameter', async () => {
      const handler = createLoadHandler(adapterOptions)
      const query = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
      
      const request = createMockNextRequest('GET', undefined, {
        query: JSON.stringify(query)
      })
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('queryType', 'regularQuery')
    })

    it('should return 400 for GET requests without query parameter', async () => {
      const handler = createLoadHandler(adapterOptions)
      const request = createMockNextRequest('GET')
      const response = await handler(request)
      
      expect(response.status).toBe(400)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('error', 'Query parameter is required')
    })

    it('should return 400 for invalid JSON in query parameter', async () => {
      const handler = createLoadHandler(adapterOptions)
      const request = createMockNextRequest('GET', undefined, {
        query: 'invalid-json'
      })
      const response = await handler(request)
      
      expect(response.status).toBe(400)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('error', 'Invalid JSON in query parameter')
    })

    it('should return 405 for unsupported methods', async () => {
      const handler = createLoadHandler(adapterOptions)
      const request = createMockNextRequest('DELETE')
      const response = await handler(request)
      
      expect(response.status).toBe(405)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('error', 'Method not allowed')
    })

    it('should include CORS headers when configured', async () => {
      const handler = createLoadHandler(adapterOptions)
      const query = {
        measures: ['Employees.count']
      }
      
      const request = createMockNextRequest('POST', query)
      const response = await handler(request)
      
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS')
      expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, Authorization, X-DC-Locale, X-Cache-Max-Age, X-Cache-Control')
      expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true')
    })
  })

  describe('Meta Handler', () => {
    it('should return cube metadata', async () => {
      const handler = createMetaHandler(adapterOptions)
      const request = createMockNextRequest('GET')
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('cubes')
      expect(Array.isArray(data.cubes)).toBe(true)
    })

    it('should include CORS headers when configured', async () => {
      const handler = createMetaHandler(adapterOptions)
      const request = createMockNextRequest('GET')
      const response = await handler(request)
      
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    })
  })

  describe('SQL Handler', () => {
    it('should generate SQL for POST requests', async () => {
      const handler = createSqlHandler(adapterOptions)
      const query = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
      
      const request = createMockNextRequest('POST', query)
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('sql')
      expect(data).toHaveProperty('query')
      expect(typeof data.sql).toBe('string')
    })

    it('should generate SQL for GET requests with query parameter', async () => {
      const handler = createSqlHandler(adapterOptions)
      const query = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
      
      const request = createMockNextRequest('GET', undefined, {
        query: JSON.stringify(query)
      })
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('sql')
      expect(typeof data.sql).toBe('string')
    })

    it('should return 400 for queries without measures or dimensions', async () => {
      const handler = createSqlHandler(adapterOptions)
      const query = {}
      
      const request = createMockNextRequest('POST', query)
      const response = await handler(request)
      
      expect(response.status).toBe(400)
      
      const data = await response.json() as any
      expect(data.error).toContain('Query validation failed')
    })

    it('should return 405 for unsupported methods', async () => {
      const handler = createSqlHandler(adapterOptions)
      const request = createMockNextRequest('DELETE')
      const response = await handler(request)

      expect(response.status).toBe(405)

      const data = await response.json() as any
      expect(data).toHaveProperty('error', 'Method not allowed')
    })

    it('should accept the nested { query } body shape for POST', async () => {
      const handler = createSqlHandler(adapterOptions)
      const request = createMockNextRequest('POST', {
        query: {
          measures: ['Employees.count'],
          dimensions: ['Employees.name']
        }
      })
      const response = await handler(request)

      expect(response.status).toBe(200)

      const data = await response.json() as any
      expect(data).toHaveProperty('sql')
      expect(typeof data.sql).toBe('string')
    })

    it('should return 400 for GET requests with invalid query JSON', async () => {
      const handler = createSqlHandler(adapterOptions)
      const request = createMockNextRequest('GET', undefined, {
        query: 'not-valid-json'
      })
      const response = await handler(request)

      expect(response.status).toBe(400)

      const data = await response.json() as any
      expect(data).toHaveProperty('error', 'Invalid JSON in query parameter')
    })
  })

  describe('Dry-Run Handler', () => {
    it('should validate queries for POST requests', async () => {
      const handler = createDryRunHandler(adapterOptions)
      const query = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
      
      const request = createMockNextRequest('POST', query)
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('valid', true)
      expect(data).toHaveProperty('queryType', 'regularQuery')
      expect(data).toHaveProperty('sql')
    })

    it('should validate queries for GET requests', async () => {
      const handler = createDryRunHandler(adapterOptions)
      const query = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
      
      const request = createMockNextRequest('GET', undefined, {
        query: JSON.stringify(query)
      })
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('valid', true)
    })

    it('should return validation errors for invalid queries', async () => {
      const handler = createDryRunHandler(adapterOptions)
      const query = {
        measures: ['invalid.field']
      }
      
      const request = createMockNextRequest('POST', query)
      const response = await handler(request)
      
      expect(response.status).toBe(400)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('valid', false)
      expect(data).toHaveProperty('error')
    })

    it('should return 400 for GET requests without query parameter', async () => {
      const handler = createDryRunHandler(adapterOptions)
      const request = createMockNextRequest('GET')
      const response = await handler(request)
      
      expect(response.status).toBe(400)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('error', 'Query parameter is required')
      expect(data).toHaveProperty('valid', false)
    })
  })

  describe('CORS Configuration', () => {
    it('should create OPTIONS handler', () => {
      const corsOptions: NextCorsOptions = {
        origin: '*',
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization']
      }
      
      const handler = createOptionsHandler(corsOptions)
      expect(typeof handler).toBe('function')
    })

    it('should handle OPTIONS requests for CORS preflight', async () => {
      const corsOptions: NextCorsOptions = {
        origin: '*',
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        credentials: true
      }
      
      const handler = createOptionsHandler(corsOptions)
      const request = createMockNextRequest('OPTIONS')
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS')
      expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, Authorization, X-DC-Locale, X-Cache-Max-Age, X-Cache-Control')
      expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true')
    })

    it('should handle array origins correctly', async () => {
      const corsOptions: NextCorsOptions = {
        origin: ['http://localhost:3000', 'https://example.com'],
        methods: ['GET', 'POST']
      }
      
      const handler = createOptionsHandler(corsOptions)
      const request = createMockNextRequest('OPTIONS')
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:3000')
    })

    it('should handle function origins correctly', async () => {
      const corsOptions: NextCorsOptions = {
        origin: (origin: string) => origin.includes('localhost'),
        methods: ['GET', 'POST']
      }
      
      const handler = createOptionsHandler(corsOptions)
      const request = createMockNextRequest('OPTIONS')
      const response = await handler(request)
      
      expect(response.status).toBe(200)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:3000')
    })
  })

  describe('Security Context', () => {
    it('should pass security context to semantic layer', async () => {
      let capturedContext: any = null
      
      const customOptions: NextAdapterOptions = {
        ...adapterOptions,
        extractSecurityContext: async () => {
          capturedContext = { organisationId: 1 }
          return capturedContext
        }
      }
      
      const handler = createLoadHandler(customOptions)
      const query = {
        measures: ['Employees.count']
      }
      
      const request = createMockNextRequest('POST', query)
      await handler(request)
      
      expect(capturedContext).not.toBeNull()
      expect(capturedContext.organisationId).toBe(1)
    })

    it('should pass route context to extractSecurityContext', async () => {
      let capturedRouteContext: any = null
      
      const customOptions: NextAdapterOptions = {
        ...adapterOptions,
        extractSecurityContext: async (request: any, context: any) => {
          capturedRouteContext = context
          return { organisationId: 1 }
        }
      }
      
      const handler = createLoadHandler(customOptions)
      const query = {
        measures: ['Employees.count']
      }
      
      const request = createMockNextRequest('POST', query)
      const routeContext = { params: { endpoint: 'load' } }
      await handler(request, routeContext)
      
      expect(capturedRouteContext).toEqual(routeContext)
    })

    it('should pass Next.js 15+ async route params through to extractSecurityContext', async () => {
      let resolvedParams: Awaited<RouteContext['params']>

      const customOptions: NextAdapterOptions = {
        ...adapterOptions,
        extractSecurityContext: async (_request, context) => {
          resolvedParams = await context?.params
          return { organisationId: 1 }
        }
      }

      // Next.js 16 calls route handlers with exactly this context shape
      const handler: (
        request: NextRequest,
        context: { params: Promise<{ endpoint: string[] }> }
      ) => Promise<Response> = createLoadHandler(customOptions)

      const request = createMockNextRequest('POST', { measures: ['Employees.count'] })
      const response = await handler(request, { params: Promise.resolve({ endpoint: ['load'] }) })

      expect(response.status).toBe(200)
      expect(resolvedParams).toEqual({ endpoint: ['load'] })
    })
  })

  describe('Error Handling', () => {
    it('should handle semantic layer errors gracefully', async () => {
      const errorOptions: NextAdapterOptions = {
        ...adapterOptions,
        extractSecurityContext: async () => {
          throw new Error('Authentication failed')
        }
      }
      
      const handler = createLoadHandler(errorOptions)
      const query = {
        measures: ['Employees.count']
      }
      
      const request = createMockNextRequest('POST', query)
      const response = await handler(request)
      
      expect(response.status).toBe(500)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('error', 'Authentication failed')
    })

    it('should handle query validation errors', async () => {
      const handler = createLoadHandler(adapterOptions)
      const query = {
        measures: ['nonexistent.field']
      }
      
      const request = createMockNextRequest('POST', query)
      const response = await handler(request)
      
      expect(response.status).toBe(400)
      
      const data = await response.json() as any
      expect(data).toHaveProperty('error')
      expect(data.error).toContain('Query validation failed')
    })
  })

  describe('Runtime Configuration', () => {
    it('should accept runtime configuration', () => {
      const edgeOptions: NextAdapterOptions = {
        ...adapterOptions,
        runtime: 'edge'
      }

      const handler = createLoadHandler(edgeOptions)
      expect(typeof handler).toBe('function')
    })

    it('should default to nodejs runtime', () => {
      const handler = createLoadHandler(adapterOptions)
      expect(typeof handler).toBe('function')
    })
  })

  describe('MCP Handler', () => {
    it('should allow prompt overrides derived from defaults', async () => {
      const handler = createMcpRpcHandler({
        ...adapterOptions,
        mcp: {
          enabled: true,
          prompts: (defaults) => [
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
      })

      const request = createMockNextRequest(
        'POST',
        { jsonrpc: '2.0', id: 1, method: 'prompts/list' },
        undefined,
        { Accept: 'application/json, text/event-stream' }
      )
      const response = await handler(request)

      expect(response.status).toBe(200)

      const data = await response.json() as any
      expect(data.result.prompts.some((prompt: any) => prompt.name === 'custom-prompt')).toBe(true)
    })

    // Origin validation (GHSA-ch89-j64x-45pq). Default config (no allowedOrigins) must
    // reject foreign browser origins on every /mcp method. createMockNextRequest defaults
    // to a loopback Origin (http://localhost:3000), so the un-overridden requests exercise
    // the allow path.
    it('rejects POST /mcp from a foreign origin with 403', async () => {
      const handler = createMcpRpcHandler(adapterOptions)
      const request = createMockNextRequest(
        'POST',
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        undefined,
        { Origin: 'https://evil.example', Accept: 'application/json, text/event-stream' }
      )
      expect((await handler(request)).status).toBe(403)
    })

    it('rejects GET /mcp from a foreign origin with 403', async () => {
      const handler = createMcpRpcHandler(adapterOptions)
      const request = createMockNextRequest('GET', undefined, undefined, { Origin: 'https://evil.example' })
      expect((await handler(request)).status).toBe(403)
    })

    it('rejects DELETE /mcp from a foreign origin with 403', async () => {
      const handler = createMcpRpcHandler(adapterOptions)
      const request = createMockNextRequest('DELETE', undefined, undefined, { Origin: 'https://evil.example' })
      expect((await handler(request)).status).toBe(403)
    })

    // GET and DELETE resolve the security context before they proceed: a Bearer
    // token passes the presence check, but extractSecurityContext decides whether
    // it is valid (CodeQL js/user-controlled-bypass).
    it.each(['GET', 'DELETE'])('rejects %s /mcp with 401 when extractSecurityContext refuses the token', async (method) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const handler = createMcpRpcHandler({
        ...adapterOptions,
        extractSecurityContext: async () => { throw new Error('invalid token') },
        mcp: { enabled: true, resourceMetadataUrl: 'https://auth.example.com/.well-known/oauth-protected-resource' }
      })
      const request = createMockNextRequest(method, undefined, undefined, { Authorization: 'Bearer x' })
      const response = await handler(request)
      expect(response.status).toBe(401)
      errorSpy.mockRestore()
    })

    // Note: the GET allow path builds an SSE stream via `new NextResponse(stream)`, which
    // the next/server mock in this suite does not stub — so the loopback allow path is
    // asserted via DELETE below (405 = passed origin validation). Foreign GET is checked
    // above and returns 403 before the stream is ever constructed.
    it('passes origin validation for a loopback DELETE (405, not 403)', async () => {
      const handler = createMcpRpcHandler(adapterOptions)
      const request = createMockNextRequest('DELETE')
      expect((await handler(request)).status).toBe(405)
    })
  })

  // Skip batch handler tests on DuckDB due to parallel query execution
  describe.skipIf(skipIfDuckDB())('Batch Handler', () => {
    it('should create batch handler', () => {
      const handler = createBatchHandler(adapterOptions)
      expect(typeof handler).toBe('function')
    })

    it('should include batch handler in createCubeHandlers', () => {
      const handlers = createCubeHandlers(adapterOptions)
      expect(handlers).toHaveProperty('batch')
      expect(typeof handlers.batch).toBe('function')
    })

    it('should handle POST with multiple valid queries', async () => {
      const handler = createBatchHandler(adapterOptions)
      const body = {
        queries: [
          { measures: ['Employees.count'] },
          { measures: ['Employees.totalSalary'] }
        ]
      }

      const request = createMockNextRequest('POST', body)
      const response = await handler(request)

      expect(response.status).toBe(200)

      const data = await response.json() as any
      expect(data.results).toBeDefined()
      expect(Array.isArray(data.results)).toBe(true)
      expect(data.results.length).toBe(2)
      expect(data.results[0].success).toBe(true)
      expect(data.results[1].success).toBe(true)
    })

    it('should handle partial failure in batch', async () => {
      const handler = createBatchHandler(adapterOptions)
      const body = {
        queries: [
          { measures: ['Employees.count'] },
          { measures: ['NonExistent.count'] }
        ]
      }

      const request = createMockNextRequest('POST', body)
      const response = await handler(request)

      expect(response.status).toBe(200)

      const data = await response.json() as any
      expect(data.results).toBeDefined()
      expect(data.results.length).toBe(2)
      expect(data.results[0].success).toBe(true)
      expect(data.results[1].success).toBe(false)
      expect(data.results[1].error).toBeDefined()
    })

    it('should return 405 for non-POST methods', async () => {
      const handler = createBatchHandler(adapterOptions)
      const request = createMockNextRequest('GET')
      const response = await handler(request)

      expect(response.status).toBe(405)

      const data = await response.json() as any
      expect(data.error).toContain('Method not allowed')
    })

    it('should return 400 for missing queries array', async () => {
      const handler = createBatchHandler(adapterOptions)
      const request = createMockNextRequest('POST', {})
      const response = await handler(request)

      expect(response.status).toBe(400)

      const data = await response.json() as any
      expect(data.error).toContain('queries')
    })

    it('should return 400 for empty queries array', async () => {
      const handler = createBatchHandler(adapterOptions)
      const request = createMockNextRequest('POST', { queries: [] })
      const response = await handler(request)

      expect(response.status).toBe(400)

      const data = await response.json() as any
      expect(data.error).toContain('empty')
    })
  })

  describe('shared SemanticLayerCompiler (issue #907)', () => {
    it('backs every createCubeHandlers handler with a single compiler, registering cubes once', () => {
      const spy = vi.spyOn(SemanticLayerCompiler.prototype, 'registerCube')
      try {
        createCubeHandlers(adapterOptions)

        // `cubes` is optional now that a pre-built `semanticLayer` may be passed
        // instead; narrow rather than assert, so a fixture change fails loudly.
        const { cubes } = adapterOptions
        if (!cubes) throw new Error('test fixture must define cubes')

        // Cube registration runs once, not once per handler.
        expect(spy.mock.calls.length).toBe(cubes.length)
        // All registrations target one and the same compiler instance.
        expect(new Set(spy.mock.contexts).size).toBe(1)
      } finally {
        spy.mockRestore()
      }
    })

    it('keeps standalone single-handler factories independent (each builds its own compiler)', () => {
      const spy = vi.spyOn(SemanticLayerCompiler.prototype, 'registerCube')
      try {
        createLoadHandler(adapterOptions)
        createMetaHandler(adapterOptions)

        // Two separate standalone factory calls => two distinct compilers.
        expect(new Set(spy.mock.contexts).size).toBe(2)
      } finally {
        spy.mockRestore()
      }
    })

    it('returns working load and meta handlers backed by the shared compiler', async () => {
      skipIfDuckDB()
      const handlers = createCubeHandlers(adapterOptions)

      const loadResponse = await handlers.load(
        createMockNextRequest('POST', { measures: ['Employees.count'] })
      )
      expect(loadResponse.status).toBe(200)
      const loadData = await loadResponse.json() as any
      expect(Array.isArray(loadData.results)).toBe(true)

      const metaResponse = await handlers.meta(createMockNextRequest('GET'))
      expect(metaResponse.status).toBe(200)
      const metaData = await metaResponse.json() as any
      expect(metaData.cubes.some((c: any) => c.name === 'Employees')).toBe(true)
    })
  })

  describe('usage events', () => {
    it('accepts a batch through createEventsHandler with identity from the security context', async () => {
      const { options, batches } = recordingUsageEvents()
      const handler = createEventsHandler({ ...adapterOptions, usageEvents: options })

      const response = await handler(createMockNextRequest('POST', batchClaimingUser('someone-else')))

      expect(response.status).toBe(202)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      await vi.waitFor(() => expect(recordedUserIds(batches)).toEqual(['1']))
    })

    it('rejects an oversized raw batch with a small parsed body', async () => {
      const { options, batches } = recordingUsageEvents()
      const handler = createEventsHandler({ ...adapterOptions, usageEvents: options })
      const req = new NextRequest('http://localhost:3000/api/events', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: paddedEventBody
      })
      expect((await handler(req)).status).toBe(413)
      expect(batches).toEqual([])
    })

    it.each(invalidEventBatches)('refuses %s with %i and dispatches nothing', async (_label, status, body) => {
      const { options, batches } = recordingUsageEvents()
      const handler = createEventsHandler({ ...adapterOptions, usageEvents: options })

      const response = await handler(createMockNextRequest('POST', body))

      expect(response.status).toBe(status)
      expect(batches).toEqual([])
    })

    it('refuses a cross-site text/plain batch with 415 and dispatches nothing', async () => {
      const { options, batches } = recordingUsageEvents()
      const handler = createEventsHandler({ ...adapterOptions, usageEvents: options })

      const response = await handler(createMockNextRequest('POST', { events: [viewEvent()] }, undefined, {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: 'https://evil.example',
        Cookie: 'session=victim'
      }))

      expect(response.status).toBe(415)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(batches).toEqual([])
    })

    it('answers 405 for a method other than POST', async () => {
      const handler = createEventsHandler({ ...adapterOptions, usageEvents: recordingUsageEvents().options })
      const response = await handler(createMockNextRequest('GET'))
      expect(response.status).toBe(405)
    })

    it('answers 404 with no sink, and createCubeHandlers leaves out events and the /meta field', async () => {
      const response = await createEventsHandler(adapterOptions)(createMockNextRequest('POST', { events: [viewEvent()] }))
      expect(response.status).toBe(404)

      const handlers = createCubeHandlers(adapterOptions)
      expect(handlers.events).toBeUndefined()
      const meta = await handlers.meta(createMockNextRequest('GET'))
      expect(await meta.json()).not.toHaveProperty('usageEvents')
    })

    it('reports the /meta field and accepts events through createCubeHandlers', async () => {
      const { options, batches } = recordingUsageEvents()
      const handlers = createCubeHandlers({ ...adapterOptions, usageEvents: options })

      const meta = await (await handlers.meta(createMockNextRequest('GET'))).json() as {
        usageEvents: { events: Record<string, number[]> }
      }
      expect(meta.usageEvents.events).toHaveProperty('dashboard.view', [1])

      const events = handlers.events
      if (!events) throw new Error('createCubeHandlers must include events when a sink is registered')
      const response = await events(createMockNextRequest('POST', batchClaimingUser('someone-else')))
      expect(response.status).toBe(202)
      await vi.waitFor(() => expect(recordedUserIds(batches)).toEqual(['1']))
    })

    it("uses an injected compiler's registry and warns once across createCubeHandlers", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const injected = recordingUsageEvents()
        const ignored = recordingUsageEvents()
        const injectedLayer = new SemanticLayerCompiler({
          drizzle: drizzleDb,
          schema: currentSchema,
          engineType: getTestDatabaseType() as 'postgres' | 'mysql' | 'sqlite',
          usageEvents: injected.options
        })
        const { cubes } = adapterOptions
        if (!cubes) throw new Error('test fixture must define cubes')
        cubes.forEach((cube) => injectedLayer.registerCube(cube))

        const handlers = createCubeHandlers({ ...adapterOptions, semanticLayer: injectedLayer, usageEvents: ignored.options })
        const events = handlers.events
        if (!events) throw new Error('createCubeHandlers must include events when a sink is registered')
        const response = await events(createMockNextRequest('POST', { events: [viewEvent()] }))
        expect(response.status).toBe(202)
        await injectedLayer.usageEvents.drain()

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



