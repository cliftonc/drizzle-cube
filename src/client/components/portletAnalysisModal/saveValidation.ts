/**
 * Save-time validation helpers for PortletAnalysisModal, extracted to keep
 * the save handler flat.
 */

import type { CubeQuery, Filter, MultiQueryConfig } from '../../types.js'
import { isMultiQueryConfig } from '../../types.js'
import type { AnalysisConfig } from '../../types/analysisConfig.js'
import { removeUnfinishedFilters, transformFiltersFromServer } from '../../shared/filters/index.js'

/** True if a (possibly multi/funnel/flow/retention) query has content worth saving. */
export function analysisConfigHasContent(query: any): boolean {
  // Check for ServerFlowQuery format { flow: {...} }
  if ('flow' in query && query.flow) {
    // Flow mode: check for required configuration
    return !!(
      query.flow.bindingKey &&
      query.flow.timeDimension &&
      query.flow.eventDimension &&
      query.flow.startingStep?.filter
    )
  }

  if ('retention' in query && query.retention) {
    // Retention mode: check for required configuration
    return !!(
      query.retention.bindingKey &&
      query.retention.timeDimension &&
      query.retention.dateRange?.start &&
      query.retention.dateRange?.end
    )
  }

  if ('funnel' in query && query.funnel) {
    // Funnel mode: check for steps
    return !!(query.funnel.steps && query.funnel.steps.length >= 2)
  }

  if ('queries' in query) {
    // Multi-query: check the first query
    return queryHasFields(query.queries[0])
  }

  // Single query: check directly (type narrowed to CubeQuery)
  return queryHasFields(query as CubeQuery)
}

/** True if a single cube query selects at least one measure/dimension/time dimension. */
function queryHasFields(query: CubeQuery | undefined): boolean {
  return !!(
    (query?.measures && query.measures.length > 0) ||
    (query?.dimensions && query.dimensions.length > 0) ||
    (query?.timeDimensions && query.timeDimensions.length > 0)
  )
}

/**
 * The config to save from the builder, without the filters the user has not
 * finished, which the preview leaves out as well: query filters, funnel step
 * filters, the flow starting step's filters and retention's cohort and
 * activity filters. Filters that are still the ones the portlet was loaded
 * with are all kept, so saving another change does not rewrite them.
 */
export function withoutUnfinishedFilters(config: AnalysisConfig, loaded?: AnalysisConfig | null): AnalysisConfig {
  if (config.analysisType === 'funnel') {
    const { funnel } = config.query
    const loadedSteps = loaded?.analysisType === 'funnel' ? loaded.query.funnel.steps : []
    const steps = funnel.steps.map((step, index) => ({
      ...step,
      filter: finishedStepFilters(step.filter as Filter | Filter[] | undefined, loadedSteps[index]?.filter, true)
    }))
    return { ...config, query: { ...config.query, funnel: { ...funnel, steps } } }
  }
  if (config.analysisType === 'flow') {
    const { flow } = config.query
    const loadedFilter = loaded?.analysisType === 'flow' ? loaded.query.flow.startingStep.filter : undefined
    const startingStep = { ...flow.startingStep, filter: finishedStepFilters(flow.startingStep.filter, loadedFilter) }
    return { ...config, query: { ...config.query, flow: { ...flow, startingStep } } }
  }
  if (config.analysisType === 'retention') {
    const { retention } = config.query
    const stored = loaded?.analysisType === 'retention' ? loaded.query.retention : undefined
    return {
      ...config,
      query: {
        ...config.query,
        retention: {
          ...retention,
          cohortFilters: finishedStepFilters(retention.cohortFilters, stored?.cohortFilters),
          activityFilters: finishedStepFilters(retention.activityFilters, stored?.activityFilters)
        }
      }
    }
  }
  const loadedQueries = loaded?.analysisType === 'query' ? queriesOf(loaded.query) : []
  const toSave = (query: CubeQuery, index: number): CubeQuery =>
    hasSameFilters(query, loadedQueries[index]) ? query : withFinishedFiltersOnly(query, loadedQueries[index]?.filters)
  const { query } = config
  return {
    ...config,
    query: isMultiQueryConfig(query) ? { ...query, queries: query.queries.map(toSave) } : toSave(query, 0)
  }
}

function queriesOf(query: CubeQuery | MultiQueryConfig): CubeQuery[] {
  return isMultiQueryConfig(query) ? query.queries : [query]
}

function hasSameFilters(query: CubeQuery, loaded: CubeQuery | undefined): boolean {
  return loaded !== undefined && JSON.stringify(query.filters ?? []) === JSON.stringify(loaded.filters ?? [])
}

function withFinishedFiltersOnly(query: CubeQuery, loaded?: Filter[]): CubeQuery {
  const { filters, ...rest } = query
  const finished = removeUnfinishedFilters(filters ?? [], { loaded: transformFiltersFromServer(loaded ?? []) })
  return finished.length > 0 ? { ...rest, filters: finished } : rest
}

/**
 * The filters a funnel step, a flow starting step or a retention config
 * holds, without the unfinished ones: the filter itself when one is left,
 * undefined when none is. Filters with nothing to leave out, or still as the
 * portlet was loaded with them, come back as they are.
 */
function finishedStepFilters(held: Filter | Filter[] | undefined, loaded: unknown, funnelStep = false): Filter | Filter[] | undefined {
  if (held === undefined || JSON.stringify(held) === JSON.stringify(loaded)) return held
  const filters = stepFilterList(held)
  const previous = loaded ? stepFilterList(loaded as Filter | Filter[]) : []
  const finished = removeUnfinishedFilters(filters, { loaded: transformFiltersFromServer(previous), funnelStep })
  if (JSON.stringify(finished) === JSON.stringify(filters)) return held
  return finished.length > 1 ? finished : finished[0]
}

/** A funnel step saved with several filters holds them as one `and` list. */
function stepFilterList(held: Filter | Filter[]): Filter[] {
  if (Array.isArray(held)) return held
  return 'and' in held && Array.isArray(held.and) ? held.and : [held]
}

/** Alert message shown when a query of the given analysis type has no content. */
export function getEmptyContentMessage(analysisType: string): string {
  switch (analysisType) {
    case 'flow':
      return 'Please configure the flow analysis (binding key, time dimension, event dimension, and starting step filter).'
    case 'retention':
      return 'Please configure the retention analysis (binding key, time dimension, and date range).'
    case 'funnel':
      return 'Please add at least two funnel steps.'
    default:
      return 'Please add at least one metric or breakdown to your query.'
  }
}
