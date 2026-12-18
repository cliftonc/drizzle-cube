import {
  and,
  Column,
  eq,
  getTableName,
  getTableUniqueName,
  is,
  isNull,
  isSQLWrapper,
  or,
  Param,
  Placeholder,
  sql,
  SQL,
  StringChunk,
  Subquery,
  Table
} from 'drizzle-orm'

import type {
  Cube,
  JoinCubePlanEntry,
  PhysicalQueryPlan,
  QueryableRelation,
  QueryContext
} from '../../types/index.js'
import { JoinedTables, type SharedRow } from '../joined-tables.js'
import { cubeJoinRelation, fromItem, joinRelation } from '../join-relation.js'
import { applyBaseJoins } from '../semi-join.js'
import { applyJoinByType, hasRowPreservingJoin } from './shared.js'
import { conditionInJoin, ownsColumn, resolveSqlExpression, resolveCubeBase, resolveJunctionSecurity } from '../../cube-utils.js'
import type {
  CTEBuildState,
  JoinBuildState,
  PhysicalBuildDependencies,
  SelectionMap
} from './shared.js'

/**
 * Applies CTEs and JOIN graph construction to the query builder.
 */
export function applyJoins(
  queryPlan: PhysicalQueryPlan,
  context: QueryContext,
  primaryCubeBase: ReturnType<Cube['sql']>,
  modifiedSelections: SelectionMap,
  cteState: CTEBuildState,
  deps: Pick<PhysicalBuildDependencies, 'cteBuilder'>
): JoinBuildState {
  // Collect all WHERE conditions (declared early for junction table security)
  const allWhereConditions = [...cteState.requiredMatches]

  const primaryRelation = filteredRelation(queryPlan, primaryCubeBase)

  let drizzleQuery = startQuery(context, primaryRelation ?? primaryCubeBase.from, modifiedSelections, cteState)

  // Add joins from primary cube base (intra-cube joins)
  drizzleQuery = applyBaseJoins(drizzleQuery, primaryCubeBase)

  // Track which cubes have their security applied by their relation or join
  // This prevents duplicate security conditions in WHERE clause
  const cubesWithSecurityInJoin = new Set<string>(primaryRelation ? [queryPlan.primaryCube.name] : [])

  // Identify cubes that have been absorbed as intermediates into CTEs.
  // These should be SKIPPED in the main join plan because their join logic is
  // handled inside the CTE (e.g. Departments → Employees → EmployeeTeams).
  const absorbedIntermediateCubes = collectAbsorbedIntermediateCubes(queryPlan)

  // Add multi-cube joins (inter-cube joins)
  if (queryPlan.joinCubes && queryPlan.joinCubes.length > 0) {
    const joinedTables = new JoinedTables(queryPlan, primaryCubeBase, context)
    for (const plannedJoin of joinedTables.inOrder()) {
      let joinCube = plannedJoin
      // Skip cubes that have been absorbed as intermediates into CTEs
      // UNLESS the cube has its own measures in the query (then it needs its own join)
      const cubeName = joinCube.cube.name
      if (absorbedIntermediateCubes.has(cubeName) && !cteState.cteAliasMap.has(cubeName)) {
        // This cube was absorbed as an intermediate - the CTE handles the relationship
        continue
      }

      if (joinCube.junctionTable) {
        const placed = joinedTables.joinJunction(joinCube, {
          ...joinCube.junctionTable,
          joinCondition: resolveJunctionJoinCondition(joinCube.junctionTable, joinCube, queryPlan, cteState)
        })
        joinCube = placed.joinCube
        drizzleQuery = applyJunctionTable(drizzleQuery, placed.junction, placed.sharedRow, queryPlan, context, allWhereConditions)
      }

      drizzleQuery = applyInterCubeJoin(
        drizzleQuery,
        joinCube,
        queryPlan,
        cteState,
        context,
        deps,
        joinedTables,
        cubesWithSecurityInJoin,
        allWhereConditions
      )
    }
  }

  return {
    drizzleQuery,
    allWhereConditions,
    cubesWithSecurityInJoin,
    absorbedIntermediateCubes
  }
}

