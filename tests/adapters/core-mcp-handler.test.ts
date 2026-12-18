import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createCubeHttpHandler } from '../../src/adapters/core'
import type { McpHttpPort } from '../../src/adapters/core'

/**
 * Unit tests for the framework-agnostic MCP POST core. No server, no DB — a stub
 * semanticLayer (with just `getMetadata`, enough for the `discover` tool) and a
 * fake McpHttpPort exercise the full dispatch flow.
 */

/** Minimal cube metadata so `discover` can score/return a cube. */
function createStubSemanticLayer(overrides: Record<string, any> = {}) {
  return {
    getEngineType: () => 'postgres',
    getMetadata: () => [
      {
        name: 'Employees',
        title: 'Employees',
        description: 'Employee records',
        measures: [{ name: 'Employees.count', type: 'number', title: 'Count' }],
        dimensions: [{ name: 'Employees.name', type: 'string', title: 'Name' }]
      }
    ],
    ...overrides
  } as any
}

interface SentJson { kind: 'json'; status: number; body: unknown }
interface SentSse { kind: 'sse'; status: number; body: string }
interface SentEmpty { kind: 'empty'; status: number }
type Sent = SentJson | SentSse | SentEmpty

/** Records send/sendSse/sendEmpty/setHeader calls for assertions. */
function createFakeMcpPort(opts: {
  headers?: Record<string, string>
  body?: unknown
} = {}): McpHttpPort<Sent> & { sent: Sent[]; headers: Record<string, string> } {
  const sent: Sent[] = []
  const headers: Record<string, string> = {}
  return {
    sent,
    headers,
    getHeader: (name: string) => opts.headers?.[name.toLowerCase()],
    getBody: async () => opts.body,
    getQueryParam: () => undefined,
    setHeader: (name: string, value: string) => { headers[name.toLowerCase()] = value },
    send: (status: number, body: unknown) => {
      const result: Sent = { kind: 'json', status, body }
      sent.push(result)
      return result
    },
    sendSse: (status: number, body: string) => {
      const result: Sent = { kind: 'sse', status, body }
      sent.push(result)
      return result
    },
    sendEmpty: (status: number) => {
      const result: Sent = { kind: 'empty', status }
      sent.push(result)
      return result
    }
  }
}

/** Accept header that satisfies the MCP 2025-11-25 requirement (JSON + SSE). */
const ACCEPT_BOTH = 'application/json, text/event-stream'

function jsonRpc(method: string, params?: unknown, id: unknown = 1) {
  return { jsonrpc: '2.0', method, params, id }
}

