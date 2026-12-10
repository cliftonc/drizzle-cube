/**
 * Tests for AnalyticsPortlet
 * Covers query execution, lazy loading, refresh mechanism, chart rendering, and error handling
 */

import React, { createRef } from 'react'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import AnalyticsPortlet from '../../src/client/components/AnalyticsPortlet'
import type { AnalyticsPortletProps, AnalyticsPortletRef, CubeResultSet, ChartAxisConfig } from '../../src/client/types'
import { DashboardUsageProvider } from '../../src/client/usage-events/DashboardUsageContext'

// Mock react-intersection-observer
let mockInView = true
vi.mock('react-intersection-observer', () => ({
  useInView: vi.fn(() => ({
    ref: vi.fn(),
    inView: mockInView
  }))
}))

// Mock @tanstack/react-query useQueryClient
const mockInvalidateQueries = vi.fn()
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: vi.fn(() => ({
    invalidateQueries: mockInvalidateQueries
  }))
}))

// Mock useCubeLoadQuery
let mockUseCubeLoadQueryResult = {
  resultSet: null as CubeResultSet | null,
  rawData: null as unknown[] | null,
  isLoading: false,
  isFetching: false,
  isDebouncing: false,
  error: null as Error | null,
  debouncedQuery: null,
  isValidQuery: false,
  refetch: vi.fn(),
  clearCache: vi.fn()
}
vi.mock('../../src/client/hooks/queries/useCubeLoadQuery', () => ({
  useCubeLoadQuery: vi.fn(() => mockUseCubeLoadQueryResult),
  createQueryKey: vi.fn((query) => ['cube', 'load', JSON.stringify(query)])
}))

// Mock useMultiCubeLoadQuery (used for multi-query portlets)
let mockUseMultiCubeLoadQueryResult = {
  data: null as unknown[] | null,
  queryResults: [] as any[],
  isLoading: false,
  isFetching: false,
  isDebouncing: false,
  errors: [] as (Error | null)[],
  isAnyLoading: false,
  areAllComplete: true,
  refetch: vi.fn()
}
vi.mock('../../src/client/hooks/queries/useMultiCubeLoadQuery', () => ({
  useMultiCubeLoadQuery: vi.fn(() => mockUseMultiCubeLoadQueryResult),
  createMultiQueryKey: vi.fn((config) => ['cube', 'multiLoad', JSON.stringify(config)])
}))

// Mock useFunnelQuery (used for funnel chart portlets)
let mockUseFunnelQueryResult = {
  result: null,
  stepResults: [],
  chartData: null,
  executedQueries: [],
  isExecuting: false,
  isDebouncing: false,
  status: 'idle' as const,
  currentStepIndex: null,
  error: null,
  execute: vi.fn(),
  reset: vi.fn()
}
vi.mock('../../src/client/hooks/queries/useFunnelQuery', () => ({
  useFunnelQuery: vi.fn(() => mockUseFunnelQueryResult)
}))

// Mock useFlowQuery (used for flow/sankey chart portlets)
let mockUseFlowQueryResult = {
  data: null,
  rawData: null,
  isLoading: false,
  isFetching: false,
  isDebouncing: false,
  isExecuting: false,
  error: null,
  refetch: vi.fn(),
  reset: vi.fn(),
  serverQuery: null
}
vi.mock('../../src/client/hooks/queries/useFlowQuery', () => ({
  useFlowQuery: vi.fn(() => mockUseFlowQueryResult)
}))

// Mock useRetentionQuery (used for retention chart portlets)
let mockUseRetentionQueryResult = {
  data: null,
  rawData: null,
  isLoading: false,
  isFetching: false,
  isDebouncing: false,
  error: null,
  refetch: vi.fn()
}
vi.mock('../../src/client/hooks/queries/useRetentionQuery', () => ({
  useRetentionQuery: vi.fn(() => mockUseRetentionQueryResult)
}))

// Mock useScrollContainer
vi.mock('../../src/client/providers/ScrollContainerContext', () => ({
  useScrollContainer: vi.fn(() => null)
}))

// The export that the mocked chart registers with onExportReady
const mockChartExport = vi.fn(async () => {})

