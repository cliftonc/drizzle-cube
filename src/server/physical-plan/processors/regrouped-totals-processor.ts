import { and, type AnyColumn, Column, eq, exists, getTableColumns, getTableName, is, isNull, max, min, Name, or, sql, SQL, StringChunk, sum, Table } from 'drizzle-orm'

import type { TimeJoin } from '../../builders/cte-builder.js'
import { requiresDateMatch } from '../../execution/query-normalizer.js'
import { getJoinedRowKey, getPrimaryKeyDimensions, getRecordKey, hasOwnComparison, ownsColumn, resolveCubeBase } from '../../cube-utils.js'
import { categorizeForPostAggregation, isPostAggregationWindow, measureForFilter, measuresInFilters, totalsOfOtherCubes } from '../../measure-classification.js'
import { getMemberReferences } from '../../template-substitution.js'
import { flattenFilters, getFilterKey } from '../../filter-cache.js'
import type { BaseQueryDefinition, Cube, Filter, FilterCondition, Measure, PhysicalQueryPlan, PreAggregationCTEInfo, QueryContext, SemanticQuery } from '../../types/index.js'
import { canPassWithoutRecord, resultWithoutRecord } from '../../logical-plan/existence-joins.js'
import { sqliteKeyCanMatchSeveralRows } from '../../logical-plan/sqlite-join-keys.js'
import { refusal } from '../../validation-diagnostic.js'
import { missingRow } from '../join-relation.js'
import { applyBaseJoins } from '../semi-join.js'
import { keepsOwnJoins } from '../visible-rows.js'
import { filterReadsOnly } from './joins-processor.js'
import { groupKeys, measureOf, neededTotals, selectMergedTotals, totalsNames, type TotalsGroup } from './merged-totals.js'
import { queryGroupsByColumn, shouldUseMaxForHasManyAtJoinKeyGrain } from './selection-processor.js'
import { getCubesFromPlan, hasRowPreservingJoin, type PhysicalBuildDependencies, type PreparedRows, type SelectionMap } from './shared.js'

const LINKED = '__linked'
const at = (from: string, column: string) => sql`${sql.identifier(from)}.${sql.identifier(column)}`

type BuiltTotals = TotalsGroup & { keysAlias: string; ctes: any[] }

/**
 * Totals for queries whose joins repeat a measured cube's records, or that group
 * coarser than a pre-aggregation's key when its values cannot be added up again.
 *
 * For each measured cube, the plan's own rows give the cube's records in each
 * group, each once. The cube's measures then run over those records with their
 * normal expressions, so every kind of measure is right. Calculated measures run
 * over the merged totals. The rows are the plan's, with its routes, visibility and
 * filters; only the measured cube's pre-aggregation keeps its records apart.
 *
 * @param prepareRows - Gives the rows of a plan before grouping
 * @returns The query, or null when the plan's own totals are right
 */
export function buildRegroupedTotalsQuery(
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  deps: PhysicalBuildDependencies,
  prepareRows: (plan: PhysicalQueryPlan) => PreparedRows
): any | null {
  const cubes = getCubesFromPlan(queryPlan)
  const measured = measuresToRegroup(queryPlan, query, cubes, context, deps.cteBuilder, prepareRows)
  if (!measured) return null
  // A custom comparison needs the intermediate cube's key to join its records directly.
  const unlinked = queryPlan.preAggregationCTEs?.find(cte => !cte.directLink)
  if (unlinked) throw missingRecordKey(unlinked.intermediateJoins?.at(-1)?.cube ?? unlinked.cube, unlinked.measures)

  const keyColumns = new Map(groupKeys(query).map((key, i) => [key, `key_${i + 1}`]))
  // Carry correlation keys through every GROUP BY, including the final
  // merge. Equal displayed values may describe different records.
  const correlations = new Map<string, AnyColumn>()
  for (const member of query.dimensions ?? []) {
    const [name, field] = member.split('.')
    const key = cubes.get(name)?.dimensions[field]?.correlatesOn
    if (!key) continue
    const hidden = `__correlation_${correlations.size}`
    correlations.set(hidden, key)
    keyColumns.set(hidden, `key_${keyColumns.size + 1}`)
  }
  if (correlations.size) {
    const prepare = prepareRows
    prepareRows = plan => {
      const rows = prepare(plan)
      for (const [name, key] of correlations) rows.selections[name] = key
      return rows
    }
  }
  const directPlan = linkDirectly(queryPlan)
  const linkedPlan = { ...directPlan, preAggregationCTEs: directPlan.preAggregationCTEs?.map(cte => ({
    ...cte, tests: buildTests(cte, query, context, deps), totals: buildTotalsToAddUp(cte, measured.get(cte.cube.name) ?? [], cubes, context, deps)
  })) }
  // The CTE builder already requires a match for a date range.
  const narrowed = new Set([...cubesFilteredApart(queryPlan, query)].filter(name => !requiresDateMatch(cubes.get(name)!, query)))
  const outside = new Set([...narrowed].filter(name => canPassWithoutRecord(cubes.get(name)!, query.filters ?? [], context)))
  const narrowedPlan = narrowed.size === 0 ? linkedPlan : {
    ...linkedPlan,
    joinCubes: linkedPlan.joinCubes.map(join => narrowed.has(join.cube.name) && !outside.has(join.cube.name)
      ? { ...join, joinType: join.joinType === 'full' ? 'right' as const : 'inner' as const }
      : join),
    preAggregationCTEs: linkedPlan.preAggregationCTEs?.map(cte => outside.has(cte.cube.name)
      ? { ...cte, cteAlias: `${cte.cteAlias}_tested`, filtersOutside: true, tests: buildTests(cte, query, context, deps, true) }
      : cte)
  }
  const readOnce = findCubeReadOnce(narrowedPlan, measured, cubes, query, context, deps.cteBuilder)
  const reserve = totalsNames([narrowedPlan], cubes, context)
  const added = buildAddedTotals(reserve, measured, cubes, readOnce, keyColumns, narrowedPlan, query, context, deps, prepareRows)
  const groups: BuiltTotals[] = [...added]
  for (const [cubeName, measures] of measured) {
    if (added.some(({ totals }) => totals.has(measures[0]))) continue
    const cubeGroups = buildCubeTotals(reserve, cubes.get(cubeName)!, measures, cubeName === readOnce?.name, keyColumns, narrowedPlan, query, context, deps, prepareRows)
    groups.push(...cubeGroups)
  }

  // Every group comes from the same filtered rows. Re-reading the
  // original left joins would restore keys that failed a required filter.
  const ctes = [...new Map(groups.flatMap(group => group.ctes).map(cte => [cte._.alias, cte])).values()]
  // Regrouping must preserve SUM over missing or all-null values. Turning
  // it into zero here would also change which groups pass a measure filter.
  return selectMergedTotals(
    { ctes, groups, keyColumns, reserve, keysAlias: groups[0].keysAlias },
    queryPlan, query, context, deps, cubes
  )
}

