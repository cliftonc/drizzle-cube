/**
 * Logical Plan Builder
 *
 * Converts a SemanticQuery into a LogicalNode tree by composing
 * planner phases directly:
 *   1) cube usage analysis
 *   2) primary cube selection
 *   3) join planning
 *   4) CTE pre-aggregation planning
 *   5) warning generation
 *
 * This avoids legacy flat-plan wrappers and establishes the
 * logical plan as the primary planning representation.
 */

import type { Cube, QueryContext, PhysicalQueryPlan, QueryWarning, Measure, ExistenceJoin } from '../types/index.js'
import type { QueryAnalysis, PreAggregationAnalysis, PrimaryCubeAnalysis, JoinPathAnalysis } from '../types/analysis.js'
import type { SemanticQuery } from '../types/query.js'
import type { OptimiserEngineType } from './optimiser.js'
import type { LogicalPlanner } from './logical-planner.js'
import { hasPostAggregationWindows } from '../measure-classification.js'
import { t } from '../../i18n/runtime.js'
import {
  buildMeasureRefs,
  buildDimensionRefs,
  buildTimeDimensionRefs,
  buildLogicalSchema,
  buildCTESchema,
  toCubeRef
} from './schema-builder.js'
import type {
  LogicalNode,
  QueryNode,
  SimpleSource,
  CTEPreAggregate,
  KeysDeduplication,
  MultiFactMerge,
  MeasureRef,
  OrderByRef,
  JoinRef,
  LogicalSchema,
  ColumnRef,
  PlannedJoin
} from './types.js'
import { detectMultiFactMerge, multiFactFilterDiagnostic } from './multi-fact-merge.js'
import { refusal, type ValidationDiagnostic } from '../validation-diagnostic.js'
import { splitExistenceFilters, detachExistenceJoins, listExistenceJoins, followPreAggregations, multipliesRows, type ExistenceSplit } from './existence-joins.js'
import { deduplicationRowSource, measuredCubes } from './planner-utils.js'
import { buildOwnerAggregateSource, customJoinAggregateDiagnostic } from './aggregate-source.js'
import { resolveAggregateFallback, subtotalRequiresCte } from './related-aggregates.js'
import { incompleteLegacyRecordKey } from './record-key-deduplication.js'

/** The joins that lead from the primary cube to a cube in a join plan, in order. */
function routeTo(joins: PlannedJoin[], cubeName: string): PlannedJoin[] {
  const join = joins.find(candidate => candidate.target.name === cubeName)
  return join ? [...routeTo(joins, join.sourceCubeName), join] : []
}

/** True when two routes use the same join definitions in the same direction. */
function sameRoute(route: PlannedJoin[], other: PlannedJoin[]): boolean {
  return route.length === other.length && route.every((join, index) =>
    join.joinDef === other[index].joinDef && join.reversed === other[index].reversed &&
    join.sourceCubeName === other[index].sourceCubeName && join.target.name === other[index].target.name
  )
}

export interface LogicalPlanWithAnalysis {
  plan: QueryNode
  analysis: QueryAnalysis
}

interface PlanningPhases {
  cubeNames: string[]
  primaryCubeSelection: PrimaryCubeAnalysis
  primaryCube: Cube
  joinPaths: JoinPathAnalysis[]
  joinCubes: JoinRef[]
  existenceJoins?: ExistenceJoin[]
}

interface CandidatePlan {
  plan: QueryNode
  query: SemanticQuery
  phases: PlanningPhases
  sourceBuild: SourceBuildResult
}

type MeasureStrategy = 'simple' | 'keysDeduplication' | 'ctePreAggregateFallback' | 'multiFactMerge'

interface MeasureClassification {
  regular: MeasureRef[]
  multiplied: MeasureRef[]
  deduplicationSafe: MeasureRef[]
}

interface SourceBuildResult {
  source: LogicalNode
  strategy: MeasureStrategy
  classification: MeasureClassification
  preAggregationCTEs: NonNullable<PhysicalQueryPlan['preAggregationCTEs']>
  diagnostic?: ValidationDiagnostic
}

export class LogicalPlanBuilder {
  constructor(
    private readonly queryPlanner: LogicalPlanner,
    private readonly engine?: OptimiserEngineType
  ) {}

