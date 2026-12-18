import type { SemanticLayerCompiler, SecurityContext } from '../server/index.js'
import {
  getDefaultMCPPrompts,
  getDefaultMcpInstructions,
  type MCPPrompt
} from '../server/ai/mcp-prompts.js'
import { QUERY_PARAMS_SCHEMA } from '../server/ai/query-schema.js'
import {
  RECORDS_TABLE_CHART_CONFIG_SCHEMA,
  RECORDS_TABLE_DISPLAY_CONFIG_SCHEMA
} from '../server/ai/chart-schema.js'
import {
  handleDiscover,
  handleValidate,
  handleLoad,
  generateRequestId,
  type DiscoverRequest,
  type ValidateRequest,
  type LoadRequest,
  type McpAppConfig
} from './utils.js'

// Re-export McpAppConfig for adapters that import from mcp-transport
export type { McpAppConfig }

// Re-export MCPPrompt for external consumers
export { type MCPPrompt }

// MCP App visualization constants
export const MCP_APP_RESOURCE_URI = 'ui://drizzle-cube/visualization.html'
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'

import { MCP_APP_CHART_TYPES } from '../mcp-app/chartTypes.js'

/**
 * Chart types the `chart` tool may be asked for: everything the MCP App can
 * render, minus the content-only ones that ignore the query the tool requires.
 * Derived so the model is never offered a type the app would silently fall back
 * to a table for. `chartTypes.ts` is value-import-free from the client graph, so
 * this stays a plain string array in the adapters build.
 */
const CHART_TOOL_TYPES: string[] = MCP_APP_CHART_TYPES.filter(
  // `markdown` renders static text and takes no query — nothing for this tool to run.
  type => type !== 'markdown'
)

/**
 * Inject the MCP App config into an MCP App HTML document. Pure: the
 * HTML is passed in, so callers decide how (and whether) to load the blob.
 * Returns `html` unchanged when it is empty (not yet built) or no config is given.
 *
 * The locale, theme and color palette go into a config script. The host
 * stylesheet goes into a `<style>` element after it, the last element of the
 * head, so its rules come after the bundled styles. The app puts the host
 * font families before this element, so the stylesheet wins over them.
 */
export function injectMcpAppConfig(html: string, config?: McpAppConfig): string {
  if (!html || !config) return html
  // Escape every `<` → `\u003c` so a string cannot close the script block or open a comment in it
  const safeJson = JSON.stringify({
    defaultLocale: config.defaultLocale,
    detectBrowserLocale: config.detectBrowserLocale,
    theme: config.theme,
    colorPalette: config.colorPalette,
  }).replace(/</g, '\\u003c')
  const script = `<script>window.__DRIZZLE_CUBE_MCP_APP_CONFIG__ = ${safeJson}</script>`
  // Escape a closing style tag so the stylesheet cannot end its own element
  const style = config.stylesheet
    ? `<style data-dc-mcp-app-stylesheet>${config.stylesheet.replace(/<\/(style)/gi, '<\\/$1')}</style>`
    : ''
  // A function replacement keeps `$` patterns in the host CSS as they are
  return html.replace('</head>', () => `${script}${style}</head>`)
}

/**
 * Get the bundled MCP App HTML, optionally with locale config injected.
 * Returns an empty string if the app is not yet built.
 *
 * The ~2 MB HTML blob is loaded with a dynamic `import()` on first use, never at
 * module load: it is only wanted when `mcp.app` is on and a client actually
 * lists/reads the visualization resource. Every adapter imports this module, so
 * a static import here would put the blob in every consumer's server bundle
 * even with `mcp.enabled: false`. In the published build the specifier is
 * rewritten to `drizzle-cube/mcp-app-html`, which consumers may alias to a stub
 * — see `mcp-app-html.ts`.
 */
export async function getMcpAppHtml(config?: McpAppConfig): Promise<string> {
  const { mcpAppHtml } = await import('./mcp-app-html.js')
  return injectMcpAppConfig(mcpAppHtml, config)
}

export type JsonRpcId = string | number | null | undefined

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: JsonRpcId
  method: string
  params?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export interface McpDispatchContext {
  semanticLayer: SemanticLayerCompiler
  extractSecurityContext: (req: any, res: any) => SecurityContext | Promise<SecurityContext>
  rawRequest: unknown
  rawResponse: unknown
  negotiatedProtocol?: string | null
  resources?: MCPResource[]
  prompts?: MCPPrompt[]
  /**
   * Pre-resolved instructions string returned in the `initialize` result
   * (`InitializeResult.instructions` per MCP spec). When omitted, falls
   * back to `getDefaultMcpInstructions()`. Adapters resolve this from the
   * `MCPOptions.instructions` resolver before calling `dispatchMcpMethod`.
   */
  instructions?: string
  /** Enable MCP App visualization for load tool */
  appEnabled?: boolean
  /** Locale configuration for the MCP App (only used when appEnabled is true) */
  appConfig?: McpAppConfig
  /** Optional name for the MCP serverInfo.name field. Defaults to 'drizzle-cube'. */
  serverName?: string
}

