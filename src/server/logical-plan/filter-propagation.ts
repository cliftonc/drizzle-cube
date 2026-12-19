/**
 * FilterPropagation — determines which filters from related cubes must
 * propagate into a pre-aggregation CTE.
 *
 * When cube A has filters and a hasMany relationship to CTE cube B, A's filters
 * must propagate into B's CTE (via a subquery) so the aggregation is computed
 * over the correct, filtered row set. Extracted from LogicalPlanner.
 */

import type {
  Cube,
  CubeJoin,
  SemanticQuery,
  PropagatingFilter,
  Filter,
  QueryContext
} from '../types/index.js'
import { hasOwnComparison } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import { canPassWithoutRecord } from './existence-joins.js'
import type { PlannedJoin } from './types.js'

export class FilterPropagation {
  /**
   * Find filters of other cubes that a CTE can apply to its own records, so it reads fewer.
   * The joined rows apply every filter too, so a filter may only leave out records that
   * those rows leave out: it follows a join that the query uses, and a record without a
   * link keeps its place when the filter can pass without one.
   *
   * Example: Employees.createdAt filter should propagate to Productivity CTE
   * via: employee_id IN (SELECT id FROM employees WHERE created_at >= $date)
   *
   * @param query - Query to plan
   * @param cteCube - Cube that the CTE totals
   * @param cubes - Registered cubes
   * @param joins - The query's planned joins
   * @param context - Request context, for dimensions that are functions of it
   */
  findPropagatingFilters(
    query: SemanticQuery,
    cteCube: Cube,
    cubes: Map<string, Cube>,
    joins: PlannedJoin[],
    context: QueryContext
  ): PropagatingFilter[] {
    const result: PropagatingFilter[] = []
    for (const filterCubeName of this.collectFilterCubeNames(query)) {
      const filterCube = cubes.get(filterCubeName)
      if (!filterCube) continue

      const intoCTE = joins.find(({ sourceCubeName, target, relationship }) =>
        relationship === 'hasMany' && sourceCubeName === filterCubeName && target.name === cteCube.name)
      const fromCTE = joins.find(({ sourceCubeName, target, relationship }) =>
        relationship === 'belongsTo' && sourceCubeName === cteCube.name && target.name === filterCubeName)
      const join = intoCTE ?? fromCTE
      if (!join || hasOwnComparison(join.joinDef.on)) continue

      const propagating = this.buildPropagatingFilter(query, filterCube, join.joinDef, join === intoCTE ? join.reversed : !join.reversed)
      const keepsUnlinked = join === fromCTE && join.joinType !== 'inner'
      if (propagating && !(keepsUnlinked && canPassWithoutRecord(filterCube, propagating.filters, context))) {
        result.push(propagating)
      }
    }
    return result
  }

  /**
   * Collect cube names referenced by filters and by time-dimension date ranges.
   */
  private collectFilterCubeNames(query: SemanticQuery): Set<string> {
    const filterCubeNames = new Set<string>()
    if (query.filters) {
      this.extractFilterCubeNamesToSet(query.filters, filterCubeNames)
    }

    // Time dimension filters may carry date ranges that act as filters
    if (query.timeDimensions) {
      for (const timeDim of query.timeDimensions) {
        if (timeDim.dateRange) {
          const [cubeName] = timeDim.dimension.split('.')
          if (cubeName) {
            filterCubeNames.add(cubeName)
          }
        }
      }
    }

    return filterCubeNames
  }

  /**
   * Build a single PropagatingFilter for a filterCube → cteCube hasMany edge,
   * or null when the cube contributes no filters / the join has no keys.
   * `reversed` means that the CTE cube declares the join.
   */
  private buildPropagatingFilter(
    query: SemanticQuery,
    filterCube: Cube,
    joinDef: CubeJoin,
    reversed: boolean
  ): PropagatingFilter | null {
    // Extract the filters (and time-dimension date ranges) for this cube
    const filtersForCube = this.extractFiltersForCube(query.filters ?? [], filterCube.name)
    const timeFilters = this.extractTimeDimensionFiltersForCube(query, filterCube.name)
    // A filter on a total leaves out groups, not records
    const onRecords = flattenFilters(filtersForCube).some(({ member }) => Boolean(filterCube.dimensions[member.split('.')[1]]))
    const allFilters = [...(onRecords ? filtersForCube : []), ...timeFilters]

    if (allFilters.length === 0 || joinDef.on.length === 0) {
      return null
    }

    return {
      sourceCube: filterCube,
      filters: allFilters,
      // Map all join keys for composite key support
      // source = filterCube PK (e.g., employees.id)
      // target = cteCube FK (e.g., productivity.employeeId)
      joinConditions: joinDef.on.map(key => reversed
        ? { source: key.target, target: key.source }
        : { source: key.source, target: key.target })
    }
  }