/** Start the query from the primary cube's relation, prepending CTEs when present. */
function startQuery(
  context: QueryContext,
  primaryRelation: ReturnType<Cube['sql']>['from'],
  modifiedSelections: SelectionMap,
  cteState: CTEBuildState
): any {
  // Add CTEs to the query - Drizzle CTEs are added at the start
  if (cteState.ctes.length > 0) {
    return context.db
      .with(...cteState.ctes)
      .select(modifiedSelections)
      .from(primaryRelation)
  }
  return context.db
    .select(modifiedSelections)
    .from(primaryRelation)
}

/** Collect cubes absorbed as intermediates into pre-aggregation CTEs. */
function collectAbsorbedIntermediateCubes(queryPlan: PhysicalQueryPlan): Set<string> {
  const intermediates = (queryPlan.preAggregationCTEs ?? []).flatMap(cteInfo => cteInfo.intermediateJoins ?? [])
  return new Set(intermediates.filter(intermediate => !intermediate.joinedOutside).map(intermediate => intermediate.cube.name))
}

function applyJunctionTable(
  drizzleQuery: any,
  junctionTable: NonNullable<JoinCubePlanEntry['junctionTable']>,
  sharedRow: SharedRow | undefined,
  queryPlan: PhysicalQueryPlan,
  context: QueryContext,
  allWhereConditions: SQL[]
): any {
  const security = placeJunctionSecurity(junctionTable, sharedRow, queryPlan, context)
  if (security.inWhere) {
    allWhereConditions.push(...security.conditions)
  }
  if (sharedRow) {
    if (sharedRow.where) allWhereConditions.push(sharedRow.where)
    return drizzleQuery
  }
  // Add junction table join (source -> junction).
  return applyJoinByType(
    drizzleQuery,
    junctionTable.joinType ?? 'left',
    security.relation ?? joinRelation(junctionTable.table),
    security.optional
      ? and(junctionTable.joinCondition, ...security.conditions.map(rule => conditionInJoin(rule, context)))!
      : junctionTable.joinCondition
  )
}

/** Where a junction's security conditions go. */
interface JunctionSecurity {
  /** The junction's security conditions */
  conditions: SQL[]
  /** In a plan with a right or full cube join, the junction's relation with them applied (see filteredRelation) */
  relation: SQL | undefined
  /** The junction is part of an optional path to a subtotal, so they go in ON */
  optional: boolean | undefined
  /** They go in WHERE: neither the relation, a filtered shared row nor ON applies them */
  inWhere: boolean
}

/**
 * Where the junction's security conditions go: in its relation, in ON or in
 * WHERE. When the junction is part of an optional path to a subtotal, filter
 * its links in ON. A WHERE predicate would remove the entire outer group
 * if the only links to it were hidden.
 */
function placeJunctionSecurity(
  junctionTable: NonNullable<JoinCubePlanEntry['junctionTable']>,
  sharedRow: SharedRow | undefined,
  queryPlan: PhysicalQueryPlan,
  context: QueryContext
): JunctionSecurity {
  // Collect junction WHERE conditions including security context
  const conditions: SQL[] = junctionTable.securitySql
    ? resolveJunctionSecurity(junctionTable.securitySql, context)
    : []
  const relation = filteredRelation(
    queryPlan,
    { from: junctionTable.table, where: and(...conditions) }
  )
  const optional = !relation && !sharedRow && junctionTable.preserveUnmatched
  return { conditions, relation, optional, inWhere: !relation && !sharedRow?.filtered && !optional }
}

/**
 * Build the source -> junction join condition, rebuilt against the source CTE
 * alias when the belongsToMany source cube is materialized as a CTE.
 */