export interface MCPResource {
  uri: string
  name: string
  description: string
  mimeType: string
  text: string
}

export type MCPPromptResolver = MCPPrompt[] | ((defaults: MCPPrompt[]) => MCPPrompt[])
export type MCPResourceResolver = MCPResource[] | ((defaults: MCPResource[]) => MCPResource[])
export type MCPInstructionsResolver = string | ((defaults: string) => string)

export interface ProtocolNegotiation {
  ok: boolean
  negotiated: string | null
  supported: string[]
}

export const SUPPORTED_MCP_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26']
export const DEFAULT_MCP_PROTOCOL = '2025-11-25'

export function negotiateProtocol(headers: Record<string, string | string[] | undefined>): ProtocolNegotiation {
  const requested = normalizeHeader(headers['mcp-protocol-version'])
  const negotiated = requested || DEFAULT_MCP_PROTOCOL
  return {
    ok: SUPPORTED_MCP_PROTOCOLS.includes(negotiated),
    negotiated: SUPPORTED_MCP_PROTOCOLS.includes(negotiated) ? negotiated : null,
    supported: SUPPORTED_MCP_PROTOCOLS
  }
}

export function wantsEventStream(accept: string | null | undefined): boolean {
  if (!accept) return false
  const values = accept.split(',').map(v => v.trim().toLowerCase())
  const hasSse = values.includes('text/event-stream')
  const hasJson = values.includes('application/json')
  // Prefer JSON when both are offered; stream only when client explicitly prefers SSE
  return hasSse && !hasJson
}

/**
 * MCP Session ID header name (per 2025-11-25 spec)
 */
export const MCP_SESSION_ID_HEADER = 'mcp-session-id'

/**
 * MCP Protocol Version header name (per 2025-11-25 spec)
 */
export const MCP_PROTOCOL_VERSION_HEADER = 'mcp-protocol-version'

/**
 * Validate the Accept header per MCP 2025-11-25 spec.
 * Client MUST include both `application/json` and `text/event-stream` as supported content types.
 *
 * @returns true if valid, false if invalid
 */
export function validateAcceptHeader(accept: string | null | undefined): boolean {
  if (!accept) return false
  const values = accept.split(',').map(v => v.trim().toLowerCase().split(';')[0])
  const hasJson = values.some(v => v === 'application/json')
  const hasSse = values.some(v => v === 'text/event-stream')
  const hasWildcard = values.some(v => v === '*/*')
  // Accept if both JSON and SSE are present (spec-compliant),
  // or if JSON alone is present (Claude app initial probe),
  // or if wildcard is present (generic HTTP clients)
  return (hasJson && hasSse) || hasJson || hasWildcard
}

export interface OriginValidationOptions {
  /**
   * List of allowed origins (e.g., ['http://localhost:3000', 'https://myapp.com']).
   * If not provided, the default policy admits loopback origins (localhost / 127.x /
   * [::1]) plus non-browser clients that send no Origin header; any other browser
   * Origin is rejected. Include the wildcard `'*'` to allow ALL origins (permissive
   * mode — discouraged; prefer listing exact origins or enabling auth).
   */
  allowedOrigins?: string[]
  /**
   * If true, allows requests without an Origin header (non-browser / server-to-server
   * clients such as the Claude MCP connector, curl, Postman).
   * @default true
   */
  allowMissingOrigin?: boolean
}

/**
 * True when an already-parsed Origin points at the local loopback interface
 * (localhost, the 127.0.0.0/8 range, or IPv6 ::1), on any scheme/port.
 * Loopback origins can only be reached by a page genuinely served from the same
 * machine, so they are not a DNS-rebinding vector.
 */
function isLoopbackOrigin(parsedOrigin: URL): boolean {
  // URL.hostname keeps the brackets on IPv6 literals (e.g. `[::1]`); accept both forms.
  const host = parsedOrigin.hostname
  return (
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  )
}

/**
 * Validate the Origin header per MCP 2025-11-25 spec.
 * Servers MUST validate Origin to prevent DNS rebinding attacks.
 * If Origin is present and invalid, MUST respond with 403 Forbidden.
 *
 * Default policy (no `allowedOrigins`): admit loopback origins and requests with no
 * Origin header (non-browser / server-to-server clients); reject every other browser
 * Origin. Configure `allowedOrigins` to expose a browser front-end, or include `'*'`
 * to restore fully-permissive behavior.
 *
 * @returns { valid: true } if allowed, or { valid: false, reason: string } if blocked
 */
