/**
 * Type definitions for drizzle-cube client components
 */

import type { ReactNode } from 'react'
import type { DimensionMeta } from '../server/types/dimension-categories.js'
import type { ColorPalette } from './utils/colorPalettes.js'
import type { FunnelBindingKey } from './types/funnel.js'
import type { FlowChartData } from './types/flow.js'
import type { RetentionChartData } from './types/retention.js'
import type { MaxAgeOptions } from './client/maxAge.js'

// Time granularity type for drill-down support
export type TimeGranularity = 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year'

// Cube metadata types
export interface CubeMetaMeasure {
  name: string
  title: string
  shortTitle: string
  type: string
  /** Dimension names shown when drilling into this measure */
  drillMembers?: string[]
}

export interface CubeMetaDimension {
  name: string
  title: string
  shortTitle: string
  type: string
  meta?: DimensionMeta
  /** Supported granularities for time dimensions (for time-based drill-down) */
  granularities?: TimeGranularity[]
  /** The cube time dimension's gap-filling default, when it declares one */
  fillMissingDates?: boolean
}

// Legacy type alias for backward compatibility
export interface CubeMetaField {
  name: string
  title: string
  shortTitle: string
  type: string
}

export interface CubeMetaRelationship {
  targetCube: string
  relationship: 'belongsTo' | 'hasOne' | 'hasMany' | 'belongsToMany'
  joinFields?: Array<{
    sourceField: string
    targetField: string
  }>
}

/**
 * Hierarchy metadata for structured drill-down paths
 */
export interface CubeMetaHierarchy {
  /** Unique identifier for the hierarchy */
  name: string
  /** Display title for the hierarchy */
  title: string
  /** Cube name this hierarchy belongs to */
  cubeName: string
  /** Full dimension names in order from least to most granular */
  levels: string[]
}

export interface CubeMetaCube {
  name: string
  title: string
  description?: string
  measures: CubeMetaMeasure[]
  dimensions: CubeMetaDimension[]
  segments: CubeMetaField[]
  relationships?: CubeMetaRelationship[]
  /** Hierarchies for structured drill-down paths */
  hierarchies?: CubeMetaHierarchy[]
  /** Additional cube metadata (e.g., eventStream configuration for funnel queries) */
  meta?: {
    eventStream?: {
      bindingKey: string
      timeDimension: string
    }
    [key: string]: any
  }
}

/** `/meta`'s usage-event field. The server sends it only when it has a usage-event sink. */
export interface CubeMetaUsageEvents {
  /** Every event name the server accepts, with the schema versions it accepts for each. */
  events: Record<string, number[]>
}

export interface CubeMeta {
  cubes: CubeMetaCube[]
  /** Present only when the server has a usage-event sink. Without it the browser sends no usage events. */
  usageEvents?: CubeMetaUsageEvents
}

export type FieldLabelMap = Record<string, string>

// Re-export color palette types
export type { ColorPalette } from './utils/colorPalettes.js'

// Built-in chart types shipped with drizzle-cube
export type BuiltInChartType =
  | 'line'
  | 'bar'
  | 'pie'
  | 'table'
  | 'area'
  | 'scatter'
  | 'radar'
  | 'radialBar'
  | 'treemap'
  | 'bubble'
  | 'activityGrid'
  | 'kpiNumber'
  | 'kpiDelta'
  | 'kpiText'
  | 'markdown'
  | 'funnel'
  | 'sankey'
  | 'sunburst'
  | 'heatmap'
  | 'retentionHeatmap'
  | 'retentionCombined'
  | 'boxPlot'
  | 'dotStrip'
  | 'waterfall'
  | 'candlestick'
  | 'proportionBar'
  | 'measureProfile'
  | 'gauge'
  | 'recordsTable'

// Chart type identifier — includes all built-in types plus any string for custom chart plugins.
// Use BuiltInChartType when you need to narrow to built-ins only.
export type ChartType = BuiltInChartType | (string & {})

// Axis formatting configuration
export interface AxisFormatConfig {
  label?: string              // Custom axis label (overrides auto-generated)
  unit?: 'currency' | 'percent' | 'number' | 'custom'  // Unit type for formatting
  abbreviate?: boolean        // Use K, M, B suffixes for large numbers
  decimals?: number           // Decimal places (0-4, undefined = auto)
  customPrefix?: string       // Prefix for 'custom' unit type
  customSuffix?: string       // Suffix for 'custom' unit type
  currencyCode?: string       // ISO 4217 code for 'currency' unit (default: derived from viewer locale)
}

// Chart configuration
export interface ChartAxisConfig {
  // New format (for advanced portlet editor)
  xAxis?: string[] // Dimension fields for X axis
  yAxis?: string[] // Measure fields for Y axis  
  series?: string[] // Fields to use for series/grouping
  
  // Bubble chart specific fields
  sizeField?: string // Field for bubble size
  colorField?: string // Field for bubble color
  
  // Activity grid chart specific fields
  dateField?: string[] // Time dimension field for activity grid
  valueField?: string[] // Measure field for activity intensity

  // Records table specific fields
  columns?: string[] // Ordered fields rendered as table columns
  hiddenColumns?: string[] // Fields fetched for row context (ids, link tokens) but never rendered
  
  // Legacy format (for backward compatibility)
  x?: string // Single dimension field for X axis
  y?: string[] // Measure fields for Y axis

  // Dual Y-axis support: per-measure axis assignment (left or right)
  // Default: 'left' for all measures (backward compatible)
  yAxisAssignment?: Record<string, 'left' | 'right'>
}

/**
 * How a records-table column renders its value. Chosen per column in the chart
 * editor — never inferred from the data, so the same field can be a badge in one
 * dashboard and plain text in another.
 *
 * `plain` is offered only by a `columnFormats` option that sets `plainKind`.
 * That chart shows a `plain` column as written, while `text` keeps the
 * rendering of a column without a format.
 */
export type ColumnFormatKind = 'text' | 'plain' | 'number' | 'date' | 'badge' | 'progress' | 'link'

