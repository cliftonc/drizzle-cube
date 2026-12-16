/**
 * Separate totals
 *
 * One plan can't always add up measures from several cubes: a row of one cube
 * repeats when another cube has several rows for it, and a subtotal kept once
 * per key can't stand for a group that spans several keys. When a query mixes
 * such measures, each cube's measures are aggregated in a group of their own,
 * as if they were queried alone, and the groups are merged on the query's
 * dimensions.
 */

import { Column, is, Table, View, ViewBaseConfig, type AnyColumn } from 'drizzle-orm'
import type { Cube, CubeJoin, Dimension, ExistenceJoin, Measure, QueryableRelation, QueryContext } from '../types/index.js'
import type { Filter, SemanticQuery } from '../types/query.js'
import { resolveCubeBase, resolveCubeReference } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import { isWindowFunction, measureDependencies } from '../measure-classification.js'
import { CalculatedMeasureResolver } from '../resolvers/calculated-measure-resolver.js'
import { listExistenceJoins, needsRowLevelJoin, relationName, subtotalCheck } from './existence-joins.js'
import { sqliteKeyCanMatchSeveralRows } from './sqlite-join-keys.js'
import type { CTEPreAggregate, JoinRef, KeysDeduplication, LogicalPlanWithAnalysis, MultiFactMerge, QueryNode, SimpleSource } from './types.js'
import { QueryValidationError } from '../query-validation-error.js'

/**
 * A step between two joined cubes. `repeats`: one `from` row can match several
 * `to` rows. `required`: the query drops a `from` row that matches none.
 */
export interface Step {
  from: string
  to: string
  repeats: boolean
  required: boolean
  /** The join definition explicitly requires a match, even on the many side. */
  explicit: boolean
}

export interface GroupJoins {
  joinedParents?: Step[]
  checkedParents?: Step[]
  primary?: string
}

type PlanTogether = (cubes: Map<string, Cube>, query: SemanticQuery, joins?: GroupJoins) => LogicalPlanWithAnalysis
type JoinedQuery = QueryNode & { source: SimpleSource | (KeysDeduplication & { measureSource: SimpleSource }) }
type JoinedResult = LogicalPlanWithAnalysis & { plan: JoinedQuery }

function hasJoinedSource(result: LogicalPlanWithAnalysis): result is JoinedResult {
  const { source } = result.plan
  return source.type === 'simpleSource' || (source.type === 'keysDeduplication' && source.measureSource.type === 'simpleSource')
}

/** Try separate groups, then a direct aggregation. Keep the original plan when neither is safe. */
export function planTotals(
  planned: LogicalPlanWithAnalysis,
  cubes: Map<string, Cube>,
  query: SemanticQuery,
  ctx: QueryContext,
  planTogether: PlanTogether
): LogicalPlanWithAnalysis {
  if (!hasJoinedSource(planned) || readsRowsOnce(planned.plan, cubes) || hasIndependentFilters(planned.plan, cubes)) return planned
  let groups: JoinedResult[] | null
  try {
    groups = planGroups(planTogether, cubes, query, ctx, planned)
  } catch (error) {
    // A group can lack a join path that the whole query has.
    if (!(error instanceof QueryValidationError)) throw error
    groups = null
  }
  // A required subtotal qualifies the shared key. A direct join would instead
  // test each row, and a group without the key would skip the test entirely.
  const primary = joinedSource(planned.plan).primaryCube.name
  if (someRequiredSubtotal(planned.plan, sameSubtotalKeys) && !groups?.every(({ plan }) => hasTableInScope(plan, primary)) &&
      !readsReplacedTable(planned.plan, cubes)) return planned
  if (!groups) return readingRowsOnce(planned, cubes, ctx) ?? planned
  const source: MultiFactMerge = {
    type: 'multiFactMerge',
    schema: planned.plan.schema,
    groups: groups.map(group => group.plan),
    sharedDimensions: planned.plan.dimensions,
    mergeStrategy: 'stack',
    zeroWhenEmpty: zeroWhenEmpty(planned.plan)
  }
  return withSource(planned, { ...planned.plan, source, existenceJoins: undefined }, groups)
}

/** Report the active groups and keep the superseded decisions in the planning trace. */
function withSource<T extends QueryNode>(
  { analysis }: LogicalPlanWithAnalysis, plan: T, groups?: JoinedResult[]
): { plan: T; analysis: LogicalPlanWithAnalysis['analysis'] } {
  const measureStrategy = groups ? 'multiFactMerge' : 'simple'
  const preAggregations = groups?.flatMap(group => group.analysis.preAggregations) ?? []
  const cteCount = preAggregations.length
  const cubesInvolved = groups ? [...new Set(groups.flatMap(group => group.analysis.cubesInvolved))].sort() : analysis.cubesInvolved
  const joinPaths = groups?.flatMap(group => group.analysis.joinPaths) ?? analysis.joinPaths
  const joinCount = groups?.reduce((count, group) => count + group.analysis.querySummary.joinCount, 0) ?? analysis.querySummary.joinCount
  const warnings = groups?.flatMap(group => group.plan.warnings) ?? []
  const messages = [...joinPaths.flatMap(path => !path.pathFound && path.error ? [path.error] : []), ...warnings.map(warning => warning.message)]
  return {
    plan: { ...plan, warnings },
    analysis: {
      ...analysis,
      cubesInvolved,
      cubeCount: cubesInvolved.length,
      primaryCube: groups?.[0].analysis.primaryCube ?? analysis.primaryCube,
      joinPaths,
      warnings: messages.length ? messages : undefined,
      preAggregations,
      querySummary: {
        ...analysis.querySummary,
        queryType: cteCount > 0 ? 'multi_cube_cte' : 'multi_cube_join',
        measureStrategy,
        joinCount,
        cteCount,
        hasPreAggregation: cteCount > 0
      },
      planningTrace: {
        steps: [...analysis.planningTrace?.steps ?? [], {
          phase: 'measure_strategy',
          decision: `Replaced the source with '${measureStrategy}' and ${cteCount} pre-aggregation CTE${cteCount === 1 ? '' : 's'}`,
          details: { strategy: measureStrategy, cteCount, sourceType: plan.source.type }
        }]
      }
    }
  }
}

/** The names of the cubes a plan joins. */
function cubesOf(plan: JoinedQuery): string[] {
  const { primaryCube, joins } = joinedSource(plan)
  return [primaryCube, ...joins.map(({ target }) => target)].map(({ name }) => name)
}

/** The plan, or the plan without its CTEs, when it reads every measure's rows once. */
function readingRowsOnce(
  planned: JoinedResult,
  cubes: Map<string, Cube>,
  ctx: QueryContext,
  replaced?: JoinedQuery
): JoinedResult | null {
  if (readsRowsOnce(planned.plan, cubes, replaced)) return planned
  const plan = withoutPreAggregation(planned.plan, cubes, ctx)
  return plan && readsRowsOnce(plan, cubes, replaced) ? withSource(planned, plan) : null
}

