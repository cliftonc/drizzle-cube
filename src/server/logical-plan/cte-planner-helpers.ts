/**
 * Pure helpers for CTEPlanner.
 *
 * These functions derive CTE join keys and resolve join definitions without
 * touching Drizzle SQL or the security context — they operate purely on cube
 * join metadata. Extracted from cte-planner.ts to keep the planning phase
 * readable and individually testable.
 */

import type { AnyColumn } from 'drizzle-orm'
import type { Cube, CubeJoin, JoinKeyInfo, SemanticQuery } from '../types/index.js'
import { resolveCubeReference } from '../cube-utils.js'
import { extractCubeNamesFromFilter } from './planner-utils.js'

/** A resolved CTE join key (column names plus the underlying column objects). */
export interface CTEJoinKey extends JoinKeyInfo {
  sourceColumnObj: AnyColumn
  targetColumnObj: AnyColumn
}

/** Allocate CTE export names once so SELECT and ON refer to the same column.
 * Two internally joined tables can both have an id, and a public dimension
 * or a time bucket can occupy the key's usual name.
 */
export function assignCTEKeyAliases(
  cube: Cube, joinKeys: CTEJoinKey[], downstream: { joinKeys: CTEJoinKey[] }[], query: SemanticQuery
): void {
  const occupied = new Map<string, unknown>()
  for (const [name, dimension] of Object.entries(cube.dimensions)) {
    occupied.set(name.toLowerCase(), dimension.sql)
  }
  for (const name of Object.keys(cube.measures)) occupied.set(name.toLowerCase(), null)
  for (const time of query.timeDimensions ?? []) {
    const [owner, field] = time.dimension.split('.')
    if (owner === cube.name && time.granularity) occupied.set(field.toLowerCase(), null)
  }
  const aliases = new Map<AnyColumn, string>()
  let index = 0
  function exportName(column: AnyColumn): string {
    const existing = aliases.get(column)
    if (existing) return existing
    let name = column.name
    while (occupied.has(name.toLowerCase()) && occupied.get(name.toLowerCase()) !== column) {
      name = `__join_key_${++index}`
    }
    occupied.set(name.toLowerCase(), column)
    aliases.set(column, name)
    return name
  }
  for (const key of joinKeys) key.targetColumn = exportName(key.targetColumnObj)
  for (const edge of downstream) {
    for (const key of edge.joinKeys) key.sourceColumn = exportName(key.sourceColumnObj)
  }
}

/** A join definition located relative to a primary/target cube pair. */
export interface FoundJoinInfo {
  sourceCube: Cube
  joinDef: CubeJoin
  reversed?: boolean
}

/**
 * Map a join's `on` pairs to CTE join keys, swapping source and target for a
 * reversed join (one declared on the far cube and walked back towards it).
 */
export function orientJoinKeys(on: CubeJoin['on'], reversed?: boolean): CTEJoinKey[] {
  return on.map(joinOn => {
    const source = reversed ? joinOn.target : joinOn.source
    const target = reversed ? joinOn.source : joinOn.target
    return {
      sourceColumn: source.name,
      targetColumn: target.name,
      sourceColumnObj: source,
      targetColumnObj: target,
      ...(joinOn.as ? { customPredicate: true as const } : {})
    }
  })
}

/**
 * Derive join keys for a belongsToMany relationship via its junction table.
 *
 * Direction matters: when the belongsToMany is defined on the primary cube
 * (and not reversed), `targetKey` connects junction → CTE cube. Otherwise
 * `sourceKey` connects CTE → junction.
 */
function deriveBelongsToManyJoinKeys(
  joinInfo: FoundJoinInfo,
  primaryCube: Cube
): CTEJoinKey[] {
  const through = joinInfo.joinDef.through!
  const isDefinedOnPrimary =
    joinInfo.sourceCube?.name === primaryCube.name && !joinInfo.reversed

  if (isDefinedOnPrimary) {
    // targetKey connects junction -> CTE cube
    return through.targetKey.map(tk => ({
      ...(tk.as ? { customPredicate: true as const } : {}),
      sourceColumn: tk.source.name, // junction table column
      targetColumn: tk.target.name, // CTE cube column
      sourceColumnObj: tk.source,
      targetColumnObj: tk.target
    }))
  }

  // sourceKey connects CTE -> junction
  // sourceKey[].source = CTE cube's column (CTE SELECT/GROUP BY via targetColumnObj)
  // sourceKey[].target = junction column (outer join condition via sourceColumnObj)
  return through.sourceKey.map(sk => ({
    ...(sk.as ? { customPredicate: true as const } : {}),
    sourceColumn: sk.target.name,
    targetColumn: sk.source.name,
    sourceColumnObj: sk.target,
    targetColumnObj: sk.source
  }))
}