export function validateOriginHeader(
  origin: string | null | undefined,
  options: OriginValidationOptions = {}
): { valid: true } | { valid: false; reason: string } {
  const { allowMissingOrigin = true, allowedOrigins } = options

  // No Origin header - typically non-browser / server-to-server clients
  // (Claude MCP connector, curl, Postman, etc.)
  if (!origin) {
    if (allowMissingOrigin) {
      return { valid: true }
    }
    return { valid: false, reason: 'Origin header is required' }
  }

  // Parse the origin once; both the default and configured policies need it.
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(origin)
  } catch {
    return { valid: false, reason: 'Invalid Origin header format' }
  }

  const hasAllowlist = allowedOrigins && allowedOrigins.length > 0

  // Explicit wildcard opt-in: allow ALL origins (permissive mode).
  if (hasAllowlist && allowedOrigins!.includes('*')) {
    return { valid: true }
  }

  // Default policy (no allowlist configured): admit loopback origins only.
  // This blocks DNS rebinding, where the request arrives with a foreign Origin
  // (e.g. https://evil.example) after being rebound to a loopback/intranet address.
  if (!hasAllowlist) {
    if (isLoopbackOrigin(parsedOrigin)) {
      return { valid: true }
    }
    return {
      valid: false,
      reason: 'Origin not allowed (default policy permits loopback origins only; configure mcp.allowedOrigins to allow this origin)'
    }
  }

  // Check against explicit allowed origins.
  const normalized = allowedOrigins!.map(o => {
    try {
      return new URL(o).origin
    } catch {
      return o
    }
  })
  if (normalized.includes(parsedOrigin.origin)) {
    return { valid: true }
  }

  return { valid: false, reason: 'Origin not in allowed list' }
}

/**
 * Build {@link OriginValidationOptions} from an MCP config, forwarding the
 * configured allowlist (if any) so `validateOriginHeader` applies the same policy
 * for POST, GET, and DELETE `/mcp` across every adapter. When `allowedOrigins` is
 * absent, the loopback-only default policy applies.
 */
export function originOptionsFromMcp(
  mcp: { allowedOrigins?: string[] }
): OriginValidationOptions {
  return mcp.allowedOrigins ? { allowedOrigins: mcp.allowedOrigins } : {}
}

/**
 * Extract a Bearer token from an Authorization header.
 * Returns the token string if present and well-formed, or null otherwise.
 */
export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader) return null
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader)
  return match ? match[1] : null
}

/**
 * Build a WWW-Authenticate challenge header value per MCP / RFC 9728.
 * Points the client to the Protected Resource Metadata document so it can
 * discover the authorization server and begin the OAuth 2.1 flow.
 */
export function buildWwwAuthenticateChallenge(resourceMetadataUrl: string): string {
  return `Bearer resource_metadata="${resourceMetadataUrl}"`
}

export function serializeSseEvent(payload: unknown, eventId?: string, retryMs?: number): string {
  const lines: string[] = []
  if (eventId) {
    lines.push(`id: ${eventId}`)
  }
  if (retryMs && retryMs > 0) {
    lines.push(`retry: ${retryMs}`)
  }
  lines.push(`event: message`)
  lines.push(`data: ${JSON.stringify(payload)}`)
  lines.push('')
  return lines.join('\n')
}

export function buildJsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) }
  }
}

export function buildJsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    result
  }
}

export function parseJsonRpc(body: unknown): JsonRpcRequest | null {
  if (!body || typeof body !== 'object') return null
  const candidate = body as Record<string, unknown>
  if (candidate.jsonrpc !== '2.0' || typeof candidate.method !== 'string') return null
  const request: JsonRpcRequest = {
    jsonrpc: '2.0',
    method: candidate.method,
    id: candidate.id as JsonRpcId,
    params: candidate.params
  }
  return request
}

/** Resolved per-request MCP state shared by the method handlers. */
interface McpDispatchState {
  appEnabled?: boolean
  serverName: string
  prompts: MCPPrompt[]
  /**
   * Resolves the resource list for THIS request, including the caller's schema
   * resource. A thunk rather than an array because the schema resource is the
   * tenant's cube metadata: it is resolved from the request's security context
   * on every message, and never cached across requests or sessions.
   */
  getResources: () => Promise<MCPResource[]>
  instructions: string
}

