/** How a relation is written as the target of a join. */

import { is, sql, Table, View, ViewBaseConfig, type SQL } from 'drizzle-orm'
import type { BaseQueryDefinition, Cube, QueryableRelation } from '../types/index.js'

/**
 * One unmatched row for evaluating a computed dimension or filter. A LEFT
 * JOIN on false supplies typed NULLs without reading any actual record.
 */
export function missingRow({ from, joins = [] }: BaseQueryDefinition): SQL {
  const empty = [from, ...joins.map(join => join.table)].map(table => sql`left join ${fromItem(table)} on 1 = 0`)
  return sql`(select 1 as one) as missing ${sql.join(empty, sql` `)}`
}

/**
 * The relation an inter-cube join targets: the cube's FROM table, or, when the
 * cube's sql has intra-cube joins (BaseQueryDefinition.joins), the FROM table
 * and those joins as one parenthesized join group. The outer join then keeps or
 * drops each row of the cube as a whole: an intra-cube INNER JOIN cannot drop
 * the outer query's unmatched rows, and the cube's WHERE can reference every
 * table of the group.
 */
export function cubeJoinRelation(cubeBase: ReturnType<Cube['sql']>): QueryableRelation {
  if (!cubeBase.joins?.length) {
    return joinRelation(cubeBase.from)
  }
  const joins = cubeBase.joins.map(join =>
    sql`${joinKeyword(join.type ?? 'left')} ${fromItem(join.table)} on ${join.on}`
  )
  return sql`(${fromItem(cubeBase.from)} ${sql.join(joins, sql` `)})`
}

/**
 * A relation as the target of a Drizzle join. An aliased one is rendered here,
 * because drizzle-databend joins it by its alias alone.
 */
export function joinRelation(relation: QueryableRelation): QueryableRelation {
  return aliasedRelationNames(relation) ? fromItem(relation) : relation
}

/**
 * Fixed SQL for an intra-cube join type, so nothing from the cube definition is
 * rendered as raw text. Built fresh on each call: Drizzle SQL objects are
 * mutable and must not be shared between queries.
 */
function joinKeyword(type: 'inner' | 'left' | 'right' | 'full'): SQL {
  switch (type) {
    case 'inner':
      return sql`inner join`
    case 'right':
      return sql`right join`
    case 'full':
      return sql`full join`
    case 'left':
      return sql`left join`
  }
}

/**
 * Render a relation as a FROM item. Drizzle interpolates an aliased table or
 * view as its alias alone, so this renders its original name and alias the way
 * Drizzle's own JOIN clauses do.
 */
export function fromItem(relation: QueryableRelation): SQL {
  const aliased = aliasedRelationNames(relation)
  if (!aliased) {
    return sql`${relation}`
  }
  const originalName = sql.identifier(aliased.originalName)
  const qualifiedName = aliased.schema ? sql`${sql.identifier(aliased.schema)}.${originalName}` : originalName
  if (aliased.alias === aliased.originalName) {
    return sql`${qualifiedName}`
  }
  return sql`${qualifiedName} ${sql.identifier(aliased.alias)}`
}

interface AliasedRelationNames {
  originalName: string
  schema: string | undefined
  alias: string
}

/** Drizzle wraps an aliased column's table again. Views also expose columns through table proxies. */
export function ownsColumn(relation: QueryableRelation, table: Table): boolean {
  if (relation === table) return true
  const owner = aliasedRelationNames(table)
  if (!owner) return false
  const candidate = aliasedRelationNames(relation, true)
  return candidate?.alias === owner.alias && candidate.schema === owner.schema && candidate.originalName === owner.originalName
}

/**
 * Read Drizzle's runtime alias metadata, which its public typings omit. Table
 * metadata lives on symbols Drizzle registers globally (`Symbol.for`); a view's
 * lives on the exported ViewBaseConfig symbol. Every value is checked at
 * runtime, so an unexpected shape reads as "not aliased" instead of a cast.
 */
export function aliasedRelationNames(relation: QueryableRelation, includeView = false): AliasedRelationNames | undefined {
  if (is(relation, Table)) {
    if (Reflect.get(relation, Symbol.for('drizzle:IsAlias')) !== true) {
      return undefined
    }
    return toAliasedNames(
      Reflect.get(relation, Symbol.for('drizzle:OriginalName')),
      Reflect.get(relation, Symbol.for('drizzle:Schema')),
      Reflect.get(relation, Symbol.for('drizzle:Name'))
    )
  }
  if (is(relation, View)) {
    const config: unknown = Reflect.get(relation, ViewBaseConfig)
    if (typeof config !== 'object' || config === null || (!includeView && Reflect.get(config, 'isAlias') !== true)) {
      return undefined
    }
    return toAliasedNames(
      Reflect.get(config, 'originalName'),
      Reflect.get(config, 'schema'),
      Reflect.get(config, 'name')
    )
  }
  return undefined
}

function toAliasedNames(originalName: unknown, schema: unknown, alias: unknown): AliasedRelationNames | undefined {
  if (typeof originalName !== 'string' || typeof alias !== 'string') {
    return undefined
  }
  return { originalName, schema: typeof schema === 'string' ? schema : undefined, alias }
}
