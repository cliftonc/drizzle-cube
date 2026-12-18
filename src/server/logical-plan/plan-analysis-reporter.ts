/**
 * PlanAnalysisReporter — produces the human-readable planning trace used by
 * dry-run / EXPLAIN output: primary-cube selection reasoning, join-path
 * analysis, and query warnings. Pure presentation over the planning phases;
 * generates no SQL. Extracted from LogicalPlanner.
 */

import { t } from '../../i18n/runtime.js'
import type {
  Cube,
  PhysicalQueryPlan,
  QueryContext,
  SemanticQuery,
  PrimaryCubeAnalysis,
  PrimaryCubeCandidate,
  JoinPathAnalysis,
  JoinPathStep,
  QueryWarning
} from '../types/index.js'
import {
  getJoinType,
  reverseRelationship
} from '../cube-utils.js'
import {
  type InternalJoinPathStep,
  type PreferredPathCandidateScore,
  type PreferredPathSelection
} from '../resolvers/join-path-resolver.js'
import { flattenFilters } from '../filter-cache.js'
import { canPassWithoutRecord } from './existence-joins.js'
import { measuresInFilters } from '../measure-classification.js'
import { ResolverCache, analyzeCubeUsage, measuredCubes, optionalCountCollection } from './planner-utils.js'
import type { PlannedJoin } from './types.js'

/** True when two paths join the same cubes by the same columns. */
function sameSteps(path: JoinPathStep[], other: JoinPathStep[]): boolean {
  return path.length === other.length && path.every((step, index) => {
    const { fromCube, toCube, relationship, joinColumns } = other[index]
    return step.fromCube === fromCube && step.toCube === toCube && step.relationship === relationship &&
      step.joinColumns.length === joinColumns.length &&
      step.joinColumns.every((column, at) => column.sourceColumn === joinColumns[at].sourceColumn && column.targetColumn === joinColumns[at].targetColumn)
  })
}

export class PlanAnalysisReporter {
  constructor(private readonly resolverCache: ResolverCache) {}

  /** Unused relationships must not decide whether parents with no children count. */
  private optionalCollectionParentForCounts(facts: Set<string>, query: SemanticQuery, cubes: Map<string, Cube>): string | undefined {
    const [a, b] = facts
    const link = optionalCountCollection(query, a, b, cubes)
    if (!link) return
    const { parent, child } = link
    // A preferred indirect route can impose different restrictions.
    const resolver = this.resolverCache.get(cubes)
    if (resolver.findPathPreferring(child, parent, facts)?.length === 1 &&
        resolver.findPathPreferring(parent, child, facts)?.length === 1) return parent
  }

  /**
   * Analyze why a particular cube was chosen as primary
   *
   * @param context - The request, to tell which filters pass without a record.
   *   Ungrouped validation has none, and an ungrouped query never starts from a measured cube.
   */
  analyzePrimaryCubeSelection(
    cubeNames: string[],
    query: SemanticQuery,
    cubes: Map<string, Cube>,
    context?: QueryContext
  ): PrimaryCubeAnalysis {
    // Single cube case
    if (cubeNames.length === 1) {
      return {
        selectedCube: cubeNames[0],
        reason: 'single_cube',
        explanation: 'Only one cube is used in this query'
      }
    }

    const candidates = this.buildPrimaryCubeCandidates(cubeNames, query, cubes)

    const byMeasures = this.selectByMeasures(cubeNames, query, cubes, candidates, context)
    if (byMeasures) return byMeasures

    // Tier 1: dimension-based selection
    const byDimensions = this.selectByDimensions(query, candidates)
    if (byDimensions) return byDimensions

    // Tier 2: connectivity-based selection
    const byConnectivity = this.selectByConnectivity(candidates)
    if (byConnectivity) return byConnectivity

    // Tier 3: alphabetical fallback
    return {
      selectedCube: [...cubeNames].sort()[0],
      reason: 'alphabetical_fallback',
      explanation: 'Selected alphabetically as fallback (no cube could reach all others)',
      candidates
    }
  }

