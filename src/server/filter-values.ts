/**
 * Filter value rules.
 *
 * Pure, SQL-free rules for which filters take values and which values a filter
 * drops before SQL is built. They live outside the `builders/` (SQL-generation)
 * layer so the planning layer can tell which filters have no values without
 * depending on a SQL builder. `FilterBuilder` applies the same rules.
 */

import type { Filter, FilterCondition, FilterOperator } from './types/index.js'
import { isDiscardedFilterValue } from '../shared/filter-values.js'

export { isDiscardedFilterValue }

/**
 * What a filter gives when each condition gives `test`, or undefined when it
 * builds no condition. A group leaves out the children that build none and
 * builds none when none are left, as `FilterBuilder` and Cube.js's
 * BaseGroupFilter do, so `{ or: [{ or: [] }, x] }` gives what `x` gives. Only
 * the top level reads undefined, as no filter.
 */
export function evaluateFilter(filter: Filter, test: (condition: FilterCondition) => boolean): boolean | undefined {
  const group = 'and' in filter && filter.and ? { all: true, children: filter.and }
    : 'or' in filter && filter.or ? { all: false, children: filter.or } : undefined
  if (!group) return test(filter as FilterCondition)
  const results = group.children.map(child => evaluateFilter(child, test)).filter((result): result is boolean => result !== undefined)
  if (results.length === 0) return undefined
  return group.all ? results.every(Boolean) : results.some(Boolean)
}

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
 * A filter's values in the form that cache keys compare. Operators that accept
 * any number of values ignore their order. The bounds of a range do not, so
 * those values stay as they are.
 */
export function valuesForCacheKey(operator: FilterOperator, values: readonly unknown[]): readonly unknown[] {
  return FILTER_VALUE_COUNTS[operator] === 'any' ? [...values].sort() : values
}

/**
 * Operators that test the field itself and take no values (`values` may be
 * omitted or empty).
 */
export const NO_VALUE_FILTER_OPERATORS: ReadonlySet<FilterOperator> = new Set(
  (Object.keys(FILTER_VALUE_COUNTS) as FilterOperator[]).filter(operator => FILTER_VALUE_COUNTS[operator] === 0)
)

/**
 * Negative operators that also keep a row whose member is empty (NULL), as
 * Cube.js builds them: `<condition> OR <member> IS NULL`. A related cube's
 * member is empty on a joined row without a record of that cube, so these
 * filters pass such a row too.
 */
export const NEGATIVE_OPERATORS_KEEPING_EMPTY: ReadonlySet<FilterOperator> = new Set<FilterOperator>([
  'notEquals', 'notIn', 'notContains', 'notStartsWith', 'notEndsWith'
])

/**
 * Whether a filter can compare a field against `value`: a string, number,
 * bigint, boolean or Date that the filter does not drop.
 */
export function isComparableFilterValue(value: unknown): boolean {
  if (isDiscardedFilterValue(value)) return false
  return ['string', 'number', 'bigint', 'boolean'].includes(typeof value) || value instanceof Date
}
