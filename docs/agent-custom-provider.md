# Custom LLM provider for the agent

The agent (`POST /agent/chat`, `handleAgentChat`) ships with Anthropic, OpenAI and Google providers. To run it on
anything else (an in-process model binding, a gateway, a model behind your own auth), pass an `LLMProvider` instance as
`agent.llmProvider`:

```ts
import { createCubeApp } from 'drizzle-cube/adapters/hono'

const app = createCubeApp({
  semanticLayer,
  extractSecurityContext,
  agent: { llmProvider: new MyProvider(), model: 'my-model', maxTurns: 8 }
})
```

When `llmProvider` is set:

- it wins over `provider`, `baseURL` and `apiKey`;
- no API key is needed, so the adapters (Hono, Express, Fastify, Next.js) don't return 401 without one;
- the client override headers (`X-Agent-Provider`, `X-Agent-Model`, `X-Agent-Provider-Endpoint`) are ignored, even
  with `allowClientApiKey`;
- `model` (default `''`) and `maxTokens` (default 8192) are passed to `createStream` as they are.

Every type you need is exported from `drizzle-cube/server`: `LLMProvider`, `LLMStreamParams`, `ToolDefinition`,
`InternalMessage`, `ContentBlock`, `ToolResult`, `NormalizedEvent`.

## The contract

Each turn of the agent loop:

1. `createStream(params)` makes the model call. `params.messages` holds `user` messages (string content), `assistant`
   messages (a string, or `ContentBlock[]` with `text` and `tool_use` blocks) and, after a tool turn, whatever your
   `formatToolResults()` returned, pushed as is. If it returns an array, each element is pushed as one message.
2. `parseStreamEvents(stream)` turns what `createStream` returned into `NormalizedEvent`s:
   - `text_delta` for text;
   - `tool_use_start { id, name }`, then either `tool_input_delta { json }` chunks closed by `tool_use_end`, or a
     single `tool_use_end { id, input }` with the parsed arguments (set `parseError: true` if they were not valid
     JSON, and the agent asks the model to retry instead of running the tool);
   - `message_meta { stopReason, inputTokens?, outputTokens? }`.
3. `shouldContinue(stopReason)` says whether the model asked for tools. If it did, the agent runs them and calls
   `formatToolResults(results)`; `isTruncated(stopReason)` reports a reply cut off by the token limit.
4. `formatError(error)` turns a thrown error into the message sent to the client.

`formatTools` and `formatMessages` are not called by the agent loop; call them from your own `createStream`.

## A provider that doesn't stream

`createStream` makes the whole call and returns an async iterable that yields the one response.
`parseStreamEvents` emits it as one burst. The client then sees the reply appear at once rather than token by token.

```ts
import type {
  LLMProvider, LLMStreamParams, NormalizedEvent, InternalMessage, ContentBlock, ToolDefinition, ToolResult
} from 'drizzle-cube/server'

type Reply = { text?: string; toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[] }
type ChatMessage = { role: string; content: string; tool_calls?: unknown[]; tool_call_id?: string }

export class BlockingProvider implements LLMProvider {
  constructor(private call: (req: { model: string; messages: ChatMessage[]; tools: unknown[] }) => Promise<Reply>) {}

  async createStream(params: LLMStreamParams): Promise<AsyncIterable<unknown>> {
    const { messages } = this.formatMessages(params.messages, params.system)
    const reply = await this.call({ model: params.model, messages, tools: this.formatTools(params.tools) })
    return (async function* () { yield reply })()
  }

  async *parseStreamEvents(stream: AsyncIterable<unknown>): AsyncGenerator<NormalizedEvent> {
    for await (const raw of stream) {
      const reply = raw as Reply
      if (reply.text) yield { type: 'text_delta', text: reply.text }
      for (const tc of reply.toolCalls ?? []) {
        yield { type: 'tool_use_start', id: tc.id, name: tc.name }
        yield { type: 'tool_use_end', id: tc.id, input: tc.arguments }
      }
      yield { type: 'message_meta', stopReason: reply.toolCalls?.length ? 'tool_calls' : 'stop' }
    }
  }

  formatTools(tools: ToolDefinition[]) {
    return tools.map((t) => ({ type: 'function', function: t }))
  }

  formatMessages(messages: InternalMessage[], system: string) {
    const out: ChatMessage[] = [{ role: 'system', content: system }]
    for (const m of messages) {
      const raw = m as unknown as ChatMessage
      if (raw.role === 'tool') { out.push(raw); continue } // from formatToolResults
      if (typeof m.content === 'string') { out.push({ role: m.role, content: m.content }); continue }
      const blocks = m.content as ContentBlock[]
      const calls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) }
      }))
      out.push({
        role: 'assistant',
        content: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
        ...(calls.length ? { tool_calls: calls } : {})
      })
    }
    return { messages: out }
  }

  formatToolResults(results: ToolResult[]) {
    return results.map((r) => ({ role: 'tool', tool_call_id: r.toolUseId, content: r.content }))
  }

  shouldContinue(stopReason: string) { return stopReason === 'tool_calls' }
  isTruncated(stopReason: string) { return stopReason === 'length' }
  formatError(error: unknown) { return error instanceof Error ? error.message : 'The model call failed.' }
}
```

`tests/agent/custom-provider.test.ts` drives a full tool-call turn through `handleAgentChat` and the Hono adapter with
a provider like this one.
