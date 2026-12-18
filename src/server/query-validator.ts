/**
 * Query Validator
 *
 * Standalone query validation against registered cubes. Extracted from
 * compiler.ts so that both the compiler and the executor can validate
 * queries without importing each other (breaks the compiler ↔ executor
 * circular dependency).
 */

import { normalizeTimeDimensions, queryForComparisonPeriod } from './execution/query-normalizer.js'
import type { SemanticQuery, Cube, Filter, FilterCondition, MeasureType, TimeDimension, TimeGranularity } from './types/index.js'
import { comparisonTimeDimension, getActiveQueryModes } from './query-modes.js'
import { isResolvableDateRange, isValidDateValue } from './builders/date-time-helpers.js'
import {
  validateInDateRange,
  validateDateRangeInput,
  inDateRangeDiagnostic,
  timeDimensionDateRangeDiagnostic
} from './builders/in-date-range-validation.js'
import {
  isSupportedFilterOperator,
  POSTGRES_ONLY_FILTER_OPERATORS,
  SUPPORTED_FILTER_OPERATORS
} from './builders/filter-operators.js'
import { FILTER_VALUE_COUNTS, isComparableFilterValue } from './filter-values.js'
import { withServerGroups } from './builders/analysis-utils.js'
import type { DatabaseAdapter } from './adapters/base-adapter.js'
import { LogicalPlanner } from './logical-plan/logical-planner.js'
import { multiFactFilterDiagnostic } from './logical-plan/multi-fact-merge.js'
import { measureDependencies, measureForFilter, measuresInFilters } from './measure-classification.js'
import { flattenFilters } from './filter-cache.js'
import { isFilterOnlyTimeDimension } from './execution/query-normalizer.js'
import { t } from '../i18n/runtime.js'
import type { TranslationKey, TranslationParams } from '../i18n/types.js'
import { diagnosticReason, multipleQueryModesDiagnostic, type ValidationDiagnostic } from './validation-diagnostic.js'
import type { QueryValidationIssue, QueryValidationReason } from './query-validation-error.js'

export { QueryValidationError } from './query-validation-error.js'
export type { QueryValidationIssue, QueryValidationReason } from './query-validation-error.js'

type ValidationMode = 'regular' | 'comparison' | 'funnel' | 'flow' | 'retention'
type EngineType = ReturnType<DatabaseAdapter['getEngineType']>

export interface QueryValidationResult {
  isValid: boolean
  errors: string[]
  /** Unknown members, when any — see {@link QueryValidationIssue}. */
  issues: QueryValidationIssue[]
  /** One per entry of `errors`, in the same order — see {@link QueryValidationReason}. */
  reasons?: QueryValidationReason[]
}

/**
 * Collects the validation errors of one query. An error is recorded by its
 * translation key, so its message and its reason come from one entry and no
 * error can lack a code.
 */
class ValidationErrors {
  private readonly entries: Array<{ message: string, reason: QueryValidationReason }> = []
  readonly issues: QueryValidationIssue[] = []

  get isEmpty(): boolean {
    return this.entries.length === 0
  }

  /**
   * @param members - The members the error is about, when `params.member` does
   *   not name them
   * @returns The message
   */
  push(key: TranslationKey, params: TranslationParams = {}, members?: string[]): string {
    const message = t(key, params)
    this.entries.push({ message, reason: diagnosticReason({ key, params, members }) })
    return message
  }

  pushDiagnostic({ key, params, members }: ValidationDiagnostic): void {
    this.push(key, params, members)
  }

  /** Record an unknown member: prose for humans, structure for callers. */
  pushMissingMember(
    source: QueryValidationIssue['source'],
    member: string,
    key: TranslationKey,
    params: TranslationParams
  ): void {
    this.issues.push({ source, member, message: this.push(key, params, [member]) })
  }

  result(): Required<QueryValidationResult> {
    return {
      isValid: this.isEmpty,
      errors: this.entries.map(entry => entry.message),
      issues: this.issues,
      reasons: this.entries.map(entry => entry.reason)
    }
  }
}

/**
 * Validate a query against a cubes map
 * Standalone function that can be used by both compiler and executor
 * @param engineType - The database the query will run on. When given, filter
 *   operators that engine cannot build are rejected here.
 */
