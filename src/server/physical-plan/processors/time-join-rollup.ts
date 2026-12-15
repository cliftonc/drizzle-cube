import { max, min, sql, sum, type SQL } from 'drizzle-orm'
import type { CTEInfo, TimeJoin } from '../../builders/cte-builder.js'
import { coalesceEmptyCount } from '../../builders/measure-builder.js'
import { resolveSqlExpression } from '../../cube-utils.js'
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
  primaryBase: ReturnType<Cube['sql']>,
  selections: SelectionMap,
  selectFiltered: (fields: SelectionMap) => ReturnType<QueryContext['db']['select']>,
  builder: DrizzleSqlBuilder
) {
  const [{ source, target, timeColumn }] = joins
  const measures = (query.measures ?? []).map(name => {
    const [owner, field] = name.split('.')
    return { name, owner, field, measure: cubes.get(owner)!.measures[field] }
  })
  const dimensions = [...new Set([
    ...query.dimensions ?? [],
    ...query.timeDimensions?.map(td => td.dimension) ?? []
  ])]
  const linked = plan.joinCubes.some(join => join.cube.name === source.cube.name && join.junctionTable)
  const primaryKeyDimensions = linked ? Object.values(plan.primaryCube.dimensions).filter(d => d.primaryKey) : []
  if (joins.length !== 1 || plan.joinCubes.length !== 2 || query.ungrouped ||
      (linked ? !primaryKeyDimensions.length : source.cteReason !== 'fanOutPrevention') ||
      target.cteReason !== 'fanOutPrevention' ||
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

  const projectKey = (alias: string, value: SQL) => {
    perMatch[alias] = value.as(alias)
    return sql`${sql.identifier(alias)}`
  }
  const keyColumns = (cte: CTEInfo, prefix: string) => cte.joinKeys.map((key, index) =>
    projectKey(`${prefix}_${index}`, sql`${sql.identifier(cte.cteAlias)}.${sql.identifier(key.targetColumn)}`)
  )
  const sourceKeys = keyColumns(source, 'source')
  const targetKeys = keyColumns(target, 'target')
  const primaryKeys = linked ? primaryKeyDimensions.map((dimension, index) =>
    projectKey(`primary_${index}`, sql`${resolveSqlExpression(dimension.sql, context)}`)
  ) : sourceKeys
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
  const subtotal = ({ name, owner, field, measure }: typeof measures[number]) => {
    const value = selections[name].getSQL()
    if (owner === target.cube.name) return { value, keys: targetKeys }
    if (owner === source.cube.name) {
      if (!linked) return { value, keys: null }
      const column = sql`${sql.identifier(source.cteAlias)}.${sql.identifier(field)}`
      return { value: max(column), keys: sourceKeys }
    }
    // A base join can contribute several distinct rows for one primary key.
    if (linked && !primaryBase.joins?.length) {
      if (measure.type === 'count') return { value: sql`case when ${value} > 0 then 1 else 0 end`, keys: primaryKeys }
      if (measure.type === 'sum') {
        return { value: builder.buildMeasureExpression({ ...measure, type: 'max' }, context), keys: primaryKeys }
      }
    }
    return { value, keys: primaryKeys }
  }
  const contributions: SelectionMap = {}
  groups.forEach((group, index) => {
    const alias = `dimension_${index}`
    contributions[alias] = group.as(alias)
  })
  for (const [index, entry] of measures.entries()) {
    const { name, measure } = entry
    const alias = `subtotal_${index}`
    const { value, keys } = subtotal(entry)
    perMatch[alias] = value.as(alias)
    const column = sql`${sql.identifier(alias)}`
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