/** The plan of each separate group, or null when a group can't read its rows once. */
function planGroups(
  planTogether: PlanTogether,
  cubes: Map<string, Cube>,
  query: SemanticQuery,
  ctx: QueryContext,
  planned: JoinedResult
): JoinedResult[] | null {
  const separate = separateGroups(query, cubes)
  if (!separate || (separate.measures.length < 2 && readingRowsOnce(planned, cubes, ctx))) return null

  // A calculated measure can read a cube that the query's plan leaves out, and
  // a measure that only a filter reads can lose its join to a CTE.
  const joined = cubesOf(planned.plan)
  if (hasUnresolvedJunction(planned.plan)) return null
  const replaced = separate.measures.every(([member]) => joined.includes(member.split('.')[0])) && !readsReplacedTable(planned.plan, cubes)
    ? planned.plan
    : undefined
  const original = replaced ? planned : planTogether(cubes, { ...query, measures: separate.measures.flat() })
  if (!hasJoinedSource(original) || (!replaced && hasUnresolvedJunction(original.plan))) return null
  const whole = original.plan
  const related = withJoinsOf(whole, cubes)
  if (!related) return null
  const originalPrimary = joinedSource(whole).primaryCube.name
  const listed = [...whole.dimensions, ...whole.timeDimensions].map(({ cube }) => cube.name)

  // All measures of a cube start from the same cube, so that they read the same rows.
  const planFrom = (start: string, measures: string[]): JoinedResult[] | null => {
    const [cubeName] = measures[0].split('.')
    const groupQuery: SemanticQuery = {
      measures,
      dimensions: query.dimensions,
      timeDimensions: query.timeDimensions,
      filters: separate.filters.filter(filter => filterReaches(filter, [cubeName, ...listed], whole, related))
    }
    // Every cube the group joins needs its parents, so that the group reads the rows that the whole query would.
    const initial = planTogether(related, groupQuery)
    if (!hasJoinedSource(initial)) return null
    const { plan } = initial
    const primary = cubesOf(plan).find(name => name === start)
    const parents = stepsToParents(cubesOf(plan), whole, related)
    const { matched, checks } = replaced
      ? matchSubtotals(parents, cubeName, whole, related, listed, groupQuery.filters ?? [])
      : { matched: new Set<string>(), checks: [] }
    const joinedParents = parents.filter(step => !matched.has(step.to))
    const checked = listExistenceJoins(plan.existenceJoins ?? []).map(({ cube }) => cube.name)
    const checkedParents = stepsToParents(checked, whole, related)
    const complete = planTogether(related, groupQuery, { joinedParents, checkedParents, primary })
    if (!hasJoinedSource(complete)) return null
    const restricted = { ...complete, plan: restrictingJoins(complete.plan, whole) }
    if (checks.length) restricted.plan.existenceJoins = [...(restricted.plan.existenceJoins ?? []), ...checks]
    // A CTE of the group would keep rows that a filter drops in the whole query.
    const keepsFilteredRows = [cubeName, ...listed].some(name => {
      const filtered = filteredMembers(name, restricted.plan, related, true)
      return filteredMembers(name, whole, related).some(member => !filtered.includes(member))
    })
    if (keepsFilteredRows || dropsRowsOf(cubeName, restricted.plan, whole, related)) return null
    const group = readingRowsOnce(restricted, related, ctx, replaced)
    // A group starting from its own cube can still check the shared key on the
    // original primary table, provided that table is in the outer query.
    if (group && checks.length && !hasTableInScope(group.plan, originalPrimary)) return null
    if (group && !hasNameConflict(group.plan, ctx) && !hasOrFilterAcrossCte(group.plan) &&
      !readsOtherRows(group.plan, whole, related, ctx) && !repeatsByInternalJoins(measures, group.plan, whole, related, ctx)) return [group]
    return planEach(separateRepeatable(measures, related), part => planFrom(start, part))
  }
  const planEach = (groups: string[][] | null, planGroup: (measures: string[]) => JoinedResult[] | null) => {
    const plans = groups?.map(planGroup)
    return plans?.every(plan => plan !== null) ? plans.flat() : null
  }
  // A plan drops rows that its primary cube has no row for. Start from the same cube, or else from the group's own.
  const groups = planEach(separate.measures, measures => planFrom(originalPrimary, measures) ?? planFrom(measures[0].split('.')[0], measures))
  // A group that starts from its own cube leaves out grouped rows without a match, so another group has to list them.
  const kept = listed.length > 0 ? [...listed, originalPrimary] : []
  return groups && kept.every(name => groups.some(({ plan }) => cubesOf(plan).includes(name) && !dropsRowsOf(name, plan, whole, related))) ? groups : null
}

/** Types whose result doesn't change when an input row repeats. */
const REPEATABLE_TYPES = new Set<Measure['type']>(['min', 'max', 'countDistinct', 'countDistinctApprox'])
/** Types whose subtotals add up to the total. */
const ADDITIVE_TYPES = new Set<Measure['type']>(['count', 'sum'])

function measureOf(member: string, cubes: Map<string, Cube>): Measure | undefined {
  const [cubeName, field] = member.split('.')
  return cubes.get(cubeName)?.measures?.[field]
}

function dimensionOf(member: string, cubes: Map<string, Cube>): Dimension | undefined {
  const [cubeName, field] = member.split('.')
  return cubes.get(cubeName)?.dimensions?.[field]
}

/** The aggregates the given measures are built from, without calculated measures. */
function baseMeasures(members: string[], cubes: Map<string, Cube>): string[] {
  return [...measureDependencies(cubes, members)].filter(member => measureOf(member, cubes)?.type !== 'calculated')
}

/** Whether every formula the measures use can read 0 for a count of no rows. A CTE plan reads NULL where that would divide by zero. */
function acceptsEmptyCounts(members: string[], cubes: Map<string, Cube>): boolean {
  return [...measureDependencies(cubes, members)].every(member => {
    const { type, calculatedSql } = measureOf(member, cubes) ?? {}
    return type !== 'calculated' || CalculatedMeasureResolver.dividesOnlyBySafeDivisors(calculatedSql ?? '')
  })
}

/**
 * The measures to aggregate in each separate group, and the row filters every
 * group applies. Calculated measures and measure filters apply to the merged
 * totals, so the groups hold the aggregates they read instead.
 *
 * @returns Null when the query can't be split: it is ungrouped, groups by a
 *   hidden correlation key, or has a window measure or a formula that could
 *   divide by an empty count
 */
function separateGroups(
  query: SemanticQuery,
  cubes: Map<string, Cube>
): { measures: string[][]; filters: Filter[] } | null {
  if (query.ungrouped) return null
  // The merge has just one output column per time member, even for different granularities.
  const buckets = query.timeDimensions?.filter(time => time.granularity).map(time => time.dimension) ?? []
  if (new Set(buckets).size !== buckets.length) return null
  // An `or` filter holds either measures or dimensions; the query validator refuses a mix.
  const ofMeasures = (filter: Filter) => flattenFilters([filter]).some(({ member }) => measureOf(member, cubes))
  const allFilters = requiredFilters(query.filters ?? [])
  const measureFilters = allFilters.filter(ofMeasures)
  if (query.dimensions?.some(member => dimensionOf(member, cubes)?.correlatesOn)) return null

  const byCube = new Map<string, string[]>()
  const members = [...query.measures ?? [], ...flattenFilters(measureFilters).map(filter => filter.member)]
  for (const member of baseMeasures(members, cubes)) {
    const measure = measureOf(member, cubes)
    if (!measure || isWindowFunction(measure.type)) return null
    const [cubeName] = member.split('.')
    byCube.set(cubeName, [...byCube.get(cubeName) ?? [], member])
  }
  // The merge reads a calculated measure's formula from a cube that has a group.
  if (!acceptsEmptyCounts(members, cubes) || !members.every(member => byCube.has(member.split('.')[0]))) return null
  // The merge reads its columns by member name, which some databases compare without case.
  const columns = new Set([...[...byCube.values()].flat(), ...query.dimensions ?? [], ...(query.timeDimensions ?? []).map(({ dimension }) => dimension)])
  if (new Set([...columns].map(name => name.toLowerCase())).size < columns.size) return null
  return { measures: [...byCube.values()], filters: allFilters.filter(filter => !ofMeasures(filter)) }
}