// Mock ChartLoader (LazyChart renders the chart based on chartType)
vi.mock('../../src/client/charts/ChartLoader', () => ({
  LazyChart: ({ chartType, ...props }: any) => (
    <div
      data-testid={`${chartType}-chart`}
      data-config={JSON.stringify(props.chartConfig)}
      data-query={JSON.stringify(props.queryObject ?? null)}
      data-initial-view-state={JSON.stringify(props.initialViewState ?? null)}
      data-refresh-id={JSON.stringify(props.refreshId ?? null)}
      data-title={JSON.stringify(props.title ?? null)}
    >
      <button type="button" onClick={() => props.onViewStateChange?.({ page: 3 })}>
        Report page 3
      </button>
      <button type="button" onClick={() => props.onExportReady?.(mockChartExport)}>
        Register export
      </button>
      {props.onDataStateChange && (
        <button type="button" onClick={() => props.onDataStateChange({ state: 'usable' })}>
          Report loaded data
        </button>
      )}
    </div>
  ),
  isValidChartType: (chartType: string) => [
    'bar', 'line', 'area', 'pie', 'scatter', 'radar', 'radialBar', 'treemap',
    'bubble', 'table', 'activityGrid', 'kpiNumber', 'kpiDelta', 'kpiText', 'markdown', 'ownData'
  ].includes(chartType),
  preloadChart: vi.fn(),
  preloadCharts: vi.fn(),
  getAvailableChartTypes: vi.fn(() => [
    'bar', 'line', 'area', 'pie', 'scatter', 'radar', 'radialBar', 'treemap',
    'bubble', 'table', 'activityGrid', 'kpiNumber', 'kpiDelta', 'kpiText', 'markdown'
  ])
}))

// Mock lazyChartConfigRegistry
vi.mock('../../src/client/charts/lazyChartConfigRegistry', () => ({
  useChartConfig: vi.fn((chartType: string) => ({
    config: {
      skipQuery: chartType === 'markdown',
      fetchesOwnData: chartType === 'ownData',
      oneQueryOnly: chartType === 'oneQueryOnly',
      dropZones: [
        { key: 'yAxis', mandatory: true, label: 'Measures' }
      ]
    },
    loading: false,
    loaded: true
  })),
  getChartConfigAsync: vi.fn(),
  getChartConfigSync: vi.fn(),
  preloadChartConfig: vi.fn(),
  preloadChartConfigs: vi.fn(),
  loadAllChartConfigs: vi.fn()
}))

// Mock ChartErrorBoundary
vi.mock('../../src/client/components/ChartErrorBoundary', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div data-testid="error-boundary">{children}</div>
}))

// Mock LoadingIndicator
vi.mock('../../src/client/components/LoadingIndicator', () => ({
  default: () => <div data-testid="loading-indicator">Loading...</div>
}))

// Mock filterUtils
vi.mock('../../src/client/utils/filterUtils', () => ({
  getApplicableDashboardFilters: vi.fn((filters, _mapping) => filters || []),
  mergeDashboardAndPortletFilters: vi.fn((dashboardFilters, portletFilters) => [...(dashboardFilters || []), ...(portletFilters || [])]),
  applyUniversalTimeFilters: vi.fn((_dashboardFilters, _mapping, timeDimensions) => timeDimensions || []),
  getRegularDashboardFilters: vi.fn((filters) => filters?.filter((df: { isUniversalTime?: boolean }) => !df.isUniversalTime)),
  getTimeDimensionUniversalFilters: vi.fn(() => [])
}))

// Mock shared/utils (cleanQueryForServer)
vi.mock('../../src/client/shared/utils', () => ({
  cleanQueryForServer: vi.fn((query) => {
    // Remove empty arrays to match real behavior
    const cleaned: any = {}
    if (query.measures && query.measures.length > 0) cleaned.measures = query.measures
    if (query.dimensions && query.dimensions.length > 0) cleaned.dimensions = query.dimensions
    if (query.timeDimensions && query.timeDimensions.length > 0) cleaned.timeDimensions = query.timeDimensions
    if (query.filters && query.filters.length > 0) cleaned.filters = query.filters
    if (query.order) cleaned.order = query.order
    if (query.limit) cleaned.limit = query.limit
    return cleaned
  })
}))

// Mock useCubeMeta (needed for drill-down functionality)
vi.mock('../../src/client/providers/CubeMetaContext', () => ({
  useCubeMeta: vi.fn(() => ({
    meta: null,
    labelMap: {},
    metaLoading: false,
    metaError: null,
    getFieldLabel: (name: string) => name,
    refetchMeta: vi.fn()
  }))
}))

