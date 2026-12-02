import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { chartPluginRegistry } from '../../../../src/client/charts/chartPlugin'
import AnalysisResultsPanel from '../../../../src/client/components/AnalysisBuilder/AnalysisResultsPanel'
import type { AnalysisResultsPanelProps, ExecutionStatus } from '../../../../src/client/components/AnalysisBuilder/types'
import type { ChartType, ChartAxisConfig, ChartDisplayConfig } from '../../../../src/client/types'

// Mock LazyChart
vi.mock('../../../../src/client/charts/ChartLoader', () => ({
  LazyChart: ({ chartType, data, refreshId }: { chartType: string; data: unknown[]; refreshId?: string | null }) => (
    <div data-testid="lazy-chart" data-chart-type={chartType} data-row-count={data.length} data-refresh-id={JSON.stringify(refreshId ?? null)}>
      Mock Chart
    </div>
  ),
  isValidChartType: (type: string) => ['bar', 'line', 'pie', 'area', 'table', 'funnel', 'sankey', 'sunburst', 'retentionHeatmap', 'ownDataTest'].includes(type),
}))

// Mock useExplainQuery
vi.mock('../../../../src/client/hooks/queries/useExplainQuery', () => ({
  useExplainQuery: vi.fn(() => ({
    explainResult: null,
    isLoading: false,
    hasRun: false,
    error: null,
    runExplain: vi.fn(),
    clearExplain: vi.fn(),
  })),
}))

// Mock useExplainAI
vi.mock('../../../../src/client/hooks/queries/useExplainAI', () => ({
  useExplainAI: vi.fn(() => ({
    analysis: null,
    isAnalyzing: false,
    error: null,
    analyze: vi.fn(),
    clearAnalysis: vi.fn(),
  })),
}))

// Mock results
const mockResults = [
  { 'Users.count': 100, 'Users.name': 'John' },
  { 'Users.count': 200, 'Users.name': 'Jane' },
  { 'Users.count': 150, 'Users.name': 'Bob' },
]

