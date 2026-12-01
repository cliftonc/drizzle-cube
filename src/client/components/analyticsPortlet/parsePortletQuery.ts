/**
 * Query parsing + dashboard-filter merging for AnalyticsPortlet.
 *
 * Parses the portlet's JSON query string and detects which of the supported
 * formats it is (single CubeQuery, MultiQueryConfig, ServerFunnelQuery,
 * ServerFlowQuery, ServerRetentionQuery), merging applicable dashboard filters
 * along the way. Extracted from AnalyticsPortlet to keep the component flat.
 */

import type {
  CubeQuery,
  DashboardFilter,
  DateRangeHint,
  DashboardFilterMapping,
  Filter,
  MultiQueryConfig,
  ServerFunnelQuery
} from '../../types.js'
import { isMultiQueryConfig, isServerFunnelQuery } from '../../types.js'
import type { ServerFlowQuery } from '../../types/flow.js'
import { isServerFlowQuery } from '../../types/flow.js'
import type { ServerRetentionQuery } from '../../types/retention.js'
import { isServerRetentionQuery } from '../../types/retention.js'
import { queryHasMembers } from '../../../shared/query-shape.js'
import {
  getApplicableDashboardFilters,
  mergeDashboardAndPortletFilters,
  applyUniversalTimeFilters,
  getTimeDimensionUniversalFilters
} from '../../utils/filterUtils.js'
import { isFinishedFilter, removeUnfinishedFilters } from '../../shared/filters/filterOperations.js'
import { applyAutoGranularity } from '../../utils/autoGranularity.js'

export interface ParsedPortletQuery {
  queryObject: CubeQuery | null
  multiQueryConfig: MultiQueryConfig | null
  serverFunnelQuery: ServerFunnelQuery | null
  serverFlowQuery: ServerFlowQuery | null
  serverRetentionQuery: ServerRetentionQuery | null
}

const EMPTY_RESULT: ParsedPortletQuery = {
  queryObject: null,
  multiQueryConfig: null,
  serverFunnelQuery: null,
  serverFlowQuery: null,
  serverRetentionQuery: null
}

/**
 * Whether a portlet's query string asks for anything the engine could run.
 *
 * A chart type marked `skipQuery` does not *require* a query, but it may still
 * carry one — a markdown portlet with a query renders its content as a data
 * template. This decides which of the two it is.
 *
 * Everything unrunnable reads as "no query": an empty string, `{}` (what the
 * agent writes for a text portlet), unparseable JSON, or a query whose members
 * are all empty. The alternate formats count as runnable in their own right.
 */
export function hasRunnableQuery(query: string): boolean {
  if (!query || !query.trim()) return false

  let parsed: unknown
  try {
    parsed = JSON.parse(query)
  } catch {
    return false
  }

  if (!parsed || typeof parsed !== 'object') return false

  if (
    isMultiQueryConfig(parsed)
    || isServerFunnelQuery(parsed)
    || isServerFlowQuery(parsed)
    || isServerRetentionQuery(parsed)
  ) {
    return true
  }

  return queryHasMembers(parsed as Partial<CubeQuery>)
}

export interface ParsePortletQueryParams {
  query: string
  shouldSkipQuery: boolean
  regularFilters?: DashboardFilter[]
  dashboardFilters?: DashboardFilter[]
  dashboardFilterMapping?: DashboardFilterMapping
  /** Rewrite time-dimension granularities from the effective date range (features.autoGranularity) */
  autoGranularity?: boolean
  /** Range auto granularity uses when a query has none */
  dateRangeHint?: DateRangeHint
}

/**
 * Resolve the time-dimension member string from a funnel's timeDimension config.
 */
function resolveFunnelTimeDimensionMember(
  timeDimension: ServerFunnelQuery['funnel']['timeDimension']
): string | undefined {
  if (typeof timeDimension === 'string') {
    return timeDimension
  }
  if (Array.isArray(timeDimension) && timeDimension.length > 0) {
    const td = timeDimension[0]
    return `${td.cube}.${td.dimension}`
  }
  return undefined
}

/**
 * Apply universal time filters to step 0 of a funnel query as an inDateRange filter.
 */
function applyUniversalTimeToFunnel(
  modifiedFunnel: ServerFunnelQuery,
  dashboardFilters: DashboardFilter[] | undefined,
  dashboardFilterMapping: DashboardFilterMapping | undefined
): void {
  // Pinned universal filters arrive with the regular filters instead
  const universalTimeFilters = getTimeDimensionUniversalFilters(dashboardFilters, dashboardFilterMapping)
  if (universalTimeFilters.length === 0 || modifiedFunnel.funnel.steps.length === 0) {
    return
  }

  const timeFilter = universalTimeFilters[0]
  if (!('member' in timeFilter.filter)) return

  const simpleFilter = timeFilter.filter as { member: string; operator: string; values?: string[]; dateRange?: string }
  const dateRangeValue = simpleFilter.dateRange || simpleFilter.values?.[0]
  if (!dateRangeValue) return

  const timeDimMember = resolveFunnelTimeDimensionMember(modifiedFunnel.funnel.timeDimension)
  if (!timeDimMember) return

  const step0 = { ...modifiedFunnel.funnel.steps[0] }
  const timeRangeFilter = {
    member: timeDimMember,
    operator: 'inDateRange',
    values: [] as string[],
    dateRange: dateRangeValue
  }
  const existingFilters = step0.filter ? (Array.isArray(step0.filter) ? step0.filter : [step0.filter]) : []
  step0.filter = [...existingFilters, timeRangeFilter]
  modifiedFunnel.funnel.steps[0] = step0
}

