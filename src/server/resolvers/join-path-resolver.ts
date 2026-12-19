/**
 * JoinPathResolver - Handles join path finding and connectivity analysis
 *
 * Extracted from LogicalPlanner for single responsibility.
 * Uses BFS algorithm to find shortest paths between cubes.
 * Includes connectivity caching for performance optimization.
 */

import type { Cube, CubeJoin } from '../types/index.js'
import { compareJoinKey, resolveCubeReference, isolateSqlExpression } from '../cube-utils.js'
import { and, sql, type SQL } from 'drizzle-orm'

/**
 * Internal representation of a join path step
 * Used during path finding - simpler than the public JoinPathStep analysis type
 */
export interface InternalJoinPathStep {
  /** Source cube name */
  fromCube: string
  /** Target cube name */
  toCube: string
  /** The join definition from the source cube */
  joinDef: CubeJoin
  /** True when this step was discovered via a reversed edge (target cube defines the join back to source) */
  reversed?: boolean
}

/**
 * Score breakdown for a candidate preferred path.
 */
export interface PreferredPathScoreBreakdown {
  preferredJoinBonus: number
  preferredCubeBonus: number
  lengthPenalty: number
}

/**
 * A scored candidate path considered by preferred-path selection.
 */
export interface PreferredPathCandidateScore {
  path: InternalJoinPathStep[]
  score: number
  usesPreferredJoin: boolean
  preferredCubesInPath: number
  usesProcessed: boolean
  scoreBreakdown: PreferredPathScoreBreakdown
}

/**
 * Detailed preferred-path selection output for analysis/debug UIs.
 */
export interface PreferredPathSelection {
  strategy: 'preferred' | 'fallbackShortest'
  preferredCubes: string[]
  selectedIndex: number
  candidates: PreferredPathCandidateScore[]
  selectedPath: InternalJoinPathStep[] | null
}

/**
 * Cache entry for connectivity between cubes
 * Simple cache without TTL since cube config is set once at startup
 */
interface ConnectivityCacheEntry {
  path: InternalJoinPathStep[] | null
}

/**
 * Resolves join paths between cubes and manages connectivity caching.
 * Supports bidirectional path finding: both forward (outgoing) joins and
 * reverse (incoming) joins are traversable. Reversed steps are marked with
 * `reversed: true` so downstream code can adjust join type and analysis.
 */
export class JoinPathResolver {
  private cubes: Map<string, Cube>
  private connectivityCache: Map<string, ConnectivityCacheEntry> = new Map()
  /** Maps cubeName → joins that TARGET that cube (incoming edges) */
  private reverseIndex: Map<string, Array<{ definingCube: string; joinDef: CubeJoin }>>

  /**
   * @param cubes Map of cube name to cube definition
   */
  constructor(cubes: Map<string, Cube>) {
    this.cubes = cubes
    this.reverseIndex = this.buildReverseIndex()
  }

  /**
   * Build reverse adjacency index: for each cube's outgoing join A→B,
   * store an entry under B pointing back to A.
   *
   * Junctions are indexed only when they can be walked backwards, see isOneWayJunction.
   */
  private buildReverseIndex(): Map<string, Array<{ definingCube: string; joinDef: CubeJoin }>> {
    const index = new Map<string, Array<{ definingCube: string; joinDef: CubeJoin }>>()

    for (const [cubeName, cube] of this.cubes) {
      if (!cube.joins) continue

      for (const [, joinDef] of Object.entries(cube.joins)) {
        const resolvedTarget = resolveCubeReference(joinDef.targetCube, this.cubes)
        if (!resolvedTarget) continue
        const targetName = resolvedTarget.name
        if (isOneWayJunction(joinDef, targetName)) continue

        let entries = index.get(targetName)
        if (!entries) {
          entries = []
          index.set(targetName, entries)
        }
        entries.push({ definingCube: cubeName, joinDef: joinDef as CubeJoin })
      }
    }

    return index
  }