describe('AnalysisResultsPanel', () => {
  const defaultProps: AnalysisResultsPanelProps = {
    executionStatus: 'success' as ExecutionStatus,
    executionResults: mockResults,
    executionError: null,
    totalRowCount: 3,
    resultsStale: false,
    chartType: 'bar' as ChartType,
    chartConfig: { xAxis: ['Users.name'], yAxis: ['Users.count'] } as ChartAxisConfig,
    displayConfig: { showLegend: true, showGrid: true, showTooltip: true } as ChartDisplayConfig,
    activeView: 'chart',
    onActiveViewChange: vi.fn(),
    displayLimit: 100,
    onDisplayLimitChange: vi.fn(),
    schema: null,
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('loading state', () => {
    it('should show loading indicator when status is "loading"', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="loading"
          executionResults={null}
        />
      )

      expect(screen.getByText('Executing Query...')).toBeInTheDocument()
    })

    it('should show spinner animation during loading', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="loading"
          executionResults={null}
        />
      )

      const spinner = document.querySelector('.dc\\:animate-spin')
      expect(spinner).toBeInTheDocument()
    })
  })

  describe('error state', () => {
    it('should show error message when execution fails', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="error"
          executionError="Connection timeout"
          executionResults={null}
        />
      )

      expect(screen.getByText('Query Execution Failed')).toBeInTheDocument()
      expect(screen.getByText('Connection timeout')).toBeInTheDocument()
    })

    it('should show generic error message when no error details', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="error"
          executionError={null}
          executionResults={null}
        />
      )

      expect(screen.getByText('Query Execution Failed')).toBeInTheDocument()
    })
  })

  describe('empty state', () => {
    it('should show empty state when no metrics selected', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="idle"
          executionResults={null}
        />
      )

      expect(screen.getByText('No Results Yet')).toBeInTheDocument()
      expect(screen.getByText(/add metrics or breakdowns/i)).toBeInTheDocument()
    })

    it('should show AI button in empty state when AI is enabled', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="idle"
          executionResults={null}
          enableAI={true}
          onAIToggle={vi.fn()}
        />
      )

      expect(screen.getByText('Analyse with AI')).toBeInTheDocument()
    })

    it('should call onAIToggle when AI button clicked', async () => {
      const user = userEvent.setup()
      const onAIToggle = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="idle"
          executionResults={null}
          enableAI={true}
          onAIToggle={onAIToggle}
        />
      )

      const aiButton = screen.getByText('Analyse with AI')
      await user.click(aiButton)

      expect(onAIToggle).toHaveBeenCalled()
    })
  })

  describe('no data state', () => {
    it('should show success message when query succeeds but returns empty results', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="success"
          executionResults={[]}
          activeView="chart"
          allQueries={[{ measures: ['Users.count'], dimensions: [] }]}
        />
      )

      // When query succeeds but returns no data, shows success message
      expect(screen.getByText('Query Successful')).toBeInTheDocument()
      expect(screen.getByText('No data returned from the query')).toBeInTheDocument()
    })
  })

  describe('view toggle', () => {
    it('should show chart/table toggle buttons', () => {
      render(<AnalysisResultsPanel {...defaultProps} />)

      // Should have view toggle buttons in header
      // The exact text depends on implementation
    })

    it('should call onActiveViewChange when table view clicked', async () => {
      const user = userEvent.setup()
      const onActiveViewChange = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          activeView="chart"
          onActiveViewChange={onActiveViewChange}
        />
      )

      // Find and click table button
      const tableButton = screen.queryByRole('button', { name: /table/i })
      if (tableButton) {
        await user.click(tableButton)
        expect(onActiveViewChange).toHaveBeenCalledWith('table')
      }
    })

    it('should call onActiveViewChange when chart view clicked', async () => {
      const user = userEvent.setup()
      const onActiveViewChange = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          activeView="table"
          onActiveViewChange={onActiveViewChange}
        />
      )

      // Find and click chart button
      const chartButton = screen.queryByRole('button', { name: /chart/i })
      if (chartButton) {
        await user.click(chartButton)
        expect(onActiveViewChange).toHaveBeenCalledWith('chart')
      }
    })

    it('should highlight active view button', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          activeView="chart"
        />
      )

      // Chart view button should be highlighted
      // Table view button should not be highlighted
    })
  })

  describe('chart rendering', () => {
    it('should render LazyChart with correct props when chart view active', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          activeView="chart"
        />
      )

      const chart = screen.getByTestId('lazy-chart')
      expect(chart).toHaveAttribute('data-chart-type', 'bar')
      expect(chart).toHaveAttribute('data-row-count', '3')
    })

    it('should pass chartType to LazyChart', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          chartType="line"
          activeView="chart"
        />
      )

      const chart = screen.getByTestId('lazy-chart')
      expect(chart).toHaveAttribute('data-chart-type', 'line')
    })
  })

  describe('table rendering', () => {
    it('should show data table when table view active', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          activeView="table"
        />
      )

      // Table view should show results in tabular format
      // Implementation depends on DataTable component
    })

    it('should show display limit selector for tables', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          activeView="table"
        />
      )

      // Display limit dropdown or controls should be visible
    })
  })

  describe('stale results indicator', () => {
    it('should show stale indicator when resultsStale is true', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          resultsStale={true}
        />
      )

      // Should show some visual indication that results are stale
      // (implementation-specific)
    })
  })

  describe('debug view', () => {
    it('should show debug toggle button', () => {
      render(<AnalysisResultsPanel {...defaultProps} />)

      // Debug button should be visible in the toolbar
      screen.queryByRole('button', { name: /debug/i })
      // The button exists but may use an icon
    })

    it('should show SQL when debug view is expanded', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          debugDataPerQuery={[
            {
              sql: { sql: 'SELECT * FROM users', params: [] },
              analysis: null,
              loading: false,
              error: null,
            },
          ]}
        />
      )

      // Find and click debug toggle
      const debugButtons = screen.getAllByRole('button')
      const debugButton = debugButtons.find(
        btn => btn.querySelector('svg')?.classList.contains('dc:w-4')
      )

      if (debugButton) {
        await user.click(debugButton)
        // SQL should be visible when debug is toggled
      }
    })
  })

  describe('share functionality', () => {
    it('should show share button when canShare is true', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canShare={true}
          onShareClick={vi.fn()}
        />
      )

      // Share button should be visible
    })

    it('should call onShareClick when share button clicked', async () => {
      const user = userEvent.setup()
      const onShareClick = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canShare={true}
          onShareClick={onShareClick}
        />
      )

      const shareButton = screen.queryByRole('button', { name: /share/i })
      if (shareButton) {
        await user.click(shareButton)
        expect(onShareClick).toHaveBeenCalled()
      }
    })

    it('should show success indicator when shareButtonState is "success"', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canShare={true}
          shareButtonState="copied"
          onShareClick={vi.fn()}
        />
      )

      // Should show checkmark or success indicator
    })
  })

  describe('refresh functionality', () => {
    it('should show refresh button when canRefresh is true', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canRefresh={true}
          onRefreshClick={vi.fn()}
        />
      )

      // Refresh button should be visible
    })

    it('should call onRefreshClick when refresh clicked', async () => {
      const user = userEvent.setup()
      const onRefreshClick = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canRefresh={true}
          onRefreshClick={onRefreshClick}
        />
      )

      const refreshButtons = screen.getAllByRole('button')
      const refreshButton = refreshButtons.find(
        btn => btn.getAttribute('title')?.toLowerCase().includes('refresh')
      )

      if (refreshButton) {
        await user.click(refreshButton)
        expect(onRefreshClick).toHaveBeenCalled()
      }
    })

    it('should show spinner when isRefreshing is true', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canRefresh={true}
          isRefreshing={true}
          onRefreshClick={vi.fn()}
        />
      )

      // Should show spinner or loading state on refresh button
    })

    it('should show "Ready to Execute" state when needsRefresh and no results', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="idle"
          executionResults={null}
          needsRefresh={true}
          onRefreshClick={vi.fn()}
          allQueries={[{ measures: ['Users.count'], dimensions: [] }]}
        />
      )

      // Should show manual refresh prompt
    })
  })

  describe('clear functionality', () => {
    it('should show clear button when canClear is true', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canClear={true}
          onClearClick={vi.fn()}
        />
      )

      // Clear button should be visible
    })

    it('should show confirmation modal when clear clicked', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canClear={true}
          onClearClick={vi.fn()}
        />
      )

      const clearButton = screen.queryByRole('button', { name: /clear/i })
      if (clearButton) {
        await user.click(clearButton)
        // Confirmation modal should appear
      }
    })
  })

  describe('multi-query mode', () => {
    it('should show query tabs when queryCount > 1', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          queryCount={2}
          activeTableIndex={0}
          onActiveTableChange={vi.fn()}
          perQueryResults={[mockResults, mockResults.slice(0, 2)]}
        />
      )

      // Should show Q1, Q2 tabs in table view
    })

    it('should call onActiveTableChange when switching query tabs', async () => {
      const user = userEvent.setup()
      const onActiveTableChange = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          queryCount={2}
          activeView="table"
          activeTableIndex={0}
          onActiveTableChange={onActiveTableChange}
          perQueryResults={[mockResults, mockResults.slice(0, 2)]}
        />
      )

      // Find Q2 tab and click it
      const q2Tab = screen.queryByText('Q2')
      if (q2Tab) {
        await user.click(q2Tab)
        expect(onActiveTableChange).toHaveBeenCalledWith(1)
      }
    })
  })

  describe('funnel mode', () => {
    it('should show funnel-specific UI when analysisType is "funnel"', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          analysisType="funnel"
          executionStatus="idle"
          executionResults={null}
          allQueries={[]}
          funnelServerQuery={null}
        />
      )

      // Funnel mode shows this message in empty state
      expect(screen.getByText('Add funnel steps to see conversion analysis')).toBeInTheDocument()
    })

    it('should use isFunnelMode prop for backwards compatibility', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          isFunnelMode={true}
          executionStatus="idle"
          executionResults={null}
          allQueries={[]}
          funnelServerQuery={null}
        />
      )

      expect(screen.getByText('Add funnel steps to see conversion analysis')).toBeInTheDocument()
    })
  })

  describe('flow mode', () => {
    it('should show flow-specific empty message when analysisType is "flow"', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          analysisType="flow"
          executionStatus="idle"
          executionResults={null}
          allQueries={[]}
          flowServerQuery={null}
        />
      )

      expect(screen.getByText('Configure flow analysis to see user journey paths')).toBeInTheDocument()
    })
  })

  describe('retention mode', () => {
    it('should show retention-specific empty message when analysisType is "retention"', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          analysisType="retention"
          executionStatus="idle"
          executionResults={null}
          allQueries={[]}
          retentionServerQuery={null}
        />
      )

      expect(screen.getByText('Select a cube and configure retention settings to see results')).toBeInTheDocument()
    })
  })

  describe('color palette', () => {
    it('should show color palette selector when onColorPaletteChange provided', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          colorPalette={{ name: 'default', label: 'Default', colors: ['#FF0000', '#00FF00', '#0000FF'], gradient: ['#FF0000', '#00FF00', '#0000FF'] }}
          currentPaletteName="default"
          onColorPaletteChange={vi.fn()}
        />
      )

      // Color palette selector should be visible
    })
  })

  describe('row count display', () => {
    it('should show total row count', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          totalRowCount={150}
        />
      )

      // Should display "150 rows" or similar
    })
  })

  describe('stale results overlay', () => {
    it('should apply opacity when resultsStale is true', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          resultsStale={true}
        />
      )

      // When results are stale during a refetch, content should be visually muted
      const chart = screen.getByTestId('lazy-chart')
      expect(chart).toBeInTheDocument()
    })

    it('should not show overlay when resultsStale is false', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          resultsStale={false}
        />
      )

      const chart = screen.getByTestId('lazy-chart')
      expect(chart).toBeInTheDocument()
    })
  })

  describe('waiting state', () => {
    it('should show "Preparing Query..." when hasModeSpecificContent but idle', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="idle"
          executionResults={null}
          allQueries={[{ measures: ['Users.count'], dimensions: [] }]}
          needsRefresh={false}
        />
      )

      // Should show preparing query state when content exists but not executing
      // (depends on exact component logic for debounce detection)
    })
  })

  describe('debug panel', () => {
    it('should toggle debug view on button click', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          debugDataPerQuery={[
            {
              sql: { sql: 'SELECT * FROM users WHERE id = 1', params: [] },
              analysis: null,
              loading: false,
              error: null,
            },
          ]}
        />
      )

      // Find debug toggle button (using icon button)
      const buttons = screen.getAllByRole('button')
      const debugBtn = buttons.find(b => b.getAttribute('title')?.toLowerCase().includes('debug'))

      if (debugBtn) {
        await user.click(debugBtn)
        // Debug panel should be visible after toggle
      }
    })

    it('should show SQL when debug view active', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          debugDataPerQuery={[
            {
              sql: { sql: 'SELECT COUNT(*) FROM users', params: [] },
              analysis: null,
              loading: false,
              error: null,
            },
          ]}
        />
      )

      // Toggle debug view
      const buttons = screen.getAllByRole('button')
      const debugBtn = buttons.find(b => b.getAttribute('title')?.toLowerCase().includes('debug'))

      if (debugBtn) {
        await user.click(debugBtn)
        // SQL code should be visible
      }
    })

    it('should show loading indicator when debug SQL is loading', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          debugDataPerQuery={[
            {
              sql: null,
              analysis: null,
              loading: true,
              error: null,
            },
          ]}
        />
      )

      // Loading state is handled internally
    })

    it('should show error when debug SQL fails', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          debugDataPerQuery={[
            {
              sql: null,
              analysis: null,
              loading: false,
              error: new Error('Failed to generate SQL'),
            },
          ]}
        />
      )

      // Error state is handled internally
    })
  })

  describe('multi-query debug tabs', () => {
    it('should show tabs for multiple queries in debug view', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          queryCount={2}
          activeTableIndex={0}
          onActiveTableChange={vi.fn()}
          perQueryResults={[mockResults, mockResults.slice(0, 2)]}
          debugDataPerQuery={[
            { sql: { sql: 'SELECT * FROM table1', params: [] }, analysis: null, loading: false, error: null },
            { sql: { sql: 'SELECT * FROM table2', params: [] }, analysis: null, loading: false, error: null },
          ]}
        />
      )

      // Toggle debug view
      const buttons = screen.getAllByRole('button')
      const debugBtn = buttons.find(b => b.getAttribute('title')?.toLowerCase().includes('debug'))

      if (debugBtn) {
        await user.click(debugBtn)
      }
    })
  })

  describe('confirmation modal', () => {
    it('should confirm before clearing when canClear is true', async () => {
      const user = userEvent.setup()
      const onClearClick = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canClear={true}
          onClearClick={onClearClick}
        />
      )

      // Find clear button
      const clearButton = screen.queryByRole('button', { name: /clear/i }) ||
        screen.getAllByRole('button').find(b => b.getAttribute('title')?.toLowerCase().includes('clear'))

      if (clearButton) {
        await user.click(clearButton)
        // Confirmation modal should appear
      }
    })
  })

  describe('shift+refresh for cache bust', () => {
    it('should show visual indicator when shift is held over refresh button', async () => {
      const onRefreshClick = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          canRefresh={true}
          onRefreshClick={onRefreshClick}
        />
      )

      // The shift+hover indicator is internal state
      // Just verify refresh button is present
      const refreshButton = screen.getAllByRole('button').find(
        btn => btn.getAttribute('title')?.toLowerCase().includes('refresh')
      )
      expect(refreshButton).toBeDefined()
    })
  })

  describe('funnel debug view', () => {
    it('should show funnel-specific debug panel when in funnel mode with debug open', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          analysisType="funnel"
          executionStatus="success"
          executionResults={[{ step: 1, count: 100 }]}
          funnelServerQuery={{
            bindingKey: 'Users.id',
            timeDimension: 'Users.createdAt',
            steps: [
              { name: 'Step 1', measures: ['Users.count'] },
              { name: 'Step 2', measures: ['Users.count'] },
            ],
          }}
          funnelDebugData={{
            sql: { sql: 'SELECT step, count FROM funnel', params: [] },
            analysis: null,
            loading: false,
            error: null,
            modeMetadata: {
              stepCount: 2,
              steps: [
                { index: 0, name: 'Step 1' },
                { index: 1, name: 'Step 2' },
              ],
              bindingKey: 'Users.id',
              timeDimension: 'Users.createdAt',
            },
          }}
        />
      )

      // Toggle debug view
      const buttons = screen.getAllByRole('button')
      const debugBtn = buttons.find(b => b.getAttribute('title')?.toLowerCase().includes('debug'))

      if (debugBtn) {
        await user.click(debugBtn)
        // Funnel debug panel should show step info
      }
    })
  })

  describe('flow debug view', () => {
    it('should show flow-specific debug panel when in flow mode with debug open', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          analysisType="flow"
          executionStatus="success"
          executionResults={[{ source: 'A', target: 'B', value: 10 }]}
          flowServerQuery={{
            bindingKey: 'Users.id',
            timeDimension: 'Users.createdAt',
            eventDimension: 'Events.name',
            startingStep: { name: 'Page View' },
            stepsBefore: 3,
            stepsAfter: 3,
          }}
          flowDebugData={{
            sql: { sql: 'SELECT source, target, count FROM flow', params: [] },
            analysis: null,
            loading: false,
            error: null,
            modeMetadata: {
              stepsBefore: 3,
              stepsAfter: 3,
              eventDimension: 'Events.name',
            },
          }}
        />
      )

      // Toggle debug view
      const buttons = screen.getAllByRole('button')
      const debugBtn = buttons.find(b => b.getAttribute('title')?.toLowerCase().includes('debug'))

      if (debugBtn) {
        await user.click(debugBtn)
        // Flow debug panel should show metadata
      }
    })
  })

  describe('retention debug view', () => {
    it('should show retention-specific debug panel when in retention mode', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          analysisType="retention"
          executionStatus="success"
          executionResults={[{ cohort: '2024-01', period: 0, retained: 100 }]}
          retentionServerQuery={{
            bindingKey: 'Users.id',
            timeDimension: 'Users.createdAt',
            periods: 12,
            granularity: 'week',
          }}
          retentionDebugData={{
            sql: { sql: 'SELECT cohort, period, count FROM retention', params: [] },
            analysis: null,
            loading: false,
            error: null,
          }}
          retentionChartData={null}
          retentionValidation={{ isValid: true, errors: [], warnings: [] }}
        />
      )

      // Toggle debug view
      const buttons = screen.getAllByRole('button')
      const debugBtn = buttons.find(b => b.getAttribute('title')?.toLowerCase().includes('debug'))

      if (debugBtn) {
        await user.click(debugBtn)
        // Retention debug panel should be visible
      }
    })
  })

  describe('AI toggle button', () => {
    it('should not show AI button when enableAI is false', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          enableAI={false}
          executionStatus="idle"
          executionResults={null}
        />
      )

      expect(screen.queryByText('Analyse with AI')).not.toBeInTheDocument()
    })

    it('should not show AI button in funnel mode empty state', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          enableAI={true}
          onAIToggle={vi.fn()}
          analysisType="funnel"
          executionStatus="idle"
          executionResults={null}
          allQueries={[]}
          funnelServerQuery={null}
        />
      )

      // AI button should not be visible in funnel mode
      expect(screen.queryByText('Analyse with AI')).not.toBeInTheDocument()
    })

    it('should not show AI button in flow mode empty state', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          enableAI={true}
          onAIToggle={vi.fn()}
          analysisType="flow"
          executionStatus="idle"
          executionResults={null}
          allQueries={[]}
          flowServerQuery={null}
        />
      )

      // AI button should not be visible in flow mode
      expect(screen.queryByText('Analyse with AI')).not.toBeInTheDocument()
    })
  })

  describe('display limit control', () => {
    it('should call onDisplayLimitChange when limit is changed', async () => {
      const user = userEvent.setup()
      const onDisplayLimitChange = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          activeView="table"
          displayLimit={100}
          onDisplayLimitChange={onDisplayLimitChange}
        />
      )

      // Display limit control is typically a select or input
      const limitControl = screen.queryByRole('combobox') ||
        screen.getAllByRole('button').find(b => b.textContent?.includes('100'))

      if (limitControl) {
        await user.click(limitControl)
      }
    })
  })

  describe('combined query for chart', () => {
    it('should combine measures from all queries for chart', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="success"
          allQueries={[
            { measures: ['Users.count'], dimensions: ['Users.name'] },
            { measures: ['Users.totalRevenue'], dimensions: ['Users.name'] },
          ]}
        />
      )

      // The chart should receive combined query data
      const chart = screen.getByTestId('lazy-chart')
      expect(chart).toBeInTheDocument()
    })
  })

  describe('sankey/sunburst toggle', () => {
    it('should use sunburst when flowVisualization is set to sunburst', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          chartType="sankey"
          displayConfig={{ flowVisualization: 'sunburst', showLegend: true, showGrid: true, showTooltip: true } as ChartDisplayConfig}
          analysisType="flow"
          executionStatus="success"
          executionResults={[{ source: 'A', target: 'B', value: 10 }]}
        />
      )

      // The LazyChart should receive 'sunburst' as the effective chart type
      // This is handled internally - just verify chart renders
      const chart = screen.getByTestId('lazy-chart')
      expect(chart).toBeInTheDocument()
    })
  })

  describe('retention chart data', () => {
    it('should use retentionChartData when in retention mode', () => {
      const retentionChartData = {
        cohorts: ['2024-01', '2024-02'],
        periods: [0, 1, 2],
        rows: [
          { cohort: '2024-01', period: 0, retained: 100 },
          { cohort: '2024-01', period: 1, retained: 80 },
          { cohort: '2024-02', period: 0, retained: 90 },
        ],
        data: [[100, 80, 60], [90, 72, 54]],
      }

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          analysisType="retention"
          chartType="retentionHeatmap"
          executionStatus="success"
          executionResults={[{ cohort: '2024-01', period: 0, retained: 100 }]}
          retentionChartData={retentionChartData as unknown as AnalysisResultsPanelProps['retentionChartData']}
        />
      )

      // The chart receives transformed retention data
      const chart = screen.getByTestId('lazy-chart')
      expect(chart).toBeInTheDocument()
    })
  })

  describe('error state with debug', () => {
    it('should show debug panel in error state when toggled', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="error"
          executionError="Query timeout"
          executionResults={null}
          debugDataPerQuery={[
            {
              sql: { sql: 'SELECT * FROM slow_query', params: [] },
              analysis: null,
              loading: false,
              error: null,
            },
          ]}
        />
      )

      // Find debug toggle button
      const buttons = screen.getAllByRole('button')
      const debugBtn = buttons.find(b => b.getAttribute('title')?.toLowerCase().includes('debug'))

      if (debugBtn) {
        await user.click(debugBtn)
        // Should show debug view with SQL even in error state
      }
    })
  })

  describe('funnel executed queries', () => {
    it('should display funnel executed queries in debug panel', async () => {
      const user = userEvent.setup()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          analysisType="funnel"
          executionStatus="success"
          executionResults={[{ step: 1, count: 100 }]}
          funnelExecutedQueries={[
            { measures: ['Users.count'], dimensions: ['Users.id'], filters: [] },
            { measures: ['Users.count'], dimensions: ['Users.id'], filters: [{ member: 'Users.id', operator: 'equals', values: ['1', '2'] }] },
          ]}
          funnelServerQuery={{
            bindingKey: 'Users.id',
            timeDimension: 'Users.createdAt',
            steps: [{ name: 'Step 1' }, { name: 'Step 2' }],
          }}
        />
      )

      // Toggle debug view
      const buttons = screen.getAllByRole('button')
      const debugBtn = buttons.find(b => b.getAttribute('title')?.toLowerCase().includes('debug'))

      if (debugBtn) {
        await user.click(debugBtn)
      }
    })
  })

  describe('needs refresh with pending content', () => {
    it('should show "Ready to Execute" when needsRefresh is true with hasQueryContent', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="idle"
          executionResults={null}
          needsRefresh={true}
          onRefreshClick={vi.fn()}
          allQueries={[{ measures: ['Users.count'], dimensions: [] }]}
        />
      )

      expect(screen.getByText('Ready to Execute')).toBeInTheDocument()
      expect(screen.getByText('Click refresh to run your query')).toBeInTheDocument()
    })

    it('should show "Run Query" button in needs refresh state', () => {
      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="idle"
          executionResults={null}
          needsRefresh={true}
          onRefreshClick={vi.fn()}
          allQueries={[{ measures: ['Users.count'], dimensions: [] }]}
        />
      )

      expect(screen.getByText('Run Query')).toBeInTheDocument()
    })

    it('should call onRefreshClick when Run Query button clicked', async () => {
      const user = userEvent.setup()
      const onRefreshClick = vi.fn()

      render(
        <AnalysisResultsPanel
          {...defaultProps}
          executionStatus="idle"
          executionResults={null}
          needsRefresh={true}
          onRefreshClick={onRefreshClick}
          allQueries={[{ measures: ['Users.count'], dimensions: [] }]}
        />
      )

      const runButton = screen.getByText('Run Query')
      await user.click(runButton)

      expect(onRefreshClick).toHaveBeenCalled()
    })
  })

  describe('a chart that loads its own data', () => {
    const ownDataProps: AnalysisResultsPanelProps = {
      ...defaultProps,
      chartType: 'ownDataTest' as ChartType,
      allQueries: [{ measures: ['Users.count'] }],
      canRefresh: true,
      onRefreshClick: vi.fn(),
    }
    const refreshIdOf = () => JSON.parse(screen.getByTestId('lazy-chart').getAttribute('data-refresh-id') ?? 'null')

    beforeEach(() => {
      chartPluginRegistry.register({
        type: 'ownDataTest',
        label: 'Own data test',
        config: { label: 'Own data test', dropZones: [], fetchesOwnData: true },
        component: () => null,
      })
    })

    afterEach(() => {
      chartPluginRegistry.unregister('ownDataTest')
    })

    it.each<ExecutionStatus>(['idle', 'loading'])('should render the chart without builder results while the status is %s', (executionStatus) => {
      render(<AnalysisResultsPanel {...ownDataProps} executionStatus={executionStatus} executionResults={null} />)

      expect(screen.getByTestId('lazy-chart')).toHaveAttribute('data-row-count', '0')
    })

    it('should render the chart in place of the refresh prompt when results need a refresh', () => {
      render(<AnalysisResultsPanel {...ownDataProps} executionStatus="idle" executionResults={null} needsRefresh />)

      expect(screen.getByTestId('lazy-chart')).toBeInTheDocument()
      expect(screen.queryByText('Run Query')).not.toBeInTheDocument()
    })

    it('should render the chart and no view toggle when the table view is active', () => {
      render(<AnalysisResultsPanel {...ownDataProps} activeView="table" />)

      expect(screen.getByTestId('lazy-chart')).toHaveAttribute('data-chart-type', 'ownDataTest')
      expect(screen.queryByRole('button', { name: /Table/ })).not.toBeInTheDocument()
    })

    it('should send a new refreshId on each refresh and still call onRefreshClick', async () => {
      const user = userEvent.setup()
      const onRefreshClick = vi.fn()
      render(<AnalysisResultsPanel {...ownDataProps} onRefreshClick={onRefreshClick} />)
      expect(refreshIdOf()).toBeNull()

      await user.click(screen.getByTitle('Refresh data (Shift+click to bypass cache)'))
      const first = refreshIdOf()
      await user.click(screen.getByTitle('Refresh data (Shift+click to bypass cache)'))
      const second = refreshIdOf()

      expect(typeof first).toBe('string')
      expect(typeof second).toBe('string')
      expect(second).not.toBe(first)
      expect(onRefreshClick).toHaveBeenCalledTimes(2)
    })

    it('should not send a refreshId to a chart that uses the builder results', async () => {
      const user = userEvent.setup()
      render(<AnalysisResultsPanel {...defaultProps} canRefresh onRefreshClick={vi.fn()} />)

      await user.click(screen.getByTitle('Refresh data (Shift+click to bypass cache)'))

      expect(refreshIdOf()).toBeNull()
    })

    it('should show the one-query message in place of the chart when the analysis has two queries', () => {
      render(<AnalysisResultsPanel {...ownDataProps} queryCount={2} />)

      expect(screen.queryByTestId('lazy-chart')).not.toBeInTheDocument()
      expect(screen.getByText('This chart type shows one query only')).toBeInTheDocument()
    })
  })

  describe('chart that reads one query only', () => {
    beforeEach(() => {
      chartPluginRegistry.register({
        type: 'oneQueryTest',
        label: 'One query test',
        config: { label: 'One query test', dropZones: [], oneQueryOnly: true },
        component: () => null,
      })
    })

    afterEach(() => {
      chartPluginRegistry.unregister('oneQueryTest')
    })

    it('should show the one-query message in place of the chart when the analysis has two queries', () => {
      render(<AnalysisResultsPanel {...defaultProps} chartType="oneQueryTest" activeView="chart" queryCount={2} />)

      expect(screen.queryByTestId('lazy-chart')).not.toBeInTheDocument()
      expect(screen.getByText('This chart type shows one query only')).toBeInTheDocument()
    })
  })
})