/** The filters that a row has to pass one by one: the conditions and the `or` groups, taken out of their `and` groups. */
function requiredFilters(filters: Filter[]): Filter[] {
  return filters.flatMap(filter => 'and' in filter && filter.and ? requiredFilters(filter.and) : [filter])
}

/** Split one cube's measures into those that tolerate repeated rows and the rest, or null when all are alike. */
function separateRepeatable(measures: string[], cubes: Map<string, Cube>): string[][] | null {
  const repeatable = measures.filter(member => REPEATABLE_TYPES.has(measureOf(member, cubes)!.type))
  const others = measures.filter(member => !repeatable.includes(member))
  return repeatable.length > 0 && others.length > 0 ? [repeatable, others] : null
}

/** A required subtotal can reach its join key through another measured cube. */
function someRequiredSubtotal(
  plan: JoinedQuery, matches: (required: CTEPreAggregate, intermediate: CTEPreAggregate) => boolean
): boolean {
  const { ctes } = joinedCtes(plan)
  if (ctes.size < 2) return false
  return joinedSource(plan).joins.some(({ target, joinType }) => {
    const required = ctes.get(target.name)
    return joinType === 'inner' && required?.intermediateJoins?.some(({ cube }) => {
      const intermediate = ctes.get(cube.name)
      return intermediate && matches(required, intermediate)
    })
  })
}

/**
 * A subtotal can join through another cube without applying that cube's own
 * filters. Combining the two paths would then remove groups from the result.
 */
function hasIndependentFilters(plan: JoinedQuery, cubes: Map<string, Cube>): boolean {
  const filtered = new Set([
    ...flattenFilters(plan.filters).filter(({ member }) => !measureOf(member, cubes)).map(({ member }) => member.split('.')[0]),
    ...plan.timeDimensions.filter(({ dateRange }) => dateRange).map(({ cube }) => cube.name)
  ])
  return filtered.size > 0 && someRequiredSubtotal(plan, (_, intermediate) => filtered.has(intermediate.cube.name))
}

/**
 * The same plan without its CTEs.
 *
 * @returns Null when the plan has no CTE, or when the query would read other
 *   rows or values without the CTEs
 */
function withoutPreAggregation(plan: JoinedQuery, cubes: Map<string, Cube>, context: QueryContext): JoinedQuery | null {
  const source = plan.source
  if (source.type !== 'simpleSource' || source.ctes.length === 0) return null
  const filters = flattenFilters(plan.filters)
  const measures = [...plan.measures.map(({ name }) => name), ...filters.map(({ member }) => member).filter(member => measureOf(member, cubes))]
  if (!acceptsEmptyCounts(measures, cubes)) return null

  // A CTE matches its keys by equality, and can lead to a cube that the plan joins from elsewhere.
  const applied = appliedJoins(plan, cubes)
  const inCte = cubesInCtes(source.ctes)
  if (filtersOverOtherJoins(plan, cubes) || source.joins.some((join, i) => needsRowLevelJoin(join) || applied[i].joinDef !== join.joinDef) ||
      joinDefsInsideCtes(plan).some(inside => !source.joins.some(({ joinDef }) => matchesSameKeys(joinDef, inside)))) return null

  // In the outer query, a filter on an optional cube would also drop the rows without a match.
  const aggregates = baseMeasures(measures, cubes)
  const members = [
    ...filters.map(({ member }) => member).filter(member => !measureOf(member, cubes) && inCte.has(member.split('.')[0])),
    ...plan.timeDimensions.filter(({ dateRange, cube }) => dateRange && inCte.has(cube.name)).map(({ name }) => name)
  ]
  const result = { ...plan, source: { ...source, ctes: [] } }
  // A junction can require the raw joins. Keep those joins for the measures,
  // but test any required sibling subtotal on the original shared key.
  if (hasUnresolvedJunction(plan) && someRequiredSubtotal(plan, sameSubtotalKeys)) {
    const steps = stepsToParents(cubesOf(plan), plan, cubes, 'all')
    const listed = [...plan.dimensions, ...plan.timeDimensions].map(({ cube }) => cube.name)
    const rows = filters.filter(({ member }) => !measureOf(member, cubes))
    const { matched, checks } = matchSubtotals(steps, undefined, plan, cubes, listed, rows)
    result.source.joins = source.joins.map(join => matched.has(join.target.name) && join.joinType === 'inner'
      ? { ...join, joinType: 'left' } : join)
    result.existenceJoins = [...plan.existenceJoins ?? [], ...checks]
  }
  if ([...members, ...aggregates].some(member => readsUnmatchedRows(member, result.source, cubes, context))) return null
  return hasNameConflict(result, context) || repeatsByInternalJoins(aggregates, result, plan, cubes, context) ||
    aggregates.some(member => dropsRowsOf(member.split('.')[0], result, plan, cubes)) ? null : result
}

/**
 * Whether a cube's internal joins could repeat the rows of another measured
 * cube. The plan it replaces keeps them apart, in a CTE or with distinct keys.
 *
 * @param measures - The aggregates that the plan reads
 */
function repeatsByInternalJoins(measures: string[], plan: JoinedQuery, replaced: JoinedQuery, cubes: Map<string, Cube>, context: QueryContext): boolean {
  const { primaryCube, joins } = joinedSource(plan)
  const inCte = cubesInCtes([...joinedCtes(plan).ctes.values()])
  const keptApart = replaced.source.type === 'keysDeduplication' ? undefined : cubesInCtes(joinedSource(replaced).ctes)
  return [primaryCube, ...joins.map(({ target }) => target)].some(({ name, cube }) =>
    !inCte.has(name) && (keptApart?.has(name) ?? true) && resolveCubeBase(cube, context).joins?.length &&
    measures.some(member => member.split('.')[0] !== name && !REPEATABLE_TYPES.has(measureOf(member, cubes)!.type)))
}

/**
 * The cubes with only the joins that a plan applies, so that a separate group
 * relates their rows as the whole query does, even when another path connects
 * them.
 *
 * @returns Null when the plan relates its cubes over
 *   more than one path, or has a CTE, which compares keys by equality, next to a
 *   join that declares another comparison
 */