/** Build the `initialize` result, negotiating the protocol version. */
function buildInitializeResult(params: unknown, state: McpDispatchState): unknown {
  // MCP 2025-11-25: Client sends protocolVersion in params. If we support it,
  // respond with the same version; otherwise respond with our latest supported.
  const clientRequestedVersion = (params as any)?.protocolVersion as string | undefined
  const responseVersion =
    clientRequestedVersion && SUPPORTED_MCP_PROTOCOLS.includes(clientRequestedVersion)
      ? clientRequestedVersion
      : DEFAULT_MCP_PROTOCOL

  return {
    protocolVersion: responseVersion,
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
      sampling: {}
    },
    sessionId: primeEventId(),
    serverInfo: {
      name: state.serverName,
      // Use safe check for process.env to support edge runtimes (Cloudflare Workers, etc.)
      version: typeof process !== 'undefined' ? process.env?.npm_package_version || 'dev' : 'worker'
    },
    // MCP spec: InitializeResult.instructions — the only server-authored
    // string clients are expected to surface to the model. Tells the LLM
    // it MUST call discover first and read the queryLanguageReference
    // returned in that response before constructing any query.
    instructions: state.instructions
  }
}

/** Build the `resources/list` result. */
async function buildResourcesList(state: McpDispatchState): Promise<unknown> {
  const resources = await state.getResources()
  return {
    resources: resources.map(({ uri, name, description, mimeType }) => ({
      uri,
      name,
      description,
      mimeType
    })),
    nextCursor: ''
  }
}

/** Build the `resources/read` result for the requested (or first) resource. */
async function buildResourceRead(params: unknown, state: McpDispatchState): Promise<unknown> {
  const uri = (params as any)?.uri as string | undefined
  const resources = await state.getResources()
  const resource = resources.find(r => r.uri === uri) || resources[0]
  if (!resource) throw jsonRpcError(-32602, 'resource not found')
  return {
    contents: [
      {
        uri: resource.uri,
        mimeType: resource.mimeType,
        text: resource.text
      }
    ]
  }
}

/** Build the `prompts/get` result for the requested (or first) prompt. */
function buildPromptGet(params: unknown, state: McpDispatchState): unknown {
  const name = (params as any)?.name as string | undefined
  const prompt = state.prompts.find(p => p.name === name) || state.prompts[0]
  if (!prompt) throw jsonRpcError(-32602, 'prompt not found')
  return {
    name: prompt.name,
    description: prompt.description,
    messages: prompt.messages
  }
}

export async function dispatchMcpMethod(
  method: string,
  params: unknown,
  ctx: McpDispatchContext
): Promise<unknown> {
  const { appEnabled, appConfig } = ctx
  // The static resources only — the metadata-derived schema resource is added
  // per request below, under the caller's security context.
  const baseResources = ctx.resources ?? RESOURCES
  const state: McpDispatchState = {
    appEnabled,
    serverName: ctx.serverName ?? 'drizzle-cube',
    prompts: ctx.prompts ?? PROMPTS,
    getResources: async () => {
      const securityContext = await ctx.extractSecurityContext(ctx.rawRequest, ctx.rawResponse)
      const resources = buildMcpResources(ctx.semanticLayer, securityContext, baseResources)
      // Add MCP App visualization resource when app mode is enabled
      return appEnabled ? [...resources, ...(await getMcpAppResource(appConfig))] : resources
    },
    instructions: ctx.instructions ?? getDefaultMcpInstructions()
  }

  switch (method) {
    case 'initialize':
      return buildInitializeResult(params, state)

    case 'list_tools':
    case 'tools/list':
      return { tools: buildToolList({ appEnabled }), nextCursor: '' }

    case 'call_tool':
    case 'tools/call':
      return executeToolCall(params, ctx)

    case 'resources/list':
      return await buildResourcesList(state)

    case 'resources/templates/list':
      return { resourceTemplates: [], nextCursor: '' }

    case 'resources/read':
      return await buildResourceRead(params, state)

    case 'prompts/list':
      return {
        prompts: state.prompts.map(({ name, description }) => ({ name, description })),
        nextCursor: ''
      }

    case 'ping':
      return { }

    // Handle the initialized notification (sent by client after receiving
    // InitializeResult). Client is indicating it's ready for normal operations;
    // no response needed (this is a notification).
    case 'notifications/initialized':
      return {}

    case 'prompts/get':
      return buildPromptGet(params, state)

    default:
      throw jsonRpcError(-32601, `Unknown MCP method: ${method}`)
  }
}

export function jsonRpcError(code: number, message: string, data?: unknown): Error & { code: number; data?: unknown } {
  const err = new Error(message) as Error & { code: number; data?: unknown }
  err.code = code
  if (data !== undefined) {
    err.data = data
  }
  return err
}

