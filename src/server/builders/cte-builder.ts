/**
 * CTE (Common Table Expression) Builder
 * Handles pre-aggregation CTE generation for hasMany relationships
 * Extracted from QueryExecutor for single-responsibility
 */

import {
  aliasedTableColumn,
  and,
  type AnyColumn,
  Column,
  eq,
  getTableName,
  is,
  sql,
  SQL
} from 'drizzle-orm'

import { t } from '../../i18n/runtime.js'
import type {
  BaseQueryDefinition,
  Filter,
  FilterCondition,
  SemanticQuery,
  QueryContext,
  PhysicalQueryPlan,
  PropagatingFilter
} from '../types/index.js'

import { buildRegularJoinCondition, conditionInJoin, hasOwnComparison, relationName, resolveSqlExpression, resolveCubeBase } from '../cube-utils.js'
import type { DrizzleSqlBuilder } from '../physical-plan/drizzle-sql-builder.js'
import { applyBaseJoins, buildSemiJoinCondition, existenceKeyPairs } from '../physical-plan/semi-join.js'
import { canPassWithoutRecord, existenceJoinsForCTE } from '../logical-plan/existence-joins.js'
import { requiresDateMatch } from '../execution/query-normalizer.js'
import { cubeJoinRelation } from '../physical-plan/join-relation.js'
import { visibleRows } from '../physical-plan/visible-rows.js'

/**
 * CTE information type extracted from runtime physical plan context
 */
export type CTEInfo = NonNullable<PhysicalQueryPlan['preAggregationCTEs']>[0]

