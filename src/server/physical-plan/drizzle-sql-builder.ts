/**
 * Drizzle SQL Clause Builder
 * Builds SQL clauses (SELECT/WHERE/GROUP/HAVING/ORDER/LIMIT) for physical plan execution.
 */

import {
  sql,
  and,
  or,
  count,
  SQL,
  type AnyColumn
} from 'drizzle-orm'

import type {
  SemanticQuery,
  FilterOperator,
  Filter,
  FilterCondition,
  Dimension,
  LogicalFilter,
  Cube,
  QueryContext,
  PhysicalQueryPlan,
  PreAggregationCTEInfo,
  ExistenceJoin
} from '../types/index.js'

import { resolveSqlExpression, resolveJunctionSecurity } from '../cube-utils.js'
import type { DatabaseAdapter } from '../adapters/base-adapter.js'
import { getFilterKey, getTimeDimensionFilterKey, flattenFilters } from '../filter-cache.js'
import { buildSemiJoinCondition, buildCubeSemiJoin, existenceKeyPairs, toKeyPairs } from './semi-join.js'
import { measureForFilter } from '../measure-classification.js'
import { refusal } from '../validation-diagnostic.js'
import { DateTimeBuilder } from '../builders/date-time-builder.js'
import { FilterBuilder } from '../builders/filter-builder.js'
import { GroupByBuilder } from '../builders/group-by-builder.js'
import { MeasureBuilder } from '../builders/measure-builder.js'
import type { ResolvedMeasures } from '../template-substitution.js'

export class DrizzleSqlBuilder {
  private dateTimeBuilder: DateTimeBuilder
  private filterBuilder: FilterBuilder
  private groupByBuilder: GroupByBuilder
  private measureBuilder: MeasureBuilder

  constructor(private databaseAdapter: DatabaseAdapter) {
    this.dateTimeBuilder = new DateTimeBuilder(databaseAdapter)
    this.filterBuilder = new FilterBuilder(databaseAdapter, this.dateTimeBuilder)
    this.groupByBuilder = new GroupByBuilder(this.dateTimeBuilder)
    this.measureBuilder = new MeasureBuilder(databaseAdapter)
  }

  /**
   * Build resolvedMeasures map for a set of measures
   * Delegates to MeasureBuilder
   */
  buildResolvedMeasures(
    measureNames: string[],
    cubeMap: Map<string, Cube>,
    context: QueryContext,
    customMeasureBuilder?: (measureName: string, measure: any, cube: Cube) => SQL
  ): ResolvedMeasures {
    return this.measureBuilder.buildResolvedMeasures(measureNames, cubeMap, context, customMeasureBuilder)
  }

  /**
   * Build dynamic selections for measures, dimensions, and time dimensions
   * Works for both single and multi-cube queries
   * Handles calculated measures with dependency resolution
   */
  buildSelections(
    cubes: Map<string, Cube> | Cube,
    query: SemanticQuery,
    context: QueryContext
  ): Record<string, SQL | AnyColumn> {
    const selections: Record<string, SQL | AnyColumn> = {}

    // Convert single cube to map for consistent handling
    const cubeMap = cubes instanceof Map ? cubes : new Map([[cubes.name, cubes]])

    // Add dimensions
    if (query.dimensions) {
      for (const dimensionName of query.dimensions) {
        const [cubeName, fieldName] = dimensionName.split('.')
        const cube = cubeMap.get(cubeName)
        if (cube && cube.dimensions && cube.dimensions[fieldName]) {
          const dimension = cube.dimensions[fieldName]
          const sqlExpr = resolveSqlExpression(dimension.sql, context)
          // Use explicit alias for dimension expressions so they can be referenced in ORDER BY
          selections[dimensionName] = sql`${sqlExpr}`.as(dimensionName) as unknown as SQL
        }
      }
    }

    // Add measures with aggregations using the centralized helper
    if (query.measures) {
      const resolvedMeasures = this.buildResolvedMeasures(
        query.measures,
        cubeMap,
        context
      )

      // Add user-requested measures to selections
      for (const measureName of query.measures) {
        const measureBuilder = resolvedMeasures.get(measureName)
        if (measureBuilder && typeof measureBuilder === 'function') {
          const measureExpr = measureBuilder()

          selections[measureName] = sql`${measureExpr}`.as(measureName) as unknown as SQL
        }
      }
    }

    // Add time dimensions with granularity
    if (query.timeDimensions) {
      for (const timeDim of query.timeDimensions) {
        const [cubeName, fieldName] = timeDim.dimension.split('.')
        const cube = cubeMap.get(cubeName)
        if (cube && cube.dimensions && cube.dimensions[fieldName]) {
          const dimension = cube.dimensions[fieldName]
          const timeExpr = this.buildTimeDimensionExpression(
            dimension.sql,
            timeDim.granularity,
            context
          )
          // Use explicit alias for time dimension expressions so they can be referenced in ORDER BY
          selections[timeDim.dimension] = sql`${timeExpr}`.as(timeDim.dimension) as unknown as SQL
        }
      }
    }

    // Default to COUNT(*) if no selections
    if (Object.keys(selections).length === 0) {
      selections.count = count()
    }

    return selections
  }

