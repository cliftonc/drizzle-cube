import { max, sql, type SQL } from 'drizzle-orm'
import { coalesceEmptyCount } from '../../builders/measure-builder.js'
import { flattenFilters } from '../../filter-cache.js'
import type { Cube, PhysicalQueryPlan, PreAggregationCTEInfo, QueryContext, SemanticQuery } from '../../types/index.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import type { SelectionMap } from './shared.js'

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

/** Keep the filtered primary rows intact and mark one copy of each joined subtotal.
 * Ties are interchangeable because all copies come from the same CTE row.
 */
export function buildScalarSubtotalQuery(
  primary: Cube,
  cte: PreAggregationCTEInfo,
  query: SemanticQuery,
  context: QueryContext,
  selectFiltered: (fields: SelectionMap) => ReturnType<QueryContext['db']['select']>,
  builder: DrizzleSqlBuilder
) {
  const subtotal = (name: string) => sql`${sql.identifier(cte.cteAlias)}.${sql.identifier(name)}`
  const input = (name: string) => sql`${sql.identifier('subtotal_inputs')}.${sql.identifier(name)}`
  const keys = () => sql.join(cte.joinKeys.map(key => subtotal(key.targetColumn)), sql`, `)
  const fields: SelectionMap = {
    position: sql`row_number() over (partition by ${keys()} order by ${keys()})`.as('position')
  }
  const totals: SelectionMap = {}
  for (const [index, member] of (query.measures ?? []).entries()) {
    const [owner, name] = member.split('.')
    const alias = `value_${index}`
    if (owner === primary.name) {
      const measure = primary.measures[name]
      // Apply conditional measure filters where the original columns exist.
      fields[alias] = builder.buildMeasureExpression({ ...measure, type: 'number' }, context).as(alias)
      totals[member] = builder.buildMeasureExpression({ ...measure, sql: input(alias), filters: undefined }, context).as(member)
    } else {
      fields[alias] = subtotal(name).as(alias)
      const total = sql`sum(case when ${input('position')} = 1 then ${input(alias)} end)`
      totals[member] = coalesceEmptyCount(cte.cube.measures[name], total).as(member)
    }
  }
  let result = context.db.select(totals).from(selectFiltered(fields).as('subtotal_inputs'))
  const order = builder.buildOrderBy(query, Object.keys(totals))
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