function missingRecordKey(cube: Cube, members: string[]) {
  return refusal({ key: 'server.errors.join.missingRecordKey', params: { cube: cube.name }, members })
}

/** The plan with each pre-aggregation joined to the cube next to it, without totals. */
function linkDirectly(queryPlan: PhysicalQueryPlan): PhysicalQueryPlan {
  return { ...queryPlan, preAggregationCTEs: queryPlan.preAggregationCTEs?.filter(cte => cte.directLink).map(cte => {
    const { joinKeys, intermediateJoins, downstreamJoinKeys } = cte.directLink!
    return { ...cte, measures: [], joinKeys, intermediateJoins, downstreamJoinKeys }
  }) }
}

/** The measures to total over each cube's distinct records. Undefined when the plan's own totals are right. */
function measuresToRegroup(
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  context: QueryContext,
  cteBuilder: PhysicalBuildDependencies['cteBuilder'],
  prepareRows: (plan: PhysicalQueryPlan) => PreparedRows
): Map<string, string[]> | undefined {
  const timeJoins = cteBuilder.findTimeJoins(queryPlan)
  const totalled = query.ungrouped ? [] : neededTotals(query, cubes)
  const { aggregateMeasures: aggregates } = categorizeForPostAggregation(totalled, cubes)
  if (cannotRegroup(aggregates, totalled, query, cubes)) {
    const split = timeJoins.find(join => join.canSplit && !groupsByTimeOrKey(join, query))
    if (split) throw refusal({ key: 'server.errors.unsafeTimeJoin', params: { member: `${split.source.cube.name}.${split.timeColumn}` } })
    if (aggregates.length && needsRegrouping(queryPlan, query, cubes, aggregates, context)) {
      // Report conflicting links by name before the more general window error.
      const rows = prepareRows(queryPlan)
      rows.selectRows(rows.selections)
      throw refusal({ key: 'server.errors.join.unsafeWindowTotals', params: {}, members: aggregates })
    }
    return undefined
  }
  // A pre-aggregation that another one joins on a time has a row for every time
  if (timeJoins.length === 0 && !needsRegrouping(queryPlan, query, cubes, totalled, context)) return undefined

  return measuresByCube(totalled)
}

/**
 * True when the totals cannot be worked out again over distinct records: none
 * of them is an aggregate, some are windows, or a filter reads a window. A
 * window runs over the plan's own groups.
 */
function cannotRegroup(aggregates: string[], totalled: string[], query: SemanticQuery, cubes: Map<string, Cube>): boolean {
  return !aggregates.length || aggregates.length !== totalled.length ||
    measuresInFilters(query.filters, cubes).some(member => isPostAggregationWindow(measureOf(member, cubes)))
}

/** The measures of each cube, in the order given. */
function measuresByCube(measures: string[]): Map<string, string[]> {
  const measured = new Map<string, string[]>()
  for (const member of measures) {
    const cubeName = member.split('.')[0]
    measured.set(cubeName, [...(measured.get(cubeName) ?? []), member])
  }
  return measured
}

/**
 * True when a cube keeps the joins in its own sql (see withOwnTableCubes), which can match a record several
 * times. Its list of visible rows, which withOwnTableCubes joins instead, cannot.
 */
function joinsOthers(cube: Cube, context: QueryContext): boolean {
  return keepsOwnJoins(resolveCubeBase(cube, context))
}

function changesWhenRepeated({ type }: Measure, preAggregated: boolean): boolean {
  const distinct = type === 'countDistinct' || type === 'countDistinctApprox'
  return type !== 'min' && type !== 'max' && !(distinct && !preAggregated)
}

/** Even a belongsTo comparison can match several records in the same group. */
function comparisonCanRepeat(
  { cube, link }: PhysicalQueryPlan['joinCubes'][number],
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  context: QueryContext
): boolean {
  if (!link || !hasOwnComparison(link.on)) return false
  const declared = getPrimaryKeyDimensions(cube).map(name => cube.dimensions[name].sql)
  const key = declared.length ? declared : Object.values(getRecordKey(cube, context) ?? {})
  return !key.length || !key.every(column => queryGroupsByColumn(column, query, cubes))
}

/**
 * True when the plan would add up values that cannot be added up, or add some twice.
 *
 * @param totalled - The measures that the query needs, without calculated ones
 */