  /**
   * Find the shortest join path from source cube to target cube
   * Uses BFS algorithm for optimal path discovery
   *
   * @param fromCube Source cube name
   * @param toCube Target cube name
   * @param alreadyProcessed Set of cubes to exclude from path finding
   * @returns Array of join steps or null if no path exists
   */
  findPath(
    fromCube: string,
    toCube: string,
    alreadyProcessed: Set<string> = new Set()
  ): InternalJoinPathStep[] | null {
    if (fromCube === toCube) {
      return []
    }

    // Check cache first
    const cacheKey = this.getCacheKey(fromCube, toCube, alreadyProcessed)
    const cached = this.getFromCache(cacheKey)
    if (cached !== undefined) {
      return cached
    }

    // BFS to find shortest path (bidirectional: forward + reverse edges)
    const queue: Array<{ cube: string; path: InternalJoinPathStep[] }> = [
      { cube: fromCube, path: [] }
    ]
    const visited = new Set([fromCube, ...alreadyProcessed])

    while (queue.length > 0) {
      const { cube: currentCube, path } = queue.shift()!

      for (const { nextCube, step } of this.neighbourSteps(currentCube, false)) {
        if (visited.has(nextCube)) continue

        const newPath: InternalJoinPathStep[] = [...path, step]

        if (nextCube === toCube) {
          this.setInCache(cacheKey, newPath)
          return newPath
        }

        visited.add(nextCube)
        queue.push({ cube: nextCube, path: newPath })
      }
    }

    // No path found - cache the negative result
    this.setInCache(cacheKey, null)
    return null
  }

  /** Follow the same preferred links when a subtotal replaces part of a route. */
  findSubtotalJoin(fromCube: string, toCube: string, filterOnly: boolean): InternalJoinPathStep | undefined {
    return this.neighbourSteps(fromCube, false).find(({ nextCube, step }) =>
      nextCube === toCube && (leadsToOne(step) || (filterOnly && !step.reversed))
    )?.step
  }

  /**
   * Enumerate the neighbouring cubes reachable from `currentCube` in one hop,
   * yielding the resulting join step. Forward edges (outgoing joins) come first,
   * then reverse edges (incoming joins) unless `forwardOnly` is set. When a cube
   * declares several joins to another cube, the one that is `preferredFor` that
   * cube comes before the others, so every path between the two takes it.
   */
  private neighbourSteps(
    currentCube: string,
    forwardOnly: boolean
  ): Neighbour[] {
    const result = this.forwardSteps(currentCube)

    if (forwardOnly) return result

    this.addReverseSteps(currentCube, result)
    return preferredFirst(result)
  }

  /** Forward edges: outgoing joins from currentCube */
  private forwardSteps(currentCube: string): Neighbour[] {
    const result: Neighbour[] = []

    const cubeDefinition = this.cubes.get(currentCube)
    if (cubeDefinition?.joins) {
      for (const [, joinDef] of Object.entries(cubeDefinition.joins)) {
        const resolvedTargetCube = resolveCubeReference(joinDef.targetCube, this.cubes)
        if (!resolvedTargetCube) continue
        const actualTargetName = resolvedTargetCube.name
        result.push({
          nextCube: actualTargetName,
          step: { fromCube: currentCube, toCube: actualTargetName, joinDef }
        })
      }
    }

    return result
  }

  /** Reverse edges: incoming joins that target currentCube, after its forward edges in `result` */
  private addReverseSteps(currentCube: string, result: Neighbour[]): void {
    const incomingJoins = this.reverseIndex.get(currentCube) || []
    for (const { definingCube, joinDef } of incomingJoins) {
      if (joinDef.through && result.some(edge => edge.nextCube === definingCube && !edge.step.reversed)) continue
      result.push({
        nextCube: definingCube,
        step: { fromCube: currentCube, toCube: definingCube, joinDef, reversed: true }
      })
    }
  }