export function validateQueryAgainstCubes(
  cubes: Map<string, Cube>,
  query: SemanticQuery,
  engineType?: EngineType
): Required<QueryValidationResult> {
  const errors = new ValidationErrors()
  const activeModes = getActiveQueryModes(query)
  if (activeModes.length > 1) {
    errors.pushDiagnostic(multipleQueryModesDiagnostic(activeModes))
    return errors.result()
  }

  validateQueryKeys(query, errors)
  validateAnalysisConfigs(query, activeModes, errors)

  if (activeModes.length === 1 && activeModes[0] !== 'comparison') {
    const mode = activeModes[0]
    validateSpecialMode(mode, query, cubes, errors)
    for (const member of analysisConfigMembers(query[mode])) {
      if (member.split('.').length > 2) errors.push('server.validation.query.memberPathTooLong', { member })
    }
    if (Array.isArray(query.filters) && query.filters.length > 0) {
      errors.push('server.validation.query.topLevelFiltersInAnalysisMode', { mode },
        flattenFilters(query.filters).map(filter => filter.member))
    }
    const dated = query.timeDimensions?.filter(isDated) ?? []
    if (dated.length > 0) {
      errors.push('server.validation.query.topLevelDateRangeInAnalysisMode', { mode }, dated.map(td => td.dimension))
    }
    refuseKeysAnalysesIgnore(query, mode, errors)
    const stepFilters = stepFiltersOf(query, mode).map(withServerGroups)
    validateFilters(stepFilters, cubes, engineType, errors, new Set())
    if (errors.isEmpty) {
      validateStepFilterMembers(query, mode, stepFilters, cubes, errors)
    }
    return errors.result()
  }

  // Track all referenced cubes
  const referencedCubes = new Set<string>()

  validateMeasures(query, cubes, errors, referencedCubes)
  validateDimensions(query, cubes, errors, referencedCubes)
  validateTimeDimensions(query, cubes, errors, referencedCubes)

  if (query.filters) {
    validateFilters(query.filters, cubes, engineType, errors, referencedCubes)
    // Every period uses the same dimensions and filter members. Only its bounds differ.
    const firstRange = comparisonTimeDimension(query)?.compareDateRange?.[0]
    const periodQuery = firstRange === undefined ? query : queryForComparisonPeriod(query, firstRange)
    const unappliedFilter = multiFactFilterDiagnostic(normalizeTimeDimensions(periodQuery), cubes)
    if (unappliedFilter) {
      errors.pushDiagnostic(unappliedFilter)
    }
  }

  validateMeasureFeatures(query, cubes, errors)
  validateOrderDirections(query, errors)

  // Ensure at least one cube is referenced
  if (referencedCubes.size === 0) {
    errors.push('server.validation.query.mustReferenceAtLeastOneCube')
  }

  if (query.ungrouped) {
    validateUngroupedConstraints(query, cubes, errors, referencedCubes)
  }

  return errors.result()
}

/**
 * Validate each filter, then the engine's support for their operators once
 * nothing else is wrong with the query.
 */
function validateFilters(
  filters: Filter[],
  cubes: Map<string, Cube>,
  engineType: EngineType | undefined,
  errors: ValidationErrors,
  referencedCubes: Set<string>
): void {
  for (const filter of filters) {
    validateFilter(filter, cubes, errors, referencedCubes, engineType)
  }
  if (errors.isEmpty) {
    validateFilterEngineSupport(filters, engineType, errors)
  }
}

type AnalysisMode = 'funnel' | 'flow' | 'retention'

/**
 * The filters the configuration of the query's mode carries: on funnel steps,
 * on the flow starting step, and as retention cohort and activity filters.
 */
function stepFiltersOf(query: SemanticQuery, mode: AnalysisMode): Filter[] {
  const steps = query.funnel?.steps
  const held = mode === 'funnel' ? (Array.isArray(steps) ? steps.map(step => step?.filter) : [])
    : mode === 'flow' ? [query.flow?.startingStep?.filter]
      : [query.retention?.cohortFilters, query.retention?.activityFilters]
  return held.flatMap(filters => filters || [])
}

/**
 * Refuse the step filters a funnel, flow or retention query cannot apply: a
 * filter on a measure, and in a flow or retention query, a filter on a cube
 * other than the one the query reads.
 */
function validateStepFilterMembers(
  query: SemanticQuery,
  mode: AnalysisMode,
  stepFilters: Filter[],
  cubes: Map<string, Cube>,
  errors: ValidationErrors
): void {
  const readCube = singleCubeOf(query, mode)
  for (const member of new Set(flattenFilters(stepFilters).map(filter => filter.member))) {
    const [cubeName, fieldName] = member.split('.')
    const cube = cubes.get(cubeName)
    if (measureForFilter(cube, fieldName)) {
      errors.push('server.validation.query.stepFilterIsMeasure', { member })
    } else if (readCube && cubeName !== readCube) {
      errors.push('server.validation.query.stepFilterOnOtherCube', { member, cube: readCube })
    }
  }
}

/**
 * The cube a flow or retention query reads. Both build their SQL from that
 * cube alone; a funnel joins the other cubes its step filters name.
 */
function singleCubeOf(query: SemanticQuery, mode: AnalysisMode): string | null {
  if (mode === 'flow') {
    const { bindingKey } = query.flow!
    return (typeof bindingKey === 'string' ? bindingKey.split('.')[0] : bindingKey?.[0]?.cube) ?? null
  }
  return mode === 'retention' ? extractCubeFromRetentionTimeDimension(query.retention!.timeDimension) : null
}

/** Dispatch to the basic per-mode validator for funnel/flow/retention queries. */
/**
 * The members an analysis configuration names outside its filters: binding
 * keys, time and event dimensions and breakdowns, as members or mappings.
 */
function analysisConfigMembers(config: SemanticQuery['funnel' | 'flow' | 'retention']): string[] {
  if (!config) return []
  const members = (value: unknown): string[] => {
    if (typeof value === 'string') return [value]
    if (Array.isArray(value)) return value.flatMap(members)
    const dimension = (value as { dimension?: unknown } | null)?.dimension
    return typeof dimension === 'string' ? [dimension] : []
  }
  return [
    config.bindingKey,
    config.timeDimension,
    'eventDimension' in config ? config.eventDimension : undefined,
    'breakdownDimensions' in config ? config.breakdownDimensions : undefined
  ].flatMap(members)
}