  /** Recheck the owner keys against the optimiser's selected measures and joined rows. */
  private rebindAggregateSource(original: QueryNode, optimised: QueryNode, query: SemanticQuery, cubes: Map<string, Cube>, ctx: QueryContext): SourceBuildResult | undefined {
    if (original.source === optimised.source && original.existenceJoins === optimised.existenceJoins &&
      original.measures === optimised.measures &&
      original.dimensions === optimised.dimensions && original.timeDimensions === optimised.timeDimensions &&
      original.filters === optimised.filters && original.ungrouped === optimised.ungrouped) return

    const source = optimised.source
    const carriesRecordGrain = (source.type === 'keysDeduplication' && source.joinBack) ||
      (source.type === 'simpleSource' && source.relatedAggregates)
    if (source !== original.source && !carriesRecordGrain) return
    const rows = source.type === 'keysDeduplication' && source.joinBack ? deduplicationRowSource(source) : source
    if (rows.type !== 'simpleSource' || (!rows.joins.length && !carriesRecordGrain)) return
    const primary = rows.primaryCube.cube
    const ctes = this.queryPlanner.buildPreAggregationCTEs(cubes, primary, rows.joins, query, ctx) ?? []
    const hasExistenceJoins = Boolean(optimised.existenceJoins?.length)
    return this.buildSourceFromPhases(primary, rows.joins, ctes, cubes, query, ctx,
      !hasExistenceJoins || ctes.length === 0, hasExistenceJoins)
  }

  /**
   * Build a logical plan from a semantic query.
   */
  plan(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext
  ): QueryNode {
    return this.planWithAnalysis(cubes, query, ctx).plan
  }

  /**
   * Build a logical plan and an explicit decision trace for dry-run/explain.
   * The analysis is produced from the same phase outputs used to build the plan.
   */
  planWithAnalysis(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext,
    optimise?: (plan: QueryNode) => { plan: QueryNode; query: SemanticQuery } | undefined
  ): LogicalPlanWithAnalysis {
    const unappliedFilter = multiFactFilterDiagnostic(query, cubes)
    if (unappliedFilter) {
      throw refusal(unappliedFilter)
    }

    const split = splitExistenceFilters(cubes, query, ctx)
    // A measured cube's own route to a filter-only cube applies only where that cube becomes an
    // existence check; otherwise the plan uses the routes it would use without that preference.
    let candidate: CandidatePlan | null = null
    if (split) {
      const measured = Array.from(measuredCubes(query))
      const routeTargets = new Set(Array.from(split.filtersByCube.keys()).filter(target => measured.some(name =>
        Object.values(cubes.get(name)?.joins ?? {}).some(join => join.preferredFor?.includes(target))
      )))
      candidate = (routeTargets.size > 0 ? this.planWithExistenceJoins(cubes, query, ctx, split, routeTargets) : null) ??
        this.planWithExistenceJoins(cubes, query, ctx, split, new Set())
    }
    const selected = candidate ?? this.planRowLevel(cubes, query, ctx)
    if (selected.sourceBuild.diagnostic) throw refusal(selected.sourceBuild.diagnostic)

    // Optimisers may change the grouping or eligibility. Finalise once, on
    // the chosen rows, so direct planning and execution check the same grain.
    const optimised = optimise?.(selected.plan)
    const effectiveQuery = optimised?.query ?? selected.query
    const rebound = optimised && this.rebindAggregateSource(selected.plan, optimised.plan, effectiveQuery, cubes, ctx)
    if (rebound?.diagnostic) throw refusal(rebound.diagnostic)
    const input = optimised?.plan ?? selected.plan
    const resolved = resolveAggregateFallback(rebound ? { ...input, source: rebound.source } : input, cubes, ctx, this.engine)
    const sourceBuild = rebound ?? selected.sourceBuild
    const merged = resolved.source.type === 'fullKeyAggregate'
    const preAggregationCTEs = merged ? [] : sourceBuild.preAggregationCTEs
    const plan = merged || rebound
      ? { ...resolved, warnings: this.queryPlanner.buildWarnings(effectiveQuery, preAggregationCTEs) }
      : resolved
    const analysis = this.analysePlan(cubes, effectiveQuery, selected.phases, plan, {
      ...sourceBuild, preAggregationCTEs, strategy: merged ? 'multiFactMerge' : sourceBuild.strategy
    })
    return { plan, analysis }
  }

  /**
   * Plan a query that joins every cube it names.
   *
   * @param cubes - Every registered cube
   * @param query - Query to plan
   * @param ctx - Query context
   * @returns The plan and its decision trace
   * @throws Error when the query names no cube or the primary cube is missing
   */
  private planRowLevel(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext
  ): CandidatePlan {
    const cubeNames = Array.from(this.queryPlanner.analyzeCubeUsage(query))
    if (cubeNames.length === 0) {
      throw new Error(t('server.errors.noCubesInQuery'))
    }

    const primaryCubeSelection = this.queryPlanner.analyzePrimaryCube(cubeNames, query, cubes)
    const primaryCubeName = primaryCubeSelection.selectedCube
    const primaryCube = cubes.get(primaryCubeName)
    if (!primaryCube) {
      throw new Error(t('server.errors.primaryCubeNotFound', { cubeName: primaryCubeName }))
    }

    const cubesToJoin = cubeNames.filter(name => name !== primaryCubeName)
    const joinPaths = cubesToJoin.map(targetCube =>
      this.queryPlanner.analyzeJoinPathForTarget(cubes, primaryCubeName, targetCube, query)
    )

    const joinCubes =
      cubeNames.length > 1
        ? this.queryPlanner.buildJoinPlanForPrimary(cubes, primaryCube, cubeNames, ctx, query)
        : []

    return this.assemblePlan(cubes, query, ctx, { cubeNames, primaryCubeSelection, primaryCube, joinPaths, joinCubes })
  }

