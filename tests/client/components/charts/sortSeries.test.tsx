/**
 * Tests for the "largest series first" option (displayConfig.sortSeries and
 * its host default features.sortSeries) on the charts that colour series by
 * position: Bar, Line, Area, Pie, Radar and Treemap.
 */

import React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, it, expect, vi } from 'vitest'
import BarChart from '../../../../src/client/components/charts/BarChart'
import LineChart from '../../../../src/client/components/charts/LineChart'
import AreaChart from '../../../../src/client/components/charts/AreaChart'
import PieChart from '../../../../src/client/components/charts/PieChart'
import RadarChart from '../../../../src/client/components/charts/RadarChart'
import { buildTreemapData } from '../../../../src/client/components/charts/TreeMapChart.helpers'
import DisplayOptionControl from '../../../../src/client/components/AnalysisBuilder/DisplayOptionControl'
import { sortSeriesDisplayOption } from '../../../../src/client/charts/chartConfigHelpers'
import { CubeFeaturesProvider } from '../../../../src/client/providers/CubeFeaturesProvider'
import type { ChartDisplayConfig, ColorPalette, CubeQuery } from '../../../../src/client/types'

vi.mock('../../../../src/client/components/charts/ChartContainer', () => ({
  default: ({ children }: { children: React.ReactElement<{ width?: number; height?: number }> }) => (
    <div data-testid="chart-container">{React.cloneElement(children, { width: 800, height: 400 })}</div>
  ),
}))

vi.mock('../../../../src/client/hooks/useCubeFieldLabel', () => ({
  useCubeFieldLabel: () => (field: string) => field.split('.').pop() ?? field,
}))

const palette: ColorPalette = { name: 'test', label: 'Test', colors: ['#111111', '#222222', '#333333'], gradient: [] }

// North leads Q1, South leads the total. First appearance: North, South, East.
// A–Z: East, North, South. Largest total first: South (25), East (11), North (10).
const rows = [
  { 'Sales.quarter': 'Q1', 'Sales.region': 'North', 'Sales.revenue': 9 },
  { 'Sales.quarter': 'Q1', 'Sales.region': 'South', 'Sales.revenue': 5 },
  { 'Sales.quarter': 'Q1', 'Sales.region': 'East', 'Sales.revenue': 1 },
  { 'Sales.quarter': 'Q2', 'Sales.region': 'North', 'Sales.revenue': 1 },
  { 'Sales.quarter': 'Q2', 'Sales.region': 'South', 'Sales.revenue': 20 },
  { 'Sales.quarter': 'Q2', 'Sales.region': 'East', 'Sales.revenue': 10 },
]
const chartConfig = { xAxis: ['Sales.quarter'], yAxis: ['Sales.revenue'], series: ['Sales.region'] }
const queryObject = { measures: ['Sales.revenue'], dimensions: ['Sales.quarter', 'Sales.region'] }

// The ranking flips on a refresh: North (50), East (31), South (25).
const refreshedRows = [
  { 'Sales.quarter': 'Q1', 'Sales.region': 'North', 'Sales.revenue': 30 },
  { 'Sales.quarter': 'Q1', 'Sales.region': 'South', 'Sales.revenue': 5 },
  { 'Sales.quarter': 'Q1', 'Sales.region': 'East', 'Sales.revenue': 1 },
  { 'Sales.quarter': 'Q2', 'Sales.region': 'North', 'Sales.revenue': 20 },
  { 'Sales.quarter': 'Q2', 'Sales.region': 'South', 'Sales.revenue': 20 },
  { 'Sales.quarter': 'Q2', 'Sales.region': 'East', 'Sales.revenue': 30 },
]

const pieRows = [
  { 'Sales.region': 'North', 'Sales.revenue': 10 },
  { 'Sales.region': 'South', 'Sales.revenue': 25 },
  { 'Sales.region': 'East', 'Sales.revenue': 11 },
]
const pieConfig = { xAxis: ['Sales.region'], yAxis: ['Sales.revenue'] }

function legendLabels(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.recharts-legend-item-text')).map((el) => el.textContent ?? '')
}

function legendColor(container: HTMLElement, label: string): string | null {
  const item = Array.from(container.querySelectorAll('.recharts-legend-item'))
    .find((el) => el.querySelector('.recharts-legend-item-text')?.textContent === label)
  const icon = item?.querySelector('.recharts-surface path')
  return icon?.getAttribute('fill') === 'none' ? icon.getAttribute('stroke') : icon?.getAttribute('fill') ?? null
}

