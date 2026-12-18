/**
 * Framework-agnostic REST handlers for every REST endpoint except `/load`.
 *
 * Each handler runs the validate/execute/format flow against an {@link HttpPort}
 * with no framework types inside. Response shapes, status codes, and error
 * bodies match the adapters' original inlined implementations exactly — some
 * endpoints use `formatErrorResponse` (`{ error, status }`), others a bare
 * `{ error }` or `{ error, valid: false }`; this is preserved per endpoint.
 */

import type { SemanticLayerCompiler } from '../../server/compiler.js'
import type { SemanticQuery, SecurityContext, ExplainOptions } from '../../server/index.js'
import { QueryValidationError } from '../../server/index.js'
import { getUsageEventRegistry } from '../../server/usage-events/registry.js'
import type { UsageEventsOptions } from '../../server/types/usage-events.js'
import {
  USAGE_EVENT_LIMITS,
  supportedUsageEventVersions,
  usageEventBodyBytes,
  type ValidatedUsageEvent
} from '../../shared/usage-events/catalog.js'
import { validateUsageEvent } from '../../shared/usage-events/validate.js'
import {
  handleDryRun,
  handleBatchRequest,
  formatSqlResponse,
  formatMetaResponse,
  formatErrorResponse
} from '../utils.js'
import type { HttpPort } from './http-port.js'
import { UsageEventBodyError } from './event-body.js'
import { readCacheOptions } from './cache-options.js'
import {
  resolveSecurityContext,
  sanitizeForLog,
  type BaseSecurityContextThunk
} from './security-context.js'

type EventsPostAdmission<TRes> =
  | { kind: 'rejected'; response: TRes }
  | { kind: 'ready'; handle: () => Promise<TRes> }

/** REST handlers keyed by endpoint; each closes over the shared semantic layer. */
export interface RestHandlers {
  handleMetaGet<TRes>(port: HttpPort<TRes>, getBaseSecurityContext: BaseSecurityContextThunk): Promise<TRes>
  handleSqlGet<TRes>(port: HttpPort<TRes>, getBaseSecurityContext: BaseSecurityContextThunk): Promise<TRes>
  handleSqlPost<TRes>(port: HttpPort<TRes>, getBaseSecurityContext: BaseSecurityContextThunk): Promise<TRes>
  handleDryRunGet<TRes>(port: HttpPort<TRes>, getBaseSecurityContext: BaseSecurityContextThunk): Promise<TRes>
  handleDryRunPost<TRes>(port: HttpPort<TRes>, getBaseSecurityContext: BaseSecurityContextThunk): Promise<TRes>
  handleBatchPost<TRes>(port: HttpPort<TRes>, getBaseSecurityContext: BaseSecurityContextThunk): Promise<TRes>
  handleExplainPost<TRes>(port: HttpPort<TRes>, getBaseSecurityContext: BaseSecurityContextThunk): Promise<TRes>
  /**
   * Accepts a batch of browser usage events, `{ events: [...] }`, for the
   * compiler's usage-event sinks. Responds 202 when a valid batch is queued
   * for dispatch, without waiting for the sinks.
   */
  handleEventsPost<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk,
    waitUntil?: UsageEventsOptions['waitUntil']
  ): Promise<TRes>
  /** Run the admission checks before a framework parses the body. */
  prepareEventsPost<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk
  ): Promise<EventsPostAdmission<TRes>>
}

/** The 400 body of a failed dry-run, with the reasons of a refused query. */
function dryRunFailure(error: unknown) {
  return {
    error: error instanceof Error ? error.message : 'Dry-run validation failed',
    valid: false,
    ...(error instanceof QueryValidationError && error.reasons.length > 0 && { reasons: error.reasons }),
    ...(error instanceof QueryValidationError && error.issues.length > 0 && { issues: error.issues })
  }
}

/**
 * The query and options of an explain body, sent as `{ query, options }` or as
 * the query itself. A direct query's `options` are not a query key.
 */