export interface ColumnFormatConfig {
  kind: ColumnFormatKind
  /** Numeric formatting for `kind: 'number'` — reuses the shared axis formatter. */
  numberFormat?: AxisFormatConfig
  /** Granularity for `kind: 'date'`. */
  dateGranularity?: TimeGranularity
  /**
   * Raw value → palette colour index override for `kind: 'badge'`. Badges
   * otherwise use the dimension's category colour or the neutral style.
   */
  badgeColors?: Array<{ value: string; colorIndex: number }>
  /** Bounds for `kind: 'progress'` (default 0-100). Values are clamped. */
  progressMin?: number
  progressMax?: number
  /** How a `kind: 'progress'` cell draws: a full-width bar, or a compact ring for narrow columns. */
  progressStyle?: 'bar' | 'circle'
  /**
   * Colour bands for `kind: 'progress'`, as palette colour indices. A cell takes
   * the colour of the highest band whose value is at or below the cell value;
   * below every band, or with no bands, it keeps the default colour.
   *
   * A band from a `progressBandColors` choice has a `color` and no
   * `colorIndex`. Only a renderer that reads `color` shows it.
   */
  progressBands?: Array<{ value: number; colorIndex?: number; color?: string }>
  /** Header override; falls back to the field's metadata title. */
  label?: string
  align?: 'left' | 'right'
  /**
   * URL template for `kind: 'link'`. Each cell shows its own value and links to
   * this URL, with `{Cube.field}` tokens filled from the row as for `rowLink`.
   */
  linkTemplate?: string
}

/**
 * Row-level click-through for the records table. Tokens of the form
 * `{Cube.field}` are substituted from the row, including hidden columns.
 */
export interface RowLinkConfig {
  urlTemplate: string
  target?: 'self' | 'blank'
}

export interface ThresholdBand {
  value: number
  color: string
}

/**
 * X-axis tick label orientation for Cartesian charts. `auto` draws horizontal
 * labels when they are short (always for time axes, whose ticks are compact)
 * and thins them so they never overlap; long category labels are angled.
 */
export type XAxisLabelMode = 'auto' | 'horizontal' | 'angled'

export interface ChartDisplayConfig {
  showLegend?: boolean
  showGrid?: boolean
  showTooltip?: boolean
  colors?: string[]
  orientation?: 'horizontal' | 'vertical'
  stacked?: boolean // Deprecated: use stackType instead
  stackType?: 'none' | 'normal' | 'percent' // Stacking mode: none, normal (sum), or percent (100%)
  connectNulls?: boolean // For Area/Line charts: draw continuous lines through missing data
  fillMissingDates?: boolean | 'auto' // Fill missing time buckets: 'auto'/unset follows the cube time dimension (default on)
  showSummary?: boolean // For Area/Line charts: show a per-series summary band above the plot
  showPoints?: boolean // For Area/Line charts: draw a marker at every data point (off is clearer on dense series)
  showAllXLabels?: boolean // Force all X-axis category labels to display (interval=0)
  xAxisLabels?: XAxisLabelMode // X-axis label orientation: 'auto' (default) horizontal when labels fit, else angled
  hideHeader?: boolean // Hide portlet header in non-edit mode
  sortSeries?: boolean // Bar, Line, Area, Pie, Radar, Treemap: order series largest first (sum of absolute values over the x axis), so the largest gets the first palette colour and legend place. A Line chart in comparison mode ranks each dimension group, with Current before Prior. No effect on a Treemap with a series field or a Radar without xAxis/yAxis config. Unset follows features.sortSeries (default: false)
  
  // Pie chart specific display options
  innerRadius?: string // Inner radius for donut variant (e.g., '0%', '20%', '40%', '60%', '80%')

  // Bubble chart specific display options
  minBubbleSize?: number
  maxBubbleSize?: number
  bubbleOpacity?: number
  
  // Activity grid specific display options
  showLabels?: boolean

  // Proportion bar
  showPercentages?: boolean // Show each segment's share beneath the bar
  sortSegments?: boolean // Order segments largest-first rather than by query order
  fitToWidth?: boolean

  // Dot strip (beeswarm) specific display options
  showMedianMarker?: boolean // Vertical tick at each band's median
  showBandStats?: boolean // `n=` and spread badges in the band gutter
  showExtremeLabels?: boolean // Annotate each band's min/max dot with its identity label
  dotSize?: 'small' | 'medium' | 'large' // Dot radius, which also drives the beeswarm spacing
  bandSort?: 'none' | 'valueDesc' | 'valueAsc' | 'count' // Row ordering

  // DataTable specific display options
  pivotTimeDimension?: boolean // Pivot time dimension as columns (default: true when time dimension present)

  // Records table specific display options
  columnFormats?: Record<string, ColumnFormatConfig> // Per-column rendering, keyed by field name
  columnWidths?: Record<string, number> // Authored column widths in px; viewers may override locally
  rowLink?: RowLinkConfig // Row click-through template
  pageSize?: number // Rows per page (25 | 50 | 100)

  // Target functionality
  target?: string // Target values as string (single value or comma-separated for spread)
  
  // KPI specific display options
  template?: string // JavaScript template string for KPI Text
  prefix?: string   // Text prefix for KPI Number
  suffix?: string   // Text suffix for KPI Number
  decimals?: number // Number of decimal places
  formatValue?: (value: number | null | undefined) => string // Custom value formatter function (takes precedence over prefix/suffix/decimals)
  valueColor?: string // Color for the KPI value (legacy)
  valueColorIndex?: number // Index of color from dashboard palette for KPI value
  layout?: 'auto' | 'compact' // 'auto' scales the value to the portlet box, and uses 'compact' when a card with height '100%' has a box less than 200px high; 'compact' uses a fixed type scale
  
  // KPI Delta specific display options
  positiveColorIndex?: number // Index of color from dashboard palette for positive changes
  negativeColorIndex?: number // Index of color from dashboard palette for negative changes
  showHistogram?: boolean // Whether to show variance histogram
  showBaseline?: boolean // Show the `previous -> current` sub-line (compact layout)

  // KPI time period handling
  useLastCompletePeriod?: boolean // Exclude incomplete current period (e.g., partial week/month)
  skipLastPeriod?: boolean // Always exclude the last period regardless of completeness
  
  // Markdown specific display options
  content?: string // Markdown content text
  accentColorIndex?: number // Index of color from dashboard palette for headers, bullets, links
  fontSize?: 'small' | 'medium' | 'large' // Text size for markdown content
  alignment?: 'left' | 'center' | 'right' // Text alignment for markdown content
  transparentBackground?: boolean // Remove card background, border, shadow, padding (for section headers)
  autoHeight?: boolean // Card shrinks to fit content instead of filling grid cell (default: true for markdown)
  accentBorder?: 'none' | 'left' | 'top' | 'bottom' // Accent-colored border on specified side

  // Axis formatting options (for Line, Area, Bar, Scatter charts)
  xAxisFormat?: AxisFormatConfig       // Formatting for X-axis values
  leftYAxisFormat?: AxisFormatConfig   // Formatting for left Y-axis values
  rightYAxisFormat?: AxisFormatConfig  // Formatting for right Y-axis values (dual-axis charts)