function resolveJunctionJoinCondition(
  junctionTable: NonNullable<JoinCubePlanEntry['junctionTable']>,
  joinCube: JoinCubePlanEntry,
  queryPlan: PhysicalQueryPlan,
  cteState: CTEBuildState
): SQL {
  let junctionJoinCondition = junctionTable.joinCondition
  const sourceCteAlias = junctionTable.sourceCubeName
    ? cteState.cteAliasMap.get(junctionTable.sourceCubeName)
    : undefined
  if (!sourceCteAlias) {
    return junctionJoinCondition
  }

  // Find the CTE's downstream join keys for this target cube
  const cteInfo = queryPlan.preAggregationCTEs?.find(
    (cte: { cube: Cube }) => cte.cube.name === junctionTable.sourceCubeName
  )
  const downstreamInfo = cteInfo?.downstreamJoinKeys?.find(
    (d: { targetCubeName: string }) => d.targetCubeName === joinCube.cube.name
  )
  if (downstreamInfo && downstreamInfo.joinKeys.length > 0) {
    const conditions: SQL[] = []
    for (const joinKey of downstreamInfo.joinKeys) {
      // sourceColumn = CTE cube's column name (e.g., "employeeId")
      // targetColumnObj = junction table's column object
      const cteCol = sql`${sql.identifier(sourceCteAlias)}.${sql.identifier(joinKey.sourceColumn)}`
      const junctionCol = joinKey.targetColumnObj
      if (junctionCol) {
        conditions.push(joinKey.compare ? joinKey.compare(cteCol, junctionCol) : eq(junctionCol, cteCol))
      }
    }
    if (conditions.length > 0) {
      junctionJoinCondition = and(...conditions)!
    }
  }
  return junctionJoinCondition
}

interface CubeJoinTarget {
  joinTarget: QueryableRelation
  joinCondition: any
  securityCondition: SQL | undefined
  joinCubeBase: ReturnType<Cube['sql']> | undefined
}

/**
 * Resolve the inter-cube join target/condition. When the cube is a CTE, the
 * CTE already has security applied; otherwise the cube's base table is joined,
 * possibly through a downstream CTE join key, carrying its security WHERE for
 * applyInterCubeJoin to place.
 */
function resolveCubeJoinTarget(
  joinCube: JoinCubePlanEntry,
  cteAlias: string | undefined,
  cteState: CTEBuildState,
  queryPlan: PhysicalQueryPlan,
  context: QueryContext,
  deps: Pick<PhysicalBuildDependencies, 'cteBuilder'>
): CubeJoinTarget {
  if (cteAlias) {
    // Join to CTE instead of base table - use sql table reference
    return {
      joinTarget: sql`${sql.identifier(cteAlias)}`,
      joinCondition: deps.cteBuilder.buildCTEJoinCondition(joinCube, cteAlias, queryPlan),
      // CTE already has security applied inside it, don't apply again
      securityCondition: undefined,
      // CTE branch leaves joinCubeBase undefined because the CTE definition
      // already contains the cube's intra-cube joins (see cte-builder.ts).
      joinCubeBase: undefined
    }
  }

  // Check if this cube should join through a CTE (downstream cube)
  // Example: Teams joins through EmployeeTeams CTE when EmployeeTeams has measures
  const downstreamInfo = cteState.downstreamCubeMap.get(joinCube.cube.name)

  // Regular join to base table. Get the cube's SQL definition ONCE to avoid
  // SQL object mutation issues.
  const joinCubeBase = resolveCubeBase(joinCube.cube, context)

  let joinCondition: any
  if (downstreamInfo && !joinCube.junctionTable) {
    // This cube joins THROUGH a CTE - build join condition referencing CTE alias
    // (e.g., Teams.id = employeeteams_agg.team_id). With a junction table
    // (belongsToMany), the junction joins the CTE and the target cube uses its
    // original joinCondition.
    const conditions: SQL[] = []
    for (const joinKey of downstreamInfo.joinKeys) {
      const cteCol = sql`${sql.identifier(downstreamInfo.cteAlias)}.${sql.identifier(joinKey.sourceColumn)}`
      const targetCol = joinKey.targetColumnObj || sql.identifier(joinKey.targetColumn)
      conditions.push(joinKey.compare ? joinKey.compare(cteCol, targetCol) : eq(cteCol, targetCol))
    }
    joinCondition = conditions.length === 1 ? conditions[0] : and(...conditions)
  } else {
    // Standard join using original join condition
    joinCondition = joinCube.joinCondition
  }

  return {
    joinTarget: cubeJoinRelation(joinCubeBase),
    joinCondition,
    // Security condition for this cube (for LEFT JOINs, added to ON clause)
    securityCondition: joinCubeBase.where,
    joinCubeBase
  }
}

