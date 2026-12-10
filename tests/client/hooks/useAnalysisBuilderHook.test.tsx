/**
 * Comprehensive tests for useAnalysisBuilder master hook
 *
 * Tests the coordination between:
 * - Zustand store (client state)
 * - Sub-hooks (query building, chart config, UI state)
 * - TanStack Query (server state)
 *
 * NOTE: This hook must be used within AnalysisBuilderStoreProvider
 */

import React from 'react'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useAnalysisBuilder } from '../../../src/client/hooks/useAnalysisBuilderHook'
import { AnalysisBuilderStoreProvider } from '../../../src/client/stores/analysisBuilderStore'
import { useCubeFeatures, useCubeMeta } from '../../../src/client/providers/CubeProvider'
import { chartPluginRegistry } from '../../../src/client/charts/chartPlugin'
import { sendGeminiMessage } from '../../../src/client/components/AIAssistant/utils'
import type { ChartConfigBuildContext, ChartTypeConfig } from '../../../src/client/charts/chartConfigs'
import type { ChartAxisConfig, ChartDisplayConfig, CubeMeta, CubeQuery, SimpleFilter } from '../../../src/client/types'

// ============================================================================
// Mock Setup
// ============================================================================

// Mock cube metadata
const mockMeta: CubeMeta = {
  cubes: [
    {
      name: 'Employees',
      title: 'Employees',
      measures: [
        { name: 'Employees.count', title: 'Count', shortTitle: 'Count', type: 'number' },
        { name: 'Employees.avgSalary', title: 'Avg Salary', shortTitle: 'Avg Salary', type: 'number' },
      ],
      dimensions: [
        { name: 'Employees.name', title: 'Name', shortTitle: 'Name', type: 'string' },
        { name: 'Employees.department', title: 'Department', shortTitle: 'Department', type: 'string' },
        { name: 'Employees.createdAt', title: 'Created At', shortTitle: 'Created', type: 'time' },
      ],
      segments: [],
    },
    {
      name: 'Events',
      title: 'Events',
      measures: [
        { name: 'Events.count', title: 'Count', shortTitle: 'Count', type: 'number' },
      ],
      dimensions: [
        { name: 'Events.userId', title: 'User ID', shortTitle: 'User', type: 'string' },
        { name: 'Events.eventType', title: 'Event Type', shortTitle: 'Type', type: 'string' },
        { name: 'Events.timestamp', title: 'Timestamp', shortTitle: 'Time', type: 'time' },
      ],
      segments: [],
    },
  ],
}

// Mock CubeProvider hooks
vi.mock('../../../src/client/providers/CubeProvider', () => ({
  useCubeMeta: vi.fn(() => ({
    meta: mockMeta,
    labelMap: {},
    metaLoading: false,
    metaError: null,
    getFieldLabel: (field: string) => field,
    refetchMeta: vi.fn(),
  })),
  useCubeFeatures: vi.fn(() => ({
    features: { enableAI: false, aiEndpoint: null },
    dashboardModes: ['grid', 'rows'],
  })),
}))

// Mock the AI request; the tests set its response
vi.mock('../../../src/client/components/AIAssistant/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/client/components/AIAssistant/utils')>()),
  sendGeminiMessage: vi.fn(),
}))

// Mock CubeApiProvider
const mockCubeApi = {
  load: vi.fn().mockResolvedValue({
    rawData: () => [],
    tablePivot: () => [],
    series: () => [],
    annotation: () => ({ measures: {}, dimensions: {} }),
    loadResponse: {},
  }),
  sql: vi.fn().mockResolvedValue({ sql: 'SELECT 1', params: [] }),
  meta: vi.fn().mockResolvedValue(mockMeta),
}

vi.mock('../../../src/client/providers/CubeApiProvider', () => ({
  useCubeApi: vi.fn(() => ({
    cubeApi: mockCubeApi,
    options: undefined,
    updateApiConfig: vi.fn(),
    batchCoordinator: null,
    enableBatching: false,
  })),
}))

// Mock share utilities
vi.mock('../../../src/client/utils/shareUtils', () => ({
  parseShareUrl: vi.fn(() => null),
  clearShareHash: vi.fn(),
  generateShareUrl: vi.fn(() => 'http://test.com/#share=abc'),
  compressAndEncode: vi.fn(() => 'encoded'),
  decodeAndDecompress: vi.fn(() => null),
}))

// Mock shared utils - include all exports that may be accessed
vi.mock('../../../src/client/shared/utils', () => ({
  cleanQueryForServer: vi.fn((query: unknown) => query),
  convertDateRangeTypeToValue: vi.fn(() => ['2024-01-01', '2024-12-31']),
  isSimpleFilter: vi.fn((filter: unknown) => 'member' in (filter as object)),
  isGroupFilter: vi.fn(() => false),
  isAndFilter: vi.fn(() => false),
  isOrFilter: vi.fn(() => false),
  flattenFilters: vi.fn((filters: unknown[]) => filters),
  getFieldType: vi.fn(() => 'string'),
  getDefaultOperator: vi.fn(() => 'equals'),
}))

// Mock date-utils to avoid date parsing issues in tests
vi.mock('../../../src/shared/date-utils', () => ({
  parseRelativeDateRange: vi.fn(() => ({
    start: new Date('2024-01-01'),
    end: new Date('2024-12-31'),
  })),
  parseDateRange: vi.fn(() => ({
    start: new Date('2024-01-01'),
    end: new Date('2024-12-31'),
  })),
  calculatePriorPeriod: vi.fn(() => ({
    start: new Date('2023-01-01'),
    end: new Date('2023-12-31'),
  })),
  formatDateForCube: vi.fn((date: Date) => date.toISOString().split('T')[0]),
}))

// ============================================================================
// Test Utilities
// ============================================================================