function withJoinsOf(plan: JoinedQuery, cubes: Map<string, Cube>): Map<string, Cube> | null {
  const source = joinedSource(plan)
  if (filtersOverOtherJoins(plan, cubes)) return null
  if (joinedCtes(plan).ctes.size > 0 && source.joins.some(needsRowLevelJoin)) return null
  const applied = new Set([
    ...[...appliedJoins(plan, cubes), ...listExistenceJoins(plan.existenceJoins ?? [])].map(({ joinDef }) => joinDef),
    ...joinDefsInsideCtes(plan)
  ])

  const byPair = new Map<string, CubeJoin>()
  const related = new Set([source.primaryCube.name])
  const result = new Map<string, Cube>()
  for (const [name, cube] of cubes) {
    const joins = Object.entries(cube.joins ?? {}).filter(([, joinDef]) => applied.has(joinDef))
    for (const [, joinDef] of joins) {
      const pair = [name, resolveCubeReference(joinDef.targetCube, cubes)?.name ?? ''].sort()
      const other = byPair.get(pair.join())
      if (other && !matchesSameKeys(other, joinDef)) return null
      byPair.set(pair.join(), joinDef)
      for (const cubeName of pair) related.add(cubeName)
    }
    result.set(name, { ...cube, joins: Object.fromEntries(joins) })
  }
  // In a tree, one path connects any two cubes.
  return byPair.size === related.size - 1 ? result : null
}

/**
 * Whether a CTE leads to a filter over another join than the plan's: it filters
 * its rows over one, or the SQL joins a cube that is only there for a filter
 * through it. The filter would keep other rows without that CTE.
 */
function filtersOverOtherJoins(plan: JoinedQuery, cubes: Map<string, Cube>): boolean {
  const { joins } = joinedSource(plan)
  const applied = appliedJoins(plan, cubes).map(({ joinDef }) => joinDef)
  const measured = flattenFilters(plan.filters).map(({ member }) => member).filter(member => measureOf(member, cubes))
  const shown = [...plan.measures, ...plan.dimensions, ...plan.timeDimensions].map(({ name }) => name)
  const read = new Set([...shown, ...measured].map(member => member.split('.')[0]))
  if (joins.some(({ target, joinDef }, i) => !read.has(target.name) && !matchesSameKeys(applied[i], joinDef))) return true

  const joinDefs = [...applied, ...joinDefsInsideCtes(plan)]
  return [...joinedCtes(plan).ctes.values()].some(({ cube, propagatingFilters = [] }) => propagatingFilters.some(({ sourceCube }) =>
    Object.values(sourceCube.joins ?? {}).some(joinDef => joinDef.relationship === 'hasMany' &&
      resolveCubeReference(joinDef.targetCube, cubes)?.name === cube.name && !joinDefs.some(other => matchesSameKeys(other, joinDef)))))
}

/** The joins between a CTE and its keys, for a CTE that joins other cubes on the way to them. */
function joinDefsInsideCtes(plan: JoinedQuery): CubeJoin[] {
  return [...joinedCtes(plan).ctes.values()].flatMap(({ joinedFrom, intermediateJoins }) =>
    joinedFrom && intermediateJoins?.length ? [joinedFrom, ...intermediateJoins] : []).map(({ joinDef }) => joinDef)
}

/** Whether two join definitions, which can be declared on either cube, compare the same columns. */
function matchesSameKeys(join: CubeJoin, other: CubeJoin): boolean {
  const keysOf = ({ on, through }: CubeJoin) => [...on, ...through?.sourceKey ?? [], ...through?.targetKey ?? []]
  const keys = keysOf(join)
  const otherKeys = keysOf(other)
  return keys.length === otherKeys.length && keys.every(({ source, target, as }) => otherKeys.some(key => key.as === as &&
    ((key.source === source && key.target === target) || (key.source === target && key.target === source))))
}

/** Whether a member of an optional cube is SQL other than a column, or a filter, which could read a value from a row without a match. */
function readsUnmatchedRows(member: string, { joins }: SimpleSource, cubes: Map<string, Cube>, context: QueryContext): boolean {
  const [cubeName] = member.split('.')
  if (!joins.some(({ target, joinType }) => target.name === cubeName && joinType !== 'inner')) return false
  const measure = measureOf(member, cubes)
  return !measure || !is(typeof measure.sql === 'function' ? measure.sql(context) : measure.sql, Column)
}

/**
 * Whether a separate group would read other rows than its cubes declare, which
 * the plan of the whole query can do right. A CTE compares its keys by equality
 * and leaves out the internal joins of a cube it joins on the way to them. In
 * the outer query, a measure can read a value from a row without a match.
 */
function readsOtherRows(plan: JoinedQuery, whole: JoinedQuery, cubes: Map<string, Cube>, context: QueryContext): boolean {
  const source = joinedSource(plan)
  const { ctes, absorbed } = joinedCtes(plan)
  // A subtotal that absorbs a required join can put back rows that the whole query excludes.
  if (absorbed.size && appliedJoins(whole, cubes).some(({ target, joinType }) =>
    joinType === 'inner' && absorbed.has(target.name) && !ctes.has(target.name))) return true
  const keyed = plan.source.type === 'keysDeduplication' ? plan.source : undefined
  if (!keyed && source.ctes.length > 0 && source.joins.some(needsRowLevelJoin)) return true
  if (!keyed && source.ctes.some(({ intermediateJoins = [] }) =>
    intermediateJoins.some(({ cube }) => resolveCubeBase(cube, context).joins?.length))) return true
  const aggregated = keyed ? new Set([keyedCubeOf(keyed)]) : cubesInCtes(source.ctes)
  return plan.measures.some(({ name }) => !aggregated.has(name.split('.')[0]) && readsUnmatchedRows(name, source, cubes, context))
}

/**
 * Whether a plan reads every measure's rows exactly once per output group.
 *
 * @param plan - Plan with measures from one source
 * @param cubes - Every registered cube
 * @param replaced - For a separate group: the whole query's plan. The group
 *   keeps a subtotal with repeated rows that this plan reads as well.
 * @returns False when a row or subtotal can repeat in a group, or a group can
 *   hold several subtotals that don't add up. True for a plan that joins two cubes on a time column,
 *   which the SQL builder rolls up or refuses itself
 */
function readsRowsOnce(plan: JoinedQuery, cubes: Map<string, Cube>, replaced?: JoinedQuery): boolean {
  const keyed = plan.source.type === 'keysDeduplication' ? plan.source : undefined
  const source = joinedSource(plan)
  if (joinsOnTimeColumn(source)) return true
  // Keys are matched by plain equality, which can join rows that a join's own comparison keeps apart.
  if (keyed && source.joins.some(({ joinDef }) =>
    joinDef.on.some(key => key.as && sqliteKeyCanMatchSeveralRows(key.source, key.target, true)))) return false

  const { ctes, absorbed } = joinedCtes(plan)
  if (readsReplacedTable(plan, cubes) || [...ctes.values()].some(cte => hasColumnConflict(columnsOf(cte, plan)))) return false
  const steps = joinSteps(source, ctes, absorbed, cubes)
  const grouped = groupedColumns(plan)
  const fixed = fixedCubes(source, ctes, steps, grouped)
  const keyedCube = keyed && keyedCubeOf(keyed)
  // A keyed plan leaves out a part of the primary key that is declared as a function.
  if (keyedCube && primaryKeyOf(cubes.get(keyedCube)).length > keyed.joinOn.length) return false
  if (keyedCube && hasColumnConflict([
    ...keyed.joinOn.map((key): [string, unknown] => [key.alias?.split('.')[1] ?? '', key]),
    ...plan.measures.filter(({ cube }) => cube.name === keyedCube).map(({ localName, name }): [string, unknown] => [localName, name])
  ])) return false

  /** Whether another cube's rows can repeat a row of this cube within a group. */
  const repeats = (cubeName: string, seen = new Set<string>()): boolean => {
    seen.add(cubeName)
    return steps.some(step => step.from === cubeName && !seen.has(step.to) &&
      ((step.repeats && !fixed.has(step.to)) || repeats(step.to, seen)))
  }

  const readsOnce = (member: string, selected: boolean): boolean => {
    const measure = measureOf(member, cubes)
    if (!measure) return true
    const [cubeName] = member.split('.')
    if (measure.type === 'calculated') return baseMeasures([member], cubes).every(base => readsOnce(base, false))
    if (measure.type === 'min' || measure.type === 'max') return true
    // A keyed plan adds up the subtotals for each key.
    if (keyed) return measure.type !== 'number' && (cubeName === keyedCube || !repeats(cubeName))
    const cte = ctes.get(cubeName)
    if (!cte) return REPEATABLE_TYPES.has(measure.type) || !repeats(cubeName)
    if (!REPEATABLE_TYPES.has(measure.type) && repeatsInside(cte, cubes) && !(replaced && hasSameSubtotal(cte, replaced))) return false
    // A selected subtotal is read with MAX when each group has one, or always
    // for a cube whose rows another join repeats. Every other read adds up.
    if (selected && cte.cteReason === 'fanOutPrevention') return fixed.has(cubeName)
    if (selected && groupsByJoinKeys(cte, grouped, plan)) return true
    return (ADDITIVE_TYPES.has(measure.type) || fixed.has(cubeName)) && !repeats(cubeName)
  }

  const measureFilters = flattenFilters(plan.filters).map(({ member }) => member).filter(member => measureOf(member, cubes))
  // A keyed plan would ignore a measure filter.
  if (keyed && measureFilters.length > 0) return false
  return plan.measures.every(({ name }) => readsOnce(name, true)) && measureFilters.every(member => readsOnce(member, false))
}