function needsRegrouping(
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  totalled: string[],
  context: QueryContext
): boolean {
  if (crossesPreAggregation(queryPlan, query, cubes, totalled, context)) return true
  const ctes = queryPlan.preAggregationCTEs ?? []
  const grouped = [...query.dimensions ?? [], ...(query.timeDimensions ?? []).map(td => td.dimension)]
  const linksMany = (join: PhysicalQueryPlan['joinCubes'][number]) => join.relationship === 'hasMany' || join.relationship === 'belongsToMany'
  const extraKeys = (cte: PreAggregationCTEInfo) =>
    (cte.downstreamJoinKeys ?? []).some(({ joinKeys }) => joinKeys.some(key => !cte.joinKeys.some(own => own.targetColumnObj === key.sourceColumnObj)))
  const isKey = ({ cube, joinKeys }: PreAggregationCTEInfo, member: string) => query.dimensions?.includes(member) &&
    joinKeys.some(key => !key.compare && key.targetColumnObj === cube.dimensions[member.split('.')[1]]?.sql)
  const severalPerKey = (cte: PreAggregationCTEInfo) => extraKeys(cte) || grouped.some(member => member.startsWith(`${cte.cube.name}.`) && !isKey(cte, member))
  const groupsByKey = (cte: PreAggregationCTEInfo) => cte.joinKeys.length > 0 &&
    cte.joinKeys.every(key => !key.compare && [key.sourceColumnObj, key.targetColumnObj].some(column => column && queryGroupsByColumn(column, query, cubes)))
  // A custom comparison can put one record in several parents' subtotals.
  const overlaps = (cte: PreAggregationCTEInfo) => cte.intermediateJoins?.some(({ joinDef, joinedOutside }) =>
    hasOwnComparison(joinDef.on) && (!joinedOutside || !groupsByKey(cte)))
  const preAggregated = (cubeName: string) => ctes.some(cte => cte.cube.name === cubeName)
  const repeats = (cubeName: string) =>
    (cubeName !== queryPlan.primaryCube.name && !preAggregated(cubeName)) ||
    queryPlan.joinCubes.some(join => !preAggregated(join.cube.name) &&
      (linksMany(join) || comparisonCanRepeat(join, query, cubes, context) || joinsOthers(join.cube, context))) ||
    ctes.some(cte => cte.cube.name === cubeName ? overlaps(cte) : severalPerKey(cte))
  // A pre-aggregation's row can meet several of the first cube's records in a group. The plan then
  // reads it once, which is right only when the group has no other row of it.
  const repeatedParent = ctes.length > 0 && joinsOthers(queryPlan.primaryCube, context)
  const meetsSeveral = (cte: PreAggregationCTEInfo) => repeatedParent || cte.cteReason === 'fanOutPrevention' || cte.directLink?.shared || cte.joinKeys.some(key => key.compare)
  // It can also meet several records of a cube that the pre-aggregation joins inside
  const repeatsInside = (cte: PreAggregationCTEInfo) => Boolean(cte.directLink?.shared) && (cte.intermediateJoins ?? []).some(({ joinedOutside }) => !joinedOutside)
  // Formulas and filters on totals add up the rows even then
  const addsUpRows = (cte: PreAggregationCTEInfo) => cte.measures.some(member => measureOf(member, cubes)?.type === 'calculated') ||
    measuresInFilters(query.filters, cubes).some(member => member.startsWith(`${cte.cube.name}.`))
  const readOnce = (cte: PreAggregationCTEInfo) => !repeatsInside(cte) && !addsUpRows(cte) && (cte.cteReason === 'fanOutPrevention'
    ? groupsByKey(cte) && !extraKeys(cte)
    : shouldUseMaxForHasManyAtJoinKeyGrain(cte, query, cubes))

  // A cube that joins inside a pre-aggregation only is there with the records that it links. Other totals need all of them.
  const missesAbsorbed = (cte: PreAggregationCTEInfo) => (cte.intermediateJoins ?? []).some(({ joinedOutside }) => !joinedOutside) &&
    totalled.some(member => !member.startsWith(`${cte.cube.name}.`))

  return totalled.some(member => {
    const name = member.split('.')[0]
    return changesWhenRepeated(measureOf(member, cubes)!, preAggregated(name)) && repeats(name)
  }) ||
    ctes.some(cte => cte.directLink?.required || missesAbsorbed(cte)) ||
    ctes.some(cte => meetsSeveral(cte) ? !readOnce(cte) : (!groupsByKey(cte) || extraKeys(cte)) && !cte.measures.every(member => addsUp(member, cubes)))
}

/**
 * True when a total needs what a pre-aggregation keeps apart: the filters of a
 * cube that run inside its pre-aggregation only (see cubesFilteredApart), the
 * totals of other cubes in a formula, or a pre-aggregated cube in an `or` group
 * over several cubes.
 */
function crossesPreAggregation(
  queryPlan: PhysicalQueryPlan, query: SemanticQuery, cubes: Map<string, Cube>, totalled: string[], context: QueryContext
): boolean {
  const narrowed = [...cubesFilteredApart(queryPlan, query)]
  if (narrowed.some(cubeName => filtersRowsWithoutRecord(cubes.get(cubeName)!, query, context) ||
    totalled.some(member => member.split('.')[0] !== cubeName))) return true
  const ctes = queryPlan.preAggregationCTEs ?? []
  if (ctes.length > 0 && totalsOfOtherCubes(query, cubes).length > 0) return true
  return filtersAcrossCubes(query).some(filter => ctes.some(cte => cte.cube.name === filter.member.split('.')[0]))
}

/** True when a total over several groups follows from the value of each, for records that are in one group only. */
function addsUp(member: string, cubes: Map<string, Cube>): boolean {
  const cube = cubes.get(member.split('.')[0])
  const measure = cube?.measures?.[member.split('.')[1]]
  if (!cube || !measure) return false
  if (['count', 'sum', 'min', 'max'].includes(measure.type)) return true
  // Even a primary key can occur in two subtotals when a filter splits its detail rows.
  // A formula is worked out again from its parts, but a formula inside it is not.
  return measure.type === 'calculated' && getMemberReferences(measure.calculatedSql ?? '', cube.name)
    .every(part => cubes.get(part.split('.')[0])?.measures?.[part.split('.')[1]]?.type !== 'calculated' && addsUp(part, cubes))
}

/** True when a group has one time of the join, so that the pre-aggregation's rows are not added up over times. */
function groupsByTimeOrKey({ source, timeColumn, key }: TimeJoin, query: SemanticQuery): boolean {
  const grouped = (name: string) => Boolean(query.dimensions?.includes(`${source.cube.name}.${name}`))
  const exactDay = key.sourceColumnObj?.getSQLType().toLowerCase() === 'date' &&
    query.timeDimensions?.some(td => td.dimension === `${source.cube.name}.${timeColumn}` && td.granularity === 'day')
  const keys = getPrimaryKeyDimensions(source.cube)
  return exactDay || grouped(timeColumn) || (keys.length > 0 && keys.every(grouped))
}

/**
 * Totals that add up, of the pre-aggregated cubes and the one that the plan's rows have once, from a single reading of the plan's rows.
 * Grouped by the pre-aggregations' rows as well, those rows give each total once for every group.
 */
