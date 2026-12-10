/**
 * Chart Config Validation for Agent Tool
 *
 * Validates chartConfig against drop zone requirements defined in the chart config registry.
 * Auto-infers missing fields from the query structure.
 * Builds per-chart-type guidance for the tool description.
 */

import { t, isTranslationKey } from '../../i18n/runtime.js'
import { chartConfigRegistry } from '../../client/charts/chartConfigRegistry.js'
import type { AxisDropZoneConfig, ChartTypeConfig } from '../../client/charts/chartConfigs.js'

interface ValidationResult {
  isValid: boolean
  errors: string[]
}

/** The chart configs of the host chart types (`AgentConfig.chartTypes`), by chart type key. */
export type HostChartConfigs = Readonly<Record<string, ChartTypeConfig>>

/**
 * Find the config of a chart type: a host chart type, else a built-in chart.
 * A host chart type wins over a built-in chart of the same name, because
 * `chartPluginRegistry.register` on the client replaces that built-in chart.
 */
function findChartConfig(chartType: string, hostConfigs?: HostChartConfigs): ChartTypeConfig | undefined {
  return hostConfigs?.[chartType] ?? (chartConfigRegistry[chartType] as ChartTypeConfig | undefined)
}

/** True if a chartConfig value is non-empty (array with items, or a truthy scalar). */
function hasConfigValue(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : !!value
}

/**
 * Time dimensions that produce a result column. Without a granularity a time
 * dimension is a date filter only (unless the query is ungrouped).
 */
function returnedTimeDimensions(query: Record<string, unknown>): Array<{ dimension: string }> {
  const timeDimensions = (query.timeDimensions as Array<{ dimension: string; granularity?: string }> | undefined) ?? []
  return query.ungrouped ? timeDimensions : timeDimensions.filter(td => Boolean(td.granularity))
}

/** Collect errors for missing mandatory drop zones. */
function validateMandatoryZones(
  config: ChartTypeConfig,
  chartType: string,
  chartConfig: Record<string, unknown> | undefined,
  errors: string[]
): void {
  for (const zone of config.dropZones) {
    if (!zone.mandatory) continue
    if (hasConfigValue(chartConfig?.[zone.key])) continue
    const acceptDesc = zone.acceptTypes?.join('/') ?? 'fields'
    errors.push(t('server.validation.chart.dropZoneRequired', { key: zone.key, chartType, label: zone.label, acceptDesc }))
  }
}

/**
 * Collect errors for drop zones that hold more fields than their `maxItems`.
 * The editor never lets a zone take more, so the agent must not either: a
 * chart may read only the first fields, or a host chart's server may refuse
 * the config.
 */
function validateZoneItemLimits(
  config: ChartTypeConfig,
  chartType: string,
  chartConfig: Record<string, unknown> | undefined,
  errors: string[]
): void {
  for (const zone of config.dropZones) {
    if (zone.maxItems === undefined) continue
    if (!hasConfigValue(chartConfig?.[zone.key])) continue
    const fields = toFieldArray(chartConfig?.[zone.key])
    if (fields.length <= zone.maxItems) continue
    errors.push(t('server.validation.chart.dropZoneTooManyItems', {
      key: zone.key,
      chartType,
      maxItems: zone.maxItems,
      count: fields.length,
      fields: fields.join(', ')
    }))
  }
}

/** Collect the bar-chart xAxis requirement error, if applicable. */
function validateBarXAxis(
  chartConfig: Record<string, unknown> | undefined,
  query: Record<string, unknown>,
  errors: string[]
): void {
  if (hasConfigValue(chartConfig?.xAxis)) return
  const dimensions = (query.dimensions as string[] | undefined) ?? []
  const timeDimensions = returnedTimeDimensions(query)
  const hasDimensions = dimensions.length > 0 || timeDimensions.length > 0
  errors.push(t(hasDimensions
    ? 'server.validation.chart.barXAxisRequired'
    : 'server.validation.chart.barNeedsDimension'))
}

/** Normalize a chartConfig field that may be a string or string[] into a string[]. */
function toFieldArray(value: unknown): string[] {
  return Array.isArray(value) ? (value as string[]) : [value as string]
}

/** Collect the error for series fields that duplicate xAxis fields. */
function validateSeriesNotDuplicatingXAxis(
  chartConfig: Record<string, unknown> | undefined,
  errors: string[]
): void {
  if (!chartConfig?.xAxis || !chartConfig?.series) return
  const xAxisFields = new Set(toFieldArray(chartConfig.xAxis))
  const duplicates = toFieldArray(chartConfig.series).filter(f => xAxisFields.has(f))
  if (duplicates.length > 0) {
    errors.push(t('server.validation.chart.seriesDuplicatesXAxis', { duplicates: duplicates.join(', ') }))
  }
}

/**
 * Collect the record-grain requirement error, if applicable.
 *
 * A listing chart shows one row per record, so its query must be ungrouped —
 * otherwise the rows come back aggregated and the table silently lists group
 * totals instead of records.
 */
