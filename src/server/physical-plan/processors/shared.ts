import type { SQL } from 'drizzle-orm'

import type { DatabaseAdapter } from '../../adapters/base-adapter.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import type { CTEBuilder } from '../../builders/cte-builder.js'
import type {
  Cube,
  JoinKeyInfo,
  PhysicalQueryPlan
} from '../../types/index.js'

export interface PhysicalBuildDependencies {
  queryBuilder: DrizzleSqlBuilder
  cteBuilder: CTEBuilder
  databaseAdapter: DatabaseAdapter
}

export interface DownstreamJoinState {
  cteAlias: string
  joinKeys: JoinKeyInfo[]
}

export interface CTEBuildState {
  /** Subtotals that must still be present after all outer joins. */
  requiredMatches: SQL[]
  preBuiltFilterMap: Map<string, SQL[]>
  ctes: any[]
  cteAliasMap: Map<string, string>
  downstreamCubeMap: Map<string, DownstreamJoinState>
}

export interface JoinBuildState {
  drizzleQuery: any
  allWhereConditions: SQL[]
  cubesWithSecurityInJoin: Set<string>
  absorbedIntermediateCubes: Set<string>
}

export type SelectionMap = Record<string, any>

/** The plan's joined rows before grouping, and the parts a grouping needs. */
export interface PreparedRows {
  cteState: CTEBuildState
  allCubes: Map<string, Cube>
  /** The query's members, read from a pre-aggregation where one holds them */
  selections: SelectionMap
  /** Selects from the filtered rows. Names the plan's CTEs in the query unless given others. */
  selectRows: (selected: SelectionMap, ctes?: any[]) => any
  /** Joins the plan's cubes along its routes, refusing links that conflict, without the query's filters. */
  joinRows: (selected: SelectionMap) => JoinBuildState
}

/**
 * Apply a join of the given type to a Drizzle query builder.
 * Shared by the physical-plan builders that assemble CTE/merge queries.
 */
export function applyJoinByType(
  drizzleQuery: any,
  joinType: 'inner' | 'left' | 'right' | 'full',
  joinTarget: any,
  joinCondition: SQL
): any {
  switch (joinType) {
    case 'inner':
      return drizzleQuery.innerJoin(joinTarget, joinCondition)
    case 'right':
      return drizzleQuery.rightJoin(joinTarget, joinCondition)
    case 'full':
      return drizzleQuery.fullJoin(joinTarget, joinCondition)
    case 'left':
    default:
      return drizzleQuery.leftJoin(joinTarget, joinCondition)
  }
}

/**
 * True when the plan joins a cube with a RIGHT or FULL join. Such a join keeps
 * the rows of its own cube and NULL-extends every relation joined before it,
 * the primary cube included, so a security WHERE evaluated after it no longer
 * sees only its relation's rows. The plan's relations are then joined already
 * filtered (see filteredRelation).
 */
export function hasRowPreservingJoin(queryPlan: PhysicalQueryPlan): boolean {
  return queryPlan.joinCubes.some(joinCube => joinCube.joinType === 'right' || joinCube.joinType === 'full')
}

export function getCubesFromPlan(queryPlan: PhysicalQueryPlan): Map<string, Cube> {
  const cubes = new Map<string, Cube>()
  cubes.set(queryPlan.primaryCube.name, queryPlan.primaryCube)

  if (queryPlan.joinCubes) {
    for (const joinCube of queryPlan.joinCubes) {
      cubes.set(joinCube.cube.name, joinCube.cube)
    }
  }

  return cubes
}
