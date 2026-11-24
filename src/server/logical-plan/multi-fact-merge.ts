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
import type { SemanticQuery } from '../types/query.js'
import { resolveCubeReference } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import { t } from '../../i18n/runtime.js'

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
 * The error for a multi-fact merge query with a filter on a cube the merge
 * does not read. Each group gets only the filters on its own measure cube and
 * on the shared dimension cube, so a filter on any other cube would be left
 * out of every group and the query would return unfiltered rows.
 *
 * @returns The message, naming the filter members and the cubes a filter can
 *   be on, or null when the query is not a multi-fact merge or every filter
 *   is on a cube it reads
 */
export function multiFactFilterDiagnostic(
  query: SemanticQuery,
  cubes: Map<string, Cube>
): string | null {
  if (!query.filters?.length) return null
  const merge = detectMultiFactMerge(query, cubes)
  if (!merge) return null

  const readCubes = new Set([...merge.measureCubeNames, merge.sharedDimensionCubeName])
  const members = new Set(
    flattenFilters(query.filters)
      .map(filter => filter.member)
      .filter(member => !readCubes.has(member.split('.')[0]))
  )
  if (members.size === 0) return null

  const quoted = (names: Iterable<string>) => Array.from(names, name => `'${name}'`).join(', ')
  return t('server.errors.multiFactFilterOutsideMerge', {
    members: quoted(members),
    measureCubes: quoted(merge.measureCubeNames),
    sharedCube: merge.sharedDimensionCubeName
  })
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
