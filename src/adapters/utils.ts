/**
 * Shared utilities for framework adapters
 * Common functions used across Express, Fastify, Next.js, and Hono adapters
 */

import type {
  SemanticLayerCompiler,
  SemanticQuery,
  SecurityContext,
  QueryAnalysis,
  QuerySuggestion,
  AIValidationResult,
  QueryValidationIssue,
  QueryValidationReason,
  ExecutionOptions
} from '../server/index.js'
import {
  suggestQuery,
  aiValidateQuery,
  getActiveQueryModes,
  QueryValidationError
} from '../server/index.js'
// Query handlers + SQL formatting live in the server layer so the in-process
// agent can use them without a server→adapters import cycle. Re-exported here
// for backwards-compatible import paths (adapters/utils).
export { handleDiscover, handleLoad } from '../server/query-handlers.js'
export type { DiscoverRequest, LoadRequest, DiscoverResponse } from '../server/query-handlers.js'
export { formatSqlString } from '../server/sql-format.js'
import { normalizeQueryFields } from '../server/query-handlers.js'
import { multipleQueryModesDiagnostic, refusal } from '../server/validation-diagnostic.js'
import { t } from '../i18n/runtime.js'
export { normalizeQueryFields }
import type {
  MCPPromptResolver,
  MCPResourceResolver,
  MCPInstructionsResolver
} from './mcp-transport.js'

/**
 * Calculate query complexity based on query structure
 */
export function calculateQueryComplexity(query: SemanticQuery): string {
  let complexity = 0
  complexity += (query.measures?.length || 0) * 1
  complexity += (query.dimensions?.length || 0) * 1
  complexity += (query.filters?.length || 0) * 2
  complexity += (query.timeDimensions?.length || 0) * 3

  if (complexity <= 5) return 'low'
  if (complexity <= 15) return 'medium'
  return 'high'
}

/**
 * Recursively extract cube names from filters (handles nested AND/OR logical filters)
 * Similar to query-planner's extractCubeNamesFromFilter
 */
function extractCubeNamesFromFilter(filter: any, cubesSet: Set<string>): void {
  // Handle logical filters (AND/OR) - Server format: { and: [...] } or { or: [...] }
  if ('and' in filter || 'or' in filter) {
    const logicalFilters = filter.and || filter.or || []
    for (const subFilter of logicalFilters) {
      extractCubeNamesFromFilter(subFilter, cubesSet)
    }
    return
  }

  // Handle simple filter condition
  if ('member' in filter) {
    const [cubeName] = filter.member.split('.')
    if (cubeName) {
      cubesSet.add(cubeName)
    }
  }
}

/**
 * Generate a unique request ID
 */
export function generateRequestId(): string {
  return crypto.randomUUID()
}

/**
 * Build transformed query metadata for Cube.js compatibility
 */
export function buildTransformedQuery(query: SemanticQuery): any {
  const sortedDimensions = query.dimensions || []
  const sortedTimeDimensions = query.timeDimensions || []
  const measures = query.measures || []

  return {
    sortedDimensions,
    sortedTimeDimensions,
    timeDimensions: sortedTimeDimensions,
    measures,
    leafMeasureAdditive: true,
    leafMeasures: measures,
    measureToLeafMeasures: {},
    hasNoTimeDimensionsWithoutGranularity: true,
    allFiltersWithinSelectedDimensions: true,
    isAdditive: true,
    granularityHierarchies: {},
    hasMultipliedMeasures: false,
    hasCumulativeMeasures: false,
    windowGranularity: null,
    filterDimensionsSingleValueEqual: {},
    ownedDimensions: sortedDimensions,
    ownedTimeDimensionsWithRollupGranularity: [],
    ownedTimeDimensionsAsIs: [],
    allBackAliasMembers: {},
    hasMultiStage: false,
    ungrouped: query.ungrouped || false
  }
}

/**
 * Get database type from semantic layer
 */
export function getDatabaseType(semanticLayer: SemanticLayerCompiler): string {
  return semanticLayer.getEngineType() ?? 'postgres'
}

