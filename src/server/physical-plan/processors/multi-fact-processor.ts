import type { Cube, Filter, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../../types/index.js'
import { measureForFilter } from '../../measure-classification.js'
import { groupKeys, neededTotals, selectMergedTotals, totalsNames } from './merged-totals.js'
import { getCubesFromPlan, type PhysicalBuildDependencies } from './shared.js'

/**
 * Build a function for `build()` so each group CTE can be materialized through
 * the standard physical-plan builder without a class dependency.
 */
export type GroupQueryBuilder = (
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext
) => any

/**
 * Build a multi-fact-merge query: each fact's totals in a CTE of its own, by the
 * shared dimensions, then brought together. Returns null when the plan does not
 * qualify.
 *
 * By default a group is there when any fact has records in it. The shared cube can have totals
 * too, for a filter. A filter on a measure applies to
 * the merged totals, so a fact without the group cannot bring it back.
 *
 * A dimension with `correlatesOn` groups by its record's key too. Records can share
 * the visible value, so each fact returns that key and the merge matches on both.
 */
export function buildMultiFactMergeQuery(
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  deps: PhysicalBuildDependencies,
  buildGroup: GroupQueryBuilder
): any | null {
  const multiFact = queryPlan.multiFactMerge
  if (!multiFact || multiFact.groups.length < 2) {
    return null
  }

  const cubes = new Map(multiFact.groups.flatMap(group => [...getCubesFromPlan(group.queryPlan)]))
  const recordKeys = new Map((query.dimensions ?? []).flatMap((member, i) => {
    const [cubeName, field] = member.split('.')
    const cube = cubes.get(cubeName)
    const column = cube?.dimensions[field]?.correlatesOn
    if (!cube || !column) return []
    let key = `__record_${i}`
    while (Object.hasOwn(cube.dimensions, key) || Object.hasOwn(cube.measures, key)) key += '_'
    return [[`${cubeName}.${key}`, column] as const]
  }))
  const keyColumns = new Map([...groupKeys(query), ...recordKeys.keys()].map(key => [key, key]))
  const keyed = new Map([...cubes].map(([name, cube]): [string, Cube] => {
    const own = [...recordKeys].filter(([member]) => member.startsWith(`${name}.`)).map(([member, column]) => {
      const field = member.slice(name.length + 1)
      return [field, { name: field, type: 'string' as const, sql: column }]
    })
    return [name, own.length ? { ...cube, dimensions: { ...cube.dimensions, ...Object.fromEntries(own) } } : cube]
  }))
  const withKeys = <T extends { cube: Cube }>(entry: T): T => ({ ...entry, cube: keyed.get(entry.cube.name) ?? entry.cube })
  const needed = neededTotals(query, cubes)
  const factOf = (group: typeof multiFact.groups[number]) => new Set(group.measures.map(member => member.split('.')[0]))
  const facts = new Set(multiFact.groups.flatMap(group => [...factOf(group)]))

  const reserve = totalsNames(multiFact.groups.map(group => group.queryPlan), cubes, context)
  const groups = multiFact.groups.map(group => {
    const alias = reserve(group.alias)
    const fact = factOf(group)
    const totals = needed.filter(member => fact.has(member.split('.')[0]))
    const groupQuery = {
      ...group.query,
      measures: totals,
      dimensions: [...(group.query.dimensions ?? []), ...recordKeys.keys()],
      filters: withoutMeasuresOf(facts, group.query.filters, member => {
        const [name, field] = member.split('.')
        return Boolean(measureForFilter(cubes.get(name), field))
      }),
      order: undefined,
      limit: undefined,
      offset: undefined
    }
    // The formulas were planned too, but they run over the merged totals and can read other facts
    const groupPlan = {
      ...group.queryPlan,
      primaryCube: keyed.get(group.queryPlan.primaryCube.name) ?? group.queryPlan.primaryCube,
      joinCubes: group.queryPlan.joinCubes.map(withKeys),
      preAggregationCTEs: group.queryPlan.preAggregationCTEs?.map(cte => ({
        ...withKeys(cte), measures: cte.measures.filter(member => !fact.has(member.split('.')[0]) || totals.includes(member))
      }))
    }
    return {
      alias,
      onlyFilters: !neededTotals({ measures: query.measures }, cubes).some(member => fact.has(member.split('.')[0])),
      totals: new Map(totals.map(member => [member, member])),
      cte: context.db.$with(alias).as(buildGroup(groupPlan, groupQuery, context))
    }
  })

  return selectMergedTotals(
    { ctes: groups.map(group => group.cte), groups, keyColumns, reserve, zeroSums: true, mergeStrategy: multiFact.mergeStrategy },
    multiFact.groups[0].queryPlan, query, context, deps, cubes
  )
}

/** The filters without conditions on the facts' measures. */
function withoutMeasuresOf(facts: Set<string>, filters: Filter[] | undefined, isMeasure: (member: string) => boolean): Filter[] | undefined {
  const kept = (filters ?? []).flatMap((filter): Filter[] => {
    if ('member' in filter) return facts.has(filter.member.split('.')[0]) && isMeasure(filter.member) ? [] : [filter]
    if ('or' in filter && filter.or) {
      const or = withoutMeasuresOf(facts, filter.or, isMeasure)
      return or ? [{ or }] : []
    }
    const and = 'and' in filter ? withoutMeasuresOf(facts, filter.and, isMeasure) : undefined
    return and ? [{ and }] : []
  })
  return kept.length > 0 ? kept : undefined
}
