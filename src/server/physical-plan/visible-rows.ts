/**
 * The rows of a cube's own table that the cube has when queried alone, for
 * another query to join without repeating or exposing any of them.
 */

import {
  and,
  type AnyColumn,
  Column,
  getTableColumns,
  getViewSelectedFields,
  is,
  sql,
  SQL,
  Subquery,
  Table,
  View
} from 'drizzle-orm'

import { getTableConfig as mysqlConfig, MySqlTable } from 'drizzle-orm/mysql-core'
import { getTableConfig as postgresConfig, PgTable } from 'drizzle-orm/pg-core'
import { getTableConfig as sqliteConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'

import { t } from '../../i18n/runtime.js'
import { relationName, resolveSqlExpression } from '../cube-utils.js'
import type { BaseQueryDefinition, Cube, QueryableRelation, QueryContext } from '../types/index.js'
import { filterReadsOnly } from './processors/joins-processor.js'
import { applyBaseJoins } from './semi-join.js'

interface OwnColumn {
  name: string
  reference: SQL
  nullable: boolean
  primary: boolean
}

/** The join that keeps the same rows of `from`, without the rows that have none */
const JOIN_KEEPING_FROM = { inner: 'inner', right: 'inner', left: 'left', full: 'left' } as const

/** The lists of visible rows that visibleRows returns, each of which matches a row of `from` once at most */
const visibleLists = new WeakSet<QueryableRelation>()

/**
 * True when a cube's base query keeps a join of the cube's own sql, which can
 * match a row of `from` several times. The list of visible rows that
 * visibleRows joins instead cannot.
 */
export function keepsOwnJoins({ joins = [] }: BaseQueryDefinition): boolean {
  return joins.some(join => !visibleLists.has(join.table))
}

/**
 * A cube's base query for when only its own table is needed.
 *
 * A cube's own joins can hide its rows, for example an inner join to a table of
 * grants. Joined here directly, they would repeat a row that has two grants,
 * and their table names could clash with another cube's joins. So they run in a
 * subquery, and the cube's table is joined to its result.
 *
 * Whether a row is visible depends only on what the cube's joins and filter
 * read. The subquery lists each visible combination of those columns and the
 * row's key once, so each row matches at most one entry, and none if it is
 * hidden. The key alone is not enough, because a cube's declared primary key can
 * repeat across tenants or be empty. The columns alone are not enough either:
 * raw SQL can read one that the Drizzle table doesn't declare, or compare it
 * more strictly than GROUP BY does. Throws when only a key could tell such rows
 * apart and there is none.
 *
 * The list is joined, not tested with IN in the ON clause, where MySQL
 * can return rows that the subquery excludes.
 *
 * @param cube - The cube that joins the relation to others
 * @param cubeBase - The cube's `sql(context)`
 * @param alias - Name for the list, unique in the query that uses the result
 * @param context - Query context that supplies the database
 * @param match - Generated existence check and the columns it reads from this cube
 */
export function visibleRows(
  cube: Cube,
  cubeBase: BaseQueryDefinition,
  alias: string,
  context: QueryContext,
  match?: { condition: SQL; outerKeys: AnyColumn[] }
): BaseQueryDefinition {
  const { from } = cubeBase
  const where = match ? and(cubeBase.where, match.condition) : cubeBase.where
  const joins = (cubeBase.joins ?? []).map(join => ({ ...join, type: JOIN_KEEPING_FROM[join.type ?? 'left'] }))
  const joinsHideRows = joins.some(join => join.type === 'inner') || (where !== undefined && !filterReadsOnly(where, [from]))
  if (joins.length === 0 || !joinsHideRows) {
    return { from, where }
  }

  const columns = keyedColumns(from)
  if (columns.length === 0) {
    // Raw SQL has no known columns to list, so its rows can repeat but hidden ones stay out
    return { from, joins, where }
  }

  const visibleOnly = (query: any) => {
    const joined = applyBaseJoins(query.from(from), { joins })
    return where ? joined.where(where) : joined
  }
  // The SQL text also has the names written in raw SQL and those that Drizzle's `casing` option
  // converts. Listing a column that the rule does not read changes nothing, missing one would.
  // The generated subquery depends on this row only through its outer keys.
  // Check the cube's own access rule in full, including any subqueries it defines.
  const rule = and(...joins.map(join => join.on), cubeBase.where, ...(
    match?.outerKeys.map(column => sql`${column}`) ?? []
  ))
  const text = (condition: SQL) => context.db.select({ one: sql`1` }).from(sql`rule`).where(condition).toSQL().sql
  const columnTexts = columns.map(({ reference }) => text(reference))
  const keys = Object.values(cube.dimensions).filter(dimension => dimension.primaryKey).map(dimension => sql`${resolveSqlExpression(dimension.sql, context)}`)
  const hasKey = (is(from, Table) && columns.some(column => column.primary)) ||
    (keys.length > 0 && keys.every(key => columnTexts.includes(text(key)) || filterReadsOnly(key, [from])))
  if (!hasKey && rule && !filterReadsOnly(rule, [from, ...joins.map(join => join.table)])) {
    throw new Error(t('server.errors.join.hiddenRowsUnclear', { cubeName: cube.name }))
  }
  const ruleText = lettersAndDigits(text(sql.join([rule, ...keys], sql` and `)))
  const read = columns.filter(column => column.primary || ruleText.includes(lettersAndDigits(column.name)))
  const listed = (read.length > 0 ? read : columns.slice(0, 1)).map((column, index) => ({ ...column, key: `key${index}` }))

  const visible = visibleOnly(context.db.select(Object.fromEntries(listed.map(({ key, reference }) => [key, sql`${reference}`.as(key)]))))
    .groupBy(...listed.map(({ reference }) => reference))
    .as(alias)
  visibleLists.add(visible)
  const on = and(...listed.map(({ key, reference, nullable }) => {
    const value = sql`${sql.identifier(alias)}.${sql.identifier(key)}`
    const equal = sql`${reference} = ${value}`
    return nullable ? sql`(${equal} or (${reference} is null and ${value} is null))` : equal
  }))!
  return { from, joins: [{ table: visible, type: 'inner', on }] }
}

/** The relation's own columns, with every part of a table's primary key marked as primary. */
function keyedColumns(from: QueryableRelation): OwnColumn[] {
  const columns = ownColumns(from)
  if (is(from, Table) && !columns.some(column => column.primary)) {
    // Drizzle sets column.primary only for inline keys. Keep every part of a
    // table constraint, even when the access rule does not mention it.
    const key = tableKey(from)
    for (const column of columns) column.primary = key.includes(column.name)
  }
  return columns
}

function tableKey(table: Table): string[] {
  const config = is(table, PgTable) ? postgresConfig(table)
    : is(table, MySqlTable) ? mysqlConfig(table)
      : is(table, SQLiteTable) ? sqliteConfig(table) : undefined
  const columns = config?.primaryKeys[0]?.columns ?? []
  // SQLite permits NULLs in a composite primary key unless declared NOT NULL.
  if (is(table, SQLiteTable) && columns.some(column => !column.notNull)) return []
  return columns.map(column => column.name)
}

export function ownColumns(from: QueryableRelation): OwnColumn[] {
  const fields: Record<string, unknown> = is(from, Table)
    ? getTableColumns(from)
    : is(from, View)
      ? getViewSelectedFields(from)
      : is(from, Subquery) ? from._.selectedFields : {}
  return Object.keys(fields).flatMap((key): OwnColumn[] => {
    const field = fields[key]
    if (is(field, Column)) {
      // A view's or subquery's column can be empty where its source column cannot
      return [{ name: field.name, reference: sql`${field}`, nullable: !is(from, Table) || !field.notNull, primary: field.primary }]
    }
    if (is(field, SQL.Aliased)) {
      const name = field.fieldAlias
      return [{ name, reference: sql`${sql.identifier(relationName(from) ?? '')}.${sql.identifier(name)}`, nullable: true, primary: false }]
    }
    return []
  })
}

/**
 * A name without quotes, separators and case, so that a column's name is found
 * in SQL text however it is quoted, escaped or converted.
 */
export function lettersAndDigits(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}
