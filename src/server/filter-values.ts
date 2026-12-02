/**
 * Filter value rules.
 *
 * Pure, SQL-free rules for which filters take values and which values a filter
 * drops before SQL is built. They live outside the `builders/` (SQL-generation)
 * layer so the planning layer can tell which filters have no values without
 * depending on a SQL builder. `FilterBuilder` applies the same rules.
 */

import type { FilterOperator } from './types/index.js'

/**
 * How many values each operator reads: none (`values` may be omitted or
 * empty), exactly one, exactly two, or one or more (`'any'`). inDateRange is
 * `'dateRange'` because it validates its own values. Exhaustive, so a new
 * operator cannot be left without a count and have extra values go unused.
 */
export const FILTER_VALUE_COUNTS: Record<FilterOperator, 0 | 1 | 2 | 'any' | 'dateRange'> = {
  equals: 'any', notEquals: 'any', in: 'any', notIn: 'any',
  contains: 'any', notContains: 'any', startsWith: 'any', notStartsWith: 'any',
  endsWith: 'any', notEndsWith: 'any', like: 'any', notLike: 'any', ilike: 'any',
  regex: 'any', notRegex: 'any',
  arrayContains: 'any', arrayOverlaps: 'any', arrayContained: 'any',
  gt: 1, gte: 1, lt: 1, lte: 1, beforeDate: 1, afterDate: 1,
  between: 2, notBetween: 2,
  set: 0, notSet: 0, isEmpty: 0, isNotEmpty: 0,
  inDateRange: 'dateRange'
}

/**
 * Operators that test the field itself and take no values (`values` may be
 * omitted or empty).
 */
export const NO_VALUE_FILTER_OPERATORS: ReadonlySet<FilterOperator> = new Set(
  (Object.keys(FILTER_VALUE_COUNTS) as FilterOperator[]).filter(operator => FILTER_VALUE_COUNTS[operator] === 0)
)

/**
 * Whether a filter drops a value before building SQL: an empty value, or a
 * string that contains a null byte.
 *
 * @param value - One of a filter's values
 * @returns True when the filter ignores the value
 */
export function isDiscardedFilterValue(value: unknown): boolean {
  return value === null || value === undefined || value === '' ||
    (typeof value === 'string' && value.includes('\x00'))
}

/**
 * Whether a filter can compare a field against `value`: a string, number,
 * bigint, boolean or Date that the filter does not drop.
 */
export function isComparableFilterValue(value: unknown): boolean {
  if (isDiscardedFilterValue(value)) return false
  return ['string', 'number', 'bigint', 'boolean'].includes(typeof value) || value instanceof Date
}
