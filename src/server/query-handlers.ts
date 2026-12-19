/**
 * Shared query handlers for AI / MCP / Agent consumers.
 *
 * These functions orchestrate the semantic layer (discover cubes, normalize
 * AI-generated queries, execute loads). They live in the server layer — not the
 * framework-adapter layer — because the in-process Agent (src/server/agent) needs
 * them too, and server code must not import up into src/adapters (which would
 * create an import cycle: adapters/utils → server → agent → adapters/utils).
 *
 * The framework adapters re-export these from `adapters/utils` for backwards
 * compatibility, so existing import paths keep working.
 */

import type { SemanticLayerCompiler } from './compiler.js'
import type { SemanticQuery, SecurityContext, QueryWarning } from './types/index.js'
import { discoverCubes, type CubeDiscoveryResult } from './ai/discovery.js'
import { QUERY_LANGUAGE_REFERENCE } from './ai/query-schema.js'
import { DATE_FILTERING_PROMPT } from './ai/mcp-prompts.js'

/**
 * Discovery request body
 */
export interface DiscoverRequest {
  /** Topic or keyword to search for */
  topic?: string
  /** Natural language intent */
  intent?: string
  /** Maximum results to return */
  limit?: number
  /** Minimum relevance score (0-1) */
  minScore?: number
}

/**
 * Load request body - execute a query
 */
export interface LoadRequest {
  /** Query to execute */
  query: SemanticQuery
}

/**
 * Discovery response shape returned by `handleDiscover`.
 *
 * In addition to the matched cubes, the response embeds the full query
 * language reference and the date filtering decision tree. This is the
 * primary delivery mechanism for query-construction guidance: clients
 * cannot be relied upon to forward `prompts/*` content to the model, so
 * we piggyback on `discover` (the mandated first call in our workflow)
 * to guarantee the model sees the rules before it builds a query.
 *
 * The fields are stable strings — consumers may render or strip them as
 * they see fit, but the MCP `discover` tool relies on them being present.
 */
export interface DiscoverResponse {
  /** Matched cubes (possibly empty) with measures, dimensions, and joins */
  cubes: CubeDiscoveryResult[]
  /**
   * Complete TypeScript DSL reference for query construction. Source of
   * truth for field naming, filter operators, time dimensions, and
   * analysis modes (funnel/flow/retention).
   */
  queryLanguageReference: string
  /**
   * Decision tree for date filtering vs time grouping. The single most
   * common source of incorrect queries — read this whenever the user
   * mentions a time period.
   */
  dateFilteringGuide: string
}

/**
 * Date filtering decision tree extracted from the corresponding MCP prompt.
 * Hoisted into a constant so we don't pay the cost of unwrapping the prompt
 * shape on every discover call.
 */
const DATE_FILTERING_GUIDE_TEXT: string =
  DATE_FILTERING_PROMPT.messages[0]?.content.text ?? ''

/**
 * Handle /discover endpoint - find relevant cubes based on topic/intent.
 *
 * Always returns `queryLanguageReference` and `dateFilteringGuide` alongside
 * the matched cubes. See `DiscoverResponse` for the rationale.
 */
export async function handleDiscover(
  semanticLayer: SemanticLayerCompiler,
  securityContext: SecurityContext,
  body: DiscoverRequest
): Promise<DiscoverResponse> {
  // Discovery lists the caller's cubes, so it runs against the cube set their
  // security context resolves to. There is no context-free discovery path —
  // an unauthenticated caller is told nothing about the schema.
  const metadata = semanticLayer.getMetadata(securityContext)
  const results = discoverCubes(metadata, {
    topic: body.topic,
    intent: body.intent,
    limit: body.limit,
    minScore: body.minScore
  })

  return {
    cubes: results,
    queryLanguageReference: QUERY_LANGUAGE_REFERENCE,
    dateFilteringGuide: DATE_FILTERING_GUIDE_TEXT
  }
}

/**
 * Auto-correct double-prefixed field: "CubeName.CubeName.field" -> "CubeName.field"
 */
function fixDoublePrefixed(field: string): string {
  const parts = field.split('.')
  if (parts.length === 3 && parts[0] === parts[1]) {
    return `${parts[0]}.${parts[2]}`
  }
  return field
}

/**
 * Normalize AI-generated query fields before validation/execution.
 * Fixes common LLM mistakes:
 * - Double-prefixed fields: "Teams.Teams.name" -> "Teams.name"
 * - Order as array: [{key: dir}] -> {key: dir}
 * - Underscore order keys: "Teams_count" -> "Teams.count"
 * - Granularity order keys: "Teams.createdAt.month" -> "Teams.createdAt"
 * - Invalid order keys dropped (falls back to first measure desc)
 *
 * This runs in the shared handleLoad path so both MCP and Agent benefit.
 */
export function normalizeQueryFields(query: Record<string, unknown>): Record<string, unknown> {
  // Fix double-prefixed measures/dimensions
  const fixStringArray = (arr: unknown): string[] | undefined => {
    if (!Array.isArray(arr)) return undefined
    return arr.map((f: unknown) => typeof f === 'string' ? fixDoublePrefixed(f) : f as string)
  }

  if (Array.isArray(query.measures)) {
    query.measures = fixStringArray(query.measures)
  }
  if (Array.isArray(query.dimensions)) {
    query.dimensions = fixStringArray(query.dimensions)
  }

  // Fix double-prefixed filter members and timeDimension names
  if (Array.isArray(query.filters)) {
    for (const filter of query.filters as Array<Record<string, unknown>>) {
      if (typeof filter.member === 'string') {
        filter.member = fixDoublePrefixed(filter.member)
      }
    }
  }
  if (Array.isArray(query.timeDimensions)) {
    for (const td of query.timeDimensions as Array<Record<string, unknown>>) {
      if (typeof td.dimension === 'string') {
        td.dimension = fixDoublePrefixed(td.dimension)
      }
    }
  }

  // Normalize order: array [{key: dir}] -> merged object
  if (Array.isArray(query.order)) {
    query.order = mergeOrderArray(query.order)
  }

  // Fix order keys: double-prefix, underscore->dot, drop invalid
  if (query.order && typeof query.order === 'object' && !Array.isArray(query.order)) {
    query.order = normalizeOrderObject(query.order as Record<string, unknown>, query)
  }

  return query
}

