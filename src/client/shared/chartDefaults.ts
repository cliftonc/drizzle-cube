/**
 * Smart Chart Defaulting System
 *
 * Provides intelligent chart type selection and configuration based on
 * the user's current metrics and breakdowns selection.
 */

import type { ChartType, ChartAxisConfig, ChartDisplayConfig, CubeMeta, CubeQuery } from '../types.js'
import type { MetricItem, BreakdownItem } from '../components/AnalysisBuilder/types.js'
import { chartConfigRegistry } from '../charts/chartConfigRegistry.js'
import type { ChartAvailability, ChartAvailabilityContext } from '../charts/chartConfigs.js'
import { getAxisBuilder } from './chartConfigBuilders.js'

// ============================================================================
// Types
// ============================================================================

/**
 * Result of smart chart defaults calculation
 */
export interface SmartChartDefaults {
  /** The recommended chart type */
  chartType: ChartType
  /** The auto-configured chart axis settings */
  chartConfig: ChartAxisConfig
}

// Re-export from chartConfigs so existing imports keep working
export type { ChartAvailability } from '../charts/chartConfigs.js'

/**
 * Map of chart type availability statuses
 */
export type ChartAvailabilityMap = Record<ChartType, ChartAvailability>

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Check if a breakdown is a time dimension
 */
function isTimeDimension(breakdown: BreakdownItem): boolean {
  return breakdown.isTimeDimension
}

/**
 * Get the first time dimension from breakdowns, if any
 */
function getFirstTimeDimension(breakdowns: BreakdownItem[]): BreakdownItem | undefined {
  return breakdowns.find(isTimeDimension)
}

/**
 * Get the first non-time dimension from breakdowns, if any
 */
function getFirstDimension(breakdowns: BreakdownItem[]): BreakdownItem | undefined {
  return breakdowns.find((b) => !b.isTimeDimension)
}

/**
 * Get all non-time dimensions
 */
function getDimensions(breakdowns: BreakdownItem[]): BreakdownItem[] {
  return breakdowns.filter((b) => !b.isTimeDimension)
}

/**
 * Get all time dimensions
 */
function getTimeDimensions(breakdowns: BreakdownItem[]): BreakdownItem[] {
  return breakdowns.filter(isTimeDimension)
}

// ============================================================================
// Chart Availability
// ============================================================================

/**
 * The chart of the card. Every availability check gets it, so that a chart
 * sees the same context in the chart picker and in the auto-switch.
 */
export interface CurrentChart {
  chartType: ChartType
  chartConfig: ChartAxisConfig
  displayConfig?: ChartDisplayConfig
  /** True while the cube metadata loads. */
  metadataPending?: boolean
}

/**
 * Build a ChartAvailabilityContext from the current metrics/breakdowns.
 * `dimensionCount` intentionally includes time dimensions — a time dimension
 * can serve any role a regular dimension does (pie slices, heatmap axes, etc).
 */
function buildAvailabilityContext(
  metrics: MetricItem[],
  breakdowns: BreakdownItem[],
  currentChart?: CurrentChart
): ChartAvailabilityContext {
  return {
    measureCount: metrics.length,
    dimensionCount: breakdowns.length,
    timeDimensionCount: getTimeDimensions(breakdowns).length,
    ...(currentChart && {
      chartType: currentChart.chartType,
      chartConfig: currentChart.chartConfig,
      displayConfig: currentChart.displayConfig,
      metadataPending: currentChart.metadataPending,
    }),
  }
}

/**
 * Check if a specific chart type is available given current selections.
 * Delegates to each chart's own `isAvailable` declared in its .config.ts —
 * availability requirements live next to the chart they describe, not here.
 */
export function getChartAvailability(
  chartType: ChartType,
  metrics: MetricItem[],
  breakdowns: BreakdownItem[],
  currentChart?: CurrentChart
): ChartAvailability {
  const config = chartConfigRegistry[chartType]
  if (!config || !config.isAvailable) {
    // Charts that don't declare requirements (table, markdown, unknown plugins)
    // are always available.
    return { available: true }
  }
  return config.isAvailable(buildAvailabilityContext(metrics, breakdowns, currentChart))
}

/**
 * Get availability for all chart types. Pass the chart of the card, so that
 * each chart can check the switch from it.
 */
export function getAllChartAvailability(
  metrics: MetricItem[],
  breakdowns: BreakdownItem[],
  currentChart?: CurrentChart
): ChartAvailabilityMap {
  // Derive chart types dynamically from the registry (includes custom plugins)
  const chartTypes = Object.keys(chartConfigRegistry) as ChartType[]

  const availability: Partial<ChartAvailabilityMap> = {}
  for (const chartType of chartTypes) {
    availability[chartType] = getChartAvailability(chartType, metrics, breakdowns, currentChart)
  }

  return availability as ChartAvailabilityMap
}

