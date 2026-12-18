/**
 * JoinPlanner — builds the join plan for a multi-cube query.
 *
 * Resolves join paths between the primary cube and every other referenced cube,
 * expanding belongsToMany relationships and materialising join conditions.
 * Extracted from LogicalPlanner.
 */

import type {
  Cube,
  CubeJoin,
  SemanticQuery
} from '../types/index.js'
import {
  resolveCubeReference,
  getJoinType,
  reverseRelationship
} from '../cube-utils.js'
import { t } from '../../i18n/runtime.js'
import { refusal } from '../validation-diagnostic.js'
import { type InternalJoinPathStep, type JoinPathResolver, revisitsJunction } from '../resolvers/join-path-resolver.js'
import { ResolverCache, analyzeCubeUsage, routeTo } from './planner-utils.js'
import { collectDimensionCubeNames } from './cte-planner-helpers.js'
import type { PlannedJoin } from './types.js'

export class JoinPlanner {
  constructor(private readonly resolverCache: ResolverCache) {}

  /**
   * Build join plan for multi-cube query
   * Supports both direct joins and transitive joins through intermediate cubes
   *
   * Uses query-aware path selection to prefer joining through cubes that have
   * measures in the query (e.g., joining Teams through EmployeeTeams when
   * EmployeeTeams.count is a measure)
   */
  buildJoinPlan(
    cubes: Map<string, Cube>,
    primaryCube: Cube,
    cubeNames: string[],
    _ctx: unknown,
    query: SemanticQuery,
    existenceCubes: Set<string> = new Set()
  ): PlannedJoin[] {
    const resolver = this.resolverCache.get(cubes)
    const joinCubes: PlannedJoin[] = []
    const processedCubes = new Set([primaryCube.name])

    // Cubes with measures are still needed for CTE pre-detection.
    const cubesWithMeasures = new Set<string>()
    if (query.measures) {
      for (const measure of query.measures) {
        const [cubeName] = measure.split('.')
        cubesWithMeasures.add(cubeName)
      }
    }

    const selected = analyzeCubeUsage({ ...query, filters: undefined })

    // Rust-style hinting: include all query member cubes to drive path selection.
    const preferredPathCubes = analyzeCubeUsage(query)

    // Pre-identify cubes that will become CTEs (hasMany relationships with measures)
    // IMPORTANT: We must NOT give "already processed" preference to CTE'd cubes because
    // when a cube becomes a CTE, its original table columns are replaced by CTE columns.
    // If we route join paths through a CTE'd cube, the join conditions will reference
    // the original table (e.g., productivity.departmentId) instead of the CTE alias,
    // causing "missing FROM-clause entry" errors.
    const willBeCTEd = new Set<string>()
    for (const cubeName of cubesWithMeasures) {
      if (cubeName === primaryCube.name) continue
      // Check if this cube has hasMany relationship from primary
      const hasManyJoin = this.findHasManyJoinDef(primaryCube, cubeName, cubes)
      if (hasManyJoin) {
        willBeCTEd.add(cubeName)
      }
    }

    // Find cubes to join (all except primary). Routes can go through cubes that are joined already, so the
    // nearest come first, and then as they are registered: the order of the query's members means nothing.
    const registered = [...cubes.keys()]
    const distance = new Map(cubeNames.map(name => [name, resolver.findPath(primaryCube.name, name)?.length ?? Infinity]))
    // Establish the measured rows before following their preferred filter
    // paths. Otherwise a filter can choose a different join to the measure.
    const cubesToJoin = cubeNames.filter(name => name !== primaryCube.name)
      .sort((a, b) => Number(existenceCubes.has(a)) - Number(existenceCubes.has(b)) ||
        (distance.get(a)! - distance.get(b)!) || registered.indexOf(a) - registered.indexOf(b))

    for (const cubeName of cubesToJoin) {
      if (processedCubes.has(cubeName)) {
        continue // Already processed
      }

      // When finding join paths, filter out CTE'd cubes from the "already processed" set.
      // This prevents the path scorer from preferring longer paths through CTE'd cubes
      // when shorter direct paths exist.
      // Example: Without this fix, Employees → Productivity → Departments would be chosen
      // over Employees → Departments because Productivity is "already processed", even though
      // Productivity is a CTE and its join conditions won't work.
      const effectiveProcessed = new Set(
        [...processedCubes].filter(c => !willBeCTEd.has(c))
      )

      // Use preferring method to route through cubes with measures when possible
      const joinPath = resolver.findPathPreferring(
        primaryCube.name,
        cubeName,
        preferredPathCubes,
        effectiveProcessed,
        selected.has(cubeName) ? undefined : cubesWithMeasures,
        existenceCubes
      )
      if (!joinPath || joinPath.length === 0) {
        throw refusal({ key: 'server.errors.noJoinPath', params: { fromCube: primaryCube.name, toCube: cubeName } })
      }

      // Add all cubes in the join path
      for (const { fromCube: pathFromCube, toCube, joinDef, reversed } of joinPath) {
        if (processedCubes.has(toCube)) {
          continue // Skip if already processed
        }

        const cube = cubes.get(toCube)
        if (!cube) {
          throw new Error(t('server.errors.cubeNotFound', { cubeName: toCube }))
        }

        joinCubes.push(this.buildJoinRef(cube, toCube, pathFromCube, joinDef as CubeJoin, reversed))
        processedCubes.add(toCube)
      }
    }

    // A later part of a path can start from a cube that was joined already. The
    // cubes before it are then on no route, and an inner join to one of them
    // would still remove records from the query.
    const needed = new Set(cubeNames.flatMap(name => routeTo(joinCubes, name)))
    return joinCubes.filter(join => needed.has(join))
  }

