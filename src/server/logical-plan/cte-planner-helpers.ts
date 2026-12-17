/**
 * Pure helpers for CTEPlanner.
 *
 * These functions derive CTE join keys and resolve join definitions without
 * touching Drizzle SQL or the security context — they operate purely on cube
 * join metadata. Extracted from cte-planner.ts to keep the planning phase
 * readable and individually testable.
 */

import { type AnyColumn, Column, is } from 'drizzle-orm'
import { t } from '../../i18n/runtime.js'
import type { Cube, CubeJoin, JoinKeyInfo, SemanticQuery } from '../types/index.js'
import { compareJoinKey, hasOwnComparison } from '../cube-utils.js'
import { extractCubeNamesFromFilter } from './planner-utils.js'

/** A resolved CTE join key (column names plus the underlying column objects). */
export interface CTEJoinKey extends JoinKeyInfo {
  sourceColumnObj: AnyColumn
  targetColumnObj: AnyColumn
}

/**
 * The CTE's name for one of its cube's own key columns. The CTE names measures and
 * dimensions by their field, so a key whose column shares such a name gets another.
 */
export function ownKeyName(cube: Cube, column: { name: string }): string {
  const { name } = column
  const dimension = cube.dimensions?.[name]
  return cube.measures?.[name] || (dimension && dimension.sql !== column) ? `__own_${name}` : name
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
      targetColumnObj: target
    }
  })
}

/**
 * The keys that join a CTE to the cube its route comes from, or to the junction table
 * of a belongsToMany join.
 *
 * @param reversed - The join is declared on the CTE's cube
 */
export function deriveCTEJoinKeys(joinDef: CubeJoin, reversed: boolean): CTEJoinKey[] {
  const through = joinDef.relationship === 'belongsToMany' ? joinDef.through : undefined
  if (!through) {
    return orientJoinKeys(joinDef.on, reversed)
  }
  return comparisonKeys(reversed ? through.sourceKey : through.targetKey, reversed)
}

/**
 * Derive the join keys connecting a downstream cube through the CTE cube, handling
 * belongsToMany (via the junction table) and regular joins.
 *
 * @param reversed - The join is declared on the downstream cube
 */
export function deriveDownstreamJoinKeys(joinDef: CubeJoin, reversed = false): CTEJoinKey[] {
  // source = CTE cube's column (CTE SELECT via sourceColumnObj), target = the downstream
  // cube's, or the junction table's
  const through = joinDef.relationship === 'belongsToMany' ? joinDef.through : undefined
  const keys = through ? (reversed ? through.targetKey : through.sourceKey) : joinDef.on
  return comparisonKeys(keys, reversed)
}

function comparisonKeys(keys: CubeJoin['on'], reversed: boolean): CTEJoinKey[] {
  return keys.map(key => {
    const [near, far] = reversed ? [key.target, key.source] : [key.source, key.target]
    return {
      sourceColumn: near.name,
      targetColumn: far.name,
      sourceColumnObj: near,
      targetColumnObj: far,
      ...(hasOwnComparison([key]) && {
        compare: (source, target) => reversed ? compareJoinKey(key.as, target, source) : compareJoinKey(key.as, source, target)
      })
    }
  })
}

/** A cube's primary key, when all of it is plain columns. */
export function primaryKeyColumns(cube: Cube): Column[] | undefined {
  const keys = Object.values(cube.dimensions ?? {}).filter(dimension => dimension.primaryKey).map(dimension => dimension.sql)
  const columns = keys.filter(key => is(key, Column))
  return keys.length > 0 && columns.length === keys.length ? columns : undefined
}

/**
 * Join keys on a cube's own primary key. A pre-aggregation that joins the cube
 * inside, with the join's own comparison, meets it outside on these.
 */
export function primaryKeyJoinKeys(cube: Cube, target: Cube): CTEJoinKey[] {
  const columns = primaryKeyColumns(cube)
  if (!columns) {
    throw new Error(t('server.errors.join.comparisonNeedsPrimaryKey', { cube: cube.name, target: target.name }))
  }
  return columns.map(column => ({
    sourceCubeName: cube.name,
    sourceColumn: column.name,
    targetColumn: `__key_${column.name}`,
    sourceColumnObj: column,
    targetColumnObj: column
  }))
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