  /**
   * Plan a query whose filter-only cubes become existence joins: the primary
   * cube comes from the cubes the query uses and must be the cube the
   * row-level plan starts from, and the join plan over every cube it names
   * can detach multiplying subtrees used only for filtering.
   *
   * @param cubes - Every registered cube
   * @param requestedQuery - Query as the caller sent it
   * @param ctx - Query context
   * @param split - Filters on filter-only cubes taken out of the query
   * @param existenceCubes - Filter-only cubes a measured cube may reach by its own preferred route
   * @returns The plan and its decision trace, or null when the query names no used cube, the row-level plan starts from another cube, a filter-only cube is unreachable, needs a row-level join or would lose a restriction of a row-level pre-aggregation, or the plan reads a pre-aggregated, keys-deduplicated or multi-fact source
   */
  private planWithExistenceJoins(
    cubes: Map<string, Cube>,
    requestedQuery: SemanticQuery,
    ctx: QueryContext,
    split: ExistenceSplit,
    existenceCubes: Set<string>
  ): CandidatePlan | null {
    const usedCubes = Array.from(this.queryPlanner.analyzeCubeUsage(split.query))
    if (usedCubes.length === 0) {
      return null
    }

    const primaryCubeSelection = this.queryPlanner.analyzePrimaryCube(usedCubes, split.query, cubes)
    const primaryCubeName = primaryCubeSelection.selectedCube
    const primaryCube = cubes.get(primaryCubeName)
    if (!primaryCube) {
      return null
    }

    const cubeNames = Array.from(this.queryPlanner.analyzeCubeUsage(requestedQuery))
    const rowLevelPrimary = this.queryPlanner.analyzePrimaryCube(cubeNames, requestedQuery, cubes)
    if (rowLevelPrimary.selectedCube !== primaryCubeName) {
      return null
    }
    const analyzeJoinPaths = (routeCubes: Set<string>) => cubeNames
      .filter(name => name !== primaryCubeName)
      .map(targetCube => this.queryPlanner.analyzeJoinPathForTarget(cubes, primaryCubeName, targetCube, requestedQuery, routeCubes))
    const joinPaths = analyzeJoinPaths(existenceCubes)
    if (joinPaths.some(path => !path.pathFound)) {
      return null
    }

    const plannedJoins = this.queryPlanner.buildJoinPlanForPrimary(cubes, primaryCube, cubeNames, ctx, requestedQuery, existenceCubes)
    const legacyJoins = existenceCubes.size > 0
      ? this.queryPlanner.buildJoinPlanForPrimary(cubes, primaryCube, cubeNames, ctx, requestedQuery)
      : plannedJoins
    // A measured cube's own route to a filter-only cube applies only when every cube whose route
    // changes is such a target. Every other cube, including cubes that measures read, keeps its
    // route, so nothing row-level hangs below a moved target and it becomes an existence check.
    let moved: string[] = []
    if (existenceCubes.size > 0) {
      const routedCubes = new Set([...cubeNames, ...split.usedCubes])
      moved = Array.from(routedCubes).filter(name => !sameRoute(routeTo(plannedJoins, name), routeTo(legacyJoins, name)))
      const measured = measuredCubes(requestedQuery)
      const followsMeasuredRoute = (name: string) => existenceCubes.has(name) && routeTo(plannedJoins, name).some(join =>
        !join.reversed && measured.has(join.sourceCubeName) && (join.joinDef.preferredFor?.includes(name) ?? false)
      )
      if (moved.length === 0 || !moved.every(followsMeasuredRoute)) {
        return null
      }
    }
    const preAggregate = (joins: PlannedJoin[]) => this.queryPlanner.buildPreAggregationCTEs(
      cubes, primaryCube, joins, requestedQuery, ctx
    ) ?? []
    const multiplying = plannedJoins.some(multipliesRows)
    const rowLevelPreAggregations = multiplying ? preAggregate(plannedJoins) : []
    const detached = detachExistenceJoins(primaryCube, plannedJoins, split.usedCubes, split.filtersByCube, rowLevelPreAggregations, ctx, moved)
    if (!detached) {
      if (existenceCubes.size > 0) return null
      return this.assemblePlan(cubes, requestedQuery, ctx, {
        cubeNames, primaryCubeSelection: rowLevelPrimary, primaryCube, joinPaths, joinCubes: plannedJoins
      })
    }
    const detachedJoins = listExistenceJoins(detached.existenceJoins)
    if (moved.some(name => !detachedJoins.some(join => join.cube.name === name))) return null
    const existenceJoins = followPreAggregations(
      cubes, legacyJoins, detached.existenceJoins,
      multiplying && plannedJoins === legacyJoins ? rowLevelPreAggregations : preAggregate(legacyJoins)
    )
    if (!existenceJoins) return null

    const query: SemanticQuery = { ...split.query, filters: [...(split.query.filters ?? []), ...detached.rowLevelFilters] }
    const planned = this.assemblePlan(cubes, query, ctx, {
      cubeNames,
      primaryCubeSelection,
      primaryCube,
      joinPaths,
      joinCubes: detached.joins,
      existenceJoins
    })
    const { preAggregationCTEs, strategy: measureStrategy, diagnostic } = planned.sourceBuild
    const source = planned.plan.source
    const testsExistenceOnRows = measureStrategy === 'simple' || measureStrategy === 'ctePreAggregateFallback' ||
      (source.type === 'keysDeduplication' && source.joinBack)
    return !diagnostic && preAggregationCTEs.length === 0 && testsExistenceOnRows ? planned : null
  }