type DryRunMode = 'regular' | 'comparison' | 'funnel' | 'flow' | 'retention'
type DryRunQueryType = 'regularQuery' | 'comparisonQuery' | 'funnelQuery' | 'flowQuery' | 'retentionQuery'
type DryRunJoinType = 'single_cube' | 'multi_cube_join' | 'funnel_cte' | 'flow_cte' | 'retention_cte'

interface DryRunResponseOptions {
  mode: DryRunMode
  queryType: DryRunQueryType
  joinType: DryRunJoinType
  complexity: string
  query: SemanticQuery
  cubesUsed: string[]
  sqlResult: { sql: string; params?: unknown[] }
  analysis?: QueryAnalysis
  normalizedQueries?: unknown[]
  transformedQueries?: unknown[]
  modeMetadata?: unknown
}

function resolveDryRunMode(query: SemanticQuery): DryRunMode {
  // Uses the shared mode detector so dry-run reporting stays consistent with
  // execution routing and validation.
  const activeModes = getActiveQueryModes(query)

  if (activeModes.length === 0) {
    return 'regular'
  }

  if (activeModes.length > 1) {
    throw refusal(multipleQueryModesDiagnostic(activeModes))
  }

  return activeModes[0]
}

function collectDryRunAnalysis(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler
): QueryAnalysis | undefined {
  try {
    return semanticLayer.analyzeQuery(query, securityContext)
  } catch (analysisError) {
    // Analysis is optional - don't fail the dry-run if it fails
    console.warn('Query analysis failed:', String(analysisError).replace(/\n|\r/g, ''))
    return undefined
  }
}

function validateDryRunQuery(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler,
  label: string
): void {
  const validation = semanticLayer.validateQuery(query, securityContext, { buildSQL: false })
  if (!validation.isValid) {
    throw new QueryValidationError(
      `${label} validation failed: ${validation.errors.join(', ')}`,
      validation.issues,
      validation.reasons
    )
  }
}

async function collectDryRunArtifacts(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler
) {
  const sqlResult = await semanticLayer.dryRun(query, securityContext)
  const analysis = collectDryRunAnalysis(query, securityContext, semanticLayer)
  return { sqlResult, analysis }
}

function addCubeFromMember(member: string, cubesSet: Set<string>): void {
  const [cubeName] = member.split('.')
  if (cubeName) cubesSet.add(cubeName)
}

function addCubesFromMappings(
  mappings: Array<{ cube: string }> | undefined,
  cubesSet: Set<string>
): void {
  if (!mappings) return
  for (const mapping of mappings) {
    if (mapping.cube) cubesSet.add(mapping.cube)
  }
}

function collectRegularReferencedCubes(query: SemanticQuery): string[] {
  const referencedCubes = new Set<string>()

  query.measures?.forEach(measure => addCubeFromMember(measure, referencedCubes))
  query.dimensions?.forEach(dimension => addCubeFromMember(dimension, referencedCubes))
  query.timeDimensions?.forEach(timeDimension => addCubeFromMember(timeDimension.dimension, referencedCubes))

  query.filters?.forEach(filter => {
    extractCubeNamesFromFilter(filter, referencedCubes)
  })

  return Array.from(referencedCubes)
}

function collectFunnelReferencedCubes(query: SemanticQuery): string[] {
  const referencedCubes = new Set<string>()
  const funnel = query.funnel!

  if (typeof funnel.bindingKey === 'string') {
    addCubeFromMember(funnel.bindingKey, referencedCubes)
  } else {
    addCubesFromMappings(funnel.bindingKey, referencedCubes)
  }

  if (typeof funnel.timeDimension === 'string') {
    addCubeFromMember(funnel.timeDimension, referencedCubes)
  } else {
    addCubesFromMappings(funnel.timeDimension, referencedCubes)
  }

  for (const step of funnel.steps) {
    if ('cube' in step && step.cube) referencedCubes.add(step.cube)
  }

  return Array.from(referencedCubes)
}

