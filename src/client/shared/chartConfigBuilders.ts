/**
 * Per-chart-type axis configuration builders.
 *
 * Each builder maps the current metrics/breakdowns selection onto the
 * `ChartAxisConfig` shape for one family of chart types. Splitting these out
 * of the single large `buildChartConfig` switch keeps each unit small and
 * keeps the per-type logic next to the chart it configures.
 */

import type { ChartType, ChartAxisConfig } from '../types.js'
import type { MetricItem, BreakdownItem } from '../components/AnalysisBuilder/types.js'
import type { ChartConfigBuildContext } from '../charts/chartConfigs.js'
import { chartConfigRegistry } from '../charts/chartConfigRegistry.js'

/**
 * Resolved breakdown selections passed to every axis builder.
 */
export interface AxisBuilderContext {
  metrics: MetricItem[]
  breakdowns: BreakdownItem[]
  timeDimension: BreakdownItem | undefined
  dimension: BreakdownItem | undefined
  dimensions: BreakdownItem[]
}

type AxisBuilder = (ctx: ChartConfigBuildContext) => ChartAxisConfig

const measureFields = (metrics: MetricItem[]): string[] => metrics.map((m) => m.field)

const firstMeasure = (metrics: MetricItem[]): string[] =>
  metrics.length > 0 ? [metrics[0].field] : []

/**
 * Line / Area: xAxis = first time dimension (prefer) or dimension,
 * yAxis = all measures, series = optional second dimension.
 */
function buildLineConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, timeDimension, dimension, dimensions } = ctx
  return {
    xAxis: timeDimension
      ? [timeDimension.field]
      : dimension
        ? [dimension.field]
        : [],
    yAxis: measureFields(metrics),
    series:
      dimensions.length > 1
        ? [dimensions[1].field]
        : dimension && timeDimension
          ? [dimension.field]
          : []
  }
}

/**
 * Bar: xAxis = first dimension (prefer non-time), yAxis = all measures.
 */
function buildBarConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, timeDimension, dimension, dimensions } = ctx
  return {
    xAxis: dimension
      ? [dimension.field]
      : timeDimension
        ? [timeDimension.field]
        : [],
    yAxis: measureFields(metrics),
    series:
      dimensions.length > 1
        ? [dimensions[1].field]
        : timeDimension && dimension
          ? [timeDimension.field]
          : []
  }
}

/**
 * Pie: xAxis = first dimension (exactly 1), yAxis = first measure (exactly 1).
 */
function buildPieConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, dimension } = ctx
  return {
    xAxis: dimension ? [dimension.field] : [],
    yAxis: firstMeasure(metrics)
  }
}

/**
 * Scatter: xAxis = first dimension or measure, yAxis = first/second measure.
 */
function buildScatterConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, breakdowns, dimension, dimensions } = ctx
  if (metrics.length >= 2) {
    return {
      xAxis: [metrics[0].field],
      yAxis: [metrics[1].field],
      series: dimension ? [dimension.field] : []
    }
  }
  return {
    xAxis: breakdowns.length > 0 ? [breakdowns[0].field] : [],
    yAxis: firstMeasure(metrics),
    series: dimensions.length > 1 ? [dimensions[1].field] : []
  }
}

/**
 * Bubble: xAxis = first measure, yAxis = second measure,
 * sizeField = third measure (or second if only 2),
 * series = first breakdown (dimension or time dimension) for grouping/coloring.
 */
function buildBubbleConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, timeDimension, dimension } = ctx
  return {
    xAxis: metrics.length > 0 ? [metrics[0].field] : [],
    yAxis: metrics.length > 1 ? [metrics[1].field] : [],
    sizeField: metrics.length > 2 ? metrics[2].field : metrics.length > 1 ? metrics[1].field : undefined,
    series: dimension ? [dimension.field] : timeDimension ? [timeDimension.field] : []
  }
}

/**
 * Radar / RadialBar / Treemap: dimension for categories, measure for values.
 */
function buildCategoryValueConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, dimension } = ctx
  return {
    xAxis: dimension ? [dimension.field] : [],
    yAxis: firstMeasure(metrics)
  }
}

