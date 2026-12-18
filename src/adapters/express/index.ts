/**
 * Express adapter for Drizzle Cube
 * Provides Cube.js-compatible API endpoints for Express applications with Drizzle ORM
 *
 * This adapter holds only framework translation: it maps Express req/res to an
 * {@link McpHttpPort} and routes to the framework-agnostic core
 * (`src/adapters/core`). All request-handling logic (validate / execute /
 * format, MCP dispatch) lives in the core. The exceptions that remain here are
 * inherently transport-bound: the agent/chat SSE stream and the long-lived
 * GET/DELETE `/mcp` lifecycle.
 */

import express, { Router, Request, Response, NextFunction, Express, RequestHandler } from 'express'
import type {
  SemanticQuery,
  SecurityContext,
  DatabaseExecutor,
  DrizzleDatabase,
  Cube,
  CacheConfig,
  RLSSetupFn,
  UsageEventsOptions
} from '../../server/index.js'
import type { AgentConfig } from '../../server/agent/types.js'
import { SemanticLayerCompiler } from '../../server/compiler.js'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { USAGE_EVENT_LIMITS } from '../../shared/usage-events/catalog.js'
import {
  formatErrorResponse,
  type MCPOptions
} from '../utils.js'
import {
  primeEventId,
  serializeSseEvent
} from '../mcp-transport.js'
import { ensureClientRequestHeaders } from '../cors-headers.js'
import { warnIfUsageEventsIgnored } from '../usage-events-option.js'
import { createCubeHttpHandler, withLocaleFromHeaders, type McpHttpPort } from '../core/index.js'
import { UsageEventBodyError } from '../core/event-body.js'

/**
 * Construct an {@link McpHttpPort} over an Express request/response pair.
 * Drives every core handler (REST + MCP); see `src/adapters/core`.
 */
function createExpressPort(req: Request, res: Response): McpHttpPort<Response> {
  return {
    getHeader: (name) => req.get(name),
    getBody: async () => req.body,
    getQueryParam: (name) => req.query[name] as string | undefined,
    send: (status, body) => res.status(status).json(body),
    setHeader: (name, value) => { res.setHeader(name, value) },
    sendEmpty: (status) => res.status(status).end(),
    sendSse: (status, body) => {
      res.status(status)
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')
      res.write(body)
      return res.end()
    }
  }
}

export interface ExpressAdapterOptions {
  /**
   * Pre-configured SemanticLayerCompiler instance.
   * When provided, skips creating a new compiler and cube registration (caller
   * manages it). Required to use per-tenant cube sets, since the caller must own
   * the compiler to call `registerCubeSet` — see docs/per-tenant-cube-sets.md.
   */
  semanticLayer?: SemanticLayerCompiler

  /**
   * Array of cube definitions to register.
   * Required unless `semanticLayer` is provided.
   */
  cubes?: Cube[]

  /**
   * Drizzle database instance (REQUIRED)
   * This is the core of drizzle-cube - Drizzle ORM integration
   * Accepts PostgreSQL, MySQL, or SQLite database instances
   */
  drizzle: PostgresJsDatabase<any> | MySql2Database<any> | BetterSQLite3Database<any> | DrizzleDatabase

  /**
   * Database schema for type inference (RECOMMENDED)
   * Provides full type safety for cube definitions
   */
  schema?: any

  /**
   * Extract security context from incoming HTTP request.
   * Called for EVERY API request to determine user permissions and multi-tenant isolation.
   *
   * This is your security boundary - ensure proper authentication and authorization here.
   *
   * @param req - Express Request object containing the incoming HTTP request
   * @param res - Express Response object
   * @returns Security context with organisationId, userId, roles, etc.
   *
   * @example
   * extractSecurityContext: async (req, res) => {
   *   // Extract JWT from Authorization header
   *   const token = req.headers.authorization?.replace('Bearer ', '')
   *   const decoded = await verifyJWT(token)
   *
   *   // Return context that will be available in all cube SQL functions
   *   return {
   *     organisationId: decoded.orgId,
   *     userId: decoded.userId,
   *     roles: decoded.roles
   *   }
   * }
   */
  extractSecurityContext: (req: Request, res: Response) => SecurityContext | Promise<SecurityContext>

  /**
   * Database engine type (optional - auto-detected if not provided)
   */
  engineType?: 'postgres' | 'mysql' | 'sqlite' | 'singlestore' | 'duckdb' | 'databend' | 'snowflake'

  /**
   * CORS configuration (optional)
   */
  cors?: CorsOptions

  /**
   * API base path (default: '/cubejs-api/v1')
   */
  basePath?: string

  /**
   * JSON body parser limit (default: '10mb'). The usage-events route has its own 64 KiB limit.
   */
  jsonLimit?: string