function collectFlowReferencedCubes(query: SemanticQuery): string[] {
  const referencedCubes = new Set<string>()
  const flow = query.flow!

  if (typeof flow.bindingKey === 'string') {
    addCubeFromMember(flow.bindingKey, referencedCubes)
  } else {
    addCubesFromMappings(flow.bindingKey, referencedCubes)
  }

  if (typeof flow.timeDimension === 'string') {
    addCubeFromMember(flow.timeDimension, referencedCubes)
  } else {
    addCubesFromMappings(flow.timeDimension, referencedCubes)
  }

  addCubeFromMember(flow.eventDimension, referencedCubes)

  return Array.from(referencedCubes)
}

function collectRetentionReferencedCubes(query: SemanticQuery): string[] {
  const referencedCubes = new Set<string>()
  const retention = query.retention!

  if (typeof retention.timeDimension === 'string') {
    addCubeFromMember(retention.timeDimension, referencedCubes)
  } else if (retention.timeDimension?.cube) {
    referencedCubes.add(retention.timeDimension.cube)
  }

  if (typeof retention.bindingKey === 'string') {
    addCubeFromMember(retention.bindingKey, referencedCubes)
  } else {
    addCubesFromMappings(retention.bindingKey, referencedCubes)
  }

  for (const dimension of retention.breakdownDimensions || []) {
    addCubeFromMember(dimension, referencedCubes)
  }

  return Array.from(referencedCubes)
}

function buildDryRunResponse(options: DryRunResponseOptions) {
  const normalizedQueries = options.normalizedQueries || []
  const transformedQueries = options.transformedQueries || normalizedQueries

  return {
    mode: options.mode,
    queryType: options.queryType,
    normalizedQueries,
    queryOrder: options.cubesUsed,
    transformedQueries,
    pivotQuery: {
      query: options.query,
      cubes: options.cubesUsed
    },
    sql: {
      sql: [options.sqlResult.sql],
      params: sqlParamsForJson(options.sqlResult.params)
    },
    complexity: options.complexity,
    valid: true,
    cubesUsed: options.cubesUsed,
    joinType: options.joinType,
    query: options.query,
    analysis: options.analysis,
    planningTrace: options.analysis?.planningTrace,
    modeMetadata: options.modeMetadata
  }
}

/**
 * Helper function to handle dry-run logic for all adapters
 */
export async function handleDryRun(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler
) {
  const mode = resolveDryRunMode(query)

  const handlers: Record<DryRunMode, () => Promise<any>> = {
    regular: () => handleRegularDryRun(query, securityContext, semanticLayer),
    comparison: () => handleComparisonDryRun(query, securityContext, semanticLayer),
    funnel: () => handleFunnelDryRun(query, securityContext, semanticLayer),
    flow: () => handleFlowDryRun(query, securityContext, semanticLayer),
    retention: () => handleRetentionDryRun(query, securityContext, semanticLayer)
  }

  return handlers[mode]()
}

async function handleRegularDryRun(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler
) {
  validateDryRunQuery(query, securityContext, semanticLayer, 'Query')
  const cubesUsed = collectRegularReferencedCubes(query)
  const isMultiCube = cubesUsed.length > 1
  const { sqlResult, analysis } = await collectDryRunArtifacts(query, securityContext, semanticLayer)

  // Create normalized queries array (for Cube.js compatibility)
  const normalizedQueries = cubesUsed.map(cubeName => ({
    cube: cubeName,
    query: {
      measures: query.measures?.filter(m => m.startsWith(cubeName + '.')) || [],
      dimensions: query.dimensions?.filter(d => d.startsWith(cubeName + '.')) || [],
      filters: query.filters || [],
      timeDimensions: query.timeDimensions || [],
      order: query.order || {},
      limit: query.limit,
      offset: query.offset
    }
  }))

  return buildDryRunResponse({
    mode: 'regular',
    queryType: 'regularQuery',
    joinType: isMultiCube ? 'multi_cube_join' : 'single_cube',
    complexity: calculateQueryComplexity(query),
    query,
    cubesUsed,
    sqlResult,
    analysis,
    normalizedQueries
  })
}

