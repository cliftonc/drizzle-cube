import React from 'react'
import { Line, Area } from 'recharts'
import { formatTimeValue, getFieldGranularity, transformChartDataWithSeries } from '../../utils/chartUtils.js'
import { CHART_COLORS } from '../../utils/chartConstants.js'
import { createTimeAxisTickFormatter, type TimeAxisFormatOptions } from '../../utils/timeAxisFormatting.js'
import {
  isComparisonData,
  getPeriodLabels,
  transformForOverlayMode,
  isPriorPeriodSeries,
  getPriorPeriodStrokeDashArray
} from '../../utils/comparisonUtils.js'
import type { ColorPalette } from '../../types.js'

/**
 * Co-located helpers shared by the Cartesian time-series charts (Line, Area).
 *
 * These extract the heavier inline logic that previously lived inside the chart
 * components — the clickable/drill dot renderer, the comparison-mode tick and
 * label formatters, and the series-key → measure-field resolution — so the
 * component bodies stay focused on chart composition. Pure extraction: no
 * behaviour change.
 */

export interface DataPointClickPayload {
  dataPoint: any
  clickedField: string
  xValue: any
  position: { x: number; y: number }
  nativeEvent: React.MouseEvent
}

interface DrillDotOptions {
  /** Recharts dot props (cx, cy, payload, key). */
  props: any
  color: string
  drillEnabled?: boolean
  originalField?: string
  seriesKey: string
  onDataPointClick?: (payload: DataPointClickPayload) => void
}

/**
 * Render a single data-point dot. When drill is enabled and a click handler is
 * present, renders a larger clickable dot with a surface-coloured backing
 * circle to mask grid lines; otherwise a small plain dot. Returns null when the
 * point has no coordinates.
 *
 * `renderPlain` controls whether a small non-interactive dot is drawn when
 * drill is disabled (Line draws one; Area returns nothing).
 */
export function renderDrillDot({
  props,
  color,
  drillEnabled,
  originalField,
  seriesKey,
  onDataPointClick,
  renderPlain
}: DrillDotOptions & { renderPlain: boolean }): React.ReactElement | null {
  const { cx, cy, payload, key } = props
  if (cx === undefined || cy === undefined) return null

  const handleClick = (event: React.MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
    if (onDataPointClick) {
      onDataPointClick({
        dataPoint: payload,
        clickedField: originalField || seriesKey,
        xValue: payload.name,
        position: { x: event.clientX, y: event.clientY },
        nativeEvent: event
      })
    }
  }

  if (drillEnabled && onDataPointClick) {
    return (
      <g key={key}>
        {/* Background to mask grid lines - uses theme surface color */}
        <circle cx={cx} cy={cy} r={6} fill="var(--dc-surface)" style={{ pointerEvents: 'none' }} />
        {/* Visible dot with click handler */}
        <circle
          cx={cx}
          cy={cy}
          r={4}
          fill="var(--dc-surface)"
          stroke={color}
          strokeWidth={2}
          cursor="pointer"
          onClick={(e: React.MouseEvent<SVGCircleElement>) => {
            handleClick(e as unknown as React.MouseEvent)
          }}
        />
      </g>
    )
  }

  if (!renderPlain) return null

  return <circle key={key} cx={cx} cy={cy} r={3} fill={color} />
}

/**
 * Format a comparison-data X-axis value: shows the current period's date,
 * formatted to the query granularity, falling back to "Period N".
 */
function formatComparisonDate(
  displayDate: unknown,
  queryObject: any,
  xAxisField: string,
  fallbackIndex: number
): string {
  if (displayDate) {
    const granularity = getFieldGranularity(queryObject, xAxisField)
    return formatTimeValue(displayDate as any, granularity)
  }
  return `Period ${fallbackIndex + 1}`
}

/**
 * Build the comparison-mode X-axis tick formatter for time-series charts.
 * Returns undefined when not in comparison mode (no custom formatting).
 *
 * The axis value is the period day index; the row it names carries the current
 * period's date. Rows are looked up by that value, not by the tick's position,
 * which differs once recharts thins the ticks. With `compact` the date is
 * drawn as a compact time tick.
 */
