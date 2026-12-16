import React from 'react'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockApp: {
  callServerTool: ReturnType<typeof vi.fn>
  getHostContext: ReturnType<typeof vi.fn>
  ontoolinput?: (params: any) => void
  ontoolresult?: (result: any) => void
  onhostcontextchanged?: (context: any) => void
} = {
  callServerTool: vi.fn(),
  getHostContext: vi.fn(),
}

function createChartMock(testId: string) {
  return function MockChart(props: any) {
    return (
      <div
        data-testid={testId}
        data-chart-config={JSON.stringify(props.chartConfig ?? null)}
        data-display-config={JSON.stringify(props.displayConfig ?? null)}
        data-color-palette={JSON.stringify(props.colorPalette ?? null)}
      />
    )
  }
}

vi.mock('@modelcontextprotocol/ext-apps/react', () => ({
  useApp: ({ onAppCreated }: { onAppCreated?: (app: typeof mockApp) => void }) => {
    const [app, setApp] = React.useState<typeof mockApp | null>(null)
    React.useEffect(() => {
      onAppCreated?.(mockApp)
      setApp(mockApp)
    }, [])

    return {
      app,
      isConnected: app !== null,
      error: null,
    }
  },
}))

vi.mock('../../../src/mcp-app/McpChartSwitcher', () => ({
  default: ({ onSelect }: { onSelect: (chartType: string) => void }) => (
    <div>
      <button type="button" onClick={() => onSelect('bar')}>switch-bar</button>
      <button type="button" onClick={() => onSelect('table')}>switch-table</button>
      <button type="button" onClick={() => onSelect('recordsTable')}>switch-records-table</button>
    </div>
  ),
}))

vi.mock('../../../src/mcp-app/theme-bridge', () => ({
  applyHostContext: vi.fn(),
  applyFallbackTheme: vi.fn(),
  applyFixedTheme: vi.fn(),
}))

vi.mock('../../../src/client/components/charts/BarChart', () => ({ default: createChartMock('bar-chart') }))
vi.mock('../../../src/client/components/charts/LineChart', () => ({ default: createChartMock('line-chart') }))
vi.mock('../../../src/client/components/charts/AreaChart', () => ({ default: createChartMock('area-chart') }))
vi.mock('../../../src/client/components/charts/PieChart', () => ({ default: createChartMock('pie-chart') }))
vi.mock('../../../src/client/components/charts/ScatterChart', () => ({ default: createChartMock('scatter-chart') }))
vi.mock('../../../src/client/components/charts/TreeMapChart', () => ({ default: createChartMock('treemap-chart') }))
vi.mock('../../../src/client/components/charts/KpiNumber', () => ({ default: createChartMock('kpi-number-chart') }))
vi.mock('../../../src/client/components/charts/KpiDelta', () => ({ default: createChartMock('kpi-delta-chart') }))
vi.mock('../../../src/client/components/charts/KpiText', () => ({ default: createChartMock('kpi-text-chart') }))
vi.mock('../../../src/client/components/charts/DataTable', async (importOriginal) => {
  const { default: DataTable } = await importOriginal<typeof import('../../../src/client/components/charts/DataTable')>()
  const ChartConfig = createChartMock('data-table-chart')
  return {
    default: (props: React.ComponentProps<typeof DataTable>) => (
      <>
        <ChartConfig {...props} />
        <DataTable {...props} />
      </>
    )
  }
})
vi.mock('../../../src/client/components/charts/RecordsTable', () => ({ default: createChartMock('records-table-chart') }))
vi.mock('../../../src/client/components/charts/RadarChart', () => ({ default: createChartMock('radar-chart') }))
vi.mock('../../../src/client/components/charts/RadialBarChart', () => ({ default: createChartMock('radial-bar-chart') }))
vi.mock('../../../src/client/components/charts/BubbleChart', () => ({ default: createChartMock('bubble-chart') }))
vi.mock('../../../src/client/components/charts/FunnelChart', () => ({ default: createChartMock('funnel-chart') }))
vi.mock('../../../src/client/components/charts/WaterfallChart', () => ({ default: createChartMock('waterfall-chart') }))
vi.mock('../../../src/client/components/charts/GaugeChart', () => ({ default: createChartMock('gauge-chart') }))
vi.mock('../../../src/client/components/charts/BoxPlotChart', () => ({ default: createChartMock('box-plot-chart') }))
vi.mock('../../../src/client/components/charts/CandlestickChart', () => ({ default: createChartMock('candlestick-chart') }))
vi.mock('../../../src/client/components/charts/ActivityGridChart', () => ({ default: createChartMock('activity-grid-chart') }))
vi.mock('../../../src/client/components/charts/MeasureProfileChart', () => ({ default: createChartMock('measure-profile-chart') }))
vi.mock('../../../src/client/components/charts/SankeyChart', () => ({ default: createChartMock('sankey-chart') }))
vi.mock('../../../src/client/components/charts/SunburstChart', () => ({ default: createChartMock('sunburst-chart') }))
vi.mock('../../../src/client/components/charts/HeatMapChart', () => ({ default: createChartMock('heatmap-chart') }))
vi.mock('../../../src/client/components/charts/MarkdownChart', () => ({ default: createChartMock('markdown-chart') }))

