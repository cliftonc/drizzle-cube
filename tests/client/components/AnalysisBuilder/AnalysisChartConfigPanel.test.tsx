import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import AnalysisChartConfigPanel from '../../../../src/client/components/AnalysisBuilder/AnalysisChartConfigPanel'
import { useChartConfig } from '../../../../src/client/charts/lazyChartConfigRegistry'
import { CubeFeaturesProvider } from '../../../../src/client/providers/CubeFeaturesProvider'
import type { MetricItem, BreakdownItem } from '../../../../src/client/components/AnalysisBuilder/types'
import type { ChartType, ChartAxisConfig, FeaturesConfig } from '../../../../src/client/types'
import type { MetaResponse } from '../../../../src/client/shared/types'
import type { ChartAvailabilityMap, ChartAvailability } from '../../../../src/client/shared/chartDefaults'

// Build a complete ChartAvailabilityMap (all chart types available) with optional overrides
const ALL_CHART_TYPES: string[] = [
  'line', 'bar', 'pie', 'table', 'area', 'scatter', 'radar', 'radialBar',
  'treemap', 'bubble', 'activityGrid', 'kpiNumber', 'kpiDelta', 'kpiText',
  'markdown', 'funnel', 'sankey', 'sunburst', 'heatmap', 'retentionHeatmap',
  'retentionCombined', 'boxPlot', 'waterfall', 'candlestick', 'measureProfile', 'gauge',
]
function fullAvailability(overrides: Record<string, ChartAvailability>): ChartAvailabilityMap {
  const map: Record<string, ChartAvailability> = {}
  for (const type of ALL_CHART_TYPES) {
    map[type] = { available: true }
  }
  return { ...map, ...overrides } as ChartAvailabilityMap
}

// Mock useChartConfig hook
vi.mock('../../../../src/client/charts/lazyChartConfigRegistry', () => ({
  useChartConfig: vi.fn((_chartType: string) => ({
    config: {
      skipQuery: false,
      dropZones: [
        {
          key: 'xAxis',
          label: 'X-Axis',
          accepts: ['dimension', 'timeDimension'],
          maxItems: 1,
        },
        {
          key: 'yAxis',
          label: 'Y-Axis',
          accepts: ['measure'],
          maxItems: undefined, // Multiple measures allowed
          enableDualAxis: true,
        },
        {
          key: 'series',
          label: 'Series',
          accepts: ['dimension'],
          maxItems: 1,
        },
      ],
    },
    loaded: true,
  })),
}))

// Mock schema
const mockSchema: MetaResponse = {
  cubes: [
    {
      name: 'Users',
      title: 'Users',
      description: 'Users',
      measures: [
        { name: 'Users.count', type: 'number', title: 'User Count', shortTitle: 'Count' },
        { name: 'Users.totalRevenue', type: 'number', title: 'Total Revenue', shortTitle: 'Revenue' },
      ],
      dimensions: [
        { name: 'Users.name', type: 'string', title: 'User Name', shortTitle: 'Name' },
        { name: 'Users.status', type: 'string', title: 'Status', shortTitle: 'Status' },
        { name: 'Users.createdAt', type: 'time', title: 'Created At', shortTitle: 'Created' },
      ],
      segments: [],
    },
  ],
}

// Mock metrics
const mockMetrics: MetricItem[] = [
  { id: 'metric-1', field: 'Users.count', label: 'A' },
  { id: 'metric-2', field: 'Users.totalRevenue', label: 'B' },
]

// Mock breakdowns
const mockBreakdowns: BreakdownItem[] = [
  { id: 'breakdown-1', field: 'Users.name', isTimeDimension: false },
  { id: 'breakdown-2', field: 'Users.createdAt', isTimeDimension: true },
]

