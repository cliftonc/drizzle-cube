/**
 * CTEPlanner — decides which joined cubes require pre-aggregation CTEs to
 * prevent measure inflation (fan-out), and computes the CTE specifications.
 *
 * This is the most intricate planning phase: it handles multi-hop fan-out
 * absorption (intermediate hasMany tables folded into a CTE), propagating
 * filters, downstream join-key inclusion, and calculated-measure dependency
 * expansion. Extracted from LogicalPlanner.
 */

import { Table, getTableName, is } from 'drizzle-orm'
import type {
  Cube,
  QueryContext,
  PhysicalQueryPlan,
  SemanticQuery,
  DownstreamJoinKeyInfo,
  IntermediateJoinInfo,
  PreAggregationCTEInfo
} from '../types/index.js'
import { hasOwnComparison, resolveCubeBase } from '../cube-utils.js'
import { categorizeForPostAggregation, isPostAggregationWindow, measureForFilter } from '../measure-classification.js'
import { getCountColumn } from '../count-measure.js'
import { sqliteKeyCanMatchSeveralRows } from './sqlite-join-keys.js'
import { flattenFilters } from '../filter-cache.js'
import { CalculatedMeasureResolver } from '../resolvers/calculated-measure-resolver.js'
import { measuredCubes, optionalCountCollection, routeTo } from './planner-utils.js'
import { FilterPropagation } from './filter-propagation.js'
import type { PlannedJoin } from './types.js'
import {
  type CTEJoinKey,
  collectDimensionCubeNames,
  deriveCTEJoinKeys,
  deriveDownstreamJoinKeys,
  orientJoinKeys,
  nameCTEJoinKeys,
  primaryKeyColumns,
  primaryKeyJoinKeys
} from './cte-planner-helpers.js'

/** What joins a CTE to the rest of the query. */
interface CTELink {
  joinKeys: CTEJoinKey[]
  intermediateJoins?: IntermediateJoinInfo[]
}

/** A CTE cube's planned route, and what the CTE absorbs of it. */
interface CTERoute {
  path: PlannedJoin[]
  intermediateJoins: IntermediateJoinInfo[]
  correctJoinKeys: CTEJoinKey[]
}

type CTEReason = 'hasMany' | 'fanOutPrevention'

/** The joined cubes whose joins multiply rows. */
interface MultiplyingJoins {
  hasManyTargets: Set<string>
  belongsToTargetsWithMeasures: Set<string>
}

/** A list that has items, or undefined. */
function nonEmpty<T>(items: T[] | undefined): T[] | undefined {
  return items && items.length > 0 ? items : undefined
}

/** Why a joined cube with measures needs a CTE, if it does. */
function cteReasonFor(cubeName: string, { hasManyTargets, belongsToTargetsWithMeasures }: MultiplyingJoins): CTEReason | undefined {
  // Direct hasMany/belongsToMany target → 'hasMany' (SUM in outer query)
  if (hasManyTargets.has(cubeName)) return 'hasMany'
  // belongsTo join with measures → grain mismatch with primary
  if (belongsToTargetsWithMeasures.has(cubeName)) return 'fanOutPrevention'
  // There's a hasMany elsewhere that multiplies rows.
  // This cube has measures and is not the hasMany target → fanOutPrevention.
  if (hasManyTargets.size > 0) return 'fanOutPrevention'
  return undefined
}

/**
 * A custom comparison takes real columns and can read other fields of
 * the same row. Keep its source in scope, and the target too when the
 * comparison runs on the outer join from a junction table.
 */
function cubesNeedingOwnRows(joinCubes: PlannedJoin[]): Set<string> {
  const needsOwnRows = new Set<string>()
  for (const { joinDef: { on, through }, sourceCubeName, target } of joinCubes) {
    if (hasOwnComparison(through?.sourceKey ?? on)) needsOwnRows.add(sourceCubeName)
    if (through && hasOwnComparison(through.targetKey)) needsOwnRows.add(target.name)
  }
  return needsOwnRows
}

