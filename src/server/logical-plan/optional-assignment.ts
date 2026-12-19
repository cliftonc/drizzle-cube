/**
 * Query shapes that LogicalPlanBuilder starts from an optional assignment's
 * parent instead of the assignment itself.
 */

import type { Cube, SemanticQuery } from '../types/index.js'
import { flattenFilters } from '../filter-cache.js'
import { measureForFilter } from '../measure-classification.js'
import { measuredCubes } from './planner-utils.js'
import type { PlannedJoin } from './types.js'

/**
 * Whether the first join is the assignment's lookup of its parent, both are
 * measured, and every other join starts at that parent: a measured collection,
 * or a lookup of a cube that the query groups by or measures. Every dimension
 * must be the parent's or such a cube's.
 */
export function joinsParentThenItsCollections([lookup, ...others]: PlannedJoin[], query: SemanticQuery): boolean {
  const { joinDef: link, target: parent } = lookup
  if (lookup.reversed || link.relationship !== 'belongsTo' || link.sqlJoinType) return false
  const measured = measuredCubes(query)
  const grouped = new Set((query.dimensions ?? []).map(dimension => dimension.split('.')[0]))
  const readLookup = (join: PlannedJoin) =>
    join.relationship === 'belongsTo' && (grouped.has(join.target.name) || measured.has(join.target.name))
  return measured.has(lookup.sourceCubeName) && measured.has(parent.name) &&
    others.every(join => join.sourceCubeName === parent.name &&
      (join.relationship === 'hasMany' ? measured.has(join.target.name) : readLookup(join))) &&
    [...grouped].every(cube => cube === parent.name || others.some(join => join.target.name === cube && readLookup(join)))
}

/** Whether the query filters by a dimension of the assignment cube. */
export function filtersAssignments(source: Cube, query: SemanticQuery): boolean {
  for (const { member } of flattenFilters(query.filters ?? [])) {
    const [cube, field] = member.split('.')
    if (cube === source.name && !measureForFilter(source, field)) return true
  }
  return false
}
