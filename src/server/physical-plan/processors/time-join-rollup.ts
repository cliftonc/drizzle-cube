import { max, min, sql, sum, type SQL } from 'drizzle-orm'
import type { CTEInfo, TimeJoin } from '../../builders/cte-builder.js'
import { coalesceEmptyCount } from '../../builders/measure-builder.js'
import { flattenFilters } from '../../filter-cache.js'
import type { Cube, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../../types/index.js'
import { refusal } from '../../validation-diagnostic.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import type { SelectionMap } from './shared.js'

function groupsByTimeOrKey({ source, timeColumn, key }: TimeJoin, query: SemanticQuery) {
  const grouped = (name: string) => query.dimensions?.includes(`${source.cube.name}.${name}`)
  const exactDay = key.sourceColumnObj?.getSQLType().toLowerCase() === 'date' &&
    query.timeDimensions?.some(td => td.dimension === `${source.cube.name}.${timeColumn}` && td.granularity === 'day')
  const keys = Object.entries(source.cube.dimensions).filter(([, dimension]) => dimension.primaryKey)
  return exactDay || grouped(timeColumn) || (keys.length > 0 && keys.every(([name]) => grouped(name)))
}

export function buildTimeJoinRollup(
  joins: TimeJoin[],
  plan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  cubes: Map<string, Cube>,
  selections: SelectionMap,
  selectFiltered: (fields: SelectionMap) => ReturnType<QueryContext['db']['select']>,
  builder: DrizzleSqlBuilder
) {
  const [{ source, target, timeColumn }] = joins
  const measures = (query.measures ?? []).map(name => {
    const [owner, field] = name.split('.')
    return { name, owner, measure: cubes.get(owner)!.measures[field] }
  })
  const dimensions = [...new Set([
    ...query.dimensions ?? [],
    ...query.timeDimensions?.map(td => td.dimension) ?? []
  ])]
  if (joins.length !== 1 || plan.joinCubes.length !== 2 || query.ungrouped ||
      source.cteReason !== 'fanOutPrevention' || target.cteReason !== 'fanOutPrevention' ||
      measures.some(({ measure }) => !['count', 'sum', 'min', 'max'].includes(measure.type)) ||
      dimensions.some(name => {
        const [cube, field] = name.split('.')
        return cubes.get(cube)?.dimensions[field]?.correlatesOn
      }) ||
      flattenFilters(query.filters ?? []).some(({ member }) => {
        const [cube, field] = member.split('.')
        return cubes.get(cube)?.measures[field]
      })) {
    const split = joins.find(join => join.canSplit && !groupsByTimeOrKey(join, query))
    if (!split) return null
    throw refusal({
      key: 'server.errors.unsafeTimeJoin',
      params: { member: `${split.source.cube.name}.${split.timeColumn}` }
    })
  }

  const perMatch: SelectionMap = {}
  const totals: SelectionMap = {}
  const groups = dimensions.map((dimension, index) => {
    const alias = `dimension_${index}`
    perMatch[alias] = selections[dimension].getSQL().as(alias)
    const column = sql`${sql.identifier(alias)}`
    totals[dimension] = column.as(dimension)
    return column
  })

  const keyColumns = (cte: CTEInfo, prefix: string) => cte.joinKeys.map((key, index) => {
    const alias = `${prefix}_${index}`
    perMatch[alias] = sql`${sql.identifier(cte.cteAlias)}.${sql.identifier(key.targetColumn)}`.as(alias)
    return sql`${sql.identifier(alias)}`
  })
  const sourceKeys = keyColumns(source, 'source')
  const targetKeys = keyColumns(target, 'target')
  perMatch.match_time = sql`${sql.identifier(source.cteAlias)}.${sql.identifier(timeColumn)}`.as('match_time')
  const positions = Object.keys(perMatch).map((_, index) => sql`${index + 1}`.inlineParams())

  // A single match can repeat the primary subtotal across times and the target
  // subtotal across source keys. Deduplicate by key within each output group.
  const oncePerKey = (keys: SQL[], value: SQL) => {
    const partition = sql.join([...groups, ...keys], sql`, `)
    // Unmatched outer rows share a NULL partition but never matched the same key.
    return sql`case when ${keys[0]} is null or
      row_number() over (partition by ${partition} order by ${sql.identifier('match_time')}) = 1 then ${value} end`
  }
  const contributions: SelectionMap = {}
  groups.forEach((group, index) => {
    const alias = `dimension_${index}`
    contributions[alias] = group.as(alias)
  })
  for (const [index, { name, owner, measure }] of measures.entries()) {
    const alias = `subtotal_${index}`
    perMatch[alias] = selections[name].getSQL().as(alias)
    const column = sql`${sql.identifier(alias)}`
    const keys = owner === plan.primaryCube.name ? sourceKeys : owner === target.cube.name ? targetKeys : null
    contributions[alias] = (keys ? oncePerKey(keys, column) : column).as(alias)
    const aggregate = measure.type === 'min' ? min(column) : measure.type === 'max' ? max(column) : sum(column)
    totals[name] = coalesceEmptyCount(measure, aggregate).as(name)
  }

  const matches = selectFiltered(perMatch).groupBy(...positions).as('time_matches')
  const records = context.db.select(contributions).from(matches).as('contributions')
  let result = context.db.select(totals).from(records)
  if (groups.length) result = result.groupBy(...groups)
  const order = builder.buildOrderBy(query)
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
