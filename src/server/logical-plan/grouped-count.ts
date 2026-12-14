import { flattenFilters } from '../filter-cache.js'
import type { Cube, Filter, PreAggregationCTEInfo } from '../types/index.js'
import type { JoinRef } from './types.js'

interface GroupedCountInput {
  cte: Pick<PreAggregationCTEInfo, 'joinKeys' | 'downstreamJoinKeys' | 'intermediateJoins'>
  child: Cube
  primary: string
  joins: { name: string; relationship: JoinRef['relationship'] }[]
  cubes: Map<string, Cube>
  dimensions: string[]
  measures: string[]
  filters: Filter[]
}

/** Both planning and lowering must agree that MAX per key, then SUM per
 * group, will run. A fallback to a plain SUM would count copied rows.
 */
export function canGroupChildCounts({
  cte, child, primary, joins, cubes, dimensions, measures, filters
}: GroupedCountInput): boolean {
  if (cte.intermediateJoins?.length || !cte.joinKeys.length) return false
  // This rollup needs one subtotal per tuple of emitted join keys. A different
  // downstream key or a selected child dimension can split that subtotal.
  const keys = new Set(cte.joinKeys.map(key => key.targetColumnObj))
  if (keys.has(undefined) || cte.downstreamJoinKeys?.some(join =>
    join.joinKeys.some(key => !keys.has(key.sourceColumnObj)))) return false

  for (const measure of measures) {
    const [cube, field] = measure.split('.')
    if (cube !== child.name || child.measures[field]?.type !== 'count') return false
  }
  for (const dimension of dimensions) {
    const [cube, field] = dimension.split('.')
    const definition = cubes.get(cube)?.dimensions[field]
    if (!definition || cube === child.name || definition.correlatesOn) return false
  }
  const groupCubes = new Set(dimensions.map(dimension => dimension.split('.')[0]))
  const hasUngroupedToMany = joins.some(join => join.name !== child.name &&
    !groupCubes.has(join.name) && (join.relationship === 'hasMany' || join.relationship === 'belongsToMany'))
  return !flattenFilters(filters).some(({ member }) => {
    const [cube, field] = member.split('.')
    if (cubes.get(cube)?.measures[field]) return true
    // A row filter can reach its cube through an ungrouped to-many ancestor.
    return hasUngroupedToMany && cube !== child.name && cube !== primary && !groupCubes.has(cube)
  })
}