  /** A query without groups starts from a measured cube when that keeps every record its totals count. */
  private selectByMeasures(
    cubeNames: string[],
    query: SemanticQuery,
    cubes: Map<string, Cube>,
    candidates: PrimaryCubeCandidate[],
    context?: QueryContext
  ): PrimaryCubeAnalysis | undefined {
    if (query.ungrouped || query.dimensions?.length || query.timeDimensions?.length) return undefined
    const facts = measuredCubes({ measures: [...query.measures ?? [], ...measuresInFilters(query.filters, cubes)] })
    const selectedCube = this.measuredCubeToStartFrom(facts, cubeNames, query, cubes, context)
    return selectedCube === undefined ? undefined
      : { selectedCube, reason: 'measured_cube', explanation: t('server.planner.measuredCube'), candidates }
  }

  /**
   * The parent of an optional collection when the query counts both, or the one
   * measured cube when filters on its lookups can pass without a record.
   *
   * @param facts - The cubes that the query's measures, including filtered ones, belong to
   */
  private measuredCubeToStartFrom(
    facts: Set<string>,
    cubeNames: string[],
    query: SemanticQuery,
    cubes: Map<string, Cube>,
    context?: QueryContext
  ): string | undefined {
    if (cubeNames.length === 2 && facts.size === 2) {
      const parent = this.optionalCollectionParentForCounts(facts, query, cubes)
      if (parent) return parent
    }

    const [fact] = facts
    if (facts.size === 1 && context && this.keepsRowsWithoutLookups(fact, cubeNames, query, cubes, context)) {
      return fact
    }
    return undefined
  }

  /**
   * Filters on optional lookups can pass for a measured row without a record of
   * them. Starting from the measured cube keeps those rows when each cube it
   * cannot reach forward hangs from it by declared left joins, read backwards,
   * and the filters can pass without a record of every cube past such a join.
   * A different route back can impose different access rules, especially across
   * a junction, so each cube must be reached by the same joins both ways.
   */
  private keepsRowsWithoutLookups(fact: string, cubeNames: string[], query: SemanticQuery, cubes: Map<string, Cube>, context: QueryContext): boolean {
    const optional = new Set<string>()
    for (const name of cubeNames.filter(each => each !== fact)) {
      const past = this.cubesPastOptionalJoins(fact, name, cubeNames, cubes)
      if (!past) return false
      past.forEach(cube => optional.add(cube))
    }
    const filtered = new Set(flattenFilters(query.filters ?? []).map(filter => filter.member.split('.')[0]))
    return [...optional].some(name => filtered.has(name)) && [...optional].every(name => {
      const cube = cubes.get(name)
      return cube !== undefined && canPassWithoutRecord(cube, query.filters ?? [], context)
    })
  }

  /**
   * The cubes on the route from the fact to a cube that come at or after a
   * declared left join read backwards, so a fact row may have no record of them.
   * Undefined when the route differs from the route back, or reads an inner
   * join backwards.
   */
  private cubesPastOptionalJoins(fact: string, name: string, cubeNames: string[], cubes: Map<string, Cube>): string[] | undefined {
    const resolver = this.resolverCache.get(cubes)
    const used = new Set(cubeNames)
    const route = resolver.findPathPreferring(fact, name, used, new Set(), new Set([fact]))
    const back = resolver.findPathPreferring(name, fact, used)
    if (!route || route.length !== back?.length || route.some((step, at) => step.joinDef !== back[back.length - 1 - at].joinDef)) return
    if (route.some(step => step.reversed && step.joinDef.sqlJoinType !== 'left')) return
    const firstReversed = route.findIndex(step => step.reversed)
    return firstReversed < 0 ? [] : route.slice(firstReversed).map(step => step.toCube)
  }

