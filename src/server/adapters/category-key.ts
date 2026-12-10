import { sql, type AnyColumn, type SQL } from 'drizzle-orm'
import type { DatabaseAdapter } from './base-adapter.js'
import type { FilterOperator } from '../types/query.js'

/** Map membership uses exact string keys even on a numeric or case-insensitive column. */
export function categoryKeyExpression(field: AnyColumn | SQL, engine: ReturnType<DatabaseAdapter['getEngineType']>, operator: FilterOperator): SQL {
  const exact = operator !== 'contains'
  switch (engine) {
    case 'mysql':
    case 'singlestore':
      return exact ? sql`CAST(${field} AS BINARY)` : sql`CAST(${field} AS CHAR)`
    case 'postgres':
      return exact ? sql`CAST(${field} AS TEXT) COLLATE "C"` : sql`CAST(${field} AS TEXT) COLLATE "default"`
    case 'sqlite':
      return sql`CAST(${field} AS TEXT) COLLATE BINARY`
    case 'duckdb':
      return sql`CAST(${field} AS VARCHAR) COLLATE "binary"`
    default:
      return sql`CAST(${field} AS VARCHAR)`
  }
}