/**
 * In a plan with a right or full cube join, a cube's or junction's FROM
 * relation with its security WHERE already applied: all of the relation's
 * columns (`select *`) as a derived table under the relation's own name, so
 * column references resolve against it as they do against the relation. That
 * includes columns the Drizzle table doesn't declare and column names that
 * Drizzle's `casing` option converts. The caller applies the cube's
 * intra-cube joins to it (see filtersOwnRows). Undefined in any other plan, and
 * when a derived table can't stand in for the relation: it has no WHERE, its
 * filter doesn't filter FROM alone, or its FROM is a view, raw SQL, an aliased
 * table, or a table in a named schema, whose columns render with the schema
 * prefix.
 */
function filteredRelation(
  queryPlan: PhysicalQueryPlan,
  base: ReturnType<Cube['sql']> | undefined
): SQL | undefined {
  if (!hasRowPreservingJoin(queryPlan) || !base?.where || !filtersOwnRows(base.where, base)) {
    return undefined
  }
  const { from, where } = base
  const name = derivedTableName(from)
  if (name === undefined) {
    return undefined
  }
  return sql`(select * from ${fromItem(from)} where ${where}) ${sql.identifier(name)}`
}

/**
 * The name under which a derived table can stand in for `from`: a subquery's
 * alias, or the name of a table in the default schema. Undefined for a view,
 * raw SQL, an aliased table, or a table in a named schema, whose columns
 * render with the schema prefix.
 */
function derivedTableName(from: QueryableRelation): string | undefined {
  const name = is(from, Subquery) ? from._.alias : is(from, Table) ? getTableName(from) : undefined
  if (name === undefined || (is(from, Table) && getTableUniqueName(from) !== `public.${name}`)) {
    return undefined
  }
  return name
}

/**
 * True when filtering FROM alone, before the cube's intra-cube joins, gives the
 * rows the cube has when queried alone: it has no intra-cube joins, or none of
 * them is a RIGHT or FULL join and its filter reads nothing but FROM (see
 * filterReadsOnly).
 */
function filtersOwnRows(where: SQL, base: ReturnType<Cube['sql']>): boolean {
  const joins = base.joins ?? []
  return joins.length === 0 || (
    joins.every(join => join.type !== 'right' && join.type !== 'full') &&
    filterReadsOnly(where, [base.from])
  )
}

const OPERATOR_TEXT = /^(?:[\s(),=<>!]|\b(?:and|or|not|is|null|in|like|ilike|between|true|false|\d+(?:\.\d+)?)\b)*$/i

/**
 * True only when every part of `filter` is shown to read nothing but
 * `relations`: a column of one of them, a bound value, a number, or operator text. Raw
 * SQL text, an identifier, another relation or its column, and anything else
 * it can't classify make it false, so false means "unknown", not "reads
 * another relation".
 */
export function filterReadsOnly(filter: SQL, relations: readonly QueryableRelation[]): boolean {
  return filter.queryChunks.every(chunk => chunkReadsOnly(chunk, relations))
}

function chunkReadsOnly(chunk: unknown, relations: readonly QueryableRelation[]): boolean {
  if (Array.isArray(chunk)) {
    return chunk.every(item => chunkReadsOnly(item, relations))
  }
  if (is(chunk, SQL)) {
    return filterReadsOnly(chunk, relations)
  }
  if (is(chunk, Column)) {
    return relations.some(relation => ownsColumn(relation, chunk.table))
  }
  if (is(chunk, Param)) {
    return bindsValue(chunk)
  }
  if (is(chunk, StringChunk)) {
    return chunk.value.every(text => OPERATOR_TEXT.test(text))
  }
  return is(chunk, Placeholder) || ['string', 'number', 'boolean', 'bigint'].includes(typeof chunk)
}

