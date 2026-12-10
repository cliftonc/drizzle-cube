import { Fragment } from 'react'
import { YAxis, Line, Legend } from 'recharts'
import AngledXAxisTick from './AngledXAxisTick.js'
import { CHART_MARGINS } from '../../utils/chartConstants.js'
import { formatAxisValue } from '../../utils/chartUtils.js'
import { parseTargetValues, spreadTargetValues } from '../../utils/targetUtils.js'
import type { AxisFormatConfig, XAxisLabelMode } from '../../types.js'

/**
 * Shared scaffolding for the Cartesian recharts charts (bar, line, area).
 *
 * These charts duplicated the same dual-Y-axis derivation, chart margins,
 * target-line overlay, and the left/right `<YAxis>` JSX. The pure helpers and
 * recharts render-helpers here own that shared setup. Render-helpers return
 * recharts elements (inside a fragment) and are embedded directly in the chart
 * children — recharts flattens fragments when discovering axes/series, exactly
 * as it already does for the inline target-line fragment.
 */

export interface DualAxisInfo {
  /** True when at least one measure is assigned to the right axis */
  hasRightAxis: boolean
  /** Measure fields rendered against the left axis */
  leftAxisFields: string[]
  /** Measure fields rendered against the right axis */
  rightAxisFields: string[]
}

/** Derive left/right axis membership from per-measure axis assignments. */
export function getDualAxisInfo(
  yAxisFields: string[],
  yAxisAssignment: Record<string, 'left' | 'right'>
): DualAxisInfo {
  const hasRightAxis = yAxisFields.some((field) => yAxisAssignment[field] === 'right')
  const leftAxisFields = yAxisFields.filter((f) => (yAxisAssignment[f] || 'left') === 'left')
  const rightAxisFields = yAxisFields.filter((f) => yAxisAssignment[f] === 'right')
  return { hasRightAxis, leftAxisFields, rightAxisFields }
}

/** Chart margins with extra room for the Y-axis label(s). */
export function getYAxisChartMargins(hasRightAxis: boolean) {
  return {
    ...CHART_MARGINS,
    left: 40, // Space for left Y-axis label
    right: hasRightAxis ? 40 : 20 // Extra space for right Y-axis label if needed
  }
}

/**
 * Vertical space an angled X-axis label needs.
 *
 * `AngledXAxisTick` rotates its text -45deg from an anchor offset dy=16, so the
 * space required below the axis is the label's own width projected onto the
 * vertical, plus that offset. A fixed height clipped longer labels: "2026-08-24"
 * is roughly 66px wide at 12px, which projects to ~47px and needs ~63px in
 * total against the 60px that used to be hardcoded.
 *
 * Capped, because a pathological label should cost the plot a bounded amount of
 * height rather than squeeze it away - past the cap the label is truncated
 * instead (see AngledXAxisTick).
 */
export const MIN_ANGLED_AXIS_HEIGHT = 60
export const MAX_ANGLED_AXIS_HEIGHT = 96
/** Rough advance width of the tick font (12px sans) per character. */
const TICK_CHAR_WIDTH = 6.6

export function resolveAngledAxisHeight(values: Array<string | number | undefined>): number {
  let longest = 0
  for (const value of values) {
    if (value === null || value === undefined) continue
    const len = String(value).length
    if (len > longest) longest = len
  }
  if (longest === 0) return MIN_ANGLED_AXIS_HEIGHT

  const projected = longest * TICK_CHAR_WIDTH * Math.SQRT1_2
  const needed = Math.ceil(projected) + 20 // the tick's dy offset plus a little air
  return Math.max(MIN_ANGLED_AXIS_HEIGHT, Math.min(needed, MAX_ANGLED_AXIS_HEIGHT))
}

/** Height of an X axis with horizontal labels: tick line, margin, one 12px line. */
export const HORIZONTAL_AXIS_HEIGHT = 24
/**
 * In `auto` mode, category labels up to this many characters stay horizontal;
 * longer ones are angled so more of them fit. Time axes are always horizontal
 * in `auto`: their compact labels are short by construction.
 */
export const HORIZONTAL_LABEL_MAX_CHARS = 12
/** Minimum gap between horizontal labels; recharts drops ticks to keep it. */
export const HORIZONTAL_MIN_TICK_GAP = 12

export type XAxisOrientation = 'horizontal' | 'angled'

/**
 * Pick the X-axis label orientation.
 *
 * `auto` keeps labels horizontal when they are short (or the axis is a time
 * axis) and recharts may thin them. Showing every label (`showAllXLabels`) only
 * fits angled, so `auto` angles then. An explicit mode always wins.
 */
