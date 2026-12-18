/**
 * Filter Operators
 *
 * Per-operator handlers for FilterBuilder.buildFilterCondition.
 * Extracted from the original switch statement to keep the dispatch lean.
 */

import {
  and,
  or,
  eq,
  ne,
  gt,
  gte,
  lt,
  lte,
  isNull,
  isNotNull,
  inArray,
  notInArray,
  SQL,
  type AnyColumn,
  arrayContains as drizzleArrayContains,
  arrayContained as drizzleArrayContained,
  arrayOverlaps as drizzleArrayOverlaps
} from 'drizzle-orm'

import type { FilterOperator } from '../types/index.js'
import type { DatabaseAdapter } from '../adapters/base-adapter.js'
import type { DateTimeBuilder } from './date-time-builder.js'
import { toValidDate } from './date-time-helpers.js'
import { validateInDateRange, dateRangeInputDiagnostic } from './in-date-range-validation.js'
import { refusal } from '../validation-diagnostic.js'
import { NEGATIVE_OPERATORS_KEEPING_EMPTY } from '../filter-values.js'

/**
 * Context passed to every operator handler. Carries the resolved field
 * expression, the (already filtered/converted) value list, plus the
 * collaborators a handler may need.
 */
export interface FilterOperatorContext {
  fieldExpr: AnyColumn | SQL
  values: any[]
  filteredValues: any[]
  value: any
  field?: any
  sqliteTimestampMode?: 'timestamp' | 'timestamp_ms'
  databaseAdapter: DatabaseAdapter
  dateTimeBuilder: DateTimeBuilder
}

type FilterOperatorHandler = (ctx: FilterOperatorContext) => SQL | null

/** Member types whose value is always a number: number dimensions and these measures. */
const NUMBER_TYPES = new Set(['number', 'count', 'countDistinct', 'countDistinctApprox', 'sum', 'avg', 'calculated'])

/**
 * The value an equality operator compares the member with: a time member's
 * date is normalised as the date operators normalise it, so an ISO string
 * matches a timestamp stored as an integer or as a date; a number member's
 * value goes through the adapter's `numberFilterValue`.
 */
const equalityValue = ({ field, databaseAdapter, dateTimeBuilder }: FilterOperatorContext, value: unknown): unknown => {
  if (field?.type === 'time') return dateTimeBuilder.normalizeDate(value) ?? value
  return NUMBER_TYPES.has(field?.type) ? databaseAdapter.numberFilterValue(value) : value
}

const handleEquals: FilterOperatorHandler = (ctx) => {
  const { fieldExpr, filteredValues, databaseAdapter } = ctx
  if (filteredValues.length > 1) {
    return inArray(fieldExpr as AnyColumn, filteredValues.map(v => equalityValue(ctx, v)))
  } else if (filteredValues.length === 1) {
    return eq(fieldExpr as AnyColumn, equalityValue(ctx, filteredValues[0]))
  }
  return databaseAdapter.buildBooleanLiteral(false)
}

/**
 * The value an ordering, inequality or membership operator compares the member with. An engine that
 * stores timestamps as integers gets a time member's date as that integer, as
 * the date operators give it; any other engine reads the date itself. A
 * number member's value goes through the adapter's `numberFilterValue`.
 */
const comparisonValue = ({ field, databaseAdapter, dateTimeBuilder, sqliteTimestampMode }: FilterOperatorContext, value: unknown): unknown => {
  if (field?.type === 'time' && databaseAdapter.isTimestampInteger()) {
    if (typeof value === 'number') return value
    if (sqliteTimestampMode === 'timestamp_ms') return toValidDate(value)?.getTime() ?? value
    if (!sqliteTimestampMode && value instanceof Date) return databaseAdapter.convertFilterValue(value)
    return dateTimeBuilder.normalizeDate(value) ?? value
  }
  return NUMBER_TYPES.has(field?.type) ? databaseAdapter.numberFilterValue(value) : value
}

const handleNotEquals: FilterOperatorHandler = (ctx) => {
  const { fieldExpr, filteredValues } = ctx
  if (filteredValues.length > 1) {
    return notInArray(fieldExpr as AnyColumn, filteredValues.map(v => comparisonValue(ctx, v)))
  } else if (filteredValues.length === 1) {
    return ne(fieldExpr as AnyColumn, comparisonValue(ctx, filteredValues[0]))
  }
  return null
}

type StringConditionOperator = Parameters<DatabaseAdapter['buildStringCondition']>[1]

const NEGATED_STRING_OPERATORS: ReadonlySet<StringConditionOperator> = new Set<StringConditionOperator>([
  'notContains', 'notStartsWith', 'notEndsWith', 'notLike', 'notRegex'
])