  /**
   * Cache configuration for query result caching
   * When provided, query results will be cached using the specified provider
   */
  cache?: CacheConfig

  /**
   * MCP (AI-Ready) endpoint configuration
   * Enables AI agents to discover and query your data
   * @default { enabled: true }
   */
  mcp?: MCPOptions

  /**
   * Agent configuration for the agentic AI notebook feature.
   * When provided, enables the POST /agent/chat SSE endpoint.
   * Requires `@anthropic-ai/sdk` as a peer dependency.
   */
  agent?: AgentConfig

  /**
   * Row-Level Security setup function.
   * When provided, every query execution opens a transaction, calls this function
   * to configure RLS (e.g., set JWT claims and switch Postgres roles), then runs the query.
   */
  rlsSetup?: RLSSetupFn

  /**
   * Sinks for drizzle-cube's usage events, such as dashboard views, and how to
   * identify the person and tenant behind a request. With a sink registered,
   * `/meta` lists the supported events and `POST {basePath}/events` accepts
   * them; with none, that endpoint answers 404 and the browser sends nothing.
   * Ignored, with a warning, when `semanticLayer` is provided: pass it to that
   * compiler instead.
   */
  usageEvents?: UsageEventsOptions
}

type CorsStaticOrigin = boolean | string | RegExp | Array<boolean | string | RegExp>
type CorsCustomOrigin = (
  requestOrigin: string | undefined,
  callback: (err: Error | null, origin?: CorsStaticOrigin) => void
) => void

/**
 * Options for the `cors` package, declared here so the adapter's public types
 * don't import `cors` (an optional peer): without it (or @types/cors) they
 * failed to resolve. Same shape as `cors`'s `CorsOptions`.
 */
export interface CorsOptions {
  origin?: CorsStaticOrigin | CorsCustomOrigin
  methods?: string | string[]
  allowedHeaders?: string | string[]
  exposedHeaders?: string | string[]
  credentials?: boolean
  maxAge?: number
  preflightContinue?: boolean
  optionsSuccessStatus?: number
}

type CorsMiddlewareFactory = (options: CorsOptions) => RequestHandler

const CORS_MISSING =
  "drizzle-cube: the Express adapter's `cors` option needs the `cors` package. Install it: npm install cors"

/**
 * `cors` is an optional peer, so it is loaded only when the `cors` option is
 * set: a static import made the whole Express adapter fail to load without it.
 * Loading starts when the router is created; requests wait for it. If `cors`
 * is missing, startup logs the fix and requests fail with it.
 */
function lazyCorsMiddleware(options: CorsOptions): RequestHandler {
  const middleware: Promise<RequestHandler> = (async () => {
    try {
      const { default: cors } = await import('cors')
      const factory: CorsMiddlewareFactory = cors
      return factory(options)
    } catch (error) {
      throw new Error(CORS_MISSING, { cause: error })
    }
  })()
  middleware.catch((error: Error) => console.error(error.message))
  return (req, res, next) => {
    middleware.then((handler) => handler(req, res, next), next)
  }
}

/**
 * Create Express router for Cube.js-compatible API
 */