// Helper to create mock result set
function createMockResultSet(data: Record<string, unknown>[] = []): CubeResultSet {
  return {
    rawData: () => data,
    tablePivot: () => data,
    series: () => [],
    annotation: () => ({
      measures: {},
      dimensions: {},
      timeDimensions: {}
    })
  }
}

describe('AnalyticsPortlet', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInView = true
    mockUseCubeLoadQueryResult = {
      resultSet: null,
      rawData: null,
      isLoading: false,
      isFetching: false,
      isDebouncing: false,
      error: null,
      debouncedQuery: null,
      isValidQuery: false,
      refetch: vi.fn(),
      clearCache: vi.fn()
    }
    mockUseMultiCubeLoadQueryResult = {
      data: null,
      queryResults: [],
      isLoading: false,
      isFetching: false,
      isDebouncing: false,
      errors: [],
      isAnyLoading: false,
      areAllComplete: true,
      refetch: vi.fn()
    }
    mockUseFunnelQueryResult = {
      result: null,
      stepResults: [],
      chartData: null,
      executedQueries: [],
      isExecuting: false,
      isDebouncing: false,
      status: 'idle' as const,
      currentStepIndex: null,
      error: null,
      execute: vi.fn(),
      reset: vi.fn()
    }
  })

  describe('query execution', () => {
    it('should parse query JSON and pass to useCubeLoadQuery', async () => {
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      const mockQuery = { measures: ['Test.count'] }
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          query={JSON.stringify(mockQuery)}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(useCubeLoadQuery).toHaveBeenCalled()
      const call = (useCubeLoadQuery as any).mock.calls[0]
      expect(call[0]).toMatchObject({
        measures: ['Test.count']
      })
    })

    it('should handle invalid JSON gracefully', () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const { container } = render(
        <AnalyticsPortlet
          query="invalid-json"
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(consoleSpy).toHaveBeenCalled()
      expect(container.textContent).toContain('No data available')
      consoleSpy.mockRestore()
    })

    it('should pass query without refresh metadata', async () => {
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      const mockQuery = { measures: ['Test.count'] }
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          query={JSON.stringify(mockQuery)}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      const call = (useCubeLoadQuery as any).mock.calls[0]
      expect(call[0]).not.toHaveProperty('__refresh_counter')
    })
  })

  describe('lazy loading', () => {
    it('should not query when not in view and eagerLoad is false', async () => {
      mockInView = false
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')

      render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          eagerLoad={false}
        />
      )

      // The query is disabled, not skipped, so it keeps its key for refreshes
      // made before the first view
      const call = (useCubeLoadQuery as any).mock.calls[0]
      expect(call[1]).toMatchObject({ skip: false, enabled: false })
    })

    it('should query immediately when eagerLoad is true', async () => {
      mockInView = false // Not in view, but eagerLoad overrides
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          eagerLoad={true}
        />
      )

      const call = (useCubeLoadQuery as any).mock.calls[0]
      expect(call[1]).toMatchObject({ skip: false })
    })

    it('should query when in view', async () => {
      mockInView = true
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          eagerLoad={false}
        />
      )

      const call = (useCubeLoadQuery as any).mock.calls[0]
      expect(call[1]).toMatchObject({ skip: false })
    })
  })

  describe('refresh mechanism', () => {
    it('should expose refresh function through ref', async () => {
      const ref = createRef<AnalyticsPortletRef>()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          ref={ref}
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(ref.current).not.toBeNull()
      expect(typeof ref.current?.refresh).toBe('function')
    })

    it('should refetch through the query hook when refresh is called', async () => {
      const ref = createRef<AnalyticsPortletRef>()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          ref={ref}
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      act(() => {
        ref.current?.refresh()
      })

      // The hook owns its cache key: it invalidates and its queryFn refetches.
      // A plain refresh carries no max-age.
      await waitFor(() => {
        expect(mockUseCubeLoadQueryResult.refetch).toHaveBeenCalledWith(undefined)
      })
    })
  })

  describe('scrolled away', () => {
    it('with interval refresh, disables its queries while scrolled away and passes refreshes straight to them', async () => {
      const ref = createRef<AnalyticsPortletRef>()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      const mockedHook = vi.mocked(useCubeLoadQuery)
      // A fresh chartConfig each render gets past React.memo, standing in for
      // the observer's own state update
      const props = () => ({
        query: JSON.stringify({ measures: ['Test.count'] }),
        chartType: 'bar' as const,
        chartConfig: { yAxis: ['Test.count'] },
        hasIntervalRefresh: true
      })

      // Seen once: enabled, and the query is not skipped
      mockInView = true
      const { rerender } = render(<AnalyticsPortlet ref={ref} {...props()} />)
      expect(mockedHook.mock.lastCall?.[1]).toMatchObject({ skip: false, enabled: true })

      // Scrolled away: the query keeps its key and data, but is disabled
      mockInView = false
      rerender(<AnalyticsPortlet ref={ref} {...props()} />)
      expect(mockedHook.mock.lastCall?.[1]).toMatchObject({ skip: false, enabled: false })

      // A refresh goes straight to the hook, which holds it while disabled
      act(() => {
        ref.current?.refresh({ maxAgeSeconds: 30 })
      })
      expect(mockUseCubeLoadQueryResult.refetch).toHaveBeenCalledWith({ maxAgeSeconds: 30 })

      // Back in view: enabled again, and TanStack refetches if stale
      mockInView = true
      rerender(<AnalyticsPortlet ref={ref} {...props()} />)
      expect(mockedHook.mock.lastCall?.[1]).toMatchObject({ skip: false, enabled: true })
    })
  })

  describe('scrolled away without interval refresh', () => {
    it('keeps its queries enabled once loaded', async () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      const mockedHook = vi.mocked(useCubeLoadQuery)
      const props = () => ({
        query: JSON.stringify({ measures: ['Test.count'] }),
        chartType: 'bar' as const,
        chartConfig: { yAxis: ['Test.count'] }
      })

      mockInView = true
      const { rerender } = render(<AnalyticsPortlet {...props()} />)
      mockInView = false
      rerender(<AnalyticsPortlet {...props()} />)
      expect(mockedHook.mock.lastCall?.[1]).toMatchObject({ skip: false, enabled: true })

      mockInView = true
      rerender(<AnalyticsPortlet {...props()} />)
      expect(mockedHook.mock.lastCall?.[1]).toMatchObject({ skip: false, enabled: true })
    })

    it('stops observing once seen, unless it has interval refresh', async () => {
      const { useInView } = await import('react-intersection-observer')
      const mockedUseInView = vi.mocked(useInView)
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])
      const props = {
        query: JSON.stringify({ measures: ['Test.count'] }),
        chartType: 'bar' as const,
        chartConfig: { yAxis: ['Test.count'] }
      }

      const { unmount } = render(<AnalyticsPortlet {...props} />)
      expect(mockedUseInView.mock.lastCall?.[0]).toMatchObject({ triggerOnce: true })
      unmount()

      render(<AnalyticsPortlet {...props} hasIntervalRefresh />)
      expect(mockedUseInView.mock.lastCall?.[0]).toMatchObject({ triggerOnce: false })
    })
  })

  describe('chart rendering', () => {
    it('should render bar chart when chartType is bar', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(getByTestId('bar-chart')).toBeInTheDocument()
    })

    it('should render line chart when chartType is line', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="line"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(getByTestId('line-chart')).toBeInTheDocument()
    })

    it('should render pie chart when chartType is pie', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="pie"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(getByTestId('pie-chart')).toBeInTheDocument()
    })

    it('should render data table when chartType is table', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="table"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(getByTestId('table-chart')).toBeInTheDocument()
    })

    it('should pass chartConfig to chart component', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])
      const chartConfig = { yAxis: ['Test.count'], xAxis: ['Test.name'] }

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={chartConfig}
        />
      )

      const barChart = getByTestId('bar-chart')
      expect(barChart.getAttribute('data-config')).toBe(JSON.stringify(chartConfig))
    })

    it('should pass the single query to the chart', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'], dimensions: ['Test.name'] })}
          chartType="table"
          chartConfig={{}}
        />
      )

      expect(JSON.parse(getByTestId('table-chart').getAttribute('data-query') ?? 'null')).toEqual({
        measures: ['Test.count'],
        dimensions: ['Test.name'],
        filters: [],
        timeDimensions: []
      })
    })

    it('should pass a multi-query chart the first query with the measures of every query', () => {
      mockUseMultiCubeLoadQueryResult.data = [
        { 'Test.name': 'A', 'Test.count': 10, __queryIndex: 0, __queryLabel: 'Query 1' },
        { 'Test.name': 'A', 'Other.total': 5, __queryIndex: 1, __queryLabel: 'Query 2' }
      ]

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({
            queries: [
              { measures: ['Test.count'], dimensions: ['Test.name'] },
              { measures: ['Other.total'], dimensions: ['Test.name'] }
            ],
            mergeStrategy: 'concat'
          })}
          chartType="table"
          chartConfig={{}}
        />
      )

      expect(JSON.parse(getByTestId('table-chart').getAttribute('data-query') ?? 'null')).toEqual({
        measures: ['Test.count', 'Other.total'],
        dimensions: ['Test.name'],
        filters: [],
        timeDimensions: []
      })
    })

    it('should show unsupported chart type message for unknown types', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      const { container } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType={'unknown' as any}
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(container.textContent).toContain('Unsupported chart type')
    })
  })

  describe('loading state', () => {
    it('should show loading indicator while loading', () => {
      mockUseCubeLoadQueryResult.isLoading = true

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(getByTestId('loading-indicator')).toBeInTheDocument()
    })

    it('should show custom loading component if provided', () => {
      mockUseCubeLoadQueryResult.isLoading = true
      const customLoader = <div data-testid="custom-loader">Custom Loading...</div>

      const { getByTestId } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          loadingComponent={customLoader}
        />
      )

      expect(getByTestId('custom-loader')).toBeInTheDocument()
    })
  })

  describe('error state', () => {
    it('should show error message when query fails', () => {
      mockUseCubeLoadQueryResult.error = new Error('Query failed')

      const { container } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      expect(container.textContent).toContain('Query Error')
      expect(container.textContent).toContain('Query failed')
    })

    it('should show retry button on error', () => {
      mockUseCubeLoadQueryResult.error = new Error('Query failed')

      const { container } = render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
        />
      )

      const retryButton = container.querySelector('button')
      expect(retryButton).toBeInTheDocument()
      expect(retryButton?.textContent).toBe('Retry')
    })
  })

  describe('configuration required state', () => {
    it('does not report a result while the mandatory chart configuration is missing', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([])
      const addUsableResult = vi.fn(() => () => {})

      const { container } = render(
        <DashboardUsageProvider value={{ addUsableResult, emit: vi.fn(), bind: () => vi.fn() }}>
          <AnalyticsPortlet
            query={JSON.stringify({ measures: ['Test.count'] })}
            chartType="bar"
            chartConfig={undefined}
            eagerLoad
          />
        </DashboardUsageProvider>
      )

      expect(container.textContent).toContain('Configuration Required')
      expect(addUsableResult).not.toHaveBeenCalled()
    })
  })

  describe('skip query charts', () => {
    // `skipQuery` means the chart does not *require* a query, not that it can
    // never have one. Markdown is the only type that sets it, and a markdown
    // portlet with a query renders its content as a data template.
    it('should not execute query for a markdown portlet with no query', async () => {
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')

      render(
        <AnalyticsPortlet
          query={JSON.stringify({})}
          chartType="markdown"
          chartConfig={{ content: 'Hello World' } as ChartAxisConfig}
        />
      )

      const call = (useCubeLoadQuery as any).mock.calls[0]
      expect(call[1]).toMatchObject({ skip: true })
    })

    it('should execute query for a markdown portlet that has one', async () => {
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')

      render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="markdown"
          chartConfig={{ content: 'Hello World' } as ChartAxisConfig}
          eagerLoad
        />
      )

      const call = (useCubeLoadQuery as any).mock.calls[0]
      expect(call[1]).toMatchObject({ skip: false })
    })
  })

  describe('debug data callback', () => {
    it('should call onDebugDataReady when result is available', async () => {
      const onDebugDataReady = vi.fn()
      const chartConfig = { yAxis: ['Test.count'] }
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={chartConfig}
          onDebugDataReady={onDebugDataReady}
        />
      )

      await waitFor(() => {
        expect(onDebugDataReady).toHaveBeenCalledWith({
          chartConfig,
          displayConfig: {},
          queryObject: expect.objectContaining({ measures: ['Test.count'] }),
          data: [{ 'Test.count': 10 }],
          chartType: 'bar'
        })
      })
    })
  })

  describe('debug data callback that arrives after the data', () => {
    it('should call onDebugDataReady when the host passes it after the result arrived', async () => {
      const onDebugDataReady = vi.fn()
      const chartConfig = { yAxis: ['Test.count'] }
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])
      const props = {
        query: JSON.stringify({ measures: ['Test.count'] }),
        chartType: 'bar' as const,
        chartConfig
      }
      const { rerender } = render(<AnalyticsPortlet {...props} />)

      rerender(<AnalyticsPortlet {...props} onDebugDataReady={onDebugDataReady} />)

      await waitFor(() => {
        expect(onDebugDataReady).toHaveBeenCalledTimes(1)
      })
    })
  })

  describe('charts that load their own data', () => {
    const ownDataQuery = { measures: ['Test.count'], dimensions: ['Test.name'] }
    const renderOwnData = (props: Partial<AnalyticsPortletProps> = {}) => {
      const ref = createRef<AnalyticsPortletRef>()
      const result = render(
        <AnalyticsPortlet
          ref={ref}
          query={JSON.stringify(ownDataQuery)}
          chartType="ownData"
          chartConfig={{ yAxis: ['Test.count'] }}
          eagerLoad
          {...props}
        />
      )
      return { ref, ...result }
    }

    it('waits for a remounted chart to report even when its query stays the same', async () => {
      const addUsableResult = vi.fn(() => () => {})
      const usage = { addUsableResult, emit: vi.fn(), bind: () => vi.fn() }
      const card = (configured: boolean) => (
        <DashboardUsageProvider value={usage}>
          <AnalyticsPortlet
            query={JSON.stringify(ownDataQuery)}
            chartType="ownData"
            chartConfig={configured ? { yAxis: ['Test.count'] } : undefined}
            eagerLoad
          />
        </DashboardUsageProvider>
      )
      const { getByRole, queryByRole, rerender } = render(card(true))
      await userEvent.click(getByRole('button', { name: 'Report loaded data' }))
      expect(addUsableResult).toHaveBeenCalledTimes(1)

      rerender(card(false))
      expect(queryByRole('button', { name: 'Report loaded data' })).not.toBeInTheDocument()
      rerender(card(true))
      expect(addUsableResult).toHaveBeenCalledTimes(1)

      await userEvent.click(getByRole('button', { name: 'Report loaded data' }))
      expect(addUsableResult).toHaveBeenCalledTimes(2)
    })

    it('waits for the chart to report again when dashboard filters change its effective query', async () => {
      const removeUsableResult = vi.fn()
      const addUsableResult = vi.fn(() => removeUsableResult)
      const usage = { addUsableResult, emit: vi.fn(), bind: () => vi.fn() }
      const card = (status: string) => (
        <DashboardUsageProvider value={usage}>
          <AnalyticsPortlet
            query={JSON.stringify(ownDataQuery)}
            chartType="ownData"
            chartConfig={{ yAxis: ['Test.count'] }}
            dashboardFilters={[{
              id: 'status',
              label: 'Status',
              filter: { member: 'Test.status', operator: 'equals', values: [status] }
            }]}
            eagerLoad
          />
        </DashboardUsageProvider>
      )
      const { getByRole, rerender } = render(card('active'))
      await userEvent.click(getByRole('button', { name: 'Report loaded data' }))
      expect(addUsableResult).toHaveBeenCalledOnce()

      rerender(card('active'))
      expect(removeUsableResult).not.toHaveBeenCalled()
      rerender(card('inactive'))
      expect(removeUsableResult).toHaveBeenCalledOnce()
      expect(addUsableResult).toHaveBeenCalledOnce()

      await userEvent.click(getByRole('button', { name: 'Report loaded data' }))
      expect(addUsableResult).toHaveBeenCalledTimes(2)
    })

    it('should skip the Cube query and pass the chart the query that a portlet chart gets', async () => {
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      const dashboardFilters = [{
        id: 'status',
        label: 'Status',
        filter: { member: 'Test.status', operator: 'equals' as const, values: ['active'] }
      }]
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])
      const barChart = render(
        <AnalyticsPortlet
          query={JSON.stringify(ownDataQuery)}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          dashboardFilters={dashboardFilters}
          eagerLoad
        />
      )
      const portletQuery = barChart.getByTestId('bar-chart').getAttribute('data-query')
      barChart.unmount()
      expect(portletQuery).toContain('Test.status')

      const { getByTestId } = renderOwnData({ dashboardFilters })

      expect((useCubeLoadQuery as any).mock.calls.at(-1)[1]).toMatchObject({ skip: true })
      expect(getByTestId('ownData-chart').getAttribute('data-query')).toBe(portletQuery)
    })

    it('should render the chart and not the loading view while the Cube hook loads', () => {
      mockUseCubeLoadQueryResult.isLoading = true

      const { getByTestId, queryByTestId } = renderOwnData()

      expect(getByTestId('ownData-chart')).toBeInTheDocument()
      expect(queryByTestId('loading-indicator')).not.toBeInTheDocument()
    })

    it('should send a new refreshId on each refresh and not refetch the Cube query', () => {
      const { ref, getByTestId } = renderOwnData()
      const refreshId = () => JSON.parse(getByTestId('ownData-chart').getAttribute('data-refresh-id') ?? 'null')
      expect(refreshId()).toBeNull()

      act(() => {
        ref.current?.refresh()
      })
      const first = refreshId()
      act(() => {
        ref.current?.refresh({ bustCache: true })
      })
      const second = refreshId()

      expect(typeof first).toBe('string')
      expect(typeof second).toBe('string')
      expect(second).not.toBe(first)
      expect(mockUseCubeLoadQueryResult.refetch).not.toHaveBeenCalled()
    })

    it('should not report debug data', async () => {
      const onDebugDataReady = vi.fn()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      renderOwnData({ onDebugDataReady })

      await act(async () => {})
      expect(onDebugDataReady).not.toHaveBeenCalled()
    })

    it('should show the one-query message in place of the chart for a multi-query portlet', () => {
      const { queryByTestId, getByText } = renderOwnData({
        query: JSON.stringify({
          queries: [ownDataQuery, { measures: ['Other.total'] }],
          mergeStrategy: 'concat'
        })
      })

      expect(queryByTestId('ownData-chart')).not.toBeInTheDocument()
      expect(getByText('This chart type shows one query only')).toBeInTheDocument()
    })
  })

  describe('charts that read one query only', () => {
    it('does not report results from multiple queries it cannot show', () => {
      mockUseMultiCubeLoadQueryResult.data = []
      const addUsableResult = vi.fn(() => () => {})

      const { queryByTestId, getByText } = render(
        <DashboardUsageProvider value={{ addUsableResult, emit: vi.fn(), bind: () => vi.fn() }}>
          <AnalyticsPortlet
            query={JSON.stringify({
              queries: [{ measures: ['Test.count'] }, { measures: ['Other.total'] }],
              mergeStrategy: 'concat'
            })}
            chartType="oneQueryOnly"
            chartConfig={{ yAxis: ['Test.count'] }}
            eagerLoad
          />
        </DashboardUsageProvider>
      )

      expect(queryByTestId('oneQueryOnly-chart')).not.toBeInTheDocument()
      expect(getByText('This chart type shows one query only')).toBeInTheDocument()
      expect(addUsableResult).not.toHaveBeenCalled()
    })
  })

  describe('freshness callback', () => {
    it('reports once when the host passes an inline callback that sets state', async () => {
      const report = vi.fn()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      function Host() {
        const [, setFreshness] = React.useState<unknown>(null)
        return (
          <AnalyticsPortlet
            query={JSON.stringify({ measures: ['Test.count'] })}
            chartType="bar"
            chartConfig={{ yAxis: ['Test.count'] }}
            onFreshnessChange={(freshness) => {
              report(freshness)
              setFreshness(freshness)
            }}
          />
        )
      }

      render(<Host />)

      await waitFor(() => expect(report).toHaveBeenCalledWith({ computedAt: undefined, isFetching: false }))
      expect(report).toHaveBeenCalledTimes(1)
    })
  })

  describe('chart export', () => {
    it('should pass onExportReady to the chart', async () => {
      const user = userEvent.setup()
      const onExportReady = vi.fn()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          onExportReady={onExportReady}
        />
      )
      await user.click(screen.getByRole('button', { name: 'Register export' }))

      expect(onExportReady).toHaveBeenCalledTimes(1)
      expect(onExportReady).toHaveBeenCalledWith(mockChartExport)
    })

    it('should pass the portlet title to the chart', () => {
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      render(
        <AnalyticsPortlet
          query={JSON.stringify({ measures: ['Test.count'] })}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          title="Sales by region"
        />
      )

      expect(screen.getByTestId('bar-chart')).toHaveAttribute('data-title', JSON.stringify('Sales by region'))
    })
  })

  describe('view state', () => {
    const barQuery = JSON.stringify({ measures: ['Test.count'], dimensions: ['Test.category'] })

    function renderBar(ref: React.RefObject<AnalyticsPortletRef | null>, initialViewState?: unknown) {
      return render(
        <AnalyticsPortlet
          ref={ref}
          query={barQuery}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          initialViewState={initialViewState as AnalyticsPortletProps['initialViewState']}
        />
      )
    }

    it('returns an empty view state for a chart at the root level that reported nothing', () => {
      const ref = createRef<AnalyticsPortletRef>()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      renderBar(ref)

      expect(ref.current?.getViewState()).toEqual({})
    })

    it('passes initialViewState.chart to the chart and returns what the chart reports', async () => {
      const user = userEvent.setup()
      const ref = createRef<AnalyticsPortletRef>()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      renderBar(ref, { chart: { page: 1 } })

      expect(screen.getByTestId('bar-chart')).toHaveAttribute('data-initial-view-state', JSON.stringify({ page: 1 }))
      expect(ref.current?.getViewState()).toEqual({ chart: { page: 1 } })

      await user.click(screen.getByRole('button', { name: 'Report page 3' }))

      expect(ref.current?.getViewState()).toEqual({ chart: { page: 3 } })
    })

    it('keeps the chart and its reported view state during a cached refetch', async () => {
      const user = userEvent.setup()
      const ref = createRef<AnalyticsPortletRef>()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])
      const { rerender } = renderBar(ref, { chart: { page: 1 } })
      await user.click(screen.getByRole('button', { name: 'Report page 3' }))

      mockUseCubeLoadQueryResult = { ...mockUseCubeLoadQueryResult, isFetching: true }
      rerender(
        <AnalyticsPortlet
          ref={ref}
          query={barQuery}
          chartType="bar"
          chartConfig={{ yAxis: ['Test.count'] }}
          initialViewState={{ chart: { page: 1 } }}
        />
      )

      expect(screen.getByTestId('bar-chart')).toBeInTheDocument()
      expect(ref.current?.getViewState()).toEqual({ chart: { page: 3 } })
    })

    it('starts at the drill level of initialViewState.drill when it comes from the same base query', async () => {
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])
      const { unmount } = renderBar(createRef<AnalyticsPortletRef>())
      const baseQuery = (useCubeLoadQuery as any).mock.calls[0][0]
      unmount()
      vi.mocked(useCubeLoadQuery).mockClear()
      const drilledQuery = { ...baseQuery, dimensions: ['Test.subcategory'] }
      const drill = {
        version: 1,
        baseQuery: JSON.stringify(baseQuery),
        drilledQuery,
        drillPath: [{ id: 'level-1', label: 'Hardware', query: drilledQuery, dimension: 'Test.subcategory' }],
        originalGranularity: null,
        originalChartConfig: null,
        currentChartConfig: null,
        originalQuery: baseQuery
      }
      const ref = createRef<AnalyticsPortletRef>()

      renderBar(ref, { drill })

      expect((useCubeLoadQuery as any).mock.calls[0][0]).toEqual(drilledQuery)
      expect(ref.current?.getViewState()).toEqual({ drill })
    })

    it('starts at the root level when initialViewState.drill has an unknown shape', async () => {
      const { useCubeLoadQuery } = await import('../../src/client/hooks/queries/useCubeLoadQuery')
      const ref = createRef<AnalyticsPortletRef>()
      mockUseCubeLoadQueryResult.resultSet = createMockResultSet([{ 'Test.count': 10 }])

      renderBar(ref, { drill: { level: 'subcategory' } })

      expect((useCubeLoadQuery as any).mock.calls[0][0]).toMatchObject({ dimensions: ['Test.category'] })
      expect(ref.current?.getViewState()).toEqual({})
    })
  })
})