async function handleComparisonDryRun(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler
) {
  validateDryRunQuery(query, securityContext, semanticLayer, 'Comparison query')
  const cubesUsed = collectRegularReferencedCubes(query)
  const isMultiCube = cubesUsed.length > 1
  const { sqlResult, analysis } = await collectDryRunArtifacts(query, securityContext, semanticLayer)

  const comparisonTimeDimension = query.timeDimensions?.find(td =>
    td.compareDateRange && td.compareDateRange.length >= 2
  )

  const comparisonMetadata = comparisonTimeDimension
    ? {
        timeDimension: comparisonTimeDimension.dimension,
        granularity: comparisonTimeDimension.granularity || 'day',
        periodCount: comparisonTimeDimension.compareDateRange?.length ?? 0,
        compareDateRange: comparisonTimeDimension.compareDateRange,
        sqlPreviewPeriodIndex: 0,
        note: 'Dry-run SQL preview shows the first comparison period; execution runs all periods and merges results.'
      }
    : undefined

  return buildDryRunResponse({
    mode: 'comparison',
    queryType: 'comparisonQuery',
    joinType: isMultiCube ? 'multi_cube_join' : 'single_cube',
    complexity: calculateQueryComplexity(query),
    query,
    cubesUsed,
    sqlResult,
    analysis,
    modeMetadata: comparisonMetadata
  })
}

/**
 * Format standard Cube.js API response
 */
export function formatCubeResponse(
  query: SemanticQuery,
  result: {
    data: any[]
    annotation?: any
    cache?: { hit: boolean; cachedAt?: string; ttlMs?: number; ttlRemainingMs?: number }
    warnings?: Array<{ code: string; message: string; severity: string; cubes?: string[]; measures?: string[]; suggestion?: string }>
    total?: number
  },
  semanticLayer: SemanticLayerCompiler
) {
  const dbType = getDatabaseType(semanticLayer)
  const requestId = generateRequestId()
  const lastRefreshTime = new Date().toISOString()
  const transformedQuery = buildTransformedQuery(query)

  return {
    queryType: "regularQuery",
    results: [{
      query,
      lastRefreshTime,
      usedPreAggregations: {},
      transformedQuery,
      requestId,
      annotation: result.annotation,
      dataSource: "default",
      dbType,
      extDbType: dbType,
      external: false,
      slowQuery: false,
      data: result.data,
      // Include cache metadata if present (indicates cache hit with TTL info)
      ...(result.cache && { cache: result.cache }),
      // Include warnings if present (e.g., fan-out without dimensions)
      ...(result.warnings?.length && { warnings: result.warnings }),
      // Rows the query would return without limit/offset — only when asked for
      ...(result.total !== undefined && { total: result.total })
    }],
    pivotQuery: {
      ...query,
      queryType: "regularQuery"
    },
    slowQuery: false
  }
}

/**
 * Format SQL generation response
 */
export function formatSqlResponse(
  query: SemanticQuery,
  sqlResult: { sql: string; params?: any[] }
) {
  return {
    sql: sqlResult.sql,
    params: sqlParamsForJson(sqlResult.params),
    query
  }
}

function sqlParamsForJson(params: unknown[] = []): unknown[] {
  return params.map(value => typeof value === 'bigint' ? value.toString() : value)
}

/** The `/meta` field that tells the browser a usage-event sink is registered. */
export interface UsageEventsMeta {
  /** Every event name with the schema versions the server accepts. */
  events: Record<string, number[]>
}

/**
 * Format metadata response with query guidance for AI consumers
 */
