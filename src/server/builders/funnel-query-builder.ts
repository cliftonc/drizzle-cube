/**
 * Funnel Query Builder
 * Handles server-side funnel analysis with query-time flexibility
 * Generates SQL with CTEs for step-based conversion analysis
 *
 * REFACTORED: Now uses Drizzle's query builder pattern with $with() for CTEs
 * instead of raw SQL templates. This enables proper .toSQL() support for dry-run.
 */

import { sql, SQL, and, is } from 'drizzle-orm'
import { SQLiteTimestamp } from 'drizzle-orm/sqlite-core'
import { t } from '../../i18n/runtime.js'
import { parseIsoDuration } from '../../shared/iso-duration.js'
import type { DatabaseAdapter } from '../adapters/base-adapter.js'
import type {
  FunnelQueryConfig,
  FunnelStep,
  FunnelResultRow
} from '../types/funnel.js'
import type {
  Cube,
  CubeJoin,
  QueryContext,
  SemanticQuery,
  Filter,
  FilterCondition,
  LogicalFilter,
  AnalysisConfigValidationResult
} from '../types/index.js'
import { buildRegularJoinCondition, conditionInJoin, expandBelongsToManyJoin, resolveCubeBase, resolveJunctionSecurity } from '../cube-utils.js'
import { applyBaseJoins } from '../physical-plan/semi-join.js'
import { cubeJoinRelation, joinRelation } from '../physical-plan/join-relation.js'
import { hasFunnelMode } from '../query-modes.js'
import { flattenFilters } from '../filter-cache.js'
import { combineWhere, resolveBindingKeyExpr, bindingKeyErrorsForPrefix, resolveTimeDimensionExpr, asGroupFilter, withServerGroups, type GroupFilterParts, type WithSubquery } from './analysis-utils.js'
import { FilterBuilder } from './filter-builder.js'
import { NO_VALUE_FILTER_OPERATORS } from '../filter-values.js'
import { DateTimeBuilder } from './date-time-builder.js'
import { JoinPathResolver } from '../resolvers/join-path-resolver.js'

/**
 * Info about a joined cube needed for cross-cube filtering
 */
interface JoinedCubeInfo {
  /** The cube being joined */
  cube: Cube
  /** The join that links it to the step's cube or to a cube joined before it */
  joinDef: CubeJoin
}

/**
 * Internal step resolution with resolved cube and SQL expressions
 */
interface ResolvedStep {
  name: string
  index: number
  cube: Cube
  bindingKeyExpr: SQL
  timeExpr: SQL
  filterConditions: SQL[]
  timeToConvert?: string
  /** Cubes that need to be JOINed for cross-cube filters */
  joinedCubes: JoinedCubeInfo[]
}

export class FunnelQueryBuilder {
  private filterBuilder: FilterBuilder
  private dateTimeBuilder: DateTimeBuilder

  constructor(private databaseAdapter: DatabaseAdapter) {
    this.dateTimeBuilder = new DateTimeBuilder(databaseAdapter)
    this.filterBuilder = new FilterBuilder(databaseAdapter, this.dateTimeBuilder)
  }

  /**
   * Check if query contains funnel configuration
   */
  hasFunnel(query: SemanticQuery): boolean {
    return hasFunnelMode(query)
  }

  /**
   * Validate funnel configuration
   */
  validateConfig(
    config: FunnelQueryConfig,
    cubes: Map<string, Cube>
  ): AnalysisConfigValidationResult {
    const errors: string[] = []

    // Check minimum steps
    if (config.steps.length < 2) {
      errors.push(t('server.validation.funnel.minSteps'))
    }

    this.validateBindingKey(config, cubes, errors)
    this.validateTimeDimension(config, cubes, errors)

    for (let i = 0; i < config.steps.length; i++) {
      this.validateStep(config, config.steps[i], i, cubes, errors)
    }
    if (config.globalTimeWindow && !parseIsoDuration(config.globalTimeWindow)) {
      errors.push(t('server.validation.funnel.globalTimeWindowFormat', { value: config.globalTimeWindow }))
    }

    return { isValid: errors.length === 0, errors }
  }