// ============================================================================
// Smart Chart Type Selection
// ============================================================================

/**
 * Select the best chart type based on current metrics and breakdowns
 *
 * Priority order:
 * 1. If current chart type is still valid, keep it (preserve user intent)
 * 2. If current chart becomes invalid, switch to best alternative:
 *    - Has time dimension → line
 *    - Has dimension + measure → bar
 *    - Has measures only → bar (or kpiNumber if single measure + no breakdowns)
 *    - No fields → keep current
 * 3. Never switch to a type in `hiddenChartTypes` — keep current instead
 *
 * @param currentChart - The chart of the card, for the availability context.
 */
export function selectBestChartType(
  metrics: MetricItem[],
  breakdowns: BreakdownItem[],
  currentChartType: ChartType,
  hiddenChartTypes: readonly ChartType[] = [],
  currentChart?: CurrentChart
): ChartType {
  // Check if current chart type is still valid
  const currentAvailability = getChartAvailability(currentChartType, metrics, breakdowns, currentChart)
  if (currentAvailability.available) {
    return currentChartType
  }

  // No fields selected - keep current
  if (metrics.length === 0 && breakdowns.length === 0) {
    return currentChartType
  }

  const recommendedType = recommendChartType(metrics, breakdowns)

  // The host hid the recommended type - keep current
  if (hiddenChartTypes.includes(recommendedType)) {
    return currentChartType
  }

  return recommendedType
}

/**
 * Pick the chart type that best fits the selected fields, ignoring the current type
 */
function recommendChartType(
  metrics: MetricItem[],
  breakdowns: BreakdownItem[]
): ChartType {
  const hasTimeDimension = getTimeDimensions(breakdowns).length > 0
  const hasDimension = getDimensions(breakdowns).length > 0
  const hasMeasure = metrics.length > 0

  // Priority selection logic
  if (hasTimeDimension && hasMeasure) {
    // Time series data → line chart
    return 'line'
  }

  if (hasDimension && hasMeasure) {
    // Categorical data with measures → bar chart
    return 'bar'
  }

  if (hasMeasure && !hasDimension && !hasTimeDimension) {
    // Measures only, no breakdowns → KPI number (works with just measures)
    return 'kpiNumber'
  }

  // Fallback to table as most versatile (works with any combination)
  return 'table'
}

// ============================================================================
// Smart Chart Config Defaults
// ============================================================================

/**
 * The chart the user leaves when they pick another chart type.
 */
export interface PreviousChart {
  chartType: ChartType
  chartConfig: ChartAxisConfig
}

/**
 * Get smart default chart configuration based on chart type and selections
 *
 * @param previousChart - The chart the user leaves, when they pick another
 *   chart type. A chart's `buildChartConfig` receives it.
 * @param currentChart - The chart of the card, for the availability context.
 */
export function getSmartChartDefaults(
  metrics: MetricItem[],
  breakdowns: BreakdownItem[],
  currentChartType: ChartType,
  hiddenChartTypes: readonly ChartType[] = [],
  previousChart?: PreviousChart,
  currentChart?: CurrentChart
): SmartChartDefaults {
  // First, determine the best chart type
  const chartType = selectBestChartType(metrics, breakdowns, currentChartType, hiddenChartTypes, currentChart)

  // Then, auto-configure the chart axes based on chart type
  const chartConfig = buildChartConfig(chartType, metrics, breakdowns, previousChart)

  return { chartType, chartConfig }
}

/**
 * Build optimal chart configuration for a given chart type
 */
function buildChartConfig(
  chartType: ChartType,
  metrics: MetricItem[],
  breakdowns: BreakdownItem[],
  previousChart?: PreviousChart
): ChartAxisConfig {
  const build = getAxisBuilder(chartType)
  return build({
    metrics,
    breakdowns,
    timeDimension: getFirstTimeDimension(breakdowns),
    dimension: getFirstDimension(breakdowns),
    dimensions: getDimensions(breakdowns),
    previousChartType: previousChart?.chartType,
    previousChartConfig: previousChart?.chartConfig,
  })
}

// ============================================================================
// Chart Type Switch
// ============================================================================

/**
 * The chart of a card: its type, axes and display config.
 */
export interface CardChart {
  chartType: ChartType
  chartConfig: ChartAxisConfig
  displayConfig: ChartDisplayConfig
}

/**
 * What a chart type switch needs besides the two chart types.
 */
export interface ChartSwitchContext {
  metrics: MetricItem[]
  breakdowns: BreakdownItem[]
  /** The query of the card. */
  query: CubeQuery
  /** The cube metadata, or `null` when it has not loaded. */
  metadata: CubeMeta | null
  /** True while the cube metadata loads. */
  metadataPending: boolean
  /**
   * The axes of the new chart, when the caller has them (an auto-switch or an
   * AI response). Omit it to build the axes for the new chart type.
   */
  chartConfig?: ChartAxisConfig
}