  /**
   * Join a cube that each record of a pre-aggregated cube has one record of through that cube,
   * so a total counts what its own records are linked to. Example: memberships by
   * team follow each membership's team, not every team of the membership's employee.
   *
   * @param joins - The planned joins, each after the join to its source
   * @param cubes - Registered cubes
   * @param query - Query to plan
   * @param isPreAggregated - Whether a join plan pre-aggregates a cube
   * @returns The joins by their final routes, without cubes that no route needs any more
   */
  followPreAggregatedCubes(
    joins: PlannedJoin[],
    cubes: Map<string, Cube>,
    query: SemanticQuery,
    isPreAggregated: (cubeName: string, joins: PlannedJoin[]) => boolean
  ): PlannedJoin[] {
    const resolver = this.resolverCache.get(cubes)
    const grouped = collectDimensionCubeNames({ ...query, filters: undefined }, '')
    const measured = new Set(query.measures?.map(member => member.split('.')[0]))
    const moved = new Set<string>()
    let routed = joins
    const pairs = joins.flatMap(({ target: { cube } }) => joins.filter(({ target }) => target.cube !== cube).map(planned => ({ cube, planned })))
    for (const { cube, planned } of pairs) {
      const other = planned.target.cube
      if (moved.has(other.name) || !mayFollowOwnLink(query, measured, cube, planned)) continue
      const step = this.ownLinkOfPreAggregated(resolver, routed, cube, planned, grouped, isPreAggregated)
      if (!step) continue
      moved.add(other.name)
      const join = this.buildJoinRef(other, other.name, cube.name, step.joinDef, step.reversed)
      routed = routed.map(each => each === planned ? join : each)
    }
    if (moved.size === 0) return joins

    const used = analyzeCubeUsage(query)
    const needed = new Set(routed.filter(join => used.has(join.target.name)).flatMap(join => routeTo(routed, join.target.name)))
    return routed.filter(join => needed.has(join))
      .sort((a, b) => routeTo(routed, a.target.name).length - routeTo(routed, b.target.name).length)
  }

  /**
   * The link of a pre-aggregated cube to the target of a planned join, when the
   * cube's route doesn't reach that target already and the join's source has no
   * pre-aggregation of its own.
   *
   * @param routed - The joins by their routes so far
   * @param grouped - Cubes that the query groups by
   */
  private ownLinkOfPreAggregated(
    resolver: JoinPathResolver,
    routed: PlannedJoin[],
    cube: Cube,
    planned: PlannedJoin,
    grouped: Set<string>,
    isPreAggregated: (cubeName: string, joins: PlannedJoin[]) => boolean
  ): InternalJoinPathStep | undefined {
    const other = planned.target.cube
    const route = routeTo(routed, cube.name)
    if (route.some(join => join.target.cube === other)) return undefined
    // A group needs a link to one record: with many, such as a company's offices and its staff, every office would
    // get all of them. A filter asks only whether one of the records that the cube's own link leads to passes.
    const step = resolver.findSubtotalJoin(cube.name, other.name, !grouped.has(other.name))
    if (!step || !isPreAggregated(cube.name, routed) || isPreAggregated(planned.sourceCubeName, routed)) return undefined
    // Rejoining a link through its optional endpoint loses links with no endpoint.
    const last = route.at(-1)
    if (last && revisitsJunction(last, step)) return undefined
    return step
  }

