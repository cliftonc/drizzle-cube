import { Column, is, SQL, StringChunk } from 'drizzle-orm'
import type { Measure } from './types/index.js'

/** A column on the nullable side stays NULL for an unmatched left-join row. */
export function getCountColumn(measure: Pick<Measure, 'type' | 'sql' | 'filters'>): Column | undefined {
  const { type, sql: expression } = measure
  if (type === 'count' || type === 'countDistinct') {
    return is(expression, Column) ? expression : undefined
  }
  if (type !== 'number' || measure.filters?.length || !is(expression, SQL) || expression.queryChunks.length !== 3) return undefined
  const [start, column, end] = expression.queryChunks
  if (is(start, StringChunk) && /^\s*count\s*\(\s*(?:distinct\s+)?$/i.test(start.value.join('')) &&
      is(column, Column) && is(end, StringChunk) && /^\s*\)\s*$/.test(end.value.join(''))) return column
}

/** These measures produce a non-null count for every aggregated group. */
export function isCountMeasure(measure: Pick<Measure, 'type' | 'sql' | 'filters'>): boolean {
  return measure.type === 'count' || measure.type === 'countDistinct' || getCountColumn(measure) !== undefined
}

/** The unfiltered star counts records, including those with nullable values. */
export function isCountStar(measure: Pick<Measure, 'type' | 'sql' | 'filters'>): boolean {
  if (measure.type !== 'count' || measure.filters?.length || !is(measure.sql, SQL)) return false
  const [star] = measure.sql.queryChunks
  return measure.sql.queryChunks.length === 1 && is(star, StringChunk) && star.value.join('').trim() === '*'
}