/**
 * Activity Grid: dateField = time dimension, valueField = measure.
 */
function buildActivityGridConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, timeDimension } = ctx
  return {
    dateField: timeDimension ? [timeDimension.field] : [],
    valueField: firstMeasure(metrics)
  }
}

/**
 * KPI charts: just need the measure.
 */
function buildKpiConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  return {
    yAxis: firstMeasure(ctx.metrics)
  }
}

/**
 * Table: include all fields.
 */
function buildTableConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, breakdowns } = ctx
  return {
    xAxis: [
      ...breakdowns.map((b) => b.field),
      ...metrics.map((m) => m.field)
    ]
  }
}

/**
 * Records table: every selected field becomes a column, in selection order.
 * Distinct from the table builder only in which key it writes.
 */
function buildRecordsTableConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, breakdowns } = ctx
  return {
    columns: [
      ...breakdowns.map((b) => b.field),
      ...metrics.map((m) => m.field)
    ]
  }
}

/**
 * Markdown doesn't need chart config.
 */
function buildMarkdownConfig(): ChartAxisConfig {
  return {}
}

/**
 * Default fallback: x = first breakdown, y = all measures.
 */
function buildDefaultConfig(ctx: AxisBuilderContext): ChartAxisConfig {
  const { metrics, breakdowns } = ctx
  return {
    xAxis: breakdowns.length > 0 ? [breakdowns[0].field] : [],
    yAxis: measureFields(metrics)
  }
}

/**
 * Lookup of chart type → axis builder. Types not present fall back to
 * `buildDefaultConfig`.
 */
const axisBuilders: Partial<Record<ChartType, AxisBuilder>> = {
  line: buildLineConfig,
  area: buildLineConfig,
  bar: buildBarConfig,
  pie: buildPieConfig,
  scatter: buildScatterConfig,
  bubble: buildBubbleConfig,
  radar: buildCategoryValueConfig,
  radialBar: buildCategoryValueConfig,
  treemap: buildCategoryValueConfig,
  proportionBar: buildPieConfig,
  activityGrid: buildActivityGridConfig,
  kpiNumber: buildKpiConfig,
  kpiDelta: buildKpiConfig,
  kpiText: buildKpiConfig,
  table: buildTableConfig,
  recordsTable: buildRecordsTableConfig,
  markdown: buildMarkdownConfig,
}

/**
 * Resolve the axis builder for a chart type: the chart's own
 * `buildChartConfig` from the registry (so a custom chart can define its
 * defaults), then the built-in rule, then the default.
 */
export function getAxisBuilder(chartType: ChartType): AxisBuilder {
  return chartConfigRegistry[chartType]?.buildChartConfig || axisBuilders[chartType] || buildDefaultConfig
}

const zoneFields = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((field): field is string => typeof field === 'string')
    : typeof value === 'string' ? [value]
      : []

/**
 * Add the fields that the user added to the query to the
 * `addedFieldsDropZone` of the chart type.
 *
 * @param chartType - The selected chart type.
 * @param chartConfig - The chart config before the query change.
 * @param fields - The fields of the query after the change.
 * @param previousFields - The fields of the query before the change.
 * @returns The chart config with the added fields at the end of the drop
 *   zone, or `null` when the chart type has no `addedFieldsDropZone`, the
 *   drop zone is empty, or no field is new and outside every drop zone.
 */
export function addFieldsToDropZone(
  chartType: ChartType,
  chartConfig: ChartAxisConfig,
  fields: string[],
  previousFields: string[]
): ChartAxisConfig | null {
  const config = chartConfigRegistry[chartType]
  const zone = config?.addedFieldsDropZone
  if (!zone) return null
  const zoneValue = zoneFields(chartConfig[zone as keyof ChartAxisConfig])
  if (zoneValue.length === 0) return null

  const previous = new Set(previousFields)
  const assigned = new Set(config.dropZones.flatMap((dropZone) => zoneFields(chartConfig[dropZone.key as keyof ChartAxisConfig])))
  const added = [...new Set(fields)].filter((field) => !previous.has(field) && !assigned.has(field))
  return added.length > 0 ? { ...chartConfig, [zone]: [...zoneValue, ...added] } : null
}
