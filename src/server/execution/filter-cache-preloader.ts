/**
 * FilterCachePreloader — pre-builds filter SQL and stores it in the per-query
 * FilterCacheManager so the same filter values are shared (deduplicated) across
 * CTEs and the main query rather than emitted as separate parameters.
 *
 * Extracted from QueryExecutor. Depends on DrizzleSqlBuilder for filter SQL.
 */

import type { Cube, SemanticQuery, QueryContext } from '../types/index.js'
import { FilterCacheManager, getFilterKey, getTimeDimensionFilterKey, flattenFilters } from '../filter-cache.js'
import type { DrizzleSqlBuilder } from '../physical-plan/drizzle-sql-builder.js'

export class FilterCachePreloader {
  constructor(private readonly queryBuilder: DrizzleSqlBuilder) {}

  /**
   * Pre-build filter SQL and store in cache for reuse across CTEs and main query
   * This enables parameter deduplication - the same filter values are shared
   * rather than appearing as separate parameters in different parts of the query
   */
  preload(
    query: SemanticQuery,
    filterCache: FilterCacheManager,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): void {
    // Groups can span cubes with different CTE contexts. Cache only their leaves.
    for (const filter of flattenFilters(query.filters ?? [])) {
      const key = getFilterKey(filter)
      if (filterCache.has(key)) continue

      // Array operators need the column metadata for parameter encoding.
      if (['arrayContains', 'arrayOverlaps', 'arrayContained'].includes(filter.operator)) continue

      const [condition] = this.queryBuilder.buildWhereConditions(cubes, { filters: [filter] }, context)
      if (condition) filterCache.set(key, condition)
    }

    for (const timeDim of query.timeDimensions ?? []) {
      if (!timeDim.dateRange) continue
      const key = getTimeDimensionFilterKey(timeDim.dimension, timeDim.dateRange)
      if (filterCache.has(key)) continue

      const [condition] = this.queryBuilder.buildWhereConditions(cubes, { timeDimensions: [timeDim] }, context)
      if (condition) filterCache.set(key, condition)
    }
  }
}