  /**
   * Build calculated measure expression by substituting {member} references
   * Delegates to MeasureBuilder
   */
  public buildCalculatedMeasure(
    measure: any,
    cube: Cube,
    allCubes: Map<string, Cube>,
    resolvedMeasures: ResolvedMeasures,
    context: QueryContext
  ): SQL {
    return this.measureBuilder.buildCalculatedMeasure(measure, cube, allCubes, resolvedMeasures, context)
  }

  /**
   * Build resolved measures map for a calculated measure from CTE columns
   * Delegates to MeasureBuilder
   */
  public buildCTECalculatedMeasure(
    measure: Parameters<MeasureBuilder['buildCTECalculatedMeasure']>[0],
    cube: Cube,
    cteInfo: Parameters<MeasureBuilder['buildCTECalculatedMeasure']>[2],
    allCubes: Map<string, Cube>,
    context: QueryContext
  ): SQL {
    return this.measureBuilder.buildCTECalculatedMeasure(measure, cube, cteInfo, allCubes, context)
  }

  /**
   * Build measure expression for HAVING clause, handling CTE references correctly
   * Delegates to MeasureBuilder
   */
  private buildHavingMeasureExpression(
    cubeName: string,
    fieldKey: string,
    measure: any,
    context: QueryContext,
    queryPlan?: PhysicalQueryPlan
  ): SQL {
    return this.measureBuilder.buildHavingMeasureExpression(cubeName, fieldKey, measure, context, queryPlan)
  }

  /**
   * Build one measure's aggregate expression by name, including calculated measures
   * Delegates to MeasureBuilder
   */
  buildMeasureByName(
    measureName: string,
    cubeMap: Map<string, Cube>,
    context: QueryContext
  ): SQL {
    return this.measureBuilder.buildMeasureByName(measureName, cubeMap, context)
  }

  /**
   * Build measure expression with aggregation and filters
   * Delegates to MeasureBuilder
   */
  buildMeasureExpression(
    measure: any,
    context: QueryContext,
    cube?: Cube
  ): SQL {
    return this.measureBuilder.buildMeasureExpression(measure, context, cube)
  }

  /**
   * Build time dimension expression with granularity using database adapter
   * Delegates to DateTimeBuilder
   */
  buildTimeDimensionExpression(
    dimensionSql: any,
    granularity: string | undefined,
    context: QueryContext
  ): SQL {
    return this.dateTimeBuilder.buildTimeDimensionExpression(dimensionSql, granularity, context)
  }

  /**
   * Build WHERE conditions from semantic query filters (dimensions only)
   * Works for both single and multi-cube queries
   * @param preBuiltFilters - Optional map of cube name to pre-built filter SQL for parameter deduplication
   */
  buildWhereConditions(
    cubes: Map<string, Cube> | Cube,
    query: SemanticQuery,
    context: QueryContext,
    queryPlan?: PhysicalQueryPlan,
    preBuiltFilters?: Map<string, SQL[]>
  ): SQL[] {
    const conditions: SQL[] = []

    // Convert single cube to map for consistent handling
    const cubeMap = cubes instanceof Map ? cubes : new Map([[cubes.name, cubes]])

    // Track which cubes have had their pre-built filters added
    const cubesWithPreBuiltFiltersAdded = new Set<string>()

    // Process regular filters (dimensions only for WHERE clause)
    if (query.filters && query.filters.length > 0) {
      for (const filter of query.filters) {
        this.appendWhereFilter(
          filter,
          cubeMap,
          context,
          queryPlan,
          preBuiltFilters,
          cubesWithPreBuiltFiltersAdded,
          conditions
        )
      }
    }

    // Process time dimension date range filters
    if (query.timeDimensions) {
      for (const timeDim of query.timeDimensions) {
        this.appendTimeDimensionWhere(timeDim, cubeMap, context, queryPlan, conditions)
      }
    }

    return conditions
  }

