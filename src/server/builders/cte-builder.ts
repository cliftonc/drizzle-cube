/**
 * CTE (Common Table Expression) Builder
 * Handles pre-aggregation CTE generation for hasMany relationships
 * Extracted from QueryExecutor for single-responsibility
 */

import {
  and,
  type AnyColumn,
  eq,
  sql,
  SQL
} from 'drizzle-orm'

import type {
  SemanticQuery,
  QueryContext,
  PhysicalQueryPlan,
  PropagatingFilter
} from '../types/index.js'

import { resolveSqlExpression, resolveCubeBase } from '../cube-utils.js'
import type { DrizzleSqlBuilder } from '../physical-plan/drizzle-sql-builder.js'
import { applyBaseJoins, buildSemiJoinCondition } from '../physical-plan/semi-join.js'

/**
 * CTE information type extracted from runtime physical plan context
 */
export type CTEInfo = NonNullable<PhysicalQueryPlan['preAggregationCTEs']>[0]

export interface TimeJoin {
  source: CTEInfo
  target: CTEInfo
  timeColumn: string
  key: CTEInfo['joinKeys'][number]
  canSplit: boolean
}

/**
 * CTEBuilder handles the construction of Common Table Expressions
 * for pre-aggregation in hasMany relationship queries.
 *
 * This enables efficient aggregation of "many" side data before joining,
 * preventing the Cartesian product explosion that would occur with direct JOINs.
 */
export class CTEBuilder {
  constructor(private queryBuilder: DrizzleSqlBuilder) {}

  /**
   * Build pre-aggregation CTE for hasMany relationships
   *
   * Creates a CTE that:
   * 1. Selects join keys and aggregated measures
   * 2. Applies security context filtering
   * 3. Groups by join keys and requested dimensions
   * 4. Handles propagating filters from related cubes
   * 5. Handles multi-hop join paths by absorbing intermediate tables (fan-out prevention)
   */
  buildPreAggregationCTE(
    cteInfo: CTEInfo,
    query: SemanticQuery,
    context: QueryContext,
    queryPlan: PhysicalQueryPlan,
    preBuiltFilterMap?: Map<string, SQL[]>,
    timeJoins: readonly TimeJoin[] = this.findTimeJoins(queryPlan)
  ): any {
    const cube = cteInfo.cube
    const cubeBase = resolveCubeBase(cube, context) // Gets security filtering!

    // Build selections for CTE - include join keys, measures, and requested dimensions
    cteInfo.timeBucketAliases = new Map()
    // Keep projection-only keys out of downstream join routing and measure selection.
    const extraKeys = timeJoins.filter(join => join.source.cteAlias === cteInfo.cteAlias).map(({ target, key, timeColumn }) => ({
      targetCubeName: target.cube.name,
      joinKeys: [{ ...key, sourceColumn: timeColumn }]
    }))
    const projection = { ...cteInfo, downstreamJoinKeys: [...(cteInfo.downstreamJoinKeys ?? []), ...extraKeys] }
    const cteSelections = this.buildCTESelections(projection, cube, query, context)

    // Ensure we have at least one selection
    if (Object.keys(cteSelections).length === 0) {
      return null
    }

    // Build CTE query with security context applied
    let cteQuery = context.db
      .select(cteSelections)
      .from(cubeBase.from)

    // Apply the cube's intra-cube table-level joins
    // (BaseQueryDefinition.joins) so columns from joined tables are in
    // scope for the CTE's selections, intermediate join chain, and WHERE
    // clause. Must run BEFORE the intermediate-cube join chain below.
    cteQuery = applyBaseJoins(cteQuery, cubeBase)

    // If there are intermediate joins (multi-hop fan-out prevention),
    // add JOINs to the intermediate tables inside the CTE
    cteQuery = this.applyIntermediateJoins(cteQuery, cteInfo, context)

    // Combine security context, regular WHERE conditions, and time dimension filters
    const allCteConditions = this.buildCTEWhereConditions(
      cteInfo, cube, query, context, queryPlan, preBuiltFilterMap, cubeBase
    )

    if (allCteConditions.length > 0) {
      const combinedWhere = allCteConditions.length === 1
        ? allCteConditions[0]
        : and(...allCteConditions)
      cteQuery = cteQuery.where(combinedWhere)
    }

    // All CTEs now use GROUP BY for pre-aggregation
    const groupByFields = this.buildCTEGroupByFields(projection, cube, query, context)

    if (groupByFields.length > 0) {
      cteQuery = cteQuery.groupBy(...groupByFields)
    }

    return context.db.$with(cteInfo.cteAlias).as(cteQuery)
  }