export function makeComparisonTickFormatter(
  hasComparisonData: boolean,
  chartData: any[],
  queryObject: any,
  xAxisField: string,
  compact?: TimeAxisFormatOptions
): ((value: string | number, index: number) => string) | undefined {
  if (!hasComparisonData) return undefined
  const rowsByDayIndex = new Map<number, any>()
  chartData.forEach((row, i) => rowsByDayIndex.set(Number(row?.__periodDayIndex ?? i), row))
  const timeTick = compact
    ? createTimeAxisTickFormatter(chartData.map((row) => row?.__displayDate), {
        granularity: getFieldGranularity(queryObject, xAxisField),
        ...compact
      })
    : undefined
  return (value: string | number, index: number) => {
    const displayDate = rowsByDayIndex.get(Number(value))?.__displayDate
    if (timeTick && displayDate) return timeTick(displayDate, index)
    return formatComparisonDate(displayDate, queryObject, xAxisField, Number(value))
  }
}

/**
 * Compact tick formatter for a time-dimension X axis (`21:00`, `28 Nov`,
 * `Nov 2026`...). Undefined when the axis is not a query time dimension or its
 * values are not times, so category axes keep their labels. The full label
 * stays on the row, so the tooltip still shows the whole timestamp.
 */
export function makeTimeAxisTickFormatter(
  values: unknown[],
  queryObject: any,
  xAxisField: string | undefined,
  options: Omit<TimeAxisFormatOptions, 'granularity'> = {}
): ((value: string | number, index: number) => string) | undefined {
  if (!xAxisField || !isTimeOrderedXAxis(queryObject, xAxisField)) return undefined
  return createTimeAxisTickFormatter(values, {
    ...options,
    granularity: getFieldGranularity(queryObject, xAxisField)
  })
}

/**
 * Build the comparison-mode tooltip label formatter for time-series charts.
 * Returns undefined when not in comparison mode (no custom formatting).
 */
export function makeComparisonLabelFormatter(
  hasComparisonData: boolean,
  queryObject: any,
  xAxisField: string
): ((label: any, payload: any) => string) | undefined {
  if (!hasComparisonData) return undefined
  return (label: any, payload: any) => {
    const row = payload && payload.length > 0 ? payload[0]?.payload : undefined
    return formatComparisonDate(row?.__displayDate, queryObject, xAxisField, Number(label))
  }
}

/**
 * Resolve effective stacking for the Area chart from `stackType` (new) /
 * `stacked` (legacy), disabling stacking when a right axis is present (areas on
 * different axes can't be stacked).
 */
export function resolveAreaStacking(
  displayConfig: { stackType?: string; stacked?: boolean } | undefined,
  hasRightAxis: boolean
): { effectiveShouldStack: boolean; effectiveIsPercentStack: boolean; stackOffset: 'expand' | undefined } {
  const stackType = displayConfig?.stackType ?? (displayConfig?.stacked ? 'normal' : 'none')
  const effectiveShouldStack = stackType !== 'none' && !hasRightAxis
  const effectiveIsPercentStack = stackType === 'percent' && !hasRightAxis
  return {
    effectiveShouldStack,
    effectiveIsPercentStack,
    stackOffset: effectiveIsPercentStack ? 'expand' : undefined
  }
}

/** Build a map from series display label to original measure field name. */
export function buildSeriesKeyToFieldMap(
  yAxisFields: string[],
  getFieldLabel: (field: string) => string
): Record<string, string> {
  const mapping: Record<string, string> = {}
  yAxisFields.forEach((field) => {
    mapping[getFieldLabel(field)] = field
  })
  return mapping
}

/**
 * Resolve a series key back to its original measure field, handling comparison
 * suffixes like "(Current)" / "(Prior)" and dimension prefixes ("Dim - Label").
 */
export function makeSeriesKeyResolver(
  seriesKeyToField: Record<string, string>
): (seriesKey: string) => string | undefined {
  return (seriesKey: string): string | undefined => {
    if (seriesKeyToField[seriesKey]) return seriesKeyToField[seriesKey]
    // Guard against excessive input length to prevent ReDoS
    if (seriesKey.length > 1000) return undefined
    const withoutSuffix = seriesKey.replace(/\s*\((Current|Prior)\)$/, '')
    const parts = withoutSuffix.split(' - ')
    const measureLabel = parts[parts.length - 1]
    return seriesKeyToField[measureLabel]
  }
}

