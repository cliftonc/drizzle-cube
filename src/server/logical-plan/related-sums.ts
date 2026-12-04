import { Column, Table, getTableName, is } from 'drizzle-orm'
import { resolveCubeBase } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import { filterReadsOnly } from '../physical-plan/processors/joins-processor.js'
import type { Cube, PreAggregationCTEInfo, QueryContext, RelatedSums, SemanticQuery } from '../types/index.js'
import type { JoinRef } from './types.js'

function integral(column: Column) {
  return /^(?:(?:tiny|small|medium|big)?int(?:eger)?|(?:small|big)?serial)(?: unsigned)?$/i.test(column.getSQLType())
}

function owner(member: string, cube: Cube | undefined, table: Table | undefined) {
  if (!cube || !table) return
  const keys = Object.values(cube.dimensions).filter(dimension => dimension.primaryKey)
  const key = keys[0]?.sql
  if (keys.length !== 1 || !is(key, Column) || key.table !== table || !key.primary || !key.notNull || !integral(key)) return
  const measure = cube.measures[member.split('.')[1]]
  if (measure?.type !== 'sum' || measure.filters?.length || measure.rollingWindow) return
  const value = measure.sql
  if (!is(value, Column) || value.table !== table) return
  if (!integral(value) && !/^(?:real|double(?: precision)?|float(?:4|8)?|numeric|decimal)(?:\(|$)/i.test(value.getSQLType())) return
  return { member, key, value }
}

/** Use original joins and row predicates when the two SUMs have distinct record owners. */
export function planRelatedSums({ primaryCube, joins, preAggregations, cubes, query, context }: {
  primaryCube: Cube
  joins: JoinRef[]
  preAggregations: PreAggregationCTEInfo[]
  cubes: Map<string, Cube>
  query: SemanticQuery
  context: QueryContext
}): RelatedSums | undefined {
  if (query.ungrouped || query.timeDimensions?.length || query.measures?.length !== 2 || !preAggregations.length ||
      joins.some(join => join.joinType === 'right' || join.joinType === 'full' || join.junctionTable)) return
  const [firstMember, secondMember] = query.measures
  const firstName = firstMember.split('.')[0]
  const secondName = secondMember.split('.')[0]
  if (firstName === secondName) return
  const ownerNames = new Set([firstName, secondName])
  const link = joins.find(join => join.joinType === 'inner' && join.sourceCubeName &&
    ownerNames.has(join.sourceCubeName) && ownerNames.has(join.target.name))
  if (!link || link.joinDef.relationship !== 'belongsTo' || link.joinDef.on.length !== 1) return
  const [edge] = link.joinDef.on
  if (edge.as || !integral(edge.source)) return

  // Replacing CTEs can change the matching rows if a CTE absorbs another
  // relation or applies its own propagated filters, or if the join is optional.
  if (preAggregations.some(cte => !ownerNames.has(cte.cube.name) || cte.cteReason !== 'fanOutPrevention' ||
      cte.joinKeys.length !== 1 || cte.intermediateJoins?.length || cte.propagatingFilters?.length ||
      !joins.some(join => join.target.name === cte.cube.name && join.joinType === 'inner' &&
        join.joinDef.on.every(key => !key.as)))) return
  if (flattenFilters(query.filters ?? []).some(({ member }) => {
    const [cube, field] = member.split('.')
    return cubes.get(cube)?.measures[field] !== undefined
  })) return

  const tables = new Map<string, Table>()
  const tableNames = new Set<string>()
  for (const cube of [primaryCube, ...joins.map(join => join.target.cube)]) {
    const base = resolveCubeBase(cube, context)
    if (!is(base.from, Table) || base.joins?.length || (base.where && !filterReadsOnly(base.where, [base.from]))) return
    const name = getTableName(base.from).toLowerCase()
    if (tableNames.has(name)) return
    tableNames.add(name)
    tables.set(cube.name, base.from)
  }

  const first = owner(firstMember, cubes.get(firstName), tables.get(firstName))
  const second = owner(secondMember, cubes.get(secondName), tables.get(secondName))
  if (!first || !second) return
  const [child, parent] = edge.target === first.key ? [second, first] : [first, second]
  if (edge.source.table !== child.key.table || edge.target !== parent.key) return
  if (preAggregations.some(cte => {
    const key = cte.cube.name === firstName ? first.key : second.key
    if (cte.joinKeys[0].targetColumnObj !== key) return true
    // A downstream CTE entry can replace a different planned join. Its
    // primary FROM entry is never joined, and the same child-to-parent edge
    // can be lowered directly without changing the selected parent.
    return cte.downstreamJoinKeys?.some(downstream => downstream.targetCubeName !== primaryCube.name && (
      cte.cube.name !== link.sourceCubeName || downstream.targetCubeName !== link.target.name ||
      downstream.throughJunction || downstream.joinKeys.length !== 1 ||
      downstream.joinKeys[0].sourceColumnObj !== edge.source || downstream.joinKeys[0].targetColumnObj !== edge.target
    ))
  })) return

  const groups: RelatedSums['groups'] = []
  const dimensions = query.dimensions ?? []
  if (new Set(dimensions).size !== dimensions.length) return
  for (const member of dimensions) {
    const [cube, field] = member.split('.')
    const dimension = cubes.get(cube)?.dimensions[field]
    if (!dimension || dimension.correlatesOn || !is(dimension.sql, Column) || dimension.sql.table !== tables.get(cube)) return
    groups.push({ member, column: dimension.sql })
  }
  return { child, parent, groups }
}