function buildAddedTotals(
  reserve: ReturnType<typeof totalsNames>,
  measured: Map<string, string[]>,
  cubes: Map<string, Cube>,
  readOnce: Cube | undefined,
  keyColumns: Map<string, string>,
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  deps: PhysicalBuildDependencies,
  prepareRows: (plan: PhysicalQueryPlan) => PreparedRows
): BuiltTotals[] {
  const added = queryPlan.preAggregationCTEs?.filter(cte => cte.totals) ?? []
  if (added.length === 0) return []
  const alias = reserve('linked_rows')
  const keys = [...keyColumns.values()]
  const rows = prepareRows(queryPlan)
  const links: Record<string, SQL> = {}
  const selected: SelectionMap = {}
  const addUp = (member: string, total: SQL) => ({ min, max }[measureOf(member, cubes)!.type as string] ?? sum)(total)
  const select = (cubeName: string, value: (member: string, i: number) => SQL) => new Map(measured.get(cubeName)!.map((member, i) => {
    const column = `total_${Object.keys(selected).length + 1}`
    selected[column] = sql`${value(member, i)}`.as(column)
    return [member, column]
  }))

  const parts = added.map(cte => {
    const { selections } = deps.cteBuilder.readRecords(cte, query, context, queryPlan, rows.cteState.preBuiltFilterMap)
    const columns = linksOf(cte, selections).map(({ field }) => {
      const column = `link_${Object.keys(links).length + 1}`
      links[column] = at(cte.cteAlias, field)
      return column
    })
    // The same for every joined row with these links
    return { cube: cte.cube, columns, totals: select(cte.cube.name, (_, i) => max(at(cte.cteAlias, cte.totals![i].name))) }
  })
  if (readOnce && measured.get(readOnce.name)!.every(member => addsUp(member, cubes))) {
    const expressions = deps.queryBuilder.buildResolvedMeasures(measured.get(readOnce.name)!, new Map([[readOnce.name, readOnce]]), context)
    parts.push({ cube: readOnce, columns: [], totals: select(readOnce.name, member => expressions.get(member)!()) })
  }

  const ctes = selectGroups(alias, rows, keyColumns, links, context, selected)
  const keysOf = (from: string): SelectionMap => Object.fromEntries(keys.map(column => [column, sql`${at(from, column)}`.as(column)]))
  const grouped = (records: any, by: SQL[]) => by.length > 0 ? records.groupBy(...by) : records
  const totalsFrom = (name: string, from: string, totals: Map<string, string>) => context.db.$with(name).as(grouped(
    context.db.select({ ...keysOf(from), ...Object.fromEntries([...totals].map(([member, column]) => [column, sql`${addUp(member, at(from, column))}`.as(column)])) })
      .from(sql`${sql.identifier(from)}`), keys.map(column => at(from, column))))

  // With one pre-aggregated cube, every row has its own links
  if (added.length === 1) {
    const totals = new Map(parts.flatMap(part => [...part.totals]))
    const name = reserve('added_up')
    return [{ alias: name, totals, keysAlias: name, ctes: [...ctes, totalsFrom(name, alias, totals)] }]
  }
  // Each of these has all groups, also those without a record
  const aliases = parts.map(({ cube }) => reserve(`${cube.name.toLowerCase()}_totals`))
  const keysAlias = aliases[0]
  return parts.map(({ cube, columns, totals }, index) => {
    const target = aliases[index]
    if (columns.length === 0) return { alias: target, totals, keysAlias, ctes: [...ctes, totalsFrom(target, alias, totals)] }
    const distinct = { ...keysOf(alias), ...Object.fromEntries(columns.map(column => [column, sql`${at(alias, column)}`.as(column)])) }
    const linksAlias = reserve(`${cube.name.toLowerCase()}_links`)
    const linked = context.db.$with(linksAlias).as(grouped(
      context.db.select({ ...distinct, ...Object.fromEntries([...totals.values()].map(column => [column, sql`${max(at(alias, column))}`.as(column)])) })
        .from(sql`${sql.identifier(alias)}`), [...keys, ...columns].map(column => at(alias, column))))
    return { alias: target, totals, keysAlias, ctes: [...ctes, linked, totalsFrom(target, linksAlias, totals)] }
  })
}

/** The columns that tell a pre-aggregation's rows apart. One can be there under several names, and comparing it twice misleads the database about the number of rows. */
function linksOf(cte: PreAggregationCTEInfo, selections: Record<string, SQL.Aliased>) {
  return Object.entries(selections).filter(([, { sql: value }], i, all) =>
    !onlyColumn(value) || all.findIndex(([, other]) => onlyColumn(other.sql) === onlyColumn(value)) === i
  ).map(([field, { sql: value }]) => ({
    field, value, alwaysSet: field === LINKED || cte.joinKeys.some(key => key.targetColumn === field && !key.compare)
  }))
}