/** True when the parameter's encoder gives a driver value, not SQL of its own. */
function bindsValue(param: Param): boolean {
  if (param.value === null) {
    return true
  }
  try {
    return !isSQLWrapper(param.encoder.mapToDriverValue(param.value))
  } catch {
    return false
  }
}

/**
 * Apply a single inter-cube join. Intra-cube joins of the joined cube are part
 * of the join target (see cubeJoinRelation).
 *
 * Security placement:
 * - In a plan with a RIGHT or FULL join, inside the join target (see
 *   filteredRelation), so the filter applies to the cube's rows before any
 *   join NULL-extends them. The rules below apply to every other plan, and to
 *   a cube whose filter can't be applied that way.
 * - INNER: the joined cube's filter stays in WHERE (added by the predicates
 *   processor).
 * - LEFT: the filter goes in the JOIN ON clause. The joined cube is the
 *   NULL-extended side, so its rows failing ON disappear while the primary's
 *   unmatched rows are kept.
 * - RIGHT/FULL: the joined cube is a PRESERVED side, so its rows failing ON
 *   come back anyway — ON alone filters nothing (GHSA-xv8c-hc26-6cq8). The
 *   filter stays in ON (so a hidden row never matches a visible one) and is
 *   enforced again in WHERE; see {@link buildPreservedSideGuard}.
 * - A joined cube whose own `sql` has an internal RIGHT/FULL join, under a
 *   RIGHT or FULL cube join: the group keeps rows of the internal join's table
 *   without a row of the cube's own table, which the guard would take for
 *   NULL-extended rows, so the cube's filter is applied in WHERE instead,
 *   exactly as when the cube is queried alone.
 */
function applyInterCubeJoin(
  drizzleQuery: any,
  joinCube: JoinCubePlanEntry,
  queryPlan: PhysicalQueryPlan,
  cteState: CTEBuildState,
  context: QueryContext,
  deps: Pick<PhysicalBuildDependencies, 'cteBuilder'>,
  joinedTables: JoinedTables,
  cubesWithSecurityInJoin: Set<string>,
  allWhereConditions: SQL[]
): any {
  const cteAlias = cteState.cteAliasMap.get(joinCube.cube.name)
  const target = resolveCubeJoinTarget(joinCube, cteAlias, cteState, queryPlan, context, deps)
  const { joinCondition, joinCubeBase } = target

  const cubeJoinType = joinCube.joinType || 'left'
  const security = placeCubeSecurityInJoin(queryPlan, target, cubeJoinType)

  const sharedRow = joinCubeBase && joinedTables.sharedRow(joinCube.cube, joinCubeBase, cubeJoinType, joinCondition)
  if (sharedRow) {
    if (sharedRow.filtered) cubesWithSecurityInJoin.add(joinCube.cube.name)
    if (sharedRow.where) allWhereConditions.push(sharedRow.where)
    return drizzleQuery
  }

  const securityWhere = cubeSecurityWhere(joinCube, cubeJoinType, target, security, context)
  if (security.onFilter !== undefined || security.relation) {
    cubesWithSecurityInJoin.add(joinCube.cube.name)
  }
  if (securityWhere) {
    allWhereConditions.push(securityWhere)
  }
  const { relation, condition } = cubeJoinClause(target, security, context)
  return applyJoinByType(drizzleQuery, cubeJoinType, relation, condition)
}

/** Where the joined cube's security filter goes in the join (see applyInterCubeJoin). */
interface CubeSecurityInJoin {
  /** In a plan with a RIGHT or FULL join, the cube's relation with the filter applied (see filteredRelation) */
  relation: SQL | undefined
  /** The filter, when it goes in the JOIN ON clause */
  onFilter: SQL | undefined
}

/** Put the joined cube's filter in its relation, in ON, or in neither (see applyInterCubeJoin). */
function placeCubeSecurityInJoin(
  queryPlan: PhysicalQueryPlan,
  { securityCondition, joinCubeBase }: CubeJoinTarget,
  cubeJoinType: JoinCubePlanEntry['joinType']
): CubeSecurityInJoin {
  const relation = filteredRelation(queryPlan, joinCubeBase)
  const securityInJoinCondition = !relation && cubeJoinType !== 'inner' && securityCondition !== undefined
  return { relation, onFilter: securityInJoinCondition ? securityCondition : undefined }
}