  /**
   * Append a single regular filter's WHERE condition, preferring pre-built
   * filter SQL (for parameter deduplication) and skipping CTE-handled cubes.
   */
  private appendWhereFilter(
    filter: Filter,
    cubeMap: Map<string, Cube>,
    context: QueryContext,
    queryPlan: PhysicalQueryPlan | undefined,
    preBuiltFilters: Map<string, SQL[]> | undefined,
    cubesWithPreBuiltFiltersAdded: Set<string>,
    conditions: SQL[]
  ): void {
    // Check if this filter's cube has pre-built filters we should use instead.
    // IMPORTANT: Only use pre-built filters if the filter's cube is in our
    // current cubeMap (prevents using Employees filters in a Productivity CTE).
    if (preBuiltFilters && 'member' in filter &&
        this.appendFilterBuiltElsewhere(filter, cubeMap, queryPlan, preBuiltFilters, cubesWithPreBuiltFiltersAdded, conditions)) {
      return
    }

    const condition = this.processFilter(filter, cubeMap, context, 'where', queryPlan)
    if (condition) {
      conditions.push(condition)
    }
  }

  /**
   * Append the condition of a filter whose cube's conditions are built elsewhere:
   * inside its pre-aggregation CTE, or as pre-built filter SQL.
   *
   * @returns Whether the filter needs no condition of its own.
   */
  private appendFilterBuiltElsewhere(
    filter: FilterCondition,
    cubeMap: Map<string, Cube>,
    queryPlan: PhysicalQueryPlan | undefined,
    preBuiltFilters: Map<string, SQL[]>,
    cubesWithPreBuiltFiltersAdded: Set<string>,
    conditions: SQL[]
  ): boolean {
    const [cubeName] = (filter.member as string).split('.')

    // Skip filters for cubes in a pre-aggregation CTE — the filter is applied
    // inside the CTE and the original table isn't in the outer FROM clause.
    if (this.cubeIsInCTE(cubeName, queryPlan)) {
      const tested = cubeMap.has(cubeName) ? this.buildTest(filter, queryPlan) : null
      if (tested) conditions.push(tested)
      return true
    }

    const cubeIsInContext = cubeMap.has(cubeName)
    if (cubeIsInContext && preBuiltFilters.has(cubeName) && !cubesWithPreBuiltFiltersAdded.has(cubeName)) {
      // Use the pre-built filter SQL instead of building fresh. This
      // deduplicates parameters between CTE subquery and main query.
      conditions.push(...preBuiltFilters.get(cubeName)!)
      cubesWithPreBuiltFiltersAdded.add(cubeName)
      return true
    }
    // Skip - already added pre-built filters for this cube
    return cubesWithPreBuiltFiltersAdded.has(cubeName)
  }

  /** Append a time dimension's date-range WHERE condition (cached when possible). */
  private appendTimeDimensionWhere(
    timeDim: NonNullable<SemanticQuery['timeDimensions']>[number],
    cubeMap: Map<string, Cube>,
    context: QueryContext,
    queryPlan: PhysicalQueryPlan | undefined,
    conditions: SQL[]
  ): void {
    const [cubeName, fieldName] = timeDim.dimension.split('.')
    const cube = cubeMap.get(cubeName)
    if (!cube || !cube.dimensions[fieldName] || !timeDim.dateRange) {
      return
    }

    // Skip cubes in a pre-aggregation CTE — handled within the CTE itself
    if (this.cubeIsInCTE(cubeName, queryPlan)) {
      return
    }

    // Try to use cached time dimension filter for parameter deduplication
    if (context.filterCache) {
      const key = getTimeDimensionFilterKey(timeDim.dimension, timeDim.dateRange)
      const cached = context.filterCache.get(key)
      if (cached) {
        conditions.push(cached)
        return
      }
    }

    const dimension = cube.dimensions[fieldName]
    // Use isolated SQL for time dimension date range filtering because
    // normalizeDate() returns ISO strings, not Date objects
    const fieldExpr = resolveSqlExpression(dimension.sql, context)
    const dateCondition = this.buildDateRangeCondition(fieldExpr, timeDim.dateRange)
    if (dateCondition) {
      conditions.push(dateCondition)
    }
  }