  findTimeJoins(plan: PhysicalQueryPlan): TimeJoin[] {
    const ctes = plan.preAggregationCTEs ?? []
    if (ctes.length < 2) return []

    const joins: TimeJoin[] = []
    for (const target of ctes) {
      for (const key of target.joinKeys) {
        if (!key.sourceColumnObj) continue
        const source = this.findCTEJoinSource(key.sourceColumnObj, target, plan)
        if (source?.type !== 'time') continue
        const canSplit = !this.joinKeyDeterminesTime(source.cte, key.sourceColumnObj)
        if (canSplit && source.cte.cteReason !== 'fanOutPrevention') continue
        joins.push({ source: source.cte, target, key, timeColumn: source.name, canSplit })
      }
    }
    return joins
  }

  private joinKeyDeterminesTime(cte: CTEInfo, column: AnyColumn): boolean {
    if (cte.joinKeys.some(key => key.targetColumnObj === column)) return true
    if (cte.joinKeys.some(({ targetColumnObj: key }) =>
      key && key.table === column.table && (key.primary || key.isUnique)
    )) return true

    const primaryKey = Object.values(cte.cube.dimensions ?? {}).filter(d => d.primaryKey)
    return primaryKey.length > 0 && primaryKey.every(d =>
      cte.joinKeys.some(key => key.targetColumnObj && key.targetColumnObj === d.sql)
    )
  }

  /**
   * Build the SELECT map for a pre-aggregation CTE: join keys, downstream join
   * keys, aggregated measures, and requested dimensions / time dimensions from
   * this cube.
   */
  private buildCTESelections(
    cteInfo: CTEInfo,
    cube: CTEInfo['cube'],
    query: SemanticQuery,
    context: QueryContext
  ): Record<string, any> {
    const cteSelections: Record<string, any> = {}

    this.addJoinKeySelections(cteSelections, cteInfo, cube)
    this.addDownstreamKeySelections(cteSelections, cteInfo)
    const joinKeyAliases = new Set(Object.keys(cteSelections))
    this.addMeasureSelections(cteSelections, cteInfo, cube, context)
    this.addDimensionSelections(cteSelections, cteInfo, query, context, joinKeyAliases)

    return cteSelections
  }

  /** Add join-key columns to the CTE SELECT. */
  private addJoinKeySelections(
    cteSelections: Record<string, any>,
    cteInfo: CTEInfo,
    cube: CTEInfo['cube']
  ): void {
    for (const joinKey of cteInfo.joinKeys) {
      if (!joinKey.targetColumnObj) continue
      // Outer joins reference the plan's key name even when Drizzle applies a casing convention.
      cteSelections[joinKey.targetColumn] = sql`${joinKey.targetColumnObj}`.as(joinKey.targetColumn)

      // Also add an aliased version if there's a matching dimension with a different name
      // This allows the main query to reference it by dimension name
      for (const [dimName, dimension] of Object.entries(cube.dimensions || {}) as Array<[string, any]>) {
        if (dimension.sql === joinKey.targetColumnObj && dimName !== joinKey.targetColumn) {
          cteSelections[dimName] = sql`${joinKey.targetColumnObj}`.as(dimName)
        }
      }
    }
  }

