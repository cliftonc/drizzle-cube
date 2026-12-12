/**
 * Minimal Cube client implementation
 * Replaces @cubejs-client/core with lighter implementation
 */

import type {
  CubeQuery,
  CubeApiOptions,
  CubeResultSet,
  CubeValidationIssue,
  CubeValidationReason,
  ExplainResult,
  ExplainOptions,
  UsageEventPayload
} from '../types.js'
import { capToShownRows, maxAgeHeaders, resolveMaxAgeSeconds, type MaxAgeOptions } from './maxAge.js'
import { resultSetServedAgeMs, shownRowsAgeMs } from '../utils/freshness.js'
import { resolveSubscribeIntervalSeconds, scheduleSubscription } from './subscription.js'

// Leave room for proxies that enforce conservative request-target limits.
const MAX_LOAD_GET_URL_LENGTH = 2_048

/**
 * Called with each result of a subscription, or with the error of a load that
 * failed (Cube.js `subscribe` callback shape).
 */
export type CubeSubscribeCallback = (error: Error | null, resultSet: CubeResultSet | null) => void

/** A live subscription. `unsubscribe` stops it; no callback follows. */
export interface CubeSubscription {
  unsubscribe: () => void
}

/**
 * A failed query, carrying the server's structured validation detail when it
 * sent any. A caller can then react to one dead member — dropping a column for
 * a deleted attribute, say — instead of only seeing prose.
 */
export class CubeQueryError extends Error {
  readonly status?: number
  readonly issues?: CubeValidationIssue[]
  readonly reasons?: CubeValidationReason[]

  constructor(
    message: string,
    status?: number,
    issues?: CubeValidationIssue[],
    reasons?: CubeValidationReason[]
  ) {
    super(message)
    this.name = 'CubeQueryError'
    this.status = status
    this.issues = issues
    this.reasons = reasons
  }
}

/**
 * Turn a failed response into a `CubeQueryError`.
 *
 * Every endpoint parsed this the same way inline; the shape is worth having in
 * one place now that a structured `issues` array can ride along with the
 * message.
 */
async function toQueryError(response: Response, fallback: string): Promise<CubeQueryError> {
  let message = `${fallback}: ${response.status}`
  let issues: CubeValidationIssue[] | undefined
  let reasons: CubeValidationReason[] | undefined

  try {
    const text = await response.text()
    try {
      const body = JSON.parse(text)
      message = body.error ? body.error : `${message} ${text}`
      if (Array.isArray(body.issues)) issues = body.issues
      if (Array.isArray(body.reasons)) reasons = body.reasons
    } catch {
      // Not JSON — the raw text is the best detail available.
      message += ` ${text}`
    }
  } catch {
    // Body unreadable; the status alone will have to do.
  }

  return new CubeQueryError(message, response.status, issues, reasons)
}

export class CubeClient {
  private apiUrl: string
  private headers: Record<string, string>
  private credentials: 'include' | 'omit' | 'same-origin'
  private subscribeIntervalSeconds: number

  constructor(token?: string, options: CubeApiOptions = {}) {
    this.apiUrl = options.apiUrl || '/cubejs-api/v1'
    this.headers = {
      'Content-Type': 'application/json',
      ...options.headers
    }
    this.credentials = options.credentials ?? 'include'
    this.subscribeIntervalSeconds = resolveSubscribeIntervalSeconds(options.minSubscribeIntervalSeconds)

    if (token) {
      this.headers['Authorization'] = token
    }
  }

  /**
   * Whether `other` sends requests to the same API URL with the same headers,
   * token and credentials mode, so a request either client sends would reach
   * the server as the same caller.
   */
  hasSameCredentials(other: CubeClient): boolean {
    const headers = Object.entries(this.headers)
    return this.apiUrl === other.apiUrl
      && this.credentials === other.credentials
      && headers.length === Object.keys(other.headers).length
      && headers.every(([name, value]) => other.headers[name] === value)
  }

  /**
   * Load one query. `maxAgeSeconds` sends `x-cache-max-age`, so the server
   * answers from its cache only when the cached result is at most that old;
   * `bustCache: true` is max-age 0.
   */
  async load(query: CubeQuery, options?: MaxAgeOptions): Promise<CubeResultSet> {
    const endpoint = `${this.apiUrl}/load`
    const url = `${endpoint}?query=${encodeURIComponent(JSON.stringify(query))}`
    const usePost = url.length > MAX_LOAD_GET_URL_LENGTH

    const requestHeaders: Record<string, string> = {
      ...Object.fromEntries(Object.entries(this.headers).filter(([key]) => key.toLowerCase() !== 'content-type')),
      ...(usePost && { 'Content-Type': 'application/json' }),
      ...maxAgeHeaders(resolveMaxAgeSeconds(options))
    }

    const response = await fetch(usePost ? endpoint : url, {
      method: usePost ? 'POST' : 'GET',
      headers: requestHeaders,
      credentials: this.credentials,
      ...(usePost && { body: JSON.stringify({ query }) })
    })

    if (!response.ok) {
      throw await toQueryError(response, 'Cube query failed')
    }

    const result = await response.json()
    return new ResultSet(result)
  }