  /** Validate the funnel binding key (single member or per-cube mappings). */
  private validateBindingKey(
    config: FunnelQueryConfig,
    cubes: Map<string, Cube>,
    errors: string[]
  ): void {
    if (typeof config.bindingKey === 'string') {
      const [cubeName, dimName] = config.bindingKey.split('.')
      if (!cubeName || !dimName) {
        errors.push(t('server.validation.funnel.invalidBindingKeyFormat', { bindingKey: config.bindingKey }))
        return
      }
      const cube = cubes.get(cubeName)
      if (!cube) {
        errors.push(t('server.validation.funnel.bindingKeyCubeNotFound', { cubeName }))
      } else if (!cube.dimensions?.[dimName]) {
        errors.push(t('server.validation.funnel.bindingKeyDimNotFound', { dimName, cubeName }))
      }
      return
    }

    if (Array.isArray(config.bindingKey)) {
      for (const mapping of config.bindingKey) {
        const cube = cubes.get(mapping.cube)
        if (!cube) {
          errors.push(t('server.validation.funnel.bindingKeyMappingCubeNotFound', { cubeName: mapping.cube }))
          continue
        }
        const [, dimName] = mapping.dimension.split('.')
        if (!cube.dimensions?.[dimName]) {
          errors.push(t('server.validation.funnel.bindingKeyDimNotFound', { dimName, cubeName: mapping.cube }))
        }
      }
    }
  }

  /** Validate the funnel time dimension member. */
  private validateTimeDimension(
    config: FunnelQueryConfig,
    cubes: Map<string, Cube>,
    errors: string[]
  ): void {
    if (typeof config.timeDimension !== 'string') return

    const [cubeName, dimName] = config.timeDimension.split('.')
    if (!cubeName || !dimName) {
      errors.push(t('server.validation.funnel.invalidTimeDimFormat', { timeDimension: config.timeDimension }))
      return
    }
    const cube = cubes.get(cubeName)
    if (!cube) {
      errors.push(t('server.validation.funnel.timeDimCubeNotFound', { cubeName }))
    } else if (!cube.dimensions?.[dimName]) {
      errors.push(t('server.validation.funnel.timeDimNotFound', { dimName, cubeName }))
    }
  }

  /** Validate a single funnel step (name, cube, filters, timeToConvert). */
  private validateStep(
    config: FunnelQueryConfig,
    step: FunnelStep,
    i: number,
    cubes: Map<string, Cube>,
    errors: string[]
  ): void {
    if (!step.name) {
      errors.push(t('server.validation.funnel.stepMustHaveName', { step: i }))
    }

    // For multi-cube steps, validate cube exists
    if ('cube' in step && step.cube && !cubes.get(step.cube)) {
      errors.push(t('server.validation.funnel.stepCubeNotFound', { step: i, cube: step.cube }))
    }

    // Validate filters reference valid dimensions (NOT measures) + cross-cube join paths
    if (step.filter) {
      this.validateStepFilters(config, step, i, cubes, errors)
    }

    // Validate timeToConvert format (ISO 8601 duration)
    if (step.timeToConvert && i > 0) {
      if (!parseIsoDuration(step.timeToConvert)) {
        errors.push(t('server.validation.funnel.stepTimeToConvertFormat', { step: i, value: step.timeToConvert }))
      }
    }
  }

  /** Validate the member filters of a single funnel step. */
  private validateStepFilters(
    config: FunnelQueryConfig,
    step: FunnelStep,
    i: number,
    cubes: Map<string, Cube>,
    errors: string[]
  ): void {
    // Determine the step's cube for cross-cube validation
    let stepCubeName: string | undefined
    if ('cube' in step && step.cube) {
      stepCubeName = step.cube
    } else if (typeof config.bindingKey === 'string') {
      [stepCubeName] = config.bindingKey.split('.')
    }

    const resolver = stepCubeName ? new JoinPathResolver(cubes) : null
    const stepFilters = Array.isArray(step.filter) ? step.filter : [step.filter!]

    for (const filter of flattenFilters(stepFilters.map(withServerGroups))) {
      const [filterCubeName, filterField] = filter.member.split('.')
      const filterCube = cubes.get(filterCubeName)

      if (!filterCube) {
        errors.push(t('server.validation.funnel.stepFilterCubeNotFound', { step: i, cubeName: filterCubeName }))
        continue
      }

      // Check if it's a dimension
      if (!filterCube.dimensions?.[filterField]) {
        // Check if it's a measure - provide helpful error message
        if (filterCube.measures?.[filterField]) {
          errors.push(t('server.validation.funnel.stepFilterIsMeasure', { step: i, member: `${filterCubeName}.${filterField}` }))
        } else {
          errors.push(t('server.validation.funnel.stepFilterMemberNotFound', { step: i, field: filterField, cubeName: filterCubeName }))
        }
      }

      // For cross-cube filters, validate that a join path exists
      if (stepCubeName && filterCubeName !== stepCubeName && resolver) {
        const joinPath = resolver.findPath(stepCubeName, filterCubeName)
        if (!joinPath || joinPath.length === 0) {
          errors.push(t('server.validation.funnel.stepFilterNoJoinPath', { step: i, member: `${filterCubeName}.${filterField}`, stepCube: stepCubeName }))
        }
      }
    }
  }