/** The selected measures that a plan shows as 0 for a group without values. Other counts are always 0, and the rest NULL. */
function zeroWhenEmpty(plan: JoinedQuery): string[] {
  const { ctes } = joinedCtes(plan)
  const grouped = groupedColumns(plan)
  return plan.measures.filter(({ cube, localName }) => {
    const type = cube.cube.measures[localName]?.type
    if (plan.source.type === 'keysDeduplication') return type === 'sum' || type === 'number'
    const cte = ctes.get(cube.name)
    const isReadWithMax = cte && (cte.cteReason === 'fanOutPrevention' || groupsByJoinKeys(cte, grouped, plan))
    return type === 'avg' && !isReadWithMax
  }).map(({ name }) => name)
}

/**
 * When two subtotals join on the same key, a required match applies once per
 * key. For example, a borrower needs a shelf, but each loan contributes to
 * that borrower's total even if its own shelf is missing.
 */
function matchSubtotals(
  steps: Step[], owner: string | undefined, plan: JoinedQuery, cubes: Map<string, Cube>, listed: string[], filters: Filter[]
): { matched: Set<string>; checks: ExistenceJoin[] } {
  const { ctes } = joinedCtes(plan)
  const onRows = new Set([...listed, ...flattenFilters(filters).map(({ member }) => member.split('.')[0])])
  const matched = new Set<string>()
  const checks = new Map<string, ExistenceJoin>()
  for (const match of ctes.values()) {
    if (!match.joinedFrom || !match.intermediateJoins || match.propagatingFilters?.length) continue
    const joins = [match.joinedFrom, ...match.intermediateJoins]
    if (joins.some(({ joinDef }) => joinDef.through) || splitsByOtherKeys(match, ctes)) continue
    const index = match.intermediateJoins.findIndex(({ cube }) => {
      const subtotal = ctes.get(cube.name)
      return (!owner || cube.name === owner) && !onRows.has(cube.name) && subtotal && sameSubtotalKeys(match, subtotal)
    })
    if (index < 0) continue
    const path = [...match.intermediateJoins.map(({ cube }) => cube), match.cube.cube]
    const onward = path.slice(index + 1)
    if (onward.some(({ name }, i) => onRows.has(name) || !steps.some(step =>
      step.from === path[index + i].name && step.to === name && !step.explicit))) continue
    // A match at the end of a path also proves that its intermediate rows exist.
    if (matched.has(match.cube.name)) continue
    for (const { name } of onward) {
      checks.delete(name)
      matched.add(name)
    }
    checks.set(match.cube.name, subtotalCheck(path, joins, cubes))
  }
  return { matched, checks: [...checks.values()] }
}

function sameSubtotalKeys(a: CTEPreAggregate, b: CTEPreAggregate): boolean {
  return a.joinKeys.length > 0 && a.joinKeys.length === b.joinKeys.length && a.joinKeys.every((key, i) =>
    key.sourceColumnObj && key.sourceColumnObj === b.joinKeys[i].sourceColumnObj)
}

/** Follow required parents, including repeating matches when tracing filters. */
function stepsToParents(
  cubeNames: string[], plan: JoinedQuery, cubes: Map<string, Cube>, scope: 'all' | 'parents' = 'parents'
): Step[] {
  const source = { ...joinedSource(plan), joins: appliedJoins(plan, cubes) }
  const required = joinSteps(source, new Map(), new Set(), cubes)
    .filter(step => step.required && (scope === 'all' || step.explicit || !step.repeats))
  const reached = new Set(cubeNames)
  const found: Step[] = []
  for (const name of reached) {
    for (const step of required) {
      if (step.from !== name) continue
      reached.add(step.to)
      found.push(step)
    }
  }
  return found
}

/**
 * Whether a row filter restricts the rows of any of these cubes in a plan. A CTE
 * or a join applies the filters on its own cube, so they don't reach a cube that
 * keeps its rows without a match.
 */
function filterReaches(filter: Filter, cubeNames: string[], plan: JoinedQuery, cubes: Map<string, Cube>): boolean {
  return reaches(flattenFilters([filter]).map(({ member }) => member), cubeNames, plan, cubes)
}

function reaches(members: string[], cubeNames: string[], plan: JoinedQuery, cubes: Map<string, Cube>, always = false): boolean {
  const [filtered, ...others] = new Set(members.map(member => member.split('.')[0]))
  const { ctes } = joinedCtes(plan)
  const restricted = new Set([...ctes.keys(), ...joinedSource(plan).joins.filter(join => join.restrictions).map(({ target }) => target.name)])
  if (others.length > 0 || !restricted.has(filtered) || cubeNames.includes(filtered)) return true
  // A filter outside the CTEs also drops a row that lacks a cube on the way to the one it names.
  const joins = new Map(appliedJoins(plan, cubes).map(join => [join.target.name, join]))
  const leadsTo = (name?: string): boolean => name === filtered || (name !== undefined && leadsTo(joins.get(name)?.sourceCubeName))
  const outside = [
    ...requiredFilters(plan.filters).map(filter => flattenFilters([filter])).filter(conditions => !conditions.some(({ member }) => measureOf(member, cubes)))
      .map(conditions => new Set(conditions.map(({ member }) => member.split('.')[0]))),
    ...plan.timeDimensions.filter(({ dateRange }) => dateRange).map(({ cube }) => new Set([cube.name]))
  ].filter(names => names.size > 1 || ![...names].some(name => restricted.has(name)))
  return outside.some(names => always ? [...names].every(leadsTo) : [...names].some(leadsTo)) || stepsToParents(cubeNames, plan, cubes, 'all').some(({ to }) => to === filtered)
}

