import { is, max, sql, type Column } from 'drizzle-orm'
import { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import type { QueryContext, RelatedAggregates, SemanticQuery } from '../../types/index.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import type { SelectionMap } from './shared.js'

function matchedColumn(column: string) {
  return sql`${sql.identifier('matched_records')}.${sql.identifier(column)}`
}

function ownerIdentity(key: Column) {
  return is(key, SQLiteColumn) && key.dataType === 'string' ? sql`${key} COLLATE BINARY` : key
}

/** Aggregate each matched child and parent once per group. */
export function buildMixedOwnerQuery(
  { child, parent, groups }: RelatedAggregates,
  query: SemanticQuery,
  context: QueryContext,
  selectFiltered: (fields: SelectionMap) => ReturnType<QueryContext['db']['select']>,
  builder: DrizzleSqlBuilder
) {
  const keyFields: SelectionMap = {}
  const output: SelectionMap = {}
  const groupColumns = groups.map(({ member, column }, index) => {
    const alias = `group_${index}`
    keyFields[alias] = sql`${column}`.as(alias)
    output[member] = matchedColumn(alias).as(member)
    return matchedColumn(alias)
  })
  const groupKeys = groups.map(({ column }) => column)
  const childKeys = child.keys.map(ownerIdentity)
  const parentKeys = parent.keys.map(ownerIdentity)
  // A text join can compare less strictly than the parent's unique key.
  // Keep each matched pair, then choose one contribution for each owner.
  // Integral joins identify one parent and need only the parent window.
  const groupByPair = parent.keys.some(key => key.dataType === 'string')
  const groupBy = [...groupKeys, ...childKeys]
  if (groupByPair) groupBy.push(...parentKeys)
  const parentPartition = sql.join([...groupKeys, ...(groupByPair ? parentKeys : parent.keys.map(key => max(key)))], sql`, `)
  const childOrder = sql.join(childKeys, sql`, `)
  if (groupByPair) {
    const childPartition = sql.join([...groupKeys, ...childKeys], sql`, `)
    keyFields.child_position = sql`row_number() over (partition by ${childPartition} order by ${sql.join(parentKeys, sql`, `)})`.as('child_position')
  }
  const totals: SelectionMap = {}
  for (const [index, { member, measure, value }] of child.measures.entries()) {
    const alias = `child_value_${index}`
    keyFields[alias] = max(value).as(alias)
    const childValue = groupByPair
      ? sql`case when ${matchedColumn('child_position')} = 1 then ${matchedColumn(alias)} end`
      : matchedColumn(alias)
    totals[member] = builder.buildMeasureExpression({ ...measure, sql: childValue }, context).as(member)
  }
  for (const [index, { member, measure, value }] of parent.measures.entries()) {
    const alias = `parent_value_${index}`
    keyFields[alias] = max(value).as(alias)
    const parentValue = sql`case when ${matchedColumn('parent_position')} = 1 then ${matchedColumn(alias)} end`
    totals[member] = builder.buildMeasureExpression({ ...measure, sql: parentValue }, context).as(member)
  }
  const records = selectFiltered({
    ...keyFields,
    parent_position: sql`row_number() over (partition by ${parentPartition} order by ${childOrder})`.as('parent_position')
  }).groupBy(...groupBy).as('matched_records')

  for (const member of query.measures ?? []) output[member] = totals[member]
  let result = context.db.select(output).from(records)
  if (groupColumns.length) result = result.groupBy(...groupColumns)
  const order = builder.buildOrderBy(query, Object.keys(output))
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