/**
 * One condition per value: a positive operator keeps a row that matches any
 * value, a negated one drops a row that matches any value.
 */
const stringCondition = (kind: StringConditionOperator): FilterOperatorHandler =>
  ({ fieldExpr, filteredValues, databaseAdapter }) => {
    const conditions = filteredValues.map(value => databaseAdapter.buildStringCondition(fieldExpr, kind, value))
    return (NEGATED_STRING_OPERATORS.has(kind) ? and(...conditions) : or(...conditions)) as SQL
  }

const handleGt: FilterOperatorHandler = (ctx) => gt(ctx.fieldExpr as AnyColumn, comparisonValue(ctx, ctx.value))
const handleGte: FilterOperatorHandler = (ctx) => gte(ctx.fieldExpr as AnyColumn, comparisonValue(ctx, ctx.value))
const handleLt: FilterOperatorHandler = (ctx) => lt(ctx.fieldExpr as AnyColumn, comparisonValue(ctx, ctx.value))
const handleLte: FilterOperatorHandler = (ctx) => lte(ctx.fieldExpr as AnyColumn, comparisonValue(ctx, ctx.value))
const handleSet: FilterOperatorHandler = ({ fieldExpr }) => isNotNull(fieldExpr as AnyColumn)
const handleNotSet: FilterOperatorHandler = ({ fieldExpr }) => isNull(fieldExpr as AnyColumn)

const handleInDateRange: FilterOperatorHandler = (ctx) => {
  const { fieldExpr, values, filteredValues, databaseAdapter, dateTimeBuilder } = ctx
  const validation = validateInDateRange(values)
  if (!validation.valid) throw new Error(dateRangeInputDiagnostic(validation))
  if (values.length === 1) return dateTimeBuilder.buildDateRangeCondition(fieldExpr, values[0])
  const startDate = dateTimeBuilder.normalizeDate(filteredValues[0])
  let endDate = dateTimeBuilder.normalizeDate(filteredValues[1])

  if (startDate === null || endDate === null) {
    throw new Error(dateRangeInputDiagnostic({ valid: false, reason: 'invalidDate', input: 'values' }))
  }

  // For date-only strings in original values, treat end date as end-of-day
  // Check original values array (before filtering/conversion)
  const originalEndValue = values[1]
  if (typeof originalEndValue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(originalEndValue.trim())) {
    const endDateObj = typeof endDate === 'number'
      ? new Date(endDate * (databaseAdapter.getEngineType() === 'sqlite' ? 1000 : 1))
      : new Date(endDate)
    const endOfDay = new Date(endDateObj)
    endOfDay.setUTCHours(23, 59, 59, 999)
    if (databaseAdapter.isTimestampInteger()) {
      endDate = databaseAdapter.getEngineType() === 'sqlite'
        ? Math.floor(endOfDay.getTime() / 1000)
        : endOfDay.getTime()
    } else {
      // PostgreSQL and MySQL need ISO strings
      endDate = endOfDay.toISOString()
    }
  }

  return and(
    gte(fieldExpr as AnyColumn, startDate),
    lte(fieldExpr as AnyColumn, endDate)
  ) as SQL
}

const handleBeforeDate: FilterOperatorHandler = ({ fieldExpr, value, dateTimeBuilder }) => {
  const beforeValue = dateTimeBuilder.normalizeDate(value)
  if (beforeValue !== null) {
    return lt(fieldExpr as AnyColumn, beforeValue)
  }
  return null
}

const handleAfterDate: FilterOperatorHandler = ({ fieldExpr, value, dateTimeBuilder }) => {
  const afterValue = dateTimeBuilder.normalizeDate(value)
  if (afterValue !== null) {
    return gt(fieldExpr as AnyColumn, afterValue)
  }
  return null
}

const handleBetween: FilterOperatorHandler = (ctx) => {
  const { fieldExpr, filteredValues } = ctx
  if (filteredValues.length >= 2) {
    return and(
      gte(fieldExpr as AnyColumn, comparisonValue(ctx, filteredValues[0])),
      lte(fieldExpr as AnyColumn, comparisonValue(ctx, filteredValues[1]))
    ) as SQL
  }
  return null
}

const handleNotBetween: FilterOperatorHandler = (ctx) => {
  const { fieldExpr, filteredValues } = ctx
  if (filteredValues.length >= 2) {
    return or(
      lt(fieldExpr as AnyColumn, comparisonValue(ctx, filteredValues[0])),
      gt(fieldExpr as AnyColumn, comparisonValue(ctx, filteredValues[1]))
    ) as SQL
  }
  return null
}