const SERIES_LAYERS = '.recharts-bar, .recharts-line, .recharts-area, .recharts-radar'

/** Colour of each drawn series, in the order recharts draws them. */
function seriesColors(container: HTMLElement): Array<string | null> {
  return Array.from(container.querySelectorAll(SERIES_LAYERS)).map((layer) => {
    const stroked = layer.querySelector('path[stroke]:not([stroke="none"])')
    if (stroked) return stroked.getAttribute('stroke')
    return layer.querySelector('path[fill]')?.getAttribute('fill') ?? null
  })
}

/** Fill of each stacked bar segment at one x position, from the bottom of the stack up. */
function stackColorsBottomUp(container: HTMLElement, xIndex: number): Array<string | null> {
  return Array.from(container.querySelectorAll('.recharts-bar'))
    .map((layer) => layer.querySelectorAll('.recharts-bar-rectangle')[xIndex]?.querySelector('path'))
    .filter((path): path is SVGPathElement => path != null)
    .sort((a, b) => Number(b.getAttribute('y')) - Number(a.getAttribute('y')))
    .map((path) => path.getAttribute('fill'))
}

/** Run the recharts entry animation to its end; bars have no shape before it. Needs fake timers. */
function finishAnimation() {
  act(() => {
    vi.advanceTimersByTime(2000)
  })
}

type SeriesChart = typeof BarChart

function seriesChart(Chart: SeriesChart, data: typeof rows, displayConfig: ChartDisplayConfig) {
  return (
    <Chart
      data={data}
      chartConfig={chartConfig}
      queryObject={queryObject}
      displayConfig={displayConfig}
      colorPalette={palette}
    />
  )
}

function renderSeriesChart(Chart: SeriesChart, displayConfig: ChartDisplayConfig, features?: { sortSeries?: boolean }) {
  const chart = (
    <Chart
      data={rows}
      chartConfig={chartConfig}
      queryObject={queryObject}
      displayConfig={displayConfig}
      colorPalette={palette}
    />
  )
  return render(features ? <CubeFeaturesProvider features={features}>{chart}</CubeFeaturesProvider> : chart)
}

