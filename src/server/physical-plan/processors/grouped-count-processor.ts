import { max, sql, type SQL } from 'drizzle-orm'
import { flattenFilters } from '../../filter-cache.js'
import type { Cube, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../../types/index.js'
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