export function formatMetaResponse(metadata: any, usageEvents?: UsageEventsMeta) {
  return {
    cubes: metadata,
    // Present only when a sink is registered: the browser sends no events without it.
    ...(usageEvents && { usageEvents }),
    // Query guidance for AI agents - helps prevent common mistakes
    queryGuidance: {
      dateHandling: {
        critical: 'Date filtering and time grouping are DIFFERENT operations',
        forAggregatedTotals: {
          description: 'For totals over a date range (no time breakdown), use filters with inDateRange operator - NOT timeDimensions',
          example: {
            filters: [{ member: 'Cube.date', operator: 'inDateRange', values: ['last 3 months'] }]
          },
          useCase: 'User asks for "total sales last month", "top 5 last quarter", "sum over past year"'
        },
        forTimeSeries: {
          description: 'For time series grouped by period (trend analysis), use timeDimensions WITH granularity',
          example: {
            timeDimensions: [{ dimension: 'Cube.date', granularity: 'month', dateRange: 'last 3 months' }]
          },
          useCase: 'User asks for "monthly breakdown", "daily trend", "per week"'
        },
        warning: 'Using timeDimensions WITHOUT granularity groups by day, returning many rows instead of aggregates. This is the #1 query mistake.'
      },
      crossCubeQueries: {
        description: 'Include dimensions from related cubes - the system auto-joins based on relationships',
        example: 'To get employee names with productivity: measures=["Productivity.total"], dimensions=["Employees.name"]',
        howToFind: 'Check the "joins" property in each cube metadata to see relationships'
      },
      topNPattern: {
        description: 'For "top N" queries, use filters (not timeDimensions) + order + limit',
        example: {
          measures: ['Cube.total'],
          dimensions: ['RelatedCube.name'],
          filters: [{ member: 'Cube.date', operator: 'inDateRange', values: ['last 3 months'] }],
          order: { 'Cube.total': 'desc' },
          limit: 5
        }
      },
      filterSyntax: {
        description: 'Filters must be flat arrays of { member, operator, values }',
        operators: ['equals', 'notEquals', 'contains', 'notContains', 'gt', 'gte', 'lt', 'lte', 'inDateRange', 'beforeDate', 'afterDate', 'set', 'notSet'],
        dateRangeValues: {
          relative: ['last 7 days', 'last 3 months', 'last year', 'this week', 'this month', 'this quarter'],
          absolute: ['2024-01-01', '2024-03-31']
        }
      }
    }
  }
}

/**
 * Standard error response format.
 *
 * `issues` is additive: the `error` string keeps its exact shape for existing
 * clients, while a caller that needs to act on a *particular* unknown member —
 * a dashboard dropping the column for a deleted attribute, say — has something
 * structured to read. Splitting the joined string back apart is not reliable,
 * since the per-field hints contain the same separator.
 *
 * `reasons` is additive too: the fixed code, members and operator of each
 * validation error, with no value the query sent, for a caller that counts or
 * reports refused queries.
 */
export function formatErrorResponse(
  error: string | Error,
  status: number = 500,
  issues?: QueryValidationIssue[],
  reasons?: QueryValidationReason[]
) {
  return {
    error: error instanceof Error ? error.message : error,
    status,
    ...(issues?.length && { issues }),
    ...(reasons?.length && { reasons })
  }
}

/**
 * Options for batch request handling: the result-cache execution options
 * (`skipCache`, `maxAgeMs`), applied to every query in the batch.
 */
export type BatchRequestOptions = Pick<ExecutionOptions, 'skipCache' | 'maxAgeMs'>

/**
 * Handle batch query requests - wrapper around existing single query execution
 * Executes multiple queries in parallel and returns partial success results
 *
 * @param queries - Array of semantic queries to execute
 * @param securityContext - Security context (extracted once, shared across all queries)
 * @param semanticLayer - Semantic layer compiler instance
 * @param options - Optional batch request options (skipCache, maxAgeMs)
 * @returns Array of results matching input query order (successful or error results)
 */
export async function handleBatchRequest(
  queries: SemanticQuery[],
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler,
  options?: BatchRequestOptions
) {
  // Execute all queries in parallel using Promise.allSettled for partial success
  // This ensures one failing query doesn't affect others
  const settledResults = await Promise.allSettled(
    queries.map(async (query) => {
      // Use EXISTING single query execution logic - NO CODE DUPLICATION
      // Pass cache options through so max-age / bypass apply to every query
      const result = await semanticLayer.executeMultiCubeQuery(query, securityContext, options)

      // Use EXISTING response formatter - NO CODE DUPLICATION
      return formatCubeResponse(query, result, semanticLayer)
    })
  )

  // Transform Promise.allSettled results to match expected format
  const results = settledResults.map((settledResult, index) => {
    if (settledResult.status === 'fulfilled') {
      // Query succeeded - return the formatted result with success flag
      return {
        success: true,
        ...settledResult.value
      }
    } else {
      // Query failed - return error information
      const reason = settledResult.reason
      return {
        success: false,
        error: reason instanceof Error ? reason.message : String(reason),
        // Structured unknown-member detail, so a caller can drop a dead column
        // rather than only report the whole batch item as broken. Always
        // present as a key so both branches share a shape and callers can read
        // `.error` without narrowing the union first.
        issues: reason instanceof QueryValidationError ? reason.issues : undefined,
        reasons: reason instanceof QueryValidationError ? reason.reasons : undefined,
        query: queries[index] // Include the query that failed for debugging
      }
    }
  })

  return { results }
}