/** Whether the query groups by a correlated dimension of the joined cube. */
function groupsByCorrelatedDimension(query: SemanticQuery, { target }: PlannedJoin): boolean {
  return query.dimensions?.some(member => {
    const [name, field] = member.split('.')
    return name === target.name && target.cube.dimensions[field]?.correlatesOn
  }) === true
}

export class CTEPlanner {
  constructor(private readonly filterPropagation: FilterPropagation) {}

  /**
   * Plan pre-aggregation CTEs for hasMany relationships to prevent fan-out
   * Note: belongsToMany relationships handle fan-out differently through their junction table structure
   * and don't require CTEs - the two-hop join with the junction table provides natural grouping
   *
   * CRITICAL FAN-OUT PREVENTION LOGIC:
   * When a query contains ANY hasMany relationship in the join graph, ALL cubes with measures
   * that could be affected by row multiplication need CTEs. This includes:
   *
   * 1. Cubes with direct hasMany FROM primary (existing logic)
   * 2. Cubes with measures that would be multiplied due to hasMany elsewhere in the query
   *    - Example: Query has Departments.totalBudget + Productivity.recordCount
   *    - Employees hasMany → Productivity causes row multiplication
   *    - Departments.totalBudget would be inflated without CTE pre-aggregation
   */
  planPreAggregationCTEs(
    cubes: Map<string, Cube>,
    primaryCube: Cube,
    joinCubes: PlannedJoin[],
    query: SemanticQuery,
    ctx: QueryContext
  ): PhysicalQueryPlan['preAggregationCTEs'] {
    const preAggCTEs: PhysicalQueryPlan['preAggregationCTEs'] = []

    if (query.ungrouped || !query.measures?.length) {
      return preAggCTEs // Raw rows must retain every matching record
    }

    // Step 1: Compute CTE reasons from the actual join plan (not all registered cubes)
    const cteReasons = this.computeCTEReasons(primaryCube, joinCubes, query, ctx)

    // Step 2: If no CTE reasons, no CTEs needed
    if (cteReasons.size === 0) {
      return preAggCTEs
    }

    // Step 3: For each join cube that needs a CTE, build it
    for (const joinCubeEntry of joinCubes) {
      const cteReason = cteReasons.get(joinCubeEntry.target.name)
      if (!cteReason) continue

      const cte = this.buildCTEForJoinCube(
        joinCubeEntry,
        cteReason,
        cubes,
        primaryCube,
        query,
        joinCubes,
        cteReasons,
        ctx
      )
      if (cte) {
        preAggCTEs.push(cte)
      }
    }

    nameCTEJoinKeys(preAggCTEs)
    return preAggCTEs
  }

  /**
   * Build a single pre-aggregation CTE for one join-cube entry, or return null
   * when the cube contributes no aggregate measures / has no resolvable join.
   */
  private buildCTEForJoinCube(
    joinCubeEntry: PlannedJoin,
    cteReason: 'hasMany' | 'fanOutPrevention',
    cubes: Map<string, Cube>,
    primaryCube: Cube,
    query: SemanticQuery,
    joinCubes: PlannedJoin[],
    cteReasons: ReadonlyMap<string, unknown>,
    ctx: QueryContext
  ): NonNullable<PhysicalQueryPlan['preAggregationCTEs']>[number] | null {
    const cube = joinCubeEntry.target.cube
    const alias = joinCubeEntry.alias

    // Get measures from this cube (SELECT + filters)
    const allMeasuresFromThisCube = this.measuresFromCube(query, cube)

    if (allMeasuresFromThisCube.length === 0) {
      return null // No measures from this cube
    }

    // Resolve join keys + any intermediate joins to absorb (multi-hop fan-out)
    const { joinKeys, intermediateJoins, nearest } = this.resolveCTEJoinKeys(primaryCube, cube, joinCubes, query, cubes)

    // Find propagating filters from related cubes that should apply to this CTE
    const propagatingFilters = this.filterPropagation.findPropagatingFilters(query, cube, cubes, joinCubes, ctx)

    const allAggregateMeasures = this.aggregateMeasuresOf(cube, allMeasuresFromThisCube)

    if (allAggregateMeasures.length === 0) {
      return null
    }

    // Expand calculated measures to include their dependencies
    const expandedAggregateMeasures = this.expandCalculatedMeasureDependencies(
      cube,
      allAggregateMeasures
    )

    const downstreamJoinKeys = this.keysOfJoinsThroughCTE(cube, query, joinCubes, cteReasons)

    return {
      cube,
      alias,
      cteAlias: `${cube.name.toLowerCase()}_agg`,
      joinKeys,
      measures: expandedAggregateMeasures,
      propagatingFilters: nonEmpty(propagatingFilters),
      downstreamJoinKeys: nonEmpty(downstreamJoinKeys),
      intermediateJoins: nonEmpty(intermediateJoins),
      directLink: nearest && this.linkDirectly(cube, nearest, intermediateJoins ?? [], joinCubes, query, cteReasons, ctx),
      cteType: 'aggregate',
      cteReason
    }
  }