export interface TimeJoin {
  source: CTEInfo
  target: CTEInfo
  timeColumn: string
  alias: string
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
    timeJoins: readonly TimeJoin[] = this.findTimeJoins(queryPlan),
    requiredMatches?: SQL[]
  ): any {
    const { selections, projection, select } = this.readRecords(cteInfo, query, context, queryPlan, preBuiltFilterMap, timeJoins)
    if (Object.keys(selections).length === 0) {
      return null
    }

    const groupByFields = this.buildCTEGroupByFields(projection, cteInfo.cube, query, context)
    // By position, since the condition's parameters would differ between SELECT and GROUP BY
    const selected = Object.keys(selections)
    groupByFields.push(...(cteInfo.tests ?? []).map(({ name }) => sql`${selected.indexOf(name) + 1}`.inlineParams()))

    const totals = Object.fromEntries((cteInfo.totals ?? []).map(({ name, value }) => [name, sql`${value}`.as(name)]))
    // An outer join can restore rows with no qualifying subtotal. Check
    // the final row, using a constant because even a real key can be NULL.
    if (requiredMatches && needsMatchCheck(cteInfo, query, context, queryPlan)) {
      requiredMatches.push(selectMatchMarker(selections, totals, cteInfo.cteAlias))
    }
    const cteQuery = select({ ...selections, ...totals })
    return context.db.$with(cteInfo.cteAlias).as(groupByFields.length > 0 ? cteQuery.groupBy(...groupByFields) : cteQuery)
  }

  /**
   * The records that a pre-aggregation totals, before grouping.
   *
   * @returns What the pre-aggregation selects by name, with its extra keys, and a way to
   *   select other values from the same records. Without measures, the names tell which of its
   *   rows a record is in.
   */
  readRecords(
    cteInfo: CTEInfo,
    query: SemanticQuery,
    context: QueryContext,
    queryPlan: PhysicalQueryPlan,
    preBuiltFilterMap?: Map<string, SQL[]>,
    timeJoins: readonly TimeJoin[] = this.findTimeJoins(queryPlan)
  ): { selections: Record<string, SQL.Aliased>; projection: CTEInfo; select: (selected: Record<string, unknown>) => any } {
    const cube = cteInfo.cube
    const cubeBase = resolveCubeBase(cube, context) // Gets security filtering!

    // Build selections for CTE - include join keys, measures, and requested dimensions
    cteInfo.timeBucketAliases = new Map()
    // Keep projection-only keys out of downstream join routing and measure selection.
    const extraKeys = [
      ...timeJoins.filter(join => join.source.cteAlias === cteInfo.cteAlias)
        .map(({ target, key, alias }) => ({ target, key, name: alias })),
      ...this.findKeysReadByOthers(cteInfo, queryPlan)
    ].map(({ target, key, name }) => ({ targetCubeName: target.cube.name, joinKeys: [{ ...key, sourceColumn: name }] }))
    const projection = { ...cteInfo, downstreamJoinKeys: [...(cteInfo.downstreamJoinKeys ?? []), ...extraKeys] }
    const selections = this.buildCTESelections(projection, cube, query, context)

    // Combine security context, regular WHERE conditions, and time dimension filters
    const conditions = this.buildCTEWhereConditions(
      cteInfo, cube, query, context, queryPlan, preBuiltFilterMap, cubeBase
    )

    return {
      selections,
      projection,
      select: selected => {
        // Apply the cube's intra-cube table-level joins
        // (BaseQueryDefinition.joins) so columns from joined tables are in
        // scope for the selections, intermediate join chain, and WHERE
        // clause. Must run BEFORE the intermediate-cube join chain.
        const records = this.applyIntermediateJoins(applyBaseJoins(context.db.select(selected).from(cubeBase.from), cubeBase), cteInfo, context, queryPlan)
        return conditions.length > 0 ? records.where(conditions.length === 1 ? conditions[0] : and(...conditions)) : records
      }
    }
  }

  findTimeJoins(plan: PhysicalQueryPlan): TimeJoin[] {
    const ctes = plan.preAggregationCTEs ?? []
    if (ctes.length < 2) return []

    const joins: TimeJoin[] = []
    for (const target of ctes) {
      for (const key of target.joinKeys) {
        if (!key.sourceColumnObj) continue
        const source = this.findCTEJoinSource(key, target, plan)
        if (source?.type !== 'time') continue
        // Every time join needs the raw column, even when a hasMany
        // subtotal also groups it into the requested time bucket.
        const canSplit = !this.joinKeyDeterminesTime(source.cte, key.sourceColumnObj)
        joins.push({ source: source.cte, target, key, timeColumn: source.dimension, alias: source.name, canSplit })
      }
    }
    return joins
  }

  /** The columns of a CTE's cube that another CTE joins on. Times have rules of their own, see findTimeJoins. */
  private findKeysReadByOthers(cteInfo: CTEInfo, plan: PhysicalQueryPlan) {
    return (plan.preAggregationCTEs ?? []).flatMap(target => target.joinKeys.flatMap(key => {
      const source = key.sourceColumnObj && target.cteAlias !== cteInfo.cteAlias && this.findCTEJoinSource(key, target, plan)
      return source && source.type !== 'time' && source.cte.cteAlias === cteInfo.cteAlias ? [{ target, key, name: source.name }] : []
    }))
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
    for (const { name, condition } of cteInfo.tests ?? []) cteSelections[name] = sql`case when ${condition} then 1 else 0 end`.as(name)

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
    context: QueryContext,
    plan: PhysicalQueryPlan
  ): any {
    if (!cteInfo.intermediateJoins) {
      return cteQuery
    }

    const joinChain = [...cteInfo.intermediateJoins].reverse()
    for (const [index, intermediate] of joinChain.entries()) {
      const base = resolveCubeBase(intermediate.cube, context)
      // A filter may read a key from a table joined by the intermediate cube.
      // Test it before visibleRows collapses repeated links to the same record.
      const filters = (plan.existenceJoins ?? []).filter(join =>
        !intermediate.joinedOutside && join.sourceCubeName === intermediate.cube.name)
      const match = and(...filters.map(join => this.queryBuilder.buildExistenceCondition(join, context) ?? undefined))
      const outerKeys = filters.flatMap(existenceKeyPairs).map(pair => pair.outer)
      const joinCondition = buildRegularJoinCondition(intermediate.joinDef)

      // Add JOIN with security context for the intermediate table. The
      // security conditions are materialized here (not baked into the plan)
      // from the intermediate cube's sql(context).
      const visible = linkedThroughOwnJoin(base, cteInfo, context)
        ? { ...base, where: and(base.where, match) }
        : visibleRows(intermediate.cube, base, `__visible_${index}`, context, match && { condition: match, outerKeys })
      const on = and(joinCondition, visible.where && conditionInJoin(visible.where, context))!
      cteQuery = match ? cteQuery.innerJoin(cubeJoinRelation(visible), on) : cteQuery.leftJoin(cubeJoinRelation(visible), on)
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

    const whereConditions = cteInfo.filtersOutside
      ? []
      : this.queryBuilder.buildWhereConditions(cube, query, context, cteQueryPlan, preBuiltFilterMap)
    const cteTimeFilters = this.buildCTETimeFilters(cteInfo, cube, query, context)

    const allCteConditions: any[] = []
    if (cubeBase.where) {
      allCteConditions.push(cubeBase.where)
    }
    for (const join of queryPlan.existenceJoins ?? []) {
      if (join.sourceCubeName !== cube.name) continue
      const condition = this.queryBuilder.buildExistenceCondition(join, context)
      if (condition) allCteConditions.push(condition)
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
    return [
      ...this.buildTimeDimensionDateFilters(cube, query, context),
      ...this.buildInDateRangeFilters(cube, query, context),
      ...this.buildRelatedCubeFilters(cteInfo, context)
    ]
  }

  /** Handle dateRange from timeDimensions property */
  private buildTimeDimensionDateFilters(cube: CTEInfo['cube'], query: SemanticQuery, context: QueryContext): any[] {
    const cubeName = cube.name
    const cteTimeFilters: any[] = []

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

    return cteTimeFilters
  }

  /** Handle inDateRange filters from filters array for time dimensions of this cube */
  private buildInDateRangeFilters(cube: CTEInfo['cube'], query: SemanticQuery, context: QueryContext): any[] {
    const cubeName = cube.name
    const cteTimeFilters: any[] = []

    for (const filter of query.filters || []) {
      // Only handle simple filter conditions (not logical AND/OR)
      if (!isSimpleFilterCondition(filter)) {
        continue
      }
      const filterCondition = filter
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

    return cteTimeFilters
  }

  /**
   * Handle propagating filters from related cubes
   * When cube A has filters and hasMany relationship to this CTE cube B,
   * A's filters should propagate via subquery: B.FK IN (SELECT A.PK FROM A WHERE filters)
   */
  private buildRelatedCubeFilters(cteInfo: CTEInfo, context: QueryContext): any[] {
    const cteTimeFilters: any[] = []

    for (const propFilter of cteInfo.propagatingFilters || []) {
      // Where a join's own comparison links a record to several rows of the filtered cube,
      // the filter chooses among those rows, so it applies to the joined row itself
      const joined = cteInfo.intermediateJoins?.find(join => join.cube.name === propFilter.sourceCube.name)
      if (joined && hasOwnComparison(joined.joinDef.on)) {
        cteTimeFilters.push(...this.buildPropagatingConditions(propFilter, context))
        continue
      }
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
    const addedColumns = new Set<string>() // Track added columns to avoid duplicates

    // Add column if not already present (columns de-duped by table and name; expressions added directly)
    const addGroupByField = (col: any) => {
      const column = is(col, Column) ? `${getTableName(col.table)}.${col.name}` : undefined
      if (column && addedColumns.has(column)) return
      if (column) addedColumns.add(column)
      groupByFields.push(col)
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

    // An unqualified LEFT JOIN is a cross join on SQLite, repeating the grand
    // total on every group. A subtotal needs an explicit link to its owner.
    if (cteInfo.joinKeys.length === 0) {
      throw new Error(t('server.errors.join.missingCteJoinKey', { cubeName: cteInfo.cube.name }))
    }
    const conditions: SQL[] = []

    for (const joinKey of cteInfo.joinKeys) {
      const sourceCol = this.cteJoinOuterColumn(joinKey, joinCube, cteInfo, queryPlan)
      const cteCol = sql`${sql.identifier(cteAlias)}.${sql.identifier(joinKey.targetColumn)}`
      conditions.push(joinKey.compare ? joinKey.compare(sourceCol, cteCol) : eq(sourceCol, cteCol))
    }

    return conditions.length === 1 ? conditions[0] : and(...conditions)!
  }

  /** The main query's side of a CTE join key. */
  private cteJoinOuterColumn(
    joinKey: CTEInfo['joinKeys'][number],
    joinCube: PhysicalQueryPlan['joinCubes'][0],
    cteInfo: CTEInfo,
    queryPlan: PhysicalQueryPlan
  ) {
    // The junction can be joined under a name of its own (see JoinedTables)
    const junction = joinKey.sourceIsJunction && joinCube.junctionTable?.table
    return junction && joinKey.sourceColumnObj
      ? aliasedTableColumn(joinKey.sourceColumnObj, getTableName(junction))
      : this.resolveCTEJoinSourceColumn(joinKey, cteInfo, queryPlan)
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
      throw new Error(t('server.errors.join.missingCteJoinKey', { cubeName: currentCteInfo.cube.name }))
    }

    if (!joinKey.sourceColumnObj) return sql.identifier(joinKey.sourceColumn)
    const source = this.findCTEJoinSource(joinKey, currentCteInfo, queryPlan)
    return source
      ? sql`${sql.identifier(source.cte.cteAlias)}.${sql.identifier(source.name)}`
      : joinKey.sourceColumnObj
  }

  /** The CTE that has a column, with the name and type the column has there. */
  private findCTEJoinSource({ sourceColumnObj: column, sourceColumn, sourceCubeName, sourceIsJunction }: CTEInfo['joinKeys'][number], target: CTEInfo, plan: PhysicalQueryPlan) {
    if (sourceIsJunction) return undefined
    for (const cte of plan.preAggregationCTEs ?? []) {
      if (!canSupplyJoinSource(cte, target, sourceCubeName)) continue
      const alias = joinKeyNameInCTE(cte, column) ?? (sourceCubeName ? sourceColumn : undefined)
      const source = findColumnInCTE(cte, column, alias)
      if (source) return source
    }
  }

  /** A propagating filter's conditions on its cube's own columns. */
  private buildPropagatingConditions({ sourceCube, filters, preBuiltFilterSQL }: PropagatingFilter, context: QueryContext): SQL[] {
    // Pre-built SQL shares its parameters with the main query
    return preBuiltFilterSQL
      ? [preBuiltFilterSQL]
      : this.queryBuilder.buildWhereConditions(new Map([[sourceCube.name, sourceCube]]), { filters }, context)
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

    filterConditions.push(...this.buildPropagatingConditions(propFilter, context))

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

/** Whether a CTE other than the joined one can have the column a join key reads. */
function canSupplyJoinSource(cte: CTEInfo, target: CTEInfo, sourceCubeName: string | undefined): boolean {
  if (cte.cube.name === target.cube.name) return false
  // Another cube may expose this column through its own joins. Only
  // the cube on the planned edge can supply the row we joined from.
  return !sourceCubeName || cte.cube.name === sourceCubeName
}

/** The name a CTE selects a column under as one of its join keys or downstream join keys. */
function joinKeyNameInCTE(cte: CTEInfo, column: AnyColumn | undefined): string | undefined {
  // With absorbed cubes, the CTE's join keys are columns of those, which can be read outside too
  const ownKey = cte.intermediateJoins?.length ? undefined : cte.joinKeys.find(each => each.targetColumnObj === column)
  return ownKey?.targetColumn ??
    cte.downstreamJoinKeys?.flatMap(each => each.joinKeys).find(each => each.sourceColumnObj === column)?.sourceColumn
}

/** The column in a CTE, by the given name, else by the name of the dimension that reads it. */
function findColumnInCTE(cte: CTEInfo, column: AnyColumn | undefined, alias: string | undefined) {
  for (const [name, dimension] of Object.entries(cte.cube.dimensions ?? {})) {
    if (dimension.sql === column) return { cte, name: alias ?? name, dimension: name, type: dimension.type }
  }
  if (alias) return { cte, name: alias, type: undefined }
}

/** A filter with a member and an operator, not a logical AND/OR group. */
function isSimpleFilterCondition(filter: Filter): filter is FilterCondition {
  return !('and' in filter) && !('or' in filter) && 'member' in filter && 'operator' in filter
}

/** Whether an outer join could restore a row of the CTE's cube that no qualifying record subtotals. */
function needsMatchCheck(cteInfo: CTEInfo, query: SemanticQuery, context: QueryContext, queryPlan: PhysicalQueryPlan): boolean {
  return existenceJoinsForCTE(queryPlan, cteInfo).length > 0 ||
    requiresDateMatch(cteInfo.cube, query) || !canPassWithoutRecord(cteInfo.cube, query.filters ?? [], context)
}

/**
 * Select a constant under a name no other column of the CTE has.
 *
 * @returns The condition that a joined row came from the CTE.
 */
function selectMatchMarker(selections: Record<string, SQL.Aliased>, totals: Record<string, SQL.Aliased>, cteAlias: string): SQL {
  let marker = '__matched'
  while (Object.hasOwn(selections, marker) || Object.hasOwn(totals, marker)) marker += '_'
  selections[marker] = sql`1`.as(marker)
  return sql`${sql.identifier(cteAlias)}.${sql.identifier(marker)} is not null`
}

/**
 * True when an absorbed cube connects to a cube next to it by a column of a
 * table that it joins in its own sql, for example people who belong to a team
 * through their memberships. The CTE then needs that table. A table that another
 * cube of the CTE reads too is taken for that cube's.
 */
function linkedThroughOwnJoin(cubeBase: BaseQueryDefinition, cteInfo: CTEInfo, context: QueryContext): boolean {
  const absorbed = cteInfo.intermediateJoins ?? []
  const fromTables = [cteInfo.cube, ...absorbed.map(join => join.cube)].map(cube => relationName(resolveCubeBase(cube, context).from))
  const joinedTables = (cubeBase.joins ?? []).map(join => relationName(join.table)).filter(name => name && !fromTables.includes(name))
  const keys = [
    ...cteInfo.joinKeys.map(key => key.targetColumnObj),
    ...absorbed.flatMap(join => join.joinDef.on.flatMap(key => [key.source, key.target]))
  ]
  return keys.some(key => is(key, Column) && joinedTables.includes(getTableName(key.table)))
}
