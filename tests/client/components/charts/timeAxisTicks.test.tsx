/**
 * Line, Area and Bar charts on an hourly time dimension: the X axis gets
 * compact horizontal ticks and only the height they need, while the rows (and
 * so the tooltip) keep the full timestamp.
 */

import React from 'react'
import { render } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import LineChart from '../../../../src/client/components/charts/LineChart'
import AreaChart from '../../../../src/client/components/charts/AreaChart'
import BarChart from '../../../../src/client/components/charts/BarChart'
import { HORIZONTAL_AXIS_HEIGHT } from '../../../../src/client/components/charts/chartScaffolding'

const xAxisCalls: any[] = []
const chartRows: any[][] = []

// Charts render nothing at zero size in jsdom, so stand the containers in for
// plain wrappers and capture what each chart hands its X axis.
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  const Wrapper = ({ children, data }: { children?: React.ReactNode; data?: any[] }) => {
    if (data) chartRows.push(data)
    return <div>{children}</div>
  }
  const Nothing = () => null
  return {
    ...actual,
    ComposedChart: Wrapper,
    LineChart: Wrapper,
    XAxis: (props: any) => {
      xAxisCalls.push(props)
      return null
    },
    YAxis: Nothing,
    CartesianGrid: Nothing,
    Line: Nothing,
    Area: Nothing,
    Bar: Nothing,
    Cell: Nothing,
    Legend: Nothing,
    Tooltip: Nothing
  }
})

vi.mock('../../../../src/client/components/charts/ChartContainer', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('../../../../src/client/hooks/useCubeFieldLabel', () => ({
  useCubeFieldLabel: () => (field: string) => field.split('.').pop() || field
}))

// 24 hourly buckets from 21:00, so the window crosses midnight
const data = Array.from({ length: 24 }, (_, i) => ({
  'Events.timestamp': new Date(Date.UTC(2026, 10, 28, 21 + i)).toISOString(),
  'Events.count': i
}))
const queryObject = {
  measures: ['Events.count'],
  timeDimensions: [{ dimension: 'Events.timestamp', granularity: 'hour' }]
}
const chartConfig = { xAxis: ['Events.timestamp'], yAxis: ['Events.count'] }

const charts = [
  ['LineChart', LineChart],
  ['AreaChart', AreaChart],
  ['BarChart', BarChart]
] as const

function lastXAxis() {
  const props = xAxisCalls[xAxisCalls.length - 1]
  if (!props) throw new Error('XAxis was not rendered')
  return props
}

describe.each(charts)('%s time axis', (_name, Chart) => {
  beforeEach(() => {
    xAxisCalls.length = 0
    chartRows.length = 0
  })

  it('draws compact horizontal ticks with a one-line axis', () => {
    render(<Chart data={data} chartConfig={chartConfig} queryObject={queryObject} />)
    const axis = lastXAxis()
    expect(axis.height).toBe(HORIZONTAL_AXIS_HEIGHT)
    expect(axis.interval).toBe('preserveStartEnd')
    expect(axis.tickFormatter('2026-11-28 21:00', 0)).toBe('28 Nov, 21:00')
    expect(axis.tickFormatter('2026-11-28 22:00', 1)).toBe('22:00')
    expect(axis.tickFormatter('2026-11-29 00:00', 2)).toBe('29 Nov')
  })

  it('keeps the full timestamp on the rows the tooltip reads', () => {
    render(<Chart data={data} chartConfig={chartConfig} queryObject={queryObject} />)
    expect(lastXAxis().dataKey).toBe('name')
    const rows = chartRows[chartRows.length - 1]
    expect(rows[0].name).toBe('2026-11-28 21:00')
  })

  it('angles the labels when xAxisLabels is angled', () => {
    render(
      <Chart
        data={data}
        chartConfig={chartConfig}
        queryObject={queryObject}
        displayConfig={{ xAxisLabels: 'angled' }}
      />
    )
    const axis = lastXAxis()
    expect(axis.height).toBeGreaterThan(HORIZONTAL_AXIS_HEIGHT)
    expect(React.isValidElement(axis.tick)).toBe(true)
  })

  it('leaves a category axis unformatted', () => {
    const categoryData = [
      { 'Events.type': 'click', 'Events.count': 1 },
      { 'Events.type': 'view', 'Events.count': 2 }
    ]
    render(
      <Chart
        data={categoryData}
        chartConfig={{ xAxis: ['Events.type'], yAxis: ['Events.count'] }}
        queryObject={{ measures: ['Events.count'], dimensions: ['Events.type'] }}
      />
    )
    const axis = lastXAxis()
    expect(axis.tickFormatter).toBeUndefined()
    expect(axis.height).toBe(HORIZONTAL_AXIS_HEIGHT)
  })
})