function buildCubeTotals(
  reserve: ReturnType<typeof totalsNames>,
  cube: Cube,
  measures: string[],
  readOnce: boolean,
  keyColumns: Map<string, string>,
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  deps: PhysicalBuildDependencies,
  prepareRows: (plan: PhysicalQueryPlan) => PreparedRows
): BuiltTotals[] {
  const name = cube.name.toLowerCase()
  const alias = reserve(`${name}_totals`)
  const linksAlias = reserve(`${name}_links`)
  const keysAlias = reserve(`${name}_keys`)
  const expressions = deps.queryBuilder.buildResolvedMeasures(measures, new Map([[cube.name, cube]]), context)
  const totals = new Map(measures.map((member, i) => [member, `total_${i + 1}`]))
  const selectedTotals: SelectionMap = Object.fromEntries([...totals].map(([member, total]) => [total, sql`${expressions.get(member)!()}`.as(total)]))
  const rows = prepareRows(queryPlan)
  const pre = queryPlan.preAggregationCTEs?.find(cte => cte.cube.name === cube.name)
  const key = readOnce ? undefined : getRecordKey(cube, context)
  if (readOnce || toleratesRepeats(cube, measures, key, pre, queryPlan)) {
    return [{ alias, totals, keysAlias: alias, ctes: selectGroups(alias, rows, keyColumns, {}, context, selectedTotals) }]
  }

  const keys = [...keyColumns.values()]
  const keysOf = (from: string): SelectionMap => Object.fromEntries(keys.map(column => [column, sql`${at(from, column)}`.as(column)]))
  /** Joins records to the groups and links of `from`. An empty value is the same as another one if something else is never empty. */
  const join = (records: any, from: string, links: RecordLink[], relation = sql`${sql.identifier(from)}`) =>
    records.innerJoin(relation, and(...links.map(({ column, value, alwaysSet }) => {
      const same = eq(value as SQL, at(from, column))
      return alwaysSet ? same : or(same, and(isNull(value), isNull(at(from, column))))
    })))
  const totalsOf = (records: any, from: string, target = alias) => context.db.$with(target).as(keys.length > 0 ? records.groupBy(...keys.map(column => at(from, column))) : records)

  const { source, base, recordLinks } = cubeRecords(cube, measures, key, pre, queryPlan, context)
  /** The keys CTE can stand in for a junction the measure reads but the cube does not join. */
  const totalRecords = (group: Omit<BuiltTotals, 'ctes'>, link?: Table) => {
    const from = link ? getTableName(link) : group.keysAlias
    const relation = link ? sql`${sql.identifier(group.keysAlias)} as ${sql.identifier(from)}` : undefined
    const fields = Object.fromEntries([...group.totals.values()].map(field => [field, selectedTotals[field]]))
    const records = applyBaseJoins(context.db.select({ ...keysOf(from), ...fields }).from(base.from), base)
    return totalsOf(join(base.where ? records.where(base.where) : records, from, recordLinks, relation), from, group.alias)
  }

  if (!pre) {
    const { filterLink, byLink } = totalsByLink(source, base, queryPlan, totals, selectedTotals)
    return [...byLink].map(([link, members], i) => {
      const suffix = i === 0 ? '' : `_${i + 1}`
      const group = {
        alias: suffix ? reserve(alias + suffix) : alias,
        keysAlias: suffix ? reserve(keysAlias + suffix) : keysAlias,
        totals: members
      }
      const table = link ?? filterLink
      const linkColumns = table ? Object.values(getTableColumns(table)) : []
      const filterOnly = filterLink && !link
      const joined = filterOnly ? reserve(`${group.keysAlias}_with_links`) : group.keysAlias
      const ctes = selectGroups(joined, rows, keyColumns, Object.fromEntries([
        ...recordLinks.map(({ column, value }) => [column, sql`${value}`]), ...linkColumns.map(column => [column.name, sql`${column}`])
      ]), context)
      if (filterOnly) {
        const fields = [...keys, ...recordLinks.map(({ column }) => column)]
        const match = oneMatchingLink(context, joined, group.keysAlias, fields, linkColumns)
        return { ...group, ctes: [...ctes, match, totalRecords(group, filterLink)] }
      }
      return { ...group, ctes: [...ctes, totalRecords(group, link)] }
    })
  }

  // Link each group to the rows of the cube's pre-aggregation first. A record is in one of those rows,
  // so this pairs it with a group once, and no more often than that along the way.
  const { selections, select } = deps.cteBuilder.readRecords(pre, query, context, queryPlan, rows.cteState.preBuiltFilterMap)
  const links = linksOf(pre, selections).map((link, i) => ({ ...link, column: `link_${i + 1}` }))
  const ctes = selectGroups(linksAlias, rows, keyColumns, Object.fromEntries(links.map(({ field, column }) => [column, at(pre.cteAlias, field)])), context)
  if (!pre.intermediateJoins?.length) {
    return [{ alias, totals, keysAlias: linksAlias, ctes: [...ctes, totalsOf(join(select({ ...keysOf(linksAlias), ...selectedTotals }), linksAlias, links), linksAlias)] }]
  }

  // With another cube joined inside, a record can be in several rows
  const selected = { ...keysOf(linksAlias), ...Object.fromEntries(recordLinks.map(({ column, value }) => [column, sql`${value}`.as(column)])) }
  const records = join(select(selected), linksAlias, links).groupBy(...Object.keys(selected).map((_, i) => sql`${i + 1}`.inlineParams()))
  return [{ alias, totals, keysAlias: linksAlias, ctes: [...ctes, context.db.$with(keysAlias).as(records), totalRecords({ alias, totals, keysAlias })] }]
}

type RecordLink = { column: string; value: AnyColumn | SQL; alwaysSet: boolean }

/**
 * Another cube can need regrouping while a primary MIN or distinct count
 * already gives the right answer over the original joined rows.
 */
function toleratesRepeats(
  cube: Cube,
  measures: string[],
  key: ReturnType<typeof getRecordKey>,
  pre: PreAggregationCTEInfo | undefined,
  queryPlan: PhysicalQueryPlan
): boolean {
  return !key && !pre && cube === queryPlan.primaryCube && !hasRowPreservingJoin(queryPlan) &&
    measures.every(member => !changesWhenRepeated(cube.measures[member.split('.')[1]], false))
}

/**
 * The cube's own rows, its records without repeated links, and what tells the
 * records apart. Throws when nothing does and a plain join would read them.
 */
function cubeRecords(
  cube: Cube,
  measures: string[],
  key: ReturnType<typeof getRecordKey>,
  pre: PreAggregationCTEInfo | undefined,
  queryPlan: PhysicalQueryPlan,
  context: QueryContext
): { source: BaseQueryDefinition; base: BaseQueryDefinition; recordLinks: RecordLink[] } {
  const source = resolveCubeBase(cube, context)
  const base = pre || !key ? source : recordsWithoutRepeatedLinks(source, key, queryPlan, context)
  const recordLinks = linksOfRecords(key, base)
  // A direct pre-aggregation already puts each record in one subtotal. Otherwise
  // a plain join can count it once for every match, even alongside a distinct count.
  if (recordLinks.length === 0 && (!pre || pre.intermediateJoins?.length)) throw missingRecordKey(cube, measures)
  return { source, base, recordLinks }
}

/**
 * The cube's totals by the junction that each reads, and the junction that its
 * filter reads. A measure that reads the junction needs a row per link. A
 * measure of the same cube that reads only the record must still see that
 * record just once.
 */
