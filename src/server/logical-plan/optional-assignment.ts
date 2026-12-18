/**
 * Query shapes that LogicalPlanBuilder starts from an optional assignment's
 * parent instead of the assignment itself.
 */

import type { Cube, SemanticQuery } from '../types/index.js'
import { flattenFilters } from '../filter-cache.js'
import { measureForFilter } from '../measure-classification.js'
import type { PlannedJoin } from './types.js'

/**
 * Whether the first join is the assignment's lookup of its parent, every other
 * join a collection directly on that parent, and every dimension the parent's.
 */
export function joinsParentThenItsCollections([lookup, ...collections]: PlannedJoin[], query: SemanticQuery): boolean {
  const { joinDef: link, target: parent } = lookup
  if (lookup.reversed || link.relationship !== 'belongsTo' || link.sqlJoinType ||
      query.dimensions?.some(dimension => !dimension.startsWith(`${parent.name}.`)) ||
      collections.some(join => join.sourceCubeName !== parent.name || join.relationship !== 'hasMany')) return false
  return true
}

/** Whether the query filters by a dimension of the assignment cube. */
export function filtersAssignments(source: Cube, query: SemanticQuery): boolean {
  for (const { member } of flattenFilters(query.filters ?? [])) {
    const [cube, field] = member.split('.')
    if (cube === source.name && !measureForFilter(source, field)) return true
  }
  return false
}