  // Period comparison display options (for compareDateRange queries)
  /**
   * How to display compared periods:
   * - 'separate': Each period as distinct series with different colors (default)
   * - 'overlay': Periods aligned by day-of-period index with ghost styling for prior periods
   */
  comparisonMode?: 'separate' | 'overlay'
  /** Line style for prior periods in overlay mode */
  priorPeriodStyle?: 'solid' | 'dashed' | 'dotted'
  /** Opacity for prior period lines (0-1), default: 0.5 */
  priorPeriodOpacity?: number
  /** Include period labels in legend */
  showPeriodLabels?: boolean

  // Funnel chart specific display options
  /** Custom labels for funnel steps (array indexed by step, e.g., ["Signup", "Activation", "Purchase"]) */
  funnelStepLabels?: string[]
  /** Hide the summary footer in funnel charts */
  hideSummaryFooter?: boolean
  /** Funnel orientation: horizontal (bars left to right) or vertical (bars bottom to top) */
  funnelOrientation?: 'horizontal' | 'vertical'
  /** @deprecated Use showFunnelAvgTime, showFunnelMedianTime, showFunnelP90Time instead */
  showFunnelTimeMetrics?: boolean
  /** Funnel visualization style: 'bars' (horizontal bars) or 'funnel' (trapezoid funnel shape) */
  funnelStyle?: 'bars' | 'funnel'
  /** Show step-to-step conversion rate (default: true) */
  showFunnelConversion?: boolean
  /** Show average time-to-convert metric in funnel charts */
  showFunnelAvgTime?: boolean
  /** Show median time-to-convert metric in funnel charts */
  showFunnelMedianTime?: boolean
  /** Show P90 time-to-convert metric in funnel charts */
  showFunnelP90Time?: boolean

  // Retention chart specific display options
  /** Retention display mode: line chart, heatmap table, or combined view */
  retentionDisplayMode?: 'line' | 'heatmap' | 'combined'

  // Waterfall chart specific display options
  showTotal?: boolean
  showConnectorLine?: boolean
  showDataLabels?: boolean

  // Candlestick chart specific display options
  bullColor?: string
  bearColor?: string
  showWicks?: boolean
  rangeMode?: 'ohlc' | 'range'

  // Measure profile chart specific display options
  showReferenceLineAtZero?: boolean
  lineType?: 'monotone' | 'linear' | 'step'

  // Gauge chart specific display options
  minValue?: number
  maxValue?: number
  thresholds?: string | ThresholdBand[]
  showCenterLabel?: boolean
  showPercentage?: boolean
}

/**
 * Interval refresh for one portlet. Overrides the dashboard default. Takes
 * effect only when `features.refresh.enabled` is set.
 */
export interface PortletRefreshConfig {
  /**
   * Refetch every this many seconds, accepting a server result at most this old.
   * Unset inherits the dashboard's `intervalSeconds`.
   */
  intervalSeconds?: number
  /**
   * Skip refreshes while the browser tab is hidden. Unset inherits the
   * dashboard's `pauseWhenHidden`; `false` overrides it.
   */
  pauseWhenHidden?: boolean
}

/** Default interval refresh for every portlet on a dashboard. */
export interface DashboardRefreshConfig {
  /** Refetch every this many seconds unless a portlet sets its own interval. */
  intervalSeconds?: number
  /** Skip refreshes while the browser tab is hidden. */
  pauseWhenHidden?: boolean
}

// Portlet configuration
export interface PortletConfig {
  id: string
  title: string

  /**
   * Canonical format for analysis configuration.
   * This is the single source of truth for all query/chart config.
   * New portlets only save this field. Legacy portlets are migrated on-the-fly.
   */
  analysisConfig?: import('./types/analysisConfig.js').AnalysisConfig

  // === Legacy fields (deprecated - for backward compatibility only) ===
  // These fields are optional and only used for reading old configurations.
  // New portlets do not write these fields.
  /** @deprecated Use analysisConfig.query instead */
  query?: string // JSON string of cube query (CubeQuery, MultiQueryConfig, or ServerFunnelQuery)
  /** @deprecated Use analysisConfig.charts[mode].chartType instead */
  chartType?: ChartType
  /** @deprecated Use analysisConfig.charts[mode].chartConfig instead */
  chartConfig?: ChartAxisConfig
  /** @deprecated Use analysisConfig.charts[mode].displayConfig instead */
  displayConfig?: ChartDisplayConfig
  dashboardFilterMapping?: DashboardFilterMapping // Dashboard filters that apply to this portlet (IDs or entries with member overrides)
  eagerLoad?: boolean // Force immediate loading (overrides dashboard lazy loading setting)
  /** Interval refresh for this portlet (overrides `DashboardConfig.refresh`; needs `features.refresh.enabled`) */
  refresh?: PortletRefreshConfig
  /** @deprecated Use analysisConfig.analysisType instead */
  analysisType?: AnalysisType // Optional - defaults to 'query' when undefined (backward compatible)

  // Funnel mode state (deprecated - now stored in analysisConfig)
  /** @deprecated Use analysisConfig for funnel mode */
  funnelCube?: string | null
  /** @deprecated Use analysisConfig for funnel mode */
  funnelSteps?: FunnelStepState[]
  /** @deprecated Use analysisConfig for funnel mode */
  funnelTimeDimension?: string | null
  /** @deprecated Use analysisConfig for funnel mode */
  funnelBindingKey?: FunnelBindingKey | null
  /** @deprecated Use analysisConfig for funnel mode */
  funnelChartType?: ChartType
  /** @deprecated Use analysisConfig for funnel mode */
  funnelChartConfig?: ChartAxisConfig
  /** @deprecated Use analysisConfig for funnel mode */
  funnelDisplayConfig?: ChartDisplayConfig

  w: number // Grid width
  h: number // Grid height
  x: number // Grid x position
  y: number // Grid y position
}

export type DashboardLayoutMode = 'grid' | 'rows'

export interface DashboardGridSettings {
  cols: number
  rowHeight: number
  minW: number
  minH: number
}

/**
 * One cell along a group's main axis. `portletIds` are stacked perpendicular to
 * the group's `direction`. Cells share the main axis equally and stacks share
 * the cross axis equally - a group is an evenly divided frame, with no
 * per-cell sizing to set or drag.
 */
export interface PortletGroupCell {
  portletIds: string[]
}

/**
 * A "combination portlet": several portlets snapped together so they render
 * inside one card. Layout-only - the portlets themselves stay flat in
 * `DashboardConfig.portlets` and are referenced by id from here.
 *
 * Depth is deliberately capped at two (cells along one axis, a stack inside
 * each). Snapping perpendicular onto an already-stacked portlet joins that
 * stack rather than creating a third level.
 */
export interface PortletGroup {
  id: string
  /** When absent or empty, no title bar is rendered. */
  title?: string
  direction: 'row' | 'column'
  cells: PortletGroupCell[]
}