describe('createCubeHttpHandler — MCP POST core', () => {
  const getBaseSC = async () => ({ organisationId: 'org1' })
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    errorSpy.mockRestore()
  })

  it('round-trips a `discover` tool call: returns the DSL reference in a JSON-RPC result', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH },
      body: jsonRpc('tools/call', { name: 'discover', arguments: {} })
    })

    await handler.handleMcpPost(port, getBaseSC)

    expect(port.sent).toHaveLength(1)
    const out = port.sent[0] as SentJson
    expect(out.kind).toBe('json')
    expect(out.status).toBe(200)
    const body = out.body as any
    expect(body.jsonrpc).toBe('2.0')
    expect(body.id).toBe(1)
    expect(body.result.isError).toBe(false)
    // The discover tool always returns the query language reference + cubes.
    const payload = JSON.parse(body.result.content[0].text)
    expect(payload.queryLanguageReference).toBeTruthy()
    expect(payload.dateFilteringGuide).toBeTruthy()
    expect(payload.cubes[0].cube).toBe('Employees')
  })

  it('returns an `initialize` result and sets the MCP-Session-Id header when present', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH },
      body: jsonRpc('initialize', { protocolVersion: '2025-11-25' })
    })

    await handler.handleMcpPost(port, getBaseSC)

    const out = port.sent[0] as SentJson
    expect(out.status).toBe(200)
    expect((out.body as any).result.protocolVersion).toBe('2025-11-25')
  })

  it('error path: an Accept header missing JSON/SSE returns a 400 JSON-RPC error', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: 'text/plain' },
      body: jsonRpc('tools/call', { name: 'discover', arguments: {} })
    })

    await handler.handleMcpPost(port, getBaseSC)

    const out = port.sent[0] as SentJson
    expect(out.kind).toBe('json')
    expect(out.status).toBe(400)
    expect((out.body as any).error.message).toContain('Accept header')
  })

  it('error path: an unsupported MCP-Protocol-Version header returns a 400 that lists the supported versions', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH, 'mcp-protocol-version': '2026-07-28' },
      body: jsonRpc('server/discover')
    })

    await handler.handleMcpPost(port, getBaseSC)

    expect(port.sent).toEqual([
      {
        kind: 'json',
        status: 400,
        body: {
          error: 'Unsupported MCP protocol version',
          supported: ['2025-11-25', '2025-06-18', '2025-03-26']
        }
      }
    ])
  })

  it('negotiates `initialize` from its params even when the MCP-Protocol-Version header is unsupported', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH, 'mcp-protocol-version': '2026-07-28' },
      body: jsonRpc('initialize', { protocolVersion: '2026-07-28' })
    })

    await handler.handleMcpPost(port, getBaseSC)

    const out = port.sent[0] as SentJson
    expect(out.status).toBe(200)
    expect((out.body as any).result.protocolVersion).toBe('2025-11-25')
  })

  it('error path: an invalid JSON-RPC body returns a 400', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH },
      body: { not: 'json-rpc' }
    })

    await handler.handleMcpPost(port, getBaseSC)

    const out = port.sent[0] as SentJson
    expect(out.status).toBe(400)
    expect((out.body as any).error.message).toContain('Invalid JSON-RPC')
  })

  it('rejects a disallowed Origin with a 403', async () => {
    const handler = createCubeHttpHandler({
      semanticLayer: createStubSemanticLayer(),
      onError: vi.fn(),
      mcp: { allowedOrigins: ['https://allowed.example'] }
    })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH, origin: 'https://evil.example' },
      body: jsonRpc('initialize', {})
    })

    await handler.handleMcpPost(port, getBaseSC)

    expect((port.sent[0] as SentJson).status).toBe(403)
  })

  // Regression for GHSA-ch89-j64x-45pq: the DEFAULT config (no allowedOrigins) must
  // reject a foreign browser Origin — the exact DNS-rebinding vector from the advisory.
  it('rejects a foreign Origin under the DEFAULT config (GHSA-ch89-j64x-45pq)', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH, origin: 'https://evil.example' },
      body: jsonRpc('tools/list', {})
    })

    await handler.handleMcpPost(port, getBaseSC)

    expect((port.sent[0] as SentJson).status).toBe(403)
  })

  it('allows a no-Origin (server-to-server) request under the DEFAULT config', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH },
      body: jsonRpc('tools/list', {})
    })

    await handler.handleMcpPost(port, getBaseSC)

    expect((port.sent[0] as SentJson).status).toBe(200)
  })

  it('allows a loopback browser Origin under the DEFAULT config', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH, origin: 'http://localhost:3000' },
      body: jsonRpc('tools/list', {})
    })

    await handler.handleMcpPost(port, getBaseSC)

    expect((port.sent[0] as SentJson).status).toBe(200)
  })

  it('requires a Bearer token (401 + WWW-Authenticate) when resourceMetadataUrl is set', async () => {
    const handler = createCubeHttpHandler({
      semanticLayer: createStubSemanticLayer(),
      onError: vi.fn(),
      mcp: { resourceMetadataUrl: 'https://auth.example/.well-known/oauth-protected-resource' }
    })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH },
      body: jsonRpc('initialize', {})
    })

    await handler.handleMcpPost(port, getBaseSC)

    expect((port.sent[0] as SentJson).status).toBe(401)
    expect(port.headers['www-authenticate']).toContain('resource_metadata=')
  })

  it('acknowledges a notification (no id) with an empty 202', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({
      headers: { accept: ACCEPT_BOTH },
      body: { jsonrpc: '2.0', method: 'notifications/initialized' } // no id => notification
    })

    await handler.handleMcpPost(port, getBaseSC)

    expect(port.sent[0]).toEqual({ kind: 'empty', status: 202 })
  })

  it('streams a single-event SSE response when the client only accepts text/event-stream', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    // Wildcard passes the Accept gate; SSE-without-JSON selects the stream path.
    const port = createFakeMcpPort({
      headers: { accept: 'text/event-stream, */*' },
      body: jsonRpc('ping', {})
    })

    await handler.handleMcpPost(port, getBaseSC)

    const out = port.sent[0] as SentSse
    expect(out.kind).toBe('sse')
    expect(out.status).toBe(200)
    expect(out.body).toContain('event: message')
    expect(out.body).toContain('"jsonrpc":"2.0"')
  })
})