// A saved empty equals is an explicit empty selection in the query API.
function storedFilters(filters: Filter[] | undefined) {
  return filters && removeUnfinishedFilters(filters, filter =>
    (filter.operator === 'equals' && filter.values?.length === 0) || isFinishedFilter(filter))
}

function storedStepFilter(filter: Filter | Filter[] | undefined) {
  if (!filter) return undefined
  const finished = storedFilters(Array.isArray(filter) ? filter : [filter])!
  if (!finished.length) return undefined
  return Array.isArray(filter) ? finished : finished[0]
}

/**
 * Apply dashboard filters to a ServerFunnelQuery, returning a new (cloned) funnel.
 */
function applyFiltersToFunnel(
  funnelQuery: ServerFunnelQuery,
  applicableFilters: Filter[],
  dashboardFilters: DashboardFilter[] | undefined,
  dashboardFilterMapping: DashboardFilterMapping | undefined
): ServerFunnelQuery {
  // Clone the funnel query to avoid mutating the original
  const modifiedFunnel = { ...funnelQuery, funnel: { ...funnelQuery.funnel, steps: funnelQuery.funnel.steps.map(step => ({
    ...step, filter: storedStepFilter(step.filter as Filter | Filter[] | undefined)
  })) } }

  // Regular filters → merge into step 0's filter
  if (applicableFilters.length > 0 && modifiedFunnel.funnel.steps.length > 0) {
    const step0 = { ...modifiedFunnel.funnel.steps[0] }
    const existingFilters = step0.filter ? (Array.isArray(step0.filter) ? step0.filter : [step0.filter]) : []
    const mergedFilters = mergeDashboardAndPortletFilters(applicableFilters, existingFilters as any)
    step0.filter = mergedFilters
    modifiedFunnel.funnel.steps[0] = step0
  }

  // Universal time filters → apply as inDateRange filter on step 0
  applyUniversalTimeToFunnel(modifiedFunnel, dashboardFilters, dashboardFilterMapping)

  return modifiedFunnel
}

/**
 * Parse the portlet query string and merge applicable dashboard filters.
 * Returns a discriminated set of possible query shapes (only one non-null).
 */
export function parsePortletQuery(params: ParsePortletQueryParams): ParsedPortletQuery {
  const { query, shouldSkipQuery, regularFilters, dashboardFilters, dashboardFilterMapping, autoGranularity, dateRangeHint } = params
  // Runs after the dashboard filters are merged, so their date range counts
  const withGranularity = (q: CubeQuery): CubeQuery =>
    autoGranularity ? applyAutoGranularity(q, dateRangeHint) : q

  // Skip query parsing for charts that don't need queries
  if (shouldSkipQuery) {
    return EMPTY_RESULT
  }

  try {
    const parsed = JSON.parse(query)

    // Get applicable dashboard filters (universal time filters apply to timeDimensions unless pinned to a field)
    const applicableFilters = getApplicableDashboardFilters(regularFilters, dashboardFilterMapping)

    // ServerRetentionQuery format { retention: {...} }
    // Retention queries don't have dashboard filter merging yet (could be added later)
    if (isServerRetentionQuery(parsed)) {
      return { ...EMPTY_RESULT, serverRetentionQuery: { ...parsed, retention: {
        ...parsed.retention, cohortFilters: storedStepFilter(parsed.retention.cohortFilters),
        activityFilters: storedStepFilter(parsed.retention.activityFilters)
      } } }
    }

    // ServerFlowQuery format { flow: {...} }
    // Flow queries don't have dashboard filter merging yet (could be added later)
    if (isServerFlowQuery(parsed)) {
      return { ...EMPTY_RESULT, serverFlowQuery: { ...parsed, flow: {
        ...parsed.flow, startingStep: { ...parsed.flow.startingStep, filter: storedStepFilter(parsed.flow.startingStep?.filter) }
      } } }
    }

    // ServerFunnelQuery format { funnel: {...} }
    if (isServerFunnelQuery(parsed)) {
      const modifiedFunnel = applyFiltersToFunnel(
        parsed as ServerFunnelQuery,
        applicableFilters,
        dashboardFilters,
        dashboardFilterMapping
      )
      return { ...EMPTY_RESULT, serverFunnelQuery: modifiedFunnel }
    }

    // Multi-query configuration: apply filters to each query in the array
    if (isMultiQueryConfig(parsed)) {
      const multiConfig: MultiQueryConfig = {
        ...parsed,
        queries: parsed.queries.map(q => withGranularity({
          ...q,
          filters: mergeDashboardAndPortletFilters(applicableFilters, storedFilters(q.filters)),
          timeDimensions: applyUniversalTimeFilters(dashboardFilters, dashboardFilterMapping, q.timeDimensions)
        }))
      }
      return { ...EMPTY_RESULT, multiQueryConfig: multiConfig }
    }

    // Single query: existing behavior
    const mergedFilters = mergeDashboardAndPortletFilters(applicableFilters, storedFilters(parsed.filters))
    const mergedTimeDimensions = applyUniversalTimeFilters(
      dashboardFilters,
      dashboardFilterMapping,
      parsed.timeDimensions
    )

    return {
      ...EMPTY_RESULT,
      queryObject: withGranularity({
        ...parsed,
        filters: mergedFilters,
        timeDimensions: mergedTimeDimensions
      })
    }
  } catch (e) {
    console.error('AnalyticsPortlet: Invalid query JSON:', e)
    return EMPTY_RESULT
  }
}
