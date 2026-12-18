import { and, sql, type SQL } from 'drizzle-orm'

import { aliasedRelationNames, relationName, resolveCubeBase } from '../../cube-utils.js'
import { coalesceEmptyCount, windowFilterRefusal } from '../../builders/measure-builder.js'
import { isFilterOnlyTimeDimension } from '../../execution/query-normalizer.js'
import { isPostAggregationWindow, measureDependencies, measureForFilter, measuresInFilters } from '../../measure-classification.js'
import { CalculatedMeasureResolver } from '../../resolvers/calculated-measure-resolver.js'
import type { Cube, Filter, Measure, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../../types/index.js'
import type { PhysicalBuildDependencies, SelectionMap } from './shared.js'
import { applyPostAggregationWindows } from './window-processor.js'

/** SQLite CTEs also shadow tables accessed under an alias. Reserve both names. */
export function totalsNames(plans: PhysicalQueryPlan[], cubes: Map<string, Cube>, context: QueryContext) {
  const tables = [...cubes.values()].flatMap(cube => {
    const { from, joins } = resolveCubeBase(cube, context)
    return [from, ...(joins ?? []).map(join => join.table)]
  })
  const taken = new Set<string>()
  for (const plan of plans) {
    for (const { junctionTable } of plan.joinCubes) if (junctionTable) tables.push(junctionTable.table)
    for (const cte of plan.preAggregationCTEs ?? []) taken.add(cte.cteAlias.toLowerCase())
  }
  for (const table of tables) {
    const name = relationName(table)
    const original = aliasedRelationNames(table, true)?.originalName
    if (name) taken.add(name.toLowerCase())
    if (original) taken.add(original.toLowerCase())
  }
  return (name: string) => {
    while (taken.has(name.toLowerCase())) name += '_'
    taken.add(name.toLowerCase())
    return name
  }
}

type MergeStrategy = NonNullable<PhysicalQueryPlan['multiFactMerge']>['mergeStrategy']

/** A CTE with one row per group: the group's keys and the totals of some measures. */
export interface TotalsGroup {
  alias: string
  /** Each total's member and its column in the CTE */
  totals: Map<string, string>
  /** Its totals only serve a filter, so a group that nothing else has is left out */
  onlyFilters?: boolean
}

const column = (alias: string, name: string) => sql`${sql.identifier(alias)}.${sql.identifier(name)}`

/** The members that a query groups by. */
export function groupKeys(query: SemanticQuery): string[] {
  return [...new Set([
    ...query.dimensions ?? [],
    ...(query.timeDimensions ?? []).filter(td => !isFilterOnlyTimeDimension(td)).map(td => td.dimension)
  ])]
}

/**
 * The totals that a query needs: its measures, those it filters by and all that these
 * read, without calculated and window measures, which run over totals.
 */
export function neededTotals(query: SemanticQuery, cubes: Map<string, Cube>): string[] {
  return [...measureDependencies(cubes, [...query.measures ?? [], ...measuresInFilters(query.filters, cubes)])].filter(member => {
    const measure = measureOf(member, cubes)
    return !measure || (measure.type !== 'calculated' && !isPostAggregationWindow(measure))
  })
}

export function measureOf(member: string, cubes: Map<string, Cube>): Measure | undefined {
  const [cubeName, field] = member.split('.')
  return cubes.get(cubeName)?.measures?.[field]
}

function isMeasureFilter(filter: Extract<Filter, { member: string }>, cubes: Map<string, Cube>): boolean {
  const [cubeName, field] = filter.member.split('.')
  return Boolean(measureForFilter(cubes.get(cubeName), field))
}

/**
 * Finishes a query whose totals are worked out in several CTEs: brings each group's
 * totals together and applies formulas, filters on measures, windows, order and limit
 * to the merged totals.
 *
 * @param ctes - The CTEs that give the totals, in order
 * @param keyColumns - Each key's column in every totals CTE
 * @param keysAlias - A CTE that has every group, when the totals may lack some
 * @param mergeStrategy - Which fact groups must supply a row for a key to appear
 */
export function selectMergedTotals(
  { ctes, groups, keyColumns, keysAlias, reserve, mergeStrategy }: {
    reserve: ReturnType<typeof totalsNames>
    mergeStrategy?: MergeStrategy
    ctes: any[]
    groups: TotalsGroup[]
    keyColumns: Map<string, string>
    keysAlias?: string
  },
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  deps: PhysicalBuildDependencies,
  cubes: Map<string, Cube>
): any {
  const alias = reserve('merged')
  const filteredSums = new Set(mergeStrategy
    ? measuresInFilters(query.filters, cubes).filter(member => measureOf(member, cubes)?.type === 'sum')
    : [])
  const { rows, totals, columns, presence } = mergeGroups(
    context, deps, alias, reserve('merged_rows'), groups, keyColumns, filteredSums, keysAlias, mergeStrategy
  )
  const merged = (member: string) => column(alias, columns.get(member)!)
  // A sparse merged report shows 0 for a group without a sum or an average. A
  // filtered sum must keep its original value, including NULL when all inputs
  // were unknown.
  const shownAsZero = (member: string, measure: Measure) =>
    measure.type === 'avg' || (Boolean(mergeStrategy) && measure.type === 'sum' && !filteredSums.has(member))
  // A window ranks the totals themselves, as a query without the merge would: empty
  // for a group without records. The merged average is already 0 for a group whose
  // records have no values, as it is without the merge. The query's order ranks a
  // sum the same way, so an empty one sorts as the smallest value and not as the 0
  // it shows, and an average by the 0 it shows, as the order without the merge does.
  const total = (member: string, measure: Measure, rank?: 'window' | 'order') => {
    const merge = merged(member)
    const ranksEmpty = rank === 'window' || (rank === 'order' && measure.type !== 'avg')
    if (ranksEmpty && mergeStrategy && shownAsZero(member, measure)) return merge
    return shownAsZero(member, measure) ? sql`coalesce(${merge}, 0)` : coalesceEmptyCount(measure, merge)
  }

  const value = (member: string, rank?: 'window' | 'order'): SQL => {
    const measure = measureOf(member, cubes)!
    if (measure.type !== 'calculated') return total(member, measure, rank)
    // An empty count of 0 would fail in a formula that divides by it
    const dividesSafely = [...measureDependencies(cubes, [member])].every(part => {
      const formula = measureOf(part, cubes)?.calculatedSql
      return !formula || CalculatedMeasureResolver.dividesOnlyBySafeDivisors(formula)
    })
    const resolved = deps.queryBuilder.buildResolvedMeasures([member], cubes, context, (part, partMeasure) =>
      dividesSafely ? total(part, partMeasure, rank) : merged(part))
    return resolved.get(member)!()
  }

  const keys = groupKeys(query)
  const selections: SelectionMap = Object.fromEntries([
    ...keys.map(key => [key, sql`${merged(key)}`.as(key)]),
    ...(query.measures ?? []).filter(member => !isPostAggregationWindow(measureOf(member, cubes)))
      .map(member => [member, sql`${value(member)}`.as(member)])
  ])
  addWindows(selections, member => value(member, 'window'), queryPlan, query, context, cubes, deps)
  // Windows were not there for the order of columns
  const ordered: SelectionMap = Object.fromEntries([...keys, ...query.measures ?? []].map(member => [member, selections[member]]))

  let result = context.db.with(...ctes, rows, totals).select(ordered).from(sql`${sql.identifier(alias)}`)
  // A filter on a measure without a merged total was left to the CTEs
  const isMerged = (member: string) => neededTotals({ measures: [member] }, cubes).every(total => columns.has(total))
  const windowFilter = measuresInFilters(query.filters, cubes).find(member => isPostAggregationWindow(measureOf(member, cubes)))
  if (windowFilter) throw windowFilterRefusal(windowFilter)
  const conditions = (query.filters ?? []).map(filter => measureCondition(filter, cubes, isMerged, value, presence, deps)).filter(condition => condition !== undefined)
  if (conditions.length > 0) result = result.where(and(...conditions))
  const orderExpressions = new Map([
    ...keys.map(key => [key, merged(key)] as const),
    ...(query.measures ?? []).filter(member => !isPostAggregationWindow(measureOf(member, cubes))).map(member => [member, value(member, 'order')] as const)
  ])
  const orderBy = deps.queryBuilder.buildOrderBy(query, Object.keys(ordered), orderExpressions)
  // UNION ALL and the final grouping have no natural order. Use the
  // displayed dimensions for stable results when no sort was requested.
  if (!orderBy.length) orderBy.push(...keys.map(key => deps.databaseAdapter.buildSortKey({ field: merged(key), direction: 'asc' })))
  if (orderBy.length > 0) result = result.orderBy(...orderBy)
  return deps.queryBuilder.applyLimitAndOffset(result, query)
}

/** Adds the query's windows to the selections, computed over each measure's window input. */
function addWindows(
  selections: SelectionMap,
  windowInput: (member: string) => SQL,
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  cubes: Map<string, Cube>,
  deps: PhysicalBuildDependencies
): void {
  const isWindow = (member: string) => isPostAggregationWindow(measureOf(member, cubes))
  const inputs: SelectionMap = { ...selections }
  for (const member of query.measures ?? []) {
    if (!isWindow(member)) inputs[member] = windowInput(member)
  }
  applyPostAggregationWindows(inputs, queryPlan, query, context, cubes, deps, false)
  for (const member of (query.measures ?? []).filter(isWindow)) selections[member] = inputs[member]
}

/**
 * CTEs with one row per group and a column for every key and total.
 *
 * The rows of all groups go below each other and are grouped again, so groups meet by
 * the rules that made them: an empty key meets an empty key, which a join on equal keys
 * would not do. A join that never matches gives the other groups' empty columns their
 * types, which PostgreSQL asks for. Databend takes plain NULLs, and with that join it fails
 * ("CTE required columns not found") when no merged group can pass the query's filters.
 * Columns have names of their own, since members can differ by case only.
 */
function mergeGroups(
  context: QueryContext,
  { databaseAdapter }: Pick<PhysicalBuildDependencies, 'databaseAdapter'>,
  alias: string,
  rowsAlias: string,
  groups: TotalsGroup[],
  keyColumns: Map<string, string>,
  filteredSums: Set<string>,
  keysAlias?: string,
  strategy: MergeStrategy = 'fullJoin'
) {
  const members = groups.flatMap(group => [...group.totals].map(([member, name]) => ({ member, alias: group.alias, total: column(group.alias, name) })))
  const columns = new Map([
    ...[...keyColumns.keys()].map((key, i) => [key, `key_${i + 1}`] as const),
    ...members.map(({ member }, i) => [member, `total_${i + 1}`] as const)
  ])
  const named = (member: string) => sql.identifier(columns.get(member)!)
  // A group may have zero or NULL totals. Test for a row from the required
  // sources independently of the values of the measures.
  const trackSource = strategy !== 'fullJoin' || groups.some(group => group.onlyFilters)
  const untyped = databaseAdapter.getEngineType() === 'databend'
  // A sum filter, including notSet, needs a row from its own fact. An
  // unrelated fact can supply the same key with no row from this one.
  const presence = new Map<string, SQL>()
  const markers = !filteredSums.size ? [] : groups.flatMap((group, i) => {
    const sums = [...group.totals.keys()].filter(member => filteredSums.has(member))
    if (!sums.length) return []
    const name = `present_${i}`
    for (const member of sums) presence.set(member, sql`${column(alias, name)} = 1`)
    return [{ source: group.alias, marker: sql.identifier(name) }]
  })
  const rowsOf = (source: string, index: number): SQL => {
    const others = untyped ? [] : groups.filter(group => group.alias !== source).map(group => sql` left join ${sql.identifier(group.alias)} on 1 = 0`)
    const selected = [
      ...[...keyColumns].map(([key, name]) => sql`${column(source, name)} as ${named(key)}`),
      ...members.map(({ member, alias: own, total }) => sql`${untyped && own !== source ? sql`null` : total} as ${named(member)}`),
    ]
    for (const { source: owner, marker } of markers) {
      selected.push(sql`${source === owner ? sql`1` : sql`0`} as ${marker}`)
    }
    if (trackSource) {
      const shown = strategy === 'leftJoin' ? source === groups[0].alias : !groups.some(group => group.alias === source && group.onlyFilters)
      const marker = strategy === 'innerJoin' ? index : Number(shown)
      selected.push(sql`${sql.raw(String(marker))} as shown`)
    }
    return sql`select ${sql.join(selected, sql`, `)} from ${sql.identifier(source)}${sql.join(others)}`
  }
  const sources = [...new Set([...(keysAlias && keyColumns.size > 0 ? [keysAlias] : []), ...groups.map(group => group.alias)])]
  const keys = [...keyColumns.keys()].map(named)
  const selected = [...keys.map(key => sql`${key}`), ...members.map(({ member }) => sql`max(${named(member)}) as ${named(member)}`)]
  for (const { marker } of markers) selected.push(sql`max(${marker}) as ${marker}`)
  const groupBy = keys.length > 0 ? sql` group by ${sql.join(keys, sql`, `)}` : sql``
  const having = strategy === 'innerJoin' ? sql` having count(distinct shown) = ${groups.length}`
    : trackSource ? sql` having max(shown) = 1` : sql``
  return {
    columns, presence,
    rows: context.db.$with(rowsAlias).as(sql`${sql.join(sources.map(rowsOf), sql` union all `)}`),
    totals: context.db.$with(alias).as(sql`select ${sql.join(selected, sql`, `)} from ${sql.identifier(rowsAlias)}${groupBy}${having}`)
  }
}

/** A measure filter's condition on the merged totals. Dimension filters already applied to the records. */
function measureCondition(
  filter: Filter,
  cubes: Map<string, Cube>,
  isMerged: (member: string) => boolean,
  value: (member: string) => SQL,
  presence: Map<string, SQL>,
  deps: PhysicalBuildDependencies
): SQL | undefined {
  if ('member' in filter) {
    if (!isMeasureFilter(filter, cubes) || !isMerged(filter.member)) return undefined
    const test = deps.queryBuilder.buildFilterConditionPublic(
      value(filter.member), filter.operator, filter.values, measureOf(filter.member, cubes), filter.dateRange
    )
    return test ? and(presence.get(filter.member), test) : undefined
  }
  const parts = (list: Filter[] | undefined) => (list ?? []).map(each => measureCondition(each, cubes, isMerged, value, presence, deps)).filter(condition => condition !== undefined)
  if ('or' in filter && filter.or) {
    const conditions = parts(filter.or)
    return conditions.length > 0 ? sql`(${sql.join(conditions, sql` or `)})` : undefined
  }
  return 'and' in filter ? and(...parts(filter.and)) : undefined
}