function validateRecordGrainQuery(
  config: ChartTypeConfig,
  chartType: string,
  query: Record<string, unknown>,
  errors: string[]
): void {
  if (config.recordGrain !== true) return
  if (query.ungrouped === true) return
  errors.push(t('server.validation.chart.recordGrainNeedsUngrouped', { chartType }))
}

/**
 * Validate chartConfig against the chart type's drop zone requirements.
 * `hostConfigs` adds the host chart types to the built-in charts.
 */
export function validateChartConfig(
  chartType: string,
  chartConfig: Record<string, unknown> | undefined,
  query: Record<string, unknown>,
  hostConfigs?: HostChartConfigs
): ValidationResult {
  const config = findChartConfig(chartType, hostConfigs)
  if (!config) {
    return { isValid: true, errors: [] } // Unknown chart type — skip validation
  }

  // Charts that skip query requirements (e.g., markdown) need no validation
  if (config.skipQuery) {
    return { isValid: true, errors: [] }
  }

  const errors: string[] = []

  validateMandatoryZones(config, chartType, chartConfig, errors)
  validateZoneItemLimits(config, chartType, chartConfig, errors)

  // Listing charts need row-level data, not aggregates
  validateRecordGrainQuery(config, chartType, query, errors)

  // Bar charts must have an xAxis dimension
  if (chartType === 'bar') {
    validateBarXAxis(chartConfig, query, errors)
  }

  // series must not duplicate xAxis (causes sparse, broken-looking charts).
  // A host chart type defines what its zones mean, for example a pivot table
  // that pivots a column it also shows, so the check applies only to the
  // built-in charts.
  if (!hostConfigs?.[chartType]) {
    validateSeriesNotDuplicatingXAxis(chartConfig, errors)
  }

  return { isValid: errors.length === 0, errors }
}

/**
 * Pick a chart type that can actually render the query.
 *
 * A `bar` over a measures-only query has no category axis: `resolveChartAxisFields`
 * reports `axisInvalid` and the portlet renders a config-error card. Rejecting it
 * instead costs the model a full query+portlet rebuild, so swap to a type that
 * shows the same numbers and tell it what happened.
 *
 * The note is model-facing, not user-facing, so it is deliberately not translated.
 */
export function resolveChartTypeFallback(
  chartType: string,
  chartConfig: Record<string, unknown> | undefined,
  query: Record<string, unknown>
): { chartType: string; note?: string } {
  if (chartType !== 'bar') return { chartType }
  if (hasConfigValue(chartConfig?.xAxis)) return { chartType }

  const dimensions = (query.dimensions as string[] | undefined) ?? []
  const timeDimensions = returnedTimeDimensions(query)
  if (dimensions.length > 0 || timeDimensions.length > 0) return { chartType }

  const measureCount = ((query.measures as string[] | undefined) ?? []).length
  const replacement = measureCount === 1 ? 'kpiNumber' : 'table'
  return {
    chartType: replacement,
    note: `Note: chartType was changed from "bar" to "${replacement}" because the query has `
      + 'no dimension, so a bar chart would have no category axis to label its bars. '
      + 'For a real bar chart, put the category in the query\'s dimensions and use a single '
      + 'measure. To plot several measures as an ordered profile instead, use "measureProfile".',
  }
}

/**
 * Auto-infer missing chartConfig fields from the query structure.
 * Fills in xAxis, yAxis, series, sizeField, etc. based on query measures/dimensions
 * and the chart type's drop zone acceptTypes.
 */
/** Query fields extracted for chart-config inference. */
interface InferenceFields {
  measures: string[]
  dimensions: string[]
  timeDimFields: string[]
}

type DropZone = ChartTypeConfig['dropZones'][number]

/** Infer a scalar field (sizeField/colorField): a measure not already used by other zones. */
function inferScalarField(
  zone: DropZone,
  config: ChartTypeConfig,
  result: Record<string, unknown>,
  measures: string[]
): void {
  const accept = zone.acceptTypes ?? []
  if (!accept.includes('measure')) return

  const usedMeasures = new Set<string>()
  for (const z of config.dropZones) {
    if (z.key === zone.key) continue
    const v = result[z.key]
    if (Array.isArray(v)) v.forEach(m => usedMeasures.add(m as string))
    else if (typeof v === 'string') usedMeasures.add(v)
  }
  const available = measures.filter(m => !usedMeasures.has(m))
  if (available.length > 0) {
    result[zone.key] = available[0]
  }
}

/** Every field already assigned to a zone other than `exceptKey`. */
function collectAssignedFields(result: Record<string, unknown>, exceptKey: string): Set<string> {
  const used = new Set<string>()
  for (const [key, value] of Object.entries(result)) {
    if (key === exceptKey) continue
    if (Array.isArray(value)) {
      for (const v of value) if (typeof v === 'string') used.add(v)
    } else if (typeof value === 'string') {
      used.add(value)
    }
  }
  return used
}