  /**
   * Build complete funnel query using Drizzle's query builder pattern
   *
   * Uses the industry-standard "sequential CTEs" pattern where each step
   * joins to the previous step CTE. This automatically enforces funnel
   * constraints (monotonically decreasing counts).
   *
   * Returns a Drizzle query builder that supports .toSQL() for dry-run
   * and can be executed directly for results.
   */
  buildFunnelQuery(
    config: FunnelQueryConfig,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): ReturnType<typeof context.db.select> {
    // Resolve steps with their cube, expressions, and filters
    const resolvedSteps = this.resolveSteps(config, cubes, context)

    // Build step CTEs sequentially - each step references the previous
    // This is the key to the sequential funnel pattern
    const stepCTEs: WithSubquery[] = []
    for (let i = 0; i < resolvedSteps.length; i++) {
      const previousCTE = i > 0 ? stepCTEs[i - 1] : undefined
      stepCTEs.push(this.buildStepCTE(resolvedSteps[i], context, previousCTE, stepCTEs[0], config.globalTimeWindow))
    }

    // Build funnel results CTE that joins all steps for time metrics
    // (simpler than before - no CASE expressions needed)
    const resultsCTE = this.buildFunnelResultsCTE(stepCTEs, resolvedSteps, config, context)

    // Build aggregation CTE
    const aggCTE = this.buildAggregationCTE(resultsCTE, stepCTEs, resolvedSteps, config, context)

    // Chain all CTEs and build final query
    const allCTEs = [...stepCTEs, resultsCTE, aggCTE]

    return context.db
      .with(...allCTEs)
      .select()
      .from(aggCTE)
  }

  /**
   * Transform raw SQL result to FunnelResultRow[]
   */
  transformResult(
    rawResult: Record<string, unknown>[],
    config: FunnelQueryConfig
  ): FunnelResultRow[] {
    if (!rawResult || rawResult.length === 0) {
      return []
    }

    // The result is a single row with aggregated counts and time metrics
    const aggRow = rawResult[0]
    const results: FunnelResultRow[] = []
    const firstStepCount = Number(aggRow['step_0_count']) || 0

    for (let i = 0; i < config.steps.length; i++) {
      const step = config.steps[i]
      const count = Number(aggRow[`step_${i}_count`]) || 0
      const prevCount = i > 0 ? Number(aggRow[`step_${i - 1}_count`]) || 0 : 0

      const result: FunnelResultRow = {
        step: step.name,
        stepIndex: i,
        count,
        conversionRate: i === 0 ? null : (prevCount > 0 ? count / prevCount : 0),
        cumulativeConversionRate: firstStepCount > 0 ? count / firstStepCount : 0
      }

      // Add time metrics if requested
      if (config.includeTimeMetrics && i > 0) {
        this.applyTimeMetrics(result, aggRow, i)
      }

      results.push(result)
    }

    return results
  }

  /** Attach the per-step conversion-time metrics to a funnel result row. */
  private applyTimeMetrics(
    result: FunnelResultRow,
    aggRow: Record<string, unknown>,
    i: number
  ): void {
    const numOrNull = (key: string): number | null =>
      aggRow[key] !== null ? Number(aggRow[key]) : null

    result.avgSecondsToConvert = numOrNull(`step_${i}_avg_seconds`)
    result.minSecondsToConvert = numOrNull(`step_${i}_min_seconds`)
    result.maxSecondsToConvert = numOrNull(`step_${i}_max_seconds`)

    // Median/P90 may be null for databases that don't support PERCENTILE_CONT
    if (aggRow[`step_${i}_median_seconds`] !== undefined) {
      result.medianSecondsToConvert = numOrNull(`step_${i}_median_seconds`)
    }
    if (aggRow[`step_${i}_p90_seconds`] !== undefined) {
      result.p90SecondsToConvert = numOrNull(`step_${i}_p90_seconds`)
    }
  }