function validateSpecialMode(
  mode: Exclude<ValidationMode, 'regular'>,
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors
): void {
  if (mode === 'comparison') return
  if (mode === 'funnel') validateFunnelMode(query, cubes, errors)
  else if (mode === 'flow') validateFlowMode(query, cubes, errors)
  else if (mode === 'retention') validateRetentionMode(query, cubes, errors)
}

function validateFunnelMode(query: SemanticQuery, cubes: Map<string, Cube>, errors: ValidationErrors): void {
  // Basic funnel validation here - full validation happens in executor
  // Just ensure the cube referenced by bindingKey exists
  const bindingKey = query.funnel!.bindingKey
  if (typeof bindingKey === 'string') {
    const [cubeName] = bindingKey.split('.')
    if (cubeName && !cubes.has(cubeName)) {
      errors.push('server.validation.query.funnelBindingKeyCubeNotFound', { cubeName })
    }
  } else if (Array.isArray(bindingKey)) {
    for (const mapping of bindingKey) {
      if (!cubes.has(mapping.cube)) {
        errors.push('server.validation.query.funnelBindingKeyCubeNotFound', { cubeName: mapping.cube })
      }
    }
  }
}

function validateFlowMode(query: SemanticQuery, cubes: Map<string, Cube>, errors: ValidationErrors): void {
  // Basic flow validation here - full validation happens in executor
  // Just ensure the cube referenced by bindingKey exists
  const bindingKey = query.flow!.bindingKey
  if (typeof bindingKey === 'string') {
    const [cubeName] = bindingKey.split('.')
    if (cubeName && !cubes.has(cubeName)) {
      errors.push('server.validation.query.flowBindingKeyCubeNotFound', { cubeName })
    }
  }
}

function validateRetentionMode(query: SemanticQuery, cubes: Map<string, Cube>, errors: ValidationErrors): void {
  const retention = query.retention!

  // Validate cube from time dimension exists
  const cubeName = extractCubeFromRetentionTimeDimension(retention.timeDimension)
  if (cubeName && !cubes.has(cubeName)) {
    errors.push('server.validation.query.retentionCubeNotFound', { cubeName })
  }

  // Validate binding key cube(s) exist
  const bindingKey = retention.bindingKey
  if (typeof bindingKey === 'string') {
    const [bkCubeName] = bindingKey.split('.')
    if (bkCubeName && !cubes.has(bkCubeName)) {
      errors.push('server.validation.query.retentionBindingKeyCubeNotFound', { cubeName: bkCubeName })
    }
  } else if (Array.isArray(bindingKey)) {
    for (const mapping of bindingKey) {
      if (!cubes.has(mapping.cube)) {
        errors.push('server.validation.query.retentionBindingKeyCubeNotFound', { cubeName: mapping.cube })
      }
    }
  }

  // Validate breakdown dimension cubes exist
  if (retention.breakdownDimensions && Array.isArray(retention.breakdownDimensions)) {
    for (const dim of retention.breakdownDimensions) {
      const [bdCubeName] = dim.split('.')
      if (bdCubeName && !cubes.has(bdCubeName)) {
        errors.push('server.validation.query.retentionBreakdownCubeNotFound', { cubeName: bdCubeName })
      }
    }
  }
}

/** Suggestion hint shown when a member's field name equals its cube name. */
function suggestionHint(fieldName: string, cubeName: string, candidates: string[]): string {
  if (fieldName !== cubeName) return ''
  const list = candidates.slice(0, 5).map(m => `'${cubeName}.${m}'`).join(', ')
  return `. Did you mean one of: ${list}?`
}

/** The granularities a time member can be grouped by. */
const GRANULARITIES: Record<TimeGranularity, true> = {
  second: true, minute: true, hour: true, day: true, week: true, month: true, quarter: true, year: true
}

/**
 * Refuse a member named with more than two parts. The SQL layer reads only
 * 'CubeName.fieldName' and would drop the rest, so `Employees.createdAt.month`
 * would group by the raw date. A time member followed by a granularity is
 * pointed to the timeDimensions form it means.
 * @returns Whether the member was refused
 */
function refuseLongMemberPath(member: string, cubes: Map<string, Cube>, errors: ValidationErrors): boolean {
  const parts = member.split('.')
  if (parts.length <= 2) return false

  const [cubeName, fieldName, granularity] = parts
  const isTimeMember = cubes.get(cubeName)?.dimensions?.[fieldName]?.type === 'time'
  if (parts.length === 3 && isTimeMember && Object.hasOwn(GRANULARITIES, granularity)) {
    errors.push('server.validation.query.memberPathHasGranularity', {
      member,
      dimension: `${cubeName}.${fieldName}`,
      granularity
    })
  } else {
    errors.push('server.validation.query.memberPathTooLong', { member })
  }
  return true
}