/** Infer an array field (xAxis/yAxis/series/...) from accepted candidate field types. */
function inferArrayField(
  zone: DropZone,
  result: Record<string, unknown>,
  fields: InferenceFields
): void {
  const accept = zone.acceptTypes ?? []
  const candidates: string[] = []
  if (accept.includes('dimension')) candidates.push(...fields.dimensions)
  if (accept.includes('timeDimension')) candidates.push(...fields.timeDimFields)
  if (accept.includes('measure')) candidates.push(...fields.measures)

  if (candidates.length === 0) return

  // Never hand the same field to two zones. `result` starts as a copy of the
  // agent's own chartConfig, so this also stops inference filling xAxis with a
  // field the agent put in series and then failing its own duplicate check —
  // and stops heatmap getting one dimension on both axes, or scatter one
  // measure on both.
  // A field that is both a dimension and a time dimension is one result
  // column, so it is listed one time, in first-seen order.
  const used = collectAssignedFields(result, zone.key)
  const filtered = [...new Set(candidates)].filter(f => !used.has(f))
  if (filtered.length === 0) return

  const max = zone.maxItems ?? Infinity
  const sliced = filtered.slice(0, max)
  if (sliced.length > 0) {
    result[zone.key] = sliced
  }
}

export function inferChartConfig(
  chartType: string,
  chartConfig: Record<string, unknown> | undefined,
  query: Record<string, unknown>,
  hostConfigs?: HostChartConfigs
): Record<string, unknown> {
  const config = findChartConfig(chartType, hostConfigs)
  if (!config) {
    return chartConfig ?? {}
  }

  const result: Record<string, unknown> = { ...chartConfig }

  const timeDimensions = returnedTimeDimensions(query)
  const fields: InferenceFields = {
    measures: (query.measures as string[] | undefined) ?? [],
    dimensions: (query.dimensions as string[] | undefined) ?? [],
    timeDimFields: timeDimensions.map(td => td.dimension),
  }

  for (const zone of config.dropZones) {
    if (zone.excludeFromInference) continue // Opt-in only — inferring it changes what renders
    if (hasConfigValue(result[zone.key])) continue // Already set by agent

    if (zone.key === 'sizeField' || zone.key === 'colorField') {
      inferScalarField(zone, config, result, fields.measures)
    } else {
      inferArrayField(zone, result, fields)
    }
  }

  return result
}

/**
 * Resolve a chart-config string that is an i18n key for built-in charts, and may
 * be literal text for plugin charts.
 */
function resolveConfigText(value: string | undefined): string {
  if (!value) return ''
  return isTranslationKey(value) ? t(value) : value
}

/** Describe a drop zone for the tool description, e.g. `series=[dimension] (max 1)`. */
function describeZone(zone: AxisDropZoneConfig): string {
  const accept = zone.acceptTypes?.join('/') ?? 'any'
  const maxNote = zone.maxItems !== undefined ? ` (max ${zone.maxItems})` : ''
  return `${zone.key}=[${accept}]${maxNote}`
}

/**
 * Build per-chart-type requirements text for the agent tool description.
 * Includes description, useCase, the required drop zones, and the optional
 * drop zones that have a maxItems limit, for each chart type.
 * `hostConfigs` adds the host chart types to the built-in charts.
 */
export function buildChartRequirementsDescription(
  allowedChartTypes: string[],
  hostConfigs?: HostChartConfigs
): string {
  const lines: string[] = ['\nChart config requirements by type:']

  for (const chartType of allowedChartTypes) {
    const config = findChartConfig(chartType, hostConfigs)
    if (!config) continue

    // Build the description/useCase prefix. Both are i18n keys on the registry
    // entry, so they need resolving — an unresolved key tells the model nothing.
    const desc = resolveConfigText(config.description)
    const useCase = resolveConfigText(config.useCase)
    const context = [desc, useCase].filter(Boolean).join('. ')
    const contextSuffix = context ? ` — ${context}.` : ''
    // A listing chart is only correct over row-level data.
    const grainNote = config.recordGrain === true
      ? ' Query MUST set "ungrouped": true, which also means one cube plus its to-one joins — an ungrouped query cannot span a hasMany relationship.'
      : ''

    if (config.skipQuery) {
      lines.push(
        `  ${chartType}${contextSuffix} Query optional: omit it for static text, `
        + 'or supply one to render displayConfig.content as a data template.'
      )
      continue
    }

    // validateChartConfig rejects any zone over its maxItems, so the model
    // must see the limit of an optional zone too.
    const requiredZones = config.dropZones.filter(z => z.mandatory)
    const cappedOptionalZones = config.dropZones.filter(z => !z.mandatory && z.maxItems !== undefined)
    if (requiredZones.length === 0 && cappedOptionalZones.length === 0) {
      lines.push(`  ${chartType}${contextSuffix}${grainNote} chartConfig auto-inferred from query.`)
      continue
    }

    const zoneParts: string[] = []
    if (requiredZones.length > 0) zoneParts.push(`Requires ${requiredZones.map(describeZone).join(', ')}.`)
    if (cappedOptionalZones.length > 0) zoneParts.push(`Optional: ${cappedOptionalZones.map(describeZone).join(', ')}.`)
    lines.push(`  ${chartType}${contextSuffix}${grainNote} ${zoneParts.join(' ')}`)
  }

  return lines.join('\n')
}