  /** Add downstream join-key columns so downstream cubes can be joined through this CTE. */
  private addDownstreamKeySelections(
    cteSelections: Record<string, any>,
    cteInfo: CTEInfo
  ): void {
    if (!cteInfo.downstreamJoinKeys) return
    for (const downstream of cteInfo.downstreamJoinKeys) {
      for (const joinKey of downstream.joinKeys) {
        if (joinKey.sourceColumnObj) {
          cteSelections[joinKey.sourceColumn] = sql`${joinKey.sourceColumnObj}`.as(joinKey.sourceColumn)
        }
      }
    }
  }

  /** Add aggregated measure expressions to the CTE SELECT. */
  private addMeasureSelections(
    cteSelections: Record<string, any>,
    cteInfo: CTEInfo,
    cube: CTEInfo['cube'],
    context: QueryContext
  ): void {
    const cubeMap = new Map([[cube.name, cube]])
    const resolvedMeasures = this.queryBuilder.buildResolvedMeasures(cteInfo.measures, cubeMap, context)
    for (const measureName of cteInfo.measures) {
      const [, fieldName] = measureName.split('.')
      const measureBuilder = resolvedMeasures.get(measureName)
      if (measureBuilder) {
        // Use just the field name as the column alias (SQL identifiers can't have dots)
        cteSelections[fieldName] = sql`${measureBuilder()}`.as(fieldName)
      }
    }
  }

  /** Add requested dimensions and time dimensions (from this cube) to the CTE SELECT. */
  private addDimensionSelections(
    cteSelections: Record<string, any>,
    cteInfo: CTEInfo,
    query: SemanticQuery,
    context: QueryContext,
    joinKeyAliases: Set<string>
  ): void {
    const { cube, timeBucketAliases } = cteInfo
    const cubeName = cube.name

    for (const dimensionName of query.dimensions || []) {
      const [dimCubeName, fieldName] = dimensionName.split('.')
      if (dimCubeName === cubeName && cube.dimensions?.[fieldName]) {
        const dimensionExpr = this.queryBuilder.buildMeasureExpression(
          { sql: cube.dimensions[fieldName].sql, type: 'number' }, context
        )
        cteSelections[fieldName] = sql`${dimensionExpr}`.as(fieldName)
      }
    }

    for (const timeDim of query.timeDimensions || []) {
      const [timeCubeName, fieldName] = timeDim.dimension.split('.')
      if (timeCubeName === cubeName && cube.dimensions?.[fieldName]) {
        const timeExpr = this.queryBuilder.buildTimeDimensionExpression(
          cube.dimensions[fieldName].sql, timeDim.granularity, context
        )

        let alias = fieldName
        if (timeDim.granularity && joinKeyAliases.has(fieldName)) {
          let index = 0
          do {
            alias = `__time_bucket_${index++}`
          } while (Object.hasOwn(cteSelections, alias) || Object.hasOwn(cube.dimensions, alias))
          timeBucketAliases?.set(fieldName, alias)
        }
        cteSelections[alias] = sql`${timeExpr}`.as(alias)
      }
    }
  }

  /**
   * Add JOINs to intermediate tables inside the CTE (multi-hop fan-out
   * prevention). Joins from CTE-nearest to primary-nearest so each ON clause
   * only references tables already in scope.
   */
  private applyIntermediateJoins(
    cteQuery: any,
    cteInfo: CTEInfo,
    context: QueryContext
  ): any {
    if (!cteInfo.intermediateJoins) {
      return cteQuery
    }

    const joinChain = [...cteInfo.intermediateJoins].reverse()
    for (const intermediate of joinChain) {
      const intermediateCubeBase = resolveCubeBase(intermediate.cube, context)
      const joinCondition = and(...intermediate.joinDef.on.map(joinOn => eq(joinOn.source, joinOn.target)))!

      // Add JOIN with security context for the intermediate table. The
      // security WHERE is materialized here (not baked into the plan) from
      // the intermediate cube's sql(context).where.
      const intermediateConditions = [joinCondition]
      if (intermediateCubeBase.where) {
        intermediateConditions.push(intermediateCubeBase.where)
      }

      cteQuery = cteQuery.leftJoin(
        intermediateCubeBase.from,
        and(...intermediateConditions)!
      )
    }
    return cteQuery
  }

