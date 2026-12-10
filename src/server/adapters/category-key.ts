import { sql, type AnyColumn, type SQL } from 'drizzle-orm'
import type { DatabaseAdapter } from './base-adapter.js'
import type { FilterOperator } from '../types/query.js'

type Engine = ReturnType<DatabaseAdapter['getEngineType']>

/** Map membership uses exact string keys even on a numeric or case-insensitive column. */
export function categoryKeyExpression(field: AnyColumn | SQL, engine: Engine, operator: FilterOperator): SQL {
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

/** Exclude unusable picker values in SQL before ordering and limiting the result. */
export function selectableCategoryKey(key: SQL, engine: Engine): SQL {
  const nonempty = sql`${key} <> ''`
  // PostgreSQL text cannot contain NUL. Other engines can store it in a string.
  if (engine === 'postgres') return nonempty
  let nulPosition: SQL
  switch (engine) {
    case 'sqlite':
    case 'mysql':
    case 'singlestore':
      nulPosition = sql`INSTR(${key}, CHAR(0))`
      break
    case 'databend':
      nulPosition = sql`INSTR(${key}, CAST(UNHEX('00') AS VARCHAR))`
      break
    default:
      nulPosition = sql`POSITION(CHR(0) IN ${key})`
  }
  return sql`(${nonempty} AND ${nulPosition} = 0)`
}
