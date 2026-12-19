import { is, sql, SQL, type AnyColumn } from 'drizzle-orm'

import { t } from '../../../i18n/runtime.js'
import { resolveSqlExpression } from '../../cube-utils.js'
import { isFilterOnlyTimeDimension } from '../../execution/query-normalizer.js'
import { getDefaultWindowOperation, getWindowBaseMeasure, isPostAggregationWindow, windowOrderMember } from '../../measure-classification.js'
import type { Cube, Measure, PhysicalQueryPlan, QueryContext, SemanticQuery, TimeDimension } from '../../types/index.js'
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

/**
 * The members that order and partition a window. A window that takes its order from the
 * time dimension compares each group's own periods, as Cube.js does, unless it names its
 * partition: it runs within the other members that the query groups by.
 */
function orderAndPartition(measure: Measure, cube: Cube, query: SemanticQuery, time: TimeDimension | undefined) {
  const config = measure.windowConfig!
  const partition = config.partitionBy?.map(field => field.includes('.') ? field : `${cube.name}.${field}`)
  if (config.orderBy?.length) {
    return { partition, order: config.orderBy.map(({ field, direction }) => ({ name: windowOrderMember(field, measure, cube), direction })) }
  }
  if (!time) return { partition }
  const grouped = (query.timeDimensions ?? []).filter(td => !isFilterOnlyTimeDimension(td)).map(td => td.dimension)
  const others = [...new Set([...query.dimensions ?? [], ...grouped])].filter(member => member !== time.dimension)
  return { partition: partition ?? others, order: [{ name: time.dimension, direction: 'asc' as const }] }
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
  const { order, partition: partitionMembers } = orderAndPartition(measure, cube, query, firstTime)
  if (!order && !oneRow && !isUnorderedAggregate(measure, config.frame)) {
    throw refusal({ key: 'server.validation.query.windowOrderMissing', params: { measure: measureName }, members: [measureName] })
  }
  const { offset, defaultValue, nTile } = config
  const { partition, orderBy, frame } = windowClauses(config, partitionMembers, order, oneRow, resolve)
  const window = deps.databaseAdapter.buildWindowFunction(
    measure.type as Parameters<typeof deps.databaseAdapter.buildWindowFunction>[0],
    base,
    partition,
    orderBy,
    { offset, defaultValue, nTile, frame }
  )
  if (!window) {
    throw new Error(t('server.errors.windowFunctionUnsupported', {
      type: measure.type,
      engine: deps.databaseAdapter.getEngineType()
    }))
  }

  return applyWindowOperation(config, measure.type, base, window)
}

type WindowConfig = NonNullable<Measure['windowConfig']>
type WindowOrder = Array<{ name: string; direction: 'asc' | 'desc' }>


/** True when the window needs no order: a moving sum or average over the whole partition. */
function isUnorderedAggregate(measure: Measure, frame: WindowConfig['frame']): boolean {
  const wholePartition = !frame || (frame.start === 'unbounded' && frame.end === 'unbounded')
  return (measure.type === 'movingSum' || measure.type === 'movingAvg') && wholePartition
}

/**
 * The window's partition, order and frame, as expressions of the selected
 * members. A single row has none: its window is that row whatever they are.
 */
function windowClauses(
  config: WindowConfig,
  partitionMembers: string[] | undefined,
  order: WindowOrder | undefined,
  oneRow: boolean,
  resolve: (name: string) => SQL | AnyColumn
) {
  if (oneRow) {
    return { partition: undefined, orderBy: undefined, frame: undefined }
  }
  return {
    partition: partitionMembers?.map(resolve),
    orderBy: order?.map(({ name, direction }) => ({ field: resolve(name), direction })),
    frame: config.frame
  }
}

/** The measure's value from the window's, by the measure's operation. */
function applyWindowOperation(config: WindowConfig, type: Measure['type'], base: SQL | AnyColumn, window: SQL): SQL {
  switch (config.operation ?? getDefaultWindowOperation(type)) {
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