/**
 * The members whose row filters and date ranges restrict the rows of a cube in
 * a plan, or only those that do so for every row: one can pass an `or` filter
 * by the condition on another cube.
 */
function filteredMembers(cubeName: string, plan: JoinedQuery, cubes: Map<string, Cube>, always = false): string[] {
  const restrictions = joinedSource(plan).joins.flatMap(join => join.restrictions ?? [])
  const filters = [
    ...requiredFilters(plan.filters), ...restrictions.flatMap(join => join.filters ?? []),
    ...listExistenceJoins(plan.existenceJoins ?? []).flatMap(join => join.filters)
  ]
  return [
    ...filters.map(filter => flattenFilters([filter]).map(({ member }) => member)),
    ...plan.timeDimensions.filter(({ dateRange }) => dateRange).map(({ name }) => [name]),
    ...restrictions.flatMap(join => join.timeDimensions ?? []).map(({ dimension }) => [dimension])
  ].filter(members => !members.some(member => measureOf(member, cubes)) && reaches(members, [cubeName], plan, cubes, always)).flat()
}

/** Whether a plan drops rows of a cube that the plan it replaces keeps: those without a row of another cube, or that another filter leaves out. */
function dropsRowsOf(cubeName: string, plan: JoinedQuery, replaced: JoinedQuery, cubes: Map<string, Cube>): boolean {
  const neededIn = (node: JoinedQuery) => stepsToParents([cubeName], node, cubes, 'all').map(({ to }) => to)
  const needed = [cubeName, ...neededIn(replaced)]
  const filtered = filteredMembers(cubeName, replaced, cubes)
  return neededIn(plan).some(name => !needed.includes(name)) || filteredMembers(cubeName, plan, cubes).some(member => !filtered.includes(member))
}

/**
 * The plan with each filter and date range on a joined cube where the plan it
 * replaces has it. A CTE leaves out rows of its own cube before the join, which
 * keeps the rows of other cubes, so the join to the same cube has to do that too.
 */
function restrictingJoins(plan: JoinedQuery, replaced: JoinedQuery): JoinedQuery {
  const source = joinedSource(plan)
  const { ctes, absorbed } = joinedCtes(plan)
  const { ctes: replacedCtes } = joinedCtes(replaced)
  const restricted = new Set(source.joins.map(({ target }) => target.name).filter(name => replacedCtes.has(name) && !ctes.has(name) && !absorbed.has(name)))
  const cubeOf = (filter: Filter) => {
    const [name, ...others] = new Set(flattenFilters([filter]).map(({ member }) => member.split('.')[0]))
    return others.length === 0 && restricted.has(name) ? name : undefined
  }
  const joins = source.joins.map(join => {
    const filters = plan.filters.filter(filter => cubeOf(filter) === join.target.name)
    const timeDimensions = plan.timeDimensions.filter(({ cube, dateRange }) => dateRange && cube.name === join.target.name && restricted.has(cube.name))
      .map(({ name, dateRange }) => ({ dimension: name, dateRange }))
    return filters.length + timeDimensions.length > 0 ? { ...join, restrictions: { filters, timeDimensions } } : join
  })
  const joined = { ...source, joins }
  return {
    ...plan,
    source: plan.source.type === 'keysDeduplication' ? { ...plan.source, keysSource: joined, measureSource: joined } : joined,
    filters: plan.filters.filter(filter => !cubeOf(filter)),
    timeDimensions: plan.timeDimensions.map(dimension => restricted.has(dimension.cube.name) ? { ...dimension, dateRange: undefined } : dimension)
  }
}

/**
 * Whether a plan's SQL would use one name for two relations: for two tables
 * that another plan keeps apart in a CTE, for one that raw SQL names, or for a
 * table that is called like a CTE of one of its cubes or a relation of the merge.
 */
function hasNameConflict(plan: JoinedQuery, context: QueryContext): boolean {
  const { primaryCube, joins } = joinedSource(plan)
  const relationsOf = (cube: Cube) => {
    const { from, joins: tables = [] } = resolveCubeBase(cube, context)
    return [from, ...tables.map(({ table }) => table)]
  }
  const named = [
    ...[primaryCube, ...joins.map(({ target }) => target)].map(({ name, cube }) => ({ cube: name, relations: relationsOf(cube) })),
    ...joins.map(({ target, junctionTable }) => ({ cube: target.name, relations: junctionTable ? [junctionTable.table] : [] }))
  ]
  const ctes = [...joinedCtes(plan).ctes.values()]
  const inCte = cubesInCtes(ctes)
  const outside = named.filter(({ cube }) => !inCte.has(cube)).flatMap(({ relations }) => relations.map(relationName))
  const everywhere = [
    ...named.flatMap(({ relations }) => relations),
    ...listExistenceJoins(plan.existenceJoins ?? []).flatMap(({ cube, joinDef }) =>
      joinDef.through ? [...relationsOf(cube), joinDef.through.table] : relationsOf(cube))
  ]
  const keyedCube = plan.source.type === 'keysDeduplication' && keyedCubeOf(plan.source)
  const generated = [...ctes.map(({ cteAlias }) => cteAlias), ...keyedCube ? [`${keyedCube}_keys`, `${keyedCube}_pk_agg`] : []].map(name => name.toLowerCase())
  return outside.includes(undefined) || new Set(outside).size < outside.length || everywhere.flatMap(relation => [relationName(relation), storedName(relation)])
    .some((name = '') => generated.includes(name) || /^mf_(group_\d+|rows)$/.test(name))
}

/** The name in the database of a table or view, which an alias hides. */
function storedName(relation: QueryableRelation): string | undefined {
  const name: unknown = is(relation, Table) ? Reflect.get(relation, Symbol.for('drizzle:OriginalName'))
    : is(relation, View) ? Reflect.get(relation, ViewBaseConfig)?.originalName : undefined
  return typeof name === 'string' ? name.toLowerCase() : undefined
}

function primaryKeyOf(cube?: Cube): Dimension[] {
  return Object.values(cube?.dimensions ?? {}).filter(dimension => dimension.primaryKey)
}

/** The cube whose rows a keyed plan aggregates once for each key. */
function keyedCubeOf({ joinOn }: KeysDeduplication): string | undefined {
  return joinOn[0]?.alias?.split('.')[0]
}

/**
 * A cross-cube `or` can need a separate match on the unfiltered table.
 * A group can lose that path or see only rows left by a restricted join.
 */
function hasOrFilterAcrossCte(plan: JoinedQuery): boolean {
  const source = joinedSource(plan)
  const inCte = cubesInCtes(source.ctes)
  for (const join of source.joins) if (join.restrictions) inCte.add(join.target.name)
  const keyedCube = plan.source.type === 'keysDeduplication' && keyedCubeOf(plan.source)
  if (keyedCube) inCte.add(keyedCube)
  const crosses = (filter: Filter): boolean => {
    if ('and' in filter && filter.and) return filter.and.some(crosses)
    const names = new Set(flattenFilters([filter]).map(({ member }) => member.split('.')[0]))
    return names.size > 1 && [...names].some(name => inCte.has(name))
  }
  return plan.filters.some(crosses)
}

function hasTableInScope(plan: JoinedQuery, name: string): boolean {
  const { ctes, absorbed } = joinedCtes(plan)
  return cubesOf(plan).includes(name) && !ctes.has(name) && !absorbed.has(name)
}

