import { is, sql, SQL, type AnyColumn } from 'drizzle-orm'

import { t } from '../../../i18n/runtime.js'
import { resolveSqlExpression } from '../../cube-utils.js'
import { isFilterOnlyTimeDimension } from '../../execution/query-normalizer.js'
import { getDefaultWindowOperation, getWindowBaseMeasure, isPostAggregationWindow, windowOrderMember } from '../../measure-classification.js'
import type { Cube, Measure, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../../types/index.js'
import { refusal } from '../../validation-diagnostic.js'
import type { PhysicalBuildDependencies, SelectionMap } from './shared.js'

/**
 * Replaces each post-aggregation window measure with its window function.
 *
 * The plan selects the base measure and the measures that the window orders by
 * (`selectWindowMembers`). The window reads those and the query's dimensions from
 * the selections, so it works on the values that the query returns.
 *
 * @param readsRecords - Whether the query selects from the cubes' own tables, and so can read a dimension that it does not select
 */
export function applyPostAggregationWindows(
  modifiedSelections: SelectionMap,
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  allCubes: Map<string, Cube>,
  deps: Pick<PhysicalBuildDependencies, 'databaseAdapter'>,
  readsRecords = true
): void {
  for (const measureName of query.measures ?? []) {
    const [cubeName, fieldName] = measureName.split('.')
    const cube = allCubes.get(cubeName)
    const measure = cube?.measures?.[fieldName]
    if (!cube || !measure || !isPostAggregationWindow(measure)) continue

    const base = selected(modifiedSelections, getWindowBaseMeasure(measure, cubeName)!)
    if (!base) continue

    const member = (name: string) =>
      selected(modifiedSelections, name) ?? (readsRecords ? determinedDimension(name, queryPlan, query, context, allCubes) : undefined)
    const windowExpr = buildWindow(measure, measureName, cube, base, member, query, deps)
    modifiedSelections[measureName] = sql`${windowExpr}`.as(measureName) as unknown as SQL
  }
}

/** A selected member's expression. An alias cannot be used in the same SELECT. */
function selected(selections: SelectionMap, member: string): SQL | AnyColumn | undefined {
  const selection: unknown = selections[member]
  return is(selection, SQL.Aliased) ? selection.sql : selections[member]
}

/** A dimension that the query does not select, when each group has one value for it. */
function determinedDimension(
  member: string,
  queryPlan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  allCubes: Map<string, Cube>
): SQL | AnyColumn | undefined {
  const [cubeName, fieldName] = member.split('.')
  const dimensions = allCubes.get(cubeName)?.dimensions
  if (!dimensions?.[fieldName] || queryPlan.preAggregationCTEs?.some(cte => cte.cube.name === cubeName)) return undefined
  const keys = Object.entries(dimensions).filter(([, dimension]) => dimension.primaryKey)
  const determined = keys.length > 0 && keys.every(([key]) => query.dimensions?.includes(`${cubeName}.${key}`))
  return determined ? resolveSqlExpression(dimensions[fieldName].sql, context) : undefined
}

function buildWindow(
  measure: Measure,
  measureName: string,
  cube: Cube,
  base: SQL | AnyColumn,
  member: (name: string) => SQL | AnyColumn | undefined,
  query: SemanticQuery,
  deps: Pick<PhysicalBuildDependencies, 'databaseAdapter'>
): SQL {
  const config = measure.windowConfig!
  const resolve = (name: string) => {
    const expression = member(name)
    if (!expression) {
      throw refusal({ key: 'server.validation.query.windowMemberNotSelected', params: { measure: measureName, member: name }, members: [measureName, name] })
    }
    return expression
  }

  const firstTime = query.timeDimensions?.find(td => !isFilterOnlyTimeDimension(td))
  // In a single row, the window is that row whatever its order, partition and frame
  const oneRow = !query.dimensions?.length && !firstTime
  const order = config.orderBy?.length
    ? config.orderBy.map(({ field, direction }) => ({ name: windowOrderMember(field, measure, cube), direction }))
    : firstTime && [{ name: firstTime.dimension, direction: 'asc' as const }]
  const { offset, defaultValue, nTile, frame } = config
  const wholePartition = !frame || (frame.start === 'unbounded' && frame.end === 'unbounded')
  const unorderedAggregate = (measure.type === 'movingSum' || measure.type === 'movingAvg') && wholePartition
  if (!order && !oneRow && !unorderedAggregate) {
    throw refusal({ key: 'server.validation.query.windowOrderMissing', params: { measure: measureName }, members: [measureName] })
  }
  const window = deps.databaseAdapter.buildWindowFunction(
    measure.type as Parameters<typeof deps.databaseAdapter.buildWindowFunction>[0],
    base,
    oneRow ? undefined : config.partitionBy?.map(field => resolve(field.includes('.') ? field : `${cube.name}.${field}`)),
    oneRow ? undefined : order?.map(({ name, direction }) => ({ field: resolve(name), direction })),
    { offset, defaultValue, nTile, frame: oneRow ? undefined : frame }
  )
  if (!window) {
    throw new Error(t('server.errors.windowFunctionUnsupported', {
      type: measure.type,
      engine: deps.databaseAdapter.getEngineType()
    }))
  }

  switch (config.operation ?? getDefaultWindowOperation(measure.type)) {
    // LAG: current - previous. LEAD: current - next.
    case 'difference':
      return sql`${base} - ${window}`
    // Times 1.0, because Postgres and SQLite divide whole numbers without a remainder
    case 'ratio':
      return sql`${base} * 1.0 / NULLIF(${window}, 0)`
    case 'percentChange':
      return sql`(${base} - ${window}) * 100.0 / NULLIF(${window}, 0)`
    default:
      return window
  }
}