describe('AnalysisChartConfigPanel', () => {
  const defaultProps = {
    chartType: 'bar' as ChartType,
    chartConfig: {} as ChartAxisConfig,
    metrics: mockMetrics,
    breakdowns: mockBreakdowns,
    schema: mockSchema,
    onChartTypeChange: vi.fn(),
    onChartConfigChange: vi.fn(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  // A content-first chart has no drop zones, so the Chart tab would otherwise be
  // an empty panel while its main input sat in a sidebar box. An option can ask
  // to be rendered here instead — see `placement` on DisplayOptionConfig.
  describe('chart-placed display options', () => {
    const contentOption = {
      key: 'content',
      label: 'Markdown Content',
      type: 'string' as const,
      placement: 'chart' as const,
      syntax: 'markdownTemplate' as const,
      rows: 18
    }

    const mocked = vi.mocked(useChartConfig)
    // Every other test in this file leans on the shared mock, so the override
    // is put back afterwards rather than left in place.
    const sharedImplementation = mocked.getMockImplementation()

    afterEach(() => {
      if (sharedImplementation) mocked.mockImplementation(sharedImplementation)
    })

    function mockConfigWithContentOnChartTab() {
      mocked.mockImplementation(() => ({
        config: { skipQuery: true, dropZones: [], displayOptionsConfig: [contentOption] },
        loading: false,
        loaded: true
      }))
    }

    it('renders an option that asks to appear on the chart tab', () => {
      mockConfigWithContentOnChartTab()

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          displayConfig={{ content: '## Hello' }}
          onDisplayConfigChange={vi.fn()}
        />
      )

      expect(screen.getByRole('textbox')).toHaveValue('## Hello')
    })

    it('leaves the option out when the panel has no display config to edit', () => {
      mockConfigWithContentOnChartTab()

      render(<AnalysisChartConfigPanel {...defaultProps} />)

      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('reports edits through onDisplayConfigChange', async () => {
      mockConfigWithContentOnChartTab()
      const onDisplayConfigChange = vi.fn()
      const user = userEvent.setup()

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          displayConfig={{ content: '' }}
          onDisplayConfigChange={onDisplayConfigChange}
        />
      )
      await user.type(screen.getByRole('textbox'), '#')

      expect(onDisplayConfigChange).toHaveBeenCalledWith({ content: '#' })
    })
  })

  describe('chart type selection', () => {
    it('should show available chart types', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })

    it('should call onChartTypeChange when a chart type is selected', async () => {
      const user = userEvent.setup()
      const onChartTypeChange = vi.fn()

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          onChartTypeChange={onChartTypeChange}
        />
      )

      // Find and click on line chart (or any chart type button)
      const chartTypeButtons = screen.getAllByRole('button')
      const lineChartButton = chartTypeButtons.find(btn =>
        btn.getAttribute('title')?.toLowerCase().includes('line') ||
        btn.textContent?.toLowerCase().includes('line')
      )

      if (lineChartButton) {
        await user.click(lineChartButton)
        expect(onChartTypeChange).toHaveBeenCalled()
      }
    })

    it('should highlight currently selected chart type', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} chartType="bar" />)

      // The bar chart should be visually indicated as selected
      // This depends on ChartTypeSelector implementation
      const chartTypeSection = screen.getByText('Chart Type').parentElement
      expect(chartTypeSection).toBeInTheDocument()
    })

    it('should disable chart types marked as unavailable', () => {
      const availability: ChartAvailabilityMap = fullAvailability({
        bar: { available: true },
        pie: { available: false, reason: 'Requires single dimension' },
      })

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartAvailability={availability}
        />
      )

      // Unavailable charts should be disabled
      // (specific implementation depends on ChartTypeSelector)
    })
  })

  // A host hides chart types through `features.hiddenChartTypes`. The panel adds
  // them to the types that only the funnel, flow and retention modes can render.
  describe('host-hidden chart types', () => {
    const modeOnlyLabels = [
      'Funnel Chart',
      'Sankey Chart',
      'Sunburst Chart',
      'Retention Matrix',
      'Retention Chart',
    ]

    function renderWithFeatures(features: FeaturesConfig, chartType: ChartType = 'bar') {
      render(
        <CubeFeaturesProvider features={features}>
          <AnalysisChartConfigPanel {...defaultProps} chartType={chartType} />
        </CubeFeaturesProvider>
      )
    }

    it('should not list a chart type that the host hides', () => {
      renderWithFeatures({ hiddenChartTypes: ['table'] })

      fireEvent.click(screen.getByRole('button', { name: /bar chart/i }))

      expect(screen.getByText('Line Chart')).toBeInTheDocument()
      expect(screen.queryByText('Data Table')).toBeNull()
    })

    it('should keep the mode-only chart types out when the host hides other types', () => {
      renderWithFeatures({ hiddenChartTypes: ['table'] })

      fireEvent.click(screen.getByRole('button', { name: /bar chart/i }))

      for (const label of modeOnlyLabels) {
        expect(screen.queryByText(label)).toBeNull()
      }
    })

    it('should list the same chart types as before when the host hides none', () => {
      renderWithFeatures({})

      fireEvent.click(screen.getByRole('button', { name: /bar chart/i }))

      expect(screen.getByText('Data Table')).toBeInTheDocument()
      expect(screen.getByText('Records Table')).toBeInTheDocument()
      for (const label of modeOnlyLabels) {
        expect(screen.queryByText(label)).toBeNull()
      }
    })

    it('should show the label of a selected hidden type on the selector button', () => {
      renderWithFeatures({ hiddenChartTypes: ['table'] }, 'table')

      expect(screen.getByRole('button', { name: /data table/i })).toBeInTheDocument()
    })
  })

  describe('axis configuration', () => {
    it('should show X-axis drop zone', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      expect(screen.getByText('X-Axis')).toBeInTheDocument()
    })

    it('should show Y-axis drop zone', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      expect(screen.getByText('Y-Axis')).toBeInTheDocument()
    })

    it('should show Series drop zone for applicable charts', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      expect(screen.getByText('Series')).toBeInTheDocument()
    })

    it('should show currently mapped fields in drop zones', () => {
      const chartConfig: ChartAxisConfig = {
        xAxis: ['Users.name'],
        yAxis: ['Users.count'],
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={chartConfig}
        />
      )

      // Fields should be shown in their respective drop zones
      // User Name should be in X-axis, Count should be in Y-axis
      expect(screen.getByText('Name')).toBeInTheDocument()
      expect(screen.getByText('Count')).toBeInTheDocument()
    })

    it('should call onChartConfigChange when field is removed from drop zone', async () => {
      const user = userEvent.setup()
      const onChartConfigChange = vi.fn()

      const chartConfig: ChartAxisConfig = {
        xAxis: ['Users.name'],
        yAxis: ['Users.count'],
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={chartConfig}
          onChartConfigChange={onChartConfigChange}
        />
      )

      // Find the remove button for a field in a drop zone
      // The exact selector depends on the AnalysisAxisDropZone implementation
      const removeButtons = screen.getAllByRole('button')
      const removeButton = removeButtons.find(btn =>
        btn.getAttribute('aria-label')?.includes('remove') ||
        btn.getAttribute('title')?.includes('remove')
      )

      if (removeButton) {
        await user.click(removeButton)
        expect(onChartConfigChange).toHaveBeenCalled()
      }
    })
  })

  describe('drag and drop', () => {
    it('should show unassigned fields section', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      expect(screen.getByText('Unassigned Fields')).toBeInTheDocument()
    })

    it('should show unassigned measures in unassigned fields section', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Measures not assigned to an axis should appear in unassigned section
      expect(screen.getByText('Count')).toBeInTheDocument()
      expect(screen.getByText('Revenue')).toBeInTheDocument()
    })

    it('should show unassigned dimensions in unassigned fields section', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Dimensions not assigned to an axis should appear in unassigned section
      expect(screen.getByText('Name')).toBeInTheDocument()
    })

    it('should show unassigned time dimensions in unassigned fields section', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Time dimensions not assigned to an axis should appear in unassigned section
      expect(screen.getByText('Created')).toBeInTheDocument()
    })

    it('should handle drop events and call onChartConfigChange', async () => {
      const onChartConfigChange = vi.fn()

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          onChartConfigChange={onChartConfigChange}
        />
      )

      // Find a draggable field
      const fieldItems = screen.getAllByText('Count')
      const draggableField = fieldItems[0].closest('[draggable="true"]')

      // Find a drop zone
      const xAxisDropZone = screen.getByText('X-Axis').closest('div')?.parentElement

      if (draggableField && xAxisDropZone) {
        // Simulate drag start
        fireEvent.dragStart(draggableField, {
          dataTransfer: {
            setData: vi.fn(),
            getData: () => JSON.stringify({ field: 'Users.count', fromAxis: 'available' }),
          },
        })

        // Simulate drag over
        fireEvent.dragOver(xAxisDropZone)

        // Simulate drop
        fireEvent.drop(xAxisDropZone, {
          dataTransfer: {
            getData: () => JSON.stringify({ field: 'Users.count', fromAxis: 'available' }),
          },
        })

        // onChartConfigChange should be called
        // (Note: actual behavior depends on drop zone implementation)
      }
    })

    it('should move a field to another drop zone that accepts it', () => {
      const onChartConfigChange = vi.fn()
      function StatefulPanel() {
        const [chartConfig, setChartConfig] = useState<ChartAxisConfig>({
          xAxis: ['Users.name'],
          yAxis: ['Users.count'],
        })
        return (
          <AnalysisChartConfigPanel
            {...defaultProps}
            chartConfig={chartConfig}
            onChartConfigChange={(config) => {
              onChartConfigChange(config)
              setChartConfig(config)
            }}
          />
        )
      }
      render(<StatefulPanel />)

      const xAxisZone = document.querySelector('[data-axis-container="xAxis"]')!
      const seriesZone = document.querySelector('[data-axis-container="series"]')!
      const field = within(xAxisZone as HTMLElement).getByText('Name').closest('[draggable="true"]')!
      const payload = JSON.stringify({ field: 'Users.name', fromAxis: 'xAxis', fromIndex: 0 })
      const dataTransfer = { setData: vi.fn(), getData: () => payload }

      fireEvent.dragStart(field, { dataTransfer })
      fireEvent.dragOver(seriesZone, { dataTransfer })
      fireEvent.drop(seriesZone, { dataTransfer })
      fireEvent.dragEnd(field, { dataTransfer })

      expect(onChartConfigChange).toHaveBeenCalledExactlyOnceWith({
        series: 'Users.name',
        yAxis: ['Users.count'],
      })
      expect(within(seriesZone as HTMLElement).getByText('Name')).toBeInTheDocument()
      expect(within(xAxisZone as HTMLElement).queryByText('Name')).not.toBeInTheDocument()
    })
  })

  describe('empty state', () => {
    it('should show help text when no fields are available', () => {
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          metrics={[]}
          breakdowns={[]}
        />
      )

      expect(
        screen.getByText(/add metrics and breakdowns in the query tab/i)
      ).toBeInTheDocument()
    })
  })

  describe('loading state', () => {
    it('should show loading indicator while chart config loads', () => {
      // Mock useChartConfig to return loaded: false
      vi.doMock('../../../../src/client/charts/lazyChartConfigRegistry', () => ({
        useChartConfig: vi.fn(() => ({
          config: { dropZones: [] },
          loaded: false,
        })),
      }))

      // Loading behavior depends on implementation
      // The component should still show chart type selector
    })
  })

  describe('chart configuration panel', () => {
    it('should show Chart Configuration section when drop zones exist', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      expect(screen.getByText('Chart Configuration')).toBeInTheDocument()
    })

    it('should show drag instruction text', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      expect(screen.getByText(/drag fields to chart axes/i)).toBeInTheDocument()
    })
  })

  describe('field type icons', () => {
    it('should display appropriate icon for measure fields', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Measures should have measure icon styling
      // The exact assertion depends on icon implementation
    })

    it('should display appropriate icon for dimension fields', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Dimensions should have dimension icon styling
    })

    it('should display appropriate icon for time dimension fields', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Time dimensions should have time dimension icon styling
    })
  })

  describe('field metadata display', () => {
    it('should show field title and cube name', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Field titles should be displayed
      expect(screen.getByText('Count')).toBeInTheDocument()

      // Cube names should be shown as secondary info
      expect(screen.getAllByText('Users').length).toBeGreaterThan(0)
    })
  })

  describe('dual Y-axis support', () => {
    it('should allow assigning fields to left or right Y-axis when dual axis enabled', () => {
      const chartConfig: ChartAxisConfig = {
        yAxis: ['Users.count', 'Users.totalRevenue'],
        yAxisAssignment: {
          'Users.count': 'left',
          'Users.totalRevenue': 'right',
        },
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={chartConfig}
        />
      )

      // The Y-axis drop zone should show both fields
      // Implementation-specific - depends on how dual axis assignment is displayed
    })

    it('should call onChartConfigChange when Y-axis assignment changes', async () => {
      const onChartConfigChange = vi.fn()

      const chartConfig: ChartAxisConfig = {
        yAxis: ['Users.count', 'Users.totalRevenue'],
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={chartConfig}
          onChartConfigChange={onChartConfigChange}
        />
      )

      // Find and interact with Y-axis assignment controls
      // This depends on the AnalysisAxisDropZone implementation
    })
  })

  describe('cleanup behavior', () => {
    it('should remove fields from config when they are no longer in metrics/breakdowns', () => {
      const onChartConfigChange = vi.fn()

      const chartConfig: ChartAxisConfig = {
        xAxis: ['Users.status'], // This field is not in our breakdowns
        yAxis: ['Users.count'],
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={chartConfig}
          onChartConfigChange={onChartConfigChange}
        />
      )

      // The component should clean up invalid fields
      // This happens in useEffect when availableFields change
    })
  })

  // A custom chart can pair two drop zones by position, as a pivot field and
  // its cell value. Removing a field from one zone only would shift every
  // later pair onto the next field of the other zone.
  describe('paired drop zones', () => {
    const mocked = vi.mocked(useChartConfig)
    const sharedImplementation = mocked.getMockImplementation()

    afterEach(() => {
      if (sharedImplementation) mocked.mockImplementation(sharedImplementation)
    })

    function mockPivotChart(pairedDropZones?: [string, string]) {
      mocked.mockImplementation(() => ({
        config: {
          skipQuery: false,
          dropZones: [
            { key: 'series', label: 'Pivot by', acceptTypes: ['dimension'] },
            { key: 'yAxis', label: 'Cell value', acceptTypes: ['dimension', 'measure'] },
          ],
          pairedDropZones,
        },
        loading: false,
        loaded: true,
      }))
    }

    const breakdown = (field: string): BreakdownItem => ({ id: field, field, isTimeDimension: false })
    const metric = (field: string): MetricItem => ({ id: field, field, label: field })

    function renderPivot(options: {
      pairedDropZones?: [string, string]
      chartConfig: ChartAxisConfig
      metrics: string[]
      breakdowns: string[]
    }) {
      mockPivotChart(options.pairedDropZones)
      const onChartConfigChange = vi.fn()
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={options.chartConfig}
          metrics={options.metrics.map(metric)}
          breakdowns={options.breakdowns.map(breakdown)}
          onChartConfigChange={onChartConfigChange}
        />
      )
      return onChartConfigChange
    }

    const twoPairs: ChartAxisConfig = {
      series: ['Users.status', 'Users.name'],
      yAxis: ['Users.count', 'Users.totalRevenue'],
    }

    it('removes the whole first pair when the query loses its pivot field', () => {
      const onChartConfigChange = renderPivot({
        pairedDropZones: ['series', 'yAxis'],
        chartConfig: twoPairs,
        metrics: ['Users.count', 'Users.totalRevenue'],
        breakdowns: ['Users.name'],
      })

      expect(onChartConfigChange).toHaveBeenCalledExactlyOnceWith({
        series: ['Users.name'],
        yAxis: ['Users.totalRevenue'],
      })
    })

    it('removes the whole last pair when the query loses its pivot field', () => {
      const onChartConfigChange = renderPivot({
        pairedDropZones: ['series', 'yAxis'],
        chartConfig: twoPairs,
        metrics: ['Users.count', 'Users.totalRevenue'],
        breakdowns: ['Users.status'],
      })

      expect(onChartConfigChange).toHaveBeenCalledExactlyOnceWith({
        series: ['Users.status'],
        yAxis: ['Users.count'],
      })
    })

    it('removes the whole pair when the query loses its cell value', () => {
      const onChartConfigChange = renderPivot({
        pairedDropZones: ['series', 'yAxis'],
        chartConfig: twoPairs,
        metrics: ['Users.totalRevenue'],
        breakdowns: ['Users.status', 'Users.name'],
      })

      expect(onChartConfigChange).toHaveBeenCalledExactlyOnceWith({
        series: ['Users.name'],
        yAxis: ['Users.totalRevenue'],
      })
    })

    it('removes only a trailing field that has no pair', () => {
      const onChartConfigChange = renderPivot({
        pairedDropZones: ['series', 'yAxis'],
        chartConfig: { series: ['Users.status', 'Users.name'], yAxis: ['Users.count'] },
        metrics: ['Users.count'],
        breakdowns: ['Users.status'],
      })

      expect(onChartConfigChange).toHaveBeenCalledExactlyOnceWith({
        series: ['Users.status'],
        yAxis: ['Users.count'],
      })
    })

    it('removes only the lost field when the chart pairs no drop zones', () => {
      const onChartConfigChange = renderPivot({
        chartConfig: twoPairs,
        metrics: ['Users.count', 'Users.totalRevenue'],
        breakdowns: ['Users.name'],
      })

      expect(onChartConfigChange).toHaveBeenCalledExactlyOnceWith({
        series: ['Users.name'],
        yAxis: ['Users.count', 'Users.totalRevenue'],
      })
    })

    it('leaves the config as it is when the query holds every paired field', () => {
      const onChartConfigChange = renderPivot({
        pairedDropZones: ['series', 'yAxis'],
        chartConfig: twoPairs,
        metrics: ['Users.count', 'Users.totalRevenue'],
        breakdowns: ['Users.status', 'Users.name'],
      })

      expect(onChartConfigChange).not.toHaveBeenCalled()
    })
  })

  describe('chart type specific configuration', () => {
    it('should show scatter-specific drop zones for scatter chart', () => {
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartType="scatter"
        />
      )

      // Scatter chart may have different axis requirements
      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })

    it('should show pie-specific configuration for pie chart', () => {
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartType="pie"
        />
      )

      // Pie chart has different axis configuration
      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })

    it('should show radar-specific configuration for radar chart', () => {
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartType="radar"
        />
      )

      // Radar chart configuration
      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })

    it('should show area-specific configuration for area chart', () => {
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartType="area"
        />
      )

      // Area chart configuration (similar to line)
      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })
  })

  describe('multiple measures', () => {
    it('should allow multiple measures in Y-axis', () => {
      const manyMetrics: MetricItem[] = [
        { id: 'metric-1', field: 'Users.count', label: 'A' },
        { id: 'metric-2', field: 'Users.totalRevenue', label: 'B' },
      ]

      const chartConfig: ChartAxisConfig = {
        yAxis: ['Users.count', 'Users.totalRevenue'],
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          metrics={manyMetrics}
          chartConfig={chartConfig}
        />
      )

      // Both measures should be in Y-axis
      expect(screen.getByText('Count')).toBeInTheDocument()
      expect(screen.getByText('Revenue')).toBeInTheDocument()
    })
  })

  describe('series configuration', () => {
    it('should allow dimension in Series drop zone', () => {
      const chartConfig: ChartAxisConfig = {
        xAxis: ['Users.createdAt'],
        yAxis: ['Users.count'],
        series: ['Users.name'],
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={chartConfig}
        />
      )

      // Series drop zone should show the dimension
      expect(screen.getByText('Series')).toBeInTheDocument()
    })
  })

  describe('chart availability', () => {
    it('should show tooltips for unavailable charts explaining why', () => {
      const availability: ChartAvailabilityMap = fullAvailability({
        bar: { available: true },
        pie: { available: false, reason: 'Pie chart requires exactly one dimension' },
        scatter: { available: false, reason: 'Scatter chart requires exactly two measures' },
      })

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartAvailability={availability}
        />
      )

      // Unavailable chart types should show reason on hover
      // The implementation depends on ChartTypeSelector
    })

    it('should show all chart types regardless of availability', () => {
      const availability: ChartAvailabilityMap = fullAvailability({
        bar: { available: false, reason: 'Test reason' },
      })

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartAvailability={availability}
        />
      )

      // All chart types should still be visible (some may be disabled)
      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })
  })

  describe('field ordering', () => {
    it('should maintain order of fields in Y-axis', () => {
      const chartConfig: ChartAxisConfig = {
        yAxis: ['Users.count', 'Users.totalRevenue'],
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={chartConfig}
        />
      )

      // Fields should maintain their order
      // (Implementation-specific verification)
    })
  })

  describe('drop zone restrictions', () => {
    it('should only accept measures in Y-axis', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Y-axis should accept measures but not dimensions
      // This is enforced by the drop zone's accepts property
      expect(screen.getByText('Y-Axis')).toBeInTheDocument()
    })

    it('should only accept dimensions and time dimensions in X-axis', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // X-axis should accept dimensions and time dimensions
      expect(screen.getByText('X-Axis')).toBeInTheDocument()
    })

    it('should only accept dimensions in Series', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Series should accept only dimensions
      expect(screen.getByText('Series')).toBeInTheDocument()
    })
  })

  describe('field removal', () => {
    it('should call onChartConfigChange with updated config when field removed from X-axis', async () => {
      const user = userEvent.setup()
      const onChartConfigChange = vi.fn()

      const chartConfig: ChartAxisConfig = {
        xAxis: ['Users.name'],
        yAxis: ['Users.count'],
      }

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={chartConfig}
          onChartConfigChange={onChartConfigChange}
        />
      )

      // Find remove button for the field
      const removeButtons = screen.getAllByRole('button')
      const removeButton = removeButtons.find(btn =>
        btn.getAttribute('title')?.toLowerCase().includes('remove') ||
        btn.getAttribute('aria-label')?.toLowerCase().includes('remove')
      )

      if (removeButton) {
        await user.click(removeButton)
        expect(onChartConfigChange).toHaveBeenCalled()
      }
    })
  })

  describe('auto-assignment', () => {
    it('should auto-assign fields when chart config is empty', () => {
      const onChartConfigChange = vi.fn()

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={{}}
          onChartConfigChange={onChartConfigChange}
        />
      )

      // Auto-assignment may trigger onChartConfigChange
      // (Depends on implementation - may happen in useEffect)
    })
  })

  describe('null/undefined handling', () => {
    it('should handle null schema gracefully', () => {
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          schema={null}
        />
      )

      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })

    it('should handle empty chartConfig gracefully', () => {
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={{}}
        />
      )

      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })

    it('should handle empty object as chartConfig gracefully', () => {
      // Note: undefined chartConfig would be replaced with {} by the component
      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartConfig={{} as ChartAxisConfig}
        />
      )

      expect(screen.getByText('Chart Type')).toBeInTheDocument()
    })
  })

  describe('drag visual feedback', () => {
    it('should show drag indicator when field is being dragged', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Find a draggable field
      const fieldItems = screen.getAllByText('Count')
      const draggableField = fieldItems[0].closest('[draggable="true"]')

      if (draggableField) {
        // Simulate drag start with proper dataTransfer mock
        const mockDataTransfer = {
          setData: vi.fn(),
          getData: vi.fn(() => JSON.stringify({ field: 'Users.count', fromAxis: 'available' })),
          effectAllowed: 'move'
        }

        fireEvent.dragStart(draggableField, {
          dataTransfer: mockDataTransfer
        })

        // The field should have visual drag indicator
        // (Implementation-specific)
      }
    })

    it('should show drop target highlight when dragging over valid drop zone', () => {
      render(<AnalysisChartConfigPanel {...defaultProps} />)

      // Find a drop zone
      const yAxisLabel = screen.getByText('Y-Axis')
      const dropZone = yAxisLabel.closest('div')?.parentElement

      if (dropZone) {
        // Simulate drag over with proper dataTransfer mock
        const mockDataTransfer = {
          setData: vi.fn(),
          getData: vi.fn(() => JSON.stringify({ field: 'Users.count', fromAxis: 'available' }))
        }

        fireEvent.dragOver(dropZone, {
          dataTransfer: mockDataTransfer
        })

        // Drop zone should show highlight
        // (Implementation-specific)
      }
    })
  })

  describe('multi-query chart configuration', () => {
    it('should handle multiple queries with different metrics', () => {
      const metricsWithQueryLabels: MetricItem[] = [
        { id: 'metric-1', field: 'Users.count', label: 'A' },
        { id: 'metric-2', field: 'Users.totalRevenue', label: 'B' },
      ]

      render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          metrics={metricsWithQueryLabels}
        />
      )

      // Both metrics should be visible in unassigned fields
      expect(screen.getByText('Count')).toBeInTheDocument()
      expect(screen.getByText('Revenue')).toBeInTheDocument()
    })
  })

  describe('chart type change cleanup', () => {
    it('should preserve compatible axis assignments when chart type changes', () => {
      const onChartConfigChange = vi.fn()

      const chartConfig: ChartAxisConfig = {
        xAxis: ['Users.name'],
        yAxis: ['Users.count'],
      }

      const { rerender } = render(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartType="bar"
          chartConfig={chartConfig}
          onChartConfigChange={onChartConfigChange}
        />
      )

      // Change to line chart (which has compatible axes)
      rerender(
        <AnalysisChartConfigPanel
          {...defaultProps}
          chartType="line"
          chartConfig={chartConfig}
          onChartConfigChange={onChartConfigChange}
        />
      )

      // Axis assignments should be preserved
      expect(screen.getByText('Name')).toBeInTheDocument()
      expect(screen.getByText('Count')).toBeInTheDocument()
    })
  })
})