function explainRequest(body: unknown): { query: SemanticQuery; options: ExplainOptions } {
  const { query, options, ...direct } = (body ?? {}) as { query?: SemanticQuery; options?: ExplainOptions }
  return { query: (query || direct) as SemanticQuery, options: options || {} }
}

function batchTooLarge() {
  return formatErrorResponse(
    `A usage-event batch is limited to ${USAGE_EVENT_LIMITS.maxBatchBytes} bytes and ${USAGE_EVENT_LIMITS.maxEventsPerBatch} events`,
    413
  )
}

export function createRestHandlers(semanticLayer: SemanticLayerCompiler): RestHandlers {
  /** Shared SQL-generation tail: validate, require a referenced cube, generate, format. */
  async function runSql<TRes>(
    query: SemanticQuery,
    securityContext: SecurityContext,
    port: HttpPort<TRes>
  ): Promise<TRes> {
    const validation = semanticLayer.validateQuery(query, securityContext, { buildSQL: false })
    if (!validation.isValid) {
      return port.send(400, formatErrorResponse(
        `Query validation failed: ${validation.errors.join(', ')}`,
        400,
        validation.issues,
        validation.reasons
      ))
    }

    // For SQL generation, we need at least one cube referenced
    const firstMember = query.measures?.[0] || query.dimensions?.[0]
    if (!firstMember) {
      return port.send(400, formatErrorResponse('No measures or dimensions specified', 400))
    }

    const sqlResult = await semanticLayer.generateMultiCubeSQL(query, securityContext)
    return port.send(200, formatSqlResponse(query, sqlResult))
  }

  async function handleMetaGet<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk
  ): Promise<TRes> {
    try {
      // Metadata is the caller's cube set, so it is read under their security
      // context — there is no context-free metadata path. A throwing extractor
      // surfaces as a 500 here, matching the other REST handlers.
      const securityContext = await resolveSecurityContext(getBaseSecurityContext, (n) => port.getHeader(n))
      // The browser sends usage events only when this field says a sink is registered.
      const usageEvents = semanticLayer.usageEvents.enabled
        ? { events: supportedUsageEventVersions() }
        : undefined
      // Metadata is cached per cube set (fast path)
      return port.send(200, formatMetaResponse(semanticLayer.getMetadata(securityContext), usageEvents))
    } catch (error) {
      // codeql[js/log-injection] error source is internal, not user-controlled
      console.error('Metadata error:', error)
      return port.send(500, formatErrorResponse(
        error instanceof Error ? error.message : 'Failed to fetch metadata',
        500
      ))
    }
  }

  async function handleSqlPost<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk
  ): Promise<TRes> {
    try {
      const body = await port.getBody()
      // Accept both the nested `{ query }` and the bare-query body shapes
      // (matches load/dry-run/explain; restores the Next.js adapter's original unwrap).
      const query = ((body as { query?: SemanticQuery })?.query || body) as SemanticQuery
      const securityContext = await resolveSecurityContext(getBaseSecurityContext, (n) => port.getHeader(n))
      return await runSql(query, securityContext, port)
    } catch (error) {
      if (error instanceof QueryValidationError) {
        return port.send(400, formatErrorResponse(error.message, 400, error.issues, error.reasons))
      }
      console.error('SQL generation error:', sanitizeForLog(error))
      return port.send(500, formatErrorResponse(
        error instanceof Error ? error.message : 'SQL generation failed',
        500
      ))
    }
  }

  async function handleSqlGet<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk
  ): Promise<TRes> {
    try {
      const queryParam = port.getQueryParam('query')
      if (!queryParam) {
        return port.send(400, formatErrorResponse('Query parameter is required', 400))
      }
      // Invalid JSON is a client error (400), mirroring GET /load — restores the
      // Next.js adapter's original behaviour rather than letting it 500.
      let query: SemanticQuery
      try {
        query = JSON.parse(queryParam) as SemanticQuery
      } catch {
        return port.send(400, formatErrorResponse('Invalid JSON in query parameter', 400))
      }
      const securityContext = await resolveSecurityContext(getBaseSecurityContext, (n) => port.getHeader(n))
      return await runSql(query, securityContext, port)
    } catch (error) {
      if (error instanceof QueryValidationError) {
        return port.send(400, formatErrorResponse(error.message, 400, error.issues, error.reasons))
      }
      console.error('SQL generation error:', sanitizeForLog(error))
      return port.send(500, formatErrorResponse(
        error instanceof Error ? error.message : 'SQL generation failed',
        500
      ))
    }
  }

  async function handleDryRunPost<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk
  ): Promise<TRes> {
    try {
      const body = await port.getBody()
      // Handle both direct query and nested query formats
      const query = ((body as { query?: SemanticQuery })?.query || body) as SemanticQuery
      const securityContext = await resolveSecurityContext(getBaseSecurityContext, (n) => port.getHeader(n))
      const result = await handleDryRun(query, securityContext, semanticLayer)
      return port.send(200, result)
    } catch (error) {
      console.error('Dry-run error:', error)
      return port.send(400, dryRunFailure(error))
    }
  }

  async function handleDryRunGet<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk
  ): Promise<TRes> {
    try {
      const queryParam = port.getQueryParam('query')
      if (!queryParam) {
        return port.send(400, { error: 'Query parameter is required', valid: false })
      }
      const query = JSON.parse(queryParam) as SemanticQuery
      const securityContext = await resolveSecurityContext(getBaseSecurityContext, (n) => port.getHeader(n))
      const result = await handleDryRun(query, securityContext, semanticLayer)
      return port.send(200, result)
    } catch (error) {
      console.error('Dry-run error:', error)
      return port.send(400, dryRunFailure(error))
    }
  }

  async function handleBatchPost<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk
  ): Promise<TRes> {
    try {
      const body = (await port.getBody()) as { queries?: SemanticQuery[] }
      const queries = body?.queries

      if (!queries || !Array.isArray(queries)) {
        return port.send(400, formatErrorResponse('Request body must contain a "queries" array', 400))
      }
      if (queries.length === 0) {
        return port.send(400, formatErrorResponse('Queries array cannot be empty', 400))
      }

      // Extract security context ONCE (shared across all queries)
      const securityContext = await resolveSecurityContext(getBaseSecurityContext, (n) => port.getHeader(n))
      const cacheOptions = readCacheOptions((n) => port.getHeader(n))

      const batchResult = await handleBatchRequest(queries, securityContext, semanticLayer, cacheOptions)
      return port.send(200, batchResult)
    } catch (error) {
      // codeql[js/log-injection] error source is internal, not user-controlled
      console.error('Batch execution error:', error)
      return port.send(500, formatErrorResponse(
        error instanceof Error ? error.message : 'Batch execution failed',
        500
      ))
    }
  }

  async function handleExplainPost<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk
  ): Promise<TRes> {
    try {
      const { query, options } = explainRequest(await port.getBody())
      const securityContext = await resolveSecurityContext(getBaseSecurityContext, (n) => port.getHeader(n))

      const validation = semanticLayer.validateQuery(query, securityContext, { buildSQL: false })
      if (!validation.isValid) {
        return port.send(400, {
          error: `Query validation failed: ${validation.errors.join(', ')}`,
          ...(validation.reasons?.length && { reasons: validation.reasons })
        })
      }

      const explainResult = await semanticLayer.explainQuery(query, securityContext, options)
      return port.send(200, explainResult)
    } catch (error) {
      if (error instanceof QueryValidationError) {
        return port.send(400, { error: error.message, reasons: error.reasons })
      }
      console.error('Explain error:', error)
      return port.send(500, {
        error: error instanceof Error ? error.message : 'Explain query failed'
      })
    }
  }

  function eventRequestFailure<TRes>(error: unknown, port: HttpPort<TRes>): TRes {
    console.error('Usage-event request error:', sanitizeForLog(error))
    return port.send(500, formatErrorResponse(
      error instanceof Error ? error.message : 'Usage-event request failed',
      500
    ))
  }

  async function prepareEventsPost<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk,
    waitUntil?: UsageEventsOptions['waitUntil']
  ): Promise<EventsPostAdmission<TRes>> {
    const reject = (status: number, body: unknown): EventsPostAdmission<TRes> =>
      ({ kind: 'rejected', response: port.send(status, body) })
    if (!semanticLayer.usageEvents.enabled) {
      return reject(404, formatErrorResponse('Usage events are not enabled on this server', 404))
    }
    // Hono and Next.js parse a body whatever its type. Requiring JSON keeps a
    // cross-site form or sendBeacon request, which a browser sends with cookies
    // and no preflight, from creating events under the viewer's identity.
    const mediaType = port.getHeader('content-type')?.split(';')[0].trim().toLowerCase()
    if (mediaType !== 'application/json') {
      return reject(415, formatErrorResponse('Usage events must be sent as application/json', 415))
    }
    try {
      const securityContext = await resolveSecurityContext(getBaseSecurityContext, (n) => port.getHeader(n))
      if (Number(port.getHeader('content-length')) > USAGE_EVENT_LIMITS.maxBatchBytes) {
        return reject(413, batchTooLarge())
      }
      return { kind: 'ready', handle: () => finishEventsPost(port, securityContext, waitUntil) }
    } catch (error) {
      return { kind: 'rejected', response: eventRequestFailure(error, port) }
    }
  }

  async function finishEventsPost<TRes>(
    port: HttpPort<TRes>,
    securityContext: SecurityContext,
    waitUntil?: UsageEventsOptions['waitUntil']
  ): Promise<TRes> {
    let body: unknown
    try {
      body = await port.getBody()
    } catch (error) {
      if (error instanceof UsageEventBodyError) {
        return port.send(error.status, error.status === 413 ? batchTooLarge() : formatErrorResponse(error.message, error.status))
      }
      return eventRequestFailure(error, port)
    }
    try {
      // The adapter enforces the raw size. Retain this check for custom ports
      // and hosts whose middleware has already parsed the body.
      if (usageEventBodyBytes(body) > USAGE_EVENT_LIMITS.maxBatchBytes) {
        return port.send(413, batchTooLarge())
      }

      const batch = typeof body === 'object' && body !== null && 'events' in body ? body.events : undefined
      if (!Array.isArray(batch)) {
        return port.send(400, formatErrorResponse('Request body must contain an "events" array', 400))
      }
      if (batch.length > USAGE_EVENT_LIMITS.maxEventsPerBatch) {
        return port.send(413, batchTooLarge())
      }

      const events: ValidatedUsageEvent[] = []
      for (const [index, value] of batch.entries()) {
        const result = validateUsageEvent(value)
        if (!result.ok) {
          return port.send(400, formatErrorResponse(`events[${index}]: ${result.error}`, 400))
        }
        events.push(result.event)
      }

      const registry = getUsageEventRegistry(semanticLayer)
      const allowed = await registry.allowRequest({ securityContext, getHeader: (n) => port.getHeader(n) })
      if (!allowed) {
        return port.send(429, formatErrorResponse('Too many usage-event requests', 429))
      }

      const dispatched = registry.dispatch(events, securityContext, 'browser', waitUntil)
      if (dispatched === null) {
        return port.send(503, formatErrorResponse('Usage-event dispatch is at capacity', 503))
      }
      return port.send(202, { accepted: events.length })
    } catch (error) {
      return eventRequestFailure(error, port)
    }
  }

  async function handleEventsPost<TRes>(
    port: HttpPort<TRes>,
    getBaseSecurityContext: BaseSecurityContextThunk,
    waitUntil?: UsageEventsOptions['waitUntil']
  ): Promise<TRes> {
    const admission = await prepareEventsPost(port, getBaseSecurityContext, waitUntil)
    return admission.kind === 'ready' ? admission.handle() : admission.response
  }

  return {
    handleMetaGet,
    handleSqlGet,
    handleSqlPost,
    handleDryRunGet,
    handleDryRunPost,
    handleBatchPost,
    handleExplainPost,
    handleEventsPost,
    prepareEventsPost
  }
}
