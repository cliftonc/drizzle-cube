/**
 * Render Drizzle columns and SQL fragments to SQL text without a database.
 *
 * Uses the engine's Drizzle dialect (`sqlToQuery`) so identifiers are quoted
 * the way the engine quotes them, then turns the result into dataset-scoped
 * Ossie SQL: the cube's own table qualifier is dropped, safe identifiers are
 * unquoted, literal parameters are inlined, and security-context parameters
 * are reported rather than inlined.
 */

import { Column, getTableUniqueName, is, sql, Table, type AnyColumn, type SQL } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { PgDialect } from 'drizzle-orm/pg-core'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import { formatIdentifier, isIdentifierToken, readDottedChain, tokenizeSql, type SqlToken } from './sql-tokens.js'

export type OssieEngine = 'postgres' | 'mysql' | 'sqlite' | 'singlestore' | 'duckdb' | 'databend' | 'snowflake'

/** Ossie `dialect` token for each engine (see apache/ossie extensions/dialects.md). */
export const ENGINE_DIALECT: Record<OssieEngine, string> = {
  postgres: 'POSTGRES',
  mysql: 'MYSQL',
  singlestore: 'SINGLESTORE',
  sqlite: 'SQLITE',
  duckdb: 'DUCKDB',
  databend: 'DATABEND',
  snowflake: 'SNOWFLAKE'
}

interface Dialect {
  sqlToQuery(query: SQL): { sql: string; params: unknown[] }
}

export function createRenderDialect(engine: OssieEngine): Dialect {
  if (engine === 'mysql' || engine === 'singlestore') return new MySqlDialect()
  if (engine === 'sqlite') return new SQLiteSyncDialect()
  return new PgDialect()
}

/** Prefix marking a security-context value in rendered SQL. */
export const CONTEXT_SENTINEL = '__ossie_ctx__'

/** A table's `schema.name`, or just `name` when it has no schema. */
export function tableSourceName(table: Table): string {
  // Drizzle reports tables without an explicit schema as `public.` / `undefined.`.
  const unique = getTableUniqueName(table)
  for (const prefix of ['undefined.', 'public.']) {
    if (unique.startsWith(prefix)) return unique.slice(prefix.length)
  }
  return unique
}

export function tableBaseName(table: Table): string {
  const unique = tableSourceName(table)
  return unique.slice(unique.lastIndexOf('.') + 1)
}

/** One column reference found in rendered SQL. */
export interface RenderedColumn {
  /** Table the column was qualified with (`undefined` when unqualified). */
  table?: string
  column: string
}

export interface RenderedExpression {
  /** Engine SQL with the own-table qualifier removed and literals inlined. */
  sql: string
  /** Columns of the cube's own table, in order of appearance. */
  columns: string[]
  /** Columns qualified with another table (correlated subqueries, cross-table SQL). */
  foreignColumns: RenderedColumn[]
  /** Security-context properties the expression reads. */
  contextKeys: string[]
  /** True when the expression is exactly one own-table column. */
  isBareColumn: boolean
}

function literal(value: unknown): string | undefined {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (typeof value === 'string') return `'${value.split("'").join("''")}'`
  if (value instanceof Date) return `'${value.toISOString()}'`
  return undefined
}

function paramIndex(token: SqlToken, ordinal: number): number {
  return token.text === '?' ? ordinal : Number(token.text.slice(1)) - 1
}

/**
 * Render a column or SQL fragment. `ownTable` is the base name of the cube's
 * table; its qualifier is stripped so the result reads in dataset scope.
 * `contextValues` maps real security-context values back to their keys.
 */
export interface RenderOptions {
  /** Base name of the cube's table; its qualifier is stripped. */
  ownTable: string | undefined
  /** Real security-context values mapped back to their keys. */
  contextValues?: Map<unknown, string>
  /** Spelling of an own-table column in the output (defaults to the bare column). */
  mapColumn?: (column: string) => string
}

export function renderExpression(dialect: Dialect, expr: AnyColumn | SQL, options: RenderOptions): RenderedExpression {
  const { ownTable, contextValues = new Map<unknown, string>(), mapColumn = formatIdentifier } = options
  const query = dialect.sqlToQuery(sql`${expr}`)
  const tokens = tokenizeSql(query.sql)
  const columns: string[] = []
  const foreignColumns: RenderedColumn[] = []
  const contextKeys: string[] = []
  let output = ''
  let ordinal = 0
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (!token) break
    if (token.kind === 'param') {
      const value = query.params[paramIndex(token, ordinal)]
      ordinal += 1
      const contextKey = typeof value === 'string' && value.startsWith(CONTEXT_SENTINEL)
        ? value.slice(CONTEXT_SENTINEL.length)
        : contextValues.get(value)
      if (contextKey !== undefined) {
        contextKeys.push(contextKey)
        output += `:securityContext.${contextKey}`
      } else {
        output += literal(value) ?? token.text
      }
      index += 1
      continue
    }
    if (token.kind === 'quoted' && tokens[index + 1]?.text === '.' && isIdentifierToken(tokens[index + 2])) {
      // A qualified column: "table"."column", or "schema"."table"."column" for schema tables.
      const { parts, end } = readDottedChain(tokens, index)
      const columnName = parts[parts.length - 1] ?? ''
      const tableName = parts[parts.length - 2] ?? ''
      if (ownTable !== undefined && tableName === ownTable) {
        columns.push(columnName)
        output += mapColumn(columnName)
      } else {
        foreignColumns.push({ table: parts.slice(0, -1).join('.'), column: columnName })
        output += parts.map(formatIdentifier).join('.')
      }
      index = end
      continue
    }
    if (token.kind === 'quoted') {
      output += formatIdentifier(token.value)
      index += 1
      continue
    }
    output += token.text
    index += 1
  }
  const trimmed = output.trim()
  const firstColumn = columns[0]
  const isBareColumn = columns.length === 1 && foreignColumns.length === 0 && firstColumn !== undefined &&
    trimmed === mapColumn(firstColumn)
  return { sql: trimmed, columns, foreignColumns, contextKeys, isBareColumn }
}

/** The own table of a Drizzle column, when it has one. */
export function columnTable(expr: unknown): Table | undefined {
  if (!is(expr, Column)) return undefined
  const table: unknown = expr.table
  return is(table, Table) ? table : undefined
}
