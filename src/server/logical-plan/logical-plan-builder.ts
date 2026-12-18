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
import { ownsColumn, resolveCubeBase } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import type { LogicalPlanner } from './logical-planner.js'
import { hasPostAggregationWindows, measureForFilter, selectWindowMembers, withFormulaTotals } from '../measure-classification.js'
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
import { refusal } from '../validation-diagnostic.js'
import { splitExistenceFilters, detachExistenceJoins, listExistenceJoins, multipliesRows, type ExistenceSplit } from './existence-joins.js'
import { hasInverseKeys, measuredCubes, routeTo } from './planner-utils.js'
import { filtersAssignments, joinsParentThenItsCollections } from './optional-assignment.js'

/** True when two routes use the same join definitions in the same direction. */
function sameRoute(route: PlannedJoin[], other: PlannedJoin[]): boolean {
  return route.length === other.length && route.every((join, index) =>
    join.joinDef === other[index].joinDef && join.reversed === other[index].reversed &&
    join.sourceCubeName === other[index].sourceCubeName && join.target.name === other[index].target.name
  )
}

/**
 * For totals and groups defined by the parent, starting from optional
 * assignments loses unassigned records and their other children.
 */
function optionalAssignmentParent(source: Cube, joins: PlannedJoin[], query: SemanticQuery, ctx: QueryContext): Cube | undefined {
  if (!joins.length || query.ungrouped || query.timeDimensions?.length) return

  // The only step from the assignment must be its lookup. Every other
  // measure must already use a collection directly on that parent, and
  // every other group a cube that the parent looks up.
  if (!joinsParentThenItsCollections(joins, query)) return

  // An assignment filter chooses records. A filter on the resulting total
  // must also see groups with zero assignments.
  if (filtersAssignments(source, query)) return

  const [{ joinDef: link, target: parent }] = joins
  if (resolveCubeBase(source, ctx).joins?.some(join => (join.type ?? 'left') === 'left' &&
      link.on.some(key => ownsColumn(join.table, key.source.table)))) return parent.cube
}

/**
 * Changing the starting cube must only reverse the assignment lookup and, when
 * the new start is a cube the parent looks up, that lookup.
 */
function reversesOnlyLookups([lookup, ...others]: PlannedJoin[], fromStart: PlannedJoin[], start: string): boolean {
  const assignment = fromStart.find(join => join.target.name === lookup.sourceCubeName)
  if (!assignment?.reversed || assignment.joinDef !== lookup.joinDef) return false
  return others.every(join => join.target.name === start ? reachesParentByInverse(join, fromStart) : keepsJoin(join, fromStart))
}

/** The new start must reach the parent directly, by the parent's lookup of it read backwards. */
function reachesParentByInverse(lookupOfStart: PlannedJoin, fromStart: PlannedJoin[]): boolean {
  const toParent = fromStart.find(candidate => candidate.target.name === lookupOfStart.sourceCubeName)
  if (toParent?.sourceCubeName !== lookupOfStart.target.name) return false
  return toParent.reversed !== lookupOfStart.reversed
    ? toParent.joinDef === lookupOfStart.joinDef
    : hasInverseKeys(toParent.joinDef, lookupOfStart.joinDef)
}

/** Every other join must stay as it is from the assignment. */
function keepsJoin(join: PlannedJoin, fromStart: PlannedJoin[]): boolean {
  const other = fromStart.find(candidate => candidate.target.name === join.target.name)
  if (!other || other.sourceCubeName !== join.sourceCubeName || other.joinType !== join.joinType ||
      other.relationship !== join.relationship) return false
  // A first-hop preference can select the same collection via its inverse lookup.
  return join.reversed === other.reversed
    ? join.joinDef === other.joinDef
    : hasInverseKeys(join.joinDef, other.joinDef)
}

export interface LogicalPlanWithAnalysis {
  plan: QueryNode
  analysis: QueryAnalysis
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
}