export function resolveXAxisOrientation({
  labels,
  mode = 'auto',
  isTimeAxis = false,
  showAllLabels = false
}: {
  labels: Array<string | number | undefined>
  mode?: XAxisLabelMode
  isTimeAxis?: boolean
  showAllLabels?: boolean
}): XAxisOrientation {
  if (mode === 'horizontal' || mode === 'angled') return mode
  if (showAllLabels) return 'angled'
  if (isTimeAxis) return 'horizontal'
  let longest = 0
  for (const label of labels) {
    if (label === null || label === undefined) continue
    longest = Math.max(longest, String(label).length)
  }
  return longest <= HORIZONTAL_LABEL_MAX_CHARS ? 'horizontal' : 'angled'
}

/** Axis height for the orientation actually drawn, so no empty band is left. */
export function resolveXAxisHeight(
  orientation: XAxisOrientation,
  labels: Array<string | number | undefined>
): number {
  return orientation === 'horizontal' ? HORIZONTAL_AXIS_HEIGHT : resolveAngledAxisHeight(labels)
}

/**
 * Props for a category `<XAxis>` shared by the Cartesian charts: the tick
 * (horizontal or angled), its height, thinning and the label formatter.
 *
 * The formatter goes on the axis, not the tick, so recharts measures the
 * labels it will draw when it decides which ticks to drop. Labels are sized
 * from the formatted text, not the raw values.
 */
export function getCartesianXAxisProps({
  values,
  tickFormatter,
  mode,
  isTimeAxis = false,
  showAllLabels = false
}: {
  values: Array<string | number | undefined>
  tickFormatter?: (value: any, index: number) => string
  mode?: XAxisLabelMode
  isTimeAxis?: boolean
  showAllLabels?: boolean
}) {
  const labels = tickFormatter
    ? values.map((value, index) => (value === undefined ? undefined : tickFormatter(value, index)))
    : values
  const orientation = resolveXAxisOrientation({ labels, mode, isTimeAxis, showAllLabels })
  const height = resolveXAxisHeight(orientation, labels)
  if (orientation === 'horizontal') {
    return {
      orientation,
      height,
      tickFormatter,
      tick: { fontSize: 12, fill: 'var(--dc-text-muted)' },
      interval: showAllLabels ? 0 : ('preserveStartEnd' as const),
      minTickGap: HORIZONTAL_MIN_TICK_GAP
    }
  }
  return {
    orientation,
    height,
    tickFormatter,
    tick: <AngledXAxisTick />,
    interval: showAllLabels ? 0 : undefined,
    minTickGap: undefined
  }
}

/** Legend gap under the X axis: small once the axis reserves its own labels. */
export function getLegendPaddingTop(orientation: XAxisOrientation, angledPadding: number): number {
  return orientation === 'horizontal' ? 8 : angledPadding
}

/**
 * Width reserved for the left `<YAxis>`. This is recharts' own default, stated
 * explicitly so anything needing to line up with the plot area can rely on it
 * rather than assume it.
 */
export const Y_AXIS_WIDTH = 60

/**
 * Distance from the chart container's left edge to the left edge of the plot
 * area — the chart margin plus the Y-axis gutter. Used to indent content
 * rendered outside the chart (the summary header) so it lines up with the first
 * data point instead of floating against the card edge.
 */
export function getPlotLeftOffset(hasRightAxis: boolean): number {
  return getYAxisChartMargins(hasRightAxis).left + Y_AXIS_WIDTH
}

/**
 * Apply target values (single or comma-separated spread) onto chart data,
 * returning the spread targets plus data enhanced with a `__target` key.
 */
export function withTargetData<T extends Record<string, any>>(
  chartData: T[],
  target: string | undefined
): { spreadTargets: number[]; enhancedChartData: T[] } {
  const targetValues = parseTargetValues(target || '')
  const spreadTargets = spreadTargetValues(targetValues, chartData.length)
  const enhancedChartData = spreadTargets.length > 0
    ? chartData.map((dataPoint, index) => ({ ...dataPoint, __target: spreadTargets[index] || null }))
    : chartData
  return { spreadTargets, enhancedChartData }
}

/**
 * Render the left + optional right `<YAxis>`. Returns recharts elements in a
 * fragment for embedding directly in the chart children. Positional args keep
 * the (otherwise identical) call sites in each chart down to a single line.
 *
 * @param isPercentStack when true (area/bar percent stacking) the left axis shows 0–100%
 */