  /**
   * Extract cube names from filters into a Set (helper for findPropagatingFilters)
   */
  extractFilterCubeNamesToSet(filters: Filter[], cubesSet: Set<string>): void {
    for (const filter of filters) {
      // Handle logical filters (AND/OR)
      if ('and' in filter || 'or' in filter) {
        const logicalFilters = (filter as any).and || (filter as any).or || []
        this.extractFilterCubeNamesToSet(logicalFilters, cubesSet)
        continue
      }

      // Handle simple filter condition
      if ('member' in filter) {
        const [cubeName] = (filter as any).member.split('.')
        if (cubeName) {
          cubesSet.add(cubeName)
        }
      }
    }
  }

  /**
   * Extract filters for a specific cube from the filter array
   *
   * Logic for preserving filter semantics:
   * - AND: Safe to extract only matching branches (AND of fewer conditions is more permissive)
   * - OR: Must include ALL branches or skip entirely (partial OR changes semantics)
   *       If any branch belongs to another cube, skip the entire OR to be safe
   *       since we can't evaluate the other cube's conditions
   */
  extractFiltersForCube(filters: Filter[], targetCubeName: string): Filter[] {
    const result: Filter[] = []

    for (const filter of filters) {
      // Handle AND filters - safe to extract only matching branches
      if ('and' in filter) {
        const subFilters = this.extractFiltersForCube((filter as any).and || [], targetCubeName)
        if (subFilters.length > 0) {
          result.push({ and: subFilters })
        }
        continue
      }

      // Handle OR filters - must check if ALL branches belong to target cube
      // If any branch belongs to another cube, skip the entire OR
      if ('or' in filter) {
        const orFilters = (filter as any).or || []

        // Check if all simple filters in this OR belong to target cube
        // If any belong to other cubes, skip this OR entirely
        const allBelongToTarget = this.allFiltersFromCube(orFilters, targetCubeName)

        if (allBelongToTarget) {
          // All branches belong to target cube, safe to include
          const subFilters = this.extractFiltersForCube(orFilters, targetCubeName)
          if (subFilters.length > 0) {
            result.push({ or: subFilters })
          }
        }
        // If not all belong to target, skip this OR filter entirely
        // This is the safe choice for CTE propagation - we can't evaluate
        // conditions from other cubes, so we shouldn't filter rows based on
        // partial OR conditions
        continue
      }

      // Handle simple filter condition
      if ('member' in filter) {
        const [cubeName] = (filter as any).member.split('.')
        if (cubeName === targetCubeName) {
          result.push(filter)
        }
      }
    }

    return result
  }

  /**
   * Check if all simple filters in a filter array belong to the specified cube
   * Recursively checks nested AND/OR filters
   */
  allFiltersFromCube(filters: Filter[], targetCubeName: string): boolean {
    for (const filter of filters) {
      if ('and' in filter) {
        if (!this.allFiltersFromCube((filter as any).and || [], targetCubeName)) {
          return false
        }
        continue
      }
      if ('or' in filter) {
        if (!this.allFiltersFromCube((filter as any).or || [], targetCubeName)) {
          return false
        }
        continue
      }
      if ('member' in filter) {
        const [cubeName] = (filter as any).member.split('.')
        if (cubeName !== targetCubeName) {
          return false
        }
      }
    }
    return true
  }

  /**
   * Extract time dimension date range filters as regular filters for a specific cube
   */
  extractTimeDimensionFiltersForCube(query: SemanticQuery, targetCubeName: string): Filter[] {
    const result: Filter[] = []

    if (!query.timeDimensions) return result

    for (const timeDim of query.timeDimensions) {
      const [cubeName] = timeDim.dimension.split('.')
      if (cubeName === targetCubeName && timeDim.dateRange) {
        // Convert time dimension dateRange to an inDateRange filter
        result.push({
          member: timeDim.dimension,
          operator: 'inDateRange',
          values: Array.isArray(timeDim.dateRange) ? timeDim.dateRange : [timeDim.dateRange]
        })
      }
    }

    return result
  }
}