  /** Whether a cube is materialized in a pre-aggregation CTE of the plan. */
  private cubeIsInCTE(cubeName: string, queryPlan?: PhysicalQueryPlan): boolean {
    return Boolean(
      queryPlan?.preAggregationCTEs?.some((cte: any) => cte.cube.name === cubeName)
    )
  }

  /**
   * Build HAVING conditions from semantic query filters (measures only)
   * Works for both single and multi-cube queries
   */
  buildHavingConditions(
    cubes: Map<string, Cube> | Cube, 
    query: SemanticQuery, 
    context: QueryContext,
    queryPlan?: PhysicalQueryPlan
  ): SQL[] {
    const conditions: SQL[] = []
    
    // Convert single cube to map for consistent handling
    const cubeMap = cubes instanceof Map ? cubes : new Map([[cubes.name, cubes]])
    
    // Process regular filters (measures only for HAVING clause)
    if (query.filters && query.filters.length > 0) {
      for (const filter of query.filters) {
        const condition = this.processFilter(filter, cubeMap, context, 'having', queryPlan)
        if (condition) {
          conditions.push(condition)
        }
      }
    }    
    
    return conditions
  }

  /**
   * Process a single filter (basic or logical)
   * @param filterType - 'where' for dimension filters, 'having' for measure filters
   */
  private processFilter(
    filter: Filter,
    cubes: Map<string, Cube>,
    context: QueryContext,
    filterType: 'where' | 'having',
    queryPlan?: PhysicalQueryPlan
  ): SQL | null {
    // Handle logical filters (AND/OR)
    // NOTE: We do NOT cache logical filters because they can contain mixed cube references.
    // When some cubes are in CTEs, the cached version would reference wrong table contexts.
    // Individual simple filters within logical filters are still cached for deduplication.
    if ('and' in filter || 'or' in filter) {
      const logicalFilter = filter as LogicalFilter
      const each = (filters: Filter[], combine: typeof and): SQL | null => {
        const conditions = filters
          .map(f => this.processFilter(f, cubes, context, filterType, queryPlan))
          .filter((condition): condition is SQL => condition !== null)
        return conditions.length > 0 ? combine(...conditions) as SQL : null
      }

      if (logicalFilter.and) return each(logicalFilter.and, and)

      if (logicalFilter.or) {
        const acrossCubes = filterType === 'where' ? this.orAcrossPreAggregation(logicalFilter, cubes, context, queryPlan) : undefined
        return acrossCubes !== undefined ? acrossCubes : each(logicalFilter.or, or)
      }
    }

    // Handle simple filter condition
    const filterCondition = filter as FilterCondition
    const [cubeName, fieldKey] = filterCondition.member.split('.')
    const cube = cubes.get(cubeName)
    if (!cube) return null

    // Find the field in dimensions or measures
    const dimension = cube.dimensions[fieldKey]
    const measure = measureForFilter(cube, fieldKey)
    const field = dimension || measure
    if (!field) return null

    // Apply filter based on type and what we're looking for
    if (filterType === 'where' && dimension) {
      return this.processWhereDimensionFilter(
        filterCondition, dimension, cubeName, context, queryPlan
      )
    } else if (filterType === 'where' && measure) {
      // NEVER apply measure filters in WHERE clause - they should only be in HAVING
      // This prevents incorrect behavior where measure filters are applied before aggregation
      return null
    } else if (filterType === 'having' && measure) {
      // HAVING clause: use aggregated measure expression.
      // HAVING filters are NOT cached because they use aggregated expressions
      // which may differ depending on the query context (CTE vs main query).
      const measureExpr = this.buildHavingMeasureExpression(cubeName, fieldKey, measure, context, queryPlan)
      return this.buildFilterCondition(
        measureExpr,
        filterCondition.operator,
        filterCondition.values,
        field,
        filterCondition.dateRange
      )
    }

    // Skip if this filter doesn't match the type we're processing
    return null
  }