  /**
   * Find path that prefers going through specified cubes when possible
   * Used when certain cubes have measures in the query - ensures joins go through
   * the semantically correct path (e.g., through junction tables when their measures are used)
   *
   * IMPORTANT: This method allows paths to go THROUGH already-processed cubes (as intermediate
   * steps) but won't return them as new cubes to add. This is crucial for preferring paths
   * through cubes that have measures (like junction tables).
   *
   * Path scoring priority (highest to lowest):
   * 1. Paths that leave a measured cube through its join with `preferredFor` that includes a
   *    target the plan tests with an existence check (score +20): the measured rows are
   *    filtered by their own route
   * 2. Paths using joins with `preferredFor` that includes the target cube (score +10)
   * 3. Paths going through cubes with measures in the query (score +1 per cube)
   * 4. For a filter, paths that end with a measured record's own link: entries of a department are the
   *    entries booked on it, not those of its employees
   * 5. Paths that do not go through a shared parent, which pairs all its records with each other:
   *    events and people of one company
   * 6. Direct joins, when one of them gives each record one other record
   * 7. Of the shortest paths, one that starts with another cube's preferred join to the source cube
   * 8. Paths reusing already-processed cubes
   * 9. Shorter paths
   *
   * @param fromCube Source cube name
   * @param toCube Target cube name
   * @param preferredCubes Set of cube names to prefer in the path (usually cubes with measures)
   * @param alreadyProcessed Set of cubes already in the join plan (can be used as intermediates)
   * @param measuredCubes Set of cubes whose measures the query selects, when only a filter reads the target
   * @param existenceCubes Set of filter-only cubes the plan tests with existence checks
   * @returns Array of join steps or null if no path exists
   */
  findPathPreferring(
    fromCube: string,
    toCube: string,
    preferredCubes: Set<string>,
    alreadyProcessed: Set<string> = new Set(),
    measuredCubes: Set<string> = new Set(),
    existenceCubes: Set<string> = new Set()
  ): InternalJoinPathStep[] | null {
    return this.findPathPreferringDetailed(fromCube, toCube, preferredCubes, alreadyProcessed, measuredCubes, existenceCubes).selectedPath
  }