  /**
   * Keep a query current (Cube.js `subscribe`). The callback receives the
   * initial load, then a result every 10 seconds (or `minSubscribeIntervalSeconds`
   * when larger), each fetched with max-age equal to the interval, lowered to
   * just under the age of the last delivered rows: a tick never gets those
   * rows back, and subscribers in one security context share any newer
   * result. A failed
   * load calls back with the error and the subscription keeps going.
   * `options` apply to the initial load only.
   *
   * `unsubscribe` stops the refetches and drops any result still in flight.
   */
  subscribe(
    query: CubeQuery,
    options: MaxAgeOptions | null | undefined,
    callback: CubeSubscribeCallback
  ): CubeSubscription {
    let active = true
    let inFlight = false
    // The last delivered rows: their age when served, and when they arrived
    let shown: { servedAgeMs: number | undefined; receivedAtMs: number } | undefined

    const deliver = async (loadOptions: MaxAgeOptions | undefined): Promise<void> => {
      // One load at a time: a tick that lands while a slow load is still
      // running is skipped, so results never arrive out of order.
      if (inFlight) return
      inFlight = true
      let outcome: { error: Error | null; resultSet: CubeResultSet | null }
      try {
        const resultSet = await this.load(query, capToShownRows(loadOptions, shown && shownRowsAgeMs(shown.servedAgeMs, shown.receivedAtMs)))
        shown = { servedAgeMs: resultSetServedAgeMs(resultSet), receivedAtMs: Date.now() }
        outcome = { error: null, resultSet }
      } catch (error) {
        outcome = { error: error instanceof Error ? error : new Error(String(error)), resultSet: null }
      } finally {
        inFlight = false
      }
      if (active) callback(outcome.error, outcome.resultSet)
    }

    void deliver(options ?? undefined)
    const stop = scheduleSubscription(this.subscribeIntervalSeconds, tickOptions => {
      void deliver(tickOptions)
    })

    return {
      unsubscribe: () => {
        active = false
        stop()
      }
    }
  }

  async meta(): Promise<any> {
    const url = `${this.apiUrl}/meta`
    
    const response = await fetch(url, {
      method: 'GET',
      headers: this.headers,
      credentials: this.credentials
    })

    if (!response.ok) {
      throw await toQueryError(response, 'Failed to fetch meta')
    }

    return response.json()
  }

