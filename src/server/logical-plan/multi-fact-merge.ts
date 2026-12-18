/**
 * Multi-fact merge detection
 *
 * A query merges fact cubes when its measures come from two or more cubes,
 * every dimension and time dimension is on one other cube, and each measure
 * cube joins that cube directly with belongsTo or hasOne. The planner then
 * aggregates each measure cube in a group of its own and joins the groups on
 * the shared dimensions.
 */

import type { Cube } from '../types/index.js'
import type { Filter, SemanticQuery } from '../types/query.js'
import { resolveCubeReference } from '../cube-utils.js'
import { measureForFilter } from '../measure-classification.js'
import { flattenFilters } from '../filter-cache.js'
import type { ValidationDiagnostic } from '../validation-diagnostic.js'

/** The cubes a multi-fact merge reads. */
export interface MultiFactMergeCubes {
  /** The cubes the measures come from, one group each */
  measureCubeNames: string[]
  /** The cube every dimension and time dimension is on */
  sharedDimensionCubeName: string
}

/**
 * The cubes a query merges as separate facts, or null when it is planned as
 * one aggregation.
 */
export function detectMultiFactMerge(
  query: SemanticQuery,
  cubes: Map<string, Cube>
): MultiFactMergeCubes | null {
  if (!query.measures || query.measures.length < 2) {
    return null
  }

  const measureCubes = new Set<string>()
  for (const measure of query.measures) {
    const [cubeName] = measure.split('.')
    if (cubeName) measureCubes.add(cubeName)
  }
  if (measureCubes.size < 2) {
    return null
  }

  const sharedDimensionCubeNames = new Set<string>()
  for (const dimension of query.dimensions ?? []) {
    const [cubeName] = dimension.split('.')
    if (cubeName) sharedDimensionCubeNames.add(cubeName)
  }
  for (const timeDimension of query.timeDimensions ?? []) {
    const [cubeName] = timeDimension.dimension.split('.')
    if (cubeName) sharedDimensionCubeNames.add(cubeName)
  }

  if (sharedDimensionCubeNames.size !== 1) {
    return null
  }

  const sharedDimensionCubeName = Array.from(sharedDimensionCubeNames)[0]
  if (measureCubes.has(sharedDimensionCubeName) || !cubes.has(sharedDimensionCubeName)) {
    return null
  }

  const measureCubeNames = Array.from(measureCubes)
  const hasDirectSharedJoin = measureCubeNames.every(cubeName =>
    hasDirectJoinToSharedDimension(cubes.get(cubeName), sharedDimensionCubeName, cubes)
  )

  return hasDirectSharedJoin ? { measureCubeNames, sharedDimensionCubeName } : null
}

/**
 * The error for a multi-fact merge query with a filter the merge cannot apply
 * as written. Each group gets the filters on the records of the merged cubes,
 * and the filters on the totals of its own measure cube and the shared dimension
 * cube, so:
 *
 * - a filter on any other cube would be left out of every group and the query
 *   would return unfiltered rows;
 * - an `or` group on more than one cube would lose a branch on another cube's
 *   totals in each group that cannot read it, and the branches left would narrow
 *   that group alone. Such a group on records only is refused as well.
 *
 * @returns The error, naming the filter members and the cubes a filter can
 *   be on, or null when the query is not a multi-fact merge or the merge
 *   applies every filter
 */
export function multiFactFilterDiagnostic(
  query: SemanticQuery,
  cubes: Map<string, Cube>
): ValidationDiagnostic | null {
  if (!query.filters?.length) return null
  const merge = detectMultiFactMerge(query, cubes)
  if (!merge) return null

  const quoted = (names: Iterable<string>) => Array.from(names, name => `'${name}'`).join(', ')
  const naming = (key: ValidationDiagnostic['key'], members: Set<string>): ValidationDiagnostic => ({
    key,
    params: {
      members: quoted(members),
      measureCubes: quoted(merge.measureCubeNames),
      sharedCube: merge.sharedDimensionCubeName
    },
    members: [...members]
  })

  const readCubes = new Set([...merge.measureCubeNames, merge.sharedDimensionCubeName])
  const outsideMerge = new Set(
    flattenFilters(query.filters)
      .map(filter => filter.member)
      .filter(member => !readCubes.has(member.split('.')[0]))
  )
  if (outsideMerge.size > 0) {
    return naming('server.errors.multiFactFilterOutsideMerge', outsideMerge)
  }

  const isTotal = (member: string) => {
    const [cubeName, field] = member.split('.')
    return Boolean(measureForFilter(cubes.get(cubeName), field))
  }
  const acrossCubes = new Set(query.filters.flatMap(filter =>
    membersOfOrGroupsAcrossCubes(filter, merge.sharedDimensionCubeName, isTotal)))
  return acrossCubes.size > 0 ? naming('server.errors.multiFactOrGroupAcrossCubes', acrossCubes) : null
}

/**
 * The members of the `or` groups, at any depth, whose filters are on more
 * than one cube. Groups of filters on totals only apply to the merged totals.
 */
function membersOfOrGroupsAcrossCubes(filter: Filter, sharedCube: string, isTotal: (member: string) => boolean): string[] {
  if ('member' in filter || flattenFilters([filter]).every(({ member }) => isTotal(member))) return []
  const orFilters = Array.isArray(filter.or) ? filter.or : []
  const members = flattenFilters(orFilters).map(condition => condition.member)
  if (new Set(members.map(member => member.split('.')[0])).size > 1) {
    // A direct false branch can be absent from a group when every group
    // still applies the remaining shared branches. An all-false OR cannot
    // be dropped, and an AND containing false can lose only part of itself.
    const otherBranches = orFilters.filter(branch => !(
      'member' in branch && branch.operator === 'equals' &&
      Array.isArray(branch.values) && branch.values.length === 0
    ))
    const otherMembers = flattenFilters(otherBranches)
    if (otherMembers.length === 0 || otherMembers.some(({ member }) => member.split('.')[0] !== sharedCube)) {
      return members
    }
  }
  const andFilters = Array.isArray(filter.and) ? filter.and : []
  return [...andFilters, ...orFilters].flatMap(branch => membersOfOrGroupsAcrossCubes(branch, sharedCube, isTotal))
}

function hasDirectJoinToSharedDimension(
  cube: Cube | undefined,
  sharedDimensionCubeName: string,
  cubes: Map<string, Cube>
): boolean {
  if (!cube?.joins) {
    return false
  }

  for (const [, joinDef] of Object.entries(cube.joins)) {
    const targetCube = resolveCubeReference(joinDef.targetCube, cubes)
    if (!targetCube || targetCube.name !== sharedDimensionCubeName) {
      continue
    }

    if (joinDef.relationship === 'belongsTo' || joinDef.relationship === 'hasOne') {
      return true
    }
  }

  return false
}