export interface RowLayoutColumn {
  /** Exactly one of `portletId` / `groupId` is set. */
  portletId?: string
  /** Set when this column hosts a PortletGroup instead of a single portlet. */
  groupId?: string
  w: number
}

export interface RowLayout {
  id: string
  h: number
  columns: RowLayoutColumn[]
}

// Dashboard configuration
export interface DashboardConfig {
  portlets: PortletConfig[]
  layoutMode?: DashboardLayoutMode
  grid?: DashboardGridSettings
  rows?: RowLayout[]
  groups?: PortletGroup[] // Combination portlets (rows layout mode only)
  layouts?: { [key: string]: any } // react-grid-layout layouts
  colorPalette?: string // Name of the color palette to use (defaults to 'default')
  filters?: DashboardFilter[] // Dashboard-level filters that can be applied to portlets
  eagerLoad?: boolean // Force immediate loading for all portlets (default: false, lazy load enabled)
  /** Default interval refresh for every portlet (needs `features.refresh.enabled`) */
  refresh?: DashboardRefreshConfig
  // Thumbnail fields for dashboard preview/sharing
  thumbnailData?: string  // Transient: base64 data URI for upload (cleared by server after processing)
  thumbnailUrl?: string   // Permanent: CDN URL after server-side processing
}

// Analysis type for explicit mode selection in AnalysisBuilder
// 'query' supports both single and multi-query (add more queries via + button)
// 'funnel' for funnel analysis with sequential steps
// 'flow' for bidirectional flow analysis with Sankey visualization
// 'retention' for cohort-based retention analysis
export type AnalysisType = 'query' | 'funnel' | 'flow' | 'retention'

/**
 * State for a single funnel step (dedicated for Funnel mode)
 * Each step represents a stage in the funnel with its own cube and filters
 */
export interface FunnelStepState {
  /** Unique step identifier */
  id: string
  /** Display name for the step (e.g., "Signup", "Purchase") */
  name: string
  /** Which cube this step uses (for multi-cube funnels) */
  cube: string
  /** Filters that define which events qualify for this step */
  filters: Filter[]
  /** Time window from previous step (ISO 8601 duration, e.g., "P7D" for 7 days) */
  timeToConvert?: string
}

// Filter types - hierarchical structure supporting AND/OR logic
export type FilterOperator = 
  // String operators
  | 'equals' | 'notEquals' | 'contains' | 'notContains' 
  | 'startsWith' | 'notStartsWith' | 'endsWith' | 'notEndsWith'
  | 'like' | 'notLike' | 'ilike'
  // Numeric operators  
  | 'gt' | 'gte' | 'lt' | 'lte' | 'between' | 'notBetween'
  // Array operators
  | 'in' | 'notIn'
  // PostgreSQL array operators
  | 'arrayContains' | 'arrayOverlaps' | 'arrayContained'
  // Null/Empty operators
  | 'set' | 'notSet' | 'isEmpty' | 'isNotEmpty'
  // Date operators
  | 'inDateRange' | 'beforeDate' | 'afterDate'
  // Regex operators
  | 'regex' | 'notRegex'

export interface SimpleFilter {
  /** Compare the text of a stored ID when looking up category display labels. */
  compareAs?: 'categoryKey'
  member: string
  operator: FilterOperator
  values: any[]
  dateRange?: string | string[]
}

export interface GroupFilter {
  type: 'and' | 'or'
  filters: Filter[]
}

export type Filter = SimpleFilter | GroupFilter

// Dashboard filter with ID and label for dashboard-level filtering
export interface DashboardFilter {
  id: string // Unique identifier for the filter
  label: string // Display label for the filter
  filter: Filter // The actual filter definition
  isUniversalTime?: boolean // When true, applies to all timeDimensions in portlets (ignores member field)
}

// Mapping entry connecting a dashboard filter to a portlet, optionally
// rewriting the filter's member to a different field for that portlet
export interface DashboardFilterMappingEntry {
  filterId: string // The dashboard filter this entry refers to
  member?: string // When set, the filter's member is rewritten to this field for this portlet (SimpleFilter only)
}

// A portlet's dashboard filter mapping. Plain strings (filter IDs) remain
// supported for backward compatibility with saved dashboards; object entries
// are only needed when a per-portlet member override is used.
export type DashboardFilterMapping = Array<string | DashboardFilterMappingEntry>

// Cube query types
export interface CubeQuery {
  measures?: string[]
  dimensions?: string[]
  timeDimensions?: Array<{
    dimension: string
    granularity?: string
    dateRange?: string[] | string
    fillMissingDates?: boolean
    /**
     * Array of date ranges for period-over-period comparison.
     * When specified, queries are executed for each period and results are merged.
     */
    compareDateRange?: (string | [string, string])[]
  }>
  filters?: Filter[]
  order?: { [key: string]: 'asc' | 'desc' }
  limit?: number
  offset?: number
  segments?: string[]
  /** Value for filled time buckets; `null` leaves a gap. Unset fills with 0. */
  fillMissingDatesValue?: number | null
  /** When true, returns raw row-level data without GROUP BY or aggregation */
  ungrouped?: boolean
  /**
   * Ask the server for the number of rows the query would return with no
   * limit/offset, read back via `CubeResultSet.totalCount()`. Costs a second
   * round trip, so only paginated views set it.
   */
  total?: boolean
}

/**
 * Merge strategy for combining multiple query results
 * - 'concat': Append rows with __queryIndex marker (for separate series per query)
 * - 'merge': Align data by common dimension key (for combined visualization)
 *
 * Note: For funnel analysis, use the dedicated funnel mode (analysisType === 'funnel')
 */
export type QueryMergeStrategy = 'concat' | 'merge'

/**
 * Configuration for multi-query portlets
 * Detected by presence of 'queries' array property
 *
 * Note: For funnel analysis, use the dedicated funnel mode (analysisType === 'funnel')
 */
export interface MultiQueryConfig {
  queries: CubeQuery[]
  mergeStrategy: QueryMergeStrategy
  mergeKeys?: string[]        // Dimensions to align on (for 'merge' strategy) - composite key
  queryLabels?: string[]      // User-defined labels per query
}

/**
 * Type guard to detect multi-query configuration
 */
export function isMultiQueryConfig(obj: unknown): obj is MultiQueryConfig {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'queries' in obj &&
    Array.isArray((obj as MultiQueryConfig).queries) &&
    (obj as MultiQueryConfig).queries.length > 0
  )
}

export interface CubeQueryOptions {
  skip?: boolean
  resetResultSetOnChange?: boolean
  /** Keep the query current by refetching it every 10 seconds (Cube.js `subscribe`). */
  subscribe?: boolean
}