function validateMeasures(
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors,
  referencedCubes: Set<string>
): void {
  if (!query.measures) return

  for (const measure of query.measures) {
    const [cubeName, fieldName] = measure.split('.')

    if (!cubeName || !fieldName) {
      errors.push('server.validation.query.invalidMeasureFormat', { measure }, [measure])
      continue
    }

    referencedCubes.add(cubeName)
    if (refuseLongMemberPath(measure, cubes, errors)) continue

    const cube = cubes.get(cubeName)
    if (!cube) {
      errors.pushMissingMember('measure', measure,
        'server.validation.query.cubeNotFoundForMeasure', { cubeName, measure })
      continue
    }

    if (!cube.measures[fieldName]) {
      const hint = suggestionHint(fieldName, cubeName, Object.keys(cube.measures))
      errors.pushMissingMember('measure', measure,
        'server.validation.query.measureNotFound', { fieldName, cubeName, hint })
    }
  }
}

/**
 * Every measure type. The object fails to compile when `MeasureType` gains or
 * loses a type, so it cannot drift from it.
 */
const MEASURE_TYPES: Record<MeasureType, true> = {
  count: true, countDistinct: true, countDistinctApprox: true, sum: true, avg: true, min: true, max: true,
  runningTotal: true, number: true, calculated: true,
  stddev: true, stddevSamp: true, variance: true, varianceSamp: true,
  percentile: true, median: true, p95: true, p99: true,
  lag: true, lead: true, rank: true, denseRank: true, rowNumber: true, ntile: true,
  firstValue: true, lastValue: true, movingAvg: true, movingSum: true
}

/**
 * Refuse the measures drizzle-cube does not compute wherever the query reads
 * them: selected, filtered on, or under a calculated or window measure it
 * reads. A measure whose type is not a measure type, as a JavaScript caller or
 * an import can give it, would return a row count, as would a `runningTotal`
 * measure; a measure with a `rollingWindow` would return the plain aggregate of
 * each period, without warning.
 */
function validateMeasureFeatures(
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors
): void {
  const filtered = measuresInFilters(query.filters, cubes)
  for (const member of measureDependencies(cubes, [...(query.measures ?? []), ...filtered])) {
    const [cubeName, fieldName] = member.split('.')
    const measure = cubes.get(cubeName)?.measures?.[fieldName]
    if (measure && !Object.hasOwn(MEASURE_TYPES, measure.type)) {
      errors.push('server.validation.query.unknownMeasureType', { measure: member, type: String(measure.type) }, [member])
    } else if (measure?.type === 'runningTotal') {
      errors.push('server.validation.query.runningTotalNotSupported', { measure: member }, [member])
    } else if (measure?.rollingWindow) {
      errors.push('server.validation.query.rollingWindowNotSupported', { measure: member }, [member])
    }
  }
}

function validateDimensions(
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors,
  referencedCubes: Set<string>
): void {
  if (!query.dimensions) return

  for (const dimension of query.dimensions) {
    const [cubeName, fieldName] = dimension.split('.')

    if (!cubeName || !fieldName) {
      errors.push('server.validation.query.invalidDimensionFormat', { dimension }, [dimension])
      continue
    }

    referencedCubes.add(cubeName)
    if (refuseLongMemberPath(dimension, cubes, errors)) continue

    const cube = cubes.get(cubeName)
    if (!cube) {
      errors.pushMissingMember('dimension', dimension,
        'server.validation.query.cubeNotFoundForDimension', { cubeName, dimension })
      continue
    }

    if (!cube.dimensions[fieldName]) {
      const hint = suggestionHint(fieldName, cubeName, Object.keys(cube.dimensions))
      errors.pushMissingMember('dimension', dimension,
        'server.validation.query.dimensionNotFound', { fieldName, cubeName, hint })
    }
  }
}

function validateTimeDimensions(
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors,
  referencedCubes: Set<string>
): void {
  if (!query.timeDimensions) return

  for (const timeDimension of query.timeDimensions) {
    validateTimeDimension(timeDimension, cubes, errors, referencedCubes)
  }

  if (query.timeDimensions.filter(timeDimension => (timeDimension.compareDateRange?.length ?? 0) >= 2).length > 1) {
    errors.push('server.validation.query.multipleCompareDateRanges')
  }

  validateGranularityLessTimeDimensions(query, errors)
}

/** Check one timeDimension's member, granularity and date ranges. */
function validateTimeDimension(
  timeDimension: TimeDimension,
  cubes: Map<string, Cube>,
  errors: ValidationErrors,
  referencedCubes: Set<string>
): void {
  const [cubeName, fieldName] = timeDimension.dimension.split('.')

  if (!cubeName || !fieldName) {
    errors.push('server.validation.query.invalidTimeDimensionFormat', { dimension: timeDimension.dimension }, [timeDimension.dimension])
    return
  }

  referencedCubes.add(cubeName)
  if (refuseLongMemberPath(timeDimension.dimension, cubes, errors)) return

  const cube = cubes.get(cubeName)
  if (!cube) {
    errors.pushMissingMember('timeDimension', timeDimension.dimension,
      'server.validation.query.cubeNotFoundForTimeDimension', { cubeName, dimension: timeDimension.dimension })
    return
  }

  // timeDimensions reference dimensions
  if (!cube.dimensions[fieldName]) {
    errors.pushMissingMember('timeDimension', timeDimension.dimension,
      'server.validation.query.timeDimensionNotFound', { fieldName, cubeName })
  }

  validateGranularity(timeDimension, errors)
  validateTimeDimensionRanges(timeDimension, errors)
}