/**
 * Helper function to handle funnel dry-run logic
 * Funnel queries have a different structure and generate CTE-based SQL
 */
async function handleFunnelDryRun(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler
) {
  validateDryRunQuery(query, securityContext, semanticLayer, 'Funnel query')
  const cubesUsed = collectFunnelReferencedCubes(query)
  const { sqlResult, analysis } = await collectDryRunArtifacts(query, securityContext, semanticLayer)
  const funnel = query.funnel!

  const funnelMetadata = {
    stepCount: funnel.steps.length,
    steps: funnel.steps.map((step, index) => ({
      index,
      name: step.name,
      timeToConvert: step.timeToConvert,
      cube: 'cube' in step ? step.cube : undefined
    })),
    bindingKey: funnel.bindingKey,
    timeDimension: funnel.timeDimension,
    includeTimeMetrics: funnel.includeTimeMetrics,
    globalTimeWindow: funnel.globalTimeWindow
  }

  return buildDryRunResponse({
    mode: 'funnel',
    queryType: 'funnelQuery',
    joinType: 'funnel_cte',
    complexity: 'high',
    query,
    cubesUsed,
    sqlResult,
    analysis,
    modeMetadata: funnelMetadata
  })
}

/**
 * Helper function to handle flow dry-run logic
 * Flow queries have a different structure and generate CTE-based SQL
 */
async function handleFlowDryRun(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler
) {
  validateDryRunQuery(query, securityContext, semanticLayer, 'Flow query')
  const cubesUsed = collectFlowReferencedCubes(query)
  const { sqlResult, analysis } = await collectDryRunArtifacts(query, securityContext, semanticLayer)
  const flow = query.flow!

  const flowMetadata = {
    stepsBefore: flow.stepsBefore,
    stepsAfter: flow.stepsAfter,
    bindingKey: flow.bindingKey,
    timeDimension: flow.timeDimension,
    eventDimension: flow.eventDimension,
    startingStep: flow.startingStep
  }

  return buildDryRunResponse({
    mode: 'flow',
    queryType: 'flowQuery',
    joinType: 'flow_cte',
    complexity: 'high',
    query,
    cubesUsed,
    sqlResult,
    analysis,
    modeMetadata: flowMetadata
  })
}

/**
 * Handle dry-run for retention queries
 */
async function handleRetentionDryRun(
  query: SemanticQuery,
  securityContext: SecurityContext,
  semanticLayer: SemanticLayerCompiler
) {
  validateDryRunQuery(query, securityContext, semanticLayer, 'Retention query')
  const cubesUsed = collectRetentionReferencedCubes(query)
  const { sqlResult, analysis } = await collectDryRunArtifacts(query, securityContext, semanticLayer)
  const retention = query.retention!

  const retentionMetadata = {
    timeDimension: retention.timeDimension,
    bindingKey: retention.bindingKey,
    granularity: retention.granularity,
    periods: retention.periods,
    retentionType: retention.retentionType,
    breakdownDimensions: retention.breakdownDimensions,
    segmentCount: retention.breakdownDimensions?.length || 1
  }

  return buildDryRunResponse({
    mode: 'retention',
    queryType: 'retentionQuery',
    joinType: 'retention_cte',
    complexity: 'high',
    query,
    cubesUsed,
    sqlResult,
    analysis,
    modeMetadata: retentionMetadata
  })
}

// ============================================
// MCP (AI-Ready) Endpoint Handlers
// ============================================

/**
 * Series and gradient colors for the MCP App charts.
 */
export interface McpAppColorPalette {
  /** Colors for series-based charts (bar, line, pie, area, scatter, radar and others). At least one. */
  colors: string[]
  /** Colors for gradient-based charts (bubble, activity grid), from low to high values. At least two. */
  gradient: string[]
}