  /** The cube's measures that the query selects or filters by, each once. */
  private measuresFromCube(query: SemanticQuery, cube: Cube): string[] {
    const measuresFromSelect = (query.measures ?? []).filter(m => m.startsWith(cube.name + '.'))
    const measuresFromFilters = this.extractMeasuresFromFilters(query, cube)
    return [...new Set([...measuresFromSelect, ...measuresFromFilters])]
  }

  /**
   * The measures that the CTE aggregates: the cube's aggregate measures, and the
   * base measures of its window measures.
   */
  private aggregateMeasuresOf(cube: Cube, measures: string[]): string[] {
    // Categorize measures for post-aggregation window function handling
    const cubeMap = new Map([[cube.name, cube]])
    const { aggregateMeasures, requiredBaseMeasures } = categorizeForPostAggregation(
      measures,
      cubeMap
    )

    // Combine aggregate measures with base measures required by window functions
    return [...new Set([
      ...aggregateMeasures,
      ...Array.from(requiredBaseMeasures).filter(m => m.startsWith(cube.name + '.'))
    ])]
  }

  /**
   * A cube joined from this one joins through the CTE, which carries its key, unless
   * it has a CTE of its own. A cube that only a window measure names has none.
   */
  private keysOfJoinsThroughCTE(
    cube: Cube,
    query: SemanticQuery,
    joinCubes: PlannedJoin[],
    cteReasons: ReadonlyMap<string, unknown>
  ): DownstreamJoinKeyInfo[] {
    const readElsewhere = collectDimensionCubeNames(query, cube.name)
    return this.keysOfJoinsFrom(joinCubes.filter(({ sourceCubeName, target }) =>
      sourceCubeName === cube.name && (readElsewhere.has(target.name) || !this.isPreAggregated(target.name, query, joinCubes, cteReasons))))
  }

  /**
   * Resolve the join keys (and any intermediate joins to absorb) for a CTE cube.
   *
   * Analyses the path from primary to the CTE cube: if an intermediate hasMany
   * exists, returns the corrected keys plus intermediate joins, and the link to the
   * nearest cube for queries that keep the cubes between. Otherwise only that link.
   */
  private resolveCTEJoinKeys(
    primaryCube: Cube,
    cube: Cube,
    joinCubes: PlannedJoin[],
    query: SemanticQuery,
    cubes: Map<string, Cube>
  ): CTELink & { nearest?: CTELink } {
    const parentLink = this.linkThroughVisibleParent(primaryCube, cube, joinCubes, query, cubes)
    if (parentLink) {
      return { ...parentLink, nearest: parentLink }
    }

    const route = this.analyzeRoute(joinCubes, cube.name)
    const { path, intermediateJoins, correctJoinKeys } = route
    if (intermediateJoins.length > 0) {
      // Multi-hop fan-out scenario: corrected keys + absorbed intermediate joins
      const firstJoin = path[0].joinDef
      const compared = hasOwnComparison(firstJoin.on)
      return {
        joinKeys: compared ? primaryKeyJoinKeys(primaryCube, cube) : correctJoinKeys,
        intermediateJoins: [
          ...(compared ? [{ cube: primaryCube, joinDef: firstJoin, joinedOutside: true }] : []),
          ...intermediateJoins
        ],
        nearest: this.canLinkToNearest(route) ? this.linkToNearest(primaryCube, cube, route) : undefined
      }
    }

    const nearest = this.linkToNearest(primaryCube, cube, route)
    return { ...nearest, nearest }
  }