/** Without this, the SQL builder would group by the raw time */
function validateGranularity(timeDimension: TimeDimension, errors: ValidationErrors): void {
  if (timeDimension.granularity && !Object.hasOwn(GRANULARITIES, timeDimension.granularity)) {
    errors.push('server.validation.query.invalidGranularity', {
      dimension: timeDimension.dimension,
      granularity: JSON.stringify(timeDimension.granularity),
      granularities: Object.keys(GRANULARITIES).join(', ')
    }, [timeDimension.dimension])
  }
}

/** Relative-range examples quoted in date-range error messages. */
const RELATIVE_RANGE_EXAMPLES = "'today', 'last 7 days', 'last 3 months', 'this month', 'last quarter', 'next week'"

function pushInvalidDateRange(errors: ValidationErrors, member: string, dateRange: unknown): void {
  errors.push('server.validation.query.invalidDateRange', {
    dateRange: JSON.stringify(dateRange),
    member,
    examples: RELATIVE_RANGE_EXAMPLES
  })
}

/** Reject a timeDimension range the SQL builder would refuse (unparseable, impossible or reversed). */
function validateTimeDimensionRange(member: string, range: unknown, errors: ValidationErrors): void {
  if (!isResolvableDateRange(range)) {
    pushInvalidDateRange(errors, member, range)
    return
  }
  const result = validateDateRangeInput(range)
  if (!result.valid) errors.pushDiagnostic(timeDimensionDateRangeDiagnostic(member, result))
}

/** Reject timeDimension dateRange / compareDateRange entries that would not resolve. */
function validateTimeDimensionRanges(timeDimension: TimeDimension, errors: ValidationErrors): void {
  if (timeDimension.dateRange !== undefined) {
    validateTimeDimensionRange(timeDimension.dimension, timeDimension.dateRange, errors)
  }
  // One period selects no comparison, so it would not restrict the dates either
  if (timeDimension.compareDateRange?.length === 1) {
    errors.push('server.errors.compareDateRangeInvalid', {}, [timeDimension.dimension])
  }
  for (const range of timeDimension.compareDateRange ?? []) {
    validateTimeDimensionRange(timeDimension.dimension, range, errors)
  }
}

/**
 * A timeDimension without a granularity is a filter only (Cube.js semantics) —
 * it restricts the date range but is not selected or grouped. A grouped query
 * made up solely of such time dimensions would therefore select nothing.
 */
function validateGranularityLessTimeDimensions(query: SemanticQuery, errors: ValidationErrors): void {
  if (query.ungrouped) return
  if ((query.measures?.length ?? 0) > 0 || (query.dimensions?.length ?? 0) > 0) return
  const timeDimensions = query.timeDimensions ?? []
  const filterOnly = timeDimensions.filter(isFilterOnlyTimeDimension)
  if (filterOnly.length > 0 && filterOnly.length === timeDimensions.length) {
    errors.push('server.validation.query.granularityLessTimeDimensionOnly', {
      dimension: filterOnly[0].dimension
    }, [filterOnly[0].dimension])
  }
}

/** The SQL builder sorts upwards for every direction but 'desc', so 'DESC' would sort the wrong way. */
function validateOrderDirections(query: SemanticQuery, errors: ValidationErrors): void {
  for (const [member, direction] of Object.entries(query.order ?? {})) {
    if (direction !== undefined && direction !== 'asc' && direction !== 'desc') {
      errors.push('server.validation.query.invalidOrderDirection', { member, direction: JSON.stringify(direction) }, [member])
    }
  }
}

const ANALYSIS_MODES = [
  { mode: 'funnel', fields: 'steps[0], steps[1]', ungroupedError: 'server.validation.query.ungroupedIncompatibleFunnel' },
  { mode: 'flow', fields: 'startingStep, eventDimension', ungroupedError: 'server.validation.query.ungroupedIncompatibleFlow' },
  { mode: 'retention', fields: 'timeDimension, bindingKey', ungroupedError: 'server.validation.query.ungroupedIncompatibleRetention' }
] as const

/** A config without the fields that select its mode would leave a regular or comparison query. */
function validateAnalysisConfigs(query: SemanticQuery, activeModes: string[], errors: ValidationErrors): void {
  const runsAnalysis = ANALYSIS_MODES.some(({ mode }) => activeModes.includes(mode))
  for (const { mode, fields, ungroupedError } of ANALYSIS_MODES) {
    if (!query[mode]) continue
    if (!runsAnalysis) errors.push('server.validation.query.incompleteAnalysisConfig', { mode, fields })
    if (query.ungrouped) errors.push(ungroupedError)
  }
}

/** Typed by `SemanticQuery`, so a key added to it must be added here. */
const SEMANTIC_QUERY_KEYS: Record<keyof SemanticQuery, true> = {
  measures: true, dimensions: true, filters: true, timeDimensions: true, order: true, limit: true, offset: true,
  total: true, ungrouped: true, fillMissingDatesValue: true, funnel: true, flow: true, retention: true
}

/**
 * The keys a query may carry: its own, and two of Cube.js's. The planner warns
 * that `segments` is unsupported, and a `timezone` must be UTC.
 */