  /**
   * Assemble the full WHERE condition list for a pre-aggregation CTE: security
   * context, regular dimension filters, time-dimension date filters, and
   * propagating filters from related cubes.
   *
   * IMPORTANT: Only dimension filters are applied here; measure filters belong
   * in the main query's HAVING clause.
   */
  private buildCTEWhereConditions(
    cteInfo: CTEInfo,
    cube: CTEInfo['cube'],
    query: SemanticQuery,
    context: QueryContext,
    queryPlan: PhysicalQueryPlan,
    preBuiltFilterMap: Map<string, SQL[]> | undefined,
    cubeBase: { where?: SQL }
  ): any[] {
    // Create a modified query plan that doesn't skip filters for the current CTE cube
    const cteQueryPlan = queryPlan ? {
      ...queryPlan,
      preAggregationCTEs: queryPlan.preAggregationCTEs?.filter((cte: any) => cte.cube.name !== cube.name)
    } : undefined

    const whereConditions = this.queryBuilder.buildWhereConditions(cube, query, context, cteQueryPlan, preBuiltFilterMap)
    const cteTimeFilters = this.buildCTETimeFilters(cteInfo, cube, query, context)

    const allCteConditions: any[] = []
    if (cubeBase.where) {
      allCteConditions.push(cubeBase.where)
    }
    allCteConditions.push(...whereConditions, ...cteTimeFilters)
    return allCteConditions
  }

  /**
   * Build the time-dimension date filters (from `timeDimensions.dateRange` and
   * `inDateRange` simple filters) plus propagating-filter subqueries for a CTE.
   */
  private buildCTETimeFilters(
    cteInfo: CTEInfo,
    cube: CTEInfo['cube'],
    query: SemanticQuery,
    context: QueryContext
  ): any[] {
    const cubeName = cube.name
    const cteTimeFilters: any[] = []

    // Handle dateRange from timeDimensions property
    for (const timeDim of query.timeDimensions || []) {
      const [timeCubeName, fieldName] = timeDim.dimension.split('.')
      if (timeCubeName === cubeName && cube.dimensions?.[fieldName] && timeDim.dateRange) {
        // Use the raw field expression for date filtering (not the truncated version)
        const fieldExpr = this.queryBuilder.buildMeasureExpression({ sql: cube.dimensions[fieldName].sql, type: 'number' }, context)
        const dateCondition = this.queryBuilder.buildDateRangeCondition(fieldExpr, timeDim.dateRange)
        if (dateCondition) {
          cteTimeFilters.push(dateCondition)
        }
      }
    }

    // Handle inDateRange filters from filters array for time dimensions of this cube
    for (const filter of query.filters || []) {
      // Only handle simple filter conditions (not logical AND/OR)
      if (('and' in filter) || ('or' in filter) || !('member' in filter) || !('operator' in filter)) {
        continue
      }
      const filterCondition = filter as any
      const [filterCubeName, filterFieldName] = filterCondition.member.split('.')
      if (filterCubeName === cubeName && cube.dimensions?.[filterFieldName] && filterCondition.operator === 'inDateRange') {
        const fieldExpr = this.queryBuilder.buildMeasureExpression({ sql: cube.dimensions[filterFieldName].sql, type: 'number' }, context)
        const dateCondition = this.queryBuilder.buildFilterConditionPublic(
          fieldExpr,
          filterCondition.operator,
          filterCondition.values,
          cube.dimensions[filterFieldName],
          filterCondition.dateRange
        )
        if (dateCondition) {
          cteTimeFilters.push(dateCondition)
        }
      }
    }

    // Handle propagating filters from related cubes
    // When cube A has filters and hasMany relationship to this CTE cube B,
    // A's filters should propagate via subquery: B.FK IN (SELECT A.PK FROM A WHERE filters)
    for (const propFilter of cteInfo.propagatingFilters || []) {
      const subqueryCondition = this.buildPropagatingFilterSubquery(propFilter, context)
      if (subqueryCondition) {
        cteTimeFilters.push(subqueryCondition)
      }
    }

    return cteTimeFilters
  }