import { McpApp } from '../../../src/mcp-app/mcp-app'
import { applyFallbackTheme, applyFixedTheme, applyHostContext } from '../../../src/mcp-app/theme-bridge'

function readChartConfig(testId: string) {
  const element = screen.getByTestId(testId)
  return JSON.parse(element.getAttribute('data-chart-config') || 'null')
}

function readDisplayConfig(testId: string) {
  const element = screen.getByTestId(testId)
  return JSON.parse(element.getAttribute('data-display-config') || 'null')
}

describe('McpApp chart switching', () => {
  beforeEach(() => {
    mockApp.callServerTool.mockReset()
    mockApp.ontoolinput = undefined
    mockApp.ontoolresult = undefined
    mockApp.onhostcontextchanged = undefined
  })

  afterEach(() => {
    cleanup()
  })

  it('renders category defaults from the chart result without loading cube metadata', async () => {
    const member = 'PREvents.eventType'
    render(<McpApp />)

    await act(async () => {
      mockApp.ontoolinput?.({ arguments: { chart: { type: 'table' } } })
      mockApp.ontoolresult?.({
        content: [{
          type: 'text',
          text: JSON.stringify({
            data: [{ [member]: 'changes_requested' }, { [member]: 'reopened' }],
            query: { dimensions: [member] },
            annotation: {
              dimensions: {
                [member]: {
                  title: 'Event Type',
                  type: 'string',
                  meta: {
                    categories: {
                      changes_requested: { label: 'Changes requested', color: { paletteIndex: 3, fallback: '#b45309' } }
                    }
                  }
                }
              }
            }
          })
        }]
      })
    })

    const cell = await screen.findByRole('cell', { name: 'Changes requested' })
    expect(cell.querySelector('span')).toHaveStyle({ backgroundColor: '#b45309' })
    expect(screen.getByRole('cell', { name: 'reopened' })).toBeInTheDocument()
    expect(mockApp.callServerTool).not.toHaveBeenCalled()
  })

  it('recomputes a complete table config after a manual chart-type switch', async () => {
    render(<McpApp />)

    await waitFor(() => {
      expect(mockApp.ontoolinput).toBeTypeOf('function')
    })

    await act(async () => {
      mockApp.ontoolinput?.({
        structuredContent: {
          data: [
            {
              'Orders.status': 'paid',
              'Orders.region': 'emea',
              'Orders.count': 12,
              'Orders.revenue': 1500,
              'Orders.channel': 'web',
            },
          ],
          query: {
            dimensions: ['Orders.status', 'Orders.region'],
            measures: ['Orders.count', 'Orders.revenue'],
          },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('bar-chart')).toBeInTheDocument()
    })

    expect(readChartConfig('bar-chart')).toEqual({
      xAxis: ['Orders.status'],
      yAxis: ['Orders.count', 'Orders.revenue'],
      series: ['Orders.region'],
    })

    fireEvent.click(screen.getByRole('button', { name: 'switch-table' }))

    await waitFor(() => {
      expect(screen.getByTestId('data-table-chart')).toBeInTheDocument()
    })

    expect(readChartConfig('data-table-chart')).toEqual({
      xAxis: ['Orders.status', 'Orders.region', 'Orders.count', 'Orders.revenue', 'Orders.channel'],
      yAxis: [],
      series: [],
    })
  })

  it('does not let stale AI hint axes override a manual switch to table', async () => {
    render(<McpApp />)

    await waitFor(() => {
      expect(mockApp.ontoolinput).toBeTypeOf('function')
    })

    await act(async () => {
      mockApp.ontoolinput?.({
        arguments: {
          chart: {
            type: 'bar',
            title: 'Orders overview',
            chartConfig: {
              xAxis: ['Orders.status'],
              yAxis: ['Orders.count'],
              series: ['Orders.region'],
            },
          },
        },
        structuredContent: {
          data: [
            {
              'Orders.status': 'paid',
              'Orders.createdAt': '2026-04-01',
              'Orders.count': 12,
              'Orders.revenue': 1500,
              'Orders.channel': 'web',
            },
          ],
          query: {
            dimensions: ['Orders.status'],
            timeDimensions: [{ dimension: 'Orders.createdAt', granularity: 'day' }],
            measures: ['Orders.count', 'Orders.revenue'],
          },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('bar-chart')).toBeInTheDocument()
    })

    expect(readChartConfig('bar-chart')).toEqual({
      xAxis: ['Orders.status'],
      yAxis: ['Orders.count'],
      series: ['Orders.region'],
    })

    fireEvent.click(screen.getByRole('button', { name: 'switch-table' }))

    await waitFor(() => {
      expect(screen.getByTestId('data-table-chart')).toBeInTheDocument()
    })

    expect(screen.getByText('Orders overview')).toBeInTheDocument()
    expect(readChartConfig('data-table-chart')).toEqual({
      xAxis: ['Orders.status', 'Orders.createdAt', 'Orders.count', 'Orders.revenue', 'Orders.channel'],
      yAxis: [],
      series: [],
    })
  })

  it('keeps derived table columns when a typeless legacy hint is present on initial render', async () => {
    render(<McpApp />)

    await waitFor(() => {
      expect(mockApp.ontoolinput).toBeTypeOf('function')
    })

    const data = Array.from({ length: 31 }, (_, index) => ({
      'Orders.status': index % 2 === 0 ? 'paid' : 'pending',
      'Orders.region': index % 3 === 0 ? 'emea' : 'na',
      'Orders.count': index + 1,
      'Orders.revenue': (index + 1) * 100,
      'Orders.channel': index % 2 === 0 ? 'web' : 'store',
    }))

    await act(async () => {
      mockApp.ontoolinput?.({
        arguments: {
          chart: {
            title: 'Orders table',
            xAxis: 'Orders.status',
            yAxis: ['Orders.count'],
          },
        },
        structuredContent: {
          data,
          query: {
            dimensions: ['Orders.status', 'Orders.region'],
            measures: ['Orders.count', 'Orders.revenue'],
          },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('data-table-chart')).toBeInTheDocument()
    })

    expect(screen.getByText('Orders table')).toBeInTheDocument()
    expect(readChartConfig('data-table-chart')).toEqual({
      xAxis: ['Orders.status', 'Orders.region', 'Orders.count', 'Orders.revenue', 'Orders.channel'],
      yAxis: [],
      series: [],
    })
  })

  it('auto-renders a Sankey chart for flow data with no explicit hint', async () => {
    render(<McpApp />)

    await waitFor(() => {
      expect(mockApp.ontoolinput).toBeTypeOf('function')
    })

    await act(async () => {
      mockApp.ontoolinput?.({
        structuredContent: {
          data: [
            {
              nodes: [
                { id: 'a', name: 'Opened', layer: 0 },
                { id: 'b', name: 'Merged', layer: 1 },
              ],
              links: [{ source: 'a', target: 'b', value: 42 }],
            },
          ],
          query: {},
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('sankey-chart')).toBeInTheDocument()
    })
  })

  // The records table lays out `columns`, not x/y axes. Both the load path and
  // the switcher must carry that field through, or it renders unconfigured.
  it('passes derived columns to the records table on a manual switch', async () => {
    render(<McpApp />)

    await waitFor(() => {
      expect(mockApp.ontoolinput).toBeTypeOf('function')
    })

    await act(async () => {
      mockApp.ontoolinput?.({
        structuredContent: {
          data: [
            {
              'Employees.name': 'Ada',
              'Employees.department': 'Engineering',
              'Employees.salary': 120000,
            },
          ],
          query: {
            dimensions: ['Employees.name', 'Employees.department'],
            measures: ['Employees.salary'],
            ungrouped: true,
          },
        },
      })
    })

    fireEvent.click(screen.getByRole('button', { name: 'switch-records-table' }))

    await waitFor(() => {
      expect(screen.getByTestId('records-table-chart')).toBeInTheDocument()
    })

    expect(readChartConfig('records-table-chart')).toEqual({
      columns: ['Employees.name', 'Employees.department', 'Employees.salary'],
      xAxis: [],
      yAxis: [],
      series: [],
    })
  })

  it('applies a records-table hint with per-column formats', async () => {
    render(<McpApp />)

    await waitFor(() => {
      expect(mockApp.ontoolinput).toBeTypeOf('function')
    })

    await act(async () => {
      mockApp.ontoolinput?.({
        arguments: {
          chart: {
            type: 'recordsTable',
            chartConfig: { columns: ['Employees.name', 'Employees.salary'] },
            displayConfig: {
              columnFormats: {
                'Employees.salary': { kind: 'number', numberFormat: { unit: 'currency' }, align: 'right' },
              },
              pageSize: 50,
            },
          },
        },
        structuredContent: {
          data: [
            {
              'Employees.name': 'Ada',
              'Employees.department': 'Engineering',
              'Employees.salary': 120000,
            },
          ],
          query: {
            dimensions: ['Employees.name', 'Employees.department'],
            measures: ['Employees.salary'],
            ungrouped: true,
          },
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('records-table-chart')).toBeInTheDocument()
    })

    expect(readChartConfig('records-table-chart').columns).toEqual([
      'Employees.name',
      'Employees.salary',
    ])
    expect(readDisplayConfig('records-table-chart')).toEqual({
      columnFormats: {
        'Employees.salary': { kind: 'number', numberFormat: { unit: 'currency' }, align: 'right' },
      },
      pageSize: 50,
    })
  })
})

describe('McpApp host theme options', () => {
  const hostContext = { theme: 'dark', styles: { variables: { '--color-text-primary': '#fff' } } }
  const barResult = {
    content: [{
      type: 'text',
      text: JSON.stringify({
        data: [{ 'Docs.month': '2026-01', 'Docs.count': 3 }, { 'Docs.month': '2026-02', 'Docs.count': 1 }],
        query: { measures: ['Docs.count'], dimensions: ['Docs.month'] },
      })
    }]
  }

  async function renderBarChart() {
    const view = render(<McpApp />)
    await act(async () => {
      mockApp.ontoolinput?.({ arguments: { chart: { type: 'bar', title: 'Documents per month' } } })
      mockApp.ontoolresult?.(barResult)
    })
    await screen.findByTestId('bar-chart')
    return view
  }

  beforeEach(() => {
    mockApp.ontoolinput = undefined
    mockApp.ontoolresult = undefined
    mockApp.onhostcontextchanged = undefined
    mockApp.getHostContext.mockReset()
    vi.mocked(applyHostContext).mockClear()
    vi.mocked(applyFallbackTheme).mockClear()
    vi.mocked(applyFixedTheme).mockClear()
  })

  afterEach(() => {
    cleanup()
    delete (window as any).__DRIZZLE_CUBE_MCP_APP_CONFIG__
  })

  it('applies the fallback theme and the host colors when the config sets no theme', async () => {
    render(<McpApp />)
    act(() => mockApp.onhostcontextchanged?.(hostContext))

    expect(applyFallbackTheme).toHaveBeenCalledTimes(1)
    expect(applyFixedTheme).not.toHaveBeenCalled()
    expect(applyHostContext).toHaveBeenCalledExactlyOnceWith(hostContext, { hostColors: true })
  })

  it('applies the fixed theme and ignores the host colors when the config sets the light theme', async () => {
    ;(window as any).__DRIZZLE_CUBE_MCP_APP_CONFIG__ = { theme: 'light' }
    render(<McpApp />)
    act(() => mockApp.onhostcontextchanged?.(hostContext))

    expect(applyFixedTheme).toHaveBeenCalledExactlyOnceWith('light')
    expect(applyFallbackTheme).not.toHaveBeenCalled()
    expect(applyHostContext).toHaveBeenCalledExactlyOnceWith(hostContext, { hostColors: false })
  })

  it('applies the fixed theme and ignores the host colors when the config sets the dark theme', async () => {
    ;(window as any).__DRIZZLE_CUBE_MCP_APP_CONFIG__ = { theme: 'dark' }
    render(<McpApp />)
    act(() => mockApp.onhostcontextchanged?.(hostContext))

    expect(applyFixedTheme).toHaveBeenCalledExactlyOnceWith('dark')
    expect(applyFallbackTheme).not.toHaveBeenCalled()
    expect(applyHostContext).toHaveBeenCalledExactlyOnceWith(hostContext, { hostColors: false })
  })

  it('applies the fallback theme and the host colors when the config sets an unknown theme', async () => {
    ;(window as any).__DRIZZLE_CUBE_MCP_APP_CONFIG__ = { theme: 'auto' }
    render(<McpApp />)
    act(() => mockApp.onhostcontextchanged?.(hostContext))

    expect(applyFallbackTheme).toHaveBeenCalledTimes(1)
    expect(applyFixedTheme).not.toHaveBeenCalled()
    expect(applyHostContext).toHaveBeenCalledExactlyOnceWith(hostContext, { hostColors: true })
  })

  it('applies the host context of the connection once without a host context change', () => {
    mockApp.getHostContext.mockReturnValue(hostContext)
    render(<McpApp />)

    expect(applyHostContext).toHaveBeenCalledExactlyOnceWith(hostContext, { hostColors: true })
  })

  it('applies the host context of the connection without the host colors when the config sets a fixed theme', () => {
    ;(window as any).__DRIZZLE_CUBE_MCP_APP_CONFIG__ = { theme: 'light' }
    mockApp.getHostContext.mockReturnValue(hostContext)
    render(<McpApp />)

    expect(applyHostContext).toHaveBeenCalledExactlyOnceWith(hostContext, { hostColors: false })
  })

  it('applies the merged host context after a host context change of the theme only', () => {
    const mergedContext = { ...hostContext, theme: 'light' }
    mockApp.getHostContext.mockReturnValue(hostContext)
    render(<McpApp />)
    mockApp.getHostContext.mockReturnValue(mergedContext)
    act(() => mockApp.onhostcontextchanged?.({ theme: 'light' }))

    expect(applyHostContext).toHaveBeenCalledTimes(2)
    expect(applyHostContext).toHaveBeenNthCalledWith(1, hostContext, { hostColors: true })
    expect(applyHostContext).toHaveBeenNthCalledWith(2, mergedContext, { hostColors: true })
  })

  it('passes the config color palette to the chart', async () => {
    ;(window as any).__DRIZZLE_CUBE_MCP_APP_CONFIG__ = {
      colorPalette: { colors: ['#1677ff', '#fa8c16'], gradient: ['#e6f4ff', '#0958d9'] }
    }
    await renderBarChart()

    expect(JSON.parse(screen.getByTestId('bar-chart').getAttribute('data-color-palette') || 'null')).toEqual({
      name: 'host',
      label: 'Host',
      colors: ['#1677ff', '#fa8c16'],
      gradient: ['#e6f4ff', '#0958d9'],
    })
  })

  it('passes no color palette to the chart when the config sets none', async () => {
    await renderBarChart()

    expect(screen.getByTestId('bar-chart').getAttribute('data-color-palette')).toBe('null')
  })

  it.each([
    ['no series color', { colors: [], gradient: ['#e6f4ff', '#0958d9'] }],
    ['one gradient color', { colors: ['#1677ff'], gradient: ['#0958d9'] }],
    ['no gradient', { colors: ['#1677ff'] }],
    ['a color that is not a string', { colors: ['#1677ff', 3], gradient: ['#e6f4ff', '#0958d9'] }],
  ])('passes no color palette to the chart when the config palette has %s', async (_name, colorPalette) => {
    ;(window as any).__DRIZZLE_CUBE_MCP_APP_CONFIG__ = { colorPalette }
    await renderBarChart()

    expect(screen.getByTestId('bar-chart').getAttribute('data-color-palette')).toBe('null')
  })

  it('renders the chart page parts with the dc-mcp-app class names', async () => {
    const { container } = await renderBarChart()

    expect(
      Array.from(container.querySelectorAll('[class^="dc-mcp-app"]')).map(element => [
        element.className,
        element.className === 'dc-mcp-app' || element.className === 'dc-mcp-app-header' || element.className === 'dc-mcp-app-chart'
          ? null
          : element.textContent,
      ])
    ).toEqual([
      ['dc-mcp-app', null],
      ['dc-mcp-app-header', null],
      ['dc-mcp-app-title', 'Documents per month'],
      ['dc-mcp-app-chart', null],
      ['dc-mcp-app-footer', '2 rows | 1 measure | 1 dimension'],
    ])
  })
})