describe('createCubeHttpHandler — MCP GET stream / DELETE admission (authorizeMcpStream)', () => {
  const getBaseSC = async () => ({ organisationId: 'org1' })
  const rejectToken = async (): Promise<{ organisationId: string }> => {
    throw new Error('invalid token: secret-token-value')
  }
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    errorSpy.mockRestore()
  })

  it('admits a request whose security context resolves', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort()

    await expect(handler.authorizeMcpStream(port, getBaseSC)).resolves.toBeUndefined()
    expect(port.sent).toEqual([])
  })

  it('rejects a foreign Origin with a 403 before resolving the security context', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort({ headers: { origin: 'https://evil.example.com' } })
    const getContext = vi.fn(getBaseSC)

    await handler.authorizeMcpStream(port, getContext)

    expect(port.sent).toEqual([{ kind: 'json', status: 403, body: expect.objectContaining({ error: expect.any(String) }) }])
    expect(getContext).not.toHaveBeenCalled()
  })

  it('requires a Bearer token (401 + WWW-Authenticate) when resourceMetadataUrl is set', async () => {
    const handler = createCubeHttpHandler({
      semanticLayer: createStubSemanticLayer(),
      onError: vi.fn(),
      mcp: { resourceMetadataUrl: 'https://auth.example.com/.well-known/oauth-protected-resource' }
    })
    const port = createFakeMcpPort()
    const getContext = vi.fn(getBaseSC)

    await handler.authorizeMcpStream(port, getContext)

    expect(port.sent).toEqual([{ kind: 'json', status: 401, body: { error: 'Bearer token required' } }])
    expect(port.headers['www-authenticate']).toContain('resource_metadata=')
    expect(getContext).not.toHaveBeenCalled()
  })

  it('rejects a Bearer token that the security context refuses (401 + WWW-Authenticate)', async () => {
    const handler = createCubeHttpHandler({
      semanticLayer: createStubSemanticLayer(),
      onError: vi.fn(),
      mcp: { resourceMetadataUrl: 'https://auth.example.com/.well-known/oauth-protected-resource' }
    })
    const port = createFakeMcpPort({ headers: { authorization: 'Bearer x' } })

    await handler.authorizeMcpStream(port, rejectToken)

    expect(port.sent).toEqual([{ kind: 'json', status: 401, body: { error: 'Unauthorized' } }])
    expect(port.headers['www-authenticate']).toContain('resource_metadata=')
  })

  it('rejects with a 401 when the security context throws, also without resourceMetadataUrl', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort()

    await handler.authorizeMcpStream(port, rejectToken)

    expect(port.sent).toEqual([{ kind: 'json', status: 401, body: { error: 'Unauthorized' } }])
    expect(port.headers['www-authenticate']).toBeUndefined()
  })

  it('does not return the error of the security context to the client', async () => {
    const handler = createCubeHttpHandler({ semanticLayer: createStubSemanticLayer(), onError: vi.fn() })
    const port = createFakeMcpPort()

    await handler.authorizeMcpStream(port, rejectToken)

    expect(JSON.stringify(port.sent)).not.toContain('secret-token-value')
  })
})