/** The cubes whose rows only a CTE reads. */
function cubesInCtes(ctes: CTEPreAggregate[]): Set<string> {
  return new Set(ctes.flatMap(({ cube, intermediateJoins = [] }) => [cube.name, ...intermediateJoins.map(join => join.cube.name)]))
}

/** The CTEs that the outer query joins, by cube, and the cubes that they join on the way to their keys. A keyed plan reads none. */
function joinedCtes(plan: JoinedQuery): { ctes: Map<string, CTEPreAggregate>; absorbed: Set<string> } {
  const source = joinedSource(plan)
  const ctes = new Map((plan.source === source ? source.ctes : []).map(cte => [cte.cube.name, cte]))
  return { ctes, absorbed: new Set([...ctes.values()].flatMap(cte => (cte.intermediateJoins ?? []).map(join => join.cube.name))) }
}

/** The joins a plan reads its rows from. */
function joinedSource({ source }: JoinedQuery): SimpleSource {
  return source.type === 'keysDeduplication' ? source.measureSource : source
}

/** Whether a CTE joins another CTE's cube through a time dimension. */
function joinsOnTimeColumn({ ctes }: SimpleSource): boolean {
  return ctes.some(cte => cte.joinKeys.some(key => ctes.some(({ cube }) => cube !== cte.cube &&
    Object.values(cube.cube.dimensions ?? {}).some(dimension =>
      dimension.type === 'time' && dimension.sql === key.sourceColumnObj))))
}

/** Keys other than its join keys that a CTE keeps for cubes joined through it. */
function splitsByOtherKeys(cte: CTEPreAggregate, siblings?: Map<string, CTEPreAggregate>): boolean {
  const keys = new Set<unknown>(cte.joinKeys.map(key => key.targetColumnObj))
  return (cte.downstreamJoinKeys ?? []).some(({ targetCubeName, joinKeys }) => {
    // A measure filter can project a key for a sibling that joins independently.
    const sibling = siblings?.get(targetCubeName)
    if (sibling && sameSubtotalKeys(cte, sibling)) return false
    return joinKeys.some(key => !keys.has(key.sourceColumnObj))
  })
}

/** The last CTE that keeps keys for a joined cube, which the SQL joins the cube to. */
function keysToward({ target }: JoinRef, ctes: Map<string, CTEPreAggregate>) {
  return [...ctes.values()].flatMap(cte => (cte.downstreamJoinKeys ?? [])
    .filter(({ targetCubeName }) => targetCubeName === target.name).map(({ throughJunction }) => ({ cte, throughJunction }))).pop()
}

/** The CTE a cube is joined through, when the SQL doesn't join it from a junction table or as a CTE itself. */
function cteToward(join: JoinRef, ctes: Map<string, CTEPreAggregate>): CTEPreAggregate | undefined {
  const keys = ctes.has(join.target.name) ? undefined : keysToward(join, ctes)
  if (join.junctionTable && (keys?.throughJunction || ctes.has(join.sourceCubeName ?? ''))) return undefined
  return keys?.cte
}

/** Splitting can omit the junction that enforces visibility, or lose its keys inside a CTE. */
function hasUnresolvedJunction(plan: JoinedQuery): boolean {
  const { primaryCube, joins } = joinedSource(plan)
  const { ctes } = joinedCtes(plan)
  return joins.some(({ target, junctionTable, sourceCubeName, joinDef }) =>
    joinDef.through?.securitySql || (junctionTable && ctes.has(target.name) && sourceCubeName !== primaryCube.name)) ||
    [...ctes.values()].some(({ intermediateJoins }) => intermediateJoins?.some(({ joinDef }) => joinDef.relationship === 'belongsToMany'))
}

/**
 * Whether the outer query uses the table of a cube that only a CTE reads. Its
 * SQL would name a table that isn't there, or join rows that don't belong together.
 */
function readsReplacedTable(plan: JoinedQuery, cubes: Map<string, Cube>): boolean {
  const source = joinedSource(plan)
  const { ctes, absorbed } = joinedCtes(plan)
  const readByQuery = [
    ...[...plan.dimensions, ...plan.timeDimensions].map(({ name }) => name),
    ...flattenFilters(plan.filters).map(({ member }) => member), ...baseMeasures(plan.measures.map(({ name }) => name), cubes)
  ].map(member => member.split('.')[0])
  if (hasUnresolvedJunction(plan)) return true
  // A cube with two joins from a CTE's cube can get the keys of a junction table that the query doesn't join.
  if (source.joins.some(join => !join.junctionTable && cteToward(join, ctes) && keysToward(join, ctes)?.throughJunction)) return true
  return readByQuery.some(name => absorbed.has(name) && !ctes.has(name)) || source.joins.some((join, i) => {
    const { target, junctionTable } = join
    const cte = ctes.get(target.name)
    if (!cte && absorbed.has(target.name)) return false
    const from = (cte ? cte.joinedFrom : join)?.sourceCubeName ?? source.primaryCube.name
    const fromCte = cte ? ctes.get(from) : cteToward(join, ctes) ?? ctes.get(from)
    if (!fromCte) return absorbed.has(from)
    // A cube can get the keys of a CTE that the query joins after it, or keys that the CTE doesn't have.
    if (source.joins.slice(i).some(later => later.target.name === fromCte.cube.name)) return true
    if (cte) return !cte.joinKeys.every(key => hasDimension(fromCte, key.sourceColumnObj, plan))
    return !cteToward(join, ctes) && !(junctionTable && fromCte.downstreamJoinKeys?.some(({ targetCubeName }) => targetCubeName === target.name))
  })
}

/** Whether a CTE has the column that the SQL reads for this key from another CTE: the first dimension on it. */
function hasDimension(cte: CTEPreAggregate, key: unknown, plan: JoinedQuery): boolean {
  const [name] = Object.entries(cte.cube.cube.dimensions ?? {}).find(([, { sql }]) => sql === key) ?? []
  return columnsOf(cte, plan).some(([column]) => column === name)
}

/** Whether a cube that a CTE joins on the way to its keys can match several rows for one row of the CTE's own cube. */
function repeatsInside({ cube, intermediateJoins = [] }: CTEPreAggregate, cubes: Map<string, Cube>): boolean {
  return intermediateJoins.some(({ joinDef }, i) => {
    const next = intermediateJoins[i + 1]?.cube ?? cube.cube
    const isDeclaredOnNext = resolveCubeReference(joinDef.targetCube, cubes)?.name !== next.name
    return joinDef.relationship === 'belongsToMany' || joinDef.relationship === (isDeclaredOnNext ? 'hasMany' : 'belongsTo')
  })
}

/** Whether the plan of a query with measures of several cubes has the same CTE for one of them, over the same cubes, as the plan of its group. */
function hasSameSubtotal({ cube, intermediateJoins = [] }: CTEPreAggregate, whole: JoinedQuery): boolean {
  const joinsInside = joinedCtes(whole).ctes.get(cube.name)?.intermediateJoins ?? []
  return whole.measures.some(({ name }) => name.split('.')[0] !== cube.name) &&
    joinsInside.map(join => join.cube.name).join() === intermediateJoins.map(join => join.cube.name).join()
}