export function normalizeHeader(value: string | string[] | undefined): string | null {
  if (!value) return null
  if (Array.isArray(value)) {
    return value[0] || null
  }
  return value
}

export function isNotification(request: JsonRpcRequest): boolean {
  return request.id === undefined || request.id === null
}

export function primeEventId(): string {
  return `evt-${generateRequestId()}`
}

export function buildToolList(options?: { appEnabled?: boolean }) {
  const tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; _meta?: unknown }> = [
    {
      name: 'discover',
      description: `MANDATORY FIRST CALL. You MUST call this before constructing any query — even if you think you know the schema.

Returns:
- 'cubes': matched cubes with measures, dimensions, joins, and metadata hints (eventStream for funnels, etc.)
- 'queryLanguageReference': the COMPLETE TypeScript DSL for query construction. This is the source of truth for field naming, filter operators, time dimensions, and analysis modes (funnel/flow/retention). READ IT before building queries — do not guess syntax.
- 'dateFilteringGuide': decision tree for date filtering vs time grouping. READ IT whenever the user mentions a time period — this is the #1 source of incorrect queries.

The 'joins' property on each cube shows relationships. You can include dimensions from ANY related cube in your query — the system auto-joins them.

Example: If Productivity has a join to Employees, you can query:
{ "measures": ["Productivity.totalPullRequests"], "dimensions": ["Employees.name"] }`,
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'Keyword to search (e.g., "sales", "employees")' },
          intent: { type: 'string', description: 'Natural language goal (e.g., "analyze productivity trends")' },
          limit: { type: 'number', description: 'Max results (default: 10)' },
          minScore: { type: 'number', description: 'Min relevance 0-1 (default: 0.1)' }
        }
      }
    },
    {
      name: 'validate',
      description: `Validate a query and get auto-corrections for issues.

Checks:
- Field existence (measures, dimensions exist in schema)
- Filter syntax and operators
- Cross-cube join validity

Returns corrected query if issues found, plus the generated SQL for debugging.`,
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'object',
            description: 'CubeQuery to validate'
          }
        }
      }
    },
    {
      name: 'load',
      description: `Execute a semantic query and return aggregated results.

PREREQUISITE: You MUST have called 'discover' first in this session. The discover response contains the 'queryLanguageReference' (full DSL) and 'dateFilteringGuide' you need to construct a correct query. If you have not yet called discover, call it NOW before calling load.

Supports regular queries (measures/dimensions), funnel, flow, and retention analysis modes — see the queryLanguageReference returned by discover for the full DSL.

Key rules (the queryLanguageReference is authoritative — these are reminders, not the full spec):
- Fields are EXACTLY "CubeName.fieldName" (two parts, one dot). Copy verbatim from discover.
- Cross-cube joins: include dimensions from related cubes (system auto-joins).
- Aggregated totals over a period: use filters with inDateRange — NOT timeDimensions.
- Time series ("by month", "daily trend"): use timeDimensions WITH granularity.
- Top N: filters + order + limit.

For display, use the exact stored ID's entry in annotation.dimensions[member].meta.categories when available. Other nonempty IDs use meta.unmappedValueDisplay when configured. Both supply optional labels and colors. Use the raw category IDs for filters and follow-up queries.

Use "load" for data retrieval. Use "chart" to visualise results with an interactive chart.`,
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'object',
            description: 'Semantic query object. Regular: { measures, dimensions, filters, timeDimensions, order, limit }. Funnel: { funnel: {...} }. Flow: { flow: {...} }. Retention: { retention: {...} }.',
            properties: QUERY_PARAMS_SCHEMA
          }
        }
      }
    }
  ]

  // When MCP App is enabled, add the "chart" tool with UI visualization
  if (options?.appEnabled) {
    tools.push({
      name: 'chart',
      description: `Execute a semantic query and render an interactive chart visualization.

Same query format as "load", but renders results in the MCP App chart UI.
Include a "chart" object to control the visualization.

Chart types: ${CHART_TOOL_TYPES.join(', ')}
Guidelines: single number -> kpiNumber, trend -> line/area, categories -> bar, part-of-whole -> pie, correlation -> scatter/bubble, distribution -> boxPlot, record-level listing -> recordsTable

recordsTable renders one row per record, so pair it with "ungrouped": true in the query. Its columns are plain text unless you say otherwise: use chart.displayConfig.columnFormats to give each column a kind (number, date, badge, progress, link), which is what makes the listing readable. A link column needs a linkTemplate such as "/employees/{Employees.id}".`,
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'object',
            description: 'Semantic query object. Same format as the load tool.',
            properties: QUERY_PARAMS_SCHEMA
          },
          chart: {
            type: 'object',
            description: 'Chart configuration for the visualization. If omitted, chart type is auto-detected from query shape.',
            properties: {
              type: {
                type: 'string',
                enum: CHART_TOOL_TYPES,
                description: 'Chart type to render'
              },
              title: {
                type: 'string',
                description: 'Chart title'
              },
              chartConfig: {
                type: 'object',
                description: 'Axis configuration — same schema as agent add_portlet chartConfig.',
                properties: {
                  xAxis: { type: 'array', items: { type: 'string' }, description: 'Dimension fields for X axis' },
                  yAxis: { type: 'array', items: { type: 'string' }, description: 'Measure fields for Y axis' },
                  series: { type: 'array', items: { type: 'string' }, description: 'Dimension for series splitting (grouped/stacked)' },
                  yAxisAssignment: {
                    type: 'object',
                    description: 'Dual Y-axis: map measure fields to "left" or "right". Only bar/line/area with 2+ measures of different scales.'
                  },
                  sizeField: { type: 'string', description: 'Bubble chart size field' },
                  colorField: { type: 'string', description: 'Bubble chart color field' },
                  ...RECORDS_TABLE_CHART_CONFIG_SCHEMA
                }
              },
              displayConfig: {
                type: 'object',
                description: 'Display options.',
                properties: {
                  showLegend: { type: 'boolean' },
                  showGrid: { type: 'boolean' },
                  showTooltip: { type: 'boolean' },
                  stacked: { type: 'boolean' },
                  stackType: { type: 'string', enum: ['none', 'normal', 'percent'] },
                  orientation: { type: 'string', enum: ['horizontal', 'vertical'] },
                  ...RECORDS_TABLE_DISPLAY_CONFIG_SCHEMA
                }
              },
              // Backward-compatible flat aliases (deprecated — use chartConfig instead)
              xAxis: { type: 'string', description: 'Deprecated: use chartConfig.xAxis' },
              yAxis: { type: 'array', items: { type: 'string' }, description: 'Deprecated: use chartConfig.yAxis' }
            }
          }
        }
      }
    })

    // Attach MCP App UI to the chart tool only
    const chartTool = tools.find(t => t.name === 'chart')
    if (chartTool) {
      ;(chartTool as any)._meta = {
        ui: { resourceUri: MCP_APP_RESOURCE_URI }
      }
    }
  }

  return tools
}

