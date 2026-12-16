import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  selectBestChartType,
  shouldAutoSwitchChartType,
  getSmartChartDefaults,
  getChartAvailability,
  getAllChartAvailability,
  resolveChartSwitch,
  type CardChart,
  type ChartSwitchContext,
} from '../../../src/client/shared/chartDefaults'
import { chartPluginRegistry } from '../../../src/client/charts/chartPlugin'
import type { ChartConfigBuildContext, ChartTypeConfig } from '../../../src/client/charts/chartConfigs'
import type { ChartAxisConfig, ChartDisplayConfig } from '../../../src/client/types'
import type { MetricItem, BreakdownItem } from '../../../src/client/components/AnalysisBuilder/types'

const count: MetricItem = { id: 'm1', field: 'Employees.count', label: 'A' }
const department: BreakdownItem = { id: 'b1', field: 'Employees.departmentName', isTimeDimension: false }
const createdAt: BreakdownItem = {
  id: 'b2',
  field: 'Employees.createdAt',
  isTimeDimension: true,
  granularity: 'month',
}

describe('selectBestChartType', () => {
  it('falls back to table when a dimension-only query does not fit the current type', () => {
    expect(selectBestChartType([], [department], 'bar')).toBe('table')
  })

  it('keeps the current type when the table fallback is hidden', () => {
    expect(selectBestChartType([], [department], 'bar', ['table'])).toBe('bar')
  })

  it('switches to line when a measure over time does not fit the current type', () => {
    expect(selectBestChartType([count], [createdAt], 'bubble')).toBe('line')
  })

  it('keeps the current type when line is hidden', () => {
    expect(selectBestChartType([count], [createdAt], 'bubble', ['line'])).toBe('bubble')
  })

  it('keeps the current type when kpiNumber is hidden for a measure-only query', () => {
    expect(selectBestChartType([count], [], 'bar', ['kpiNumber'])).toBe('bar')
  })

  it('keeps a hidden current type that still fits the query', () => {
    expect(selectBestChartType([], [department], 'table', ['table'])).toBe('table')
  })
})

describe('shouldAutoSwitchChartType', () => {
  it('recommends table for a dimension-only query', () => {
    expect(shouldAutoSwitchChartType([], [department], 'bar', false)).toBe('table')
  })

  it('recommends no switch when the only candidate is hidden', () => {
    expect(shouldAutoSwitchChartType([], [department], 'bar', false, ['table'])).toBeNull()
  })

  it('recommends no switch from a manual choice when the only candidate is hidden', () => {
    expect(shouldAutoSwitchChartType([], [department], 'bar', true, ['table'])).toBeNull()
  })
})

describe('getSmartChartDefaults', () => {
  it('returns table for a dimension-only query', () => {
    expect(getSmartChartDefaults([], [department], 'bar').chartType).toBe('table')
  })

  it('keeps the current type when the best type is hidden', () => {
    expect(getSmartChartDefaults([], [department], 'bar', ['table']).chartType).toBe('bar')
  })
})

describe('getSmartChartDefaults with a chart that defines buildChartConfig', () => {
  const pivotConfig: ChartAxisConfig = {
    xAxis: ['Employees.departmentName'],
    series: ['Employees.createdAt'],
    yAxis: ['Employees.count'],
  }

  const allFieldsAsColumns = ({ metrics, breakdowns }: ChartConfigBuildContext): ChartAxisConfig => ({
    xAxis: [...breakdowns.map((b) => b.field), ...metrics.map((m) => m.field)],
  })

  function registerChart(type: string, buildChartConfig?: ChartTypeConfig['buildChartConfig']) {
    chartPluginRegistry.register({
      type,
      label: type,
      config: { dropZones: [], buildChartConfig },
      component: () => null,
    })
  }

  afterEach(() => {
    for (const type of chartPluginRegistry.getCustomTypes()) {
      chartPluginRegistry.unregister(type)
    }
  })

  it('uses the default rule for a custom chart without buildChartConfig', () => {
    registerChart('customTable')

    expect(getSmartChartDefaults([count], [department, createdAt], 'customTable')).toEqual({
      chartType: 'customTable',
      chartConfig: { xAxis: ['Employees.departmentName'], yAxis: ['Employees.count'] },
    })
  })

  it('uses the buildChartConfig of a custom chart over the default rule', () => {
    registerChart('customTable', allFieldsAsColumns)

    expect(getSmartChartDefaults([count], [department, createdAt], 'customTable')).toEqual({
      chartType: 'customTable',
      chartConfig: { xAxis: ['Employees.departmentName', 'Employees.createdAt', 'Employees.count'] },
    })
  })

  it('uses the buildChartConfig of a custom chart that overrides a built-in chart', () => {
    registerChart('bar', allFieldsAsColumns)

    expect(getSmartChartDefaults([count], [department], 'bar').chartConfig).toEqual({
      xAxis: ['Employees.departmentName', 'Employees.count'],
    })
  })

  it('passes the previous chart to buildChartConfig', () => {
    const buildChartConfig = vi.fn(allFieldsAsColumns)
    registerChart('customTable', buildChartConfig)

    getSmartChartDefaults([count], [department, createdAt], 'customTable', [], {
      chartType: 'customPivot',
      chartConfig: pivotConfig,
    })

    expect(buildChartConfig).toHaveBeenCalledExactlyOnceWith({
      metrics: [count],
      breakdowns: [department, createdAt],
      timeDimension: createdAt,
      dimension: department,
      dimensions: [department],
      previousChartType: 'customPivot',
      previousChartConfig: pivotConfig,
    })
  })

  it('passes no previous chart to buildChartConfig when there is none', () => {
    const buildChartConfig = vi.fn(allFieldsAsColumns)
    registerChart('customTable', buildChartConfig)

    getSmartChartDefaults([count], [department], 'customTable')

    expect(buildChartConfig).toHaveBeenCalledExactlyOnceWith({
      metrics: [count],
      breakdowns: [department],
      timeDimension: undefined,
      dimension: department,
      dimensions: [department],
      previousChartType: undefined,
      previousChartConfig: undefined,
    })
  })

  it('keeps the built-in rule of a built-in chart when a previous chart is given', () => {
    expect(
      getSmartChartDefaults([count], [department], 'table', [], {
        chartType: 'customPivot',
        chartConfig: pivotConfig,
      }).chartConfig
    ).toEqual({ xAxis: ['Employees.departmentName', 'Employees.count'] })
  })
})