  /**
   * An or over several cubes where one is pre-aggregated. A pre-aggregation has
   * one cube's records, so the joined rows test the group. Null when a cube is out
   * of scope here, and undefined when each branch applies on its own.
   */
  private orAcrossPreAggregation(
    filter: LogicalFilter,
    cubes: Map<string, Cube>,
    context: QueryContext,
    queryPlan?: PhysicalQueryPlan
  ): SQL | null | undefined {
    const cubeNames = [...new Set(flattenFilters([filter]).map(({ member }) => member.split('.')[0]))]
    if (cubeNames.length < 2) return undefined
    if (cubeNames.some(name => !cubes.has(name))) return null
    return cubeNames.some(name => this.cubeIsInCTE(name, queryPlan))
      ? this.buildTestedFilter(filter, cubes, context, queryPlan)
      : undefined
  }

  /**
   * Build a filter on the joined rows that reads pre-aggregated cubes too. A
   * pre-aggregation keeps the outcome of each condition as a column (see
   * PreAggregationCTEInfo.tests).
   */
  private buildTestedFilter(
    filter: Filter,
    cubes: Map<string, Cube>,
    context: QueryContext,
    queryPlan?: PhysicalQueryPlan
  ): SQL | null {
    if ('and' in filter || 'or' in filter) {
      const { and: all, or: any } = filter as LogicalFilter
      const conditions = (all ?? any ?? [])
        .map(each => this.buildTestedFilter(each, cubes, context, queryPlan))
        .filter((condition): condition is SQL => condition !== null)
      return conditions.length > 0 ? (all ? and(...conditions) : or(...conditions)) as SQL : null
    }

    const leaf = filter as FilterCondition
    const [cubeName] = leaf.member.split('.')
    const cte = queryPlan?.preAggregationCTEs?.find(({ cube }) => cube.name === cubeName)
    if (!cte) return this.processFilter(leaf, cubes, context, 'where', queryPlan)
    if (!cte.tests) {
      throw refusal({
        key: 'server.errors.crossCubeOrFilterUnsupported',
        params: { member: leaf.member, operator: leaf.operator }
      })
    }
    return buildTest(cte, leaf)
  }

  /** A filter on a pre-aggregated cube that the joined rows apply, see PreAggregationCTEInfo.filtersOutside. */
  private buildTest(filter: FilterCondition, queryPlan?: PhysicalQueryPlan): SQL | null {
    const cte = queryPlan?.preAggregationCTEs?.find(({ cube }) => cube.name === filter.member.split('.')[0])
    return cte?.filtersOutside ? buildTest(cte, filter) : null
  }

  /**
   * Build the condition that tests an existence join: a semi-join on the rows
   * that the join reaches, nested once per onward join, so one joined row
   * meets every filter.
   *
   * @param join - Join to a cube used only for filtering
   * @param context - Query context
   * @returns The condition for the WHERE, or null when its filters build no SQL and no join on its path is an inner join
   */
  buildExistenceCondition(join: ExistenceJoin, context: QueryContext): SQL | null {
    const cubes = new Map([[join.cube.name, join.cube]])
    const filters = join.filters.flatMap(filter => this.buildWhereConditions(cubes, { filters: [filter] }, context))
    const onward = join.joins.flatMap(next => this.buildExistenceCondition(next, context) ?? [])
    if (filters.length === 0 && onward.length === 0 && join.joinType !== 'inner') {
      return null
    }
    return this.buildRelatedRowCondition(join, context, [...filters, ...onward])
  }