  /**
   * Build the GROUP BY fields for a pre-aggregation CTE: join keys, downstream
   * join keys, and requested dimensions / time dimensions. De-dupes named columns.
   */
  private buildCTEGroupByFields(
    cteInfo: CTEInfo,
    cube: CTEInfo['cube'],
    query: SemanticQuery,
    context: QueryContext
  ): any[] {
    const cubeName = cube.name
    const groupByFields: any[] = []
    const addedColumnNames = new Set<string>() // Track added columns to avoid duplicates

    // Add column if not already present (named columns de-duped; expressions added directly)
    const addGroupByField = (col: any) => {
      const colName = col?.name || (typeof col === 'string' ? col : null)
      if (colName && !addedColumnNames.has(colName)) {
        addedColumnNames.add(colName)
        groupByFields.push(col)
      } else if (!colName) {
        groupByFields.push(col)
      }
    }

    this.addJoinKeyGroupBy(addGroupByField, cteInfo)

    // Add requested dimensions from this cube to GROUP BY
    for (const dimensionName of query.dimensions || []) {
      const [dimCubeName, fieldName] = dimensionName.split('.')
      if (dimCubeName === cubeName && cube.dimensions?.[fieldName]) {
        groupByFields.push(resolveSqlExpression(cube.dimensions[fieldName].sql, context))
      }
    }

    // Add requested time dimensions from this cube to GROUP BY
    for (const timeDim of query.timeDimensions || []) {
      const [timeCubeName, fieldName] = timeDim.dimension.split('.')
      if (timeCubeName === cubeName && cube.dimensions?.[fieldName]) {
        groupByFields.push(
          this.queryBuilder.buildTimeDimensionExpression(cube.dimensions[fieldName].sql, timeDim.granularity, context)
        )
      }
    }

    return groupByFields
  }

  /**
   * Add join keys (and downstream join keys) to the CTE GROUP BY via the de-dupe
   * callback.
   */
  private addJoinKeyGroupBy(
    addGroupByField: (col: any) => void,
    cteInfo: CTEInfo
  ): void {
    for (const joinKey of cteInfo.joinKeys) {
      if (joinKey.targetColumnObj) {
        addGroupByField(joinKey.targetColumnObj)
      }
    }

    // Add downstream join keys (so downstream cubes can join through this CTE)
    if (cteInfo.downstreamJoinKeys) {
      for (const downstream of cteInfo.downstreamJoinKeys) {
        for (const joinKey of downstream.joinKeys) {
          if (joinKey.sourceColumnObj) {
            addGroupByField(joinKey.sourceColumnObj)
          }
        }
      }
    }
  }

  /**
   * Build join condition for CTE
   *
   * Creates the ON clause for joining a CTE to the main query.
   * Uses stored column objects for type-safe joins.
   */
  buildCTEJoinCondition(
    joinCube: PhysicalQueryPlan['joinCubes'][0],
    cteAlias: string,
    queryPlan: PhysicalQueryPlan
  ): SQL {
    // Find the pre-aggregation info for this join cube
    const cteInfo = queryPlan.preAggregationCTEs?.find((cte: any) => cte.cube.name === joinCube.cube.name)
    if (!cteInfo) {
      throw new Error(`CTE info not found for cube ${joinCube.cube.name}`)
    }

    const conditions: SQL[] = []

    for (const joinKey of cteInfo.joinKeys) {
      const sourceCol = this.resolveCTEJoinSourceColumn(joinKey, cteInfo, queryPlan)
      const cteCol = sql`${sql.identifier(cteAlias)}.${sql.identifier(joinKey.targetColumn)}`
      conditions.push(eq(sourceCol, cteCol))
    }

    return conditions.length === 1 ? conditions[0] : and(...conditions)!
  }