const QUERY_KEYS = new Set([...Object.keys(SEMANTIC_QUERY_KEYS), 'segments', 'timezone'])

/** The zone every date is bucketed and compared in. */
const UTC_TIME_ZONES = new Set(['UTC', 'Etc/UTC'])

/** Refuse a key nothing reads, so a misspelt or unsupported one cannot leave the result wrong. */
function validateQueryKeys(query: SemanticQuery, errors: ValidationErrors): void {
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    if (!QUERY_KEYS.has(key)) {
      errors.push('server.validation.query.unknownQueryKey', { key, keys: [...QUERY_KEYS].join(', ') })
    } else if (key === 'timezone') {
      validateTimeZone(value, errors)
    } else if ((key === 'limit' || key === 'offset') && value !== null && !isRowCount(value)) {
      errors.push('server.validation.query.invalidRowCount', { key, value: JSON.stringify(value) })
    }
  }
}

/** UTC is applied; any other real zone is not supported yet; a name that is no zone is refused as such, as Cube.js does. */
function validateTimeZone(value: unknown, errors: ValidationErrors): void {
  if (typeof value === 'string' && UTC_TIME_ZONES.has(value)) return
  const key = isTimeZone(value) ? 'server.validation.query.timeZoneNotSupported' : 'server.validation.query.invalidTimeZone'
  errors.push(key, { timezone: JSON.stringify(value) })
}