function totalsByLink(
  source: BaseQueryDefinition,
  base: BaseQueryDefinition,
  queryPlan: PhysicalQueryPlan,
  totals: TotalsGroup['totals'],
  selectedTotals: SelectionMap
): { filterLink: Table | undefined; byLink: Map<Table | undefined, TotalsGroup['totals']> } {
  const own = [base.from, ...(base.joins ?? []).map(({ table }) => table)]
  const links = queryPlan.joinCubes.map(({ junctionTable }) => junctionTable?.table)
    .filter((table): table is Table => is(table, Table) && !own.includes(table))
  const filterLink = links.find(table => reads(source.where, table))
  const byLink = new Map<Table | undefined, TotalsGroup['totals']>()
  for (const [member, field] of totals) {
    const link = links.find(table => reads(selectedTotals[field].sql, table))
    const members = byLink.get(link) ?? new Map<string, string>()
    members.set(member, field)
    byLink.set(link, members)
  }
  return { filterLink, byLink }
}

/**
 * The joined rows already satisfy the cube's filter. Keep one witness per
 * group and source row so we can reapply the full filter on the second read
 * without counting the source again for each qualifying link. A correlated
 * EXISTS here would read the same materialized CTE twice on Databend.
 */
function oneMatchingLink(
  context: QueryContext,
  joined: string,
  keysAlias: string,
  fields: string[],
  linkColumns: AnyColumn[]
) {
  const columns = [...fields, ...linkColumns.map(column => column.name)]
  const project = (from: string) => Object.fromEntries(columns.map(field => [field, at(from, field).as(field)]))
  const partition = sql.join(fields.map(field => at(joined, field)), sql`, `)
  let rank = '__link_rank'
  while (columns.includes(rank)) rank += '_'
  const ranked = context.db.select({
    ...project(joined),
    [rank]: sql`row_number() over (partition by ${partition} order by ${at(joined, fields[0])})`.as(rank)
  }).from(sql`${sql.identifier(joined)}`).as('ranked_links')
  return context.db.$with(keysAlias).as(context.db.select(project('ranked_links'))
    .from(ranked).where(eq(at('ranked_links', rank), 1)))
}

/**
 * A cube can already join the junction in its own SQL. The group's keys come
 * from the full join, so a second read needs only the fact that a link exists.
 * Keep genuine detail rows (even two equal fees), but never repeat them for
 * each matching link. A measure that reads the link gets it from the keys CTE.
 */
function recordsWithoutRepeatedLinks(
  base: BaseQueryDefinition,
  key: NonNullable<ReturnType<typeof getRecordKey>>,
  plan: PhysicalQueryPlan,
  context: QueryContext
): BaseQueryDefinition {
  const own = base.joins
  if (!own?.length) return base
  const required: SQL[] = []
  const joins = own.filter(join => {
    if (mustKeepJoin(join, plan) || needsJoin(join, own, base, key)) return true
    if (join.type === 'inner') required.push(exists(context.db.select({ one: sql`1` }).from(join.table).where(join.on)))
    return false
  })
  return joins.length === own.length ? base : { ...base, joins, where: and(base.where, ...required) }
}

type OwnJoin = NonNullable<BaseQueryDefinition['joins']>[number]

/**
 * True when the cube keeps one of its own joins whatever reads it: a right or
 * full join, or a join to a table that is no junction of the plan.
 */
function mustKeepJoin(join: OwnJoin, plan: PhysicalQueryPlan): boolean {
  return join.type === 'right' || join.type === 'full' ||
    !plan.joinCubes.some(other => other.junctionTable?.table === join.table)
}

/**
 * True unless the cube's other joins, its filter and its record key are shown
 * to read only the cube's other tables (see filterReadsOnly).
 */
function needsJoin(
  join: OwnJoin,
  own: OwnJoin[],
  base: BaseQueryDefinition,
  key: NonNullable<ReturnType<typeof getRecordKey>>
): boolean {
  const rest = own.filter(other => other !== join)
  const tables = [base.from, ...rest.map(other => other.table)]
  // The keys query supplies the matching link for a filter, just as it does for a weighted measure.
  const filterTables = base.where && is(join.table, Table) && reads(base.where, join.table) ? [...tables, join.table] : tables
  return rest.some(other => !filterReadsOnly(other.on, tables)) ||
    Boolean(base.where && !filterReadsOnly(base.where, filterTables)) ||
    Object.values(key).some(value => !filterReadsOnly(sql`${value}`, tables))
}

/** What tells the cube's records apart, with the rows of each that its own joins give. Empty when nothing does. */
function linksOfRecords(key: ReturnType<typeof getRecordKey>, base: BaseQueryDefinition): RecordLink[] {
  if (!key) return []
  const joinTypes = base.joins?.map(({ type }) => type) ?? []
  // A right or full join also gives rows without a record
  const always = joinTypes.every(type => type !== 'right' && type !== 'full')
  const isSet = (value: unknown) => is(value, Column) && (value.notNull || value.primary)
  return [
    // A part of a composite key can be empty. Without its other parts there is no record.
    ...Object.entries(key).map(([column, value], _, { length }) => ({ column, value, alwaysSet: always && (length === 1 || isSet(value)) })),
    ...Object.entries(getJoinedRowKey(base)).map(([column, value]) => ({ column, value, alwaysSet: joinTypes.every(type => type === 'inner') && isSet(value) }))
  ]
}

/** True when an expression reads a table, also by its name in SQL text. */
function reads(value: unknown, table: Table): boolean {
  if (Array.isArray(value)) return value.some(item => reads(item, table))
  if (is(value, Column)) return ownsColumn(table, value.table)
  if (is(value, SQL)) return reads(value.queryChunks, table)
  const name = getTableName(table).toLowerCase()
  if (is(value, Name)) return value.value.toLowerCase() === name
  if (!is(value, StringChunk)) return false
  // Only a table qualifier names the link. A letter in SUM or a string literal does not.
  const text = value.value.join('').replace(/'(?:''|[^'])*'/g, ' ')
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp('(?:^|[^\\w$])(?:' + escaped + '|"' + escaped + '"|`' + escaped + '`|\\[' + escaped + '\\])\\s*\\.', 'i').test(text)
}