  /**
   * Extract cube names referenced in step filters
   */
  private extractFilterCubeNames(step: FunnelStep): Set<string> {
    const cubeNames = new Set<string>()

    if (!step.filter) return cubeNames

    const filters = Array.isArray(step.filter) ? step.filter : [step.filter]

    const extractFromFilter = (filter: Filter) => {
      // Handle logical filters (server { and/or } and client { type, filters })
      const group = asGroupFilter(filter)
      if ('and' in filter && filter.and) {
        for (const subFilter of filter.and) {
          extractFromFilter(subFilter as Filter)
        }
      } else if ('or' in filter && filter.or) {
        for (const subFilter of filter.or) {
          extractFromFilter(subFilter as Filter)
        }
      } else if (group) {
        for (const subFilter of group.filters) {
          extractFromFilter(subFilter)
        }
      } else if ('member' in filter) {
        // Simple filter
        const [cubeName] = (filter as FilterCondition).member.split('.')
        cubeNames.add(cubeName)
      }
    }

    for (const filter of filters) {
      extractFromFilter(filter)
    }

    return cubeNames
  }

  /**
   * Resolve steps with their cube, SQL expressions, and filter conditions
   */
  private resolveSteps(
    config: FunnelQueryConfig,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): ResolvedStep[] {
    const resolver = new JoinPathResolver(cubes)

    return config.steps.map((step, index) => {
      const cube = this.resolveCubeForStep(step, config, cubes)
      const bindingKeyExpr = this.resolveBindingKey(config, cube, context)
      const timeExpr = this.resolveTimeDimension(config, cube, context)
      const filterConditions = this.buildStepFilters(step, cube, cubes, context)

      // Find cubes that need to be JOINed for cross-cube filters
      const filterCubeNames = this.extractFilterCubeNames(step)
      const joinedCubes: JoinedCubeInfo[] = []

      for (const filterCubeName of filterCubeNames) {
        if (filterCubeName !== cube.name) {
          const filterCube = cubes.get(filterCubeName)
          if (filterCube) {
            // Filters on two cubes can share the first joins of their paths
            for (const { toCube, joinDef } of resolver.findPath(cube.name, filterCubeName) ?? []) {
              const joinedCube = cubes.get(toCube)
              if (joinedCube && !joinedCubes.some(joined => joined.cube === joinedCube)) {
                joinedCubes.push({ cube: joinedCube, joinDef })
              }
            }
          }
        }
      }

      return {
        name: step.name,
        index,
        cube,
        bindingKeyExpr,
        timeExpr,
        filterConditions,
        timeToConvert: step.timeToConvert,
        joinedCubes
      }
    })
  }

  /**
   * Resolve the cube for a step
   */
  private resolveCubeForStep(
    step: FunnelStep,
    config: FunnelQueryConfig,
    cubes: Map<string, Cube>
  ): Cube {
    // Multi-cube step specifies cube directly
    if ('cube' in step && step.cube) {
      const cube = cubes.get(step.cube)
      if (!cube) {
        throw new Error(t('server.errors.funnel.cubeNotFoundForStep', { cube: step.cube }))
      }
      return cube
    }

    // Single-cube funnel - derive cube from binding key
    if (typeof config.bindingKey === 'string') {
      const [cubeName] = config.bindingKey.split('.')
      const cube = cubes.get(cubeName)
      if (!cube) {
        throw new Error(t('server.errors.funnel.cubeNotFoundForBindingKey', { bindingKey: config.bindingKey }))
      }
      return cube
    }

    throw new Error(t('server.errors.funnel.cannotResolveCubeForStep'))
  }

  /**
   * Resolve binding key expression for a cube
   */
  private resolveBindingKey(
    config: FunnelQueryConfig,
    cube: Cube,
    context: QueryContext
  ): SQL {
    return resolveBindingKeyExpr(config.bindingKey, cube, context, bindingKeyErrorsForPrefix('server.errors.funnel'))
  }

  /**
   * Resolve time dimension expression for a cube
   */
  private resolveTimeDimension(
    config: FunnelQueryConfig,
    cube: Cube,
    context: QueryContext
  ): SQL {
    const time = resolveTimeDimensionExpr(config.timeDimension, cube, context, 'server.errors.funnel')
    const member = typeof config.timeDimension === 'string'
      ? config.timeDimension
      : config.timeDimension.find(mapping => mapping.cube === cube.name)?.dimension
    const declared = cube.dimensions[member?.split('.')[1] ?? '']?.sql
    const column = typeof declared === 'function' ? declared(context) : declared
    // The SQLite adapter does time arithmetic in seconds
    return is(column, SQLiteTimestamp) && column.mode === 'timestamp_ms' ? sql`(${time} / 1000.0)` : time
  }