  /**
   * SQLite may compare the parent key differently from GROUP BY on the foreign
   * key. Match the visible parent first, then group by its own key. This also
   * keeps the parent's collation when the preferred route is the inverse lookup.
   *
   * @returns The link through the primary cube, or undefined when the query
   *   needs no such link
   */
  private linkThroughVisibleParent(
    primaryCube: Cube,
    cube: Cube,
    joinCubes: PlannedJoin[],
    query: SemanticQuery,
    cubes: Map<string, Cube>
  ): CTELink | undefined {
    if (joinCubes.length !== 1 || joinCubes[0].relationship !== 'hasMany' ||
        !joinCubes[0].joinDef.on.some(({ source, target }) => sqliteKeyCanMatchSeveralRows(source, target, true))) {
      return undefined
    }
    const link = optionalCountCollection(query, primaryCube.name, cube.name, cubes)
    if (link?.parent !== primaryCube.name) {
      return undefined
    }
    const joinKeys = primaryKeyColumns(primaryCube) ? primaryKeyJoinKeys(primaryCube, cube)
      : orientJoinKeys(link.collection.on.map(({ source }) => ({ source, target: source })))
    return { joinKeys, intermediateJoins: [{ cube: primaryCube, joinDef: link.collection, joinedOutside: true }] }
  }

  /**
   * The links of a CTE in a query that keeps each cube's records apart. Cubes that the
   * join plan reaches from the CTE's cube join through the CTE.
   */
  private linkDirectly(
    cube: Cube,
    { joinKeys, intermediateJoins }: CTELink,
    absorbed: IntermediateJoinInfo[],
    joinCubes: PlannedJoin[],
    query: SemanticQuery,
    cteReasons: ReadonlyMap<string, unknown>,
    context: QueryContext
  ): PreAggregationCTEInfo['directLink'] {
    const path = routeTo(joinCubes, cube.name)
    const onTheWay = new Set(path.map(join => join.sourceCubeName))
    const preAggregated = (name: string) => this.isPreAggregated(name, query, joinCubes, cteReasons)
    const readElsewhere = collectDimensionCubeNames(query, cube.name)
    const reached = joinCubes.filter(({ sourceCubeName, target, joinDef }) => sourceCubeName === cube.name &&
      (readElsewhere.has(target.name) || joinDef.through || !preAggregated(target.name)))
    return {
      joinKeys,
      intermediateJoins,
      downstreamJoinKeys: this.keysOfJoinsFrom(reached),
      shared: path.some(({ relationship }) => relationship === 'belongsTo' || relationship === 'belongsToMany'),
      required: reached.some(({ target }) => !readElsewhere.has(target.name)) ||
        absorbed.some(({ joinedOutside, joinDef, cube: between, cube: { name } }) => joinDef.through || (!joinedOutside && (
          this.isJunction(between, joinCubes, context) ||
          (readElsewhere.has(name) && !preAggregated(name)) ||
          joinCubes.some(({ sourceCubeName, target }) => sourceCubeName === name && target.name !== cube.name &&
            (!onTheWay.has(target.name) || preAggregated(target.name)))
        )))
    }
  }

  /** False for a join's own comparison without a primary key to link by. */
  private canLinkToNearest({ path, intermediateJoins }: CTERoute): boolean {
    const { joinDef } = path.at(-1)!
    return !hasOwnComparison(joinDef.on) || primaryKeyColumns(intermediateJoins.at(-1)!.cube) !== undefined
  }