describe('chart availability with the current chart', () => {
  const pivotConfig: ChartAxisConfig = {
    xAxis: ['Employees.departmentName'],
    series: ['Employees.createdAt'],
    yAxis: ['Employees.count'],
  }
  const refused = { available: false, reason: 'Too many pivot fields' }

  function registerChart(isAvailable: NonNullable<ChartTypeConfig['isAvailable']>) {
    chartPluginRegistry.register({
      type: 'pivotChart',
      label: 'Pivot chart',
      config: { dropZones: [], isAvailable },
      component: () => null,
    })
  }

  afterEach(() => {
    for (const type of chartPluginRegistry.getCustomTypes()) {
      chartPluginRegistry.unregister(type)
    }
  })

  it('passes the current chart type and config to isAvailable', () => {
    const isAvailable = vi.fn(() => ({ available: true }))
    registerChart(isAvailable)

    getChartAvailability('pivotChart', [count], [department, createdAt], {
      chartType: 'table',
      chartConfig: pivotConfig,
    })

    expect(isAvailable).toHaveBeenCalledExactlyOnceWith({
      measureCount: 1,
      dimensionCount: 2,
      timeDimensionCount: 1,
      chartType: 'table',
      chartConfig: pivotConfig,
    })
  })

  it('passes only the field counts to isAvailable without a current chart', () => {
    const isAvailable = vi.fn(() => ({ available: true }))
    registerChart(isAvailable)

    getChartAvailability('pivotChart', [count], [department, createdAt])

    expect(isAvailable).toHaveBeenCalledExactlyOnceWith({
      measureCount: 1,
      dimensionCount: 2,
      timeDimensionCount: 1,
    })
  })

  it('returns the refusal of a chart that cannot take over the current chart', () => {
    registerChart(({ chartType }) => (chartType === 'table' ? refused : { available: true }))

    const availability = getAllChartAvailability([count], [department, createdAt], {
      chartType: 'table',
      chartConfig: pivotConfig,
    })

    expect(availability.pivotChart).toEqual(refused)
  })
})

describe('availability context of the card', () => {
  const linkTableConfig: ChartAxisConfig = { xAxis: ['Employees.departmentName', 'Employees.count'] }
  const withRowLink: ChartDisplayConfig = { rowLink: { urlTemplate: '/employees/{{Employees.departmentName}}' } }

  afterEach(() => {
    for (const type of chartPluginRegistry.getCustomTypes()) {
      chartPluginRegistry.unregister(type)
    }
  })

  function registerLinkTable() {
    chartPluginRegistry.register({
      type: 'linkTable',
      label: 'Link table',
      config: {
        dropZones: [],
        isAvailable: ({ displayConfig }) =>
          displayConfig?.rowLink ? { available: true } : { available: false, reason: 'Set a row link' },
      },
      component: () => null,
    })
  }

  it('keeps a chart whose isAvailable accepts the display config of the card', () => {
    registerLinkTable()

    expect(
      shouldAutoSwitchChartType([count], [department], 'linkTable', false, [], {
        chartType: 'linkTable',
        chartConfig: linkTableConfig,
        displayConfig: withRowLink,
        metadataPending: false,
      })
    ).toBeNull()
  })

  it('keeps the chart type in the smart defaults when isAvailable accepts the display config of the card', () => {
    registerLinkTable()

    expect(
      getSmartChartDefaults([count], [department], 'linkTable', [], undefined, {
        chartType: 'linkTable',
        chartConfig: linkTableConfig,
        displayConfig: withRowLink,
        metadataPending: false,
      }).chartType
    ).toBe('linkTable')
  })
})