/**
 * Derive the CTE join keys for a located join definition, handling
 * belongsToMany junctions and reversed (belongsTo-back-to-primary) joins.
 */
export function deriveCTEJoinKeys(joinInfo: FoundJoinInfo, primaryCube: Cube): CTEJoinKey[] {
  if (joinInfo.joinDef.relationship === 'belongsToMany' && joinInfo.joinDef.through) {
    return deriveBelongsToManyJoinKeys(joinInfo, primaryCube)
  }

  return orientJoinKeys(joinInfo.joinDef.on, joinInfo.reversed)
}

/**
 * Derive the join keys connecting a downstream dimension cube through the CTE
 * cube, handling belongsToMany (via junction sourceKey) and regular joins.
 */
export function deriveDownstreamJoinKeys(joinDef: CubeJoin): CTEJoinKey[] {
  if (joinDef.relationship === 'belongsToMany' && joinDef.through) {
    // sourceKey[].source = CTE cube's column (CTE SELECT via sourceColumnObj)
    // sourceKey[].target = junction table column
    return joinDef.through.sourceKey.map(sk => ({
      ...(sk.as ? { customPredicate: true as const } : {}),
      sourceColumn: sk.source.name,
      targetColumn: sk.target.name,
      sourceColumnObj: sk.source,
      targetColumnObj: sk.target
    }))
  }

  return orientJoinKeys(joinDef.on)
}

/**
 * Scan a single cube's joins for one whose resolved target matches
 * `wantTargetName`. Returns the matching join definition or null.
 */
function findJoinInCube(
  cube: Cube,
  wantTargetName: string,
  cubes: Map<string, Cube>
): CubeJoin | null {
  if (!cube.joins) return null
  for (const [, joinDef] of Object.entries(cube.joins)) {
    const resolvedTarget = resolveCubeReference(joinDef.targetCube, cubes)
    if (!resolvedTarget) continue
    if (resolvedTarget.name === wantTargetName) {
      return joinDef as CubeJoin
    }
  }
  return null
}

/**
 * Find join information for a target cube, searching (in priority order):
 * 1. The primary cube's direct join to the target.
 * 2. The target cube's join back to the primary (reverse lookup → reversed).
 * 3. Any other registered cube's join to the target.
 */
export function findJoinInfoForCube(
  cubes: Map<string, Cube>,
  primaryCube: Cube,
  targetCubeName: string
): FoundJoinInfo | null {
  // 1. Primary cube → target
  const fromPrimary = findJoinInCube(primaryCube, targetCubeName, cubes)
  if (fromPrimary) {
    return { sourceCube: primaryCube, joinDef: fromPrimary }
  }

  // 2. Target cube → primary (reverse lookup)
  const targetCube = cubes.get(targetCubeName)
  if (targetCube) {
    const backToPrimary = findJoinInCube(targetCube, primaryCube.name, cubes)
    if (backToPrimary) {
      return { sourceCube: targetCube, joinDef: backToPrimary, reversed: true }
    }
  }

  // 3. Any other cube → target
  for (const [, cube] of cubes) {
    if (cube.name === primaryCube.name || cube.name === targetCubeName) continue
    const fromOther = findJoinInCube(cube, targetCubeName, cubes)
    if (fromOther) {
      return { sourceCube: cube, joinDef: fromOther }
    }
  }

  return null
}

/**
 * Collect the names of cubes (other than the CTE cube) that contribute
 * dimensions, time dimensions, or filter members to the query. These are the
 * candidate downstream cubes that may need to join through the CTE.
 */
export function collectDimensionCubeNames(query: SemanticQuery, cteCubeName: string): Set<string> {
  const names = new Set<string>()

  if (query.dimensions) {
    for (const dim of query.dimensions) {
      const [cubeName] = dim.split('.')
      if (cubeName !== cteCubeName) names.add(cubeName)
    }
  }

  if (query.timeDimensions) {
    for (const timeDim of query.timeDimensions) {
      const [cubeName] = timeDim.dimension.split('.')
      if (cubeName !== cteCubeName) names.add(cubeName)
    }
  }

  if (query.filters) {
    for (const filter of query.filters) {
      extractCubeNamesFromFilter(filter, names)
    }
    // The CTE cube itself might have been added from filters — remove it.
    names.delete(cteCubeName)
  }

  return names
}