/**
 * The WHERE condition, if any, that the joined cube's security filter needs
 * besides the join: none for an INNER join, whose filter the predicates
 * processor adds, nor for a cube whose relation applies its filter.
 */
function cubeSecurityWhere(
  joinCube: JoinCubePlanEntry,
  cubeJoinType: JoinCubePlanEntry['joinType'],
  { securityCondition, joinCubeBase }: CubeJoinTarget,
  security: CubeSecurityInJoin,
  context: QueryContext
): SQL | undefined {
  const securityWhere =
    cubeJoinType !== 'inner' && securityCondition
      ? buildJoinedCubeSecurityWhere(joinCube, cubeJoinType, joinCubeBase, context)
      : undefined
  return security.relation ? undefined : securityWhere
}

/** The relation that the cube joins as, and its ON condition with the filter when the filter goes there. */
function cubeJoinClause(
  { joinTarget, joinCondition, joinCubeBase }: CubeJoinTarget,
  security: CubeSecurityInJoin,
  context: QueryContext
): { relation: QueryableRelation; condition: SQL } {
  return {
    relation: security.relation ? cubeJoinRelation({ from: security.relation, joins: joinCubeBase?.joins }) : joinTarget,
    condition: security.onFilter !== undefined ? and(joinCondition, conditionInJoin(security.onFilter, context))! : joinCondition
  }
}

/**
 * The WHERE condition (if any) that must accompany a non-INNER join whose
 * security filter sits in the ON clause, or undefined when ON is enough: a
 * LEFT join keeps or drops the cube's join group as a whole (see
 * cubeJoinRelation).
 */
function buildJoinedCubeSecurityWhere(
  joinCube: JoinCubePlanEntry,
  cubeJoinType: 'left' | 'right' | 'full',
  joinCubeBase: ReturnType<Cube['sql']> | undefined,
  context: QueryContext
): SQL | undefined {
  if (cubeJoinType === 'left') {
    return undefined
  }

  // A fresh copy of the filter: the one in ON must not be reused (Drizzle SQL
  // objects are mutable).
  const where = resolveCubeBase(joinCube.cube, context).where
  if (!where) {
    return undefined
  }
  const hasInternalOuterJoin = (joinCubeBase?.joins ?? []).some(
    join => join.type === 'right' || join.type === 'full'
  )
  if (hasInternalOuterJoin) {
    // Same semantics as querying the cube alone: its filter applies to every row.
    return where
  }
  return buildPreservedSideGuard(joinCube.cube, cubeJoinType, where, context)
}

/**
 * WHERE guard for a cube on the preserved side of a RIGHT/FULL join:
 * `(filter OR cube is NULL-extended)`.
 *
 * Together with the filter in ON this is equivalent to joining the cube's
 * pre-filtered rows: a hidden row never matches in ON, so it comes back alone
 * with its primary key set and the guard drops it; rows where the cube was
 * NULL-extended by the join carry none of its data and are kept.
 *
 * NULL-extension is detected through the primary key. Without one, a RIGHT
 * join falls back to the plain filter (every row of the joined cube is a real
 * row there), and a FULL join is refused rather than leaking rows.
 */
function buildPreservedSideGuard(
  cube: Cube,
  cubeJoinType: 'right' | 'full',
  where: SQL,
  context: QueryContext
): SQL {
  const primaryKeys = Object.values(cube.dimensions ?? {}).filter(d => d.primaryKey)
  if (primaryKeys.length === 0) {
    if (cubeJoinType === 'right') {
      return where
    }
    throw new Error(
      `Cube '${cube.name}' is joined with a FULL join but has no primaryKey dimension, ` +
      `so its security filter cannot be enforced. Add a primaryKey dimension to '${cube.name}'.`
    )
  }
  const nullExtended = and(
    ...primaryKeys.map(dimension => isNull(resolveSqlExpression(dimension.sql, context)))
  )
  return or(where, nullExtended)!
}