async function executeToolCall(params: unknown, ctx: McpDispatchContext) {
  const { semanticLayer, extractSecurityContext, rawRequest, rawResponse } = ctx
  const p = (params || {}) as { name?: string; arguments?: unknown }
  if (!p.name) {
    throw jsonRpcError(-32602, 'name is required for tools/call')
  }
  const args = p.arguments
  try {
    switch (p.name) {
      case 'discover': {
        // Discovery reads the caller's cube set, so it needs their context —
        // there is no longer an unauthenticated view of the schema. A throwing
        // extractor falls through to the catch below and comes back as an
        // isError tool result the model can react to.
        const securityContext = await extractSecurityContext(rawRequest, rawResponse)
        return wrapContent(await handleDiscover(semanticLayer, securityContext, (args || {}) as DiscoverRequest))
      }
      case 'validate': {
        const body = (args || {}) as ValidateRequest
        if (!body.query) throw jsonRpcError(-32602, 'query is required')
        // Validation is against this caller's cubes. This used to tolerate a
        // failing extractor and validate against the base set with the SQL
        // omitted; that is a base-set escape hatch and is gone.
        const securityContext = await extractSecurityContext(rawRequest, rawResponse)
        return wrapContent(await handleValidate(semanticLayer, securityContext, body))
      }
      case 'load': {
        const body = (args || {}) as LoadRequest
        if (!body.query) throw jsonRpcError(-32602, 'query is required')
        const securityContext = await extractSecurityContext(rawRequest, rawResponse)
        return wrapContent(await handleLoad(semanticLayer, securityContext, body))
      }
      case 'chart': {
        // Same as load but rendered in the MCP App UI (has _meta.ui attached)
        const body = (args || {}) as LoadRequest
        if (!body.query) throw jsonRpcError(-32602, 'query is required')
        const securityContext = await extractSecurityContext(rawRequest, rawResponse)
        return wrapContent(await handleLoad(semanticLayer, securityContext, body))
      }
      default:
        throw jsonRpcError(-32601, `Unknown tool: ${p.name}`)
    }
  } catch (err) {
    // Per MCP spec, tool execution errors should be returned as successful
    // JSON-RPC results with isError: true — not as JSON-RPC protocol errors.
    // This lets the AI model see and react to the error message.
    const isProtocolError = (err as any)?.code === -32602 || (err as any)?.code === -32601
    if (isProtocolError) throw err // Re-throw actual protocol errors (missing params, unknown tool)

    const message = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
      isError: true
    }
  }
}