/** A CTE with one row for each group and link among the rows, or with totals of the rows, after the CTEs that it reads. */
function selectGroups(
  alias: string,
  rows: PreparedRows,
  keyColumns: Map<string, string>,
  links: Record<string, SQL>,
  context: QueryContext,
  totals: SelectionMap = {}
): any[] {
  const keys: SelectionMap = Object.fromEntries([
    ...[...keyColumns].map(([member, name]) => [name, sql`${unaliased(rows.selections[member])}`.as(name)]),
    ...Object.entries(links).map(([name, column]) => [name, column.as(name)])
  ])
  const positions = Object.keys(keys).map((_, index) => sql`${index + 1}`.inlineParams())
  const selected = rows.selectRows({ ...keys, ...totals }, [])
  return [...rows.cteState.ctes, context.db.$with(alias).as(positions.length > 0 ? selected.groupBy(...positions) : selected)]
}

/**
 * The measured cube whose records are in the plan's rows at most once each, if there is one. That is the
 * first cube, or the one cube that it has many records of, when nothing else repeats either.
 */
function findCubeReadOnce(
  queryPlan: PhysicalQueryPlan,
  measured: Map<string, string[]>,
  cubes: Map<string, Cube>,
  query: SemanticQuery,
  context: QueryContext,
  cteBuilder: PhysicalBuildDependencies['cteBuilder']
): Cube | undefined {
  const { primaryCube, joinCubes, preAggregationCTEs: ctes = [] } = queryPlan
  const joined = joinCubes.filter(({ cube }) => !ctes.some(cte => cte.cube.name === cube.name))
  const many = joined.filter(({ relationship }) => relationship === 'hasMany')
  const once = many.length === 0 ? primaryCube : many[0].cube
  // A cube's list of visible rows matches each record once (keepsOwnJoins)
  const repeats = (cube: Cube) => joinsOthers(cube, context)
  if (many.length > 1 || !measured.has(once.name) ||
      joinsRepeatRecords(queryPlan, joined, once, query, cubes, context, repeats)) return undefined
  if (many.length === 1 && !readsManyOnce(primaryCube, many[0], measured.get(once.name)!, cubes, repeats)) return undefined
  const isKey = (cte: PreAggregationCTEInfo, { sql: value }: SQL.Aliased) =>
    cte.joinKeys.some(key => !key.compare && key.targetColumnObj === onlyColumn(value))
  const oneRowEach = ctes.every(cte => cte.joinKeys.every(key => key.compare || !key.sourceColumnObj || !key.targetColumnObj || matchesOneValue(key.sourceColumnObj, key.targetColumnObj)) &&
    (linksByRecordKey(cte, context) || Object.values(cteBuilder.readRecords(cte, query, context, queryPlan).selections).every(column => isKey(cte, column))))
  return oneRowEach ? once : undefined
}

/**
 * True when the plan's joins can repeat a record or give rows without one: a
 * right or full join, a belongsToMany join, a comparison that can match several
 * records, or a cube other than `once` that joins other tables in its own SQL.
 */
function joinsRepeatRecords(
  queryPlan: PhysicalQueryPlan,
  joined: PhysicalQueryPlan['joinCubes'],
  once: Cube,
  query: SemanticQuery,
  cubes: Map<string, Cube>,
  context: QueryContext,
  joinsOthers: (cube: Cube) => boolean
): boolean {
  return hasRowPreservingJoin(queryPlan) ||
    queryPlan.joinCubes.some(({ relationship }) => relationship === 'belongsToMany') ||
    joined.some(join => comparisonCanRepeat(join, query, cubes, context)) ||
    joined.some(({ cube }) => cube !== once && joinsOthers(cube))
}

/**
 * True when the plan's rows have each record of the cube that the first cube
 * has many of once, and a row without a record adds nothing to its totals.
 */
function readsManyOnce(
  primaryCube: Cube,
  { link, joinType }: PhysicalQueryPlan['joinCubes'][number],
  measures: string[],
  cubes: Map<string, Cube>,
  joinsOthers: (cube: Cube) => boolean
): boolean {
  // Each of its records leads to one of the first cube's. A left join also gives rows without a record.
  return leadsToOneRecord(primaryCube, link, joinsOthers) &&
    (joinType === 'inner' || measures.every(member => skipsMissingRecords(measureOf(member, cubes)!)))
}

/**
 * True when each record at the other end of `link` leads to one of the first
 * cube's: the link goes from the first cube, compares columns that match one
 * value each and covers its whole primary key, and the first cube joins no
 * other table in its own SQL.
 */
function leadsToOneRecord(
  primaryCube: Cube,
  link: PhysicalQueryPlan['joinCubes'][number]['link'],
  joinsOthers: (cube: Cube) => boolean
): boolean {
  const key = getPrimaryKeyDimensions(primaryCube).map(name => primaryCube.dimensions[name].sql)
  return link?.from === primaryCube.name && key.length > 0 && !joinsOthers(primaryCube) && !hasOwnComparison(link.on) &&
    link.on.every(({ source, target }) => matchesOneValue(source, target)) &&
    key.every(column => link.on.some(({ source, target }) => source === column || target === column))
}

/** True when a joined row without a record of the measure's cube adds nothing to the total. */
function skipsMissingRecords({ type, sql: value, filters }: Measure): boolean {
  return ['count', 'countDistinct', 'sum', 'min', 'max'].includes(type) && !filters?.length && is(value, Column)
}

/** True when a pre-aggregation has one record for each value that it is joined on. */
function linksByRecordKey({ cube, joinKeys, intermediateJoins }: PreAggregationCTEInfo, context: QueryContext): boolean {
  const key = getPrimaryKeyDimensions(cube)
  return key.length > 0 && !intermediateJoins?.length && !resolveCubeBase(cube, context).joins?.length &&
    key.every(name => joinKeys.some(joinKey => !joinKey.compare && joinKey.targetColumnObj === cube.dimensions[name].sql))
}

/** False when a value of one column can equal several different values of the other, as 1 equals '1' and '01' in SQLite and MySQL. */
function matchesOneValue(source: AnyColumn, target: AnyColumn): boolean {
  const kind = ({ dataType }: AnyColumn) => dataType === 'bigint' ? 'number' : dataType
  return kind(source) === kind(target) && !sqliteKeyCanMatchSeveralRows(source, target, true)
}