  /**
   * Build the scored candidate list (dimension count, join count, reachability).
   */
  private buildPrimaryCubeCandidates(
    cubeNames: string[],
    query: SemanticQuery,
    cubes: Map<string, Cube>
  ): PrimaryCubeCandidate[] {
    const cubeDimensionCount = new Map<string, number>()
    for (const dim of query.dimensions || []) {
      const cube = dim.split('.')[0]
      cubeDimensionCount.set(cube, (cubeDimensionCount.get(cube) || 0) + 1)
    }

    const resolver = this.resolverCache.get(cubes)
    return cubeNames.map(cubeName => {
      const cube = cubes.get(cubeName)
      return {
        cubeName,
        dimensionCount: cubeDimensionCount.get(cubeName) || 0,
        joinCount: cube?.joins ? Object.keys(cube.joins).length : 0,
        canReachAll: resolver.canReachAll(cubeName, cubeNames)
      }
    })
  }

  /**
   * Tier 1: select the cube with the most query dimensions that can reach all
   * others. Returns null when no dimension-based winner applies.
   */
  private selectByDimensions(
    query: SemanticQuery,
    candidates: PrimaryCubeCandidate[]
  ): PrimaryCubeAnalysis | null {
    if (!query.dimensions || query.dimensions.length === 0) return null

    const maxDimensions = Math.max(...candidates.map(c => c.dimensionCount))
    if (maxDimensions === 0) return null

    const primaryCandidates = candidates
      .filter(c => c.dimensionCount === maxDimensions)
      .sort((a, b) => a.cubeName.localeCompare(b.cubeName))

    for (const candidate of primaryCandidates) {
      if (candidate.canReachAll) {
        return {
          selectedCube: candidate.cubeName,
          reason: 'most_dimensions',
          explanation: `Selected because it has ${candidate.dimensionCount} dimension${candidate.dimensionCount !== 1 ? 's' : ''} in the query (defines the analytical grain)`,
          candidates
        }
      }
    }

    return null
  }

  /**
   * Tier 2: among cubes that can reach all others, select the most connected.
   * Returns null when no candidate can reach all others.
   */
  private selectByConnectivity(
    candidates: PrimaryCubeCandidate[]
  ): PrimaryCubeAnalysis | null {
    const reachableCandidates = candidates.filter(c => c.canReachAll)
    if (reachableCandidates.length === 0) return null

    const maxConnectivity = Math.max(...reachableCandidates.map(c => c.joinCount))
    const mostConnected = reachableCandidates
      .filter(c => c.joinCount === maxConnectivity)
      .sort((a, b) => a.cubeName.localeCompare(b.cubeName))[0]

    return {
      selectedCube: mostConnected.cubeName,
      reason: 'most_connected',
      explanation: `Selected because it has ${mostConnected.joinCount} join relationship${mostConnected.joinCount !== 1 ? 's' : ''} and can reach all other cubes`,
      candidates
    }
  }

  /**
   * Analyze the join path between two cubes with detailed step information
   *
   * Uses JoinPathResolver.findPath() for the actual path finding,
   * then converts the result to human-readable analysis format.
   */
  analyzeJoinPath(
    cubes: Map<string, Cube>,
    fromCube: string,
    toCube: string,
    query?: SemanticQuery,
    existenceCubes: Set<string> = new Set()
  ): JoinPathAnalysis {
    // Use the resolver for BFS path finding (cached, optimized)
    const resolver = this.resolverCache.get(cubes)
    const preferredPathCubes = query ? analyzeCubeUsage(query) : new Set<string>()
    const preferredSelection: PreferredPathSelection | null = preferredPathCubes.size > 0
      ? resolver.findPathPreferringDetailed(fromCube, toCube, preferredPathCubes, new Set(), measuredCubes(query ?? {}), existenceCubes)
      : null
    const internalPath = preferredSelection?.selectedPath ?? resolver.findPath(fromCube, toCube)

    // Build visited cubes list from path
    const visitedCubes = [fromCube]
    if (internalPath) {
      for (const step of internalPath) {
        visitedCubes.push(step.toCube)
      }
    }

    // No path found
    if (!internalPath || internalPath.length === 0) {
      return {
        targetCube: toCube,
        pathFound: false,
        error: `No join path found from '${fromCube}' to '${toCube}'. Ensure the target cube has a relationship defined (belongsTo, hasOne, hasMany, or belongsToMany).`,
        visitedCubes,
        selection: this.buildJoinPathSelectionAnalysis(preferredSelection)
      }
    }

    // Convert internal path to analysis format
    const pathSteps = this.convertInternalPathToJoinPathSteps(internalPath)

    return {
      targetCube: toCube,
      pathFound: true,
      path: pathSteps,
      pathLength: pathSteps.length,
      visitedCubes,
      selection: this.buildJoinPathSelectionAnalysis(preferredSelection)
    }
  }

