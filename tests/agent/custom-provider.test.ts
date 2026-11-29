/**
 * Tests for AgentConfig.llmProvider — an injected, non-streaming provider.
 * No SDK, no API key, no database.
 */

import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import { handleAgentChat } from '../../src/server/agent/handler'
import { createCubeRoutes } from '../../src/adapters/hono'
import { SemanticLayerCompiler } from '../../src/server'
import type {
  AgentSSEEvent,
  ContentBlock,
  InternalMessage,
  LLMProvider,
  LLMStreamParams,
  NormalizedEvent,
  ToolDefinition,
  ToolResult
} from '../../src/server'

/** What the fake model returns for one call: the whole response at once. */
interface FakeResponse {
  text?: string
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
}

/** A provider that makes one blocking call per turn and emits it as one burst. */
class FakeNonStreamingProvider implements LLMProvider {
  calls: LLMStreamParams[] = []
  constructor(private responses: FakeResponse[]) {}

  async createStream(params: LLMStreamParams): Promise<AsyncIterable<unknown>> {
    this.calls.push(structuredClone(params))
    const response = this.responses.shift() ?? { text: '' }
    return (async function* () { yield response })()
  }

  async *parseStreamEvents(stream: AsyncIterable<unknown>): AsyncGenerator<NormalizedEvent> {
    for await (const raw of stream) {
      const r = raw as FakeResponse
      if (r.text) yield { type: 'text_delta', text: r.text }
      for (const tc of r.toolCalls ?? []) {
        yield { type: 'tool_use_start', id: tc.id, name: tc.name }
        yield { type: 'tool_use_end', id: tc.id, input: tc.arguments }
      }
      yield { type: 'message_meta', stopReason: r.toolCalls?.length ? 'tool_calls' : 'stop' }
    }
  }

  formatTools(tools: ToolDefinition[]): unknown[] { return tools }
  formatMessages(messages: InternalMessage[], system: string) { return { messages, system } }
  formatToolResults(results: ToolResult[]): unknown {
    return { role: 'tool_result', content: results.map((r) => ({ type: 'text', id: r.toolUseId, text: r.content })) }
  }
  shouldContinue(stopReason: string) { return stopReason === 'tool_calls' }
  isTruncated(stopReason: string) { return stopReason === 'length' }
  formatError(error: unknown) { return error instanceof Error ? error.message : 'failed' }
}

const semanticLayer = {
  getMetadata: vi.fn().mockReturnValue([]),
  validateQuery: vi.fn().mockReturnValue({ isValid: true, errors: [] }),
} as unknown as SemanticLayerCompiler

async function collect(gen: AsyncGenerator<AgentSSEEvent>) {
  const events: AgentSSEEvent[] = []
  for await (const e of gen) events.push(e)
  return events
}

function toolTurn(): FakeResponse[] {
  return [
    { text: 'Adding a note.', toolCalls: [{ id: 'call-1', name: 'add_markdown', arguments: { content: '# Hello' } }] },
    { text: 'Done.' },
  ]
}

describe('AgentConfig.llmProvider', () => {
  it('drives a full tool-call turn with a non-streaming provider and no API key', async () => {
    const provider = new FakeNonStreamingProvider(toolTurn())
    const events = await collect(handleAgentChat({
      message: 'write a note',
      semanticLayer,
      securityContext: { organisationId: 'org-1' },
      agentConfig: { llmProvider: provider, model: 'my-model' },
      apiKey: '',
    }))

    expect(events.map((e) => e.type)).toEqual([
      'text_delta', 'tool_use_start', 'add_markdown', 'tool_use_result', 'turn_complete', 'text_delta', 'done',
    ])
    const md = events.find((e) => e.type === 'add_markdown')
    expect(md?.type === 'add_markdown' && md.data.content).toBe('# Hello')

    expect(provider.calls).toHaveLength(2)
    expect(provider.calls[0].model).toBe('my-model')
    expect(provider.calls[0].tools.map((t) => t.name)).toContain('add_markdown')

    // Second call sees the assistant's tool_use block and this provider's own formatted results
    const [user, assistant, results] = provider.calls[1].messages
    expect(user).toEqual({ role: 'user', content: 'write a note' })
    const blocks = assistant.content as ContentBlock[]
    expect(blocks.find((b) => b.type === 'tool_use')).toMatchObject({ id: 'call-1', name: 'add_markdown', input: { content: '# Hello' } })
    expect(results.role).toBe('tool_result')
    expect((results.content as ContentBlock[])[0].id).toBe('call-1')
  })

  it('ignores client provider/model/endpoint overrides', async () => {
    const provider = new FakeNonStreamingProvider([{ text: 'hi' }])
    const events = await collect(handleAgentChat({
      message: 'hi',
      semanticLayer,
      securityContext: {},
      agentConfig: { llmProvider: provider, provider: 'openai', model: 'server-model', allowClientApiKey: true },
      apiKey: '',
      providerOverride: 'google',
      modelOverride: 'client-model',
      baseURLOverride: 'http://example.invalid',
    }))
    expect(events.at(-1)?.type).toBe('done')
    expect(provider.calls[0].model).toBe('server-model')
  })

  it('reports provider errors through formatError', async () => {
    const provider = new FakeNonStreamingProvider([])
    provider.createStream = async () => { throw new Error('model unavailable') }
    const events = await collect(handleAgentChat({
      message: 'hi', semanticLayer, securityContext: {}, agentConfig: { llmProvider: provider }, apiKey: '',
    }))
    expect(events.at(-1)).toEqual({ type: 'error', data: { message: 'model unavailable' } })
  })

  it('the Hono adapter accepts agent chat with no API key when llmProvider is set', async () => {
    const provider = new FakeNonStreamingProvider(toolTurn())
    const app: Hono = createCubeRoutes({
      semanticLayer: new SemanticLayerCompiler(),
      extractSecurityContext: async () => ({ organisationId: 'org-1' }),
      agent: { llmProvider: provider },
    })
    const res = await app.request('/cubejs-api/v1/agent/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-provider': 'openai' },
      body: JSON.stringify({ message: 'write a note' }),
    })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('"type":"add_markdown"')
    expect(body).toContain('"type":"done"')
    expect(provider.calls).toHaveLength(2)
  })

  it('the Hono adapter still requires an API key without llmProvider', async () => {
    const app: Hono = createCubeRoutes({
      semanticLayer: new SemanticLayerCompiler(),
      extractSecurityContext: async () => ({}),
      agent: {},
    })
    const res = await app.request('/cubejs-api/v1/agent/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    expect(res.status).toBe(401)
  })
})