export interface CubeApiOptions {
  apiUrl?: string
  token?: string
  headers?: Record<string, string>
  credentials?: 'include' | 'omit' | 'same-origin'
  /**
   * Floor, in seconds, for how often `CubeClient.subscribe` refetches. It
   * refetches every 10 seconds unless this is larger. (`useCubeQuery`'s
   * `subscribe` is floored by `features.refresh.minIntervalSeconds` instead.)
   */
  minSubscribeIntervalSeconds?: number
}

/**
 * A usage event as the browser sends it to `POST {apiUrl}/events`, matching the
 * server's usage-event model.
 */
export interface UsageEventPayload {
  /** A catalog event name, such as `dashboard.view`. */
  name: string
  /** A UUID. Sinks use it to deduplicate. */
  id: string
  /** When the event happened, as an ISO 8601 UTC instant. */
  timestamp: string
  schemaVersion: number
  attributes: Readonly<Record<string, string | number | readonly string[]>>
  /** Context the host supplied. The server passes it on marked as untrusted. */
  clientContext?: Readonly<Record<string, string>>
}

/**
 * Context the host attaches to a usage event, such as its analytics session ID
 * under `session.id` or the page path. Empty values are left out.
 */
export type UsageEventClientContext = Record<string, string | null | undefined>

/**
 * Host options for the usage events drizzle-cube's dashboard components emit.
 * The browser sends usage events only when the server's `/meta` reports a
 * usage-event sink, so a host without a sink sees no event requests.
 *
 * Each event goes to `POST {apiUrl}/events` with the API URL, headers and token
 * in effect when it happened. A host that authenticates with cookies sends the
 * cookies the browser holds when the request leaves.
 */
export interface UsageEventsClientOptions {
  /**
   * Returns context to attach to each usage event. Called once per event, when
   * the event happens. The server hands it to its sinks marked as untrusted,
   * because the browser supplied it. At most 8 entries are kept; an entry with
   * an empty value, a key over 64 characters or a value over 256 characters is
   * left out. When the call throws, the event goes without context.
   */
  getClientContext?: () => UsageEventClientContext | null | undefined
}

// Result set types
/**
 * An unknown member the server rejected, mirroring the server's
 * `QueryValidationIssue`. `source` is what decides the response: a projected
 * member can be dropped and the query re-run, whereas dropping a filter would
 * widen the result set and must stay an error.
 */
export interface CubeValidationIssue {
  source: 'measure' | 'dimension' | 'timeDimension' | 'filter'
  member: string
  message: string
}

/**
 * Why the server refused a query: the fixed code of one validation error, the
 * members it is about and, for an error about one filter, the operator. It
 * holds no value the query sent, so it can be reported where the message
 * cannot.
 */
export interface CubeValidationReason {
  /** The translation key of the error's message, the same in every locale. */
  code: string
  members: string[]
  operator?: string
}

export interface CubeResultSet {
  rawData(): any[]
  tablePivot(): any[]
  series(): any[]
  annotation(): any
  loadResponse?: any
  cacheInfo?(): { hit: true; cachedAt: string; ttlMs: number; ttlRemainingMs: number } | undefined
  /** When the server sent the response (ISO string). On a cache hit the rows were computed at `cacheInfo().cachedAt`. */
  lastRefreshTime?(): string | undefined
  /** Rows the query would return without limit/offset — only when `total: true` was asked for. */
  totalCount?(): number | undefined
}

// Component props
/**
 * A time window the host applies outside the query (for example on its
 * server), as date-time strings `Date.parse` reads. Only used to pick the
 * granularity when `features.autoGranularity` is on; it does not filter.
 */
export interface DateRangeHint {
  from: string
  to: string
}

export interface AnalyticsPortletProps {
  query: string
  chartType: ChartType
  chartConfig?: ChartAxisConfig
  displayConfig?: ChartDisplayConfig
  dashboardFilters?: DashboardFilter[] // Dashboard-level filters to merge with portlet query
  dashboardFilterMapping?: DashboardFilterMapping // Dashboard filters that apply to this portlet (IDs or entries with member overrides)
  eagerLoad?: boolean // Force immediate loading (default: false, lazy load enabled)
  /**
   * Pick each time dimension's granularity from the span of its date range at
   * query time (features.autoGranularity on dashboards). Only time dimensions
   * with a granularity change; the saved query does not (default: false)
   */
  autoGranularity?: boolean
  /** Range auto granularity uses when the query has none (the host applies the window itself) */
  dateRangeHint?: DateRangeHint
  /**
   * The portlet refreshes on an interval: while scrolled away its queries are
   * disabled, so ticks only mark them stale and it fetches once back in view.
   * Without it a loaded portlet stays live when scrolled away.
   */
  hasIntervalRefresh?: boolean
  isVisible?: boolean // Whether the portlet is visible in the viewport (for lazy loading)
  height?: string | number
  title?: string
  colorPalette?: ColorPalette  // Complete palette with both colors and gradient
  loadingComponent?: ReactNode // Custom loading indicator (defaults to LoadingIndicator)
  /**
   * The chart starts with this view state instead of the default state. Read
   * one time, on mount. Pass the `viewState` of a PortletExpandPayload without
   * changes; a state with an unknown shape gives the default state.
   */
  initialViewState?: PortletViewState
  onDebugDataReady?: (debugData: {
    chartConfig: ChartAxisConfig
    displayConfig: ChartDisplayConfig
    queryObject: any
    data: any[] | FlowChartData | RetentionChartData
    chartType: ChartType
    cacheInfo?: { hit: true; cachedAt: string; ttlMs: number; ttlRemainingMs: number } | null
    drillState?: {
      isDrilling: boolean
      drillPath: Array<{
        id: string
        label: string
        clickedValue?: unknown
        dimension?: string
        granularity?: string
        hierarchy?: string
      }>
      currentDrillDepth: number
      originalQuery: any
      activeQuery: any
    }
  }) => void
  /** Reports when the portlet's rows were computed and whether it is fetching, on every change. */
  onFreshnessChange?: (freshness: PortletFreshness) => void
  /** Passed to the chart as `ChartProps.onExportReady`. */
  onExportReady?: (handler: ChartExportHandler | null) => void
  /** Passed to the chart as `ChartProps.onExported`. */
  onExported?: ChartProps['onExported']
}

/** Freshness of a portlet's data, as reported by `AnalyticsPortlet`. */
export interface PortletFreshness {
  /** When the rows were computed on the server (cache time on a hit, else response time). */
  computedAt?: string
  /** Whether a fetch is in flight. */
  isFetching: boolean
}

/**
 * Host-owned dashboard record fields the library does not store in DashboardConfig.
 * Supplied so the dashboard import/export feature can write them into the export
 * file and derive a filename; the library never persists them itself.
 */
export interface DashboardMeta {
  name?: string
  description?: string
}