  /**
   * Describe the route that the join plan takes to a cube. It can differ from the
   * route that scores best on its own: every cube is joined once, so a route that
   * meets a cube already joined goes on from there.
   *
   * @param analysis - The cube's scored routes
   * @param joins - The planned joins from the primary cube to the cube, in order
   * @returns The analysis with the planned route as its path and selection
   */
  describePlannedRoute(analysis: JoinPathAnalysis, joins: PlannedJoin[]): JoinPathAnalysis {
    if (joins.length === 0) return analysis
    const path = this.convertInternalPathToJoinPathSteps(joins.map(join => ({
      fromCube: join.sourceCubeName, toCube: join.target.name, joinDef: join.joinDef, reversed: join.reversed
    })))
    const selected = analysis.selection?.candidates?.find(candidate => sameSteps(candidate.path, path))
    return {
      ...analysis,
      path,
      pathLength: path.length,
      visitedCubes: [joins[0].sourceCubeName, ...path.map(step => step.toCube)],
      selection: analysis.selection && { ...analysis.selection, selectedRank: selected?.rank, selectedScore: selected?.score }
    }
  }

  private convertInternalPathToJoinPathSteps(internalPath: InternalJoinPathStep[]): JoinPathStep[] {
    return internalPath.map(step => {
      // Use effective relationship (reversed if applicable)
      const effectiveRelationship = step.reversed
        ? reverseRelationship(step.joinDef.relationship)
        : step.joinDef.relationship
      const joinType = getJoinType(effectiveRelationship, step.joinDef.sqlJoinType) as 'inner' | 'left' | 'right' | 'full'

      const joinColumns = step.joinDef.on.map(joinOn => ({
        sourceColumn: joinOn.source.name,
        targetColumn: joinOn.target.name
      }))

      const result: JoinPathStep = {
        fromCube: step.fromCube,
        toCube: step.toCube,
        relationship: effectiveRelationship as JoinPathStep['relationship'],
        joinType,
        joinColumns
      }

      // Add reversed flag for analysis transparency
      if (step.reversed) {
        result.reversed = true
      }

      // Add junction table info for belongsToMany
      if (effectiveRelationship === 'belongsToMany' && step.joinDef.through) {
        const through = step.joinDef.through
        result.junctionTable = {
          tableName: (through.table as any)[Symbol.for('drizzle:Name')] || 'junction_table',
          sourceColumns: through.sourceKey.map(k => k.target.name),
          targetColumns: through.targetKey.map(k => k.source.name)
        }
      }

      return result
    })
  }

  private buildJoinPathSelectionAnalysis(
    selection: PreferredPathSelection | null
  ): JoinPathAnalysis['selection'] {
    if (!selection) {
      return { strategy: 'shortest' }
    }

    const candidates = selection.candidates.map((candidate, index) =>
      this.mapPreferredCandidate(candidate, index + 1)
    )

    return {
      strategy: selection.strategy,
      preferredCubes: selection.preferredCubes,
      selectedRank: selection.selectedIndex >= 0 ? selection.selectedIndex + 1 : undefined,
      selectedScore: selection.selectedIndex >= 0
        ? selection.candidates[selection.selectedIndex]?.score
        : undefined,
      candidates
    }
  }

