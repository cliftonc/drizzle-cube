import { and, Column, eq, getTableName, is, sql, Table } from 'drizzle-orm'
import { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { resolveCubeBase } from '../../cube-utils.js'
import type { Cube, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../../types/index.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import type { SelectionMap } from './shared.js'

/** Restrict the row-level join to one occurrence of each owner key per full group. */
export function buildRecordKeyQuery(
  plan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  cubes: Map<string, Cube>,
  selections: SelectionMap,
  selectFiltered: (fields: SelectionMap) => ReturnType<QueryContext['db']['select']>,
  builder: DrizzleSqlBuilder
) {
  const deduplication = plan.keysDeduplication
  if (!deduplication?.joinBack) return null

  const owner = cubes.get(deduplication.multipliedCubeName)
  const keyColumns = deduplication.primaryKeyColumns ?? deduplication.primaryKeyDimensions.map(member => owner?.dimensions[member]?.sql)
  if (!owner || !keyColumns.length) {
    throw new Error('Record key aggregation requires an owner key')
  }
  const base = resolveCubeBase(owner, context)
  if (!is(base.from, Table)) throw new Error('Record key aggregation requires an owner table')
  const derivedAlias = getTableName(base.from).toLowerCase() === 'record_keys' ? 'owner_record_keys' : 'record_keys'
  const column = (alias: string) => sql`${sql.identifier(derivedAlias)}.${sql.identifier(alias)}`
  const groupMembers = [...(query.dimensions ?? []), ...(query.timeDimensions ?? []).map(time => time.dimension)]
  const groupFields = builder.buildGroupByFields(cubes, query, context, plan)
  if (groupFields.length < groupMembers.length) throw new Error('Record key aggregation requires the planned grouping fields')

  const keyFields: SelectionMap = {}
  const outerFields: SelectionMap = { ...selections }
  const groupColumns = groupFields.map((expression, index) => {
    const alias = `group_${index}`
    const member = groupMembers[index]
    // The group builder appends correlation keys after the projected dimensions.
    keyFields[alias] = sql`${expression}`.as(alias)
    if (member !== undefined) outerFields[member] = column(alias).as(member)
    return column(alias)
  })
  const [filteredOwner] = plan.preAggregationCTEs ?? []
  const exactSQLiteKey = is(base.from, SQLiteTable)
  const keyMatches = keyColumns.map((key, index) => {
    if (!is(key, Column) || key.table !== base.from) throw new Error('Record key aggregation requires the planned owner key')
    const alias = index === 0 ? 'owner_key' : `owner_key_${index}`
    let matchedKey = sql`${key}`
    if (filteredOwner) {
      const joinKey = filteredOwner.joinKeys.find(join => join.targetColumnObj === key)
      if (!joinKey) throw new Error('Record key aggregation requires the planned filtered owner key')
      matchedKey = sql`${sql.identifier(filteredOwner.cteAlias)}.${sql.identifier(joinKey.targetColumn)}`
    }
    // SQLite column and primary-key collations can differ. Compare the exact
    // stored identity without changing the collation of any query dimension.
    keyFields[alias] = (exactSQLiteKey ? sql`${matchedKey} COLLATE BINARY` : matchedKey).as(alias)
    return eq(exactSQLiteKey ? sql`${key} COLLATE BINARY` : sql`${key}`, column(alias))
  })

  // Group by the projected positions so parameterised expressions bind once.
  const positions = Object.keys(keyFields).map((_, index) => sql`${index + 1}`.inlineParams())
  const keys = selectFiltered(keyFields).groupBy(...positions).as(derivedAlias)
  const joinCondition = and(...keyMatches, base.where && sql`(${base.where})`)
  let result = context.db.select(outerFields).from(keys).leftJoin(base.from, joinCondition)
  if (groupColumns.length) result = result.groupBy(...groupColumns)
  // HAVING sees the rejoined owner table, including when a key CTE filtered
  // the inner join input. No subtotal columns exist in this outer scope.
  const having = builder.buildHavingConditions(cubes, query, context, { ...plan, preAggregationCTEs: [] })
  if (having.length) result = result.having(and(...having.map(condition => sql`(${condition})`)))
  const order = builder.buildOrderBy(query, Object.keys(outerFields))
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