  /**
   * Build filter conditions for a step
   * @param step - The funnel step
   * @param baseCube - The step's primary cube
   * @param cubes - All cubes available for cross-cube filtering
   * @param context - Query context with security context
   */
  private buildStepFilters(
    step: FunnelStep,
    baseCube: Cube,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): SQL[] {
    if (!step.filter) {
      return []
    }

    const filters = Array.isArray(step.filter) ? step.filter : [step.filter]
    const conditions: SQL[] = []

    for (const filter of filters) {
      const condition = this.buildFilterCondition(filter, baseCube, cubes, context)
      if (condition) {
        conditions.push(condition)
      }
    }

    return conditions
  }

  /**
   * Build a single filter condition
   * @param filter - The filter to build
   * @param baseCube - The step's primary cube
   * @param cubes - All cubes available for cross-cube filtering
   * @param context - Query context with security context
   */
  private buildFilterCondition(
    filter: Filter,
    baseCube: Cube,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): SQL | null {
    // Handle logical filters - support both server format ({ and: [...] }) and client format ({ type: 'and', filters: [...] })
    const isServerLogicalFilter = 'and' in filter || 'or' in filter
    const group = asGroupFilter(filter)

    if (isServerLogicalFilter || group) {
      return this.buildLogicalFilterCondition(filter, group, baseCube, cubes, context)
    }

    return this.buildSimpleFilterCondition(filter as FilterCondition, baseCube, cubes, context)
  }

  /** Combine a logical/group filter's sub-conditions into a single SQL condition. */
  private buildLogicalFilterCondition(
    filter: Filter,
    group: GroupFilterParts | null,
    baseCube: Cube,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): SQL | null {
    let isAndFilter: boolean
    let filterList: Filter[]

    if (group) {
      // Client format: { type: 'and' | 'or', filters: [...] }
      isAndFilter = group.isAnd
      filterList = group.filters
    } else {
      // Server format: { and: [...] } or { or: [...] }
      const logicalFilter = filter as LogicalFilter
      isAndFilter = 'and' in logicalFilter && !!logicalFilter.and
      filterList = logicalFilter.and || logicalFilter.or || []
    }

    const subConditions: SQL[] = []
    for (const subFilter of filterList) {
      const condition = this.buildFilterCondition(subFilter, baseCube, cubes, context)
      if (condition) {
        subConditions.push(condition)
      }
    }

    if (subConditions.length === 0) return null
    if (subConditions.length === 1) return subConditions[0]

    return isAndFilter
      ? and(...subConditions) as SQL
      : sql`(${sql.join(subConditions, sql` OR `)})`
  }

  /** Build a simple (member) filter condition, validating values and cross-cube join paths. */
  private buildSimpleFilterCondition(
    simpleFilter: FilterCondition,
    baseCube: Cube,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): SQL | null {
    const [filterCubeName, dimName] = simpleFilter.member.split('.')

    // For date range filters with dateRange property, empty values is OK
    // The FilterBuilder handles dateRange properly
    const hasDateRange = simpleFilter.dateRange !== undefined
    const needsValues = !NO_VALUE_FILTER_OPERATORS.has(simpleFilter.operator) && !hasDateRange
    // An explicit empty equals list matches no row, as the FilterBuilder builds it
    const emptyEquals = simpleFilter.operator === 'equals' && Array.isArray(simpleFilter.values) && simpleFilter.values.length === 0

    // Skip filters with empty or undefined values (except for no-value operators and dateRange filters)
    if (needsValues && !emptyEquals &&(!simpleFilter.values || simpleFilter.values.length === 0 || simpleFilter.values[0] === undefined || simpleFilter.values[0] === '')) {
      return null
    }

    // Resolve the cube for the filter - support cross-cube filtering
    const filterCube = cubes.get(filterCubeName)
    if (!filterCube) {
      // Cube not found in available cubes
      return null
    }

    // If filtering on a different cube, check if join path exists
    if (filterCubeName !== baseCube.name) {
      const resolver = new JoinPathResolver(cubes)
      const joinPath = resolver.findPath(baseCube.name, filterCubeName)
      if (!joinPath || joinPath.length === 0) {
        // No join path exists - cannot filter on this cube.
        // Match flow/retention: silently drop this filter condition by returning null.
        return null
      }
      // Note: The actual JOIN for cross-cube filters is handled in buildStepCTE
    }

    const dimension = filterCube.dimensions?.[dimName]
    if (!dimension) return null

    return this.filterBuilder.buildDimensionFilter(dimension, context, simpleFilter)
  }

