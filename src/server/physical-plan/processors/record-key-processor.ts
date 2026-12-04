import { and, eq, getTableName, is, sql, Table } from 'drizzle-orm'
import { resolveCubeBase, resolveSqlExpression } from '../../cube-utils.js'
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
  const [keyMember] = deduplication.primaryKeyDimensions
  const keyDefinition = owner?.dimensions[keyMember]
  if (!owner || !keyDefinition || deduplication.primaryKeyDimensions.length !== 1) {
    throw new Error('Record key aggregation requires one owner key')
  }
  const base = resolveCubeBase(owner, context)
  if (!is(base.from, Table)) throw new Error('Record key aggregation requires an owner table')
  const key = resolveSqlExpression(keyDefinition.sql, context)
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
  const matchedKey = filteredOwner
    ? sql`${sql.identifier(filteredOwner.cteAlias)}.${sql.identifier(filteredOwner.joinKeys[0].targetColumn)}`
    : key
  keyFields.owner_key = sql`${matchedKey}`.as('owner_key')

  // Group by the projected positions so parameterised expressions bind once.
  const positions = Object.keys(keyFields).map((_, index) => sql`${index + 1}`.inlineParams())
  const keys = selectFiltered(keyFields).groupBy(...positions).as(derivedAlias)
  const matchKey = eq(sql`${key}`, column('owner_key'))
  const joinCondition = base.where ? and(matchKey, sql`(${base.where})`) : matchKey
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