  private buildRelatedRowCondition(
    join: ExistenceJoin,
    context: QueryContext,
    conditions: SQL[]
  ): SQL {
    const { joinDef } = join
    const keyOptions = { inDeclaredOrder: true }
    const pairs = existenceKeyPairs(join)
    if (joinDef.relationship !== 'belongsToMany' || !joinDef.through) {
      return buildCubeSemiJoin(context, join.cube, pairs, conditions, keyOptions)
    }

    const { table, targetKey, securitySql } = joinDef.through
    return buildSemiJoinCondition(context, { from: table }, pairs, [
      ...(securitySql ? resolveJunctionSecurity(securitySql, context) : []),
      buildCubeSemiJoin(context, join.cube, toKeyPairs(targetKey), conditions, keyOptions)
    ], keyOptions)
  }

  /** Build a WHERE condition for a dimension filter, honouring CTE skips and the filter cache. */
  private processWhereDimensionFilter(
    filter: FilterCondition,
    dimension: Dimension,
    cubeName: string,
    context: QueryContext,
    queryPlan?: PhysicalQueryPlan
  ): SQL | null {
    // Skip filters for cubes in a pre-aggregation CTE — applied within the CTE.
    // This check MUST come before the cache check, because cached filters would
    // reference the wrong table context (CTE table vs main query table).
    if (this.cubeIsInCTE(cubeName, queryPlan)) {
      return this.buildTest(filter, queryPlan)
    }

    // Try to use cached filter SQL for parameter deduplication (non-CTE cubes only)
    if (context.filterCache) {
      const key = getFilterKey(filter)
      const cached = context.filterCache.get(key)
      if (cached) {
        return cached
      }
    }
    return this.buildDimensionFilter(dimension, context, filter)
  }

  buildDimensionFilter(dimension: Dimension, context: QueryContext, filter: FilterCondition): SQL | null {
    return this.filterBuilder.buildDimensionFilter(dimension, context, filter)
  }

  /**
   * Build filter condition using Drizzle operators
   * Delegates to FilterBuilder
   */
  private buildFilterCondition(
    fieldExpr: AnyColumn | SQL,
    operator: FilterOperator,
    values: any[],
    field?: any,
    dateRange?: string | string[]
  ): SQL | null {
    return this.filterBuilder.buildFilterCondition(fieldExpr, operator, values, field, dateRange)
  }

  /**
   * Build date range condition for time dimensions
   * Delegates to DateTimeBuilder
   */
  buildDateRangeCondition(
    fieldExpr: AnyColumn | SQL,
    dateRange: string | string[]
  ): SQL | null {
    return this.dateTimeBuilder.buildDateRangeCondition(fieldExpr, dateRange)
  }

  /**
   * Build GROUP BY fields from dimensions and time dimensions
   * Delegates to GroupByBuilder
   */
  buildGroupByFields(
    cubes: Map<string, Cube> | Cube,
    query: SemanticQuery,
    context: QueryContext,
    queryPlan?: any
  ): (SQL | AnyColumn)[] {
    return this.groupByBuilder.buildGroupByFields(cubes, query, context, queryPlan)
  }

  /**
   * Build ORDER BY clause with automatic time dimension sorting. The adapter writes each
   * key, so empty values sort as the smallest value on every database.
   */
  buildOrderBy(query: SemanticQuery, selectedFields?: string[], orderExpressions?: ReadonlyMap<string, SQL>): SQL[] {
    const orderClauses: SQL[] = []
    
    // Get all selected fields (measures + dimensions + timeDimensions)
    const allSelectedFields = selectedFields || [
      ...(query.measures || []),
      ...(query.dimensions || []),
      ...(query.timeDimensions?.map(td => td.dimension) || [])
    ]
    
    // First, add explicit ordering from query.order
    if (query.order && Object.keys(query.order).length > 0) {
      for (const [field, direction] of Object.entries(query.order)) {
        // Validate that the field exists in the selected fields
        if (!allSelectedFields.includes(field)) {
          throw new Error(`Cannot order by '${field}': field is not selected in the query`)
        }
        
        const expression = orderExpressions?.get(field) ?? sql`${sql.identifier(field)}`
        orderClauses.push(this.databaseAdapter.buildSortKey({ field: expression, direction: direction === 'desc' ? 'desc' : 'asc' }))
      }
    }
    
    // Then, automatically add time dimension sorting for any time dimensions not explicitly ordered
    if (query.timeDimensions && query.timeDimensions.length > 0) {
      const explicitlyOrderedFields = new Set(Object.keys(query.order || {}))
      
      // Sort time dimensions by their dimension name to ensure consistent ordering
      const sortedTimeDimensions = [...query.timeDimensions].sort((a, b) => 
        a.dimension.localeCompare(b.dimension)
      )
      
      for (const timeDim of sortedTimeDimensions) {
        if (!explicitlyOrderedFields.has(timeDim.dimension)) {
          // Automatically sort time dimensions in ascending order (earliest to latest)
          orderClauses.push(this.databaseAdapter.buildSortKey({ field: sql`${sql.identifier(timeDim.dimension)}`, direction: 'asc' }))
        }
      }
    }
    
    return orderClauses
  }