  /**
   * Build CTE for a single step using Drizzle's $with() pattern
   *
   * For step 0 (entry point): queries raw data directly
   * For subsequent steps: joins to the previous step CTE to enforce sequential progression
   *
   * This implements the industry-standard "sequential CTEs" pattern where each step
   * only includes binding_keys that successfully completed the previous step.
   *
   * @param step - The resolved step configuration
   * @param context - Query context with security context
   * @param previousStepCTE - Reference to the previous step's CTE (undefined for step 0)
   * @param firstStepCTE - Reference to step 0's CTE (undefined for step 0)
   * @param globalTimeWindow - Longest time from the first step to this one
   */
  private buildStepCTE(
    step: ResolvedStep,
    context: QueryContext,
    previousStepCTE?: WithSubquery,
    firstStepCTE?: WithSubquery,
    globalTimeWindow?: string
  ): WithSubquery {
    if (step.index === 0) {
      // First step: query raw data (entry point)
      return this.buildFirstStepCTE(step, context)
    }

    // Subsequent steps: join to previous step CTE
    return this.buildSubsequentStepCTE(step, context, previousStepCTE!, firstStepCTE!, globalTimeWindow)
  }

  /**
   * Build CTE for the first step (step 0) - entry point
   *
   * Queries raw data directly with security context and step filters.
   * Gets the first occurrence per binding key.
   */
  private buildFirstStepCTE(
    step: ResolvedStep,
    context: QueryContext
  ): WithSubquery {
    const alias = `step_${step.index}`

    // Get cube base with security context
    const cubeBase = resolveCubeBase(step.cube, context)

    // Combine security context with step filters
    const whereConditions: SQL[] = []
    if (cubeBase.where) {
      whereConditions.push(cubeBase.where)
    }
    whereConditions.push(...step.filterConditions)

    // Build the step CTE query
    let stepQuery: any = context.db
      .select({
        binding_key: sql`${step.bindingKeyExpr}`.as('binding_key'),
        step_time: sql`MIN(${step.timeExpr})`.as('step_time')
      })
      .from(cubeBase.from)
    stepQuery = applyBaseJoins(stepQuery, cubeBase)

    // Add JOINs for cross-cube filters
    stepQuery = this.addCrossJoinsToQuery(stepQuery, step, context)

    // Apply WHERE conditions
    if (whereConditions.length > 0) {
      stepQuery = stepQuery.where(combineWhere(whereConditions))
    }

    // Group by binding key
    stepQuery = stepQuery.groupBy(step.bindingKeyExpr)

    return context.db.$with(alias).as(stepQuery)
  }

  /**
   * Build CTE for subsequent steps (step 1+) - joins to previous step
   *
   * This is the key to the sequential funnel pattern:
   * - INNER JOINs to the previous step CTE (only includes binding_keys that completed previous step)
   * - Applies temporal constraints (must occur after previous step)
   * - Applies step-specific filters and time-to-convert windows
   *
   * This automatically ensures monotonically decreasing counts.
   */
  private buildSubsequentStepCTE(
    step: ResolvedStep,
    context: QueryContext,
    previousStepCTE: WithSubquery,
    firstStepCTE: WithSubquery,
    globalTimeWindow: string | undefined
  ): WithSubquery {
    const alias = `step_${step.index}`
    const prevStepAlias = `step_${step.index - 1}`

    // Get cube base with security context
    const cubeBase = resolveCubeBase(step.cube, context)

    // Combine security context with step filters
    const whereConditions: SQL[] = []
    if (cubeBase.where) {
      whereConditions.push(cubeBase.where)
    }
    whereConditions.push(...step.filterConditions)

    // Temporal constraint: must occur after previous step
    // Reference the previous step by its CTE alias (step_0, step_1, etc.)
    const prevStepTimeRef = sql`${sql.identifier(prevStepAlias)}.step_time`
    let temporalConstraint: SQL = sql`${step.timeExpr} > ${prevStepTimeRef}`

    // Add time-to-convert window if specified
    if (step.timeToConvert) {
      const windowEnd = this.databaseAdapter.buildDateAddInterval(prevStepTimeRef, step.timeToConvert)
      temporalConstraint = sql`${temporalConstraint} AND ${step.timeExpr} <= ${windowEnd}`
    }
    whereConditions.push(temporalConstraint)
    if (globalTimeWindow) {
      const windowEnd = this.databaseAdapter.buildDateAddInterval(sql`${sql.identifier('step_0')}.step_time`, globalTimeWindow)
      whereConditions.push(sql`${step.timeExpr} <= ${windowEnd}`)
    }

    // Build the step CTE query
    // INNER JOIN to previous step ensures only binding_keys that completed previous step are included
    // The CTE is referenced by its name (step_0, step_1, etc.)
    const events = context.db
      .select({
        binding_key: sql`${step.bindingKeyExpr}`.as('binding_key'),
        step_time: sql`MIN(${step.timeExpr})`.as('step_time')
      })
      .from(cubeBase.from)
    let stepQuery: any = applyBaseJoins(events, cubeBase)
      .innerJoin(
        previousStepCTE,
        sql`${step.bindingKeyExpr} = ${sql.identifier(prevStepAlias)}.binding_key`
      )

    // The total window starts at the first step, which is the previous step only for step 1
    if (globalTimeWindow && step.index > 1) {
      stepQuery = stepQuery.innerJoin(firstStepCTE, sql`${step.bindingKeyExpr} = ${sql.identifier('step_0')}.binding_key`)
    }

    // Add JOINs for cross-cube filters
    stepQuery = this.addCrossJoinsToQuery(stepQuery, step, context)

    // Apply WHERE conditions
    if (whereConditions.length > 0) {
      stepQuery = stepQuery.where(combineWhere(whereConditions))
    }

    // Group by binding key
    stepQuery = stepQuery.groupBy(step.bindingKeyExpr)

    return context.db.$with(alias).as(stepQuery)
  }