/**
 * Resolve a switch of the card from one chart type to another. The axes are
 * built for the chart type the switch goes to, without a new recommendation.
 * When the type changes, the `onChartTypeDeselected` of the chart the card
 * leaves and then the `onChartTypeSelected` of the next chart set the display
 * config.
 *
 * @param from - The chart of the card.
 * @param to - The chart type the card switches to.
 * @param context - The fields, query and metadata of the card.
 * @returns The chart of the card after the switch, or `null` when
 *   `onChartTypeSelected` cancels it.
 */
export function resolveChartSwitch(
  from: CardChart,
  to: ChartType,
  context: ChartSwitchContext
): CardChart | null {
  const chartConfig =
    context.chartConfig ??
    buildChartConfig(to, context.metrics, context.breakdowns, {
      chartType: from.chartType,
      chartConfig: from.chartConfig,
    })
  if (to === from.chartType) {
    return { chartType: to, chartConfig, displayConfig: from.displayConfig }
  }

  const onChartTypeDeselected = chartConfigRegistry[from.chartType]?.onChartTypeDeselected
  const handedOver = onChartTypeDeselected
    ? onChartTypeDeselected(from.displayConfig, to)
    : from.displayConfig
  const onChartTypeSelected = chartConfigRegistry[to]?.onChartTypeSelected
  if (!onChartTypeSelected) {
    return { chartType: to, chartConfig, displayConfig: handedOver }
  }

  const displayConfig = onChartTypeSelected({
    previousChartType: from.chartType,
    chartConfig,
    displayConfig: handedOver,
    query: context.query,
    metadata: context.metadata,
    metadataPending: context.metadataPending,
  })
  return displayConfig === undefined ? null : { chartType: to, chartConfig, displayConfig }
}

// ============================================================================
// Update Logic for AnalysisBuilder
// ============================================================================

/**
 * Determine if chart type should be auto-switched based on selections change
 *
 * Returns the new chart type if a switch is recommended, or null if no change needed.
 *
 * @param metrics - Current metrics selection
 * @param breakdowns - Current breakdowns selection
 * @param currentChartType - Current chart type
 * @param userManuallySelected - Whether user manually selected the current chart type
 * @param hiddenChartTypes - Chart types the host hid; never recommended
 * @param currentChart - The chart of the card, for the availability context
 */
export function shouldAutoSwitchChartType(
  metrics: MetricItem[],
  breakdowns: BreakdownItem[],
  currentChartType: ChartType,
  userManuallySelected: boolean,
  hiddenChartTypes: readonly ChartType[] = [],
  currentChart?: CurrentChart
): ChartType | null {
  // If user manually selected this chart type, only switch if it becomes invalid
  if (userManuallySelected) {
    const availability = getChartAvailability(currentChartType, metrics, breakdowns, currentChart)
    if (availability.available) {
      return null // Keep user's choice
    }
  }

  // Check if a better chart type should be used
  const recommendedType = selectBestChartType(metrics, breakdowns, currentChartType, hiddenChartTypes, currentChart)

  // Only suggest switch if recommended type is different
  if (recommendedType !== currentChartType) {
    return recommendedType
  }

  return null
}

/**
 * Check if a chart config field references valid fields from metrics/breakdowns
 */
function isValidConfigField(
  fieldValue: string | string[] | undefined,
  validFields: Set<string>
): boolean {
  if (!fieldValue) return false
  if (Array.isArray(fieldValue)) {
    return fieldValue.length > 0 && fieldValue.every((f) => validFields.has(f))
  }
  return validFields.has(fieldValue)
}

/**
 * Merge existing chart config with smart defaults
 * Only fills in missing or invalid fields, preserves valid existing config
 */
export function mergeChartConfigWithDefaults(
  existingConfig: ChartAxisConfig,
  smartDefaults: ChartAxisConfig,
  metrics: MetricItem[],
  breakdowns: BreakdownItem[]
): ChartAxisConfig {
  // Build set of valid field names
  const validFields = new Set<string>([
    ...metrics.map((m) => m.field),
    ...breakdowns.map((b) => b.field)
  ])

  const result: ChartAxisConfig = {}

  // For each key in smart defaults, use existing value if valid, otherwise use default
  const allKeys = new Set([
    ...Object.keys(existingConfig),
    ...Object.keys(smartDefaults)
  ]) as Set<keyof ChartAxisConfig>

  for (const key of allKeys) {
    const existingValue = existingConfig[key]
    const defaultValue = smartDefaults[key]

    // Check if existing value is valid
    if (isValidConfigField(existingValue as string | string[] | undefined, validFields)) {
      // Keep existing valid config
      result[key] = existingValue as any
    } else if (defaultValue !== undefined) {
      // Use smart default
      result[key] = defaultValue as any
    }
    // If neither exists or is valid, leave undefined
  }

  return result
}
