import React, { useContext, useState, useMemo } from 'react'
import { useTranslation } from '../../hooks/useTranslation.js'
import { PieChart as RechartsPieChart, Pie, Cell, Legend } from 'recharts'
import ChartContainer from './ChartContainer.js'
import ChartTooltip from './ChartTooltip.js'
import { ChartEmptyState, ChartConfigError, ChartRenderError } from './ChartStates.js'
import { resolveChartAxisFields } from './chartAxisResolution.js'
import { CHART_COLORS } from '../../utils/chartConstants.js'
import { transformChartDataWithSeries, formatTimeValue, getFieldGranularity, formatAxisValue, formatNumericValue } from '../../utils/chartUtils.js'
import { getDimensionCategories, getCategory, type CategoryEntries } from '../../utils/dimensionCategories.js'
import { CubeMetaContext } from '../../providers/CubeMetaContext.js'
import { useCubeFieldLabel } from '../../hooks/useCubeFieldLabel.js'
import type { ChartProps, CubeQuery } from '../../types.js'

interface PieSlice {
  name: string
  value: number
  label?: string
  color?: string
  categoryValue?: string | null
}

/**
 * Build pie slices from query data, supporting both series-based (dimension
 * slices) and standard measure-based pies. Returns the slices that survive
 * value filtering plus the pre-filter count (so the caller can explain how
 * many points were dropped). Pure — extracted to keep `PieChart` simple.
 */
function buildPieData(
  data: any[],
  xField: string,
  yAxisFields: string[],
  seriesFields: string[],
  queryObject: CubeQuery | undefined,
  getFieldLabel: (field: string) => string,
  { categories, paletteColors }: {
    categories?: CategoryEntries
    paletteColors: readonly string[]
  }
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
          pieData.push({ name: String(key), value: firstRow[key] })
        }
      })
    }
  } else {
    // Standard measure-based pie chart
    const granularity = getFieldGranularity(queryObject, xField)
    pieData = data.map(item => {
      const rawValue: unknown = item[xField]
      const categoryValue = categories && (typeof rawValue === 'string' || rawValue === null) ? rawValue : undefined
      let label = categoryValue ?? (formatTimeValue(rawValue, granularity) || String(rawValue) || 'Unknown')
      if (typeof rawValue === 'boolean') {
        label = rawValue ? 'Active' : 'Inactive'
      } else if (categoryValue === undefined && (label === 'true' || label === 'false')) {
        label = label === 'true' ? 'Active' : 'Inactive'
      }
      const category = getCategory(categories, rawValue, paletteColors)
      return {
        // Recharts keys the legend by name. Encode strings and null distinctly.
        name: categoryValue === undefined ? label : JSON.stringify(categoryValue),
        categoryValue,
        label: category?.label ?? label,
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

  return { pieData, originalLength }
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
      { categories: getDimensionCategories(metadata?.meta, xField, metadata?.dimensionAnnotations), paletteColors }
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

    const labels = new Map(pieData.map(slice => [slice.name, slice.label ?? slice.name]))
    const getSliceLabel = (name: string | undefined) => name === undefined ? name : labels.get(name) ?? name
  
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
              `${getSliceLabel(name)} ${((percent || 0) * 100).toFixed(0)}%`
            : undefined}
            cursor={drillEnabled ? 'pointer' : undefined}
            onClick={(sliceData: any, _index: number, event: React.MouseEvent) => {
              if (onDataPointClick && drillEnabled && sliceData) {
                const xValue = sliceData.categoryValue === undefined ? sliceData.name : sliceData.categoryValue
                if (xValue === null || xValue === '') return
                onDataPointClick({
                  dataPoint: sliceData,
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
                fill={entry.color ?? (paletteColors[index % paletteColors.length] || CHART_COLORS[index % CHART_COLORS.length])}
                fillOpacity={hoveredLegend ? (hoveredLegend === pieData[index].name ? 1 : 0.3) : 1}
              />
            ))}
          </Pie>
          {safeDisplayConfig.showTooltip && (
            <ChartTooltip
              formatter={(value, name: string) => [
                safeDisplayConfig.leftYAxisFormat
                  ? formatAxisValue(value, safeDisplayConfig.leftYAxisFormat)
                  : formatNumericValue(value),
                getSliceLabel(name)
              ]}
            />
          )}
          {safeDisplayConfig.showLegend && (
            <Legend 
              wrapperStyle={{ fontSize: '12px', paddingTop: '10px' }}
              iconType="circle"
              iconSize={8}
              layout="horizontal"
              align="center"
              verticalAlign="bottom"
              formatter={getSliceLabel}
              onMouseEnter={(o) => setHoveredLegend(String(o.value || ''))}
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