  /** The keys that join a CTE cube to the cube next to it on the path from the primary cube. */
  private linkToNearest(
    primaryCube: Cube,
    cube: Cube,
    { path }: CTERoute
  ): CTELink {
    const { joinDef, reversed } = path.at(-1)!
    const linkedCube = path.at(-2)?.target.cube ?? primaryCube

    // The join's own comparison can read any column of either cube, so it has to run on their
    // rows, inside the CTE.
    if (hasOwnComparison(joinDef.on)) {
      return {
        joinKeys: primaryKeyJoinKeys(linkedCube, cube),
        intermediateJoins: [{ cube: linkedCube, joinDef, joinedOutside: true }]
      }
    }

    return {
      joinKeys: deriveCTEJoinKeys(joinDef, reversed).map(key => ({
        ...key,
        ...(joinDef.through ? { sourceIsJunction: true } : { sourceCubeName: linkedCube.name })
      }))
    }
  }

  /**
   * The planned route from the primary cube to a CTE cube. When a hasMany step before the
   * last one multiplies rows, the CTE absorbs the cubes between and is keyed by the first
   * step instead.
   *
   * @param joinCubes The query's planned joins
   * @param targetCubeName The CTE cube
   */
  private analyzeRoute(joinCubes: PlannedJoin[], targetCubeName: string): CTERoute {
    const path = routeTo(joinCubes, targetCubeName)
    if (!path.slice(0, -1).some(({ relationship }) => relationship === 'hasMany')) {
      return { path, intermediateJoins: [], correctJoinKeys: [] }
    }
    return {
      path,
      intermediateJoins: path.slice(0, -1).map(({ target }, index) => ({ cube: target.cube, joinDef: path[index + 1].joinDef })),
      correctJoinKeys: orientJoinKeys(path[0].joinDef.on, path[0].reversed)
        .map(key => ({ ...key, sourceCubeName: path[0].sourceCubeName }))
    }
  }

  /**
   * Compute CTE reasons from the actual join plan entries.
   *
   * Instead of scanning all registered cubes (which causes false positives when
   * unrelated hasMany relationships exist), this walks only the planned joins
   * using the `relationship` field now stored on each JoinCubePlanEntry.
   *
   * Algorithm:
   * 1. Scan join plan entries for hasMany/belongsToMany relationships
   * 2. If none found, or the query is a plain-join shape → return empty map (no CTEs needed)
   * 3. hasMany/belongsToMany targets with measures → 'hasMany'
   * 4. Other join cubes with measures (not hasMany source) → 'fanOutPrevention'
   */
  computeCTEReasons(
    primaryCube: Cube,
    joinCubes: PlannedJoin[],
    query: SemanticQuery,
    context: QueryContext
  ): Map<string, CTEReason> {
    const reasons = new Map<string, CTEReason>()

    // Identify cubes with measures in the query (needed for both paths)
    const cubesWithMeasures = measuredCubes(query)

    // Step 1: Classify join relationships from the actual join plan.
    const multiplying = this.classifyMultiplyingJoins(joinCubes, cubesWithMeasures)

    // Step 2: No multiplication risk → no CTEs needed
    if (multiplying.hasManyTargets.size === 0 && multiplying.belongsToTargetsWithMeasures.size === 0) {
      return reasons
    }

    if (this.isPlainJoinShape(primaryCube, joinCubes, query, context)) {
      return reasons
    }

    // Step 3: Assign CTE reasons
    for (const jc of this.preAggregableJoins(joinCubes, query, cubesWithMeasures, context)) {
      const reason = cteReasonFor(jc.target.name, multiplying)
      if (reason) reasons.set(jc.target.name, reason)
    }

    return reasons
  }

