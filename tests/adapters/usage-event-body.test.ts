import { describe, expect, it, vi } from 'vitest'
import { readUsageEventBody } from '../../src/adapters/core/event-body'
import { USAGE_EVENT_LIMITS } from '../../src/shared/usage-events/catalog'

function streamedRequest(body: ReadableStream<Uint8Array>): Request {
  const init = { method: 'POST', body, duplex: 'half' } satisfies ConstructorParameters<typeof Request>[1]
  return new Request('http://localhost/events', init)
}

describe('readUsageEventBody', () => {
  it('decodes characters across chunk boundaries and accepts exactly the byte limit', async () => {
    const encoder = new TextEncoder()
    const json = encoder.encode('{"value":"é"}')
    const padding = encoder.encode(' '.repeat(USAGE_EVENT_LIMITS.maxBatchBytes - json.byteLength))
    const split = json.indexOf(0xc3) + 1
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(json.slice(0, split))
        controller.enqueue(json.slice(split))
        controller.enqueue(padding)
        controller.close()
      }
    })

    await expect(readUsageEventBody(streamedRequest(body))).resolves.toEqual({ value: 'é' })
  })

  it('cancels the unread body when chunks pass the limit', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(USAGE_EVENT_LIMITS.maxBatchBytes))
        controller.enqueue(new Uint8Array(1))
      },
      cancel
    })

    await expect(readUsageEventBody(streamedRequest(body))).rejects.toMatchObject({ status: 413 })
    expect(cancel).toHaveBeenCalledOnce()
  })
})