describe('resolveChartSwitch', () => {
  const barChart: CardChart = {
    chartType: 'bar',
    chartConfig: { xAxis: ['Employees.departmentName'], yAxis: ['Employees.count'] },
    displayConfig: { showLegend: true },
  }
  const tableConfig: ChartAxisConfig = { xAxis: ['Employees.departmentName', 'Employees.count'] }
  const context: ChartSwitchContext = {
    metrics: [count],
    breakdowns: [department],
    query: { measures: ['Employees.count'], dimensions: ['Employees.departmentName'] },
    metadata: null,
    metadataPending: false,
  }

  function registerChart(type: string, config: Partial<ChartTypeConfig>) {
    chartPluginRegistry.register({
      type,
      label: type,
      config: { dropZones: [], buildChartConfig: () => tableConfig, ...config },
      component: () => null,
    })
  }

  afterEach(() => {
    for (const type of chartPluginRegistry.getCustomTypes()) {
      chartPluginRegistry.unregister(type)
    }
  })

  it('builds the axes of the chart type the switch goes to when that chart is not available', () => {
    registerChart('linkTable', { isAvailable: () => ({ available: false, reason: 'Set a row link' }) })

    expect(resolveChartSwitch(barChart, 'linkTable', context)).toEqual({
      chartType: 'linkTable',
      chartConfig: tableConfig,
      displayConfig: { showLegend: true },
    })
  })

  it('passes the display config from onChartTypeDeselected to onChartTypeSelected', () => {
    const onChartTypeSelected = vi.fn(
      ({ displayConfig }: { displayConfig: ChartDisplayConfig }): ChartDisplayConfig => ({ ...displayConfig, hideHeader: true })
    )
    registerChart('legacyTable', { onChartTypeDeselected: (displayConfig) => ({ ...displayConfig, showGrid: false }) })
    registerChart('customTable', { onChartTypeSelected })
    const legacyChart: CardChart = { chartType: 'legacyTable', chartConfig: tableConfig, displayConfig: {} }

    expect(resolveChartSwitch(legacyChart, 'customTable', context)).toEqual({
      chartType: 'customTable',
      chartConfig: tableConfig,
      displayConfig: { showGrid: false, hideHeader: true },
    })
    expect(onChartTypeSelected).toHaveBeenCalledExactlyOnceWith({
      previousChartType: 'legacyTable',
      chartConfig: tableConfig,
      displayConfig: { showGrid: false },
      query: context.query,
      metadata: null,
      metadataPending: false,
    })
  })

  it('returns null when onChartTypeSelected cancels the switch', () => {
    registerChart('customTable', { onChartTypeSelected: () => undefined })

    expect(resolveChartSwitch(barChart, 'customTable', { ...context, metadataPending: true })).toBeNull()
  })

  it('uses the axes of the caller and passes them to onChartTypeSelected', () => {
    const aiConfig: ChartAxisConfig = { xAxis: ['Employees.count'] }
    const onChartTypeSelected = vi.fn(({ displayConfig }: { displayConfig: ChartDisplayConfig }) => displayConfig)
    registerChart('customTable', { onChartTypeSelected })

    expect(resolveChartSwitch(barChart, 'customTable', { ...context, chartConfig: aiConfig })).toEqual({
      chartType: 'customTable',
      chartConfig: aiConfig,
      displayConfig: { showLegend: true },
    })
    expect(onChartTypeSelected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chartConfig: aiConfig }))
  })

  it('does not run the hooks when the chart type does not change', () => {
    const onChartTypeSelected = vi.fn(() => undefined)
    const onChartTypeDeselected = vi.fn((displayConfig: ChartDisplayConfig) => displayConfig)
    registerChart('customTable', { onChartTypeSelected, onChartTypeDeselected })
    const customChart: CardChart = { chartType: 'customTable', chartConfig: {}, displayConfig: { hideHeader: true } }

    expect(resolveChartSwitch(customChart, 'customTable', context)).toEqual({
      chartType: 'customTable',
      chartConfig: tableConfig,
      displayConfig: { hideHeader: true },
    })
    expect(onChartTypeSelected).not.toHaveBeenCalled()
    expect(onChartTypeDeselected).not.toHaveBeenCalled()
  })
})