/** Whether the runtime's IANA time zone database knows the name. */
function isTimeZone(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/**
 * A limit or offset is a whole number of rows, 0 or more, as Cube.js requires.
 * Cube.js also converts a string of digits, so one stays accepted.
 */
function isRowCount(value: unknown): boolean {
  if (typeof value === 'string') return /^\d+$/.test(value)
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/** A time dimension with a date range filters; beside an analysis it has its own error. */
function isDated(timeDimension: TimeDimension): boolean {
  return Boolean(timeDimension.dateRange || timeDimension.compareDateRange)
}

/** Top-level keys a funnel, flow or retention query does not read. `ungrouped` has its own error. */
const KEYS_ANALYSES_IGNORE = new Set([
  'measures', 'dimensions', 'segments', 'timeDimensions', 'order', 'limit', 'offset', 'total', 'fillMissingDatesValue'
])

/** An empty list or order, `total: false` and null ask for nothing, so they can stay. */
function asksForSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false
  if (Array.isArray(value)) return value.length > 0
  return typeof value !== 'object' || Object.keys(value).length > 0
}

function refuseKeysAnalysesIgnore(query: SemanticQuery, mode: AnalysisMode, errors: ValidationErrors): void {
  for (const [key, given] of Object.entries(query)) {
    // A dated time dimension has its own error; one without a granularity or date range asks for nothing
    const value = key === 'timeDimensions' ? query.timeDimensions?.filter(td => !isDated(td) && td.granularity) : given
    if (!KEYS_ANALYSES_IGNORE.has(key) || !asksForSomething(value)) continue
    errors.push('server.validation.query.keyIgnoredInAnalysisMode', { key, mode }, membersNamedBy(value))
  }
}

/** The members a key's value names: list entries, a time dimension's dimension, or an order's keys. */
function membersNamedBy(value: unknown): string[] {
  const named: unknown[] = Array.isArray(value) ? value : typeof value === 'object' && value !== null ? Object.keys(value) : []
  return named.flatMap(each => {
    const member = typeof each === 'object' && each !== null ? Reflect.get(each, 'dimension') : each
    return typeof member === 'string' ? [member] : []
  })
}

/** Measure types that cannot be expressed as raw columns in an ungrouped query. */
const UNGROUPED_INCOMPATIBLE_MEASURE_TYPES = new Set([
  'count', 'countDistinct', 'countDistinctApprox',
  'calculated',
  'stddev', 'stddevSamp', 'variance', 'varianceSamp',
  'median', 'p95', 'p99', 'percentile',
  'lag', 'lead', 'rank', 'denseRank', 'rowNumber',
  'ntile', 'firstValue', 'lastValue', 'movingAvg', 'movingSum'
])
const UNGROUPED_ALLOWED_MEASURE_TYPES = ['sum', 'avg', 'min', 'max', 'number']

function validateUngroupedConstraints(
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors,
  referencedCubes: Set<string>
): void {
  const hasDimensions = (query.dimensions && query.dimensions.length > 0) ||
                        (query.timeDimensions && query.timeDimensions.length > 0)
  if (!hasDimensions) {
    errors.push('server.validation.query.ungroupedRequiresDimension')
  }

  // Reject compareDateRange
  if (query.timeDimensions?.some(td => td.compareDateRange && td.compareDateRange.length > 0)) {
    errors.push('server.validation.query.ungroupedIncompatibleCompareDateRange')
  }

  // Reject fillMissingDates
  if (query.timeDimensions?.some(td => td.fillMissingDates === true)) {
    errors.push('server.validation.query.ungroupedIncompatibleFillMissingDates')
  }

  validateUngroupedMeasures(query, cubes, errors)
  validateUngroupedMeasureFilters(query, cubes, errors)
  validateUngroupedHasManyJoins(query, cubes, errors, referencedCubes)
}

/** Validate measure types/filters are compatible with ungrouped queries. */
function validateUngroupedMeasures(
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors
): void {
  if (!query.measures) return

  for (const measureName of query.measures) {
    const [cubeName, fieldName] = measureName.split('.')
    const cube = cubes.get(cubeName)
    const measure = cube?.measures[fieldName]
    if (!measure) continue

    if (UNGROUPED_INCOMPATIBLE_MEASURE_TYPES.has(measure.type)) {
      errors.push('server.validation.query.ungroupedIncompatibleMeasureType', {
        measure: measureName,
        type: measure.type,
        allowed: UNGROUPED_ALLOWED_MEASURE_TYPES.join(', ')
      }, [measureName])
    }

    // Reject measures with filters (require CASE WHEN + aggregate)
    if (measure.filters && measure.filters.length > 0) {
      errors.push('server.validation.query.ungroupedIncompatibleFilteredMeasure', { measure: measureName }, [measureName])
    }
  }
}

/**
 * Reject query filters on measures. They are applied in HAVING, which ungrouped
 * queries do not have, so the filter would otherwise be skipped silently. A
 * member that is also a dimension is filtered in WHERE, so it is allowed.
 */
function validateUngroupedMeasureFilters(
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors
): void {
  for (const { member } of flattenFilters(query.filters ?? [])) {
    const [cubeName, fieldName] = member.split('.')
    const cube = cubes.get(cubeName)
    if (measureForFilter(cube, fieldName)) {
      errors.push('server.validation.query.ungroupedIncompatibleMeasureFilter', { member })
    }
  }
}

/**
 * Reject ungrouped queries whose join path — from the primary cube the planner
 * would actually choose — traverses a hasMany edge. A cube that merely
 * *declares* a hasMany back to the primary cube is fine when the path used is
 * belongsTo/hasOne.
 */
function validateUngroupedHasManyJoins(
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  errors: ValidationErrors,
  referencedCubes: Set<string>
): void {
  const cubeNames = [...referencedCubes].filter(name => cubes.has(name))
  if (cubeNames.length < 2) return

  const planner = new LogicalPlanner()
  const primaryCube = planner.analyzePrimaryCube(cubeNames, query, cubes).selectedCube

  for (const targetCube of cubeNames) {
    if (targetCube === primaryCube) continue
    const analysis = planner.analyzeJoinPathForTarget(cubes, primaryCube, targetCube, query)
    const hasManyStep = analysis.path?.find(step => step.relationship === 'hasMany')
    if (hasManyStep) {
      errors.push('server.validation.query.ungroupedIncompatibleHasMany', {
        fromCube: hasManyStep.fromCube,
        toCube: hasManyStep.toCube
      })
    }
  }
}

/**
 * Reject the PostgreSQL-only filter operators when the caller names another
 * engine. Without an engine, the SQL builder refuses them as it builds SQL.
 */
function validateFilterEngineSupport(
  filters: Filter[],
  engineType: EngineType | undefined,
  errors: ValidationErrors
): void {
  if (engineType === undefined || engineType === 'postgres') return
  for (const { member, operator } of flattenFilters(filters)) {
    if (POSTGRES_ONLY_FILTER_OPERATORS.has(operator)) {
      errors.push('server.errors.arrayFilterOperatorUnsupported', { member, operator, engine: engineType })
    }
  }
}

/**
 * Keys that each select one reading of a filter: an `and` group, an `or`
 * group, or a single condition.
 */
const FILTER_SHAPE_KEYS = ['and', 'or', 'member'] as const

/**
 * Validate a single filter (recursive for logical filters)
 */
function validateFilter(
  filter: any,
  cubes: Map<string, Cube>,
  errors: ValidationErrors,
  referencedCubes: Set<string>,
  engineType: EngineType | undefined
): void {
  const shapeKeys = FILTER_SHAPE_KEYS.filter(key => key in filter)
  if (shapeKeys.length > 1) {
    errors.push('server.validation.query.filterMixesShapes', {
      keys: shapeKeys.map(key => `'${key}'`).join(', ')
    })
    return
  }

  // Handle logical filters (AND/OR)
  if ('and' in filter || 'or' in filter) {
    const logicalFilters = filter.and ?? filter.or
    if (!Array.isArray(logicalFilters)) {
      errors.push('server.validation.query.filterGroupMustBeList', { key: shapeKeys[0] })
      return
    }
    for (const subFilter of logicalFilters) {
      validateFilter(subFilter, cubes, errors, referencedCubes, engineType)
    }
    if (filter.or) {
      validateOrGroupMemberKinds(filter.or, cubes, errors)
    }
    return
  }

  // Handle simple filter condition
  if (!('member' in filter)) {
    errors.push('server.validation.query.filterMustHaveMember')
    return
  }

  const [cubeName, fieldName] = filter.member.split('.')
  
  if (!cubeName || !fieldName) {
    errors.push('server.validation.query.invalidFilterMemberFormat', { member: filter.member })
    return
  }

  referencedCubes.add(cubeName)
  if (refuseLongMemberPath(filter.member, cubes, errors)) return
  // Check the shape even if the referenced cube has since been removed.
  if (filter.operator === 'inDateRange') {
    const result = validateInDateRange(filter.values, filter.dateRange)
    if (!result.valid) errors.pushDiagnostic(inDateRangeDiagnostic(filter.member, result))
  }

  // Check if cube exists
  const cube = cubes.get(cubeName)
  if (!cube) {
    errors.pushMissingMember('filter', filter.member,
      'server.validation.query.cubeNotFoundForFilter', { cubeName, member: filter.member })
    return
  }

  // Check if field exists on cube (can be dimension or measure)
  if (!cube.dimensions[fieldName] && !cube.measures[fieldName]) {
    const hint = fieldName === cubeName
      ? `. Did you mean one of: ${[...Object.keys(cube.dimensions), ...Object.keys(cube.measures)].slice(0, 5).map(f => `'${cubeName}.${f}'`).join(', ')}?`
      : ''
    errors.pushMissingMember('filter', filter.member,
      'server.validation.query.filterFieldNotFound', { fieldName, cubeName, hint })
  }

  const dimensionType = cube.dimensions[fieldName]?.type
  const usesNumericEpoch = dimensionType === 'number' && filter.operator === 'inDateRange' && filter.dateRange == null &&
    (engineType === 'sqlite' || engineType === undefined)
  if (dimensionType && dimensionType !== 'time' && !usesNumericEpoch && DATE_FILTER_OPERATORS.has(filter.operator)) {
    errors.push('server.validation.query.dateOperatorNeedsTimeDimension', {
      member: filter.member, operator: filter.operator, type: dimensionType
    })
  }

  validateFilterOperatorAndValues(filter, errors)
}

/**
 * Operators that compare a member with dates. On a dimension of another type
 * they match no rows on some engines and fail in the database on others.
 */
const DATE_FILTER_OPERATORS = new Set(['inDateRange', 'beforeDate', 'afterDate'])

/** Operators whose single value must parse as a date. */
const SINGLE_DATE_OPERATORS = new Set(['beforeDate', 'afterDate'])

/**
 * Reject operators the SQL layer cannot build, and filters whose values it
 * would not use as given: none at all, one it cannot compare against, the
 * wrong number for the operator, a date that would not resolve, or a
 * `dateRange` on an operator other than inDateRange (a `null` dateRange means
 * not given, as in the SQL builder). Values given to an operator that takes
 * none are accepted and unused.
 */
function validateFilterOperatorAndValues(filter: FilterCondition, errors: ValidationErrors): void {
  const { member, operator } = filter
  if (!isSupportedFilterOperator(operator)) {
    errors.push('server.validation.query.unknownFilterOperator', {
      operator: String(operator),
      member,
      operators: SUPPORTED_FILTER_OPERATORS.join(', ')
    })
    return
  }

  if (operator !== 'inDateRange' && (filter.dateRange ?? undefined) !== undefined) {
    errors.push('server.validation.query.dateRangeNeedsInDateRange', { member, operator })
    return
  }

  const expectedCount = FILTER_VALUE_COUNTS[operator]
  if (expectedCount === 0 || expectedCount === 'dateRange') return

  const values: unknown[] = Array.isArray(filter.values) ? Array.from(filter.values) : []
  // An explicit empty equals list matches no row, as the SQL builder builds it.
  if (values.length === 0 && operator === 'equals' && Array.isArray(filter.values)) return
  if (values.length === 0) {
    errors.push('server.validation.query.filterValuesRequired', { member, operator })
    return
  }

  if (!values.every(isComparableFilterValue)) {
    errors.push('server.validation.query.filterValueNotComparable', { member, operator })
    return
  }

  if (expectedCount !== 'any' && values.length !== expectedCount) {
    errors.push('server.validation.query.filterValueCount', {
      member,
      operator,
      expected: expectedCount,
      actual: values.length
    })
    return
  }

  if (SINGLE_DATE_OPERATORS.has(operator) && !isValidDateValue(values[0])) {
    errors.push('server.validation.query.invalidDateValue', {
      member,
      operator,
      value: JSON.stringify(values[0])
    })
  }
}

/**
 * An OR group mixing measure and dimension filters cannot be expressed: the
 * dimension branches land in WHERE and the measure branches in HAVING, which
 * ANDs them together instead of ORing.
 */
function validateOrGroupMemberKinds(
  orFilters: Filter[],
  cubes: Map<string, Cube>,
  errors: ValidationErrors
): void {
  const measures: string[] = []
  const dimensions: string[] = []
  for (const { member } of flattenFilters(orFilters)) {
    const [cubeName, fieldName] = member.split('.')
    const cube = cubes.get(cubeName)
    if (measureForFilter(cube, fieldName)) measures.push(member)
    else if (cube?.dimensions[fieldName]) dimensions.push(member)
  }
  if (measures.length > 0 && dimensions.length > 0) {
    errors.push('server.validation.query.orMixesMeasuresAndDimensions', {
      measures: measures.join(', '),
      dimensions: dimensions.join(', ')
    }, [...measures, ...dimensions])
  }
}

/**
 * Extract cube name from retention time dimension (string or object format)
 */
function extractCubeFromRetentionTimeDimension(
  timeDim: string | { cube: string; dimension: string }
): string | null {
  if (typeof timeDim === 'string') {
    const [cubeName] = timeDim.split('.')
    return cubeName || null
  }
  return timeDim.cube
}
