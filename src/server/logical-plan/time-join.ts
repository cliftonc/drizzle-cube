import { Column, Table, is } from 'drizzle-orm'
import { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { isCountStar } from '../count-measure.js'
import { splitsSubtotal } from './planner-utils.js'
import { directEqualityJoin } from './join-uniqueness.js'
import { getDeclaredPrimaryKey, isRecordKey } from './table-primary-key.js'
import type { OptimiserEngineType } from './optimiser.js'
import type { QueryNode, SimpleSource } from './types.js'
import { sameColumn, sameTable, resolveCubeBase } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import type { Cube, Measure, PreAggregationCTEInfo, QueryContext, SemanticQuery } from '../types/index.js'
import { refusal } from '../validation-diagnostic.js'

export interface TimeJoin {
  source: PreAggregationCTEInfo
  target: PreAggregationCTEInfo
  timeColumn: string
  key: PreAggregationCTEInfo['joinKeys'][number]
  canSplit: boolean
}

export function findTimeJoins(ctes: readonly PreAggregationCTEInfo[]): TimeJoin[] {
  if (ctes.length < 2) return []
  const joins: TimeJoin[] = []
  for (const target of ctes) {
    for (const key of target.joinKeys) {
      const column = key.sourceColumnObj
      if (!column) continue
      for (const source of ctes) {
        if (source === target || (key.sourceCubeName && source.cube.name !== key.sourceCubeName)) continue
        const dimensions = Object.entries(source.cube.dimensions)
        const time = dimensions.find(([, d]) => d.type === 'time' && sameColumn(d.sql, column))
        if (!time) continue
        const canSplit = !joinKeyDeterminesTime(source, column)
        if (!canSplit || source.cteReason === 'fanOutPrevention') {
          joins.push({ source, target, key, timeColumn: time[0], canSplit })
        }
        break
      }
    }
  }
  return joins
}

function joinKeyDeterminesTime(cte: PreAggregationCTEInfo, column: Column): boolean {
  if (cte.joinKeys.some(({ targetColumnObj: key }) =>
    sameColumn(key, column) || key && key.table === column.table && (key.primary || key.isUnique)
  )) return true
  const primaryKey = Object.values(cte.cube.dimensions).filter(d => d.primaryKey)
  return primaryKey.length > 0 && primaryKey.every(d =>
    cte.joinKeys.some(key => key.targetColumnObj && sameColumn(d.sql, key.targetColumnObj))
  )
}

function groupsByTimeOrKey({ source, timeColumn, key }: TimeJoin, query: SemanticQuery) {
  const grouped = (name: string) => query.dimensions?.includes(`${source.cube.name}.${name}`)
  const exactDay = key.sourceColumnObj?.getSQLType().toLowerCase() === 'date' &&
    query.timeDimensions?.some(td => td.dimension === `${source.cube.name}.${timeColumn}` && td.granularity === 'day')
  const keys = Object.entries(source.cube.dimensions).filter(([, dimension]) => dimension.primaryKey)
  return exactDay || grouped(timeColumn) || (keys.length > 0 && keys.every(([name]) => grouped(name)))
}

// A SQLite aggregate result loses the argument's collation. Only an
// INTEGER PRIMARY KEY rules out stored text regardless of column affinity.
export function canMergeExtrema(measure: Measure, engine?: OptimiserEngineType) {
  return (measure.type === 'min' || measure.type === 'max') &&
    (engine !== 'sqlite' || (is(measure.sql, Column) && isRecordKey(measure.sql.table, [measure.sql], engine)))
}

export function timeRollupInputs(
  joins: TimeJoin[], query: SemanticQuery, cubes: Map<string, Cube>,
  primary: Cube, linked: boolean, joinCount: number
) {
  const [join] = joins
  if (!join) return null
  const { source, target } = join
  const measures = (query.measures ?? []).map(name => {
    const [owner, field] = name.split('.')
    return { name, owner, field, measure: cubes.get(owner)!.measures[field] }
  })
  const dimensions = [...new Set([
    ...query.dimensions ?? [],
    ...query.timeDimensions?.map(td => td.dimension) ?? []
  ])]
  const primaryKeyDimensions = linked ? Object.values(primary.dimensions).filter(d => d.primaryKey) : []
  const engine = is(join.key.sourceColumnObj?.table, SQLiteTable) ? 'sqlite' : undefined
  const supported = measures.every(({ owner, measure }) => {
    if (measure.rollingWindow) return false
    if (measure.type === 'min' || measure.type === 'max') return canMergeExtrema(measure, engine)
    // An opaque SQL argument may contain DISTINCT across subtotal keys.
    if (measure.type === 'count' || measure.type === 'sum') return is(measure.sql, Column) || isCountStar(measure)
    const column = measure.sql
    return measure.type === 'countDistinct' && owner === source.cube.name &&
      is(column, Column) && column.primary && sameTable(column.table, join.key.sourceColumnObj?.table) &&
      source.joinKeys.every(key => sameTable(column.table, key.targetColumnObj?.table)) &&
      groupsByTimeOrKey(join, query)
  })
  if (joins.length !== 1 || joinCount !== 2 || query.ungrouped ||
      (linked ? !primaryKeyDimensions.length : source.cteReason !== 'fanOutPrevention') ||
      target.cteReason !== 'fanOutPrevention' ||
      source.joinKeys.some(key => key.customPredicate) ||
      !supported ||
      dimensions.some(name => {
        const [cube, field] = name.split('.')
        return cubes.get(cube)?.dimensions[field]?.correlatesOn
      }) ||
      query.filters?.some(filter => splitsSubtotal(filter)) ||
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

  return { measures, dimensions, primaryKeyDimensions }
}

export function canRollUpTimePath(query: {
  source: SimpleSource
  plan: QueryNode
  effectiveQuery: SemanticQuery
  cubes: Map<string, Cube>
  context: QueryContext
}, joins: TimeJoin[]) {
  const { source, plan, cubes, effectiveQuery } = query
  if (joins.length !== 1 || source.ctes.length !== 2 || source.joins.length !== 2 || plan.existenceJoins?.length ||
      source.ctes.some(cte => cte.joinKeys.length !== 1 || cte.intermediateJoins?.length)) return false
  const [first, second] = source.joins
  const [time] = joins
  if (first.sourceCubeName !== source.primaryCube.name || first.target.name !== time.source.cube.name ||
      second.sourceCubeName !== first.target.name || second.target.name !== time.target.cube.name ||
      second.relationship !== 'belongsTo' || second.joinType !== 'inner' || !directEqualityJoin(second)) return false
  const linked = Boolean(first.junctionTable)
  if (linked ? first.relationship !== 'belongsToMany' || time.canSplit :
    first.relationship !== 'belongsTo' || first.joinType !== 'inner' || !directEqualityJoin(first)) return false
  // Grouping by a target dimension can export the same raw time a second time.
  if (time.target.downstreamJoinKeys?.length || time.source.downstreamJoinKeys?.some(edge =>
    edge.throughJunction || edge.targetCubeName !== time.target.cube.name ||
    edge.joinKeys.some(key => key.sourceColumnObj !== time.key.sourceColumnObj ||
      key.targetColumnObj !== time.key.targetColumnObj || key.customPredicate))) return false
  const primary = source.primaryCube.cube
  const inputs = timeRollupInputs(joins, effectiveQuery, cubes, primary, linked, source.joins.length)
  if (!inputs) return false
  if (linked) {
    const { from } = resolveCubeBase(primary, query.context)
    const keys = is(from, Table) ? getDeclaredPrimaryKey(from) : []
    const projected = inputs.primaryKeyDimensions.map(dim => typeof dim.sql === 'function' ? dim.sql(query.context) : dim.sql)
    if (keys.some(key => !projected.some(column => sameColumn(column, key)))) {
      throw refusal({
        key: 'server.errors.incompleteRecordKey', params: { cubeName: primary.name },
        members: inputs.measures.filter(m => m.owner === primary.name).map(m => m.name)
      })
    }
  }
  return true
}