/** Pick a series colour by index, preferring the palette then the defaults. */
export function getSeriesColor(colorPalette: ColorPalette | undefined, index: number): string {
  const colors = colorPalette?.colors
  return (colors && colors[index % colors.length]) || CHART_COLORS[index % CHART_COLORS.length]
}

interface LineSeriesOptions {
  seriesKeys: string[]
  colorPalette?: ColorPalette
  resolveField: (seriesKey: string) => string | undefined
  yAxisAssignment: Record<string, 'left' | 'right'>
  hoveredLegend: string | null
  connectNulls: boolean
  /** Render a marker at every data point. Off is clearer on dense series. */
  showPoints?: boolean
  drillEnabled?: boolean
  onDataPointClick?: (payload: DataPointClickPayload) => void
  /** Comparison styling (omit/false → standard series). */
  hasComparisonData?: boolean
  periodLabels?: string[]
  priorPeriodStyle?: 'solid' | 'dashed' | 'dotted'
  priorPeriodOpacity?: number
}

/** Render the `<Line>` element for one resolved series (Line chart). */
function renderOneLineSeries(seriesKey: string, index: number, opts: LineSeriesOptions): React.ReactElement {
  const {
    colorPalette, resolveField, yAxisAssignment, hoveredLegend, connectNulls,
    drillEnabled, onDataPointClick, hasComparisonData, periodLabels = [],
    priorPeriodStyle = 'dashed', priorPeriodOpacity = 0.5, showPoints = true
  } = opts

  const originalField = resolveField(seriesKey)
  const axisId = originalField && yAxisAssignment[originalField] === 'right' ? 'right' : 'left'

  const isPriorPeriod = Boolean(hasComparisonData) && isPriorPeriodSeries(seriesKey, periodLabels)
  const strokeDashArray = isPriorPeriod ? getPriorPeriodStrokeDashArray(priorPeriodStyle) : undefined
  const opacity = isPriorPeriod ? priorPeriodOpacity : 1
  const lineColor = getSeriesColor(colorPalette, index)

  let strokeOpacity = opacity
  if (hoveredLegend) strokeOpacity = hoveredLegend === seriesKey ? 1 : 0.3

  return (
    <Line
      key={seriesKey}
      type="monotone"
      dataKey={seriesKey}
      yAxisId={axisId}
      stroke={lineColor}
      strokeWidth={isPriorPeriod ? 1.5 : 2}
      strokeDasharray={strokeDashArray}
      dot={isPriorPeriod || !showPoints ? false : (props: any) => renderDrillDot({
        props, color: lineColor, drillEnabled, originalField, seriesKey, onDataPointClick, renderPlain: true
      })}
      // With points hidden, surface one on hover instead — otherwise hiding
      // them would also remove the click target that drill-down relies on.
      activeDot={showPoints ? false : (props: any) => renderDrillDot({
        props, color: lineColor, drillEnabled, originalField, seriesKey, onDataPointClick, renderPlain: true
      })}
      strokeOpacity={strokeOpacity}
      connectNulls={connectNulls}
    />
  )
}

/** Render all line series for the Line chart. */
export function renderLineSeries(opts: LineSeriesOptions): React.ReactElement[] {
  return opts.seriesKeys.map((seriesKey, index) => renderOneLineSeries(seriesKey, index, opts))
}

interface AreaSeriesOptions {
  seriesKeys: string[]
  colorPalette?: ColorPalette
  seriesKeyToField: Record<string, string>
  yAxisAssignment: Record<string, 'left' | 'right'>
  hoveredLegend: string | null
  connectNulls: boolean
  shouldStack: boolean
  /** Render a marker at every data point. Off is clearer on dense series. */
  showPoints?: boolean
  drillEnabled?: boolean
  onDataPointClick?: (payload: DataPointClickPayload) => void
  /**
   * Unique-per-chart-instance prefix for the `<defs>` gradient ids. When
   * omitted (or when stacking) the series fall back to a flat fill.
   */
  gradientIdPrefix?: string
}

