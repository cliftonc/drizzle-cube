import React, { useState, useMemo } from 'react'
import { useTranslation } from '../../hooks/useTranslation.js'
import { LineChart as RechartsLineChart, XAxis, CartesianGrid } from 'recharts'
import ChartContainer from './ChartContainer.js'
import ChartTooltip from './ChartTooltip.js'
import { ChartEmptyState, ChartConfigError, ChartRenderError } from './ChartStates.js'
import { resolveChartAxisFields } from './chartAxisResolution.js'
import {
  getDualAxisInfo,
  getYAxisChartMargins,
  getCartesianXAxisProps,
  getLegendPaddingTop,
  getPlotLeftOffset,
  withTargetData,
  renderDualYAxes,
  renderChartTargetLines,
  makeCartesianTooltipFormatter,
  renderHoverLegend
} from './chartScaffolding.js'
import {
  makeComparisonTickFormatter,
  makeTimeAxisTickFormatter,
  makeComparisonLabelFormatter,
  buildSeriesKeyToFieldMap,
  makeSeriesKeyResolver,
  buildTimeSeriesData,
  computeSeriesSummaries,
  makeAxisResolver,
  isTimeOrderedXAxis,
  renderLineSeries
} from './cartesianChartHelpers.js'
import ChartSummaryHeader from './ChartSummaryHeader.js'
import { useCubeFieldLabel } from '../../hooks/useCubeFieldLabel.js'
import { useSortSeries } from '../../hooks/useSortSeries.js'
import type { ChartProps } from '../../types.js'