/** The column that an expression consists of, if it has nothing else. */
function onlyColumn(value: unknown): Column | undefined {
  if (is(value, Column)) return value
  if (!is(value, SQL)) return undefined
  const parts = value.queryChunks.filter(chunk => !is(chunk, StringChunk) || chunk.value.join('') !== '')
  return parts.length === 1 ? onlyColumn(parts[0]) : undefined
}

/** The conditions in `or` groups that read several cubes. */
function filtersAcrossCubes(query: SemanticQuery): FilterCondition[] {
  const across = (filter: Filter): FilterCondition[] => {
    if ('and' in filter && filter.and) return filter.and.flatMap(across)
    const leaves = flattenFilters([filter])
    return new Set(leaves.map(({ member }) => member.split('.')[0])).size > 1 ? leaves : []
  }
  return (query.filters ?? []).flatMap(across)
}

/**
 * A plan that can apply `or` groups over several cubes without telling records apart: the
 * pre-aggregation has a row for every outcome of its conditions, and the totals of the rows that
 * pass are added up. That holds for one measured cube with measures that add up.
 */
export function withTestsToAddUp(queryPlan: PhysicalQueryPlan, query: SemanticQuery, context: QueryContext, deps: PhysicalBuildDependencies): PhysicalQueryPlan {
  if (filtersAcrossCubes(query).length === 0 || queryPlan.preAggregationCTEs?.length !== 1) return queryPlan
  const [cte] = queryPlan.preAggregationCTEs
  const cubes = getCubesFromPlan(queryPlan)
  const addsUpRows = cte.cteReason === 'hasMany' && neededTotals(query, cubes).every(member => member.startsWith(`${cte.cube.name}.`) && addsUp(member, cubes))
  return addsUpRows ? { ...queryPlan, preAggregationCTEs: [{ ...cte, tests: buildTests(cte, query, context, deps) }] } : queryPlan
}

/** See PreAggregationCTEInfo.totals. Undefined when some total does not add up, or when a record can be in several rows. */
function buildTotalsToAddUp(
  cte: PreAggregationCTEInfo,
  measures: string[],
  cubes: Map<string, Cube>,
  context: QueryContext,
  deps: PhysicalBuildDependencies
): PreAggregationCTEInfo['totals'] {
  if (measures.length === 0 || cte.intermediateJoins?.length || !measures.every(member => addsUp(member, cubes))) return undefined
  const expressions = deps.queryBuilder.buildResolvedMeasures(measures, new Map([[cte.cube.name, cte.cube]]), context)
  return measures.map((member, i) => ({ name: `__total__${i + 1}`, type: measureOf(member, cubes)!.type, value: expressions.get(member)!() }))
}

/** See PreAggregationCTEInfo.tests. */
function buildTests(
  { cube, joinKeys }: PreAggregationCTEInfo,
  query: SemanticQuery,
  context: QueryContext,
  deps: PhysicalBuildDependencies,
  ownFiltersToo = false
): PreAggregationCTEInfo['tests'] {
  const tested = ownFiltersToo ? flattenFilters(query.filters ?? []).filter(({ member }) => !measureForFilter(cube, member.split('.')[1])) : filtersAcrossCubes(query)
  const filters = new Map(tested.filter(({ member }) => member.startsWith(`${cube.name}.`)).map(filter => [getFilterKey(filter), filter]))
  // Without a key that is never empty, only this tells a linked row from a missing one
  const linked = joinKeys.every(key => key.compare) ? [{ filterKey: LINKED, name: LINKED, condition: sql`1 = 1`, whenMissing: false }] : []
  return [...linked, ...[...filters].flatMap(([filterKey, filter], i) => {
    const [condition] = deps.queryBuilder.buildWhereConditions(cube, { filters: [filter] }, context)
    if (!condition) return []
    const whenMissing = resultWithoutRecord(cube, filter, context) ??
      sql`exists (select 1 from ${missingRow(resolveCubeBase(cube, context))} where ${condition})`
    return [{ filterKey, name: `__test__${i + 1}`, condition, whenMissing }]
  })]
}

/**
 * The cubes whose own filters run inside their pre-aggregation only, because a left join
 * keeps the rows without a match. Other cubes' totals need those filters too.
 */
function cubesFilteredApart(queryPlan: PhysicalQueryPlan, query: SemanticQuery): Set<string> {
  return new Set(queryPlan.joinCubes
    .filter(({ cube, joinType }) => (joinType === 'left' || joinType === 'full') && filtersRecordsOf(cube, query) &&
      queryPlan.preAggregationCTEs?.some(cte => cte.cube.name === cube.name))
    .map(({ cube }) => cube.name))
}

/**
 * True when a joined row without a record of the cube passes its filters. A pre-aggregation of
 * the records that pass then gives a parent whose records all fail the same row as a parent
 * without records, and only the joined rows can tell them apart (see
 * PreAggregationCTEInfo.filtersOutside). The CTE builder already requires a match for a date
 * range, and keeps every parent when only the database can tell what such a row gives.
 */
function filtersRowsWithoutRecord(cube: Cube, query: SemanticQuery, context: QueryContext): boolean {
  return !requiresDateMatch(cube, query) && canPassWithoutRecord(cube, query.filters ?? [], context, false)
}

/** True when a filter on this cube alone leaves out some of its records. */
function filtersRecordsOf(cube: Cube, query: SemanticQuery): boolean {
  const onRecords = (filter: Filter): boolean => 'and' in filter && filter.and
    ? filter.and.some(onRecords)
    : flattenFilters([filter]).every(({ member }) => member.startsWith(`${cube.name}.`) && !measureForFilter(cube, member.slice(cube.name.length + 1)))
  return Boolean(query.filters?.some(onRecords) ||
    query.timeDimensions?.some(({ dimension, dateRange }) => Boolean(dateRange) && dimension.startsWith(`${cube.name}.`)))
}

function unaliased(selection: unknown): unknown {
  return is(selection, SQL.Aliased) ? selection.sql : selection
}