function wrapContent(result: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: typeof result === 'string' ? result : JSON.stringify(result)
      }
    ],
    isError: false
  }
}

// ---------------------------------------------
// MCP App visualization resource
// ---------------------------------------------

async function getMcpAppResource(config?: McpAppConfig): Promise<MCPResource[]> {
  const html = await getMcpAppHtml(config)
  if (!html) return []
  return [{
    uri: MCP_APP_RESOURCE_URI,
    name: 'Drizzle Cube Visualization',
    description: 'Interactive chart visualization for query results',
    mimeType: MCP_APP_MIME_TYPE,
    text: html
  }]
}

// ---------------------------------------------
// Static prompts and resources for MCP clients
// Prompts are defined in src/server/ai/mcp-prompts.ts
// ---------------------------------------------

// Use prompts from AI module
const PROMPTS = getDefaultMCPPrompts()

const RESOURCES = [
  {
    uri: 'drizzle-cube://quickstart',
    name: 'Drizzle Cube MCP Quickstart',
    description: 'Minimal guide for using discover/validate/load',
    mimeType: 'text/markdown',
    text: [
      '# Drizzle Cube MCP Quickstart',
      '',
      'Tools:',
      '- discover: { topic?, intent?, limit?, minScore? } -> cubes list',
      '- validate: { query } -> corrected query + issues',
      '- load: { query } -> data + annotation (text only)',
      '- chart: { query, chart? } -> data + interactive chart visualization',
      '',
      'Recommended flow:',
      '1) tools/call name=discover intent="<goal>"',
      '2) tools/call name=validate query=<draft> (optional)',
      '3) tools/call name=load query=<validated> (data only) OR name=chart query=<validated> chart={type, ...} (with visualization)',
      '',
      'Query shapes supported:',
      '- regular: { measures, dimensions, filters, timeDimensions, order, limit, offset, ungrouped }',
      '- funnel: { funnel: { bindingKey, timeDimension, steps[], includeTimeMetrics?, globalTimeWindow? } }',
      '- flow: { flow: { bindingKey, timeDimension, eventDimension, startingStep: { name, filter }, stepsBefore, stepsAfter } }',
      '- retention: { retention: { timeDimension, bindingKey, dateRange: { start, end }, granularity, periods, retentionType } }',
      '',
      'Filter rules: flat arrays of { member, operator, values }. Use { and: [...] } or { or: [...] } for logical grouping.'
    ].join('\n')
  },
  {
    uri: 'drizzle-cube://query-shapes',
    name: 'Query Shapes Reference',
    description: 'Detailed schema examples for regular, funnel, flow, and retention queries',
    mimeType: 'text/markdown',
    text: [
      '# Query Shapes',
      '',
      '## Regular query',
      '```json',
      '{',
      '  "measures": ["Sales.count"],',
      '  "dimensions": ["Sales.channel"],',
      '  "filters": [',
      '    { "member": "Sales.status", "operator": "equals", "values": ["paid"] },',
      '    { "or": [',
      '      { "member": "Sales.region", "operator": "equals", "values": ["US"] },',
      '      { "member": "Sales.region", "operator": "equals", "values": ["EU"] }',
      '    ]}',
      '  ],',
      '  "timeDimensions": [{ "dimension": "Sales.createdAt", "dateRange": "last 30 days", "granularity": "day" }],',
      '  "order": { "Sales.createdAt": "asc" },',
      '  "limit": 500',
      '}',
      '```',
      '',
      '## Funnel',
      '```json',
      '{',
      '  "funnel": {',
      '    "bindingKey": "Events.userId",',
      '    "timeDimension": "Events.timestamp",',
      '    "steps": [',
      '      {',
      '        "name": "Signup",',
      '        "filter": [',
      '          { "member": "Events.eventType", "operator": "equals", "values": ["signup"] },',
      '          { "member": "Events.timestamp", "operator": "inDateRange", "values": ["last 6 months"] }',
      '        ]',
      '      },',
      '      {',
      '        "name": "Purchase",',
      '        "filter": [{ "member": "Events.eventType", "operator": "equals", "values": ["purchase"] }],',
      '        "timeToConvert": "P7D"',
      '      }',
      '    ],',
      '    "includeTimeMetrics": true',
      '  }',
      '}',
      '```',
      '',
      '## Flow',
      '```json',
      '{',
      '  "flow": {',
      '    "bindingKey": "Events.userId",',
      '    "timeDimension": "Events.timestamp",',
      '    "eventDimension": "Events.eventType",',
      '    "startingStep": {',
      '      "name": "Checkout",',
      '      "filter": { "member": "Events.eventType", "operator": "equals", "values": ["checkout"] }',
      '    },',
      '    "stepsBefore": 2,',
      '    "stepsAfter": 3',
      '  }',
      '}',
      '```',
      '',
      '## Retention',
      '```json',
      '{',
      '  "retention": {',
      '    "timeDimension": "Events.timestamp",',
      '    "bindingKey": "Events.userId",',
      '    "dateRange": { "start": "2024-01-01", "end": "2024-03-31" },',
      '    "granularity": "week",',
      '    "periods": 8,',
      '    "retentionType": "classic",',
      '    "breakdownDimensions": ["Events.country"]',
      '  }',
      '}',
      '```',
      '',
      '### Filter operators',
      'String: equals, notEquals, contains, notContains, startsWith, notStartsWith, endsWith, notEndsWith, like, notLike, ilike, regex, notRegex',
      'Numeric: gt, gte, lt, lte, between, notBetween',
      'Set: in, notIn, set, notSet, isEmpty, isNotEmpty',
      'Date: inDateRange, beforeDate, afterDate',
      'No values: set, notSet, isEmpty, isNotEmpty (omit values)',
      'Empty values: notEquals, notIn, notContains, notStartsWith and notEndsWith also keep rows whose value is empty (null). Add a `set` filter on the same member to leave those out.',
      'Unknown operators are rejected by validation.',
      '',
      '### Time handling',
      '- Aggregated totals: use filters with inDateRange (NOT timeDimensions)',
      '- Time series grouping: use timeDimensions with granularity',
      '- A timeDimension without granularity is only a date filter (no time column)',
      '- inDateRange values: ["last 3 months"] (one relative string) or ["2024-01-01", "2024-03-31"]',
      '- Relative ranges: today, yesterday, tomorrow, this/last/next week|month|quarter|year, last N days|weeks|months|quarters|years',
      '- Combine an inDateRange filter with timeDimensions only when they are on DIFFERENT fields',
      '- Period comparison: use compareDateRange in timeDimensions'
    ].join('\n')
  }
]