  /**
   * Collect numeric field names (measures + numeric dimensions) for type conversion
   * Works for both single and multi-cube queries
   */
  collectNumericFields(cubes: Map<string, Cube> | Cube, query: SemanticQuery): string[] {
    const numericFields: string[] = []
    
    // Convert single cube to map for consistent handling
    const cubeMap = cubes instanceof Map ? cubes : new Map([[cubes.name, cubes]])
    
    // Add all measure fields (they are always numeric)
    if (query.measures) {
      numericFields.push(...query.measures)
    }
    
    // Add numeric dimension fields
    if (query.dimensions) {
      for (const dimensionName of query.dimensions) {
        const [cubeName, fieldName] = dimensionName.split('.')
        const cube = cubeMap.get(cubeName)
        if (cube) {
          const dimension = cube.dimensions[fieldName]
          if (dimension && dimension.type === 'number') {
            // Use the full name (with prefix) as it appears in the result
            numericFields.push(dimensionName)
          }
        }
      }
    }
    
    return numericFields
  }

  /**
   * Apply LIMIT and OFFSET to a query with validation
   * If offset is provided without limit, add a reasonable default limit
   */
  applyLimitAndOffset<T>(query: T, semanticQuery: SemanticQuery): T {
    // If offset is provided without limit, add a reasonable default limit
    let effectiveLimit = semanticQuery.limit
    if (semanticQuery.offset !== undefined && semanticQuery.offset > 0 && effectiveLimit === undefined) {
      effectiveLimit = 50 // Default limit when offset is used
    }
    
    let result = query
    
    if (effectiveLimit !== undefined) {
      if (effectiveLimit < 0) {
        throw new Error('Limit must be non-negative')
      }

      const limitQuery = result as { limit: (n: number) => typeof result }
      result = limitQuery.limit(effectiveLimit)
    }

    if (semanticQuery.offset !== undefined) {
      if (semanticQuery.offset < 0) {
        throw new Error('Offset must be non-negative')
      }

      const offsetQuery = result as { offset: (n: number) => typeof result }
      result = offsetQuery.offset(semanticQuery.offset)
    }

    return result
  }

  /**
   * Public wrapper for buildFilterCondition - used by executor for cache preloading
   * This allows pre-building filter SQL before query construction
   */
  buildFilterConditionPublic(
    fieldExpr: AnyColumn | SQL,
    operator: FilterOperator,
    values: any[],
    field?: any,
    dateRange?: string | string[]
  ): SQL | null {
    return this.buildFilterCondition(fieldExpr, operator, values, field, dateRange)
  }

  /**
   * Build a logical filter (AND/OR) - used by executor for cache preloading
   * This handles nested filter structures and builds combined SQL
   * Delegates to FilterBuilder
   */
  buildLogicalFilter(
    filter: Filter,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): SQL | null {
    return this.filterBuilder.buildLogicalFilter(filter, cubes, context)
  }
}

/** A condition on a pre-aggregated cube's records, read from the column that has its outcome. */
function buildTest({ cteAlias, tests }: PreAggregationCTEInfo, filter: FilterCondition): SQL | null {
  const test = tests?.find(({ filterKey }) => filterKey === getFilterKey(filter))
  if (!test) return null
  const outcome = sql`${sql.identifier(cteAlias)}.${sql.identifier(test.name)}`
  if (test.whenMissing === false) return sql`${outcome} = 1`
  return sql`(${outcome} = 1 or (${outcome} is null${test.whenMissing === true ? sql`` : sql` and ${test.whenMissing}`}))`
}
