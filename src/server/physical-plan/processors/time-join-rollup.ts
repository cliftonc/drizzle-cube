import { and, Column, eq, getTableName, is, isSQLWrapper, max, min, Name, SQL, sql, StringChunk, sum, Table, type SQLChunk } from 'drizzle-orm'
import type { CTEInfo, TimeJoin } from '../../builders/cte-builder.js'
import { coalesceEmptyCount } from '../../builders/measure-builder.js'
import { resolveCubeBase, resolveJunctionSecurity, resolveSqlExpression } from '../../cube-utils.js'
import { flattenFilters } from '../../filter-cache.js'
import type { Cube, JoinCubePlanEntry, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../../types/index.js'
import { refusal } from '../../validation-diagnostic.js'
import type { DrizzleSqlBuilder } from '../drizzle-sql-builder.js'
import { applyBaseJoins } from '../semi-join.js'
import { filterReadsOnly } from './joins-processor.js'
import { applyJoinByType, type SelectionMap } from './shared.js'

function groupsByTimeOrKey({ source, timeColumn, key }: TimeJoin, query: SemanticQuery) {
  const grouped = (name: string) => query.dimensions?.includes(`${source.cube.name}.${name}`)
  const exactDay = key.sourceColumnObj?.getSQLType().toLowerCase() === 'date' &&
    query.timeDimensions?.some(td => td.dimension === `${source.cube.name}.${timeColumn}` && td.granularity === 'day')
  const keys = Object.entries(source.cube.dimensions).filter(([, dimension]) => dimension.primaryKey)
  return exactDay || grouped(timeColumn) || (keys.length > 0 && keys.every(([name]) => grouped(name)))
}

/** The columns, tables, values and text an expression is built from, nested queries included. */
function partsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(partsOf)
  if (!isSQLWrapper(value)) return [value]
  // A column, table or piece of text is its own SQL.
  const parts = value.getSQL().queryChunks
  return parts.includes(value as SQLChunk) ? [value] : partsOf(parts)
}

function namesTable(part: unknown, name: string): boolean {
  if (is(part, StringChunk)) return part.value.some(text => text.toLowerCase().includes(name.toLowerCase()))
  if (is(part, Name)) return part.value === name
  const table = is(part, Column) ? part.table : part
  return is(table, Table) && getTableName(table) === name
}

/**
 * Join each distinct link once, so a repeated link doesn't repeat the rows of
 * the primary cube's internal joins. The junction's join and security filter
 * run first. Its rows are then made distinct per set of primary table columns
 * that the two read, and joined back on those columns. So each primary row gets
 * the same links as before, or is dropped as before when the filter allows none.
 *
 * Returns null when that isn't certain, and a repeated link then still counts
 * twice: the links depend on a nullable column or on anything besides the
 * primary table and the junction, something else names the junction, or a right
 * or full join keeps rows that have no link columns to match.
 */
function distinctLinks(
  plan: PhysicalQueryPlan,
  link: JoinCubePlanEntry,
  source: CTEInfo,
  members: unknown[],
  context: QueryContext
): { plan: PhysicalQueryPlan; keys: SQL[] } | null {
  const { from, joins = [], where } = resolveCubeBase(plan.primaryCube, context)
  const junction = link.junctionTable
  if (!junction || !is(junction.table, Table) || !joins.length) return null

  const junctionName = getTableName(junction.table)
  const security = junction.securitySql ? resolveJunctionSecurity(junction.securitySql, context) : []
  const linkedKeys = source.joinKeys.map(key => sql`${key.sourceColumnObj}`)
  const dependencies = and(junction.joinCondition, ...security, ...linkedKeys)!
  const columns = [...new Set(partsOf(dependencies))]
    .filter((part): part is Column => is(part, Column) && part.table === from)
  const joinTypes = [...joins.map(join => join.type), ...plan.joinCubes.map(join => join.joinType)]
  if (!filterReadsOnly(dependencies, [from, junction.table]) ||
      columns.some(column => !column.notNull) ||
      partsOf([...joins.map(join => join.table), where, ...members]).some(part => namesTable(part, junctionName)) ||
      joinTypes.some(type => type === 'right' || type === 'full')) return null

  const fields: SelectionMap = {}
  columns.forEach((column, index) => { fields[`__link_${index}`] = sql`${column}`.as(`__link_${index}`) })
  linkedKeys.forEach((key, index) => { fields[`__linked_key_${index}`] = key.as(`__linked_key_${index}`) })
  // Read only the rows the cube's own filter keeps. That filter can read the cube's joins too.
  const rows = applyBaseJoins(context.db.select(fields).from(from), { joins })
  const links = applyJoinByType(rows, junction.joinType, junction.table, junction.joinCondition)
    .where(and(where, ...security))
    .groupBy(...Object.keys(fields).map((_, index) => sql`${index + 1}`.inlineParams()))
    .as('__distinct_links')

  const junctionTable: JoinCubePlanEntry['junctionTable'] = {
    table: links,
    alias: '__distinct_links',
    joinType: 'inner',
    joinCondition: and(...columns.map((column, index) => eq(column, links[`__link_${index}`])))!
  }
  const joinKeys = source.joinKeys.map((key, index) => ({ ...key, sourceColumnObj: links[`__linked_key_${index}`] }))
  return {
    plan: {
      ...plan,
      joinCubes: plan.joinCubes.map(join => join === link ? { ...link, junctionTable } : join),
      preAggregationCTEs: plan.preAggregationCTEs?.map(cte => cte === source ? { ...cte, joinKeys } : cte)
    },
    keys: joinKeys.map(key => sql`${key.sourceColumnObj}`)
  }
}

export function buildTimeJoinRollup(
  joins: TimeJoin[],
  plan: PhysicalQueryPlan,
  query: SemanticQuery,
  context: QueryContext,
  cubes: Map<string, Cube>,
  primaryBase: ReturnType<Cube['sql']>,
  selections: SelectionMap,
  selectFiltered: (fields: SelectionMap, plan?: PhysicalQueryPlan) => ReturnType<QueryContext['db']['select']>,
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
  const linked = plan.joinCubes.find(join => join.cube.name === source.cube.name && join.junctionTable)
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
  const members = [...Object.values(selections), ...flattenFilters(query.filters ?? []).map(({ member }) => {
    const [cube, field] = member.split('.')
    const dimension = cubes.get(cube)?.dimensions[field]
    return dimension && resolveSqlExpression(dimension.sql, context)
  })]
  const distinct = linked ? distinctLinks(plan, linked, source, members, context) : null
  // Links to rows the source CTE leaves out all match nothing. Keep them in separate groups.
  distinct?.keys.forEach((key, index) => projectKey(`link_${index}`, key))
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

  const matches = selectFiltered(perMatch, distinct?.plan).groupBy(...positions).as('time_matches')
  const records = context.db.select(contributions).from(matches).as('contributions')
  let result = context.db.select(totals).from(records)
  if (groups.length) result = result.groupBy(...groups)
  const order = builder.buildOrderBy(query)
  if (order.length) result = result.orderBy(...order)
  return builder.applyLimitAndOffset(result, query)
}