  /**
   * Helper to add cross-cube JOINs to a step query
   * Extracted to avoid duplication between first and subsequent step methods
   */
  private addCrossJoinsToQuery(
    stepQuery: any,
    step: ResolvedStep,
    context: QueryContext
  ): any {
    let query = stepQuery
    for (const { cube, joinDef } of step.joinedCubes) {
      const cubeBase = resolveCubeBase(cube, context)
      let joinCondition: SQL
      if (joinDef.relationship === 'belongsToMany' && joinDef.through) {
        const [toJunction, toCube] = expandBelongsToManyJoin(joinDef).junctionJoins
        const junctionSecurity = joinDef.through.securitySql ? resolveJunctionSecurity(joinDef.through.securitySql, context) : []
        query = query.leftJoin(joinRelation(toJunction.table), and(toJunction.condition, ...junctionSecurity.map(condition => conditionInJoin(condition, context))))
        joinCondition = toCube.condition
      } else {
        joinCondition = buildRegularJoinCondition(joinDef)
      }

      // In WHERE, a hidden row that matches would remove the event itself
      query = query.leftJoin(cubeJoinRelation(cubeBase), and(joinCondition, cubeBase.where && conditionInJoin(cubeBase.where, context)))
    }

    return query
  }

  /**
   * Build funnel results CTE that joins all step times for time metric calculation
   *
   * With the sequential CTE pattern, each step CTE already contains only the
   * binding_keys that successfully completed that step. This CTE simply joins
   * them together to enable time difference calculations.
   *
   * No CASE expressions needed - the temporal filtering is already done in each step CTE.
   */
  private buildFunnelResultsCTE(
    _stepCTEs: WithSubquery[],
    steps: ResolvedStep[],
    _config: FunnelQueryConfig,
    context: QueryContext
  ): WithSubquery {
    // Build SELECT fields - just the binding key and each step's time
    const selectFields: Record<string, SQL> = {
      binding_key: sql`s0.binding_key`,
      step_0_time: sql`s0.step_time`
    }

    // Add step times for subsequent steps
    for (let i = 1; i < steps.length; i++) {
      selectFields[`step_${i}_time`] = sql`s${sql.raw(String(i))}.step_time`
    }

    // Build FROM clause with LEFT JOINs
    // Start from step_0 and LEFT JOIN subsequent steps
    // We use LEFT JOIN so we keep all step_0 entries even if they didn't complete later steps
    let joinClause = sql`${sql.identifier('step_0')} s0`
    for (let i = 1; i < steps.length; i++) {
      joinClause = sql`${joinClause}
      LEFT JOIN ${sql.identifier(`step_${i}`)} s${sql.raw(String(i))} ON s0.binding_key = s${sql.raw(String(i))}.binding_key`
    }

    // Build complete SELECT statement
    const selectParts = Object.entries(selectFields).map(([alias, expr]) =>
      sql`${expr} AS ${sql.identifier(alias)}`
    )

    const joinQuery = sql`SELECT ${sql.join(selectParts, sql`, `)} FROM ${joinClause}`

    // Use the join query directly as the CTE body via sql.raw-style wrapping
    // This avoids a derived table (subquery in FROM) which Databend doesn't support
    return context.db.$with('funnel_joined').as(joinQuery)
  }

