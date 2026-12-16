import React, { useContext, useState, useMemo } from 'react'
import { useTranslation } from '../../hooks/useTranslation.js'
import { ComposedChart, XAxis, CartesianGrid } from 'recharts'
import ChartContainer from './ChartContainer.js'
import ChartTooltip from './ChartTooltip.js'
import { ChartEmptyState, ChartConfigError, ChartRenderError } from './ChartStates.js'
import { resolveChartAxisFields } from './chartAxisResolution.js'
import {
  getDualAxisInfo,
  getYAxisChartMargins,
  getCartesianXAxisProps,
  getLegendPaddingTop,
  withTargetData,
  renderDualYAxes,
  renderChartTargetLines,
  makeCartesianTooltipFormatter,
  renderHoverLegend
} from './chartScaffolding.js'
import { resolveStackMode, filterEmptyRows, resolveBarColoringMode } from './BarChart.helpers.js'
import { BarSeries } from './BarSeries.js'
import { makeTimeAxisTickFormatter } from './cartesianChartHelpers.js'
import { transformChartDataWithSeries } from '../../utils/chartUtils.js'
import { useCubeFieldLabel } from '../../hooks/useCubeFieldLabel.js'
import { CubeMetaContext } from '../../providers/CubeMetaContext.js'
import { createCategoryLabeler, getCategory, getDimensionCategories } from '../../utils/dimensionCategories.js'
import { useSortSeries } from '../../hooks/useSortSeries.js'
import type { ChartProps } from '../../types.js'