export function getDefaultResources(): MCPResource[] {
  return RESOURCES
}

export function getDefaultPrompts(): MCPPrompt[] {
  return PROMPTS
}

/**
 * Default instructions string returned in `InitializeResult.instructions`.
 * Re-exported here so adapter consumers don't need to reach into `server/ai`.
 */
export function getDefaultInstructions(): string {
  return getDefaultMcpInstructions()
}

export function resolveMcpPrompts(prompts?: MCPPromptResolver): MCPPrompt[] {
  const defaults = getDefaultPrompts()
  if (typeof prompts === 'function') {
    return prompts(defaults)
  }
  return prompts ?? defaults
}

export function resolveMcpResources(resources?: MCPResourceResolver): MCPResource[] {
  const defaults = getDefaultResources()
  if (typeof resources === 'function') {
    return resources(defaults)
  }
  return resources ?? defaults
}

/**
 * Resolve the MCP instructions string for the `initialize` response.
 *
 * - `undefined` → returns the built-in defaults.
 * - `string`    → replaces the defaults entirely.
 * - `(defaults) => string` → derive from / extend the defaults (e.g. append
 *   project-specific guidance like custom cube semantics).
 */
export function resolveMcpInstructions(instructions?: MCPInstructionsResolver): string {
  const defaults = getDefaultInstructions()
  if (typeof instructions === 'function') {
    return instructions(defaults)
  }
  return instructions ?? defaults
}

/**
 * The `drizzle-cube://schema` resource: this caller's cube metadata as JSON.
 *
 * Its body is tenant-specific, so it must be built per request under the
 * caller's security context. Building it once at handler construction — as this
 * used to be — would freeze every tenant's view to the base set.
 */
export function buildMcpSchemaResource(
  semanticLayer: SemanticLayerCompiler,
  securityContext: SecurityContext
): MCPResource {
  return {
    uri: 'drizzle-cube://schema',
    name: 'Cube Schema',
    description: 'Current cube metadata as JSON',
    mimeType: 'application/json',
    text: JSON.stringify(semanticLayer.getMetadata(securityContext), null, 2)
  }
}

/**
 * Static resources plus this caller's schema resource. Call per request, never
 * at setup time — see {@link buildMcpSchemaResource}.
 */
export function buildMcpResources(
  semanticLayer: SemanticLayerCompiler,
  securityContext: SecurityContext,
  resources?: MCPResourceResolver
): MCPResource[] {
  const schemaResource = buildMcpSchemaResource(semanticLayer, securityContext)
  const baseResources = resolveMcpResources(resources)
    .filter(resource => resource.uri !== schemaResource.uri)

  return [...baseResources, schemaResource]
}


