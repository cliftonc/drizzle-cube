import { is, type AnyColumn } from 'drizzle-orm'
import { SQLiteColumn } from 'drizzle-orm/sqlite-core'

/**
 * Whether SQLite can match one key value to more than one row of a unique key:
 * after affinity coercion between different column types, or, when text keys
 * are compared, through the collation of the other column.
 */
export function sqliteKeyCanMatchSeveralRows(source: AnyColumn, target: AnyColumn, comparesText: boolean): boolean {
  if (!is(source, SQLiteColumn) && !is(target, SQLiteColumn)) return false
  const [sourceType, targetType] = [source, target].map(column =>
    column.getSQLType().toLowerCase().replace(/^text\(\d+\)$/, 'text')
  )
  if (sourceType !== targetType) return true
  // Drizzle exposes SQLite integer timestamps as dates. Their stored keys
  // compare numerically, regardless of the text collation on either column.
  const numeric = (column: AnyColumn) =>
    column.dataType === 'number' || (sourceType === 'integer' && column.dataType === 'date')
  return comparesText && (!numeric(source) || !numeric(target))
}