  /**
   * Two kinds of grain mismatch cause measure inflation:
   *
   * A) hasMany / belongsToMany: the joined cube's rows multiply the primary's rows.
   *    → The joined cube needs a 'hasMany' CTE (SUM in outer query).
   *    → Other cubes with measures also need 'fanOutPrevention' (MAX in outer query).
   *
   * B) belongsTo: the primary has MULTIPLE rows per joined row (many-to-one).
   *    Even without any hasMany, SUM(joinedCube.measure) is inflated by the number
   *    of primary rows per join key (e.g., SUM(dept.budget) inflated by employee count).
   *    → The belongsTo-joined cube with measures needs 'fanOutPrevention'.
   */
  private classifyMultiplyingJoins(joinCubes: PlannedJoin[], cubesWithMeasures: Set<string>): MultiplyingJoins {
    const hasManyTargets = new Set<string>()
    const belongsToTargetsWithMeasures = new Set<string>()

    for (const jc of joinCubes) {
      if (jc.relationship === 'hasMany' || jc.relationship === 'belongsToMany') {
        hasManyTargets.add(jc.target.name)
      } else if (jc.relationship === 'belongsTo' && cubesWithMeasures.has(jc.target.name)) {
        // belongsTo from primary → primary has many rows per joined row
        // The joined cube's measures are at risk of inflation
        belongsToTargetsWithMeasures.add(jc.target.name)
      }
    }

    return { hasManyTargets, belongsToTargetsWithMeasures }
  }

  /**
   * The joined cubes that can have a CTE: cubes with measures in the query, other
   * than cubes grouped by a correlated dimension, cubes whose own rows the joins
   * must read, and junctions.
   */
  private preAggregableJoins(
    joinCubes: PlannedJoin[],
    query: SemanticQuery,
    cubesWithMeasures: Set<string>,
    context: QueryContext
  ): PlannedJoin[] {
    const needsOwnRows = cubesNeedingOwnRows(joinCubes)
    return joinCubes.filter(jc => {
      // A correlated dimension groups by both its value and its record key.
      // Both must still be available when the totals are combined.
      if (groupsByCorrelatedDimension(query, jc)) return false
      return cubesWithMeasures.has(jc.target.name) && !needsOwnRows.has(jc.target.name) && !this.isJunction(jc.target.cube, joinCubes, context)
    })
  }

  /**
   * Whether the plan links two other cubes through this cube's own table. The link is then
   * one of the cube's records, so the plan joins the cube itself and both read the same row.
   */
  private isJunction(cube: Cube, joinCubes: PlannedJoin[], context: QueryContext): boolean {
    const { from } = resolveCubeBase(cube, context)
    return joinCubes.some(({ junctionTable, sourceCubeName, target }) =>
      junctionTable?.table === from && ![sourceCubeName, target.name].includes(cube.name))
  }

