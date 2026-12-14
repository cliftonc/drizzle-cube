import { is, max, sql, type Column, type SQL } from 'drizzle-orm'
import { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { resolveSqlExpression } from '../../cube-utils.js'
import { isRecordKey } from '../../logical-plan/table-primary-key.js'
import type { QueryContext, RelatedAggregates, SemanticQuery } from '../../types/index.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import type { SelectionMap } from './shared.js'

function matchedColumn(column: string) {
  return sql`${sql.identifier('matched_records')}.${sql.identifier(column)}`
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
  // Give each computed group one slot in the filtered join. GROUP BY and
  // both window partitions then see the same value and the same bindings.
  const inputs: SelectionMap = {}
  const projectInputs = groups.some(group => 'expression' in group)
  function input(alias: string, expression: SQL | Column) {
    if (!projectInputs) return expression
    inputs[alias] = sql`${expression}`.as(alias)
    return sql`${sql.identifier('aggregate_inputs')}.${sql.identifier(alias)}`
  }
  const groupKeys = groups.map((group, index) => {
    const alias = `group_${index}`
    const expression = 'column' in group ? group.column
      : group.granularity ? builder.buildTimeDimensionExpression(group.expression, group.granularity, context)
      : resolveSqlExpression(group.expression, context)
    const column = input(alias, expression)
    keyFields[alias] = sql`${column}`.as(alias)
    output[group.member] = matchedColumn(alias).as(group.member)
    return column
  })
  function needsBinaryIdentity(keys: readonly Column[]) {
    return is(keys[0], SQLiteColumn) && !isRecordKey(keys[0].table, keys, 'sqlite')
  }
  function ownerKeys(owner: 'child' | 'parent', keys: readonly Column[]) {
    const exact = needsBinaryIdentity(keys)
    return keys.map((key, index) => {
      const column = input(`${owner}_key_${index}`, key)
      return exact ? sql`${column} COLLATE BINARY` : column
    })
  }
  const childKeys = ownerKeys('child', child.keys)
  const parentKeys = ownerKeys('parent', parent.keys)
  // A text comparison can match several exact keys. SQLite can also
  // store text in INTEGER columns outside an INTEGER PRIMARY KEY.
  const groupByPair = needsBinaryIdentity(parent.keys) || parent.keys.some(key => key.dataType === 'string')
  const groupBy = [...groupKeys, ...childKeys]
  if (groupByPair) groupBy.push(...parentKeys)
  const parentPartition = sql.join([...groupKeys, ...(groupByPair ? parentKeys : parentKeys.map(key => max(key)))], sql`, `)
  const childOrder = sql.join(childKeys, sql`, `)
  if (groupByPair) {
    const childPartition = sql.join([...groupKeys, ...childKeys], sql`, `)
    keyFields.child_position = sql`row_number() over (partition by ${childPartition} order by ${sql.join(parentKeys, sql`, `)})`.as('child_position')
  }
  const totals: SelectionMap = {}
  for (const [index, { member, measure, value }] of child.measures.entries()) {
    const alias = `child_value_${index}`
    keyFields[alias] = max(input(alias, value)).as(alias)
    const childValue = groupByPair
      ? sql`case when ${matchedColumn('child_position')} = 1 then ${matchedColumn(alias)} end`
      : matchedColumn(alias)
    totals[member] = builder.buildMeasureExpression({ ...measure, sql: childValue }, context).as(member)
  }
  for (const [index, { member, measure, value }] of parent.measures.entries()) {
    const alias = `parent_value_${index}`
    keyFields[alias] = max(input(alias, value)).as(alias)
    const parentValue = sql`case when ${matchedColumn('parent_position')} = 1 then ${matchedColumn(alias)} end`
    totals[member] = builder.buildMeasureExpression({ ...measure, sql: parentValue }, context).as(member)
  }
  keyFields.parent_position = sql`row_number() over (partition by ${parentPartition} order by ${childOrder})`.as('parent_position')
  const rows = projectInputs
    ? context.db.select(keyFields).from(selectFiltered(inputs).as('aggregate_inputs'))
    : selectFiltered(keyFields)
  const records = rows.groupBy(...groupBy).as('matched_records')

  for (const member of query.measures ?? []) output[member] = totals[member]
  let result = context.db.select(output).from(records)
  if (groups.length) result = result.groupBy(...groups.map((_, index) => matchedColumn(`group_${index}`)))
  const order = builder.buildOrderBy(query, Object.keys(output))
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