/**
 * Locale and look configuration for the MCP App visualization.
 */
export interface McpAppConfig {
  /**
   * Default locale to use when the browser locale is unavailable or detection is disabled.
   * BCP-47 format (e.g. 'en-GB', 'nl-NL', 'en-US'). Defaults to 'en-GB'.
   */
  defaultLocale?: string
  /**
   * When true (default), the MCP App will prefer the browser/runtime locale over defaultLocale.
   * Set to false to force defaultLocale regardless of the browser setting.
   */
  detectBrowserLocale?: boolean
  /**
   * The color theme of the MCP App.
   * - `'host'` (default): follow the host's light or dark theme and copy its color variables.
   * - `'light'` or `'dark'`: keep this theme and ignore the host's theme and colors.
   *   Use it with `stylesheet` to give the app your own look in every host.
   */
  theme?: 'host' | 'light' | 'dark'
  /**
   * The chart colors. Defaults to the drizzle-cube default palette.
   * The app uses the default palette when `colors` has no color or `gradient` has fewer than two.
   * @example colorPalette: { colors: ['#1677ff', '#fa8c16'], gradient: ['#e6f4ff', '#0958d9'] }
   */
  colorPalette?: McpAppColorPalette
  /**
   * CSS that the MCP App adds after its own styles, so a rule with the same specificity wins.
   * Style the `dc-mcp-app-*` and `dc-mcp-chart-switcher-*` class names of the app, or set the
   * `--dc-*` theme variables. With `theme: 'host'` inline values win over the stylesheet for
   * `--dc-surface`, `--dc-surface-secondary`, `--dc-text`, `--dc-text-secondary`, `--dc-text-muted`,
   * `--dc-border` and `--dc-accent` until the host theme arrives, then for the colors the host sends.
   * A `'light'` or `'dark'` theme still takes the host `--font-sans` and `--font-mono`, but the
   * stylesheet can override them.
   * The app resource declares no CSP resource domains, so spec-compliant hosts block external
   * URLs in `@import` or `url(https://…)`; inline rules and `data:` URIs work.
   * @example stylesheet: '.dc-mcp-app-title { font-size: 16px; }'
   * @example theme: 'light', stylesheet: ':root { --dc-surface: #fff; }'
   */
  stylesheet?: string
}

/**
 * MCP Endpoint Options
 */