  /**
   * Whether the query has a shape whose measures a plain join computes
   * correctly, so it needs no pre-aggregation CTE. Every other query keeps the
   * CTE.
   *
   * The one allowed shape is a lone hasMany cube joined straight from the
   * primary cube, which a plain join reads once per row, as Cube does:
   * - the plan's only join is a left hasMany join from the primary cube on one
   *   plain equality with the primary cube's primary key column, whichever cube
   *   declares the join, so each row of the hasMany cube meets at most one
   *   primary row;
   * - the primary cube reads one table with no joins of its own. The hasMany
   *   cube may join tables of its own: the plain join applies them inside the
   *   cube's join, as the CTE applies them inside the CTE. Every relation of
   *   both cubes is a Drizzle table, and their names, aliases included, differ;
   *   a view, subquery or raw SQL relation keeps the CTE;
   * - every measure counts a column of the hasMany cube or one of its internal
   *   joins. The CTE path re-aggregates `countDistinct` and `number` per
   *   join key with SUM and MAX, which is wrong for a group that spans several
   *   keys, and returns null rather than 0 for a primary row with no match.
   *   A selected `calculated` measure must depend on at least one of these
   *   counts. Its other dependencies may be safe calculated formulas. Every
   *   template divides only by `NULLIF({member}, 0)` or a non-zero number.
   *   The plain join gives a primary row with no match a count of 0, which
   *   an unguarded division turns into an error on PostgreSQL;
   * - every dimension is a dimension of the primary cube, whose rows the left
   *   join never empties, every filter is on the primary key, and the query has
   *   no time dimensions;
   * - the query is not ungrouped and has no funnel, flow or retention.
   *
   * `order`, `limit`, `offset` and `total` act on the grouped rows, which the
   * plain join and the CTE path name alike, and `fillMissingDatesValue` only
   * fills time-dimension gaps.
   *
   * The decision reads only the members the query names and the planned joins,
   * never the joins the hasMany cube declares to cubes the query doesn't name.
   */
  private isPlainJoinShape(
    primaryCube: Cube,
    joinCubes: PlannedJoin[],
    query: SemanticQuery,
    context: QueryContext
  ): boolean {
    if (joinCubes.length !== 1) return false
    const [join] = joinCubes
    if (join.relationship !== 'hasMany' || join.joinType !== 'left' || join.sourceCubeName !== primaryCube.name) return false
    if (join.joinDef.on.length !== 1) return false
    const [key] = join.joinDef.on
    const primaryKeys = Object.entries(primaryCube.dimensions ?? {}).filter(([, dimension]) => dimension.primaryKey)
    if (key.as || primaryKeys.length !== 1) return false
    const primaryKeyColumn = primaryKeys[0][1].sql
    if (key.source !== primaryKeyColumn && key.target !== primaryKeyColumn) return false
    // A reversed comparison uses the child's collation.
    if (sqliteKeyCanMatchSeveralRows(key.source, key.target, join.joinDef.relationship === 'belongsTo')) return false
    const primaryKeyMember = `${primaryCube.name}.${primaryKeys[0][0]}`

    const cube = join.target.cube
    const primaryDefinition = primaryCube.sql(context)
    const cubeDefinition = cube.sql(context)
    if (primaryDefinition.joins?.length) return false
    const relations = [primaryDefinition.from, cubeDefinition.from, ...(cubeDefinition.joins ?? []).map(each => each.table)]
    const tables = relations.filter(relation => is(relation, Table))
    const tableNames = new Set(tables.map(table => getTableName(table)))
    if (tables.length !== relations.length || tableNames.size !== tables.length) return false

    const measures = query.measures ?? []
    const countMembers = new Set<string>()
    for (const member of this.expandCalculatedMeasureDependencies(cube, measures)) {
      const [cubeName, field] = member.split('.')
      const measure = cubeName === cube.name ? cube.measures?.[field] : undefined
      if (measure?.type === 'calculated') {
        if (!measure.calculatedSql || !CalculatedMeasureResolver.dividesOnlyBySafeDivisors(measure.calculatedSql)) return false
        continue
      }
      if (!measure) return false
      const column = getCountColumn(measure)
      if (!column || column.table === primaryDefinition.from || !tables.includes(column.table)) return false
      countMembers.add(member)
    }
    if (countMembers.size === 0 || !measures.every(member => countMembers.has(member) ||
      this.expandCalculatedMeasureDependencies(cube, [member]).some(dependency => countMembers.has(dependency))
    )) return false

    if (query.timeDimensions?.length || query.ungrouped || query.funnel || query.flow || query.retention) return false
    if (!flattenFilters(query.filters ?? []).every(filter => filter.member === primaryKeyMember)) return false
    return (query.dimensions ?? []).every(member => {
      const [cubeName, field] = member.split('.')
      return cubeName === primaryCube.name && primaryCube.dimensions?.[field] !== undefined
    })
  }