  private mapPreferredCandidate(
    candidate: PreferredPathCandidateScore,
    rank: number
  ): NonNullable<NonNullable<JoinPathAnalysis['selection']>['candidates']>[number] {
    return {
      rank,
      score: candidate.score,
      usesPreferredJoin: candidate.usesPreferredJoin,
      preferredCubesInPath: candidate.preferredCubesInPath,
      usesProcessed: candidate.usesProcessed,
      scoreBreakdown: candidate.scoreBreakdown,
      path: this.convertInternalPathToJoinPathSteps(candidate.path)
    }
  }

  /**
   * Generate warnings for query edge cases that users should be aware of.
   * Currently detects:
   * - FAN_OUT_NO_DIMENSIONS: Query has hasMany CTEs but no dimensions to group by
   */
  generateWarnings(
    query: SemanticQuery,
    preAggregationCTEs?: PhysicalQueryPlan['preAggregationCTEs']
  ): QueryWarning[] {
    const warnings: QueryWarning[] = []

    // Legacy Cube.js clients send segment names, which cannot be
    // resolved against a Drizzle Cube definition. Surface that explicitly.
    if ('segments' in query && Array.isArray(query.segments) && query.segments.length > 0) {
      warnings.push({
        code: 'UNSUPPORTED_SEGMENTS',
        severity: 'warning',
        message: t('server.validation.query.segmentsNotSupported', { segments: query.segments.join(', ') })
      })
    }

    // Check for fan-out without dimensions warning
    const fanOutWarning = this.checkFanOutNoDimensions(query, preAggregationCTEs)
    if (fanOutWarning) {
      warnings.push(fanOutWarning)
    }

    return warnings
  }

  /**
   * Detect when a query has measures from multiple cubes with hasMany relationships
   * but no dimensions to provide grouping context.
   *
   * This is an edge case where:
   * - Query has measures from 2+ cubes
   * - At least one CTE exists (indicating hasMany relationship)
   * - Query has NO dimensions AND NO time dimensions with granularity
   *
   * The SQL is technically correct (CTEs with GROUP BY on join keys), but users
   * may be confused by the aggregated results without visible grouping.
   */
  private checkFanOutNoDimensions(
    query: SemanticQuery,
    preAggregationCTEs?: PhysicalQueryPlan['preAggregationCTEs']
  ): QueryWarning | null {
    // Must have CTEs (hasMany relationships)
    if (!preAggregationCTEs || preAggregationCTEs.length === 0) {
      return null
    }

    // Must have measures from multiple cubes
    if (!query.measures || query.measures.length === 0) {
      return null
    }

    const cubesWithMeasures = new Set<string>()
    for (const measure of query.measures) {
      const [cubeName] = measure.split('.')
      cubesWithMeasures.add(cubeName)
    }

    if (cubesWithMeasures.size < 2) {
      return null
    }

    // Check if query has any dimensions
    const hasDimensions = query.dimensions && query.dimensions.length > 0

    // Check if query has time dimensions with granularity (which act as grouping)
    const hasTimeGranularity = query.timeDimensions?.some(td => td.granularity)

    // If there are dimensions or time granularity, no warning needed
    if (hasDimensions || hasTimeGranularity) {
      return null
    }

    // Build the warning
    return {
      code: 'FAN_OUT_NO_DIMENSIONS',
      message:
        'Query combines measures from multiple cubes with hasMany relationships but has no dimensions. ' +
        'Results are aggregated at the join key level, which may produce unexpected totals.',
      severity: 'warning',
      cubes: [...cubesWithMeasures].sort(),
      measures: query.measures,
      suggestion: 'Add a dimension to see per-group breakdowns, or add a time dimension with granularity.'
    }
  }
}