/** Render the `<Area>` element for one series (Area chart). */
function renderOneAreaSeries(seriesKey: string, index: number, opts: AreaSeriesOptions): React.ReactElement {
  const {
    colorPalette, seriesKeyToField, yAxisAssignment, hoveredLegend, connectNulls,
    shouldStack, drillEnabled, onDataPointClick, gradientIdPrefix, showPoints = true
  } = opts

  const originalField = seriesKeyToField[seriesKey]
  const axisId = originalField && yAxisAssignment[originalField] === 'right' ? 'right' : 'left'
  const areaColor = getSeriesColor(colorPalette, index)

  // Stacked areas read better solid — bands are bounded by their neighbours, so
  // a fade just muddies the boundaries.
  const fill = gradientIdPrefix && !shouldStack
    ? `url(#${gradientIdPrefix}-${index})`
    : areaColor

  let fillOpacity = 0.3
  let strokeOpacity = 1
  if (hoveredLegend) {
    const active = hoveredLegend === seriesKey
    fillOpacity = active ? 0.6 : 0.1
    strokeOpacity = active ? 1 : 0.3
  }

  return (
    <Area
      key={seriesKey}
      type="monotone"
      dataKey={seriesKey}
      yAxisId={axisId}
      stackId={shouldStack ? 'stack' : undefined}
      stroke={areaColor}
      fill={fill}
      fillOpacity={fillOpacity}
      strokeWidth={2}
      strokeOpacity={strokeOpacity}
      connectNulls={connectNulls}
      // renderPlain follows the option: without it an area chart only ever drew
      // *drill* dots, so "show data points" did nothing wherever drill is off
      // (the analysis-builder preview, for one).
      dot={showPoints ? (props: any) => renderDrillDot({
        props, color: areaColor, drillEnabled, originalField, seriesKey, onDataPointClick, renderPlain: true
      }) : false}
      // See the line series: keep a hover target when points are hidden.
      activeDot={showPoints ? false : (props: any) => renderDrillDot({
        props, color: areaColor, drillEnabled, originalField, seriesKey, onDataPointClick, renderPlain: true
      })}
    />
  )
}

/**
 * Vertical fade gradients for the Area chart — one `<linearGradient>` per series.
 *
 * Recharts has no gradient primitive; the fade is plain SVG in `<defs>` that each
 * `<Area>` references by id. Both stops use the *same* hue (fading to white would
 * break the dark and neon themes) and the `<Area>`'s own `fillOpacity` stays the
 * master control, so the existing hover dim/highlight still works unchanged.
 */
export function renderAreaGradientDefs(
  seriesKeys: string[],
  colorPalette: ColorPalette | undefined,
  idPrefix: string
): React.ReactElement {
  return (
    <defs>
      {seriesKeys.map((seriesKey, index) => {
        const color = getSeriesColor(colorPalette, index)
        return (
          <linearGradient
            key={seriesKey}
            id={`${idPrefix}-${index}`}
            x1="0"
            y1="0"
            x2="0"
            y2="1"
          >
            <stop offset="0%" stopColor={color} stopOpacity={1} />
            <stop offset="100%" stopColor={color} stopOpacity={0} />
          </linearGradient>
        )
      })}
    </defs>
  )
}

/** Render all area series for the Area chart. */
export function renderAreaSeries(opts: AreaSeriesOptions): React.ReactElement[] {
  return opts.seriesKeys.map((seriesKey, index) => renderOneAreaSeries(seriesKey, index, opts))
}

/**
 * Is the x-axis an ordered time series?
 *
 * The summary header's "change since the start of the window" only means
 * something when the x-axis is ordered. For a categorical axis (region,
 * product, status) the first and last categories are arbitrary, so the delta
 * would be noise.
 */
export function isTimeOrderedXAxis(queryObject: any, xAxisField: string | undefined): boolean {
  if (!xAxisField) return false
  const timeDimensions = queryObject?.timeDimensions
  if (!Array.isArray(timeDimensions)) return false
  return timeDimensions.some((td: any) => td?.dimension === xAxisField)
}

/**
 * Resolve which Y axis a series key is plotted against — the same rule the
 * `<Area>`/`<Line>` elements use, so summaries and series never disagree.
 */
export function makeAxisResolver(
  resolveField: (seriesKey: string) => string | undefined,
  yAxisAssignment: Record<string, 'left' | 'right'>
): (seriesKey: string) => 'left' | 'right' {
  return (seriesKey: string) => {
    const field = resolveField(seriesKey)
    return field && yAxisAssignment[field] === 'right' ? 'right' : 'left'
  }
}

