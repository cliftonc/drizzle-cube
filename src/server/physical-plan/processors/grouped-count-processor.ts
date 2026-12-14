import { max, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { coalesceEmptyCount } from '../../builders/measure-builder.js'
import { distinctSubtotalKey } from '../../logical-plan/related-aggregates.js'
import { flattenFilters } from '../../filter-cache.js'
import type { Cube, PhysicalQueryPlan, PreAggregationCTEInfo, QueryContext, SemanticQuery } from '../../types/index.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import type { CTEBuildState, SelectionMap } from './shared.js'

/**
 * Combine a counted child's subtotals once per output group. Multiple rows of
 * another cube can join the same subtotal into the same group. Keep the CTE's
 * filters and outer joins so a group with no matching child still returns zero.
 */
export function buildGroupedCountQuery(
  plan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  cubes: Map<string, Cube>,
  primaryBase: ReturnType<Cube['sql']>,
  selections: SelectionMap,
  selectFiltered: (fields: SelectionMap) => ReturnType<QueryContext['db']['select']>,
  builder: DrizzleSqlBuilder
) {
  const [cte] = plan.preAggregationCTEs ?? []
  const { dimensions, measures } = query
  if (plan.preAggregationCTEs?.length !== 1 || cte.cteReason !== 'hasMany' ||
      !dimensions?.length || !measures?.length || query.ungrouped || query.timeDimensions?.length ||
      (plan.joinCubes.length === 1 && !primaryBase.joins?.length) ||
      cte.intermediateJoins?.length || !cte.joinKeys.length) return null

  // This rollup needs one subtotal per tuple of emitted join keys. A different
  // downstream key or a selected child dimension can split that subtotal.
  const keys = new Set(cte.joinKeys.map(key => key.targetColumnObj))
  if (keys.has(undefined) || cte.downstreamJoinKeys?.some(join =>
    join.joinKeys.some(key => !keys.has(key.sourceColumnObj)))) return null

  for (const measure of measures) {
    const [cube, field] = measure.split('.')
    if (cube !== cte.cube.name || cte.cube.measures[field]?.type !== 'count') return null
  }
  for (const dimension of dimensions) {
    const [cube, field] = dimension.split('.')
    const definition = cubes.get(cube)?.dimensions[field]
    if (!definition || cube === cte.cube.name || definition.correlatesOn) return null
  }
  const groupCubes = new Set(dimensions.map(dimension => dimension.split('.')[0]))
  const hasUngroupedToMany = plan.joinCubes.some(join => join.cube.name !== cte.cube.name &&
    !groupCubes.has(join.cube.name) && (join.relationship === 'hasMany' || join.relationship === 'belongsToMany'))
  if (flattenFilters(query.filters ?? []).some(({ member }) => {
    const [cube, field] = member.split('.')
    if (cubes.get(cube)?.measures[field]) return true
    // A row filter can reach its cube through an ungrouped to-many ancestor.
    return hasUngroupedToMany && cube !== cte.cube.name && cube !== plan.primaryCube.name && !groupCubes.has(cube)
  })) return null

  const perKey: SelectionMap = {}
  const totals: SelectionMap = {}
  const orderExpressions = new Map<string, SQL>()
  const group = [...new Set(dimensions)].map((dimension, index) => {
    const alias = `dimension_${index}`
    perKey[alias] = selections[dimension].getSQL().as(alias)
    const column = sql`${sql.identifier(alias)}`
    totals[dimension] = column.as(dimension)
    orderExpressions.set(dimension, column)
    return column
  })
  for (const [index, measure] of measures.entries()) {
    const [, field] = measure.split('.')
    const alias = `subtotal_${index}`
    const subtotal = sql`${sql.identifier(cte.cteAlias)}.${sql.identifier(field)}`
    perKey[alias] = max(subtotal).as(alias)
    const total = sql`coalesce(sum(${sql.identifier(alias)}), 0)`
    totals[measure] = total.as(measure)
    orderExpressions.set(measure, total)
  }

  const dimensionPositions = group.map((_, index) => sql`${index + 1}`.inlineParams())
  const subtotalKeys = cte.joinKeys.map(key => sql`${sql.identifier(cte.cteAlias)}.${sql.identifier(key.targetColumn)}`)
  const subtotals = selectFiltered(perKey).groupBy(...dimensionPositions, ...subtotalKeys).as('count_subtotals')
  let result = context.db.select(totals).from(subtotals).groupBy(...group)
  const order = builder.buildOrderBy(query, undefined, orderExpressions)
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}

/** Within each output group, use each matched subtotal once. When SQLite
 * can match several subtotal keys, also mark one copy of each primary row.
 */
export function buildSubtotalQuery(
  primary: Cube,
  cte: PreAggregationCTEInfo,
  query: SemanticQuery,
  context: QueryContext,
  groups: (SQL | AnyColumn)[],
  cteState: CTEBuildState,
  selectFiltered: (fields: SelectionMap) => ReturnType<QueryContext['db']['select']>,
  builder: DrizzleSqlBuilder
) {
  const subtotal = (name: string) => sql`${sql.identifier(cte.cteAlias)}.${sql.identifier(name)}`
  const input = (name: string) => sql`${sql.identifier('subtotal_inputs')}.${sql.identifier(name)}`
  const filtered: SelectionMap = {}
  const fields: SelectionMap = {}
  const totals: SelectionMap = {}
  // Project computed dimensions and time buckets once, before either
  // partitioning or grouping. Scalar queries need no extra projection.
  function project(alias: string, expression: SQL | AnyColumn) {
    if (!groups.length) return sql`${expression}`
    filtered[alias] = sql`${expression}`.as(alias)
    return sql`${sql.identifier('filtered_rows')}.${sql.identifier(alias)}`
  }
  const members = [...(query.dimensions ?? []), ...(query.timeDimensions ?? []).map(time => time.dimension)]
  const groupKeys = groups.map((group, index) => {
    const alias = `group_${index}`
    const key = project(alias, group)
    fields[alias] = key.as(alias)
    if (members[index]) totals[members[index]] = input(alias).as(members[index])
    return key
  })
  const position = (keys: SQL[]) =>
    sql`row_number() over (partition by ${sql.join([...groupKeys, ...keys], sql`, `)} order by ${sql.join(keys, sql`, `)})`
  const primaryKey = cte.subtotalRollup?.primaryKey
  const keys = cte.joinKeys.map((key, index) => {
    const col = project(`key_${index}`, subtotal(key.targetColumn))
    return primaryKey ? sql`${col} COLLATE BINARY` : col
  })
  fields.position = position(keys).as('position')
  if (primaryKey) fields.primary_position = position([project('primary_key', primaryKey)]).as('primary_position')
  const once = (rank: string, alias: string) => sql`case when ${input(rank)} = 1 then ${input(alias)} end`
  for (const [index, member] of (query.measures ?? []).entries()) {
    const [owner, name] = member.split('.')
    const alias = `value_${index}`
    if (owner === primary.name) {
      const measure = primary.measures[name]
      const value = builder.buildMeasureExpression({ ...measure, type: 'number' }, context)
      fields[alias] = project(alias, value).as(alias)
      // Repetition cannot change DISTINCT or extrema. CASE would discard
      // the projected column's SQLite collation for these comparisons.
      const needsRank = primaryKey && !['countDistinct', 'min', 'max'].includes(measure.type)
      const argument = needsRank ? once('primary_position', alias) : input(alias)
      totals[member] = builder.buildMeasureExpression({ ...measure, sql: argument, filters: undefined }, context).as(member)
    } else {
      const measure = cte.cube.measures[name]
      const distinctKey = distinctSubtotalKey(measure, cte)
      fields[alias] = project(alias, subtotal(distinctKey ?? name)).as(alias)
      const type = measure.type === 'count' ? 'sum' : measure.type
      const total = builder.buildMeasureExpression({ type, sql: distinctKey ? input(alias) : once('position', alias) }, context)
      totals[member] = coalesceEmptyCount(measure, total).as(member)
    }
  }
  const ranked = groups.length
    ? context.db.select(fields).from(selectFiltered(filtered).as('filtered_rows'))
    : selectFiltered(fields)
  let result = context.db.with(...cteState.ctes).select(totals).from(ranked.as('subtotal_inputs'))
  if (groups.length) result = result.groupBy(...groups.map((_, index) => input(`group_${index}`)))
  const order = builder.buildOrderBy(query, Object.keys(totals))
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