/** Merge an order array [{key: dir}, ...] into a single object. */
function mergeOrderArray(order: unknown[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {}
  for (const entry of order) {
    if (entry && typeof entry === 'object') {
      Object.assign(merged, entry)
    }
  }
  return merged
}

/**
 * The set of fully-qualified fields the query selects (measures, dimensions and time dimensions).
 * A time dimension without a granularity is a date filter only. The query does not select it.
 */
function collectQueryFields(query: Record<string, unknown>): Set<string> {
  const timeDimensions = Array.isArray(query.timeDimensions)
    ? (query.timeDimensions as Array<Record<string, unknown>>)
        .filter(td => typeof td.granularity === 'string')
        .map(td => td.dimension)
        .filter((dimension): dimension is string => typeof dimension === 'string')
    : []
  return new Set([
    ...(Array.isArray(query.measures) ? query.measures as string[] : []),
    ...(Array.isArray(query.dimensions) ? query.dimensions as string[] : []),
    ...timeDimensions,
  ])
}

/**
 * Map the Cube.js key `Cube.dim.<granularity>` of each time dimension with a granularity to `Cube.dim`.
 * The engine names the time dimension column `Cube.dim`, so an order must use that name.
 */
function collectGranularityKeys(query: Record<string, unknown>): Map<string, string> {
  const granularityKeys = new Map<string, string>()
  if (!Array.isArray(query.timeDimensions)) return granularityKeys
  for (const td of query.timeDimensions as Array<Record<string, unknown>>) {
    if (typeof td.dimension === 'string' && typeof td.granularity === 'string') {
      granularityKeys.set(`${td.dimension}.${td.granularity}`, td.dimension)
    }
  }
  return granularityKeys
}

/**
 * Resolve a single order key to a known query field, applying double-prefix,
 * granularity-suffix and underscore→dot corrections. Returns the corrected key,
 * or null if the key should be dropped because it does not match any selected field.
 */
function resolveOrderKey(key: string, queryFields: Set<string>, granularityKeys: Map<string, string>): string | null {
  const dpFixed = fixDoublePrefixed(key)
  if (queryFields.has(dpFixed)) {
    return dpFixed
  }

  const timeDimension = granularityKeys.get(key)
  if (timeDimension) {
    return timeDimension
  }

  // Try underscore -> dot conversion
  if (!key.includes('.') && key.includes('_')) {
    const normalized = fixDoublePrefixed(key.replace(/_/g, '.'))
    if (queryFields.has(normalized)) {
      return normalized
    }
    // Try matching by field suffix
    const match = [...queryFields].find(f => {
      const fieldName = f.split('.')[1]
      return fieldName && (key.endsWith(`_${fieldName}`) || key.endsWith(`.${fieldName}`))
    })
    if (match) {
      return match
    }
  }

  // Drop order keys not in the query's measures, dimensions or time dimensions with a granularity
  if (queryFields.size > 0 && !queryFields.has(dpFixed)) {
    return null
  }

  return dpFixed
}

/** Normalize and validate an order object's keys against the query's fields. */
function normalizeOrderObject(
  order: Record<string, unknown>,
  query: Record<string, unknown>
): Record<string, unknown> {
  const queryFields = collectQueryFields(query)
  const granularityKeys = collectGranularityKeys(query)

  const fixedOrder: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(order)) {
    const resolved = resolveOrderKey(key, queryFields, granularityKeys)
    if (resolved !== null) {
      fixedOrder[resolved] = val
    }
  }

  // Default to first measure desc if all keys were dropped
  if (Object.keys(fixedOrder).length === 0 && queryFields.size > 0) {
    const firstMeasure = Array.isArray(query.measures) ? (query.measures as string[])[0] : undefined
    if (firstMeasure) {
      fixedOrder[firstMeasure] = 'desc'
    }
  }

  return fixedOrder
}

/**
 * Handle /load endpoint - execute a query and return results
 * This completes the AI workflow: discover → suggest → validate → load
 */
export async function handleLoad(
  semanticLayer: SemanticLayerCompiler,
  securityContext: SecurityContext,
  body: LoadRequest
): Promise<{
  data: Record<string, unknown>[]
  annotation: any
  query: SemanticQuery
  total?: number
  warnings?: QueryWarning[]
}> {
  // Auto-correct common AI-generated field mistakes before validation
  const query = normalizeQueryFields(body.query as Record<string, unknown>) as SemanticQuery

  // Validate query structure and field existence
  const validation = semanticLayer.validateQuery(query, securityContext)
  if (!validation.isValid) {
    throw new Error(`Query validation failed: ${validation.errors.join(', ')}`)
  }

  // Execute the query
  const result = await semanticLayer.executeMultiCubeQuery(query, securityContext)

  return {
    data: result.data,
    annotation: result.annotation,
    query,
    ...(result.warnings?.length && { warnings: result.warnings }),
    // A caller that asked for `total` gets it: without this a paged record
    // listing has rows but no row count, so it cannot page.
    ...(result.total !== undefined ? { total: result.total } : {})
  }
}