  /**
   * Whether the query reads a joined cube's totals from a CTE of its own. A window
   * measure is not one: it works on its base measure, which the query names itself.
   */
  private isPreAggregated(name: string, query: SemanticQuery, joinCubes: PlannedJoin[], cteReasons: ReadonlyMap<string, unknown>): boolean {
    const measures = joinCubes.find(each => each.target.name === name)?.target.cube.measures
    const members = [...query.measures ?? [], ...flattenFilters(query.filters ?? []).map(filter => filter.member)]
    return cteReasons.has(name) && members.some(member => {
      const measure = member.startsWith(`${name}.`) ? measures?.[member.slice(name.length + 1)] : undefined
      return measure !== undefined && !isPostAggregationWindow(measure)
    })
  }

  /** The keys that a cube's CTE carries for the planned joins that start from the cube. */
  private keysOfJoinsFrom(joins: PlannedJoin[]): DownstreamJoinKeyInfo[] {
    return joins.map(({ target, joinDef, reversed }) => ({
      targetCubeName: target.name,
      throughJunction: joinDef.relationship === 'belongsToMany' && !!joinDef.through,
      joinKeys: deriveDownstreamJoinKeys(joinDef, reversed)
    }))
  }

  /**
   * Expand calculated measures to include their dependencies
   */
  private expandCalculatedMeasureDependencies(
    cube: Cube,
    measures: string[]
  ): string[] {
    const expandedSet = new Set<string>()
    const toProcess = [...measures]

    while (toProcess.length > 0) {
      const measureName = toProcess.pop()!
      if (expandedSet.has(measureName)) {
        continue
      }

      expandedSet.add(measureName)

      const [, fieldName] = measureName.split('.')
      if (!cube.measures || !cube.measures[fieldName]) {
        continue
      }

      const measure = cube.measures[fieldName]

      // If it's a calculated measure, extract its dependencies
      if (measure.type === 'calculated' && measure.calculatedSql) {
        const deps = this.extractDependenciesFromTemplate(measure.calculatedSql, cube.name)
        for (const dep of deps) {
          if (!expandedSet.has(dep)) {
            toProcess.push(dep)
          }
        }
      }
    }

    return Array.from(expandedSet)
  }

  /**
   * Extract measure references from calculatedSql template
   */
  private extractDependenciesFromTemplate(calculatedSql: string, cubeName: string): string[] {

    // Guard against excessive input length to prevent ReDoS
    if (calculatedSql.length > 1000) return []

    const regex = /\{([^}]+)\}/g
    const matches = calculatedSql.matchAll(regex)
    const deps: string[] = []

    for (const match of matches) {
      const ref = match[1].trim()
      // Handle both {measure} and {Cube.measure} formats
      if (ref.includes('.')) {
        deps.push(ref)
      } else {
        deps.push(`${cubeName}.${ref}`)
      }
    }

    return deps
  }

  /**
   * Extract measures referenced in filters (for CTE inclusion)
   */
  private extractMeasuresFromFilters(query: SemanticQuery, cube: Cube): string[] {
    const measures: string[] = []

    if (!query.filters) {
      return measures
    }

    for (const filter of query.filters) {
      this.extractMeasuresFromFilter(filter, cube, measures)
    }

    return measures
  }

  /**
   * Recursively extract measures from filters for a specific cube
   * Only includes filter members that are actually measures (not dimensions)
   */
  private extractMeasuresFromFilter(filter: any, targetCube: Cube, measures: string[]): void {
    // Handle logical filters (AND/OR)
    if ('and' in filter || 'or' in filter) {
      const logicalFilters = filter.and || filter.or || []
      for (const subFilter of logicalFilters) {
        this.extractMeasuresFromFilter(subFilter, targetCube, measures)
      }
      return
    }

    // Handle simple filter condition
    if ('member' in filter) {
      const memberName = filter.member
      const [cubeName, fieldName] = memberName.split('.')
      if (cubeName === targetCube.name) {
        // Only include if this is actually a measure, not a dimension
        // Dimension filters should not trigger CTE creation
        if (measureForFilter(targetCube, fieldName)) {
          measures.push(memberName)
        }
        // Dimension filters are intentionally excluded - they don't cause fan-out
        // and shouldn't trigger pre-aggregation CTEs
      }
    }
  }
}
