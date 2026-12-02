/**
 * Which view a portlet shows once its query has resolved.
 *
 * The case that matters here is the content-first chart: a markdown narrative
 * whose whole job is to say "no incidents this week" has to survive an empty
 * result rather than being replaced by the no-data view.
 */

import { describe, expect, it } from 'vitest'
import {
  resolvePortletRenderKind,
  type PortletRenderStateParams
} from '../../../../src/client/components/analyticsPortlet/portletRenderState'

function params(overrides: Partial<PortletRenderStateParams> = {}): PortletRenderStateParams {
  return {
    hasChartConfig: true,
    hasMandatoryFields: false,
    shouldSkipQuery: false,
    rendersWithoutData: false,
    fetchesOwnData: false,
    oneQueryOnly: false,
    eagerLoad: true,
    isVisible: true,
    isLoading: false,
    isFetching: false,
    error: null,
    isMultiQuery: false,
    isFunnelMode: false,
    isFlowMode: false,
    isRetentionMode: false,
    queryObject: { measures: ['Employees.count'] },
    multiQueryConfig: null,
    serverFunnelQuery: null,
    serverFlowQuery: null,
    serverRetentionQuery: null,
    resultSet: { rows: [] },
    multiQueryData: null,
    flowChartData: null,
    retentionChartData: null,
    ...overrides
  }
}

describe('resolvePortletRenderKind', () => {
  it('renders the chart when data resolved', () => {
    expect(resolvePortletRenderKind(params())).toBe('chart')
  })

  it('keeps a chart mounted during a cached refetch', () => {
    expect(resolvePortletRenderKind(params({ isFetching: true }))).toBe('chart')
  })

  it('shows loading while fetching without cached data', () => {
    expect(resolvePortletRenderKind(params({ isFetching: true, resultSet: null }))).toBe('loading')
  })

  it('shows loading when a changed query is debouncing even with previous data', () => {
    expect(resolvePortletRenderKind(params({ isLoading: true, isFetching: true }))).toBe('loading')
  })

  it('shows an error when a cached refresh fails', () => {
    expect(resolvePortletRenderKind(params({ error: new Error('Refresh failed') }))).toBe('error')
  })

  // Reached when the query resolved to nothing runnable rather than while it is
  // still in flight, which is why `queryObject` is null here too.
  it('shows no-data for an ordinary chart with no result', () => {
    expect(resolvePortletRenderKind(params({ resultSet: null, queryObject: null }))).toBe('no-data')
  })

  it('still renders a content-first chart with no result', () => {
    const kind = resolvePortletRenderKind(
      params({ resultSet: null, queryObject: null, rendersWithoutData: true })
    )

    expect(kind).toBe('chart')
  })

  it('renders a content-first chart when the query came back empty', () => {
    const kind = resolvePortletRenderKind(params({ rendersWithoutData: true, resultSet: { rows: [] } }))

    expect(kind).toBe('chart')
  })

  it('keeps the error view for a content-first chart whose query failed', () => {
    const kind = resolvePortletRenderKind(
      params({ rendersWithoutData: true, error: new Error('boom') })
    )

    expect(kind).toBe('error')
  })

  it('keeps the loading view for a content-first chart while its query runs', () => {
    const kind = resolvePortletRenderKind(params({ rendersWithoutData: true, isLoading: true }))

    expect(kind).toBe('loading')
  })

  it('skips straight to the chart when the query is skipped entirely', () => {
    const kind = resolvePortletRenderKind(
      params({ shouldSkipQuery: true, rendersWithoutData: true, queryObject: null, resultSet: null })
    )

    expect(kind).toBe('chart')
  })

  describe('a chart that loads its own data', () => {
    it('renders the chart while the portlet runs no query', () => {
      expect(resolvePortletRenderKind(params({ fetchesOwnData: true, resultSet: null }))).toBe('chart')
    })

    it('renders the chart and not the loading view', () => {
      expect(resolvePortletRenderKind(params({ fetchesOwnData: true, isLoading: true, resultSet: null }))).toBe('chart')
    })

    it('keeps the lazy placeholder until the portlet is visible', () => {
      expect(resolvePortletRenderKind(params({ fetchesOwnData: true, eagerLoad: false, isVisible: false }))).toBe('lazy-placeholder')
    })

    it('keeps the config-required view when a mandatory field is missing', () => {
      expect(resolvePortletRenderKind(params({ fetchesOwnData: true, hasChartConfig: false, hasMandatoryFields: true }))).toBe('config-required')
    })

    it.each([
      { mode: 'multi-query', overrides: { isMultiQuery: true } },
      { mode: 'funnel', overrides: { isFunnelMode: true } },
      { mode: 'flow', overrides: { isFlowMode: true } },
      { mode: 'retention', overrides: { isRetentionMode: true } }
    ])('shows the one-query view for a $mode portlet', ({ overrides }) => {
      expect(resolvePortletRenderKind(params({ fetchesOwnData: true, ...overrides }))).toBe('one-query-only')
    })
  })

  describe('a chart that reads one query only', () => {
    it.each([
      { mode: 'multi-query', overrides: { isMultiQuery: true } },
      { mode: 'funnel', overrides: { isFunnelMode: true } },
      { mode: 'flow', overrides: { isFlowMode: true } },
      { mode: 'retention', overrides: { isRetentionMode: true } }
    ])('shows the one-query view for a $mode portlet', ({ overrides }) => {
      expect(resolvePortletRenderKind(params({ oneQueryOnly: true, isLoading: true, ...overrides }))).toBe('one-query-only')
    })

    it('shows the loading view for a single query, like any chart that uses the portlet data', () => {
      expect(resolvePortletRenderKind(params({ oneQueryOnly: true, isLoading: true, resultSet: null }))).toBe('loading')
    })
  })
})