export function renderDualYAxes(
  { hasRightAxis, leftAxisFields, rightAxisFields }: DualAxisInfo,
  getFieldLabel: (field: string) => string,
  leftYAxisFormat?: AxisFormatConfig,
  rightYAxisFormat?: AxisFormatConfig,
  isPercentStack = false
) {
  return (
    <Fragment>
      <YAxis
        yAxisId="left"
        orientation="left"
        width={Y_AXIS_WIDTH}
        tick={{ fontSize: 12 }}
        tickFormatter={
          isPercentStack
            ? (v) => `${(v * 100).toFixed(0)}%`
            : leftYAxisFormat
              ? (value) => formatAxisValue(value, leftYAxisFormat)
              : undefined
        }
        domain={isPercentStack ? [0, 1] : undefined}
        label={
          isPercentStack
            ? undefined
            : leftAxisFields.length > 0
              ? {
                  value: leftYAxisFormat?.label || getFieldLabel(leftAxisFields[0]),
                  angle: -90,
                  position: 'left',
                  style: { textAnchor: 'middle', fontSize: '12px', fill: 'var(--dc-text-muted)' }
                }
              : undefined
        }
      />
      {hasRightAxis && (
        <YAxis
          yAxisId="right"
          orientation="right"
          tick={{ fontSize: 12 }}
          tickFormatter={rightYAxisFormat ? (value) => formatAxisValue(value, rightYAxisFormat) : undefined}
          label={
            rightAxisFields.length > 0
              ? {
                  value: rightYAxisFormat?.label || getFieldLabel(rightAxisFields[0]),
                  angle: 90,
                  position: 'right',
                  style: { textAnchor: 'middle', fontSize: '12px', fill: 'var(--dc-text-muted)' }
                }
              : undefined
          }
        />
      )}
    </Fragment>
  )
}

/**
 * Render the target overlay: a white backing line plus a purple dashed line
 * on top (shared by bar, line, area). Returns null when there are no targets.
 */
export function renderChartTargetLines(spreadTargets: number[]) {
  if (spreadTargets.length === 0) return null
  return (
    <Fragment>
      {/* White background line */}
      <Line
        type="monotone"
        dataKey="__target"
        yAxisId="left"
        stroke="#ffffff"
        strokeWidth={2}
        dot={false}
        activeDot={false}
        connectNulls={false}
      />
      {/* Grey dashed line on top */}
      <Line
        type="monotone"
        dataKey="__target"
        yAxisId="left"
        name="Target"
        stroke="#8B5CF6"
        strokeWidth={2}
        strokeDasharray="2 3"
        dot={false}
        activeDot={false}
        connectNulls={false}
      />
    </Fragment>
  )
}

interface CartesianTooltipOptions {
  leftYAxisFormat?: AxisFormatConfig
  rightYAxisFormat?: AxisFormatConfig
  yAxisAssignment: Record<string, 'left' | 'right'>
  /** Maps a series key (display label) back to its original measure field. */
  resolveField: (name: string) => string | undefined
  /** When true, values render as percentages (area/bar percent stacking). */
  isPercentStack?: boolean
}

/**
 * Build the value/name tooltip formatter shared by the Cartesian charts.
 * Handles null values, the target series, percent stacking, and per-series
 * left/right axis format selection.
 */
export function makeCartesianTooltipFormatter({
  leftYAxisFormat,
  rightYAxisFormat,
  yAxisAssignment,
  resolveField,
  isPercentStack = false
}: CartesianTooltipOptions) {
  return (value: any, name: any): [any, any] => {
    if (value === null || value === undefined) {
      return ['No data', name]
    }
    if (name === 'Target') {
      // Use left Y-axis format for target values
      return [formatAxisValue(value, leftYAxisFormat), 'Target Value']
    }
    if (isPercentStack && typeof value === 'number') {
      return [`${(value * 100).toFixed(1)}%`, name]
    }
    // Determine which axis format to use based on series name
    const originalField = resolveField(name)
    const axisId = originalField && yAxisAssignment[originalField] === 'right' ? 'right' : 'left'
    const formatConfig = axisId === 'right' ? rightYAxisFormat : leftYAxisFormat
    return [formatAxisValue(value, formatConfig), name]
  }
}

/**
 * Render the hover-aware bottom legend shared by the Cartesian charts and the
 * radar chart. Returns null when the legend is hidden. `iconType` / `paddingTop`
 * differ per chart (rect+10 for area and radar, rect+25 for bar, line+25 for line).
 */
export function renderHoverLegend({
  show,
  iconType,
  paddingTop,
  onHover,
  onLeave,
  keepSeriesOrder = false
}: {
  show: boolean
  iconType: 'rect' | 'line' | 'circle'
  paddingTop: number
  onHover: (dataKey: string) => void
  onLeave: () => void
  /** List items in series order rather than recharts' default A–Z order */
  keepSeriesOrder?: boolean
}) {
  if (!show) return null
  return (
    <Legend
      {...(keepSeriesOrder ? { itemSorter: null } : {})}
      wrapperStyle={{ fontSize: '12px', paddingTop: `${paddingTop}px` }}
      iconType={iconType}
      iconSize={8}
      layout="horizontal"
      align="center"
      verticalAlign="bottom"
      onMouseEnter={(o) => onHover(String(o.dataKey || ''))}
      onMouseLeave={onLeave}
    />
  )
}
