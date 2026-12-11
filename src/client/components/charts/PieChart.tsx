import React, { useContext, useState, useMemo } from 'react'
import { useTranslation } from '../../hooks/useTranslation.js'
import { PieChart as RechartsPieChart, Pie, Cell, Legend } from 'recharts'
import ChartContainer from './ChartContainer.js'
import ChartTooltip from './ChartTooltip.js'
import { ChartEmptyState, ChartConfigError, ChartRenderError } from './ChartStates.js'
import { resolveChartAxisFields } from './chartAxisResolution.js'
import { CHART_COLORS } from '../../utils/chartConstants.js'
import { transformChartDataWithSeries, formatTimeValue, getFieldGranularity, formatAxisValue } from '../../utils/chartUtils.js'
import { getDimensionCategories, getCategory, isHexColor, type CategoryEntries } from '../../utils/dimensionCategories.js'
import { CubeMetaContext } from '../../providers/CubeMetaContext.js'
import { useCubeFieldLabel } from '../../hooks/useCubeFieldLabel.js'
import { useSortSeries } from '../../hooks/useSortSeries.js'
import type { ChartProps, CubeQuery } from '../../types.js'

interface PieSlice {
  name: string
  legendKey: string
  xValue: string | number | bigint | null
  value: number
  color?: string
}

/**
 * Build pie slices from query data, supporting both series-based (dimension
 * slices) and standard measure-based pies. Returns the slices that survive
 * value filtering plus the pre-filter count (so the caller can explain how
 * many points were dropped). With `sortSeries` the slices are ordered largest
 * first (ties keep their order), so the largest gets the first palette colour.
 * Pure — extracted to keep `PieChart` simple.
 */
function buildPieData(
  data: any[],
  xField: string,
  yAxisFields: string[],
  seriesFields: string[],
  queryObject: CubeQuery | undefined,
  getFieldLabel: (field: string) => string,
  { categories, paletteColors, unknownLabel }: {
    categories?: CategoryEntries
    paletteColors: readonly string[]
    unknownLabel: string
  },
  sortSeries = false
): { pieData: PieSlice[]; originalLength: number } {
  let pieData: PieSlice[]

  if (seriesFields.length > 0) {
    // Use series-based transformation for dimension-based pie slices
    const { data: chartData } = transformChartDataWithSeries(
      data,
      xField,
      yAxisFields,
      queryObject,
      seriesFields,
      getFieldLabel
    )

    // Convert series data to pie format
    pieData = []
    if (chartData.length > 0) {
      const firstRow = chartData[0]
      Object.keys(firstRow).forEach(key => {
        if (key !== 'name' && typeof firstRow[key] === 'number') {
          pieData.push({ name: key, legendKey: key, xValue: key, value: firstRow[key] })
        }
      })
    }
  } else {
    // Standard measure-based pie chart
    const granularity = getFieldGranularity(queryObject, xField)
    pieData = data.map(item => {
      const rawValue: unknown = item[xField]
      const categoryValue = categories && (
        rawValue === null || typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'bigint'
      ) ? rawValue : undefined
      let label = unknownLabel
      if (rawValue !== '' && rawValue != null) {
        label = categoryValue !== undefined ? String(categoryValue) : formatTimeValue(rawValue, granularity)
      }
      if (typeof rawValue === 'boolean') {
        label = rawValue ? 'Active' : 'Inactive'
      } else if (categoryValue === undefined && (label === 'true' || label === 'false')) {
        label = label === 'true' ? 'Active' : 'Inactive'
      }
      const category = getCategory(categories, rawValue, paletteColors)
      let legendKey = label
      if (typeof rawValue === 'string' || rawValue === null) {
        legendKey = JSON.stringify(rawValue)
      } else if (typeof rawValue === 'number' || typeof rawValue === 'bigint') {
        legendKey = `${typeof rawValue}:${rawValue}`
      }
      let xValue: PieSlice['xValue'] = categoryValue ?? label
      if (rawValue == null) xValue = null
      else if (rawValue === '') xValue = ''
      return {
        name: category?.label ?? label,
        legendKey,
        xValue,
        color: category?.color,
        value: typeof item[yAxisFields[0]] === 'string'
          ? parseFloat(item[yAxisFields[0]])
          : (item[yAxisFields[0]] || 0)
      }
    })
  }

  // Filter out invalid values (null, undefined, NaN, or non-positive)
  const originalLength = pieData.length
  pieData = pieData.filter(item =>
    item.value != null &&
    !isNaN(item.value) &&
    item.value !== 0 &&
    item.value > 0
  )
  if (sortSeries) pieData.sort((a, b) => b.value - a.value)

  return { pieData, originalLength }
}

function getPieColors(slices: PieSlice[], paletteColors: readonly string[]): string[] {
  const reserved = new Set(slices.flatMap(({ color }) => color ? [color.toLowerCase()] : []))
  if (reserved.size === 0) {
    return slices.map((_, index) =>
      paletteColors[index % paletteColors.length] || CHART_COLORS[index % CHART_COLORS.length]
    )
  }

  const palette = paletteColors.filter(isHexColor)
  const fallback = palette.length > 0 && palette.length === paletteColors.length ? palette : CHART_COLORS
  const available = palette.filter(color => {
    const key = color.toLowerCase()
    if (reserved.has(key)) return false
    reserved.add(key)
    return true
  })
  const unreserved = available.length > 0 ? available : fallback.filter(color => !reserved.has(color.toLowerCase()))
  const automaticColors = unreserved.length > 0 ? unreserved : fallback
  let next = 0
  return slices.map(({ color }, index) => color ?? (automaticColors[next++ % automaticColors.length] || CHART_COLORS[index % CHART_COLORS.length]))
}