  /**
   * Find preferred path with candidate scoring telemetry.
   * Used by analysis/debug panels to explain planner decisions.
   */
  findPathPreferringDetailed(
    fromCube: string,
    toCube: string,
    preferredCubes: Set<string>,
    alreadyProcessed: Set<string> = new Set(),
    measuredCubes: Set<string> = new Set(),
    existenceCubes: Set<string> = new Set()
  ): PreferredPathSelection {
    // Find ALL paths WITHOUT excluding already-processed cubes from intermediate steps
    // This allows us to find paths through cubes that are already in the join plan
    // (e.g., going through EmployeeTeams to reach Teams)
    const allPaths = this.findAllPaths(fromCube, toCube, new Set()) // Note: empty exclusion set
    if (allPaths.length === 0) {
      // Fall back to standard path finding with exclusions
      const fallbackPath = this.findPath(fromCube, toCube, alreadyProcessed)
      const fallbackCandidate: PreferredPathCandidateScore[] = fallbackPath
        ? [{
            path: fallbackPath,
            score: 0,
            usesPreferredJoin: false,
            preferredCubesInPath: 0,
            usesProcessed: fallbackPath.some(step => alreadyProcessed.has(step.toCube)),
            scoreBreakdown: {
              preferredJoinBonus: 0,
              preferredCubeBonus: 0,
              lengthPenalty: 0
            }
          }]
        : []

      return {
        strategy: 'fallbackShortest',
        preferredCubes: Array.from(preferredCubes).sort(),
        selectedIndex: fallbackPath ? 0 : -1,
        candidates: fallbackCandidate,
        selectedPath: fallbackPath
      }
    }

    const scored: PreferredPathCandidateScore[] = allPaths.map(path => {
      let preferredJoinBonus = 0

      // +10 for paths using joins with preferredFor that includes the target cube
      // ONLY apply this bonus when the preferredFor is on the FIRST hop from the starting cube.
      // This ensures preferredFor only matters when we're actually routing FROM the cube
      // that defines the preference, not when we're just passing through it.
      // Example: Employees.joins.EmployeeTeams has preferredFor: ['Teams']
      // - When routing FROM Employees TO Teams: preferredFor applies (first hop)
      // - When routing FROM Departments TO Teams: preferredFor should NOT apply
      //   even if the path goes through Employees
      //
      // A reversed step is declared on the cube it leads to, and prefers that cube's
      // link to the search origin. It is a preferred route only to that cube.
      // Projects' preferred link to Customers says nothing about how a customer
      // reaches the staff of its own company. It only decides between routes that
      // are equally short (see the ranks below).
      const usesPreferredJoin = path.some((step, index) => {
        if (index !== 0) return false
        if (step.reversed) {
          return path.length === 1 && (step.joinDef.preferredFor?.includes(fromCube) ?? false)
        }
        return step.joinDef.preferredFor?.includes(toCube) ?? false
      })

      if (usesPreferredJoin) {
        preferredJoinBonus = 10
      }

      // A measured cube's own preferred route to an existence-checked target outranks other
      // preferences. Example: Invoices.count grouped by a customer and filtered by an order
      // that Invoices reaches through its allocations (preferredFor: ['Orders']) must
      // test each invoice's own orders, not every order of the customer.
      const usesMeasuredCubeRoute = existenceCubes.has(toCube) && path.some((step, index) =>
        index > 0 && !step.reversed && measuredCubes.has(step.fromCube) &&
        (step.joinDef.preferredFor?.includes(toCube) ?? false)
      )
      if (usesMeasuredCubeRoute) {
        preferredJoinBonus = 20
      }

      // +1 for each preferred cube (cubes with measures) in the path
      // BUT penalize longer paths to prevent unnecessarily routing through preferred cubes
      // when a shorter direct path exists
      const preferredCubesInPath = path.filter(step => preferredCubes.has(step.toCube)).length
      const preferredCubeBonus = preferredCubesInPath

      // Penalize path length: subtract (length - 1) to favor shorter paths
      // This ensures a direct path (length 1, penalty 0) beats a path through
      // preferred cubes (e.g., length 4, +1 for preferred, -3 for length = -2)
      const lengthPenalty = path.length - 1
      const score = preferredJoinBonus + preferredCubeBonus - lengthPenalty

      return {
        path,
        score,
        usesPreferredJoin: usesPreferredJoin || usesMeasuredCubeRoute,
        preferredCubesInPath,
        usesProcessed: path.some(step => alreadyProcessed.has(step.toCube)),
        scoreBreakdown: {
          preferredJoinBonus,
          preferredCubeBonus,
          lengthPenalty
        }
      }
    })

    // In a tie, each record keeps to its own links. See the priorities above.
    const best = Math.max(...scored.map(({ score }) => score))
    const shortest = Math.min(...scored.map(({ path }) => path.length))
    const directFirst = scored.some(({ path, score }) => score === best && path.length === 1 && leadsToOne(path[0]))
    const ranks = new Map(scored.map(({ path, usesProcessed }) => [path, [
      // Following a product back to the order lines that linked it loses
      // the order. Prefer the route that keeps the original junction row.
      !path.some((step, i) => i > 0 && revisitsJunction(path[i - 1], step)),
      measuredCubes.has(path.at(-1)!.fromCube) && (leadsToOne(path.at(-1)!) || !path.at(-1)!.reversed),
      // Prefer fewer expansions through a shared parent. An entry reaches
      // its employee's work directly, even when its department was joined
      // first. Going through the department would include every employee.
      -path.filter((step, i) => !leadsToOne(step) && path.slice(0, i).some(leadsToOne)).length,
      directFirst && path.length === 1,
      path.length === shortest && path[0].reversed === true && (path[0].joinDef.preferredFor?.includes(fromCube) ?? false),
      usesProcessed
    ].map(Number)]))
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      const [own, other] = [ranks.get(a.path)!, ranks.get(b.path)!]
      const differs = own.findIndex((rank, i) => rank !== other[i])
      return differs === -1 ? a.path.length - b.path.length : other[differs] - own[differs]
    })

    return {
      strategy: 'preferred',
      preferredCubes: Array.from(preferredCubes).sort(),
      selectedIndex: scored.length > 0 ? 0 : -1,
      candidates: scored,
      selectedPath: scored[0]?.path ?? null
    }
  }

  /**
   * Find all possible paths between two cubes (up to maxDepth)
   * Used by findPathPreferring to evaluate multiple paths
   *
   * @param fromCube Source cube name
   * @param toCube Target cube name
   * @param alreadyProcessed Set of cubes to exclude from path finding
   * @param maxDepth Maximum path length to search (default 4 to avoid explosion)
   * @returns Array of all valid paths
   */
  private findAllPaths(
    fromCube: string,
    toCube: string,
    alreadyProcessed: Set<string>,
    maxDepth: number = 4
  ): InternalJoinPathStep[][] {
    if (fromCube === toCube) {
      return [[]]
    }

    const allPaths: InternalJoinPathStep[][] = []
    const queue: Array<{ cube: string; path: InternalJoinPathStep[]; visited: Set<string> }> = [
      { cube: fromCube, path: [], visited: new Set([fromCube, ...alreadyProcessed]) }
    ]

    while (queue.length > 0) {
      const { cube: currentCube, path, visited } = queue.shift()!

      // Stop if path is too long
      if (path.length >= maxDepth) {
        continue
      }

      for (const { nextCube, step } of this.neighbourSteps(currentCube, false)) {
        if (visited.has(nextCube)) continue

        const newPath: InternalJoinPathStep[] = [...path, step]

        if (nextCube === toCube) {
          allPaths.push(newPath)
        } else {
          const newVisited = new Set(visited)
          newVisited.add(nextCube)
          queue.push({ cube: nextCube, path: newPath, visited: newVisited })
        }
      }
    }

    return allPaths
  }

  /**
   * Check if a cube can reach all other cubes in the list via joins
   *
   * @param fromCube Starting cube name
   * @param allCubes List of all cubes that must be reachable
   * @returns true if all cubes are reachable
   */
  canReachAll(fromCube: string, allCubes: string[]): boolean {
    const otherCubes = allCubes.filter(name => name !== fromCube)

    for (const targetCube of otherCubes) {
      // Use forward-only path finding for primary cube selection stability.
      // Bidirectional path finding (findPath) is used for actual path resolution,
      // but primary selection should only consider explicit outgoing joins to avoid
      // changing join semantics (reversed belongsTo becomes hasMany, triggering CTEs).
      const path = this.findForwardOnlyPath(fromCube, targetCube, new Set())
      if (!path || path.length === 0) {
        return false
      }
    }

    return true
  }

  /**
   * Forward-only path finding (no reverse edges).
   * Used by canReachAll for primary cube selection to preserve join semantics.
   */
  private findForwardOnlyPath(
    fromCube: string,
    toCube: string,
    alreadyProcessed: Set<string>
  ): InternalJoinPathStep[] | null {
    if (fromCube === toCube) return []

    const queue: Array<{ cube: string; path: InternalJoinPathStep[] }> = [
      { cube: fromCube, path: [] }
    ]
    const visited = new Set([fromCube, ...alreadyProcessed])

    while (queue.length > 0) {
      const { cube: currentCube, path } = queue.shift()!

      for (const { nextCube, step } of this.neighbourSteps(currentCube, true)) {
        if (visited.has(nextCube)) continue

        const newPath: InternalJoinPathStep[] = [...path, step]

        if (nextCube === toCube) return newPath

        visited.add(nextCube)
        queue.push({ cube: nextCube, path: newPath })
      }
    }

    return null
  }

  /**
   * Build SQL join condition from join definition
   *
   * @param joinDef The cube join definition
   * @param sourceAlias Optional alias for source table (null uses actual column)
   * @param targetAlias Optional alias for target table (null uses actual column)
   * @returns SQL condition for the join
   */
  buildJoinCondition(
    joinDef: CubeJoin,
    sourceAlias: string | null,
    targetAlias: string | null
  ): SQL {
    const conditions: SQL[] = []

    // Process array of join conditions
    for (const joinOn of joinDef.on) {
      // Use actual column objects instead of aliases for regular table joins
      // Apply SQL isolation when using raw column objects to prevent mutation issues
      // (See CLAUDE.md SQL Object Isolation Pattern)
      const sourceCol = sourceAlias
        ? sql`${sql.identifier(sourceAlias)}.${sql.identifier(joinOn.source.name)}`
        : isolateSqlExpression(joinOn.source)

      const targetCol = targetAlias
        ? sql`${sql.identifier(targetAlias)}.${sql.identifier(joinOn.target.name)}`
        : isolateSqlExpression(joinOn.target)

      conditions.push(compareJoinKey(joinOn.as, sourceCol, targetCol))
    }

    return and(...conditions)!
  }

  /**
   * Get all reachable cubes from a starting cube
   * Useful for analyzing cube connectivity
   *
   * @param fromCube Starting cube name
   * @returns Set of all reachable cube names
   */
  getReachableCubes(fromCube: string): Set<string> {
    const reachable = new Set<string>([fromCube])
    const queue = [fromCube]

    while (queue.length > 0) {
      const currentCube = queue.shift()!

      for (const { nextCube } of this.neighbourSteps(currentCube, false)) {
        if (!reachable.has(nextCube)) {
          reachable.add(nextCube)
          queue.push(nextCube)
        }
      }
    }

    return reachable
  }

  // Private cache management

  private getCacheKey(fromCube: string, toCube: string, excluded: Set<string>): string {
    const excludedStr = Array.from(excluded).sort().join(',')
    return `${fromCube}:${toCube}:${excludedStr}`
  }

  private getFromCache(key: string): InternalJoinPathStep[] | null | undefined {
    const entry = this.connectivityCache.get(key)
    if (!entry) {
      return undefined
    }
    return entry.path
  }

  private setInCache(key: string, path: InternalJoinPathStep[] | null): void {
    this.connectivityCache.set(key, { path })
  }
}