export class LogicalPlanBuilder {
  constructor(private readonly queryPlanner: LogicalPlanner) {}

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
    ctx: QueryContext
  ): LogicalPlanWithAnalysis {
    const requested = selectWindowMembers(query, cubes)
    const planned = this.planMembers(cubes, withFormulaTotals(requested, cubes), ctx)
    const measures = planned.plan.measures.filter(measure => requested.measures?.includes(measure.name))
    return { ...planned, plan: { ...planned.plan, measures } }
  }

  private planMembers(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext
  ): LogicalPlanWithAnalysis {
    const unappliedFilter = multiFactFilterDiagnostic(query, cubes)
    if (unappliedFilter) {
      throw refusal(unappliedFilter)
    }

    return this.planFilterOnlyCubesAsExistence(cubes, query, ctx) ?? this.planRowLevel(cubes, query, ctx)
  }

  /**
   * Plan the filters on cubes that only filters read as existence tests.
   *
   * @returns The plan, or null when no cube is read only by filters or the filters cannot be tested apart
   */
  private planFilterOnlyCubesAsExistence(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext
  ): LogicalPlanWithAnalysis | null {
    const split = splitExistenceFilters(cubes, query, ctx)
    if (!split) {
      return null
    }
    // Prefer the measured record's route only for filters that can be
    // tested independently of the requested groups and other measures.
    const measured = Array.from(measuredCubes(query))
    const routeTargets = new Set(Array.from(split.filtersByCube.keys()).filter(target => measured.some(name =>
      Object.values(cubes.get(name)?.joins ?? {}).some(join => join.preferredFor?.includes(target))
    )))
    return (routeTargets.size > 0 ? this.planWithExistenceJoins(cubes, query, ctx, split, routeTargets) : null) ??
      this.planWithExistenceJoins(cubes, query, ctx, split, new Set())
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
  ): LogicalPlanWithAnalysis {
    const used = this.queryPlanner.analyzeCubeUsage(query)
    const cubeNames = Array.from(used)
    if (cubeNames.length === 0) {
      throw new Error(t('server.errors.noCubesInQuery'))
    }

    const primaryCubeSelection = this.queryPlanner.analyzePrimaryCube(cubeNames, query, cubes, ctx)
    let primaryCube = cubes.get(primaryCubeSelection.selectedCube)
    if (!primaryCube) {
      throw new Error(t('server.errors.primaryCubeNotFound', { cubeName: primaryCubeSelection.selectedCube }))
    }

    let joinCubes = cubeNames.length > 1
      ? this.queryPlanner.buildJoinPlanForPrimary(cubes, primaryCube, cubeNames, ctx, query)
      : []
    const parent = optionalAssignmentParent(primaryCube, joinCubes, query, ctx)
    const fromParentSide = parent && this.startWithoutAssignment(cubes, query, ctx, parent, cubeNames, joinCubes)
    if (fromParentSide) {
      primaryCube = fromParentSide.start
      joinCubes = fromParentSide.joins
      primaryCubeSelection.selectedCube = fromParentSide.start.name
      primaryCubeSelection.reason = 'optional_assignment'
      primaryCubeSelection.explanation = t('server.planner.optionalAssignment')
    }

    const primaryCubeName = primaryCubeSelection.selectedCube
    const cubesToJoin = cubeNames.filter(name => name !== primaryCubeName)
    const joinPaths = cubesToJoin.map(targetCube =>
      this.queryPlanner.analyzeJoinPathForTarget(cubes, primaryCubeName, targetCube, query)
    )

    return this.assemblePlan(cubes, query, ctx, {
      cubeNames, primaryCubeSelection, primaryCube, joinPaths: this.describePlannedRoutes(joinPaths, joinCubes), joinCubes
    })
  }

  /**
   * Start a query with an optional assignment where the assignment's parent and
   * the cubes it looks up start without the assignment's measures, so that the
   * other measures count the same records as without them, and grouping by such
   * a cube counts the same records as grouping by the parent's own key to it.
   *
   * @param parent - The parent that the assignment looks up
   * @param joinsFromAssignment - The join plan from the assignment
   * @returns The new start and its join plan, or undefined when that plan changes more than the reversed lookups
   */
  private startWithoutAssignment(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext,
    parent: Cube,
    cubeNames: string[],
    joinsFromAssignment: PlannedJoin[]
  ): { start: Cube; joins: PlannedJoin[] } | undefined {
    const [{ sourceCubeName: assignment }, ...others] = joinsFromAssignment
    const lookups = others.filter(join => join.relationship === 'belongsTo').map(join => join.target.name)
    const withoutAssignment = { ...query, measures: query.measures?.filter(measure => measure.split('.')[0] !== assignment) }
    const start = cubes.get(this.queryPlanner.analyzePrimaryCube([parent.name, ...lookups], withoutAssignment, cubes, ctx).selectedCube)
    if (!start) return
    const joins = this.queryPlanner.buildJoinPlanForPrimary(cubes, start, cubeNames, ctx, query)
    return reversesOnlyLookups(joinsFromAssignment, joins, start.name) ? { start, joins } : undefined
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
   * @returns The plan and its decision trace, or null if the filter path cannot be isolated safely.
   */
  private planWithExistenceJoins(
    cubes: Map<string, Cube>,
    requestedQuery: SemanticQuery,
    ctx: QueryContext,
    split: ExistenceSplit,
    existenceCubes: Set<string>
  ): LogicalPlanWithAnalysis | null {
    const usedCubes = Array.from(this.queryPlanner.analyzeCubeUsage(split.query))
    if (usedCubes.length === 0) {
      return null
    }

    const primaryCubeSelection = this.queryPlanner.analyzePrimaryCube(usedCubes, split.query, cubes, ctx)
    const primaryCubeName = primaryCubeSelection.selectedCube
    const primaryCube = cubes.get(primaryCubeName)
    if (!primaryCube) {
      return null
    }

    const cubeNames = Array.from(this.queryPlanner.analyzeCubeUsage(requestedQuery))
    const rowLevelPrimary = this.queryPlanner.analyzePrimaryCube(cubeNames, requestedQuery, cubes, ctx)
    if (rowLevelPrimary.selectedCube !== primaryCubeName) {
      return null
    }
    const scoredPaths = cubeNames
      .filter(name => name !== primaryCubeName)
      .map(targetCube => this.queryPlanner.analyzeJoinPathForTarget(cubes, primaryCubeName, targetCube, requestedQuery, existenceCubes))
    if (scoredPaths.some(path => !path.pathFound)) {
      return null
    }

    const plannedJoins = this.queryPlanner.buildJoinPlanForPrimary(cubes, primaryCube, cubeNames, ctx, requestedQuery, existenceCubes)
    const joinPaths = this.describePlannedRoutes(scoredPaths, plannedJoins)
    // A measured cube's own route to a filter-only cube applies only when every cube whose route
    // changes is such a target. Every other cube, including cubes that measures read, keeps its
    // route, so nothing row-level hangs below a moved target.
    let moved: string[] = []
    if (existenceCubes.size > 0) {
      const otherJoins = this.queryPlanner.buildJoinPlanForPrimary(cubes, primaryCube, cubeNames, ctx, requestedQuery)
      const routedCubes = new Set([...cubeNames, ...split.usedCubes])
      moved = Array.from(routedCubes).filter(name => !sameRoute(routeTo(plannedJoins, name), routeTo(otherJoins, name)))
      const measured = measuredCubes(requestedQuery)
      const followsMeasuredRoute = (name: string) => existenceCubes.has(name) && routeTo(plannedJoins, name).some(join =>
        !join.reversed && measured.has(join.sourceCubeName) && (join.joinDef.preferredFor?.includes(name) ?? false)
      )
      if (moved.length === 0 || !moved.every(followsMeasuredRoute)) {
        return null
      }
    }
    const rowLevelPreAggregations = plannedJoins.some(multipliesRows)
      ? this.queryPlanner.buildPreAggregationCTEs(cubes, primaryCube, plannedJoins, requestedQuery, ctx) ?? []
      : []
    const detached = detachExistenceJoins(primaryCube, plannedJoins, split.usedCubes, split.filtersByCube, rowLevelPreAggregations, ctx, moved)
    if (!detached) {
      if (existenceCubes.size > 0) return null
      return this.assemblePlan(cubes, requestedQuery, ctx, {
        cubeNames, primaryCubeSelection: rowLevelPrimary, primaryCube, joinPaths, joinCubes: plannedJoins
      })
    }
    const detachedJoins = listExistenceJoins(detached.existenceJoins)
    if (moved.some(name => !detachedJoins.some(join => join.cube.name === name))) return null

    const query: SemanticQuery = { ...split.query, filters: [...(split.query.filters ?? []), ...detached.rowLevelFilters] }
    const planned = this.assemblePlan(cubes, query, ctx, {
      cubeNames,
      primaryCubeSelection,
      primaryCube,
      joinPaths,
      joinCubes: detached.joins,
      existenceJoins: detached.existenceJoins
    })
    const { cteCount, measureStrategy } = planned.analysis.querySummary
    // Keep the chosen route when the measured records become a subtotal.
    // Its existence checks run on those records before aggregation.
    if (moved.length > 0 && cteCount > 0 && measureStrategy !== 'multiFactMerge') return planned
    return cteCount === 0 && (measureStrategy === 'simple' || measureStrategy === 'ctePreAggregateFallback') ? planned : null
  }

  private describePlannedRoutes(joinPaths: JoinPathAnalysis[], joins: PlannedJoin[]): JoinPathAnalysis[] {
    return joinPaths.map(path => this.queryPlanner.describePlannedRoute(path, routeTo(joins, path.targetCube)))
  }

  private assemblePlan(
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext,
    phases: {
      cubeNames: string[]
      primaryCubeSelection: PrimaryCubeAnalysis
      primaryCube: Cube
      joinPaths: JoinPathAnalysis[]
      joinCubes: PlannedJoin[]
      existenceJoins?: ExistenceJoin[]
    }
  ): LogicalPlanWithAnalysis {
    const { cubeNames, primaryCubeSelection, primaryCube, joinPaths, joinCubes, existenceJoins } = phases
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
      ctx
    )
    const source = sourceBuild.source

    const plan: QueryNode = {
      ...this.buildQueryNode(source, query, cubes, warnings),
      ...(existenceJoins && { existenceJoins })
    }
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

    const analysis: QueryAnalysis = {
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

    return { plan, analysis }
  }

  // ---------------------------------------------------------------------------
  // Source node construction
  // ---------------------------------------------------------------------------

  private buildSourceFromPhases(
    primaryCube: Cube,
    joinCubes: PlannedJoin[],
    preAggregationCTEs: NonNullable<PhysicalQueryPlan['preAggregationCTEs']>,
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    ctx: QueryContext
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
        classification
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

    if (strategy === 'keysDeduplication') {
      return {
        source: this.buildKeysDeduplicationSource(simpleSource, classification),
        strategy,
        classification
      }
    }

    return {
      source: simpleSource,
      strategy,
      classification
    }
  }

  private buildSimpleSourceFromPhases(
    primaryCube: Cube,
    joinCubes: PlannedJoin[],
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
        directLink: cteInfo.directLink,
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
    // A filter on a total of the shared cube needs that total over the cube's own records
    const sharedCube = cubes.get(sharedDimensionCubeName)!
    const sharedTotals = [...new Set(flattenFilters(query.filters ?? []).map(filter => filter.member))].filter(member => {
      const [cubeName, field] = member.split('.')
      return cubeName === sharedDimensionCubeName && Boolean(measureForFilter(sharedCube, field))
    })
    for (const measureCubeName of [...measureCubeNames, ...(sharedTotals.length > 0 ? [sharedDimensionCubeName] : [])]) {
      const groupMeasures = [...query.measures ?? [], ...sharedTotals].filter(
        measure => measure.startsWith(`${measureCubeName}.`)
      )

      // A filter on one fact's records keeps the shared records with a matching
      // record, in every group. A filter on another cube's totals applies to the merged totals.
      const keepsFilter = (member: string) => {
        const [cubeName, field] = member.split('.')
        if (cubeName === measureCubeName || cubeName === sharedDimensionCubeName) return true
        return measureCubeNames.includes(cubeName) && !measureForFilter(cubes.get(cubeName), field)
      }
      const groupQuery: SemanticQuery = {
        measures: groupMeasures,
        dimensions: query.dimensions,
        timeDimensions: query.timeDimensions,
        filters: this.projectFilters(query.filters, keepsFilter)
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
    // Another fact read only by a filter is tested per shared record, without repeating this fact's records
    const existence = this.planFilterOnlyCubesAsExistence(cubes, query, ctx)
    if (existence) {
      return existence.plan
    }

    const cubeNames = Array.from(this.queryPlanner.analyzeCubeUsage(query))
    if (cubeNames.length === 0) {
      return null
    }

    const primaryCubeSelection = this.queryPlanner.analyzePrimaryCube(cubeNames, query, cubes, ctx)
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
      ctx
    )

    return this.buildQueryNode(sourceBuild.source, query, cubes, warnings)
  }

  /** The filters without the conditions on members that `keeps` rejects. */
  private projectFilters(
    filters: SemanticQuery['filters'] | undefined,
    keeps: (member: string) => boolean
  ): SemanticQuery['filters'] | undefined {
    if (!filters || filters.length === 0) {
      return undefined
    }

    const projected = filters
      .map(filter => this.projectFilterNode(filter, keeps))
      .filter((filter): filter is NonNullable<typeof filter> => Boolean(filter))

    return projected.length > 0 ? projected : undefined
  }

  private projectFilterNode(
    filter: NonNullable<SemanticQuery['filters']>[number],
    keeps: (member: string) => boolean
  ): NonNullable<SemanticQuery['filters']>[number] | null {
    if ('member' in filter) {
      return keeps(filter.member) ? filter : null
    }

    const group = 'and' in filter ? 'and' : 'or'
    const branches = this.projectFilters(filter[group], keeps) ?? []
    if (branches.length < 2) return branches[0] ?? null
    return group === 'and' ? { and: branches } : { or: branches }
  }

  private classifyMeasuresForStrategy(
    measures: MeasureRef[],
    primaryCube: Cube,
    joinCubes: PlannedJoin[],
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
      return memberCube === cubeName && Boolean(measureForFilter(cube, localName))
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