/** The columns a CTE selects, with their names. */
function columnsOf({ cube, joinKeys, downstreamJoinKeys = [], measures }: CTEPreAggregate, plan: JoinedQuery): Array<[string, unknown]> {
  const dimensions = Object.entries(cube.cube.dimensions ?? {})
  const selected = [...plan.dimensions, ...plan.timeDimensions.filter(({ granularity }) => !granularity)]
    .filter(dimension => dimension.cube.name === cube.name).map(({ localName }) => localName)
  return [
    ...joinKeys.map((key): [string, unknown] => [key.targetColumn, key.targetColumnObj]),
    ...downstreamJoinKeys.flatMap(downstream => downstream.joinKeys.map((key): [string, unknown] => [key.sourceColumn, key.sourceColumnObj])),
    ...dimensions.filter(([name, { sql }]) => selected.includes(name) || joinKeys.some(key => key.targetColumnObj === sql))
      .map(([name, { sql }]): [string, unknown] => [name, sql]),
    ...measures.map((member): [string, unknown] => [member.split('.')[1], member])
  ]
}

/** Whether a subtotal would give two columns one name, so that a join or the outer query reads the wrong one. Some databases compare names without case. */
function hasColumnConflict(columns: Array<[string, unknown]>): boolean {
  const byName = new Map(columns.map(([name, column]) => [name.toLowerCase(), column]))
  return columns.some(([name, column]) => byName.get(name.toLowerCase()) !== column)
}

/**
 * A planned join as the SQL applies it. A CTE joins the cube that owns its keys,
 * and a cube reached through a CTE joins that CTE, instead of the planned source.
 */
function appliedJoin(join: JoinRef, ctes: Map<string, CTEPreAggregate>, cubes: Map<string, Cube>): JoinRef {
  const through = cteToward(join, ctes)
  if (!through) return { ...join, ...ctes.get(join.target.name)?.joinedFrom }
  const joinDef = Object.values(through.cube.cube.joins ?? {})
    .filter(({ targetCube }) => resolveCubeReference(targetCube, cubes)?.name === join.target.name).pop() ?? join.joinDef
  return { ...join, sourceCubeName: through.cube.name, relationship: joinDef.relationship, joinDef }
}

/** Every join of a plan as the SQL applies it, with the planned joins for a CTE that joins other cubes on the way to its keys. */
function appliedJoins(plan: JoinedQuery, cubes: Map<string, Cube>): JoinRef[] {
  const { ctes, absorbed } = joinedCtes(plan)
  return joinedSource(plan).joins.map(join => {
    if (ctes.get(join.target.name)?.intermediateJoins?.length) return join
    // The outer query doesn't join a cube that only a CTE reads, so it can't drop a row that lacks it.
    return absorbed.has(join.target.name) && !ctes.has(join.target.name) ? { ...join, joinType: 'left' } : appliedJoin(join, ctes, cubes)
  })
}

/** The planner can follow either declaration of an inner join on the same keys. */
function explicitlyRequired(join: JoinRef, from: string, source: SimpleSource, cubes: Map<string, Cube>): boolean {
  if (join.joinDef.sqlJoinType === 'inner') return true
  if (join.joinType !== 'inner') return false
  const target = resolveCubeReference(join.joinDef.targetCube, cubes)?.name
  const reverse = target === join.target.name ? join.target : source.joins.find(other => other.target.name === from)?.target ?? source.primaryCube
  const origin = target === join.target.name ? from : join.target.name
  return Object.values(reverse.cube.joins ?? {}).some(other => other.sqlJoinType === 'inner' &&
    resolveCubeReference(other.targetCube, cubes)?.name === origin && matchesSameKeys(join.joinDef, other))
}

/** Both directions of every join the SQL applies. */
function joinSteps(
  source: SimpleSource,
  ctes: Map<string, CTEPreAggregate>,
  absorbed: Set<string>,
  cubes: Map<string, Cube>
): Step[] {
  const joins = source.joins.filter(({ target }) => !absorbed.has(target.name) || ctes.has(target.name)).map(join => appliedJoin(join, ctes, cubes))
  // An inner join also drops the rows without the cube that it joins from.
  const needed = new Set<string>()
  for (const { target, joinType, sourceCubeName = source.primaryCube.name } of [...joins].reverse()) {
    if (joinType === 'inner' || joinType === 'right') needed.add(target.name)
    if (needed.has(target.name)) needed.add(sourceCubeName)
  }
  return joins.flatMap(join => {
    const to = join.target.name
    const cte = ctes.get(to)
    const { sourceCubeName: from = source.primaryCube.name, relationship } = join
    const explicit = explicitlyRequired(join, from, source, cubes)
    return [
      {
        from, to, explicit, required: needed.has(to),
        repeats: relationship === 'belongsToMany' || (cte ? splitsByOtherKeys(cte) : relationship === 'hasMany')
      },
      {
        from: to, to: from, explicit, required: join.joinType === 'inner' || join.joinType === 'left',
        repeats: relationship === 'belongsTo' || relationship === 'belongsToMany'
      }
    ]
  })
}

/** The columns a query groups by as they are stored. */
function groupedColumns({ dimensions, timeDimensions }: JoinedQuery): Set<unknown> {
  return new Set([...dimensions, ...timeDimensions.filter(({ granularity }) => !granularity)]
    .map(({ cube, localName }) => cube.cube.dimensions?.[localName]?.sql))
}

/** Cubes that have one row, or one subtotal, in each output group. */
function fixedCubes(
  source: SimpleSource,
  ctes: Map<string, CTEPreAggregate>,
  steps: Step[],
  grouped: Set<unknown>
): Set<string> {
  const fixed = new Set<string>()
  // Several rows that the tenant can't see can match through a junction table, all in the group without a key.
  const canMatchHiddenRows = (name: string) => steps.some(({ from, to, repeats, required }) => to === name && repeats && !required &&
    steps.some(back => back.from === name && back.to === from && back.repeats))
  for (const { name, cube } of [source.primaryCube, ...source.joins.map(join => join.target)]) {
    const primaryKey = primaryKeyOf(cube)
    if (primaryKey.length > 0 && primaryKey.every(({ sql }) => grouped.has(sql)) && !canMatchHiddenRows(name)) fixed.add(name)
  }
  const hasGroupedKey = (key: { sourceColumnObj?: AnyColumn; targetColumnObj?: AnyColumn }) =>
    grouped.has(key.sourceColumnObj) || grouped.has(key.targetColumnObj)
  for (const [name, cte] of ctes) {
    if (cte.joinKeys.length > 0 && cte.joinKeys.every(hasGroupedKey) && !splitsByOtherKeys(cte)) fixed.add(name)
  }
  // Rows that lack a fixed cube are all in one group, the one without its key.
  const always = steps.filter(step => !step.repeats && steps.some(({ from, to, required }) => required && from === step.to && to === step.from))
  for (let size = -1; size !== fixed.size;) {
    size = fixed.size
    for (const step of always) if (fixed.has(step.from)) fixed.add(step.to)
  }
  return fixed
}

/** Whether the outer query reads this hasMany subtotal with MAX because it groups by the join keys. */
function groupsByJoinKeys(cte: CTEPreAggregate, grouped: Set<unknown>, plan: JoinedQuery): boolean {
  return !cte.downstreamJoinKeys?.length && !cte.intermediateJoins?.length &&
    ![...plan.dimensions, ...plan.timeDimensions].some(({ cube }) => cube.name === cte.cube.name) &&
    cte.joinKeys.every(key => grouped.has(key.sourceColumnObj))
}