/**
 * View state of one chart instance: state that the chart keeps in its own
 * instance and that the dashboard config does not store. The host only
 * carries it from one chart instance to another; it does not read it.
 */
export interface PortletViewState {
  /** Drill-down state of the portlet. */
  drill?: unknown
  /** Server-side paging and sorting state of the portlet (records table). */
  pagination?: unknown
  /** State that the chart component reports with `onViewStateChange`. */
  chart?: unknown
}

/** What a card gives the host when the user clicks its Expand button. */
export interface PortletExpandPayload {
  portletId: string
  title: string
  /** The resolved card properties, including export reporting for its dashboard visit. */
  chartProps: AnalyticsPortletProps
  /** The view state of the card chart when the user clicked Expand. */
  viewState: PortletViewState
}

/** Imperative handle of `AnalyticsPortlet`. */
export interface AnalyticsPortletRef {
  /**
   * Refetch the portlet's data. `maxAgeSeconds` accepts a cached server result
   * at most that old; `bustCache: true` is max-age 0.
   */
  refresh: (options?: MaxAgeOptions) => void
  /** Returns the current view state of this chart instance. */
  getViewState: () => PortletViewState
}

/**
 * How the viewer reached a dashboard: `automatic` when the app chose the
 * dashboard for them, such as a redirect to the last-viewed dashboard;
 * `navigated` otherwise.
 */
export type DashboardEntryType = 'automatic' | 'navigated'

export interface AnalyticsDashboardProps {
  /** Remount with a different React key when switching to another dashboard record. */
  config: DashboardConfig
  editable?: boolean
  dashboardFilters?: DashboardFilter[] // Programmatic dashboard filters (merged with config.filters)
  /**
   * Requests updated prop overrides only, preserving config filter metadata, with
   * the ID of the filter the viewer changed. Values remain unchanged until the
   * host updates dashboardFilters. Without this callback, prop-owned filters are
   * read-only. Config-only values use onConfigChange, or temporary viewer state
   * when that callback is absent.
   */
  onDashboardFiltersChange?: (filters: DashboardFilter[], changedFilterId: string) => void
  loadingComponent?: ReactNode // Custom loading indicator for all portlets (defaults to LoadingIndicator)
  onConfigChange?: (config: DashboardConfig) => void
  onSave?: (config: DashboardConfig) => Promise<void> | void
  onSaveThumbnail?: (thumbnailData: string) => Promise<string | void> // Callback to save thumbnail separately (called on edit mode exit)
  onDirtyStateChange?: (isDirty: boolean) => void
  /** Name/description of the host's dashboard record, written into dashboard exports (features.dashboardImportExport) */
  dashboardMeta?: DashboardMeta
  /**
   * Called after a dashboard import has replaced the config, when the imported file
   * carries a name. Lets the host rename its dashboard record to match. Optional:
   * without it an import only replaces the config.
   */
  onDashboardMetaChange?: (meta: { name: string; description?: string }) => Promise<void> | void
  /**
   * Replaces the built-in Expand modal: the Expand button calls this handler
   * and does not open the modal. The handler does not show the button;
   * `features.portletExpand` shows it.
   */
  onPortletExpand?: (payload: PortletExpandPayload) => void
  /** Time window the host applies itself; features.autoGranularity picks granularities from it when a query has no range */
  dateRangeHint?: DateRangeHint
  /**
   * The host's ID for this dashboard: at most 128 characters, without
   * whitespace. With it, the dashboard sends a `dashboard.view` usage event
   * once per visit, when a card first shows a usable result while the page is
   * visible. Without it, such as on a page that creates a new dashboard, it
   * sends none. A new ID starts a new visit, so change it together with the
   * config it identifies. Usage events go out only when the server has a
   * usage-event sink.
   */
  dashboardId?: string
  /**
   * How the viewer reached this dashboard, sent with its views. Defaults to
   * `navigated`. It is read when a visit starts, so clearing a redirect marker
   * after the landing does not change the visit.
   */
  entryType?: DashboardEntryType
}

/**
 * An export that a chart runs for the Download button of the dashboard card.
 * `fileName` is the name that the built-in XLSX export gives to the file of
 * the card, with its extension. The card shows the export in progress until
 * the promise settles.
 */
export type ChartExportHandler = (context: { fileName: string }) => Promise<void>

/** What a chart that loads its own data reports through `ChartProps.onDataStateChange`. */
export type ChartDataState = 'usable' | 'failed'

export interface ChartProps {
  data: any[]
  chartConfig?: ChartAxisConfig
  displayConfig?: ChartDisplayConfig
  queryObject?: CubeQuery
  height?: string | number
  colorPalette?: ColorPalette  // Complete palette with both colors and gradient

  // Drill-down support
  /** Handler for data point clicks - fires ChartDataPointClickEvent */
  onDataPointClick?: (event: import('./types/drill.js').ChartDataPointClickEvent) => void
  /** Whether drill-down is enabled (shows pointer cursor on clickable elements) */
  drillEnabled?: boolean

  /**
   * Server-side pagination, supplied by hosts that can re-query (the dashboard
   * portlet). Absent in the AnalysisBuilder preview, the notebook and plugin
   * hosts, where a chart pages and sorts over the rows it already has.
   */
  pagination?: ChartPagination

  /**
   * State that the chart component reported with `onViewStateChange` in another
   * instance. Read it one time, on mount, and check its shape before use: on
   * an unknown shape, use the default state.
   */
  initialViewState?: unknown
  /** Report the state that the chart keeps in its own instance, for example its page */
  onViewStateChange?: (state: unknown) => void

