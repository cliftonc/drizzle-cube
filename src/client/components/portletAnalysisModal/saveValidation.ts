/**
 * Save-time validation helpers for PortletAnalysisModal, extracted to keep
 * the save handler flat.
 */

import type { CubeQuery, Filter } from '../../types.js'
import { isMultiQueryConfig } from '../../types.js'
import type { AnalysisConfig } from '../../types/analysisConfig.js'
import { removeUnfinishedFilters, transformFiltersFromServer } from '../../shared/filters/index.js'
import { restoreStoredFilters } from '../../shared/filters/filterOperations.js'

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

export function preparePortletForEditing(config: AnalysisConfig): AnalysisConfig {
  if (!config.query) return config

  function restoreStep(filter: Filter | Filter[] | undefined) {
    if (!filter) return undefined
    const restored = restoreStoredFilters(Array.isArray(filter) ? filter : [filter])
    return Array.isArray(filter) ? restored : restored[0]
  }

  switch (config.analysisType) {
    case 'query': {
      const restore = (query: CubeQuery): CubeQuery =>
        query.filters ? { ...query, filters: restoreStoredFilters(query.filters) } : query
      const { query } = config
      return { ...config, query: isMultiQueryConfig(query) ? { ...query, queries: query.queries.map(restore) } : restore(query) }
    }
    case 'funnel': {
      const { funnel } = config.query
      if (!Array.isArray(funnel?.steps)) return config
      const steps = funnel.steps.map(step => {
        const filters = transformFiltersFromServer(Array.isArray(step.filter) ? step.filter : [step.filter])
        const restored = restoreStoredFilters(filters, 'savedFunnel')
        return { ...step, filter: Array.isArray(step.filter) ? restored : restored[0] }
      })
      return { ...config, query: { ...config.query, funnel: { ...funnel, steps } } }
    }
    case 'flow': {
      const { flow } = config.query
      if (!flow?.startingStep) return config
      const startingStep = { ...flow.startingStep, filter: restoreStep(flow.startingStep.filter) }
      return { ...config, query: { ...config.query, flow: { ...flow, startingStep } } }
    }
    case 'retention': {
      const { retention } = config.query
      if (!retention) return config
      const cohortFilters = restoreStep(retention.cohortFilters)
      const activityFilters = restoreStep(retention.activityFilters)
      return { ...config, query: { ...config.query, retention: { ...retention, cohortFilters, activityFilters } } }
    }
  }
}

/**
 * The config to save from the builder, without the filters the user has not
 * finished, which the preview leaves out as well: query filters, funnel step
 * filters, the flow starting step's filters and retention's cohort and
 * activity filters. The same loaded empty selections are kept in preview
 * and save.
 */
export function withoutUnfinishedFilters(config: AnalysisConfig): AnalysisConfig {
  if (config.analysisType === 'funnel') {
    const { funnel } = config.query
    const steps = funnel.steps.map(step => ({
      ...step,
      filter: finishedStepFilters(step.filter as Filter | Filter[] | undefined, 'funnelSave')
    }))
    return { ...config, query: { ...config.query, funnel: { ...funnel, steps } } }
  }
  if (config.analysisType === 'flow') {
    const { flow } = config.query
    const startingStep = { ...flow.startingStep, filter: finishedStepFilters(flow.startingStep.filter) }
    return { ...config, query: { ...config.query, flow: { ...flow, startingStep } } }
  }
  if (config.analysisType === 'retention') {
    const { retention } = config.query
    return {
      ...config,
      query: {
        ...config.query,
        retention: {
          ...retention,
          cohortFilters: finishedStepFilters(retention.cohortFilters),
          activityFilters: finishedStepFilters(retention.activityFilters)
        }
      }
    }
  }
  const { query } = config
  return {
    ...config,
    query: isMultiQueryConfig(query) ? { ...query, queries: query.queries.map(withFinishedFiltersOnly) } : withFinishedFiltersOnly(query)
  }
}

function withFinishedFiltersOnly(query: CubeQuery): CubeQuery {
  const { filters, ...rest } = query
  const finished = removeUnfinishedFilters(filters ?? [])
  return finished.length > 0 ? { ...rest, filters: finished } : rest
}

/**
 * The filters a funnel step, a flow starting step or a retention config
 * holds, without the unfinished ones: the filter itself when one is left,
 * undefined when none is. Filters with nothing to leave out come back as they are.
 */
function finishedStepFilters(held: Filter | Filter[] | undefined, source: 'draft' | 'funnelSave' = 'draft'): Filter | Filter[] | undefined {
  if (held === undefined) return undefined
  const filters = stepFilterList(held)
  const finished = removeUnfinishedFilters(filters, source)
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