export interface MCPOptions {
  /** Enable MCP endpoints (default: true) */
  enabled?: boolean
  /** Which MCP tools to expose (default: all) */
  tools?: ('discover' | 'suggest' | 'validate' | 'load')[]
  /** Base path for MCP endpoints (default: '/mcp') */
  basePath?: string
  /**
   * Allowed origins for MCP requests (Origin header validation per MCP 2025-11-25,
   * mitigating DNS rebinding).
   *
   * Default (when omitted): admit loopback origins (localhost / 127.x / [::1]) plus
   * non-browser / server-to-server clients that send no Origin header (e.g. the Claude
   * MCP connector, curl); every other browser Origin is rejected with 403.
   *
   * If a **browser front-end** calls `/mcp`, you MUST list its origin here to allow it,
   * e.g. ['https://app.example.com']. Include the wildcard '*' to allow ALL origins
   * (permissive mode — discouraged; prefer exact origins and/or {@link resourceMetadataUrl}
   * auth as the primary control for public deployments).
   */
  allowedOrigins?: string[]
  /**
   * Enable MCP App visualization for load tool results.
   * Pass `true` to enable with defaults, or a config object to set the locale and look options.
   * @example app: { defaultLocale: 'nl-NL', detectBrowserLocale: false }
   * @example app: { theme: 'light', colorPalette: { colors: ['#1677ff'], gradient: ['#e6f4ff', '#0958d9'] } }
   */
  app?: boolean | McpAppConfig
  /**
   * Override the MCP prompt set exposed by the built-in endpoint.
   * Pass an array to replace the defaults, or a function to derive from them.
   */
  prompts?: MCPPromptResolver
  /**
   * Override the MCP resources exposed by the built-in endpoint.
   * Pass an array to replace the defaults, or a function to derive from them.
   * The live schema resource is always appended automatically.
   */
  resources?: MCPResourceResolver
  /**
   * Override the `InitializeResult.instructions` string returned by the
   * MCP `initialize` handshake. Per the MCP spec, this is the only
   * server-authored guidance that clients are expected to surface to the
   * model (it is typically merged into the system prompt).
   *
   * Pass a string to replace the defaults entirely, or a function to
   * derive from / extend them. Use this to append project-specific
   * guidance (e.g. cube semantics, naming conventions) without losing
   * the built-in workflow rules.
   */
  instructions?: MCPInstructionsResolver
  /**
   * OAuth 2.1 Protected Resource Metadata URL (RFC 9728).
   * When set, MCP endpoints require a Bearer token in the Authorization header.
   * Unauthenticated requests receive 401 with WWW-Authenticate pointing to this URL.
   * Token validation is the responsibility of extractSecurityContext: POST resolves it
   * for every method that needs it, and GET (SSE stream) and DELETE resolve it before
   * they proceed, so a throwing extractSecurityContext gets a 401 there too.
   *
   * drizzle-cube does not rate-limit `/mcp`. Mount your framework's rate limiter in
   * front of it, as for the REST endpoints.
   *
   * Strongly recommended for any public deployment: auth is the primary access control
   * for `/mcp`, while {@link allowedOrigins} validation is defense-in-depth against
   * browser-driven (DNS-rebinding) requests. The Claude MCP connector supports the
   * OAuth 2.1 / PRM flow this enables.
   */
  resourceMetadataUrl?: string
  /**
   * Optional name to use in the MCP serverInfo.name field (initialize response).
   * Defaults to 'drizzle-cube'. Override to match your product branding.
   */
  serverName?: string
}

/**
 * Suggest request body
 */
export interface SuggestRequest {
  /** Natural language query */
  naturalLanguage: string
  /** Optional target cube name */
  cube?: string
}

/**
 * Validate request body
 */
export interface ValidateRequest {
  /** Query to validate */
  query: SemanticQuery
}

/**
 * Handle /suggest endpoint - generate query from natural language
 */
export async function handleSuggest(
  semanticLayer: SemanticLayerCompiler,
  securityContext: SecurityContext,
  body: SuggestRequest
): Promise<QuerySuggestion> {
  // Suggestions are built from cube metadata, so they are scoped to the cube
  // set this caller may see — never the base set.
  const metadata = semanticLayer.getMetadata(securityContext)
  return suggestQuery(metadata, body.naturalLanguage, body.cube)
}

/**
 * Handle /validate endpoint - validate query with corrections
 */
export async function handleValidate(
  semanticLayer: SemanticLayerCompiler,
  securityContext: SecurityContext,
  body: ValidateRequest
): Promise<AIValidationResult & { sql?: { sql: string; params?: any[] } }> {
  // The query is validated against the caller's cube set. The context used to be
  // optional here — callers that could not authenticate still got base-set
  // metadata back. That escape hatch is gone: a caller with no resolvable
  // context gets no cube list at all.
  const metadata = semanticLayer.getMetadata(securityContext)
  const result = await aiValidateQuery(body.query, metadata)

  // The AI validator's errors carry suggestions, so report those when it has any;
  // the compiler only adds what the AI validator can't see (it overlaps otherwise).
  if (!result.isValid) return result

  const query = normalizeQueryFields(
    (result.correctedQuery ?? body.query) as Record<string, unknown>
  ) as SemanticQuery
  const cubeValidation = semanticLayer.validateQuery(query, securityContext)
  if (!cubeValidation.isValid) {
    return {
      ...result,
      isValid: false,
      errors: cubeValidation.errors.map(message => ({ type: 'syntax_error' as const, message }))
    }
  }

  try {
    const dryRun = await semanticLayer.dryRun(query, securityContext)
    return { ...result, sql: dryRun }
  } catch (error) {
    return { ...result, isValid: false, errors: [...result.errors, {
      type: 'syntax_error', message: t('server.validation.ai.dryRunFailed', { error: String(error) })
    }] }
  }
}
