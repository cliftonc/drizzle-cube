import React, { useState, useMemo, useId } from 'react'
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
  getPlotLeftOffset,
  withTargetData,
  renderDualYAxes,
  renderChartTargetLines,
  makeCartesianTooltipFormatter,
  renderHoverLegend
} from './chartScaffolding.js'
import {
  buildSeriesKeyToFieldMap,
  computeSeriesSummaries,
  makeAxisResolver,
  isTimeOrderedXAxis,
  makeTimeAxisTickFormatter,
  renderAreaGradientDefs,
  renderAreaSeries,
  resolveAreaStacking
} from './cartesianChartHelpers.js'
import ChartSummaryHeader from './ChartSummaryHeader.js'
import { transformChartDataWithSeries } from '../../utils/chartUtils.js'
import { useCubeFieldLabel } from '../../hooks/useCubeFieldLabel.js'
import { useSortSeries } from '../../hooks/useSortSeries.js'
import type { ChartProps } from '../../types.js'

const AreaChart = React.memo(function AreaChart({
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
  // Gradient ids must be unique per chart instance or two area portlets on one
  // dashboard steal each other's fills. useId() emits colons, which are not
  // reliable inside SVG url(#...) references — strip them.
  const gradientIdPrefix = `dc-area-${useId().replace(/:/g, '')}`
  // Use specialized hook to avoid re-renders from unrelated context changes
  const getFieldLabel = useCubeFieldLabel()
  const sortSeries = useSortSeries(displayConfig)

  // Resolve + validate axis fields (hooks-first to satisfy React rules)
  const { xAxisField, yAxisFields, seriesFields, errorCode } = useMemo(
    () => resolveChartAxisFields(chartConfig),
    [chartConfig]
  )

  // Dual Y-axis support: extract yAxisAssignment from chartConfig
  const yAxisAssignment = useMemo(() =>
    chartConfig?.yAxisAssignment || {},
    [chartConfig?.yAxisAssignment]
  )

  // Use shared function to transform data and handle series
  // (empty arrays when config is invalid — early returns happen after hooks)
  const { data: chartData, seriesKeys } = useMemo(() => {
    if (errorCode || !data || data.length === 0 || !xAxisField) {
      return { data: [], seriesKeys: [] }
    }
    return transformChartDataWithSeries(
      data,
      xAxisField,
      yAxisFields,
      queryObject,
      seriesFields,
      getFieldLabel,
      { sortSeries }
    )
  }, [data, xAxisField, yAxisFields, queryObject, seriesFields, getFieldLabel, errorCode, sortSeries])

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
      return <ChartEmptyState height={height} hint={t('chart.runtime.noDataHint.area')} />
    }

    if (errorCode) {
      return <ChartConfigError height={height} hint={t(`chart.runtime.configErrorHint.${errorCode}`)} />
    }

    // Build mapping from series key (label) to original field name
    const seriesKeyToField = buildSeriesKeyToFieldMap(yAxisFields, getFieldLabel)

    // Dual Y-axis derivation + margins (shared scaffolding)
    const axisInfo = getDualAxisInfo(yAxisFields, yAxisAssignment)
    const { hasRightAxis } = axisInfo

    // Resolve effective stacking (disabled when dual Y-axis present)
    const { effectiveShouldStack, effectiveIsPercentStack, stackOffset } =
      resolveAreaStacking(displayConfig, hasRightAxis)

    // Summary header: per-series current value + change since the start of the
    // window, derived from the data already fetched for the plot.
    const showSummary = displayConfig?.showSummary === true && seriesKeys.length > 0
    const summaries = showSummary
      ? computeSeriesSummaries(
          chartData,
          seriesKeys,
          colorPalette,
          makeAxisResolver((key: string) => seriesKeyToField[key], yAxisAssignment),
          'name'
        )
      : []

    // The summary carries the colour dots, so the bottom legend becomes redundant.
    const showLegend = safeDisplayConfig.showLegend && !showSummary

    // Use custom chart margins with extra space for Y-axis labels
    const chartMargins = getYAxisChartMargins(hasRightAxis)

    // Process target values and add to chart data
    const { spreadTargets, enhancedChartData } = withTargetData(chartData, displayConfig?.target)

    // Compact time ticks (`21:00`, `28 Nov`); the tooltip keeps the full label.
    const xAxisValues = enhancedChartData.map((row: any) => row?.name)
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
          hint="No valid data points for area chart after transformation"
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
        <ComposedChart
          key={sortSeries ? JSON.stringify(seriesKeys) : undefined}
          data={enhancedChartData}
          margin={chartMargins}
          stackOffset={stackOffset}
          accessibilityLayer={false}
        >
          {safeDisplayConfig.showGrid && <CartesianGrid strokeDasharray="3 3" style={{ pointerEvents: 'none' }} />}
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
            paddingTop: getLegendPaddingTop(xAxisProps.orientation, 10),
            onHover: setHoveredLegend,
            onLeave: () => setHoveredLegend(null),
            keepSeriesOrder: sortSeries
          })}
          {!effectiveShouldStack && renderAreaGradientDefs(seriesKeys, colorPalette, gradientIdPrefix)}
          {renderAreaSeries({
            seriesKeys,
            colorPalette,
            seriesKeyToField,
            yAxisAssignment,
            hoveredLegend,
            connectNulls: safeDisplayConfig.connectNulls,
            shouldStack: effectiveShouldStack,
            // Default off: area charts have never drawn plain markers.
            showPoints: displayConfig?.showPoints ?? false,
            drillEnabled,
            onDataPointClick,
            gradientIdPrefix
          })}
          {renderChartTargetLines(spreadTargets)}
        </ComposedChart>
        </ChartContainer>
        </div>
      </div>
    )
  } catch (error) {
    return <ChartRenderError height={height} chartType="Area Chart" error={error} />
  }
})

export default AreaChart