export interface SeriesSummary {
  seriesKey: string
  color: string
  /**
   * Which Y axis this series is plotted against, so the summary can be
   * formatted with that axis' format rather than always the left one.
   */
  axis: 'left' | 'right'
  /** Latest non-null value in the window. */
  current: number | null
  /** First non-null value in the window — the baseline the delta is measured from. */
  baseline: number | null
  absoluteChange: number | null
  percentageChange: number | null
  /**
   * X-axis label of the point the delta is measured from, so the header can say
   * "since Sep 2025" rather than a generic "since start of period". Undefined
   * when the axis key is unknown or the baseline row carries no label.
   */
  baselineLabel?: string
}

/**
 * Per-series first/last/delta over the plotted window, for the summary header.
 *
 * Pure and DOM-free so it can be unit-tested directly. Nulls are skipped rather
 * than treated as zero — a gap in a series should not read as a crash to zero.
 * When a series has fewer than two non-null points there is nothing to compare,
 * so the deltas stay null and the header renders the value alone.
 */
export function computeSeriesSummaries(
  chartData: any[],
  seriesKeys: string[],
  colorPalette?: ColorPalette,
  resolveAxis?: (seriesKey: string) => 'left' | 'right',
  xAxisKey?: string
): SeriesSummary[] {
  return seriesKeys.map((seriesKey, index) => {
    const axis = resolveAxis ? resolveAxis(seriesKey) : 'left'
    const numbers: number[] = []
    let baselineRow: any = undefined
    for (const row of chartData || []) {
      const raw = row?.[seriesKey]
      if (raw === null || raw === undefined) continue
      const num = typeof raw === 'number' ? raw : parseFloat(String(raw))
      if (!isNaN(num) && isFinite(num)) {
        if (numbers.length === 0) baselineRow = row
        numbers.push(num)
      }
    }

    const rawLabel = xAxisKey ? baselineRow?.[xAxisKey] : undefined
    const baselineLabel =
      rawLabel === null || rawLabel === undefined || rawLabel === '' ? undefined : String(rawLabel)

    const color = getSeriesColor(colorPalette, index)
    if (numbers.length === 0) {
      return { seriesKey, color, axis, current: null, baseline: null, absoluteChange: null, percentageChange: null }
    }

    const current = numbers[numbers.length - 1]
    const baseline = numbers[0]
    if (numbers.length < 2) {
      return { seriesKey, color, axis, current, baseline: null, absoluteChange: null, percentageChange: null }
    }

    const absoluteChange = current - baseline
    return {
      seriesKey,
      color,
      axis,
      current,
      baseline,
      absoluteChange,
      percentageChange: baseline !== 0 ? (absoluteChange / Math.abs(baseline)) * 100 : null,
      baselineLabel
    }
  })
}

export interface TimeSeriesShape {
  chartData: any[]
  seriesKeys: string[]
  effectiveXAxisKey: string
  hasComparisonData: boolean
  periodLabels: string[]
}

/**
 * Shape raw rows for a Cartesian time-series chart. In comparison mode this
 * uses the overlay transform (aligned by period day index); otherwise the
 * standard series transform. Centralises the branch so the chart body stays
 * flat.
 */
export function buildTimeSeriesData(args: {
  data: any[]
  xAxisField: string
  yAxisFields: string[]
  seriesFields: string[]
  queryObject: any
  getFieldLabel: (field: string) => string
  /** Order dimension series largest first (in comparison mode, by dimension group) */
  sortSeries?: boolean
}): TimeSeriesShape {
  const { data, xAxisField, yAxisFields, seriesFields, queryObject, getFieldLabel, sortSeries } = args
  const hasComparisonData = isComparisonData(data)

  if (hasComparisonData) {
    const overlay = transformForOverlayMode(data, yAxisFields, xAxisField, getFieldLabel, { sortSeries })
    return {
      chartData: overlay.data,
      seriesKeys: overlay.seriesKeys,
      effectiveXAxisKey: '__periodDayIndex',
      hasComparisonData,
      periodLabels: getPeriodLabels(data)
    }
  }

  const standard = transformChartDataWithSeries(data, xAxisField, yAxisFields, queryObject, seriesFields, getFieldLabel, { sortSeries })
  return {
    chartData: standard.data,
    seriesKeys: standard.seriesKeys,
    effectiveXAxisKey: 'name',
    hasComparisonData,
    periodLabels: []
  }
}
