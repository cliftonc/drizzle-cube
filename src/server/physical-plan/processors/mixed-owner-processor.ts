import { and, is, max, sql, type Column, type SQL } from 'drizzle-orm'
import { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { resolveSqlExpression } from '../../cube-utils.js'
import { isRecordKey } from '../../logical-plan/table-primary-key.js'
import type { Cube, PhysicalQueryPlan, QueryContext, RelatedAggregates, SemanticQuery } from '../../types/index.js'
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
  builder: DrizzleSqlBuilder,
  cubes: Map<string, Cube>,
  plan: PhysicalQueryPlan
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
  // Optional children share a NULL key. Keep each unmatched parent separate.
  const optionalChild = plan.joinCubes.some(join => join.relationship === 'hasMany' && join.joinType === 'left')
  const rankChild = needsBinaryIdentity(parent.keys) || parent.keys.some(key => key.dataType === 'string')
  const groupByPair = optionalChild || rankChild
  const groupBy = [...groupKeys, ...childKeys]
  if (groupByPair) groupBy.push(...parentKeys)
  const parentPartition = sql.join([...groupKeys, ...(groupByPair ? parentKeys : parentKeys.map(key => max(key)))], sql`, `)
  const childOrder = sql.join(childKeys, sql`, `)
  if (rankChild) {
    const childPartition = sql.join([...groupKeys, ...childKeys], sql`, `)
    keyFields.child_position = sql`row_number() over (partition by ${childPartition} order by ${sql.join(parentKeys, sql`, `)})`.as('child_position')
  }
  const totals = new Map<string, SQL>()
  function projectMeasures(role: 'parent' | 'child', owner: RelatedAggregates['child'], rank: boolean) {
    for (const [index, { member, measure, value }] of owner.measures.entries()) {
      const alias = `${role}_value_${index}`
      // A filtered distinct count must evaluate its predicate while the
      // original table is in scope, before projecting the matched records.
      const predicate = and(...(measure.filters ?? []).map(filter => filter(context)))
      const column = input(alias, predicate ? sql`case when ${predicate} then ${value} end` : value)
      const projected = matchedColumn(alias)
      // A complete key determines this value. SQLite loses its declared
      // collation through both MAX and CASE. Duplicates cannot affect these
      // comparisons, so carry the column directly through both reductions.
      const preserveComparison = is(value, SQLiteColumn) && ['countDistinct', 'min', 'max'].includes(measure.type)
      if (preserveComparison) groupBy.push(column)
      // COUNT needs only presence. Some column types (e.g. UUID) have no MAX.
      const argumentValue = measure.type === 'count' && value.dataType === 'string'
        ? sql`case when ${column} is not null then 1 end` : column
      keyFields[alias] = (preserveComparison ? sql`${column}` : max(argumentValue)).as(alias)
      const argument = rank && !preserveComparison
        ? sql`case when ${matchedColumn(`${role}_position`)} = 1 then ${projected} end`
        : projected
      totals.set(member, builder.buildMeasureExpression({ ...measure, filters: undefined, sql: argument }, context))
    }
  }
  projectMeasures('child', child, rankChild)
  projectMeasures('parent', parent, true)
  keyFields.parent_position = sql`row_number() over (partition by ${parentPartition} order by ${childOrder})`.as('parent_position')
  const rows = projectInputs
    ? context.db.select(keyFields).from(selectFiltered(inputs).as('aggregate_inputs'))
    : selectFiltered(keyFields)
  const records = rows.groupBy(...groupBy).as('matched_records')

  for (const member of query.measures ?? []) output[member] = totals.get(member)!.as(member)
  let result = context.db.select(output).from(records)
  if (groups.length) result = result.groupBy(...groups.map((_, index) => matchedColumn(`group_${index}`)))
  const having = builder.buildHavingConditions(cubes, query, context, plan, totals)
  if (having.length) result = result.having(and(...having))
  const order = builder.buildOrderBy(query, Object.keys(output))
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