const LineChart = React.memo(function LineChart({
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
  const sortSeries = useSortSeries(displayConfig)

  // Resolve + validate axis fields (hooks-first to satisfy React rules).
  // xAxisField is aliased; it is narrowed to a definite string after the
  // errorCode guard inside the render body below.
  const { xAxisField: resolvedXAxisField, yAxisFields, seriesFields, errorCode } = useMemo(
    () => resolveChartAxisFields(chartConfig),
    [chartConfig]
  )

  // Dual Y-axis support: extract yAxisAssignment from chartConfig (memoized to prevent object recreation)
  // MUST be called before any early returns to satisfy React hooks rules
  const yAxisAssignment = useMemo(() =>
    chartConfig?.yAxisAssignment || {},
    [chartConfig?.yAxisAssignment]
  )

  // Build mapping from series key (label) to original field name (memoized to prevent object recreation)
  // This is needed because seriesKeys use display labels, not field names
  // MUST be called before any early returns to satisfy React hooks rules
  const seriesKeyToField = useMemo(
    () => buildSeriesKeyToFieldMap(yAxisFields, getFieldLabel),
    [yAxisFields, getFieldLabel]
  )

  try {
    const safeDisplayConfig = {
      showLegend: displayConfig?.showLegend ?? true,
      showGrid: displayConfig?.showGrid ?? true,
      showTooltip: displayConfig?.showTooltip ?? true,
      connectNulls: displayConfig?.connectNulls ?? false
    }

    const showAllXLabels = displayConfig?.showAllXLabels ?? false

    // Extract axis format configs
    const leftYAxisFormat = displayConfig?.leftYAxisFormat
    const rightYAxisFormat = displayConfig?.rightYAxisFormat

    if (!data || data.length === 0) {
      return <ChartEmptyState height={height} hint={t('chart.runtime.noDataHint.line')} />
    }

    if (errorCode) {
      return <ChartConfigError height={height} hint={t(`chart.runtime.configErrorHint.${errorCode}`)} />
    }

    // The errorCode guard above guarantees xAxisField is defined here
    const xAxisField = resolvedXAxisField as string

    const priorPeriodStyle = displayConfig?.priorPeriodStyle || 'dashed'
    const priorPeriodOpacity = displayConfig?.priorPeriodOpacity ?? 0.5

    // Shape data (comparison overlay vs standard transform) via shared helper.
    const { chartData, seriesKeys, effectiveXAxisKey, hasComparisonData, periodLabels } =
      buildTimeSeriesData({ data, xAxisField, yAxisFields, seriesFields, queryObject, getFieldLabel, sortSeries })

    // Resolve series key → measure field, handling comparison suffixes
    // ("(Current)"/"(Prior)") and dimension prefixes ("DimValue - Label").
    const findFieldFromSeriesKey = makeSeriesKeyResolver(seriesKeyToField)

    // Dual Y-axis derivation + margins (shared scaffolding)
    const axisInfo = getDualAxisInfo(yAxisFields, yAxisAssignment)
    const { hasRightAxis } = axisInfo

    // Summary header: per-series current value + change since the start of the
    // window, derived from the data already fetched for the plot.
    const showSummary = displayConfig?.showSummary === true && seriesKeys.length > 0
    const summaries = showSummary
      ? computeSeriesSummaries(
          chartData,
          seriesKeys,
          colorPalette,
          makeAxisResolver(findFieldFromSeriesKey, yAxisAssignment),
          // In comparison mode the x key is a day index, which would read as
          // "since 0"; fall back to the generic wording there.
          hasComparisonData ? undefined : effectiveXAxisKey
        )
      : []

    // The summary carries the colour dots, so the bottom legend becomes redundant.
    const showLegend = safeDisplayConfig.showLegend && !showSummary

    // Use custom chart margins with extra space for Y-axis labels
    const chartMargins = getYAxisChartMargins(hasRightAxis)

    // Process target values and add to chart data
    const { spreadTargets, enhancedChartData } = withTargetData(chartData, displayConfig?.target)

    // Compact time ticks (`21:00`, `28 Nov`); the tooltip keeps the full label.
    const timeTickOptions = {
      locale,
      formatQuarter: (quarter: number, year: string) => t('chart.axis.quarterTick', { quarter, year })
    }
    const xAxisValues = enhancedChartData.map((row: any) => row?.[effectiveXAxisKey])
    const timeTickFormatter = hasComparisonData
      ? undefined
      : makeTimeAxisTickFormatter(xAxisValues, queryObject, xAxisField, timeTickOptions)
    const xAxisProps = getCartesianXAxisProps({
      values: xAxisValues,
      tickFormatter: hasComparisonData
        ? makeComparisonTickFormatter(hasComparisonData, chartData, queryObject, xAxisField, timeTickOptions)
        : timeTickFormatter,
      mode: displayConfig?.xAxisLabels,
      // Comparison ticks are the current period's dates, compact like a time axis.
      isTimeAxis: hasComparisonData || timeTickFormatter !== undefined,
      showAllLabels: showAllXLabels
    })

    // Validate transformed data
    if (!chartData || chartData.length === 0) {
      return (
        <ChartEmptyState
          height={height}
          titleKey="chart.runtime.noValidData"
          hint="No valid data points for line chart after transformation"
        />
      )
    }

    return (
      <div className="dc:relative dc:w-full dc:flex dc:flex-col" style={{ height }}>
        {showSummary && (
          <ChartSummaryHeader
            summaries={summaries}
            getSeriesLabel={(seriesKey) => seriesKey}
            valueFormat={leftYAxisFormat}
            rightValueFormat={rightYAxisFormat}
            showChange={isTimeOrderedXAxis(queryObject, xAxisField)}
            leftOffset={getPlotLeftOffset(hasRightAxis)}
          />
        )}
        {/* The header wraps, so its height is not knowable up front. Give the
            plot the remaining flex space rather than subtracting a constant
            that silently drifts out of sync once the header wraps. */}
        <div className={showSummary ? 'dc:flex-1 dc:min-h-0' : 'dc:contents'}>
        <ChartContainer height={showSummary ? '100%' : height} minHeight={showSummary ? 0 : undefined}>
        <RechartsLineChart
          key={sortSeries ? JSON.stringify(seriesKeys) : undefined}
          data={enhancedChartData}
          margin={chartMargins}
          accessibilityLayer={false}
        >
          {safeDisplayConfig.showGrid && (
            <CartesianGrid strokeDasharray="3 3" style={{ pointerEvents: 'none' }} />
          )}
          <XAxis
            dataKey={effectiveXAxisKey}
            type="category"
            tick={xAxisProps.tick}
            tickFormatter={xAxisProps.tickFormatter}
            height={xAxisProps.height}
            interval={xAxisProps.interval}
            minTickGap={xAxisProps.minTickGap}
          />
          {renderDualYAxes(axisInfo, getFieldLabel, leftYAxisFormat, rightYAxisFormat)}
          {safeDisplayConfig.showTooltip && (
            <ChartTooltip
              formatter={makeCartesianTooltipFormatter({
                leftYAxisFormat,
                rightYAxisFormat,
                yAxisAssignment,
                resolveField: findFieldFromSeriesKey
              })}
              labelFormatter={
                makeComparisonLabelFormatter(hasComparisonData, queryObject, xAxisField)
              }
            />
          )}
          {renderHoverLegend({
            show: showLegend,
            iconType: 'line',
            paddingTop: getLegendPaddingTop(xAxisProps.orientation, 25),
            onHover: setHoveredLegend,
            onLeave: () => setHoveredLegend(null),
            keepSeriesOrder: sortSeries
          })}
          {renderLineSeries({
            seriesKeys,
            colorPalette,
            resolveField: findFieldFromSeriesKey,
            yAxisAssignment,
            hoveredLegend,
            connectNulls: safeDisplayConfig.connectNulls,
            showPoints: displayConfig?.showPoints ?? true,
            drillEnabled,
            onDataPointClick,
            hasComparisonData,
            periodLabels,
            priorPeriodStyle,
            priorPeriodOpacity
          })}
          {renderChartTargetLines(spreadTargets)}
        </RechartsLineChart>
        </ChartContainer>
        </div>
      </div>
    )
  } catch (error) {
    return <ChartRenderError height={height} chartType="Line Chart" error={error} />
  }
})

export default LineChart