export function createCubeRouter(
  options: ExpressAdapterOptions
): Router {
  const {
    cubes,
    drizzle,
    schema,
    extractSecurityContext,
    engineType,
    cors: corsConfig,
    basePath = '/cubejs-api/v1',
    jsonLimit = '10mb',
    cache,
    mcp = { enabled: true },
    agent: agentConfig
  } = options

  // Validate required options
  if (!options.semanticLayer && (!cubes || cubes.length === 0)) {
    throw new Error('At least one cube must be provided in the cubes array, or pass a pre-configured semanticLayer')
  }

  const router = Router()

  // Configure CORS if provided
  if (corsConfig) {
    // Only set allowedHeaders when one is configured: unset, `cors` allows
    // the headers the preflight asks for.
    const allowedHeaders = ensureClientRequestHeaders(corsConfig.allowedHeaders)
    const clientAwareCorsConfig: CorsOptions = allowedHeaders ? { ...corsConfig, allowedHeaders } : corsConfig
    router.use(lazyCorsMiddleware(clientAwareCorsConfig))
  }

  // Create semantic layer and register all cubes
  warnIfUsageEventsIgnored(options)
  const semanticLayer = options.semanticLayer ?? new SemanticLayerCompiler({
    drizzle,
    schema,
    engineType,
    cache,
    rlsSetup: options.rlsSetup,
    usageEvents: options.usageEvents
  })

  // Register cubes only when we created the compiler (not caller-managed)
  if (!options.semanticLayer && cubes) {
    cubes.forEach(cube => {
      semanticLayer.registerCube(cube)
    })
  }

  // Framework-agnostic core. The base-context thunk returns the pre-locale
  // context; the core does the locale merge. Every REST + MCP handler funnels
  // through here — this adapter only translates req/res to a port and routes.
  const httpHandler = createCubeHttpHandler({
    semanticLayer,
    // codeql[js/log-injection] error source is internal, not user-controlled
    onError: (error) => console.error('Query execution error:', error),
    mcp
  })

  // Per-request base-context thunk: the user's extractSecurityContext closed
  // over the real Express req/res. The core merges the request locale on top.
  const baseContext = (req: Request, res: Response) => () => extractSecurityContext(req, res)

  // Register before the router-wide parsers so this route can authenticate
  // first and apply its own lower body limit.
  if (semanticLayer.usageEvents.enabled) {
    const parseBody = express.json({ limit: USAGE_EVENT_LIMITS.maxBatchBytes })
    router.post(`${basePath}/events`, async (req: Request, res: Response) => {
      const port = createExpressPort(req, res)
      port.getBody = () => new Promise<unknown>((resolve, reject) => {
        parseBody(req, res, (error?: unknown) => {
          if (!error) {
            resolve(req.body)
            return
          }
          const status = typeof error === 'object' && 'status' in error ? error.status : undefined
          if (status === 400 || status === 413 || status === 415) {
            reject(new UsageEventBodyError(status, 'Unable to read usage-event request as JSON'))
          } else {
            reject(error)
          }
        })
      })
      await httpHandler.handleEventsPost(port, baseContext(req, res))
    })
  }

  router.use(express.json({ limit: jsonLimit }))
  router.use(express.urlencoded({ extended: true, limit: jsonLimit }))

  // ============================================
  // REST endpoints (all served via the core)
  // ============================================

  router.post(`${basePath}/load`, async (req: Request, res: Response) => {
    await httpHandler.handleLoadPost(createExpressPort(req, res), baseContext(req, res))
  })

  router.get(`${basePath}/load`, async (req: Request, res: Response) => {
    await httpHandler.handleLoadGet(createExpressPort(req, res), baseContext(req, res))
  })

  router.post(`${basePath}/batch`, async (req: Request, res: Response) => {
    await httpHandler.handleBatchPost(createExpressPort(req, res), baseContext(req, res))
  })

  router.get(`${basePath}/meta`, async (req: Request, res: Response) => {
    await httpHandler.handleMetaGet(createExpressPort(req, res), baseContext(req, res))
  })

  router.post(`${basePath}/sql`, async (req: Request, res: Response) => {
    await httpHandler.handleSqlPost(createExpressPort(req, res), baseContext(req, res))
  })

  router.get(`${basePath}/sql`, async (req: Request, res: Response) => {
    await httpHandler.handleSqlGet(createExpressPort(req, res), baseContext(req, res))
  })

  router.post(`${basePath}/dry-run`, async (req: Request, res: Response) => {
    await httpHandler.handleDryRunPost(createExpressPort(req, res), baseContext(req, res))
  })

  router.get(`${basePath}/dry-run`, async (req: Request, res: Response) => {
    await httpHandler.handleDryRunGet(createExpressPort(req, res), baseContext(req, res))
  })

  router.post(`${basePath}/explain`, async (req: Request, res: Response) => {
    await httpHandler.handleExplainPost(createExpressPort(req, res), baseContext(req, res))
  })

  // ============================================
  // Agent (Agentic AI Notebook) Endpoint
  // ============================================

  if (agentConfig) {
    /**
     * POST /cubejs-api/v1/agent/chat - Agentic AI notebook chat
     * Streams SSE events as the agent discovers data, executes queries,
     * and creates visualizations.
     */
    router.post(`${basePath}/agent/chat`, async (req: Request, res: Response) => {
      try {
        const { handleAgentChat } = await import('../../server/agent/handler.js')

        const { message, sessionId, history } = req.body as { message: string; sessionId?: string; history?: import('../../server/agent/types.js').AgentHistoryMessage[] }

        if (!message || typeof message !== 'string') {
          return res.status(400).json({ error: 'message is required and must be a string' })
        }

        // Resolve API key: server config or client header override
        let apiKey = (agentConfig.apiKey || '').trim()
        if (agentConfig.allowClientApiKey) {
          const clientKey = req.headers['x-agent-api-key'] as string | undefined
          if (clientKey) {
            apiKey = clientKey.trim()
          }
        }

        if (!apiKey && !agentConfig.llmProvider) {
          return res.status(401).json({
            error: 'No API key configured. Set agent.apiKey in server config or send X-Agent-Api-Key header.'
          })
        }

        // Per-request provider overrides from client headers
        const providerOverride = agentConfig.allowClientApiKey ? req.headers['x-agent-provider'] as string | undefined : undefined
        const modelOverride = agentConfig.allowClientApiKey ? req.headers['x-agent-model'] as string | undefined : undefined
        const baseURLOverride = agentConfig.allowClientApiKey ? req.headers['x-agent-provider-endpoint'] as string | undefined : undefined

        // Extract security context (required for all queries), merging request locale
        const securityContext = withLocaleFromHeaders(
          await extractSecurityContext(req, res),
          (header) => req.get(header)
        )

        // Build per-request system context from the callback (if configured)
        const systemContext = agentConfig.buildSystemContext?.(securityContext)

        // Set SSE headers
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive'
        })

        try {
          const events = handleAgentChat({
            message,
            sessionId,
            history,
            semanticLayer,
            securityContext,
            agentConfig,
            apiKey,
            systemContext,
            providerOverride,
            modelOverride,
            baseURLOverride,
          })

          for await (const event of events) {
            res.write(`data: ${JSON.stringify(event)}\n\n`)
          }
        } catch (error) {
          const errorEvent = {
            type: 'error',
            data: { message: error instanceof Error ? error.message : 'Stream failed' }
          }
          res.write(`data: ${JSON.stringify(errorEvent)}\n\n`)
        } finally {
          res.end()
        }
      } catch (error) {
        console.error('Agent chat error:', error)
        if (!res.headersSent) {
          res.status(500).json({
            error: error instanceof Error ? error.message : 'Agent chat failed'
          })
        }
      }
    })
  }

  // ============================================
  // MCP (AI-Ready) Endpoints
  // ============================================

  if (mcp.enabled !== false) {
    const mcpBasePath = mcp.basePath ?? '/mcp'
    /**
     * MCP Streamable HTTP endpoint (JSON-RPC 2.0 + optional SSE)
     * Implements MCP 2025-11-25 spec
     * POST /mcp      - JSON-RPC request/notification (dispatched via the core)
     * GET  /mcp      - Optional receive-only SSE channel (heartbeat only for now)
     * DELETE /mcp    - Session termination
     */
    router.post(`${mcpBasePath}`, async (req: Request, res: Response) => {
      await httpHandler.handleMcpPost(createExpressPort(req, res), baseContext(req, res))
    })

    router.get(`${mcpBasePath}`, async (req: Request, res: Response) => {
      const rejection = await httpHandler.authorizeMcpStream(createExpressPort(req, res), baseContext(req, res))
      if (rejection !== undefined) return rejection

      const eventId = primeEventId()
      res.status(200)
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')
      res.write(serializeSseEvent({
        jsonrpc: '2.0',
        method: 'mcp/ready',
        params: { protocol: 'streamable-http' }
      }, eventId, 15000))

      const keepAlive = setInterval(() => {
        res.write(': keep-alive\n\n')
      }, 15000)

      req.on('close', () => {
        clearInterval(keepAlive)
      })
    })

    /**
     * DELETE handler for session termination (MCP 2025-11-25)
     * Clients SHOULD send DELETE to terminate sessions
     */
    router.delete(`${mcpBasePath}`, async (req: Request, res: Response) => {
      const rejection = await httpHandler.authorizeMcpStream(createExpressPort(req, res), baseContext(req, res))
      if (rejection !== undefined) return rejection

      // For now, return 405 Method Not Allowed as we don't track sessions server-side
      // A full implementation would track sessions and clean up resources here
      return res.status(405).json({ error: 'Session termination not supported' })
    })
  }

  // Error handling middleware for the router
  router.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Express adapter error:', error)
    if (!res.headersSent) {
      res.status(500).json(formatErrorResponse(error, 500))
    }
  })

  return router
}

/**
 * Convenience function to mount Cube routes on an existing Express app
 */
export function mountCubeRoutes(
  app: Express,
  options: ExpressAdapterOptions
): Express {
  const cubeRouter = createCubeRouter(options)
  app.use('/', cubeRouter)
  return app
}

/**
 * Create a complete Express app with Cube.js routes
 *
 * @example
 * const app = createCubeApp({
 *   cubes: [salesCube, employeesCube],
 *   drizzle: db,
 *   schema,
 *   extractSecurityContext: async (req, res) => {
 *     const token = req.headers.authorization?.replace('Bearer ', '')
 *     const decoded = await verifyJWT(token)
 *     return { organisationId: decoded.orgId, userId: decoded.userId }
 *   }
 * })
 */
export function createCubeApp(
  options: ExpressAdapterOptions
): Express {
  const app = express()
  return mountCubeRoutes(app, options)
}

// Re-export types for convenience
export type { SecurityContext, DatabaseExecutor, SemanticQuery, DrizzleDatabase }