type Neighbour = { nextCube: string; step: InternalJoinPathStep }

/**
 * Whether a belongsToMany join is walked only in its declared direction.
 * A canonical inner junction links the same records in either direction.
 * Walking it backwards avoids pairing unrelated records through a shared
 * parent. Optional junctions keep their declared direction.
 */
function isOneWayJunction(joinDef: CubeJoin, targetName: string): boolean {
  return joinDef.relationship === 'belongsToMany' &&
    (!joinDef.through || joinDef.sqlJoinType !== 'inner' || !joinDef.preferredFor?.includes(targetName))
}

/** Puts the preferred one of several joins between the same two cubes first, and keeps the order otherwise. */
function preferredFirst(neighbours: Neighbour[]): Neighbour[] {
  const isPreferred = ({ step }: Neighbour) =>
    step.joinDef.preferredFor?.includes(step.reversed ? step.fromCube : step.toCube) ?? false
  const placed = new Set<string>()
  return neighbours.flatMap(({ nextCube, step }) => {
    const key = `${nextCube}:${step.reversed ?? false}`
    if (placed.has(key)) return []
    placed.add(key)
    const parallel = neighbours.filter(other => other.nextCube === nextCube && other.step.reversed === step.reversed)
    return [...parallel.filter(isPreferred), ...parallel.filter(other => !isPreferred(other))]
  })
}

/** A many-to-many hop followed by a join back to its own junction table. */
export function revisitsJunction(
  previous: Pick<InternalJoinPathStep, 'joinDef' | 'reversed'>,
  step: InternalJoinPathStep
): boolean {
  const junction = previous.joinDef.through
  if (!junction) return false
  const keys = previous.reversed ? junction.sourceKey : junction.targetKey
  return keys.length > 0 && keys.every(key => step.joinDef.on.some(back =>
    (previous.reversed ? key.target : key.source) === (step.reversed ? back.source : back.target) &&
    (previous.reversed ? key.source : key.target) === (step.reversed ? back.target : back.source)))
}

/** True when each record has at most one record at the end of the step. */
function leadsToOne({ joinDef: { relationship }, reversed }: InternalJoinPathStep): boolean {
  return relationship === 'hasOne' || relationship === (reversed ? 'hasMany' : 'belongsTo')
}
