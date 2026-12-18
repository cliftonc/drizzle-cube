import { USAGE_EVENT_LIMITS } from '../../shared/usage-events/catalog.js'

export class UsageEventBodyError extends Error {
  constructor(readonly status: 400 | 413 | 415, message: string) {
    super(message)
  }
}

/** Read only the allowed number of bytes before parsing a Web Request's JSON. */
export async function readUsageEventBody(request: Request, cacheText?: (text: string) => void): Promise<unknown> {
  if (request.body?.locked) throw new UsageEventBodyError(400, 'Invalid JSON in usage-event request')
  const reader = request.body?.getReader()
  if (!reader) return null

  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > USAGE_EVENT_LIMITS.maxBatchBytes) {
        // Cancellation may wait for the other branch of a cloned request.
        void reader.cancel().catch(() => {})
        throw new UsageEventBodyError(413, 'Usage-event request body is too large')
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
    cacheText?.(text)
    return JSON.parse(text)
  } catch (error) {
    if (error instanceof UsageEventBodyError) throw error
    throw new UsageEventBodyError(400, 'Invalid JSON in usage-event request')
  } finally {
    reader.releaseLock()
  }
}