  /**
   * Build aggregation CTE with counts and optional time metrics
   *
   * OPTIMIZATION: Uses single-pass aggregation over funnel_joined CTE instead of
   * multiple scalar subqueries. This reduces table scans from 13+ to 1 for a typical
   * 3-step funnel with time metrics.
   *
   * - Step counts: COUNT(*) for step_0, COUNT(step_N_time) for subsequent steps
   * - Time metrics: Uses database-specific conditional aggregation (FILTER clause for
   *   PostgreSQL, CASE WHEN for MySQL/SQLite)
   * - Percentiles: Still use subqueries since PERCENTILE_CONT with FILTER is non-standard
   *
   * Important: All SQL fields must have explicit aliases via .as() for Drizzle
   * to properly reference them when selecting from the CTE
   */
  private buildAggregationCTE(
    funnelResultsCTE: WithSubquery,
    _stepCTEs: WithSubquery[],
    steps: ResolvedStep[],
    config: FunnelQueryConfig,
    context: QueryContext
  ): WithSubquery {
    // Build SELECT fields for single-pass aggregation over funnel_joined
    const selectFields: Record<string, any> = {}

    // Step counts using single-pass aggregation:
    // - step_0_count = COUNT(*) since funnel_joined contains all step_0 entries
    // - step_N_count = COUNT(step_N_time) counts non-NULL values (successful conversions)
    selectFields['step_0_count'] = sql`COUNT(*)`.as('step_0_count')
    for (let i = 1; i < steps.length; i++) {
      selectFields[`step_${i}_count`] = sql`COUNT(${sql.identifier(`step_${i}_time`)})`.as(`step_${i}_count`)
    }

    // Add time metrics if requested using conditional aggregation
    if (config.includeTimeMetrics) {
      for (let i = 1; i < steps.length; i++) {
        const currentStepTime = sql.identifier(`step_${i}_time`)
        const prevStepTime = sql.identifier(`step_${i - 1}_time`)

        // Time difference in seconds (only for rows where both times exist)
        const timeDiff = this.databaseAdapter.buildTimeDifferenceSeconds(
          sql`${currentStepTime}`,
          sql`${prevStepTime}`
        )

        // Condition for filtering: current step must be completed (non-NULL time)
        const condition = sql`${currentStepTime} IS NOT NULL`

        // Average time to convert using conditional aggregation (single-pass)
        selectFields[`step_${i}_avg_seconds`] = this.databaseAdapter
          .buildConditionalAggregation('avg', timeDiff, condition)
          .as(`step_${i}_avg_seconds`)

        // Min/Max time using conditional aggregation (single-pass)
        selectFields[`step_${i}_min_seconds`] = this.databaseAdapter
          .buildConditionalAggregation('min', timeDiff, condition)
          .as(`step_${i}_min_seconds`)
        selectFields[`step_${i}_max_seconds`] = this.databaseAdapter
          .buildConditionalAggregation('max', timeDiff, condition)
          .as(`step_${i}_max_seconds`)

        // Median/P90 (if supported) - keep subquery since PERCENTILE_CONT with FILTER is non-standard
        // Skip for databases that don't support percentile subqueries (e.g., DuckDB, Databend)
        const capabilities = this.databaseAdapter.getCapabilities()
        if (capabilities.supportsPercentileSubqueries) {
          const medianExpr = this.databaseAdapter.buildPercentile(timeDiff, 50)
          if (medianExpr) {
            selectFields[`step_${i}_median_seconds`] = sql`(SELECT ${medianExpr} FROM ${sql.identifier('funnel_joined')} WHERE ${currentStepTime} IS NOT NULL)`.as(`step_${i}_median_seconds`)
          }

          const p90Expr = this.databaseAdapter.buildPercentile(timeDiff, 90)
          if (p90Expr) {
            selectFields[`step_${i}_p90_seconds`] = sql`(SELECT ${p90Expr} FROM ${sql.identifier('funnel_joined')} WHERE ${currentStepTime} IS NOT NULL)`.as(`step_${i}_p90_seconds`)
          }
        }
      }
    }

    // Build aggregation query from funnel_joined CTE (single-pass)
    const aggQuery = context.db
      .select(selectFields)
      .from(funnelResultsCTE)

    return context.db.$with('funnel_metrics').as(aggQuery)
  }
}