  /**
   * Resolve source-side join expression for CTE joins.
   *
   * When two cubes are both materialized as CTEs in the same query, join keys can
   * still point to the original table column object (e.g. departments.id). In that
   * case the table is no longer present in FROM/JOIN, so rewrite to the upstream CTE
   * alias column (e.g. departments_agg.id).
   */
  private resolveCTEJoinSourceColumn(
    joinKey: CTEInfo['joinKeys'][number] | undefined,
    currentCteInfo: CTEInfo,
    queryPlan: PhysicalQueryPlan
  ): SQL | any {
    if (!joinKey) {
      throw new Error(
        `Missing join key while building CTE join condition for '${currentCteInfo.cube.name}'`
      )
    }

    if (!joinKey.sourceColumnObj) return sql.identifier(joinKey.sourceColumn)
    const source = this.findCTEJoinSource(joinKey.sourceColumnObj, currentCteInfo, queryPlan)
    return source
      ? sql`${sql.identifier(source.cte.cteAlias)}.${sql.identifier(source.name)}`
      : joinKey.sourceColumnObj
  }

  private findCTEJoinSource(column: AnyColumn, target: CTEInfo, plan: PhysicalQueryPlan) {
    for (const cte of plan.preAggregationCTEs ?? []) {
      if (cte.cube.name === target.cube.name) continue
      for (const [name, dimension] of Object.entries(cte.cube.dimensions ?? {})) {
        if (dimension.sql === column) return { cte, name, type: dimension.type }
      }
    }
  }

  /**
   * Build a subquery filter for propagating filters from related cubes.
   *
   * This generates: cteCube.FK IN (SELECT sourceCube.PK FROM sourceCube WHERE filters...)
   *
   * Example: For Productivity CTE with Employees.createdAt filter:
   * employee_id IN (SELECT id FROM employees WHERE organisation_id = $1 AND created_at >= $date)
   *
   * For composite keys, uses EXISTS instead of IN for better database compatibility:
   * EXISTS (SELECT 1 FROM source WHERE source.pk1 = cte.fk1 AND source.pk2 = cte.fk2 AND <filters>)
   */
  buildPropagatingFilterSubquery(
    propFilter: PropagatingFilter,
    context: QueryContext
  ): SQL | null {
    const sourceCube = propFilter.sourceCube
    const cubeBase = resolveCubeBase(sourceCube, context) // Gets security context filtering

    // Build filter conditions for the source cube
    const filterConditions: SQL[] = []

    // Add security context (already in cubeBase.where)
    if (cubeBase.where) {
      filterConditions.push(cubeBase.where)
    }

    // Use pre-built filter SQL if available (for parameter deduplication)
    // Otherwise fall back to building fresh
    if (propFilter.preBuiltFilterSQL) {
      filterConditions.push(propFilter.preBuiltFilterSQL)
    } else {
      // Fallback: Create a synthetic query with just the propagating filters
      // and use buildWhereConditions to process them
      const syntheticQuery: SemanticQuery = {
        filters: propFilter.filters
      }
      const cubeMap = new Map([[sourceCube.name, sourceCube]])
      const filterSQL = this.queryBuilder.buildWhereConditions(
        cubeMap,
        syntheticQuery,
        context
      )
      filterConditions.push(...filterSQL)
    }

    // If no filter conditions, no subquery needed
    if (filterConditions.length === 0) {
      return null
    }

    // source = filter cube PK (subquery side), target = CTE cube FK (outer side).
    // Composite keys use EXISTS instead of IN for database compatibility.
    return buildSemiJoinCondition(
      context,
      cubeBase,
      propFilter.joinConditions.map(({ source, target }) => ({ outer: target, inner: source, reversed: true })),
      filterConditions
    )
  }
}