const BarChart = React.memo(function BarChart({
  data,
  chartConfig,
  displayConfig = {},
  queryObject,
  height = "100%",
  colorPalette,
  onDataPointClick,
  drillEnabled
}: ChartProps) {
  const { t, locale } = useTranslation()
  const [hoveredLegend, setHoveredLegend] = useState<string | null>(null)
  // Use specialized hook to avoid re-renders from unrelated context changes
  const getFieldLabel = useCubeFieldLabel()
  const metadata = useContext(CubeMetaContext)
  const sortSeries = useSortSeries(displayConfig)

  // Determine stacking from stackType (new) or stacked (legacy)
  const { shouldStack, isPercentStack } = resolveStackMode(displayConfig)

  const safeDisplayConfig = {
    showLegend: displayConfig?.showLegend ?? true,
    showGrid: displayConfig?.showGrid ?? true,
    showTooltip: displayConfig?.showTooltip ?? true
  }

  const showAllXLabels = displayConfig?.showAllXLabels ?? false

  // Extract axis format configs
  const leftYAxisFormat = displayConfig?.leftYAxisFormat
  const rightYAxisFormat = displayConfig?.rightYAxisFormat

  // Resolve + validate axis fields (hooks-first; early returns happen after all hooks)
  const { xAxisField, yAxisFields, seriesFields, errorCode } = useMemo(
    () => resolveChartAxisFields(chartConfig),
    [chartConfig]
  )
  const presentation = xAxisField && yAxisFields.length === 1 && seriesFields.length === 0
    ? getDimensionCategories(metadata?.meta, xAxisField, metadata?.dimensionAnnotations)
    : undefined

  // Transform data (will be empty arrays if config is invalid)
  const { data: transformedData, seriesKeys, categoryValues } = useMemo(() => {
    if (errorCode || !data || data.length === 0 || !xAxisField) {
      return { data: [], seriesKeys: [], categoryValues: undefined }
    }
    const result = transformChartDataWithSeries(
      data,
      xAxisField,
      yAxisFields,
      queryObject,
      seriesFields,
      getFieldLabel,
      { sortSeries }
    )
    return {
      ...result,
      categoryValues: presentation && new Map<Record<string, unknown>, unknown>(
        result.data.map((row, index) => [row, data[index][xAxisField]])
      )
    }
  }, [data, xAxisField, yAxisFields, queryObject, seriesFields, getFieldLabel, errorCode, presentation, sortSeries])

  // Dual Y-axis support: extract yAxisAssignment from chartConfig (memoized to prevent object recreation)
  const yAxisAssignment = useMemo(() =>
    chartConfig?.yAxisAssignment || {},
    [chartConfig?.yAxisAssignment]
  )

  // Build mapping from series key (label) to original field name
  const seriesKeyToField: Record<string, string> = useMemo(() => {
    const mapping: Record<string, string> = {}
    yAxisFields.forEach((field) => {
      const label = getFieldLabel(field)
      mapping[label] = field
    })
    return mapping
  }, [yAxisFields, getFieldLabel])

  // Dual Y-axis derivation (shared scaffolding)
  const axisInfo = getDualAxisInfo(yAxisFields, yAxisAssignment)
  const { hasRightAxis } = axisInfo

  // Null handling: Filter out data points where ALL measure values are null
  // This prevents rendering empty bars and makes the chart clearer
  const { chartData, skippedCount } = useMemo(
    () => filterEmptyRows(transformedData, seriesKeys),
    [transformedData, seriesKeys]
  )

  // Now handle early returns AFTER all hooks
  try {
    if (!data || data.length === 0) {
      return <ChartEmptyState height={height} hint={t('chart.runtime.noDataHint.bar')} />
    }

    if (errorCode) {
      return <ChartConfigError height={height} hint={t(`chart.runtime.configErrorHint.${errorCode}`)} />
    }

    // Determine stack offset for percentage stacking
    // Disable stacking when dual Y-axis is used (bars on different axes can't be stacked)
    const effectiveShouldStack = shouldStack && !hasRightAxis
    const effectiveIsPercentStack = isPercentStack && !hasRightAxis
    const stackOffset = effectiveIsPercentStack ? 'expand' as const : undefined

    // Resolve special per-bar colouring modes (positive/negative + colour-by-category)
    const { usePositiveNegativeColoring, useColorByCategory } =
      resolveBarColoringMode(seriesKeys, chartData, seriesFields.length)

    // Determine if legend will be shown
    const showLegend = safeDisplayConfig.showLegend

    // Use custom chart margins with extra space for Y-axis labels
    const chartMargins = getYAxisChartMargins(hasRightAxis)

    // Process target values and add to chart data
    const { spreadTargets, enhancedChartData } = withTargetData(chartData, displayConfig?.target)
    const rawCategories = categoryValues && chartData.map(row => categoryValues.get(row))
    const formatUnmappedLabel = presentation?.unmappedValueDisplay && rawCategories
      ? createCategoryLabeler(presentation, rawCategories)
      : undefined
    const categories = rawCategories?.map(value => ({
      value,
      ...getCategory(presentation, value, colorPalette?.colors, formatUnmappedLabel)
    }))
    const displayData = categories
      ? enhancedChartData.map((row, index) => ({ ...row, name: categories[index].label ?? row.name }))
      : enhancedChartData

    // Compact time ticks (`21:00`, `28 Nov`); the tooltip keeps the full label.
    const xAxisValues = displayData.map(row => row.name)
    const timeTickFormatter = makeTimeAxisTickFormatter(xAxisValues, queryObject, xAxisField, {
      locale,
      formatQuarter: (quarter: number, year: string) => t('chart.axis.quarterTick', { quarter, year })
    })
    const xAxisProps = getCartesianXAxisProps({
      values: xAxisValues,
      tickFormatter: timeTickFormatter,
      mode: displayConfig?.xAxisLabels,
      isTimeAxis: timeTickFormatter !== undefined,
      showAllLabels: showAllXLabels
    })

    // Validate transformed data
    if (!chartData || chartData.length === 0) {
      return (
        <ChartEmptyState
          height={height}
          titleKey="chart.runtime.noValidData"
          hint="No valid data points for bar chart after transformation"
        />
      )
    }

    return (
      <div className="dc:relative dc:w-full" style={{ height }}>
        <ChartContainer height={skippedCount > 0 ? `calc(100% - 20px)` : "100%"}>
          <ComposedChart
            key={sortSeries ? JSON.stringify(seriesKeys) : undefined}
            data={displayData}
            margin={chartMargins}
            stackOffset={stackOffset}
            accessibilityLayer={false}
          >
          {safeDisplayConfig.showGrid && (
            <CartesianGrid strokeDasharray="3 3" style={{ pointerEvents: 'none' }} />
          )}
          <XAxis
            dataKey="name"
            type="category"
            tick={xAxisProps.tick}
            tickFormatter={xAxisProps.tickFormatter}
            height={xAxisProps.height}
            interval={xAxisProps.interval}
            minTickGap={xAxisProps.minTickGap}
          />
          {renderDualYAxes(axisInfo, getFieldLabel, leftYAxisFormat, rightYAxisFormat, effectiveIsPercentStack)}
          {safeDisplayConfig.showTooltip && (
            <ChartTooltip
              formatter={makeCartesianTooltipFormatter({
                leftYAxisFormat,
                rightYAxisFormat,
                yAxisAssignment,
                resolveField: (name) => seriesKeyToField[name],
                isPercentStack: effectiveIsPercentStack
              })}
            />
          )}
          {renderHoverLegend({
            show: showLegend,
            iconType: 'rect',
            paddingTop: getLegendPaddingTop(xAxisProps.orientation, 25),
            onHover: setHoveredLegend,
            onLeave: () => setHoveredLegend(null),
            keepSeriesOrder: sortSeries
          })}
          {seriesKeys.map((seriesKey, index) => {
            // Look up the original field name to get its axis assignment
            const originalField = seriesKeyToField[seriesKey]
            const axisId = originalField && yAxisAssignment[originalField] === 'right' ? 'right' : 'left'
            return (
              <BarSeries
                key={seriesKey}
                seriesKey={seriesKey}
                index={index}
                originalField={originalField}
                axisId={axisId}
                stackId={effectiveShouldStack ? 'stack' : undefined}
                chartData={chartData}
                enhancedChartData={enhancedChartData}
                categories={categories}
                colorPalette={colorPalette}
                hoveredLegend={hoveredLegend}
                usePositiveNegativeColoring={usePositiveNegativeColoring}
                useColorByCategory={useColorByCategory}
                drillEnabled={drillEnabled}
                onDataPointClick={onDataPointClick}
              />
            )
          })}
          {renderChartTargetLines(spreadTargets)}
          </ComposedChart>
        </ChartContainer>
        {skippedCount > 0 && (
          <div className="dc:text-xs text-dc-text-muted dc:text-center dc:mt-1">
            {skippedCount} data point{skippedCount !== 1 ? 's' : ''} with no values hidden
          </div>
        )}
      </div>
    )
  } catch (error) {
    return <ChartRenderError height={height} chartType="Bar Chart" error={error} />
  }
})

export default BarChart
