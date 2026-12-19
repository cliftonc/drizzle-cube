/**
 * Shared planning utilities used across the logical-plan sub-planners
 * (JoinPlanner, CTEPlanner, FilterPropagation, PlanAnalysisReporter).
 *
 * These are small, side-effect-free helpers plus a per-cubes resolver cache.
 * Extracted from LogicalPlanner so the planning phases can live in separate
 * single-responsibility modules without duplicating cube-usage analysis or
 * re-instantiating JoinPathResolver.
 */

import { Column, is, type AnyColumn } from 'drizzle-orm'
import { getJoinType, getPrimaryKeyDimensions, hasOwnComparison, ownsColumn, resolveCubeReference } from '../cube-utils.js'
import type { Cube, CubeJoin, Measure, SemanticQuery } from '../types/index.js'
import { flattenFilters } from '../filter-cache.js'
import { measuresInFilters } from '../measure-classification.js'
import { JoinPathResolver } from '../resolvers/join-path-resolver.js'
import type { PlannedJoin } from './types.js'

/**
 * Caches a JoinPathResolver per cubes map to avoid repeated instantiation.
 * Shared by all sub-planners so a single query reuses one resolver per cubes map.
 */
export class ResolverCache {
  private cache: WeakMap<Map<string, Cube>, JoinPathResolver> = new WeakMap()

  get(cubes: Map<string, Cube>): JoinPathResolver {
    let resolver = this.cache.get(cubes)
    if (!resolver) {
      resolver = new JoinPathResolver(cubes)
      this.cache.set(cubes, resolver)
    }
    return resolver
  }
}

/** An aliased table can return a new proxy for the same column on each access. */
function sameColumn(a: AnyColumn, b: AnyColumn): boolean {
  return a === b || (a.name === b.name && ownsColumn(a.table, b.table))
}

/** One unfiltered record count on each cube, without grouping. */
function countsBothCubes(query: SemanticQuery, first: Cube, second: Cube): boolean {
  if (query.measures?.length !== 2 || query.ungrouped || query.dimensions?.length || query.timeDimensions?.length) return false
  return [first, second].every(cube => {
    const member = query.measures?.find(name => name.startsWith(`${cube.name}.`))
    const measure = member && cube.measures[member.split('.')[1]]
    if (!measure || measure.filters?.length) return false
    return countsRecords(cube, measure)
  })
}

/** A `count`, or a `countDistinct` of the cube's primary key when that is one column. */
function countsRecords(cube: Cube, measure: Measure): boolean {
  if (measure.type === 'count') return true
  const [key, other] = getPrimaryKeyDimensions(cube)
  const id = key && cube.dimensions[key].sql
  return measure.type === 'countDistinct' && !other && is(id, Column) && is(measure.sql, Column) && sameColumn(id, measure.sql)
}

/** A single optional collection and its default lookup must name the same key pairs. */
export function optionalCountCollection(query: SemanticQuery, a: string, b: string, cubes: Map<string, Cube>) {
  const first = cubes.get(a), second = cubes.get(b)
  if (!first || !second || !countsBothCubes(query, first, second) || measuresInFilters(query.filters, cubes).length) return

  const links = (from: string, to: string) => Object.values(cubes.get(from)?.joins ?? {})
    .filter(join => resolveCubeReference(join.targetCube, cubes)?.name === to)
  const forward = links(a, b), back = links(b, a)
  if (forward.length !== 1 || back.length !== 1) return
  const [parent, child, collection, lookup] = forward[0].relationship === 'hasMany'
    ? [a, b, forward[0], back[0]] as const
    : [b, a, back[0], forward[0]] as const
  if (collection.relationship !== 'hasMany' || getJoinType(collection.relationship, collection.sqlJoinType) !== 'left' ||
      lookup.relationship !== 'belongsTo' || lookup.sqlJoinType ||
      flattenFilters(query.filters ?? []).some(filter => filter.member.startsWith(`${child}.`))) return
  if (hasInverseKeys(collection, lookup)) return { parent, child, collection }
}

/** Match the full set of equality keys, including repeated pairs, in either declaration order. */
export function hasInverseKeys(collection: CubeJoin, lookup: CubeJoin): boolean {
  if (collection.through || lookup.through || !collection.on.length || collection.on.length !== lookup.on.length ||
      hasOwnComparison(collection.on) || hasOwnComparison(lookup.on)) return false
  const unmatched = [...lookup.on]
  for (const { source, target } of collection.on) {
    const index = unmatched.findIndex(key => sameColumn(source, key.target) && sameColumn(target, key.source))
    if (index < 0) return false
    unmatched.splice(index, 1)
  }
  return true
}

/** The joins that lead from the primary cube to a cube in a join plan, in order. */
export function routeTo(joins: PlannedJoin[], cubeName: string): PlannedJoin[] {
  const join = joins.find(candidate => candidate.target.name === cubeName)
  return join ? [...routeTo(joins, join.sourceCubeName), join] : []
}

/** Cubes whose measures the query selects. */
export function measuredCubes(query: SemanticQuery): Set<string> {
  return new Set((query.measures ?? []).map(measure => measure.split('.')[0]))
}

/**
 * Analyze a semantic query to determine which cubes are involved.
 * Scans measures, dimensions, time dimensions, filters and ORDER BY members.
 */
export function analyzeCubeUsage(query: SemanticQuery): Set<string> {
  const cubesUsed = new Set<string>()

  // Extract cube names from measures
  if (query.measures) {
    for (const measure of query.measures) {
      const [cubeName] = measure.split('.')
      cubesUsed.add(cubeName)
    }
  }

  // Extract cube names from dimensions
  if (query.dimensions) {
    for (const dimension of query.dimensions) {
      const [cubeName] = dimension.split('.')
      cubesUsed.add(cubeName)
    }
  }

  // Extract cube names from time dimensions
  if (query.timeDimensions) {
    for (const timeDim of query.timeDimensions) {
      const [cubeName] = timeDim.dimension.split('.')
      cubesUsed.add(cubeName)
    }
  }

  // Extract cube names from filters
  if (query.filters) {
    for (const filter of query.filters) {
      extractCubeNamesFromFilter(filter, cubesUsed)
    }
  }

  // Extract cube names from ORDER BY members
  if (query.order) {
    for (const member of Object.keys(query.order)) {
      const [cubeName] = member.split('.')
      if (cubeName) {
        cubesUsed.add(cubeName)
      }
    }
  }

  return cubesUsed
}

/**
 * Recursively extract cube names from a filter (handles logical AND/OR filters)
 * into the provided set. A group whose value is not a list holds no filters;
 * query validation reports it.
 */
export function extractCubeNamesFromFilter(filter: any, cubesUsed: Set<string>): void {
  // Handle logical filters (AND/OR) - Server format: { and: [...] } or { or: [...] }
  if ('and' in filter || 'or' in filter) {
    const group = filter.and || filter.or
    const logicalFilters = Array.isArray(group) ? group : []
    for (const subFilter of logicalFilters) {
      extractCubeNamesFromFilter(subFilter, cubesUsed)
    }
    return
  }

  // Handle simple filter condition
  if ('member' in filter) {
    const [cubeName] = filter.member.split('.')
    if (cubeName) {
      cubesUsed.add(cubeName)
    }
  }
}