  /**
   * Build a single symbolic JoinRef for a join-path step. Handles belongsToMany
   * (junction-table) joins and regular (belongsTo/hasOne/hasMany) joins. The join
   * conditions and security WHERE are materialized later by DrizzlePlanBuilder;
   * only the join type is resolved here (it depends on the effective relationship).
   */
  private buildJoinRef(
    cube: Cube,
    toCube: string,
    pathFromCube: string,
    joinDef: CubeJoin,
    reversed: boolean | undefined
  ): PlannedJoin {
    // Compute effective relationship: reversed belongsTo↔hasMany
    const effectiveRelationship = reversed
      ? reverseRelationship(joinDef.relationship)
      : joinDef.relationship

    if (effectiveRelationship === 'belongsToMany' && joinDef.through) {
      const through = joinDef.through
      if (reversed) {
        // Normalize both legs once for the CTE, existence and regular join
        // builders. A custom comparison still takes its declared arguments.
        const flip = (keys: CubeJoin['on']): CubeJoin['on'] => keys.map(({ source, target, as }) => ({
          source: target, target: source, as: as && ((left, right) => as(right, left))
        }))
        const sourceKey = flip(through.targetKey)
        joinDef = {
          ...joinDef, targetCube: cube, on: sourceKey,
          through: { ...through, sourceKey, targetKey: flip(through.sourceKey) }
        }
      }
      // Emit a symbolic junction join. belongsToMany uses a single resolved join type.
      const junctionJoinType = getJoinType('belongsToMany', joinDef.sqlJoinType) as 'inner' | 'left' | 'right' | 'full'

      return {
        target: { name: cube.name, cube },
        alias: `${toCube.toLowerCase()}_cube`,
        joinType: junctionJoinType,
        reversed: false,
        joinDef,
        sourceCubeName: pathFromCube,
        relationship: 'belongsToMany',
        junctionTable: {
          table: through.table,
          alias: `junction_${toCube.toLowerCase()}`,
          joinType: junctionJoinType,
          sourceCubeName: pathFromCube
        }
      }
    }

    // Regular join (belongsTo, hasOne, hasMany).
    const joinType = getJoinType(effectiveRelationship, joinDef.sqlJoinType) as 'inner' | 'left' | 'right' | 'full'

    return {
      target: { name: cube.name, cube },
      alias: `${toCube.toLowerCase()}_cube`,
      joinType,
      reversed: reversed ?? false,
      joinDef,
      sourceCubeName: pathFromCube,
      relationship: effectiveRelationship as 'belongsTo' | 'hasOne' | 'hasMany' | 'belongsToMany'
    }
  }

  /**
   * Find hasMany join definition from primary cube to target cube
   */
  findHasManyJoinDef(
    primaryCube: Cube,
    targetCubeName: string,
    cubes?: Map<string, Cube>
  ): CubeJoin | null {
    if (!primaryCube.joins) {
      return null
    }

    // Look through all joins from primary cube
    for (const [, joinDef] of Object.entries(primaryCube.joins)) {
      const resolvedTargetCube = resolveCubeReference(joinDef.targetCube, cubes)
      if (!resolvedTargetCube) continue
      if (resolvedTargetCube.name === targetCubeName && joinDef.relationship === 'hasMany') {
        return joinDef as CubeJoin
      }
    }

    return null
  }
}

function leadsToOne(relationship: string): boolean {
  return relationship === 'belongsTo' || relationship === 'hasOne'
}

/**
 * Whether a cube might reach the target of a planned join by a link of its own:
 * the query groups or filters by the target, and the join doesn't start from the cube.
 *
 * @param measured - Cubes whose measures the query selects
 */
function mayFollowOwnLink(query: SemanticQuery, measured: Set<string>, cube: Cube, planned: PlannedJoin): boolean {
  if (!collectDimensionCubeNames(query, cube.name).has(planned.target.cube.name)) return false
  // A fact's own to-one link already determines the record, e.g. the
  // department of a time entry can differ from the employee's department.
  if (measured.has(planned.sourceCubeName) && planned.relationship && leadsToOne(planned.relationship) && !planned.reversed) return false
  return planned.sourceCubeName !== cube.name
}