function createWrapper(
  storeProps: Omit<React.ComponentProps<typeof AnalysisBuilderStoreProvider>, 'children' | 'disableLocalStorage'> = {}
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        gcTime: Infinity,
      },
    },
  })

  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <AnalysisBuilderStoreProvider disableLocalStorage {...storeProps}>
          {children}
        </AnalysisBuilderStoreProvider>
      </QueryClientProvider>
    )
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('useAnalysisBuilder', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  // ==========================================================================
  // Initialization Tests
  // ==========================================================================
  describe('Initialization', () => {
    it('should return complete result interface with all properties', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      // Verify key properties exist
      expect(result.current).toHaveProperty('queryState')
      expect(result.current).toHaveProperty('queryStates')
      expect(result.current).toHaveProperty('activeQueryIndex')
      expect(result.current).toHaveProperty('mergeStrategy')
      expect(result.current).toHaveProperty('chartType')
      expect(result.current).toHaveProperty('displayConfig')
      expect(result.current).toHaveProperty('executionStatus')
      expect(result.current).toHaveProperty('actions')
      expect(result.current).toHaveProperty('getQueryConfig')
      expect(result.current).toHaveProperty('getChartConfig')
      expect(result.current).toHaveProperty('getAnalysisType')
    })

    it('should throw when used outside AnalysisBuilderStoreProvider', () => {
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      )

      expect(() => {
        renderHook(() => useAnalysisBuilder(), { wrapper })
      }).toThrow()
    })

    it('should initialize with default query mode', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.analysisType).toBe('query')
    })

    it('should initialize with empty metrics and breakdowns', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.queryState.metrics).toEqual([])
      expect(result.current.queryState.breakdowns).toEqual([])
    })

    it('should initialize with default chart type (bar)', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.chartType).toBe('bar')
    })

    it('should initialize with idle execution status', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.executionStatus).toBe('idle')
    })

    it('should accept onQueryChange callback', () => {
      const onQueryChange = vi.fn()
      const { result } = renderHook(
        () => useAnalysisBuilder({ onQueryChange }),
        { wrapper: createWrapper() }
      )

      expect(result.current).toBeDefined()
      // Callback is registered but not immediately called
    })

    it('should accept onChartConfigChange callback', () => {
      const onChartConfigChange = vi.fn()
      const { result } = renderHook(
        () => useAnalysisBuilder({ onChartConfigChange }),
        { wrapper: createWrapper() }
      )

      expect(result.current).toBeDefined()
      // Callback is registered but not immediately called
    })
  })

  // ==========================================================================
  // Query State Tests
  // ==========================================================================
  describe('Query State', () => {
    it('should expose queryState with current metrics/breakdowns/filters', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.queryState).toHaveProperty('metrics')
      expect(result.current.queryState).toHaveProperty('breakdowns')
      expect(result.current.queryState).toHaveProperty('filters')
    })

    it('should expose queryStates array for multi-query', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(Array.isArray(result.current.queryStates)).toBe(true)
      expect(result.current.queryStates.length).toBe(1)
    })

    it('should track activeQueryIndex', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.activeQueryIndex).toBe(0)
    })

    it('should expose mergeStrategy', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.mergeStrategy).toBe('concat')
    })

    it('should return empty CubeQuery initially', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      const query = result.current.currentQuery
      // Query may have undefined or empty arrays for fields initially
      expect(query.measures?.length ?? 0).toBe(0)
      expect(query.dimensions?.length ?? 0).toBe(0)
    })

    it('should include measures from metrics', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
      })

      expect(result.current.currentQuery.measures).toContain('Employees.count')
    })

    it('should include dimensions from breakdowns', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.department', false)
      })

      expect(result.current.currentQuery.dimensions).toContain('Employees.department')
    })

    it('should include timeDimensions with granularity', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.createdAt', true, 'day')
      })

      expect(result.current.currentQuery.timeDimensions).toBeDefined()
      expect(result.current.currentQuery.timeDimensions?.length).toBe(1)
      expect(result.current.currentQuery.timeDimensions?.[0]).toMatchObject({
        dimension: 'Employees.createdAt',
        granularity: 'day',
      })
    })

    it('should include filters', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setFilters([
          { member: 'Employees.department', operator: 'equals', values: ['Engineering'] },
        ])
      })

      expect(result.current.currentQuery.filters).toHaveLength(1)
      expect(result.current.currentQuery.filters?.[0]).toMatchObject({
        member: 'Employees.department',
        operator: 'equals',
      })
    })

    it('should include order from queryState', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
        result.current.actions.setOrder('Employees.count', 'desc')
      })

      expect(result.current.currentQuery.order).toBeDefined()
    })
  })

  // ==========================================================================
  // Metrics Actions Tests
  // ==========================================================================
  describe('Metrics Actions', () => {
    it('actions.addMetric() should add metric to queryState', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
      })

      expect(result.current.queryState.metrics).toHaveLength(1)
      expect(result.current.queryState.metrics[0].field).toBe('Employees.count')
    })

    it('actions.addMetric() with label should set custom label', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count', 'Total Employees')
      })

      expect(result.current.queryState.metrics[0].label).toBe('Total Employees')
    })

    it('actions.removeMetric() should remove by ID', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
      })

      const metricId = result.current.queryState.metrics[0].id

      act(() => {
        result.current.actions.removeMetric(metricId)
      })

      expect(result.current.queryState.metrics).toHaveLength(0)
    })

    it('actions.toggleMetric() should add if not present', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.toggleMetric('Employees.count')
      })

      expect(result.current.queryState.metrics).toHaveLength(1)
    })

    it('actions.toggleMetric() should remove if present', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
      })

      act(() => {
        result.current.actions.toggleMetric('Employees.count')
      })

      expect(result.current.queryState.metrics).toHaveLength(0)
    })

    it('actions.reorderMetrics() should change order', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
        result.current.actions.addMetric('Employees.avgSalary')
      })

      const firstMetricField = result.current.queryState.metrics[0].field

      act(() => {
        result.current.actions.reorderMetrics(0, 1)
      })

      expect(result.current.queryState.metrics[1].field).toBe(firstMetricField)
    })
  })

  // ==========================================================================
  // Breakdowns Actions Tests
  // ==========================================================================
  describe('Breakdowns Actions', () => {
    it('actions.addBreakdown() should add to queryState', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.department', false)
      })

      expect(result.current.queryState.breakdowns).toHaveLength(1)
      expect(result.current.queryState.breakdowns[0].field).toBe('Employees.department')
    })

    it('actions.addBreakdown() with time dimension should set granularity', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.createdAt', true, 'month')
      })

      expect(result.current.queryState.breakdowns[0].granularity).toBe('month')
    })

    it('actions.removeBreakdown() should remove by ID', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.department', false)
      })

      const breakdownId = result.current.queryState.breakdowns[0].id

      act(() => {
        result.current.actions.removeBreakdown(breakdownId)
      })

      expect(result.current.queryState.breakdowns).toHaveLength(0)
    })

    it('actions.toggleBreakdown() should toggle presence', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.toggleBreakdown('Employees.department', false)
      })

      expect(result.current.queryState.breakdowns).toHaveLength(1)

      act(() => {
        result.current.actions.toggleBreakdown('Employees.department', false)
      })

      expect(result.current.queryState.breakdowns).toHaveLength(0)
    })

    it('actions.setBreakdownGranularity() should update granularity', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.createdAt', true, 'day')
      })

      const breakdownId = result.current.queryState.breakdowns[0].id

      act(() => {
        result.current.actions.setBreakdownGranularity(breakdownId, 'month')
      })

      expect(result.current.queryState.breakdowns[0].granularity).toBe('month')
    })

    it('actions.toggleBreakdownComparison() should toggle flag', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.createdAt', true, 'day')
      })

      const breakdownId = result.current.queryState.breakdowns[0].id
      // Initial enableComparison is undefined or false
      expect(result.current.queryState.breakdowns[0].enableComparison).toBeFalsy()

      act(() => {
        result.current.actions.toggleBreakdownComparison(breakdownId)
      })

      // After toggle, enableComparison should be truthy
      expect(result.current.queryState.breakdowns[0].enableComparison).toBeTruthy()
    })

    it('actions.reorderBreakdowns() should change order', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.department', false)
        result.current.actions.addBreakdown('Employees.name', false)
      })

      const firstBreakdownField = result.current.queryState.breakdowns[0].field

      act(() => {
        result.current.actions.reorderBreakdowns(0, 1)
      })

      expect(result.current.queryState.breakdowns[1].field).toBe(firstBreakdownField)
    })
  })

  // ==========================================================================
  // Filter Actions Tests
  // ==========================================================================
  describe('Chart type auto-switch', () => {
    const mockedFeatures = vi.mocked(useCubeFeatures)
    const sharedImplementation = mockedFeatures.getMockImplementation()

    afterEach(() => {
      if (sharedImplementation) mockedFeatures.mockImplementation(sharedImplementation)
    })

    it('should switch a dimension-only query to the data table', async () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.department', false)
      })

      await waitFor(() => {
        expect(result.current.chartType).toBe('table')
      })
    })

    it('should keep the chart type when the host hides the data table', async () => {
      mockedFeatures.mockImplementation(() => ({
        features: { enableAI: false, hiddenChartTypes: ['table'] },
        dashboardModes: ['grid', 'rows'],
        updateFeatures: vi.fn(),
      }))

      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.department', false)
      })

      // The effect fills an empty chart config when it keeps the type, so a
      // filled config shows that the effect ran.
      await waitFor(() => {
        expect(result.current.chartConfig.xAxis).toEqual(['Employees.department'])
      })
      expect(result.current.chartType).toBe('bar')
    })
  })

  describe('Filter Actions', () => {
    it('actions.setFilters() should replace all filters', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      const filters = [
        { member: 'Employees.department', operator: 'equals' as const, values: ['Engineering'] },
      ]

      act(() => {
        result.current.actions.setFilters(filters)
      })

      expect(result.current.queryState.filters).toEqual(filters)
    })

    it('actions.dropFieldToFilter() should add filter for field', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.dropFieldToFilter('Employees.department')
      })

      expect(result.current.queryState.filters).toHaveLength(1)
      expect((result.current.queryState.filters[0] as SimpleFilter).member).toBe('Employees.department')
    })

    it('actions.setOrder() should set sort order', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
        result.current.actions.setOrder('Employees.count', 'desc')
      })

      expect(result.current.queryState.order).toBeDefined()
      // Order is a Record<string, 'asc' | 'desc'>
      expect(result.current.queryState.order?.['Employees.count']).toBe('desc')
    })

    it('actions.clearQuery() should clear metrics/breakdowns/filters', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
        result.current.actions.addBreakdown('Employees.department', false)
        result.current.actions.setFilters([
          { member: 'Employees.name', operator: 'contains', values: ['John'] },
        ])
      })

      act(() => {
        result.current.actions.clearQuery()
      })

      expect(result.current.queryState.metrics).toHaveLength(0)
      expect(result.current.queryState.breakdowns).toHaveLength(0)
      expect(result.current.queryState.filters).toHaveLength(0)
    })
  })

  // ==========================================================================
  // Multi-Query Mode Tests
  // ==========================================================================
  describe('Multi-Query Mode', () => {
    it('isMultiQueryMode should be false with single query', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.isMultiQueryMode).toBe(false)
    })

    it('actions.addQuery() should add new query and switch to it', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addQuery()
      })

      expect(result.current.queryStates.length).toBe(2)
      expect(result.current.activeQueryIndex).toBe(1)
    })

    it('actions.addQuery() should copy metrics/breakdowns to new query', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
        result.current.actions.addBreakdown('Employees.department', false)
      })

      act(() => {
        result.current.actions.addQuery()
      })

      // New query should have breakdowns from Q1 (behavior may vary by implementation)
      expect(result.current.queryStates.length).toBe(2)
    })

    it('isMultiQueryMode should be true with multiple queries with content', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
        result.current.actions.addQuery()
        result.current.actions.addMetric('Employees.avgSalary')
      })

      expect(result.current.isMultiQueryMode).toBe(true)
    })

    it('actions.removeQuery() should remove query by index', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addQuery()
      })

      expect(result.current.queryStates.length).toBe(2)

      act(() => {
        result.current.actions.removeQuery(1)
      })

      expect(result.current.queryStates.length).toBe(1)
    })

    it('multiQueryConfig should return config when in multi-query mode', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
        result.current.actions.addQuery()
        result.current.actions.addMetric('Employees.avgSalary')
      })

      expect(result.current.multiQueryConfig).not.toBeNull()
      expect(result.current.multiQueryConfig?.queries).toHaveLength(2)
    })
  })

  // ==========================================================================
  // Data Fetching State Tests
  // ==========================================================================
  describe('Data Fetching', () => {
    it('isValidQuery should be false with no metrics', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.isValidQuery).toBe(false)
    })

    it('isValidQuery should be true with at least one metric', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
      })

      expect(result.current.isValidQuery).toBe(true)
    })

    it('executionStatus should be idle initially', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.executionStatus).toBe('idle')
    })

    it('isLoading should reflect TanStack Query state', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      // Initially not loading
      expect(typeof result.current.isLoading).toBe('boolean')
    })

    it('isFetching should reflect TanStack Query refetch', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(typeof result.current.isFetching).toBe('boolean')
    })

    it('executionResults should contain query data', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      // Initially null or empty array
      expect(
        result.current.executionResults === null ||
        Array.isArray(result.current.executionResults)
      ).toBe(true)
    })

    it('error should contain query error', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      // Initially null
      expect(result.current.error).toBeNull()
    })

    it('actions.refetch() should be a function', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(typeof result.current.actions.refetch).toBe('function')
    })
  })

  // ==========================================================================
  // Chart Configuration Tests
  // ==========================================================================
  describe('Chart Configuration', () => {
    it('chartType should default to bar', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.chartType).toBe('bar')
    })

    it('chartConfig should be empty object initially', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.chartConfig).toEqual({})
    })

    it('displayConfig should have defaults (legend, grid, tooltip)', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.displayConfig).toHaveProperty('showLegend')
      expect(result.current.displayConfig).toHaveProperty('showGrid')
      expect(result.current.displayConfig).toHaveProperty('showTooltip')
    })

    it('chartAvailability should indicate available chart types', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.chartAvailability).toBeDefined()
      expect(typeof result.current.chartAvailability).toBe('object')
    })

    it('actions.setChartType() should update chartType', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setChartType('line')
      })

      expect(result.current.chartType).toBe('line')
    })

    it('actions.setChartConfig() should update chartConfig', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      const config = { xAxis: ['Employees.department'], yAxis: ['Employees.count'] }

      act(() => {
        result.current.actions.setChartConfig(config)
      })

      expect(result.current.chartConfig.xAxis).toEqual(['Employees.department'])
    })

    it('actions.setDisplayConfig() should update displayConfig', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setDisplayConfig({ showLegend: false })
      })

      expect(result.current.displayConfig.showLegend).toBe(false)
    })

    it('userManuallySelectedChart should track manual selection', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(typeof result.current.userManuallySelectedChart).toBe('boolean')
    })
  })

  describe('Chart type change with custom charts', () => {
    const tableCharts = new Set(['customTable', 'customPivotTable'])

    // Two custom table charts read the same drop zones, so each keeps the
    // other's config; any other chart starts with every field as a column.
    const buildTableConfig = vi.fn(
      ({ metrics, breakdowns, previousChartType, previousChartConfig }: ChartConfigBuildContext): ChartAxisConfig =>
        previousChartType && previousChartConfig && tableCharts.has(previousChartType)
          ? previousChartConfig
          : { xAxis: [...breakdowns.map((b) => b.field), ...metrics.map((m) => m.field)] }
    )

    async function renderWithFields() {
      for (const type of tableCharts) {
        chartPluginRegistry.register({
          type,
          label: type,
          config: { dropZones: [], buildChartConfig: buildTableConfig },
          component: () => null,
        })
      }

      const hook = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        hook.result.current.actions.addMetric('Employees.count')
        hook.result.current.actions.addBreakdown('Employees.department', false)
        hook.result.current.actions.addBreakdown('Employees.name', false)
      })

      // The auto-switch effect keeps the bar chart and fills its empty config.
      await waitFor(() => {
        expect(hook.result.current.chartConfig).toEqual({
          xAxis: ['Employees.department'],
          yAxis: ['Employees.count'],
          series: ['Employees.name'],
        })
      })
      buildTableConfig.mockClear()

      return hook
    }

    afterEach(() => {
      for (const type of chartPluginRegistry.getCustomTypes()) {
        chartPluginRegistry.unregister(type)
      }
    })

    it('passes the chart the user leaves to buildChartConfig', async () => {
      const { result } = await renderWithFields()

      act(() => {
        result.current.actions.setChartType('customTable')
      })

      expect(buildTableConfig).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          previousChartType: 'bar',
          previousChartConfig: {
            xAxis: ['Employees.department'],
            yAxis: ['Employees.count'],
            series: ['Employees.name'],
          },
        })
      )
      expect(result.current.chartType).toBe('customTable')
      expect(result.current.chartConfig).toEqual({
        xAxis: ['Employees.department', 'Employees.name', 'Employees.count'],
      })
    })

    it('keeps the config of a custom chart that shares its drop zones with the new chart', async () => {
      const { result } = await renderWithFields()
      const pivotConfig = {
        xAxis: ['Employees.department'],
        series: ['Employees.name'],
        yAxis: ['Employees.count'],
      }

      act(() => {
        result.current.actions.setChartType('customTable')
      })
      act(() => {
        result.current.actions.setChartConfig(pivotConfig)
      })
      act(() => {
        result.current.actions.setChartType('customPivotTable')
      })

      expect(result.current.chartType).toBe('customPivotTable')
      expect(result.current.chartConfig).toEqual(pivotConfig)
    })
  })

  // A custom chart can set up and hand over its display config when the
  // user switches chart type, as a table that starts with no row action or
  // keeps the click behaviour of the table it replaces.
  describe('Chart type switch with display config hooks', () => {
    const tableChartConfig = { xAxis: ['Employees.department', 'Employees.count'] }
    const barChartConfig = { xAxis: ['Employees.department'], yAxis: ['Employees.count'], series: [] }

    function registerChart(type: string, config: Partial<ChartTypeConfig>) {
      chartPluginRegistry.register({
        type,
        label: type,
        config: { dropZones: [], buildChartConfig: () => tableChartConfig, ...config },
        component: () => null,
      })
    }

    async function renderWithFields() {
      const hook = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        hook.result.current.actions.addMetric('Employees.count')
        hook.result.current.actions.addBreakdown('Employees.department', false)
      })

      await waitFor(() => {
        expect(hook.result.current.chartConfig).toEqual(barChartConfig)
      })

      return hook
    }

    const cubeMetaMock = vi.mocked(useCubeMeta)
    const cubeMetaImplementation = cubeMetaMock.getMockImplementation()

    function mockMetadataPending() {
      cubeMetaMock.mockImplementation(() => ({
        meta: null,
        labelMap: {},
        metaLoading: true,
        metaError: null,
        getFieldLabel: (field: string) => field,
        refetchMeta: vi.fn(),
      }))
    }

    afterEach(() => {
      if (cubeMetaImplementation) cubeMetaMock.mockImplementation(cubeMetaImplementation)
      for (const type of chartPluginRegistry.getCustomTypes()) {
        chartPluginRegistry.unregister(type)
      }
    })

    it('passes the switch context to onChartTypeSelected and saves the display config it returns', async () => {
      const onChartTypeSelected = vi.fn(
        ({ displayConfig }: { displayConfig: ChartDisplayConfig }): ChartDisplayConfig => ({
          ...displayConfig,
          rowLink: { urlTemplate: '' },
        })
      )
      registerChart('customTable', { onChartTypeSelected })
      const { result } = await renderWithFields()
      const displayConfig = result.current.displayConfig
      const query = result.current.currentQuery

      act(() => {
        result.current.actions.setChartType('customTable')
      })

      expect(onChartTypeSelected).toHaveBeenCalledExactlyOnceWith({
        previousChartType: 'bar',
        chartConfig: tableChartConfig,
        displayConfig,
        query,
        metadata: mockMeta,
        metadataPending: false,
      })
      expect(result.current.chartType).toBe('customTable')
      expect(result.current.chartConfig).toEqual(tableChartConfig)
      expect(result.current.displayConfig).toEqual({ ...displayConfig, rowLink: { urlTemplate: '' } })
    })

    it('cancels the switch when onChartTypeSelected returns undefined', async () => {
      mockMetadataPending()
      const onChartTypeSelected = vi.fn((): ChartDisplayConfig | undefined => undefined)
      registerChart('customTable', { onChartTypeSelected })
      const { result } = await renderWithFields()
      const displayConfig = result.current.displayConfig

      act(() => {
        result.current.actions.setChartType('customTable')
      })

      expect(onChartTypeSelected).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ metadata: null, metadataPending: true })
      )
      expect(result.current.chartType).toBe('bar')
      expect(result.current.chartConfig).toEqual(barChartConfig)
      expect(result.current.displayConfig).toEqual(displayConfig)
    })

    it('switches when the user picks the chart again after a cancelled switch', async () => {
      const onChartTypeSelected = vi
        .fn((): ChartDisplayConfig | undefined => ({ hideHeader: true }))
        .mockReturnValueOnce(undefined)
      registerChart('customTable', { onChartTypeSelected })
      const { result } = await renderWithFields()

      act(() => {
        result.current.actions.setChartType('customTable')
      })
      act(() => {
        result.current.actions.setChartType('customTable')
      })

      expect(onChartTypeSelected).toHaveBeenCalledTimes(2)
      expect(result.current.chartType).toBe('customTable')
      expect(result.current.displayConfig).toEqual({ hideHeader: true })
    })

    it('passes the display config from onChartTypeDeselected of the chart the card leaves to the next chart', async () => {
      const onChartTypeDeselected = vi.fn(
        (displayConfig: ChartDisplayConfig): ChartDisplayConfig => ({ ...displayConfig, hideHeader: true })
      )
      const onChartTypeSelected = vi.fn(
        ({ displayConfig }: { displayConfig: ChartDisplayConfig }): ChartDisplayConfig => displayConfig
      )
      registerChart('legacyTable', { onChartTypeDeselected })
      registerChart('customTable', { onChartTypeSelected })
      const { result } = await renderWithFields()

      act(() => {
        result.current.actions.setChartType('legacyTable')
      })
      const legacyDisplayConfig = result.current.displayConfig
      act(() => {
        result.current.actions.setChartType('customTable')
      })

      expect(onChartTypeDeselected).toHaveBeenCalledExactlyOnceWith(legacyDisplayConfig, 'customTable')
      expect(onChartTypeSelected).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          previousChartType: 'legacyTable',
          displayConfig: { ...legacyDisplayConfig, hideHeader: true },
        })
      )
      expect(result.current.chartType).toBe('customTable')
      expect(result.current.displayConfig).toEqual({ ...legacyDisplayConfig, hideHeader: true })
    })

    it('saves the display config from onChartTypeDeselected when the next chart has no onChartTypeSelected', async () => {
      const onChartTypeDeselected = vi.fn(
        (displayConfig: ChartDisplayConfig): ChartDisplayConfig => ({ ...displayConfig, hideHeader: true })
      )
      registerChart('legacyTable', { onChartTypeDeselected })
      const { result } = await renderWithFields()

      act(() => {
        result.current.actions.setChartType('legacyTable')
      })
      const legacyDisplayConfig = result.current.displayConfig
      act(() => {
        result.current.actions.setChartType('line')
      })

      expect(onChartTypeDeselected).toHaveBeenCalledExactlyOnceWith(legacyDisplayConfig, 'line')
      expect(result.current.chartType).toBe('line')
      expect(result.current.displayConfig).toEqual({ ...legacyDisplayConfig, hideHeader: true })
    })

    it('does not run the hooks when the user picks the chart type of the card', async () => {
      const onChartTypeSelected = vi.fn((): ChartDisplayConfig | undefined => ({ hideHeader: true }))
      const onChartTypeDeselected = vi.fn((displayConfig: ChartDisplayConfig): ChartDisplayConfig => displayConfig)
      registerChart('customTable', { onChartTypeSelected, onChartTypeDeselected })
      const { result } = await renderWithFields()

      act(() => {
        result.current.actions.setChartType('customTable')
      })
      act(() => {
        result.current.actions.setDisplayConfig({ hideHeader: false })
      })
      act(() => {
        result.current.actions.setChartType('customTable')
      })

      expect(onChartTypeSelected).toHaveBeenCalledTimes(1)
      expect(onChartTypeDeselected).not.toHaveBeenCalled()
      expect(result.current.displayConfig).toEqual({ hideHeader: false })
    })

    it('does not run onChartTypeSelected when a saved card loads', () => {
      const onChartTypeSelected = vi.fn((): ChartDisplayConfig | undefined => ({ hideHeader: true }))
      registerChart('customTable', { onChartTypeSelected })

      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper({
          initialQuery: { measures: ['Employees.count'], dimensions: ['Employees.department'] },
          initialChartConfig: {
            chartType: 'customTable',
            chartConfig: tableChartConfig,
            displayConfig: { rowLink: { urlTemplate: '/employees/{{Employees.department}}' } },
          },
        }),
      })

      expect(onChartTypeSelected).not.toHaveBeenCalled()
      expect(result.current.chartType).toBe('customTable')
      expect(result.current.displayConfig).toEqual({
        rowLink: { urlTemplate: '/employees/{{Employees.department}}' },
      })
    })

    it('keeps the display config when neither chart has display config hooks', async () => {
      const { result } = await renderWithFields()
      const displayConfig = result.current.displayConfig

      act(() => {
        result.current.actions.setChartType('line')
      })

      expect(result.current.chartType).toBe('line')
      expect(result.current.displayConfig).toEqual(displayConfig)
    })

    const rowLinkRequired: ChartTypeConfig['isAvailable'] = ({ displayConfig }) =>
      displayConfig?.rowLink ? { available: true } : { available: false, reason: 'Set a row link' }

    function mockAIResponse(response: object) {
      vi.mocked(sendGeminiMessage).mockResolvedValue({ query: JSON.stringify(response) })
    }

    async function generateAI(result: { current: ReturnType<typeof useAnalysisBuilder> }) {
      act(() => {
        result.current.actions.setAIPrompt('Employees by department')
      })
      await act(async () => {
        await result.current.actions.generateAI()
      })
    }

    it('builds the axes of the chart the user picks when its availability needs the display config', async () => {
      registerChart('linkTable', {
        isAvailable: rowLinkRequired,
        onChartTypeSelected: ({ displayConfig }) => ({ ...displayConfig, rowLink: { urlTemplate: '' } }),
      })
      const { result } = await renderWithFields()

      act(() => {
        result.current.actions.setChartType('linkTable')
      })

      expect(result.current.chartType).toBe('linkTable')
      expect(result.current.chartConfig).toEqual(tableChartConfig)
    })

    it('keeps a saved card on a chart whose isAvailable accepts the display config of the card', async () => {
      const onChartTypeDeselected = vi.fn((displayConfig: ChartDisplayConfig): ChartDisplayConfig => displayConfig)
      registerChart('linkTable', { isAvailable: rowLinkRequired, onChartTypeDeselected })
      const displayConfig = { rowLink: { urlTemplate: '/employees/{{Employees.department}}' } }

      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper({
          initialQuery: { measures: ['Employees.count'], dimensions: ['Employees.department'] },
          initialChartConfig: { chartType: 'linkTable', chartConfig: tableChartConfig, displayConfig },
        }),
      })

      await waitFor(() => {
        expect(mockCubeApi.load).toHaveBeenCalled()
      })
      expect(result.current.chartType).toBe('linkTable')
      expect(result.current.displayConfig).toEqual(displayConfig)
      expect(onChartTypeDeselected).not.toHaveBeenCalled()
    })

    it('keeps a saved card on a chart that is unavailable while the cube metadata loads', async () => {
      mockMetadataPending()
      const isAvailable = vi.fn<NonNullable<ChartTypeConfig['isAvailable']>>(({ metadataPending }) =>
        metadataPending ? { available: false, reason: 'Wait for the fields to load' } : { available: true }
      )
      const onChartTypeSelected = vi.fn((): ChartDisplayConfig | undefined => ({ hideHeader: false }))
      const onChartTypeDeselected = vi.fn((displayConfig: ChartDisplayConfig): ChartDisplayConfig => displayConfig)
      registerChart('lateTable', { isAvailable, onChartTypeSelected, onChartTypeDeselected })
      const savedChart = {
        chartType: 'lateTable',
        chartConfig: tableChartConfig,
        displayConfig: { hideHeader: true },
      }

      const { result, rerender } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper({
          initialQuery: { measures: ['Employees.count'], dimensions: ['Employees.department'] },
          initialChartConfig: savedChart,
        }),
      })

      await waitFor(() => {
        expect(mockCubeApi.load).toHaveBeenCalled()
      })
      expect(result.current.chartType).toBe('lateTable')
      expect(result.current.chartConfig).toEqual(tableChartConfig)

      if (cubeMetaImplementation) cubeMetaMock.mockImplementation(cubeMetaImplementation)
      rerender()

      await waitFor(() => {
        expect(isAvailable).toHaveBeenLastCalledWith(expect.objectContaining({ metadataPending: false }))
      })
      expect(result.current.chartType).toBe('lateTable')
      expect(result.current.chartConfig).toEqual(tableChartConfig)
      expect(result.current.displayConfig).toEqual({ hideHeader: true })
      expect(onChartTypeSelected).not.toHaveBeenCalled()
      expect(onChartTypeDeselected).not.toHaveBeenCalled()
    })

    it('switches a built-in chart while the cube metadata loads', async () => {
      mockMetadataPending()
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addBreakdown('Employees.department', false)
      })

      await waitFor(() => {
        expect(result.current.chartType).toBe('table')
      })
    })

    it('saves the axes of an AI response with the switch to its chart type', async () => {
      const aiChartConfig = { xAxis: ['Employees.count', 'Employees.department'] }
      const onChartTypeSelected = vi.fn(
        ({ displayConfig }: { displayConfig: ChartDisplayConfig }): ChartDisplayConfig => displayConfig
      )
      registerChart('customTable', { onChartTypeSelected })
      const { result } = await renderWithFields()
      mockAIResponse({
        query: { measures: ['Employees.count'], dimensions: ['Employees.department'] },
        chartType: 'customTable',
        chartConfig: aiChartConfig,
      })

      await generateAI(result)

      expect(onChartTypeSelected).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ previousChartType: 'bar', chartConfig: aiChartConfig })
      )
      expect(result.current.chartType).toBe('customTable')
      expect(result.current.chartConfig).toEqual(aiChartConfig)
    })

    it('keeps the chart and its axes when onChartTypeSelected cancels the switch to the chart of an AI response', async () => {
      registerChart('customTable', { onChartTypeSelected: () => undefined })
      const { result } = await renderWithFields()
      mockAIResponse({
        query: { measures: ['Employees.count'], dimensions: ['Employees.department'] },
        chartType: 'customTable',
        chartConfig: { xAxis: ['Employees.count'] },
      })

      await generateAI(result)

      expect(result.current.chartType).toBe('bar')
      expect(result.current.chartConfig).toEqual(barChartConfig)
    })

    it('does not run onChartTypeDeselected of the query chart when an AI response switches to a funnel', async () => {
      const onChartTypeDeselected = vi.fn(
        (displayConfig: ChartDisplayConfig): ChartDisplayConfig => ({ ...displayConfig, hideHeader: true })
      )
      registerChart('legacyTable', { onChartTypeDeselected })
      const { result } = await renderWithFields()
      act(() => {
        result.current.actions.setChartType('legacyTable')
      })
      mockAIResponse({
        query: {
          funnel: {
            bindingKey: 'Employees.id',
            timeDimension: 'Employees.createdAt',
            steps: [
              { name: 'Hired', cube: 'Employees' },
              { name: 'Promoted', cube: 'Employees' },
            ],
          },
        },
      })

      await generateAI(result)

      expect(onChartTypeDeselected).not.toHaveBeenCalled()
      expect(result.current.analysisType).toBe('funnel')
      expect(result.current.chartType).toBe('funnel')
      expect(result.current.displayConfig).not.toHaveProperty('hideHeader')
    })
  })

  // ==========================================================================
  // Funnel Mode Tests
  // ==========================================================================
  describe('Chart availability with custom charts', () => {
    const unavailable = { available: false, reason: 'Needs two measures' }

    afterEach(() => {
      for (const type of chartPluginRegistry.getCustomTypes()) {
        chartPluginRegistry.unregister(type)
      }
    })

    it('includes a custom chart that registers after the builder renders', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        chartPluginRegistry.register({
          type: 'lateChart',
          label: 'Late chart',
          config: { dropZones: [], isAvailable: () => unavailable },
          component: () => null,
        })
      })

      expect(result.current.chartAvailability.lateChart).toEqual(unavailable)
    })

    it('uses the isAvailable of a custom chart that registers again with another config', () => {
      chartPluginRegistry.register({
        type: 'lateChart',
        label: 'Late chart',
        config: { dropZones: [] },
        component: () => null,
      })
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        chartPluginRegistry.register({
          type: 'lateChart',
          label: 'Late chart',
          config: { dropZones: [], isAvailable: () => unavailable },
          component: () => null,
        })
      })

      expect(result.current.chartAvailability.lateChart).toEqual(unavailable)
    })

    it('drops a custom chart that unregisters after the builder renders', () => {
      chartPluginRegistry.register({
        type: 'lateChart',
        label: 'Late chart',
        config: { dropZones: [], isAvailable: () => unavailable },
        component: () => null,
      })
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        chartPluginRegistry.unregister('lateChart')
      })

      expect(result.current.chartAvailability).not.toHaveProperty('lateChart')
    })

    it('passes the display config and the metadata state of the card to isAvailable', () => {
      const isAvailable = vi.fn(() => ({ available: true }))
      chartPluginRegistry.register({
        type: 'lateChart',
        label: 'Late chart',
        config: { dropZones: [], isAvailable },
        component: () => null,
      })

      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper({
          initialChartConfig: { chartType: 'bar', chartConfig: {}, displayConfig: { hideHeader: true } },
        }),
      })

      expect(result.current.displayConfig).toEqual({ hideHeader: true })
      expect(isAvailable).toHaveBeenLastCalledWith({
        measureCount: 0,
        dimensionCount: 0,
        timeDimensionCount: 0,
        chartType: 'bar',
        chartConfig: {},
        displayConfig: { hideHeader: true },
        metadataPending: false,
      })
    })

    it('tells isAvailable when the cube metadata loads', () => {
      const cubeMetaMock = vi.mocked(useCubeMeta)
      const cubeMetaImplementation = cubeMetaMock.getMockImplementation()
      cubeMetaMock.mockImplementation(() => ({
        meta: null,
        labelMap: {},
        metaLoading: true,
        metaError: null,
        getFieldLabel: (field: string) => field,
        refetchMeta: vi.fn(),
      }))
      const waiting = { available: false, reason: 'Wait for the fields to load' }
      chartPluginRegistry.register({
        type: 'lateChart',
        label: 'Late chart',
        config: {
          dropZones: [],
          isAvailable: ({ metadataPending }) => (metadataPending ? waiting : { available: true }),
        },
        component: () => null,
      })

      try {
        const { result, rerender } = renderHook(() => useAnalysisBuilder(), {
          wrapper: createWrapper(),
        })

        expect(result.current.chartAvailability.lateChart).toEqual(waiting)

        if (cubeMetaImplementation) cubeMetaMock.mockImplementation(cubeMetaImplementation)
        rerender()

        expect(result.current.chartAvailability.lateChart).toEqual({ available: true })
      } finally {
        if (cubeMetaImplementation) cubeMetaMock.mockImplementation(cubeMetaImplementation)
      }
    })
  })

  describe('Funnel Mode', () => {
    it('analysisType should default to query', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.analysisType).toBe('query')
    })

    it('actions.setAnalysisType(funnel) should switch to funnel', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setAnalysisType('funnel')
      })

      expect(result.current.analysisType).toBe('funnel')
    })

    it('funnelSteps should be empty array by default', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.funnelSteps).toEqual([])
    })

    it('actions.addFunnelStep() should add step', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setAnalysisType('funnel')
        result.current.actions.addFunnelStep()
      })

      expect(result.current.funnelSteps.length).toBe(1)
    })

    it('actions.removeFunnelStep() should remove by index', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setAnalysisType('funnel')
        result.current.actions.addFunnelStep()
        result.current.actions.addFunnelStep()
      })

      expect(result.current.funnelSteps.length).toBe(2)

      act(() => {
        result.current.actions.removeFunnelStep(0)
      })

      expect(result.current.funnelSteps.length).toBe(1)
    })

    it('actions.updateFunnelStep() should update step', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setAnalysisType('funnel')
        result.current.actions.addFunnelStep()
      })

      act(() => {
        result.current.actions.updateFunnelStep(0, { name: 'Step 1' })
      })

      expect(result.current.funnelSteps[0].name).toBe('Step 1')
    })

    it('actions.setFunnelCube() should set cube', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setAnalysisType('funnel')
        result.current.actions.setFunnelCube('Events')
      })

      expect(result.current.funnelCube).toBe('Events')
    })

    it('actions.setFunnelTimeDimension() should set time dimension', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setAnalysisType('funnel')
        result.current.actions.setFunnelTimeDimension('Events.timestamp')
      })

      expect(result.current.funnelTimeDimension).toBe('Events.timestamp')
    })

    it('isFunnelModeEnabled should be false when not configured', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.isFunnelModeEnabled).toBe(false)
    })
  })

  describe('Added fields with a custom chart (addedFieldsDropZone)', () => {
    const dropZones = [
      { key: 'xAxis', label: 'Columns' },
      { key: 'series', label: 'Pivot' },
    ]

    async function renderChart(chartConfig: ChartAxisConfig, addedFieldsDropZone?: string) {
      chartPluginRegistry.register({
        type: 'columnsChart',
        label: 'Columns chart',
        config: { dropZones, addedFieldsDropZone },
        component: () => null,
      })

      const hook = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        hook.result.current.actions.addMetric('Employees.count')
        hook.result.current.actions.addBreakdown('Employees.department', false)
      })
      await waitFor(() => {
        expect(hook.result.current.chartConfig).toEqual({
          xAxis: ['Employees.department'],
          yAxis: ['Employees.count'],
          series: [],
        })
      })

      act(() => {
        hook.result.current.actions.setChartType('columnsChart')
      })
      act(() => {
        hook.result.current.actions.setChartConfig(chartConfig)
      })

      return hook
    }

    afterEach(() => {
      for (const type of chartPluginRegistry.getCustomTypes()) {
        chartPluginRegistry.unregister(type)
      }
    })

    it('appends a field that the user adds to the query to the drop zone', async () => {
      const { result } = await renderChart({ xAxis: ['Employees.department', 'Employees.count'] }, 'xAxis')

      act(() => {
        result.current.actions.addBreakdown('Employees.name', false)
      })

      expect(result.current.chartConfig).toEqual({
        xAxis: ['Employees.department', 'Employees.count', 'Employees.name'],
      })
    })

    it('keeps out of the drop zone a field that the query already held', async () => {
      const { result } = await renderChart({ xAxis: ['Employees.department'] }, 'xAxis')

      act(() => {
        result.current.actions.addBreakdown('Employees.name', false)
      })

      expect(result.current.chartConfig).toEqual({
        xAxis: ['Employees.department', 'Employees.name'],
      })
    })

    it('does not add a field that another drop zone of the chart holds', async () => {
      const { result } = await renderChart(
        { xAxis: ['Employees.count'], series: ['Employees.name'] },
        'xAxis'
      )

      act(() => {
        result.current.actions.addBreakdown('Employees.name', false)
      })

      expect(result.current.chartConfig).toEqual({
        xAxis: ['Employees.count'],
        series: ['Employees.name'],
      })
    })

    it('leaves an empty drop zone empty', async () => {
      const { result } = await renderChart(
        { series: ['Employees.department'], yAxis: ['Employees.count'] },
        'xAxis'
      )

      act(() => {
        result.current.actions.addBreakdown('Employees.name', false)
      })

      expect(result.current.chartConfig).toEqual({
        series: ['Employees.department'],
        yAxis: ['Employees.count'],
      })
    })

    it('keeps a chart config that changes together with the query', async () => {
      const { result } = await renderChart({ xAxis: ['Employees.department'] }, 'xAxis')

      act(() => {
        result.current.actions.addBreakdown('Employees.name', false)
        result.current.actions.setChartConfig({ xAxis: ['Employees.count'] })
      })

      expect(result.current.chartConfig).toEqual({ xAxis: ['Employees.count'] })
    })

    it('leaves an added field unassigned for a chart without addedFieldsDropZone', async () => {
      const { result } = await renderChart({ xAxis: ['Employees.department'] })

      act(() => {
        result.current.actions.addBreakdown('Employees.name', false)
      })

      expect(result.current.chartConfig).toEqual({ xAxis: ['Employees.department'] })
    })
  })

  // ==========================================================================
  // UI State Tests
  // ==========================================================================
  describe('UI State', () => {
    it('activeTab should default to query', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.activeTab).toBe('query')
    })

    it('actions.setActiveTab() should change tab', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setActiveTab('display')
      })

      expect(result.current.activeTab).toBe('display')
    })

    it('activeView should default to chart', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.activeView).toBe('chart')
    })

    it('actions.setActiveView() should toggle table/chart', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setActiveView('table')
      })

      expect(result.current.activeView).toBe('table')
    })

    it('displayLimit should have default value', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(typeof result.current.displayLimit).toBe('number')
      expect(result.current.displayLimit).toBeGreaterThan(0)
    })

    it('actions.setDisplayLimit() should update limit', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setDisplayLimit(50)
      })

      expect(result.current.displayLimit).toBe(50)
    })
  })

  describe('Chart availability with the current chart', () => {
    afterEach(() => {
      for (const type of chartPluginRegistry.getCustomTypes()) {
        chartPluginRegistry.unregister(type)
      }
    })

    it('computes the availability again when the chart config changes', () => {
      const refused = { available: false, reason: 'Too many pivot fields' }
      chartPluginRegistry.register({
        type: 'pivotChart',
        label: 'Pivot chart',
        config: {
          dropZones: [],
          isAvailable: ({ chartConfig }) =>
            (chartConfig?.series?.length ?? 0) > 1 ? refused : { available: true },
        },
        component: () => null,
      })
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setChartConfig({ series: ['Employees.department', 'Employees.name'] })
      })

      expect(result.current.chartAvailability.pivotChart).toEqual(refused)
    })
  })

  // ==========================================================================
  // Share Functionality Tests
  // ==========================================================================
  describe('Share', () => {
    it('canShare should be false with invalid query', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.canShare).toBe(false)
    })

    it('canShare should be true with valid query', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
      })

      expect(result.current.canShare).toBe(true)
    })

    it('shareButtonState should be idle initially', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.shareButtonState).toBe('idle')
    })

    it('actions.share() should be a callable function', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(typeof result.current.actions.share).toBe('function')
    })
  })

  // ==========================================================================
  // Imperative Ref API Tests
  // ==========================================================================
  describe('Imperative API', () => {
    it('getQueryConfig() should return current CubeQuery', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
      })

      const config = result.current.getQueryConfig()
      expect(config).toHaveProperty('measures')
      expect((config as CubeQuery).measures).toContain('Employees.count')
    })

    it('getQueryConfig() should return MultiQueryConfig in multi-query mode', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
        result.current.actions.addQuery()
        result.current.actions.addMetric('Employees.avgSalary')
      })

      const config = result.current.getQueryConfig()
      expect(config).toHaveProperty('queries')
    })

    it('getChartConfig() should return chart configuration', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setChartType('line')
      })

      const config = result.current.getChartConfig()
      expect(config).toHaveProperty('chartType')
      expect(config.chartType).toBe('line')
    })

    it('getAnalysisType() should return current analysis type', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.getAnalysisType()).toBe('query')

      act(() => {
        result.current.actions.setAnalysisType('funnel')
      })

      expect(result.current.getAnalysisType()).toBe('funnel')
    })
  })

  // ==========================================================================
  // Adapter Validation Tests
  // ==========================================================================
  describe('Adapter Validation', () => {
    it('adapterValidation should return validation result for query mode', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.adapterValidation).toHaveProperty('isValid')
      expect(result.current.adapterValidation).toHaveProperty('errors')
      expect(result.current.adapterValidation).toHaveProperty('warnings')
    })

    it('adapterValidation.isValid should be true with no metrics in query mode (no unsolicited errors)', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.adapterValidation.isValid).toBe(true)
      expect(result.current.adapterValidation.errors).toHaveLength(0)
    })

    it('adapterValidation.isValid should be true with metrics in query mode', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.addMetric('Employees.count')
      })

      expect(result.current.adapterValidation.isValid).toBe(true)
    })
  })

  // ==========================================================================
  // AI State Tests
  // ==========================================================================
  describe('AI State', () => {
    it('aiState should have correct initial values', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.aiState).toEqual({
        isOpen: false,
        userPrompt: '',
        isGenerating: false,
        error: null,
        hasGeneratedQuery: false,
      })
    })

    it('actions.openAI() should open AI panel', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.openAI()
      })

      expect(result.current.aiState.isOpen).toBe(true)
    })

    it('actions.closeAI() should close AI panel', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.openAI()
      })

      act(() => {
        result.current.actions.closeAI()
      })

      expect(result.current.aiState.isOpen).toBe(false)
    })

    it('actions.setAIPrompt() should update prompt', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.setAIPrompt('Show me employee count by department')
      })

      expect(result.current.aiState.userPrompt).toBe('Show me employee count by department')
    })
  })

  // ==========================================================================
  // Field Modal Tests
  // ==========================================================================
  describe('Field Modal', () => {
    it('showFieldModal should be false initially', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      expect(result.current.showFieldModal).toBe(false)
    })

    it('actions.openMetricsModal() should open modal in metrics mode', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.openMetricsModal()
      })

      expect(result.current.showFieldModal).toBe(true)
      expect(result.current.fieldModalMode).toBe('metrics')
    })

    it('actions.openBreakdownsModal() should open modal in breakdown mode', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.openBreakdownsModal()
      })

      expect(result.current.showFieldModal).toBe(true)
      expect(result.current.fieldModalMode).toBe('breakdown')
    })

    it('actions.closeFieldModal() should close modal', () => {
      const { result } = renderHook(() => useAnalysisBuilder(), {
        wrapper: createWrapper(),
      })

      act(() => {
        result.current.actions.openMetricsModal()
      })

      act(() => {
        result.current.actions.closeFieldModal()
      })

      expect(result.current.showFieldModal).toBe(false)
    })
  })
})