describe('sortSeries', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  describe.each([
    ['BarChart', BarChart],
    ['LineChart', LineChart],
    ['AreaChart', AreaChart],
  ])('%s', (_name, Chart) => {
    it('keeps the A–Z legend and first-appearance colours when off', () => {
      const { container } = renderSeriesChart(Chart, {})
      expect(legendLabels(container)).toEqual(['East', 'North', 'South'])
      expect(legendColor(container, 'North')).toBe('#111111')
    })

    it('lists and colours the series largest first when on', () => {
      const { container } = renderSeriesChart(Chart, { sortSeries: true })
      expect(legendLabels(container)).toEqual(['South', 'East', 'North'])
      expect(legendColor(container, 'South')).toBe('#111111')
      expect(legendColor(container, 'East')).toBe('#222222')
      expect(legendColor(container, 'North')).toBe('#333333')
    })

    it('follows features.sortSeries when the chart has no value', () => {
      const { container } = renderSeriesChart(Chart, {}, { sortSeries: true })
      expect(legendLabels(container)).toEqual(['South', 'East', 'North'])
    })

    it('lets the chart value override features.sortSeries', () => {
      const { container } = renderSeriesChart(Chart, { sortSeries: false }, { sortSeries: true })
      expect(legendLabels(container)).toEqual(['East', 'North', 'South'])
      expect(legendColor(container, 'North')).toBe('#111111')
    })
  })

  describe('RadarChart', () => {
    it('lists and colours the series largest first when on', () => {
      const { container } = renderSeriesChart(RadarChart, { sortSeries: true })
      expect(legendLabels(container)).toEqual(['South', 'East', 'North'])
      expect(legendColor(container, 'South')).toBe('#111111')
    })

    it('keeps the A–Z legend when off', () => {
      const { container } = renderSeriesChart(RadarChart, {})
      expect(legendLabels(container)).toEqual(['East', 'North', 'South'])
      expect(legendColor(container, 'North')).toBe('#111111')
    })
  })

  describe.each([
    ['BarChart', BarChart],
    ['LineChart', LineChart],
    ['AreaChart', AreaChart],
    ['RadarChart', RadarChart],
  ])('%s on a mounted chart', (_name, Chart) => {
    it('lists and draws the series in the new order when a refresh changes the ranking', () => {
      vi.useFakeTimers()
      const { container, rerender } = render(seriesChart(Chart, rows, { sortSeries: true }))
      finishAnimation()
      expect(legendLabels(container)).toEqual(['South', 'East', 'North'])

      rerender(seriesChart(Chart, refreshedRows, { sortSeries: true }))
      finishAnimation()

      expect(legendLabels(container)).toEqual(['North', 'East', 'South'])
      expect(legendColor(container, 'North')).toBe('#111111')
      expect(legendColor(container, 'East')).toBe('#222222')
      expect(legendColor(container, 'South')).toBe('#333333')
      expect(seriesColors(container)).toEqual(['#111111', '#222222', '#333333'])
    })

    it('lists and draws the series largest first when the option is turned on', () => {
      vi.useFakeTimers()
      const { container, rerender } = render(seriesChart(Chart, rows, {}))
      finishAnimation()
      expect(legendLabels(container)).toEqual(['East', 'North', 'South'])

      rerender(seriesChart(Chart, rows, { sortSeries: true }))
      finishAnimation()

      expect(legendLabels(container)).toEqual(['South', 'East', 'North'])
      expect(legendColor(container, 'South')).toBe('#111111')
      expect(seriesColors(container)).toEqual(['#111111', '#222222', '#333333'])
    })
  })

  describe('LineChart in comparison mode', () => {
    // North appears first but is small; South is the largest over both periods.
    const comparisonRows = [0, 1].flatMap((periodIndex) => [0, 1].flatMap((dayIndex) => [
      { 'Sales.date': `202${4 - periodIndex}-01-0${dayIndex + 1}`, 'Sales.region': 'North', 'Sales.revenue': 1, __periodIndex: periodIndex, __periodDayIndex: dayIndex, __period: `202${4 - periodIndex}` },
      { 'Sales.date': `202${4 - periodIndex}-01-0${dayIndex + 1}`, 'Sales.region': 'South', 'Sales.revenue': 100, __periodIndex: periodIndex, __periodDayIndex: dayIndex, __period: `202${4 - periodIndex}` },
    ]))
    const comparisonQuery: CubeQuery = {
      measures: ['Sales.revenue'],
      dimensions: ['Sales.region'],
      timeDimensions: [{ dimension: 'Sales.date', granularity: 'day', compareDateRange: [['2024-01-01', '2024-01-02'], ['2023-01-01', '2023-01-02']] }],
    }

    function comparisonChart(displayConfig: ChartDisplayConfig) {
      return (
        <LineChart
          data={comparisonRows}
          chartConfig={{ xAxis: ['Sales.date'], yAxis: ['Sales.revenue'], series: ['Sales.region'] }}
          queryObject={comparisonQuery}
          displayConfig={displayConfig}
          colorPalette={palette}
        />
      )
    }

    it('lists and colours the series groups largest first, Current before Prior, when on', () => {
      const { container } = render(comparisonChart({ sortSeries: true }))
      expect(legendLabels(container)).toEqual([
        'South - revenue (Current)',
        'South - revenue (Prior)',
        'North - revenue (Current)',
        'North - revenue (Prior)',
      ])
      expect(legendColor(container, 'South - revenue (Current)')).toBe('#111111')
      expect(legendColor(container, 'South - revenue (Prior)')).toBe('#222222')
      expect(legendColor(container, 'North - revenue (Current)')).toBe('#333333')
    })

    it('keeps the first-appearance colours when off', () => {
      const { container } = render(comparisonChart({}))
      expect(legendColor(container, 'North - revenue (Current)')).toBe('#111111')
      expect(legendColor(container, 'North - revenue (Prior)')).toBe('#222222')
      expect(legendColor(container, 'South - revenue (Current)')).toBe('#333333')
    })
  })

  describe('stacked BarChart on a mounted chart', () => {
    it('stacks the largest series at the bottom when a refresh changes the ranking', () => {
      vi.useFakeTimers()
      const displayConfig: ChartDisplayConfig = { sortSeries: true, stackType: 'normal' }
      const { container, rerender } = render(seriesChart(BarChart, rows, displayConfig))
      finishAnimation()
      expect(stackColorsBottomUp(container, 0)).toEqual(['#111111', '#222222', '#333333'])

      rerender(seriesChart(BarChart, refreshedRows, displayConfig))
      finishAnimation()

      expect(stackColorsBottomUp(container, 0)).toEqual(['#111111', '#222222', '#333333'])
      expect(stackColorsBottomUp(container, 1)).toEqual(['#111111', '#222222', '#333333'])
      expect(legendLabels(container)).toEqual(['North', 'East', 'South'])
    })
  })

  describe('PieChart', () => {
    function renderPie(displayConfig: ChartDisplayConfig, features?: { sortSeries?: boolean }) {
      const chart = <PieChart data={pieRows} chartConfig={pieConfig} displayConfig={displayConfig} colorPalette={palette} />
      return render(features ? <CubeFeaturesProvider features={features}>{chart}</CubeFeaturesProvider> : chart)
    }

    it('colours slices in row order with an A–Z legend when off', async () => {
      const { container } = renderPie({})
      await waitFor(() => expect(legendLabels(container)).toEqual(['East', 'North', 'South']))
      expect(legendColor(container, 'North')).toBe('#111111')
      expect(legendColor(container, 'South')).toBe('#222222')
    })

    it('orders slices and legend largest first when on', async () => {
      const { container } = renderPie({ sortSeries: true })
      await waitFor(() => expect(legendLabels(container)).toEqual(['South', 'East', 'North']))
      expect(legendColor(container, 'South')).toBe('#111111')
      expect(legendColor(container, 'North')).toBe('#333333')
    })

    it('follows features.sortSeries when the chart has no value', async () => {
      const { container } = renderPie({}, { sortSeries: true })
      await waitFor(() => expect(legendLabels(container)).toEqual(['South', 'East', 'North']))
    })
  })

  describe('buildTreemapData', () => {
    const treemapConfig = { xAxis: ['Sales.region'], yAxis: ['Sales.revenue'] }

    it('keeps row order and colours when off', () => {
      const result = buildTreemapData(pieRows, treemapConfig, undefined, palette)
      expect(result?.treemapData.map((tile) => [tile.name, tile.fill])).toEqual([
        ['North', '#111111'],
        ['South', '#222222'],
        ['East', '#333333'],
      ])
    })

    it('orders tiles largest first and gives the largest the first colour when on', () => {
      const result = buildTreemapData(pieRows, treemapConfig, undefined, palette, true)
      expect(result?.treemapData.map((tile) => [tile.name, tile.fill])).toEqual([
        ['South', '#111111'],
        ['East', '#222222'],
        ['North', '#333333'],
      ])
    })

    it('orders auto-detected tiles largest first when on', () => {
      const legacyRows = [
        { name: 'North', size: 10 },
        { name: 'South', size: 25 },
        { name: 'East', size: 10 },
      ]
      const result = buildTreemapData(legacyRows, undefined, undefined, palette, true)
      expect(result?.treemapData.map((tile) => [tile.name, tile.fill])).toEqual([
        ['South', '#111111'],
        ['North', '#222222'],
        ['East', '#333333'],
      ])
    })
  })

  describe('chart config toggle', () => {
    function renderToggle(displayConfig: ChartDisplayConfig, features: { sortSeries?: boolean }) {
      const onChange = vi.fn()
      render(
        <CubeFeaturesProvider features={features}>
          <DisplayOptionControl option={sortSeriesDisplayOption} displayConfig={displayConfig} onDisplayConfigChange={onChange} />
        </CubeFeaturesProvider>
      )
      return { checkbox: screen.getByRole('checkbox'), onChange }
    }

    it('shows the host default while the chart has no value', () => {
      expect(renderToggle({}, { sortSeries: true }).checkbox).toBeChecked()
    })

    it('shows the chart value over the host default', () => {
      expect(renderToggle({ sortSeries: false }, { sortSeries: true }).checkbox).not.toBeChecked()
    })

    it('saves only the clicked value into the chart config', async () => {
      const user = userEvent.setup()
      const { checkbox, onChange } = renderToggle({ showLegend: true }, { sortSeries: true })
      await user.click(checkbox)
      expect(onChange).toHaveBeenCalledWith({ showLegend: true, sortSeries: false })
    })
  })
})