const PieChart = React.memo(function PieChart({
  data,
  chartConfig,
  displayConfig = {},
  queryObject,
  height = "100%",
  colorPalette,
  onDataPointClick,
  drillEnabled
}: ChartProps) {
  const { t } = useTranslation()
  const [hoveredLegend, setHoveredLegend] = useState<string | null>(null)
  // Use specialized hook to avoid re-renders from unrelated context changes
  const getFieldLabel = useCubeFieldLabel()
  const metadata = useContext(CubeMetaContext)
  const sortSeries = useSortSeries(displayConfig)

  // Resolve + validate axis fields (hooks-first to satisfy React rules)
  const { xAxisField, yAxisFields, seriesFields, errorCode } = useMemo(
    () => resolveChartAxisFields(chartConfig),
    [chartConfig]
  )

  try {
    const safeDisplayConfig = {
      showLegend: displayConfig?.showLegend ?? true,
      showTooltip: displayConfig?.showTooltip ?? true,
      leftYAxisFormat: displayConfig?.leftYAxisFormat,
      innerRadius: displayConfig?.innerRadius || '0%'
    }

    if (!data || data.length === 0) {
      return <ChartEmptyState height={height} hint={t('chart.runtime.noDataHint.pie')} />
    }

    if (errorCode) {
      // Pie surfaces a pie-specific message for the "invalid config" case
      const hintKey = errorCode === 'axisInvalid'
        ? 'chart.runtime.configErrorHint.pieAxis'
        : 'chart.runtime.configErrorHint.axisFields'
      return <ChartConfigError height={height} hint={t(hintKey)} />
    }

    // The errorCode guard above guarantees xAxisField is defined here
    const xField = xAxisField as string
    const paletteColors = colorPalette?.colors ?? []

    const { pieData, originalLength } = buildPieData(
      data,
      xField,
      yAxisFields,
      seriesFields,
      queryObject,
      getFieldLabel,
      {
        categories: getDimensionCategories(metadata?.meta, xField, metadata?.dimensionAnnotations),
        paletteColors,
        unknownLabel: t('chart.runtime.unknownValue')
      },
      sortSeries
    )

    if (pieData.length === 0) {
      return (
        <ChartEmptyState
          height={height}
          titleKey="chart.runtime.noValidData"
          hint={
            originalLength > 0
              ? `Filtered out ${originalLength} data points (zero or invalid values)`
              : 'No data points to display in pie chart'
          }
        />
      )
    }

    const hoveredSliceExists = pieData.some(slice => slice.legendKey === hoveredLegend)
    const sliceColors = getPieColors(pieData, paletteColors)
  
    return (
      <ChartContainer height={height}>
        <RechartsPieChart accessibilityLayer={false}>
          <Pie
            data={pieData}
            cx="50%"
            cy="50%"
            innerRadius={safeDisplayConfig.innerRadius !== '0%' ? safeDisplayConfig.innerRadius : undefined}
            outerRadius="70%"
            dataKey="value"
            label={!safeDisplayConfig.showLegend ? ({ name, percent }) =>
              `${name} ${((percent || 0) * 100).toFixed(0)}%`
            : undefined}
            cursor={drillEnabled ? 'pointer' : undefined}
            onClick={(sliceData, index, event) => {
              const xValue = pieData[index]?.xValue
              if (onDataPointClick && drillEnabled && xValue != null && xValue !== '') {
                onDataPointClick({
                  dataPoint: { ...sliceData },
                  clickedField: yAxisFields[0],
                  xValue,
                  position: { x: event.clientX, y: event.clientY },
                  nativeEvent: event
                })
              }
            }}
          >
            {pieData.map((entry, index) => (
              <Cell
                key={`cell-${index}`}
                fill={sliceColors[index]}
                fillOpacity={hoveredSliceExists && entry.legendKey !== hoveredLegend ? 0.3 : 1}
              />
            ))}
          </Pie>
          {safeDisplayConfig.showTooltip && (
            <ChartTooltip
              formatter={safeDisplayConfig.leftYAxisFormat
                ? (value, name) => [formatAxisValue(value, safeDisplayConfig.leftYAxisFormat), name]
                : undefined}
            />
          )}
          {safeDisplayConfig.showLegend && (
            <Legend
              {...(sortSeries ? { itemSorter: null } : {})}
              wrapperStyle={{ fontSize: '12px', paddingTop: '10px' }}
              iconType="circle"
              iconSize={8}
              layout="horizontal"
              align="center"
              verticalAlign="bottom"
              onMouseEnter={({ payload }) => {
                const key = payload && 'legendKey' in payload ? payload.legendKey : undefined
                setHoveredLegend(typeof key === 'string' ? key : null)
              }}
              onMouseLeave={() => setHoveredLegend(null)}
            />
          )}
        </RechartsPieChart>
      </ChartContainer>
    )
  } catch (error) {
    return <ChartRenderError height={height} chartType="Pie Chart" error={error} />
  }
})

export default PieChart
