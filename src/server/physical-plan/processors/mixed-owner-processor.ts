import { max, sql, sum } from 'drizzle-orm'
import type { QueryContext, RelatedSums, SemanticQuery } from '../../types/index.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import type { SelectionMap } from './shared.js'

function matchedColumn(column: string) {
  return sql`${sql.identifier('matched_records')}.${sql.identifier(column)}`
}

/** Add each matched child and parent once per group, using their raw SUM arguments. */
export function buildMixedOwnerQuery(
  { child, parent, groups }: RelatedSums,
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
    const selected = matchedColumn(alias)
    output[member] = selected.as(member)
    return selected
  })
  const groupKeys = groups.map(({ column }) => column)
  // A child key determines the parent key and both raw values. Window
  // evaluation follows GROUP BY, so each parent is selected once per group.
  const parentPartition = sql.join([...groupKeys, max(parent.key)], sql`, `)
  const records = selectFiltered({
    ...keyFields,
    child_value: max(child.value).as('child_value'),
    parent_value: max(parent.value).as('parent_value'),
    parent_position: sql`row_number() over (partition by ${parentPartition})`.as('parent_position')
  }).groupBy(...groupKeys, child.key).as('matched_records')

  const totals: SelectionMap = {
    [child.member]: sum(matchedColumn('child_value')).as(child.member),
    [parent.member]: sum(sql`case when ${matchedColumn('parent_position')} = 1 then ${matchedColumn('parent_value')} end`).as(parent.member)
  }
  for (const member of query.measures ?? []) output[member] = totals[member]
  let result = context.db.select(output).from(records)
  if (groupColumns.length) result = result.groupBy(...groupColumns)
  const order = builder.buildOrderBy(query, Object.keys(output))
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