  private assemblePlan(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext,
    phases: PlanningPhases
  ): CandidatePlan {
    const { cubeNames, primaryCube, joinCubes, existenceJoins } = phases
    const plannedCTEs: NonNullable<PhysicalQueryPlan['preAggregationCTEs']> =
      cubeNames.length > 1
        ? (this.queryPlanner.buildPreAggregationCTEs(cubes, primaryCube, joinCubes, query, ctx) ?? [])
        : []

    const sourceBuild = this.buildSourceFromPhases(
      primaryCube,
      joinCubes,
      plannedCTEs,
      cubes,
      query,
      ctx,
      !existenceJoins?.length || plannedCTEs.length === 0,
      Boolean(existenceJoins?.length)
    )
    const { source, preAggregationCTEs } = sourceBuild
    const warnings = this.queryPlanner.buildWarnings(query, preAggregationCTEs)

    const plan: QueryNode = {
      ...this.buildQueryNode(source, query, cubes, warnings),
      ...(existenceJoins && { existenceJoins })
    }
    return { plan, query, phases, sourceBuild }
  }

  private analysePlan(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    phases: PlanningPhases,
    plan: QueryNode,
    sourceBuild: SourceBuildResult
  ): QueryAnalysis {
    const { cubeNames, primaryCubeSelection, joinPaths, joinCubes } = phases
    const { source, warnings, existenceJoins } = plan
    const { preAggregationCTEs } = sourceBuild
    const preAggregations = this.buildPreAggregationAnalysis(preAggregationCTEs)

    const cubesInQuery = new Map<string, Cube>()
    for (const name of cubeNames) {
      const cube = cubes.get(name)
      if (cube) {
        cubesInQuery.set(name, cube)
      }
    }

    const hasWindowFunctions = hasPostAggregationWindows(
      query.measures ?? [],
      cubesInQuery
    )

    const analysisWarnings = [
      ...joinPaths.filter(path => !path.pathFound && path.error).map(path => path.error!),
      ...warnings.map(warning => warning.message)
    ]

    return {
      timestamp: new Date().toISOString(),
      cubeCount: cubeNames.length,
      cubesInvolved: [...cubeNames].sort(),
      primaryCube: primaryCubeSelection,
      joinPaths,
      preAggregations,
      querySummary: {
        queryType:
          preAggregationCTEs.length > 0
            ? 'multi_cube_cte'
            : cubeNames.length > 1
              ? 'multi_cube_join'
              : 'single_cube',
        measureStrategy: sourceBuild.strategy,
        joinCount: joinCubes.length,
        cteCount: preAggregationCTEs.length,
        hasPreAggregation: preAggregationCTEs.length > 0,
        hasWindowFunctions
      },
      warnings: analysisWarnings.length > 0 ? analysisWarnings : undefined,
      planningTrace: {
        steps: [
          {
            phase: 'cube_usage',
            decision: `Identified ${cubeNames.length} cube${cubeNames.length === 1 ? '' : 's'} from query members`,
            details: { cubesInvolved: [...cubeNames].sort() }
          },
          {
            phase: 'primary_cube_selection',
            decision: `Selected '${primaryCubeSelection.selectedCube}' as primary cube (${primaryCubeSelection.reason})`,
            details: {
              selectedCube: primaryCubeSelection.selectedCube,
              reason: primaryCubeSelection.reason,
              candidates: primaryCubeSelection.candidates?.map(candidate => candidate.cubeName)
            }
          },
          {
            phase: 'join_planning',
            decision: `Planned ${joinCubes.length} join${joinCubes.length === 1 ? '' : 's'}`,
            details: {
              joinCount: joinCubes.length,
              joinTargets: joinCubes.map(join => join.target.name),
              existenceJoinTargets: existenceJoins && listExistenceJoins(existenceJoins).map(join => join.cube.name),
              pathSelection: joinPaths.map(path => ({
                targetCube: path.targetCube,
                strategy: path.selection?.strategy,
                selectedRank: path.selection?.selectedRank,
                selectedScore: path.selection?.selectedScore
              }))
            }
          },
          {
            phase: 'cte_planning',
            decision: `Planned ${preAggregationCTEs.length} pre-aggregation CTE${preAggregationCTEs.length === 1 ? '' : 's'}`,
            details: {
              cteCount: preAggregationCTEs.length,
              cubes: preAggregationCTEs.map(cte => cte.cube.name)
            }
          },
          {
            phase: 'measure_strategy',
            decision: `Selected '${sourceBuild.strategy}' measure strategy`,
            details: {
              strategy: sourceBuild.strategy,
              regularMeasures: sourceBuild.classification.regular.map(measure => measure.name),
              multipliedMeasures: sourceBuild.classification.multiplied.map(measure => measure.name),
              deduplicationSafeMeasures: sourceBuild.classification.deduplicationSafe.map(measure => measure.name),
              sourceType: source.type
            }
          },
          {
            phase: 'warnings',
            decision: warnings.length > 0
              ? `Generated ${warnings.length} planning warning${warnings.length === 1 ? '' : 's'}`
              : 'No planning warnings generated',
            details: {
              warningCodes: warnings.map(warning => warning.code)
            }
          }
        ]
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Source node construction
  // ---------------------------------------------------------------------------

  private buildSourceFromPhases(
    primaryCube: Cube,
    joinCubes: JoinRef[],
    preAggregationCTEs: NonNullable<PhysicalQueryPlan['preAggregationCTEs']>,
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext,
    allowRecordDeduplication: boolean,
    hasExistenceJoins = false
  ): SourceBuildResult {
    const multiFactSource = this.tryBuildMultiFactMergeSource(query, cubes, ctx)
    if (multiFactSource) {
      const measures = buildMeasureRefs(query, cubes)
      const classification: MeasureClassification = {
        regular: measures,
        multiplied: [],
        deduplicationSafe: []
      }
      return {
        source: multiFactSource,
        strategy: 'multiFactMerge',
        classification,
        preAggregationCTEs
      }
    }

    const simpleSource = this.buildSimpleSourceFromPhases(
      primaryCube,
      joinCubes,
      preAggregationCTEs,
      cubes,
      query
    )

    const classification = this.classifyMeasuresForStrategy(
      simpleSource.schema.measures,
      primaryCube,
      joinCubes,
      preAggregationCTEs
    )
    const strategy = this.selectMeasureStrategy(classification, query, cubes)

    if (allowRecordDeduplication) {
      const aggregate = buildOwnerAggregateSource(simpleSource, {
        primaryCube, joins: joinCubes, preAggregations: preAggregationCTEs, cubes, query, context: ctx, engine: this.engine
      }, strategy === 'keysDeduplication', hasExistenceJoins)
      if (aggregate) {
        if ('diagnostic' in aggregate) return { source: simpleSource, strategy, classification, preAggregationCTEs, ...aggregate }
        return { classification, ...aggregate }
      }
    }

    if (strategy === 'keysDeduplication') {
      const owner = classification.multiplied[0].cube.cube
      const diagnostic = incompleteLegacyRecordKey(owner, ctx, this.engine, classification.multiplied.map(({ name }) => name))
      const subtotal = simpleSource.ctes.find(cte => cte.cube.name === owner.name && cte.cteReason === 'fanOutPrevention')
      if (subtotal && subtotalRequiresCte(subtotal, simpleSource, query, classification.regular, ctx, this.engine)) {
        return { source: simpleSource, strategy: 'ctePreAggregateFallback', classification, preAggregationCTEs, diagnostic }
      }
      const source = diagnostic ? simpleSource : this.buildKeysDeduplicationSource(simpleSource, classification)
      return { source, strategy, classification, preAggregationCTEs, diagnostic }
    }

    const diagnostic = !query.ungrouped && strategy === 'ctePreAggregateFallback'
      ? customJoinAggregateDiagnostic(simpleSource, classification.multiplied)
      : undefined
    return { source: simpleSource, strategy, classification, preAggregationCTEs, diagnostic }
  }

  private buildSimpleSourceFromPhases(
    primaryCube: Cube,
    joinCubes: JoinRef[],
    preAggregationCTEs: NonNullable<PhysicalQueryPlan['preAggregationCTEs']>,
    cubes: Map<string, Cube>,
    query: SemanticQuery
  ): SimpleSource {
    const primaryCubeRef = toCubeRef(primaryCube)

    // Join cubes are already symbolic JoinRefs (emitted by JoinPlanner).
    const joins: JoinRef[] = joinCubes

    // Convert pre-aggregation CTEs
    const ctes: CTEPreAggregate[] = preAggregationCTEs.map(cteInfo => {
      const cubeRef = toCubeRef(cteInfo.cube)
      return {
        type: 'ctePreAggregate' as const,
        schema: buildCTESchema(cteInfo, cubes),
        cube: cubeRef,
        alias: cteInfo.alias,
        cteAlias: cteInfo.cteAlias,
        joinKeys: cteInfo.joinKeys,
        measures: cteInfo.measures,
        propagatingFilters: cteInfo.propagatingFilters,
        downstreamJoinKeys: cteInfo.downstreamJoinKeys,
        intermediateJoins: cteInfo.intermediateJoins,
        cteType: cteInfo.cteType ?? 'aggregate',
        cteReason: cteInfo.cteReason ?? 'hasMany'
      }
    })

    // Build source schema
    const schema: LogicalSchema = buildLogicalSchema(query, cubes)

    return {
      type: 'simpleSource',
      schema,
      primaryCube: primaryCubeRef,
      joins,
      ctes
    }
  }

  /**
   * Detect and build multi-fact merge for star-schema style queries where:
   * - measures come from 2+ cubes
   * - all grouping dimensions/timeDimensions come from one shared dimension cube
   * - each measure cube directly belongsTo/hasOne that shared cube
   */
  private tryBuildMultiFactMergeSource(
    query: SemanticQuery,
    cubes: Map<string, Cube>,
    ctx: QueryContext
  ): MultiFactMerge | null {
    const merge = detectMultiFactMerge(query, cubes)
    if (!merge) {
      return null
    }
    const { measureCubeNames, sharedDimensionCubeName } = merge

    const sharedDimensions = buildDimensionRefs(query, cubes)
    const sharedTimeDimensions = buildTimeDimensionRefs(query, cubes)
    const schema: LogicalSchema = {
      measures: buildMeasureRefs(query, cubes),
      dimensions: sharedDimensions,
      timeDimensions: sharedTimeDimensions
    }

    const groupNodes: LogicalNode[] = []
    for (const measureCubeName of measureCubeNames) {
      const groupMeasures = (query.measures ?? []).filter(
        measure => measure.startsWith(`${measureCubeName}.`)
      )

      const allowedCubes = new Set<string>([measureCubeName, sharedDimensionCubeName])
      const groupQuery: SemanticQuery = {
        measures: groupMeasures,
        dimensions: query.dimensions,
        timeDimensions: query.timeDimensions,
        filters: this.projectFiltersToAllowedCubes(query.filters, allowedCubes)
      }

      const groupNode = this.buildGroupQueryNode(groupQuery, cubes, ctx)
      if (!groupNode) {
        return null
      }
      groupNodes.push(groupNode)
    }

    if (groupNodes.length < 2) {
      return null
    }

    return {
      type: 'multiFactMerge',
      schema,
      groups: groupNodes,
      sharedDimensions,
      mergeStrategy: 'fullJoin'
    }
  }

  private buildGroupQueryNode(
    query: SemanticQuery,
    cubes: Map<string, Cube>,
    ctx: QueryContext
  ): QueryNode | null {
    const cubeNames = Array.from(this.queryPlanner.analyzeCubeUsage(query))
    if (cubeNames.length === 0) {
      return null
    }

    const primaryCubeSelection = this.queryPlanner.analyzePrimaryCube(cubeNames, query, cubes)
    const primaryCube = cubes.get(primaryCubeSelection.selectedCube)
    if (!primaryCube) {
      return null
    }

    const joinCubes =
      cubeNames.length > 1
        ? this.queryPlanner.buildJoinPlanForPrimary(cubes, primaryCube, cubeNames, ctx, query)
        : []

    const preAggregationCTEs: NonNullable<PhysicalQueryPlan['preAggregationCTEs']> =
      cubeNames.length > 1
        ? (this.queryPlanner.buildPreAggregationCTEs(cubes, primaryCube, joinCubes, query, ctx) ?? [])
        : []

    const warnings = this.queryPlanner.buildWarnings(query, preAggregationCTEs)
    const sourceBuild = this.buildSourceFromPhases(
      primaryCube,
      joinCubes,
      preAggregationCTEs,
      cubes,
      query,
      ctx,
      false
    )

    return this.buildQueryNode(sourceBuild.source, query, cubes, warnings)
  }

  private projectFiltersToAllowedCubes(
    filters: SemanticQuery['filters'] | undefined,
    allowedCubes: Set<string>
  ): SemanticQuery['filters'] | undefined {
    if (!filters || filters.length === 0) {
      return undefined
    }

    const projected = filters
      .map(filter => this.projectFilterNodeToAllowedCubes(filter, allowedCubes))
      .filter((filter): filter is NonNullable<typeof filter> => Boolean(filter))

    return projected.length > 0 ? projected : undefined
  }

  private projectFilterNodeToAllowedCubes(
    filter: NonNullable<SemanticQuery['filters']>[number],
    allowedCubes: Set<string>
  ): NonNullable<SemanticQuery['filters']>[number] | null {
    if ('member' in filter) {
      const [cubeName] = filter.member.split('.')
      return cubeName && allowedCubes.has(cubeName) ? filter : null
    }

    if ('and' in filter) {
      const projectedAnd = (filter.and ?? [])
        .map(andFilter => this.projectFilterNodeToAllowedCubes(andFilter, allowedCubes))
        .filter((andFilter): andFilter is NonNullable<typeof andFilter> => Boolean(andFilter))

      if (projectedAnd.length === 0) return null
      if (projectedAnd.length === 1) return projectedAnd[0]
      return { and: projectedAnd }
    }

    if ('or' in filter) {
      const projectedOr = (filter.or ?? [])
        .map(orFilter => this.projectFilterNodeToAllowedCubes(orFilter, allowedCubes))
        .filter((orFilter): orFilter is NonNullable<typeof orFilter> => Boolean(orFilter))

      if (projectedOr.length === 0) return null
      if (projectedOr.length === 1) return projectedOr[0]
      return { or: projectedOr }
    }

    return null
  }

  private classifyMeasuresForStrategy(
    measures: MeasureRef[],
    primaryCube: Cube,
    joinCubes: JoinRef[],
    preAggregationCTEs: NonNullable<PhysicalQueryPlan['preAggregationCTEs']>
  ): MeasureClassification {
    const classification: MeasureClassification = {
      regular: [],
      multiplied: [],
      deduplicationSafe: []
    }

    const multipliedCubes = new Set(
      preAggregationCTEs
        .filter(cte => cte.cteReason === 'fanOutPrevention')
        .map(cte => cte.cube.name)
    )

    // A hasMany or belongsToMany join that is not pre-aggregated into a CTE
    // repeats each primary row once per matching target row. This happens when
    // the target cube only contributes filters or dimensions, so the primary
    // cube's own measures are multiplied as well.
    const preAggregatedCubes = new Set(preAggregationCTEs.map(cte => cte.cube.name))
    const primaryRowsFanOut = joinCubes.some(
      join =>
        (join.relationship === 'hasMany' || join.relationship === 'belongsToMany') &&
        !preAggregatedCubes.has(join.target.name)
    )
    if (primaryRowsFanOut) {
      multipliedCubes.add(primaryCube.name)
    }

    for (const measureRef of measures) {
      const cube = measureRef.cube.cube
      const measure = cube.measures?.[measureRef.localName]

      if (!measure || !multipliedCubes.has(cube.name)) {
        classification.regular.push(measureRef)
        continue
      }

      if (this.isDeduplicationSafeMeasure(measure)) {
        classification.deduplicationSafe.push(measureRef)
      } else {
        classification.multiplied.push(measureRef)
      }
    }

    return classification
  }

  private selectMeasureStrategy(
    classification: MeasureClassification,
    query: SemanticQuery,
    cubes: Map<string, Cube>
  ): MeasureStrategy {
    if (classification.multiplied.length === 0) {
      return 'simple'
    }

    const hasPrimaryKeysForAllMultiplied = classification.multiplied.every(
      measure => this.getPrimaryKeyColumns(measure.cube.cube).length > 0
    )

    if (
      hasPrimaryKeysForAllMultiplied &&
      this.isKeysDeduplicationExecutionSupported(classification, query, cubes)
    ) {
      return 'keysDeduplication'
    }

    return 'ctePreAggregateFallback'
  }

  /**
   * Initial execution scope for keys deduplication:
   * - exactly one multiplied cube
   * - all query measures belong to that cube
   * - only additive measure types currently handled by the physical keys path
   * - no measure filters (HAVING) in the query
   */
  private isKeysDeduplicationExecutionSupported(
    classification: MeasureClassification,
    query: SemanticQuery,
    cubes: Map<string, Cube>
  ): boolean {
    const multipliedCubeNames = new Set(
      classification.multiplied.map(measure => measure.cube.name)
    )

    if (multipliedCubeNames.size !== 1) {
      return false
    }

    const multipliedCubeName = Array.from(multipliedCubeNames)[0]
    const queryMeasures = query.measures ?? []
    if (queryMeasures.length === 0) {
      return false
    }

    const multipliedCube = cubes.get(multipliedCubeName)
    if (!multipliedCube) {
      return false
    }

    // Validate multiplied measures: must be additive types including min/max/avg
    for (const measureName of queryMeasures) {
      const [cubeName, localName] = measureName.split('.')
      if (cubeName !== multipliedCubeName) {
        // This is a regular (non-multiplied) measure — validate it can be
        // re-aggregated across keys CTE rows.
        const regularCube = cubes.get(cubeName)
        const regularMeasure = regularCube?.measures?.[localName]
        if (!regularMeasure) {
          return false
        }
        // Regular measures must be re-aggregatable in the keys CTE:
        // sum/count/number → SUM in outer, min → MIN, max → MAX
        // avg and countDistinct CANNOT be re-aggregated correctly
        if (!['sum', 'count', 'number', 'min', 'max'].includes(regularMeasure.type)) {
          return false
        }
        continue
      }

      const measure = multipliedCube.measures?.[localName]
      if (!measure) {
        return false
      }

      // Support additive base types and min/max/avg.
      if (!['sum', 'count', 'number', 'min', 'max', 'avg'].includes(measure.type)) {
        return false
      }
    }

    if (this.queryHasMeasureFilter(query, multipliedCubeName, multipliedCube)) {
      return false
    }

    return true
  }

  private queryHasMeasureFilter(
    query: SemanticQuery,
    cubeName: string,
    cube: Cube
  ): boolean {
    const hasMeasureMember = (member: string): boolean => {
      const [memberCube, localName] = member.split('.')
      return memberCube === cubeName && Boolean(cube.measures?.[localName])
    }

    const walk = (filters?: SemanticQuery['filters']): boolean => {
      if (!filters) return false
      for (const filter of filters) {
        if ('and' in filter) {
          if (walk(filter.and)) return true
          continue
        }
        if ('or' in filter) {
          if (walk(filter.or)) return true
          continue
        }
        if ('member' in filter && hasMeasureMember(filter.member)) {
          return true
        }
      }
      return false
    }

    return walk(query.filters)
  }

  private buildKeysDeduplicationSource(
    simpleSource: SimpleSource,
    classification: MeasureClassification
  ): KeysDeduplication {
    const joinOn = this.deduplicateColumnRefs(
      classification.multiplied.flatMap(measure =>
        this.getPrimaryKeyColumns(measure.cube.cube)
      )
    )

    const regularMeasures = classification.regular.length > 0
      ? classification.regular.map(m => m.name)
      : undefined

    return {
      type: 'keysDeduplication',
      schema: simpleSource.schema,
      keysSource: simpleSource,
      measureSource: simpleSource,
      joinOn,
      regularMeasures
    }
  }

  private isDeduplicationSafeMeasure(measure: Measure): boolean {
    return measure.type === 'countDistinct' || measure.type === 'countDistinctApprox'
  }

  private getPrimaryKeyColumns(cube: Cube): ColumnRef[] {
    const result: ColumnRef[] = []

    for (const [dimensionName, dimension] of Object.entries(cube.dimensions ?? {})) {
      if (!dimension.primaryKey || typeof dimension.sql === 'function') {
        continue
      }

      result.push({
        column: dimension.sql as any,
        alias: `${cube.name}.${dimensionName}`
      })
    }

    return result
  }

  private deduplicateColumnRefs(columns: ColumnRef[]): ColumnRef[] {
    const deduplicated = new Map<string, ColumnRef>()
    for (const column of columns) {
      const key = column.alias ?? String((column.column as any)?.name ?? '')
      if (!deduplicated.has(key)) {
        deduplicated.set(key, column)
      }
    }
    return Array.from(deduplicated.values())
  }

  private buildQueryNode(
    source: LogicalNode,
    query: SemanticQuery,
    cubes: Map<string, Cube>,
    warnings: QueryWarning[]
  ): QueryNode {
    const schema: LogicalSchema = buildLogicalSchema(query, cubes)
    const { measures, dimensions, timeDimensions } = schema
    const orderBy = this.buildOrderByRefs(query)
    const filters = query.filters ?? []

    return {
      type: 'query',
      schema,
      source,
      dimensions,
      measures,
      filters,
      timeDimensions,
      orderBy,
      limit: query.limit,
      offset: query.offset,
      ungrouped: query.ungrouped,
      warnings
    }
  }

  private buildPreAggregationAnalysis(
    preAggregationCTEs: NonNullable<PhysicalQueryPlan['preAggregationCTEs']>
  ): PreAggregationAnalysis[] {
    return preAggregationCTEs.map(cte => ({
      cubeName: cte.cube.name,
      cteAlias: cte.cteAlias,
      reason:
        cte.cteReason === 'fanOutPrevention'
          ? `Potential fan-out from hasMany joins - pre-aggregate ${cte.cube.name} to preserve correctness`
          : `hasMany relationship requires pre-aggregation for ${cte.cube.name}`,
      reasonType: cte.cteReason,
      measures: cte.measures,
      joinKeys: cte.joinKeys.map(joinKey => ({
        sourceColumn: joinKey.sourceColumn,
        targetColumn: joinKey.targetColumn
      })),
      cteType: cte.cteType
    }))
  }

  // ---------------------------------------------------------------------------
  // Reference builders
  // ---------------------------------------------------------------------------

  private buildOrderByRefs(query: SemanticQuery): OrderByRef[] {
    if (!query.order) return []

    return Object.entries(query.order).map(([name, direction]) => ({
      name,
      direction
    }))
  }

}
