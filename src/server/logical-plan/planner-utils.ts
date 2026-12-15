/**
 * Shared planning utilities used across the logical-plan sub-planners
 * (JoinPlanner, CTEPlanner, FilterPropagation, PlanAnalysisReporter).
 *
 * These are small, side-effect-free helpers plus a per-cubes resolver cache.
 * Extracted from LogicalPlanner so the planning phases can live in separate
 * single-responsibility modules without duplicating cube-usage analysis or
 * re-instantiating JoinPathResolver.
 */

import type { Cube, Filter, SemanticQuery } from '../types/index.js'
import type { KeysDeduplication, SimpleSource } from './types.js'
import { JoinPathResolver } from '../resolvers/join-path-resolver.js'

/** Joined rows consumed by a keys-deduplication plan after optimiser passes. */
export function deduplicationRowSource(source: KeysDeduplication): SimpleSource {
  if (source.measureSource.type === 'simpleSource') return source.measureSource
  if (source.keysSource.type === 'simpleSource') return source.keysSource
  throw new Error('keysDeduplication requires at least one simpleSource child for SQL physical conversion')
}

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

/** An OR across cubes can change which rows contribute to a subtotal for each joined row. */
export function splitsSubtotal(filter: Filter, owner?: string): boolean {
  if ('member' in filter) return false
  if (filter.or) {
    const cubes = new Set<string>()
    extractCubeNamesFromFilter(filter, cubes)
    return cubes.size > 1 && (owner === undefined || cubes.has(owner))
  }
  return filter.and?.some(child => splitsSubtotal(child, owner)) ?? false
}
