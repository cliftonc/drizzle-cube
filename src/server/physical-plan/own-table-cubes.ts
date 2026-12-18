/**
 * A cube's own joins can match one of its records several times, for example an
 * employee with two grants. Joined to another cube, those repeats multiply the
 * other cube's totals. When a query needs nothing from the joined tables, the
 * cube can give each visible record once instead.
 */

import { sql, type AnyColumn, type SQL } from 'drizzle-orm'

import { compareJoinKey, relationName, resolveCubeBase, resolveSqlExpression } from '../cube-utils.js'
import { flattenFilters, getFilterKey } from '../filter-cache.js'
import { withFormulaTotals } from '../measure-classification.js'
import type { BaseQueryDefinition, Cube, CubeJoin, ExistenceJoin, MeasureType, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../types/index.js'
import { filterReadsOnly } from './processors/joins-processor.js'
import { getCubesFromPlan } from './processors/shared.js'
import { lettersAndDigits, ownColumns, visibleRows } from './visible-rows.js'

/** Measures that a repeated record does not change. */
const UNCHANGED_BY_REPEATS: readonly MeasureType[] = ['countDistinct', 'countDistinctApprox', 'min', 'max']

/**
 * The plan with each cube that only supplies its own columns limited to its own
 * table (see visibleRows). A cube that the query reads a joined table of keeps
 * its joins, and so does one whose own totals count the repeats.
 */
export function withOwnTableCubes(plan: PhysicalQueryPlan, query: SemanticQuery, context: QueryContext): PhysicalQueryPlan {
  if (plan.joinCubes.length === 0) return plan
  const planned = getCubesFromPlan(plan)
  const cubes = [...planned.values(), ...existenceCubes(plan.existenceJoins)]
  const expanded = withFormulaTotals(query, planned)
  const ownTable = (cube: Cube, index: number): Cube => {
    const base = resolveCubeBase(cube, context)
    if (!base.joins?.length || base.joins.some(join => join.type === 'right' || join.type === 'full')) return cube
    const needed = neededFrom(cube, cubes, expanded, context)
    if (!needed || readsJoinedTables(needed, base, context)) return cube
    return { ...cube, sql: ctx => visibleRows(cube, resolveCubeBase(cube, ctx), `__own_${index}`, ctx) }
  }
  return {
    ...plan,
    primaryCube: ownTable(plan.primaryCube, 0),
    joinCubes: plan.joinCubes.map((join, index) => ({ ...join, cube: ownTable(join.cube, index + 1) }))
  }
}

/** Everything the query reads from the cube, or undefined when one of its totals counts repeated records. */
function neededFrom(cube: Cube, cubes: Cube[], query: SemanticQuery, context: QueryContext): SQL[] | undefined {
  const members = [
    ...query.dimensions ?? [],
    ...query.measures ?? [],
    ...(query.timeDimensions ?? []).map(timeDimension => timeDimension.dimension)
  ]
  const needed: Array<AnyColumn | SQL> = []
  for (const filter of flattenFilters(query.filters ?? [])) {
    // A dimension given as a function has been called for its filter already, and may not allow a second call
    const built = context.filterCache?.get(getFilterKey(filter))
    if (built && filter.member.startsWith(`${cube.name}.`)) needed.push(built)
    else members.push(filter.member)
  }
  const own = ownMembersRead(cube, members, context)
  if (!own) return undefined
  return [...needed, ...own, ...joinKeysOf(cube, cubes)].map(expression => sql`${expression}`)
}

/** What the cube's own members read, or undefined when one is unknown or a total that counts repeated records. */
function ownMembersRead(cube: Cube, members: string[], context: QueryContext): Array<AnyColumn | SQL> | undefined {
  const own = members.filter(member => member.startsWith(`${cube.name}.`)).map(member => member.slice(cube.name.length + 1))
  const needed: Array<AnyColumn | SQL> = []
  for (const member of new Set(own)) {
    const expression = unrepeatedMemberSql(cube, member)
    if (!expression) return undefined
    const measure = cube.measures[member]
    needed.push(resolveSqlExpression(expression, context), ...(measure?.filters ?? []).map(filter => filter(context)))
  }
  return needed
}

/** The SQL of a member of the cube, or undefined when it is unknown or a total that counts repeated records. */
function unrepeatedMemberSql(cube: Cube, member: string) {
  const measure = cube.measures[member]
  if (measure && (!measure.sql || !UNCHANGED_BY_REPEATS.includes(measure.type))) return undefined
  return measure?.sql ?? cube.dimensions[member]?.sql
}

/** What the cubes' joins to or from the cube read: its keys, and the comparisons that have a custom comparator. */
function joinKeysOf(cube: Cube, cubes: Cube[]): Array<AnyColumn | SQL> {
  return cubes.flatMap(source => Object.values(source.joins ?? {}).flatMap(join => joinKeysOn(cube, source, join)))
}

/** What one join of `source` reads when the cube is its source or its target. */
function joinKeysOn(cube: Cube, source: Cube, join: CubeJoin): Array<AnyColumn | SQL> {
  const sourceKeys = source === cube ? [...join.on, ...join.through?.sourceKey ?? []] : []
  const targetKeys = targetName(join) === cube.name ? [...join.on, ...join.through?.targetKey ?? []] : []
  return [
    ...sourceKeys.map(key => key.source),
    ...targetKeys.map(key => key.target),
    ...[...sourceKeys, ...targetKeys].filter(key => key.as).map(key => compareJoinKey(key.as, key.source, key.target))
  ]
}

function targetName({ targetCube }: CubeJoin): string {
  return typeof targetCube === 'string' ? targetCube : (typeof targetCube === 'function' ? targetCube() : targetCube).name
}

function existenceCubes(joins: ExistenceJoin[] = []): Cube[] {
  return joins.flatMap(join => [join.cube, ...existenceCubes(join.joins)])
}

/**
 * True when an expression names a table that the cube joins, or a column that
 * only such a table has. True too when the joined tables' columns are unknown.
 */
function readsJoinedTables(expressions: SQL[], { from, joins = [] }: BaseQueryDefinition, context: QueryContext): boolean {
  if (expressions.every(expression => filterReadsOnly(expression, [from]))) return false
  const own = new Set(ownColumns(from).map(column => lettersAndDigits(column.name)))
  const joined = new Set<string>()
  for (const { table } of joins) {
    const columns = ownColumns(table).map(column => lettersAndDigits(column.name))
    if (columns.length === 0) return true
    columns.filter(name => !own.has(name)).forEach(name => joined.add(name))
    joined.add(lettersAndDigits(relationName(table) ?? ''))
  }
  const text = context.db.select({ one: sql`1` }).from(sql`needed`).where(sql.join(expressions, sql`, `)).toSQL().sql
  const names = [...text.matchAll(/"([^"]+)"|`([^`]+)`|([\p{L}\p{N}_$]+)/gu)].map(([, quoted, ticked, plain]) => quoted ?? ticked ?? plain)
  return names.some(name => joined.has(lettersAndDigits(name)))
}