const handleIn: FilterOperatorHandler = (ctx) => {
  if (ctx.filteredValues.length > 0) {
    return inArray(ctx.fieldExpr as AnyColumn, ctx.filteredValues.map(v => comparisonValue(ctx, v)))
  }
  return null
}

const handleNotIn: FilterOperatorHandler = (ctx) => {
  if (ctx.filteredValues.length > 0) {
    return notInArray(ctx.fieldExpr as AnyColumn, ctx.filteredValues.map(v => comparisonValue(ctx, v)))
  }
  return null
}

const handleIsEmpty: FilterOperatorHandler = ({ fieldExpr }) =>
  or(
    isNull(fieldExpr as AnyColumn),
    eq(fieldExpr as AnyColumn, '')
  ) as SQL

const handleIsNotEmpty: FilterOperatorHandler = ({ fieldExpr }) =>
  and(
    isNotNull(fieldExpr as AnyColumn),
    ne(fieldExpr as AnyColumn, '')
  ) as SQL

// PostgreSQL array operators - rejected on other databases
// These use Drizzle's built-in array operator functions
const pgArrayCondition = (
  operator: FilterOperator,
  fn: typeof drizzleArrayContains
): FilterOperatorHandler => ({ fieldExpr, filteredValues, databaseAdapter }) => {
  const engine = databaseAdapter.getEngineType()
  if (engine !== 'postgres') {
    throw refusal({ key: 'server.errors.arrayFilterOperatorUnsupported', params: { operator, engine } })
  }
  return fn(fieldExpr as AnyColumn, filteredValues)
}

// Exhaustive: adding a FilterOperator without a handler is a compile error, so no
// operator can pass validation and then be silently dropped at SQL-build time.
const OPERATOR_HANDLERS: Record<FilterOperator, FilterOperatorHandler> = {
  equals: handleEquals,
  notEquals: handleNotEquals,
  contains: stringCondition('contains'),
  notContains: stringCondition('notContains'),
  startsWith: stringCondition('startsWith'),
  notStartsWith: stringCondition('notStartsWith'),
  endsWith: stringCondition('endsWith'),
  notEndsWith: stringCondition('notEndsWith'),
  gt: handleGt,
  gte: handleGte,
  lt: handleLt,
  lte: handleLte,
  set: handleSet,
  notSet: handleNotSet,
  inDateRange: handleInDateRange,
  beforeDate: handleBeforeDate,
  afterDate: handleAfterDate,
  between: handleBetween,
  notBetween: handleNotBetween,
  in: handleIn,
  notIn: handleNotIn,
  like: stringCondition('like'),
  notLike: stringCondition('notLike'),
  ilike: stringCondition('ilike'),
  regex: stringCondition('regex'),
  notRegex: stringCondition('notRegex'),
  isEmpty: handleIsEmpty,
  isNotEmpty: handleIsNotEmpty,
  arrayContains: pgArrayCondition('arrayContains', drizzleArrayContains),
  arrayOverlaps: pgArrayCondition('arrayOverlaps', drizzleArrayOverlaps),
  arrayContained: pgArrayCondition('arrayContained', drizzleArrayContained)
}

/** Every operator the SQL layer can build, in declaration order. */
export const SUPPORTED_FILTER_OPERATORS = Object.keys(OPERATOR_HANDLERS) as FilterOperator[]

/** Type guard: whether `operator` is a filter operator the SQL layer can build. */
export function isSupportedFilterOperator(operator: unknown): operator is FilterOperator {
  return typeof operator === 'string' && Object.prototype.hasOwnProperty.call(OPERATOR_HANDLERS, operator)
}

/** Operators the SQL layer builds only on PostgreSQL. */
export const POSTGRES_ONLY_FILTER_OPERATORS: ReadonlySet<FilterOperator> = new Set<FilterOperator>([
  'arrayContains', 'arrayOverlaps', 'arrayContained'
])

/**
 * Dispatch a single filter operator to its handler. Returns null for any
 * unknown operator (validation rejects those before SQL is built). A negative
 * operator also keeps a row whose member is empty, as in Cube.js.
 */
export function applyFilterOperator(
  operator: FilterOperator,
  ctx: FilterOperatorContext
): SQL | null {
  if (!isSupportedFilterOperator(operator)) return null
  const condition = OPERATOR_HANDLERS[operator](ctx)
  if (condition === null || !NEGATIVE_OPERATORS_KEEPING_EMPTY.has(operator)) return condition
  return or(condition, isNull(ctx.fieldExpr as AnyColumn)) as SQL
}