  /**
   * Set only by a host that shows a Download action for the chart: the
   * dashboard card, when `features.xlsExport` is enabled and the card shows
   * its header or, for a grouped card, its hover strip. A card that hides its
   * header in view mode sends no callback. The chart registers
   * its export handler. The card then shows Download also without debug data,
   * and the button calls the handler in place of the built-in export. Send
   * `null` to remove the handler, also when the chart unmounts. Without this
   * callback, the chart shows its own export control if it has one.
   */
  onExportReady?: (handler: ChartExportHandler | null) => void
  /**
   * The id of the latest Refresh: `null` until the first Refresh, then a new
   * id on each Refresh. A chart that loads its own data (`fetchesOwnData`)
   * reads it to tell a Refresh from a remount. The dashboard portlet sends it
   * to every chart. The AnalysisBuilder preview sends a new id only to a chart
   * whose config sets `fetchesOwnData`.
   */
  refreshId?: string | null
  /**
   * The title of the portlet that shows the chart. The dashboard portlet sends
   * it. A chart with its own export control can name its file with
   * `portletXlsxFilename(title)`, as the Download action of the card does.
   * Absent in the AnalysisBuilder preview.
   */
  title?: string
  /**
   * Set only on a card of a dashboard that has a `dashboardId`, for a chart
   * whose config sets `fetchesOwnData`. Report `usable` after the current
   * query's own load completes and the chart shows its result, including an
   * empty result. Report `failed` if that load fails. When the query changes,
   * wait for the new query's load to finish before reporting again. A change
   * to this callback alone does not make the previous query's rows current.
   * The dashboard counts reports toward its view like other cards' results.
   */
  onDataStateChange?: (change: { state: ChartDataState }) => void
  /**
   * Set on a card of a dashboard that has a `dashboardId`, and on the chart of
   * its built-in Expand modal or a host view rendered from the Expand
   * payload's chart props. Call it once for every export the chart runs,
   * whether the card's Download started it through the handler the chart
   * registered with `onExportReady` or the chart's own control did. Call it
   * after the file is produced, never for an export that failed. `format` is a
   * short code without whitespace, such as `xlsx` or `csv`, and `rowCount` is
   * the number of data rows in the file. The dashboard sends each call as one
   * `portlet.export` usage event; an export the chart does not report is not
   * counted. The card's built-in export reports itself.
   */
  onExported?: (exported: { format: string; rowCount: number }) => void
}

/**
 * Paging and sorting state a host drives on the chart's behalf.
 *
 * Sort lives here rather than in the chart because with server-side paging a
 * header click has to re-order the whole result set: sorting only the loaded
 * page would put the wrong rows on page 1.
 */
export interface ChartPagination {
  page: number
  pageSize: number
  pageSizeOptions: number[]
  /** Total matching rows, once the server has reported one. */
  total?: number
  sort?: { column: string; direction: 'asc' | 'desc' }
  setPage: (page: number) => void
  setPageSize: (pageSize: number) => void
  /** Cycles the column asc → desc → unsorted, resetting to the first page. */
  toggleSort: (column: string) => void
}

// Thumbnail feature configuration
export interface ThumbnailFeatureConfig {
  enabled: boolean
  width?: number   // default: 1600 (higher resolution for crisp thumbnails)
  height?: number  // default: 1200 (4:3 aspect ratio)
  format?: 'png' | 'jpeg'  // default: 'png'
  quality?: number // 0-1, mainly for jpeg (PNG ignores this)
}

// XLS export feature configuration (requires exceljs peer dependency)
export interface XlsExportFeatureConfig {
  enabled: boolean
  /** Optional prefix for exported filenames (default: portlet title) */
  filenamePrefix?: string
}

// Dashboard JSON import/export feature configuration (no extra dependency)
export interface DashboardImportExportFeatureConfig {
  enabled: boolean
  /** Optional prefix for exported filenames (default: none; the file is named after the dashboard) */
  filenamePrefix?: string
}

/**
 * Opt-in gate for dashboard and portlet interval refresh. Nothing refreshes on
 * an interval unless `enabled` is true, and `manualRefresh` turns it off.
 */
export interface RefreshFeatureConfig {
  enabled: boolean
  /** Floor for every refresh interval, in seconds (default: 5) */
  minIntervalSeconds?: number
}

/**
 * A view-mode action of a dashboard card, in the card header or in the hover
 * strip of a grouped card. `features.portletActionOrder` sets their order.
 */
export type PortletActionId = 'pauseRefresh' | 'refresh' | 'expand' | 'copy' | 'download'

// Features configuration
export interface FeaturesConfig {
  enableAI?: boolean // Default: true for backward compatibility
  aiEndpoint?: string // Custom AI endpoint (default: '/api/ai/generate')
  /**
   * Custom endpoint for AI analysis of EXPLAIN plans, used by the built-in
   * execution plan panel (default: '/api/ai/explain/analyze').
   * Set this when the AI routes are mounted under a non-default path.
   * An `aiEndpoint` passed directly to `useExplainAI()` takes precedence.
   */
  aiExplainEndpoint?: string
  showSchemaDiagram?: boolean // Show schema visualization button in AnalysisBuilder results panel (requires @xyflow/react and @dagrejs/dagre)
  useAnalysisBuilder?: boolean // Deprecated - AnalysisBuilder modal is now always used (PortletEditModal was removed)
  editToolbar?: 'floating' | 'top' | 'both' // Which edit toolbar(s) to show: 'floating' only, 'top' only, or 'both' (default: 'both')
  floatingToolbarPosition?: 'left' | 'right' // Position of floating toolbar when enabled (default: 'right')
  thumbnail?: ThumbnailFeatureConfig // Optional dashboard thumbnail capture on save
  manualRefresh?: boolean // When true, queries don't auto-execute on config changes. User must click Refresh. (default: false)
  xlsExport?: XlsExportFeatureConfig // Optional XLSX data export from portlets (requires exceljs)
  dashboardImportExport?: DashboardImportExportFeatureConfig // Optional dashboard export/import as a JSON file (toolbar buttons)
  /** Set to false to make Shift-click use ordinary refresh. Defaults to true. */
  shiftClickCacheBypass?: boolean
  refresh?: RefreshFeatureConfig // Optional interval refresh for dashboards and portlets (default: off)
  portletExpand?: boolean // Show an Expand button on dashboard cards in view mode. It opens the chart in a built-in modal, or calls AnalyticsDashboard's onPortletExpand when set. Not in the mobile stacked layout (default: false)
  hiddenChartTypes?: ChartType[] // Chart types to leave out of the AnalysisBuilder chart type picker and its automatic chart switch. Built-in or custom; they stay registered, so saved portlets of these types still render (default: [])
  desktopMinWidth?: number // Dashboard container width in px at and above which the grid renders unscaled and Edit is enabled. Below it (down to 768) the 1200px design is scaled down and read-only. Set 1024 to edit on a laptop with a sidebar; values below 768 are raised to 768 (default: 1200)
  autoGranularity?: boolean // Dashboard portlets pick each time dimension's granularity from the span of its date range at query time: up to 2 hours minute, 2 days hour, 60 days day, a year week, then month. The range is the query's own (including dashboard date filters), else DashboardProvider's dateRangeHint. Only time dimensions with a granularity change; the saved config does not (default: false)
  dateRangeFilter?: boolean // Offer dashboard date-range filters (the universal time filter): the "+ Date Range" button in edit mode, the date controls of the filter bar, and the chips of saved date-range filters. False removes them all, for a host that owns the time range; saved date-range filters still apply to queries (default: true)
  showDebug?: boolean // Show the "Debug chart configuration" button next to a dashboard card's title in edit mode (and in PortletContainer). False hides it; the debug data is still collected for the XLSX export (default: true)
  portletActionOrder?: PortletActionId[] // Order of the view-mode actions of a dashboard card, in the header and in the hover strip of a grouped card. Listed actions come first, in the listed order; the others follow in the default order. It changes the DOM order, so keyboard focus follows it. It does not show or hide an action (default: ['pauseRefresh', 'refresh', 'expand', 'copy', 'download'])
  sortSeries?: boolean // Default for displayConfig.sortSeries on every chart that has no value of its own: Bar, Line, Area, Pie, Radar and Treemap order their series largest first (by total over the x axis), so the largest series gets the first palette colour. No effect on a Treemap with a series field or a Radar without xAxis/yAxis config. Saved configs do not change (default: false)
  defaultPaletteFirst?: boolean // List the palette named 'default' first in the dashboard and AnalysisBuilder palette pickers, also when a host palette replaces it. The other palettes stay sorted by label (default: false, all sorted by label)
}

