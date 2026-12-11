import { getTableColumns, is, type Column, type Table } from 'drizzle-orm'
import { MySqlTable, getTableConfig as getMySqlTableConfig } from 'drizzle-orm/mysql-core'
import { PgTable, getTableConfig as getPgTableConfig } from 'drizzle-orm/pg-core'
import { SingleStoreTable, getTableConfig as getSingleStoreTableConfig } from 'drizzle-orm/singlestore-core'
import { SQLiteTable, getTableConfig as getSQLiteTableConfig } from 'drizzle-orm/sqlite-core'
import { sameColumn } from '../cube-utils.js'
import type { OptimiserEngineType } from './optimiser.js'
import { getSnowflakePrimaryKeys } from './snowflake-primary-key.js'

const primaryKeysByTable = new WeakMap<Table, readonly Column[]>()

/** Resolve a declared table primary key to its ordinary schema column instances. */
export function getDeclaredPrimaryKey(table: Table): readonly Column[] {
  const cached = primaryKeysByTable.get(table)
  if (cached) return cached

  const tableColumns = Object.values(getTableColumns(table))
  const inline = tableColumns.filter(column => column.primary)
  if (inline.length === 1) {
    primaryKeysByTable.set(table, inline)
    return inline
  }

  const constraints = is(table, PgTable) ? getPgTableConfig(table).primaryKeys
    : is(table, MySqlTable) ? getMySqlTableConfig(table).primaryKeys
      : is(table, SQLiteTable) ? getSQLiteTableConfig(table).primaryKeys
        : is(table, SingleStoreTable) ? getSingleStoreTableConfig(table).primaryKeys : getSnowflakePrimaryKeys(table)
  const names = constraints.length === 1 ? new Set(constraints[0].columns.map(column => column.name)) : new Set()
  // PostgreSQL supplies separate column instances to its extra-config builder.
  const columns = inline.length ? [] : tableColumns.filter(column => names.has(column.name))
  primaryKeysByTable.set(table, columns)
  return columns
}

/** PostgreSQL, DuckDB, MySQL, and SingleStore enforce NOT NULL on a declared key. */
export function getNonNullablePrimaryKey(table: Table, engine?: OptimiserEngineType): readonly Column[] {
  const columns = getDeclaredPrimaryKey(table)
  const enforcesNotNull = engine === 'postgres' || engine === 'duckdb' || engine === 'mysql' || engine === 'singlestore'
  return enforcesNotNull || columns.every(column => column.notNull) ? columns : []
}

/** Does grouping by these bare columns identify one physical record? */
export function isRecordKey(table: Table, columns: readonly unknown[], engine?: OptimiserEngineType): boolean {
  const key = getNonNullablePrimaryKey(table, engine)
  if (is(table, SQLiteTable) && (key.length !== 1 || !key[0].primary || key[0].getSQLType().toLowerCase() !== 'integer')) {
    return false
  }
  return key.length > 0 && key.length === columns.length &&
    key.every(column => columns.some(candidate => sameColumn(candidate, column)))
}