  async sql(query: CubeQuery): Promise<any> {
    // Use GET with query parameter for standard Cube.js compatibility
    const queryParam = encodeURIComponent(JSON.stringify(query))
    const url = `${this.apiUrl}/sql?query=${queryParam}`
    
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        // Remove Content-Type for GET request
        ...Object.fromEntries(
          Object.entries(this.headers).filter(([key]) => key !== 'Content-Type')
        )
      },
      credentials: this.credentials
    })

    if (!response.ok) {
      throw await toQueryError(response, 'SQL generation failed')
    }

    return response.json()
  }

  async dryRun(query: CubeQuery): Promise<any> {
    const url = `${this.apiUrl}/dry-run`

    const response = await fetch(url, {
      method: 'POST',
      headers: this.headers,
      credentials: this.credentials,
      body: JSON.stringify({ query })
    })

    if (!response.ok) {
      throw await toQueryError(response, 'Dry run failed')
    }

    return response.json()
  }

  /**
   * Execute EXPLAIN on a query to get the execution plan
   * Returns normalized plan across PostgreSQL, MySQL, and SQLite
   * Accepts standard queries, funnel queries ({ funnel: {...} }), or flow queries ({ flow: {...} })
   */
  async explain(query: CubeQuery | unknown, options?: ExplainOptions): Promise<ExplainResult> {
    const url = `${this.apiUrl}/explain`

    const response = await fetch(url, {
      method: 'POST',
      headers: this.headers,
      credentials: this.credentials,
      body: JSON.stringify({ query, options })
    })

    if (!response.ok) {
      throw await toQueryError(response, 'Explain failed')
    }

    return response.json()
  }

  /**
   * Send a batch of usage events to `POST /events` with this client's headers
   * and token. Resolves once the server accepts the batch. Rejects with a
   * `CubeQueryError` carrying the status when the server refuses it, and with
   * the fetch error when no answer arrives. A host that authenticates with
   * cookies sends the cookies the browser holds when the request leaves.
   */
  async sendEvents(events: readonly UsageEventPayload[]): Promise<void> {
    const response = await fetch(`${this.apiUrl}/events`, {
      method: 'POST',
      headers: { ...this.headers, 'Content-Type': 'application/json' },
      credentials: this.credentials,
      body: JSON.stringify({ events })
    })

    if (!response.ok) {
      throw await toQueryError(response, 'Sending usage events failed')
    }
  }

  /**
   * Execute multiple queries in a single batch request
   * Used by BatchCoordinator to optimize network requests.
   * `maxAgeSeconds` applies to every query in the batch; `bustCache: true` is
   * max-age 0.
   */
  async batchLoad(queries: CubeQuery[], options?: MaxAgeOptions): Promise<CubeResultSet[]> {
    const url = `${this.apiUrl}/batch`

    const requestHeaders: Record<string, string> = {
      ...this.headers,
      ...maxAgeHeaders(resolveMaxAgeSeconds(options))
    }

    const response = await fetch(url, {
      method: 'POST',
      headers: requestHeaders,
      credentials: this.credentials,
      body: JSON.stringify({ queries })
    })

    if (!response.ok) {
      throw await toQueryError(response, 'Batch query failed')
    }

    const batchResponse = await response.json()

    // batchResponse.results is an array of individual query results
    // Each result may have succeeded or failed
    return batchResponse.results.map((result: any) => {
      // If this individual query failed, create a ResultSet with error info
      if (!result.success && result.error) {
        // Create a result set that will throw when accessed. Keep the
        // structured issues: BatchCoordinator puts them on the CubeQueryError.
        return {
          ...new ResultSet({ data: [], annotation: {} }),
          error: result.error,
          issues: result.issues,
          reasons: result.reasons
        }
      }

      // Create ResultSet from successful result
      return new ResultSet(result)
    })
  }
}

/**
 * Simple ResultSet implementation
 */
class ResultSet implements CubeResultSet {
  public loadResponse: any

  constructor(loadResponse: any) {
    this.loadResponse = loadResponse
  }

  rawData(): any[] {
    // Handle new nested structure: loadResponse.results[0].data
    // Keep backward compatibility with old structure: loadResponse.data
    if (this.loadResponse.results && this.loadResponse.results[0]) {
      return this.loadResponse.results[0].data || []
    }
    return this.loadResponse.data || []
  }

  tablePivot(): any[] {
    // For pie charts and tables, return the raw data
    return this.rawData()
  }

  series(): any[] {
    // Simple series implementation
    return this.rawData()
  }

  annotation(): any {
    // Handle new nested structure: loadResponse.results[0].annotation
    // Keep backward compatibility with old structure: loadResponse.annotation
    if (this.loadResponse.results && this.loadResponse.results[0]) {
      return this.loadResponse.results[0].annotation || {}
    }
    return this.loadResponse.annotation || {}
  }

  /**
   * Rows the query would return with no limit/offset, when it asked for a
   * total. Undefined otherwise — a paginated view distinguishes "not requested"
   * from a genuine zero.
   */
  totalCount(): number | undefined {
    if (this.loadResponse.results && this.loadResponse.results[0]) {
      return this.loadResponse.results[0].total
    }
    return this.loadResponse.total
  }

  /**
   * Get cache metadata if result was served from cache
   * Returns undefined if not a cache hit
   */
  cacheInfo(): { hit: true; cachedAt: string; ttlMs: number; ttlRemainingMs: number } | undefined {
    // Handle nested structure: loadResponse.results[0].cache
    if (this.loadResponse.results && this.loadResponse.results[0]) {
      return this.loadResponse.results[0].cache
    }
    return this.loadResponse.cache
  }

  /**
   * When the server sent this response (ISO string). For a cache miss that is
   * when the rows were computed; on a hit, `cacheInfo().cachedAt` is.
   */
  lastRefreshTime(): string | undefined {
    if (this.loadResponse.results && this.loadResponse.results[0]) {
      return this.loadResponse.results[0].lastRefreshTime
    }
    return this.loadResponse.lastRefreshTime
  }
}

/**
 * Factory function to create a cube client
 */
export function createCubeClient(token?: string, options: CubeApiOptions = {}): CubeClient {
  return new CubeClient(token, options)
}

// Legacy compatibility export
export function cube(token?: string, options: CubeApiOptions = {}): CubeClient {
  return createCubeClient(token, options)
}