// Grid layout types (simplified)
export interface GridLayout {
  i: string
  x: number
  y: number
  w: number
  h: number
  minW?: number
  minH?: number
}

export interface ResponsiveLayout {
  [breakpoint: string]: GridLayout[]
}

// Dashboard display modes for responsive layout
export type DashboardDisplayMode = 'desktop' | 'scaled' | 'mobile'

// Re-export funnel types
export type {
  FunnelBindingKey,
  FunnelBindingKeyMapping,
  FunnelStep,
  FunnelConfig,
  FunnelStepResult,
  FunnelExecutionResult,
  FunnelChartData,
  FunnelValidationError,
  FunnelValidationResult,
  UseFunnelQueryOptions,
  UseFunnelQueryResult,
  ServerFunnelQuery,
} from './types/funnel.js'

/**
 * Type guard to detect server funnel query format
 * Used to distinguish { funnel: {...} } from CubeQuery or MultiQueryConfig
 */
export function isServerFunnelQuery(obj: unknown): obj is import('./types/funnel.js').ServerFunnelQuery {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    'funnel' in obj &&
    typeof (obj as { funnel: unknown }).funnel === 'object'
  )
}

// Re-export flow types
export type {
  FlowStartingStep,
  ServerFlowQuery,
  FlowQueryConfig,
  SankeyNode,
  SankeyLink,
  FlowResultRow,
  FlowChartData,
  FlowSliceState,
  FlowSliceActions,
} from './types/flow.js'

export { isServerFlowQuery, isSankeyData } from './types/flow.js'

// ============================================================================
// EXPLAIN PLAN TYPES
// These types mirror the server-side types in src/server/types/executor.ts
// ============================================================================

/**
 * Options for EXPLAIN query execution
 */
export interface ExplainOptions {
  /** Use EXPLAIN ANALYZE to actually execute the query and get real timing (PostgreSQL, MySQL 8.0.18+) */
  analyze?: boolean
}

/**
 * A single operation/node in the query execution plan
 * Normalized structure across all databases
 */
export interface ExplainOperation {
  /** Operation type (e.g., 'Seq Scan', 'Index Scan', 'Hash Join', 'Sort') */
  type: string
  /** Table name if applicable */
  table?: string
  /** Index name if used */
  index?: string
  /** Estimated row count from planner */
  estimatedRows?: number
  /** Actual row count (if ANALYZE was used) */
  actualRows?: number
  /** Estimated cost (database-specific units) */
  estimatedCost?: number
  /** Filter condition if any */
  filter?: string
  /** Additional details specific to this operation */
  details?: string
  /** Nested/child operations */
  children?: ExplainOperation[]
}

/**
 * Summary statistics from the execution plan
 */
export interface ExplainSummary {
  /** Database engine type */
  database: 'postgres' | 'mysql' | 'sqlite'
  /** Planning time in milliseconds (if available) */
  planningTime?: number
  /** Execution time in milliseconds (if ANALYZE was used) */
  executionTime?: number
  /** Total estimated cost */
  totalCost?: number
  /** Quick flag: true if any sequential scans detected */
  hasSequentialScans: boolean
  /** List of indexes used in the plan */
  usedIndexes: string[]
}

/**
 * Result of an EXPLAIN query
 * Provides both normalized structure and raw output
 */
export interface ExplainResult {
  /** Normalized hierarchical plan as operations */
  operations: ExplainOperation[]
  /** Summary statistics */
  summary: ExplainSummary
  /** Raw EXPLAIN output as text (for display) */
  raw: string
  /** Original SQL query */
  sql: {
    sql: string
    params?: unknown[]
  }
}

// ============================================================================
// AI EXPLAIN ANALYSIS TYPES
// These types mirror the server-side types in src/server/types/executor.ts
// ============================================================================

/**
 * A recommendation from AI analysis of an execution plan
 */
export interface ExplainRecommendation {
  /** Type of recommendation */
  type: 'index' | 'table' | 'cube' | 'general'
  /** Severity/priority of the recommendation */
  severity: 'critical' | 'warning' | 'suggestion'
  /** Short actionable title */
  title: string
  /** Detailed explanation of why this helps */
  description: string
  /** Actionable SQL statement (e.g., CREATE INDEX) - for index/table recommendations */
  sql?: string
  /** TypeScript code snippet to add to cube definition - for cube recommendations */
  cubeCode?: string
  /** Which cube to modify - for cube recommendations */
  cubeName?: string
  /** Affected database table */
  table?: string
  /** Affected columns */
  columns?: string[]
  /** Expected performance improvement */
  estimatedImpact?: string
}

/**
 * Issue identified in the execution plan
 */
export interface ExplainIssue {
  /** Type of issue */
  type: 'sequential_scan' | 'missing_index' | 'high_cost' | 'sort_operation' | string
  /** Description of the issue */
  description: string
  /** Severity level */
  severity: 'high' | 'medium' | 'low'
}

/**
 * AI-generated analysis of an execution plan
 */
export interface AIExplainAnalysis {
  /** One-sentence description of what the query does */
  summary: string
  /** Overall performance assessment */
  assessment: 'good' | 'warning' | 'critical'
  /** Reason for the assessment */
  assessmentReason: string
  /** Detailed explanation of the query's purpose and structure */
  queryUnderstanding: string
  /** Issues identified in the execution plan */
  issues: ExplainIssue[]
  /** Actionable recommendations for improvement */
  recommendations: ExplainRecommendation[]
  /** Metadata from the AI analysis */
  _meta?: {
    model: string
    usingUserKey: boolean
  }
}

// Re-export drill types
export type {
  ChartDataPointClickEvent,
  DrillOptionType,
  DrillScope,
  DrillOption,
  DrillPathEntry,
  DrillResult,
  UseDrillInteractionOptions,
  DrillInteraction,
  DrillInteractionState,
  DrillMenuProps,
  DrillBreadcrumbProps,
} from './types/drill.js'
