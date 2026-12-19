/**
 * SQL knows each joined table by one name, so a query cannot join a table
 * again under the same name. This file decides what happens when a plan needs
 * to: for example, orders to their authors and to their reviewers through one
 * junction table, or two cubes on one table.
 */

import {
  aliasedTable,
  aliasedTableColumn,
  and,
  type AnyColumn,
  Column,
  eq,
  getTableName,
  is,
  isNotNull,
  isSQLWrapper,
  Name,
  Param,
  sql,
  SQL,
  StringChunk
} from 'drizzle-orm'

import { t } from '../../i18n/runtime.js'
import { compareJoinKey, relationName, resolveCubeBase, resolveJunctionSecurity } from '../cube-utils.js'
import type { BaseQueryDefinition, Cube, JoinCubePlanEntry, PhysicalQueryPlan, QueryContext } from '../types/index.js'
import { sqliteKeyCanMatchSeveralRows } from '../logical-plan/sqlite-join-keys.js'
import { hasRowPreservingJoin } from './processors/shared.js'

type JunctionTable = NonNullable<JoinCubePlanEntry['junctionTable']>
type JoinedJunction = { joinCube: JoinCubePlanEntry; junction: JunctionTable; sharedRow: SharedRow | undefined }

/**
 * Set when a join reads a row that the query has joined already. `filtered`
 * means that the row follows this join's access rule too; otherwise the rule
 * still has to go in WHERE. `where` keeps only the rows that have the shared
 * row, which an inner join needs when the first join was an outer one.
 */
export interface SharedRow {
  filtered: boolean
  where?: SQL
}

/** A table that the query joins under its own name. `link` is what its ON requires of it, without the access rule. */
interface JoinedTable {
  table: string | undefined
  cube: Cube
  /** Whether every row of the query has a row of this table, or only some. Undefined for a right or full join, whose row cannot be shared. */
  present: boolean | undefined
  link: string
}

/** A join through a junction table, which reads the table under `alias`. */
interface JunctionJoin {
  table: string
  cube: Cube
  present: boolean | undefined
  preserveUnmatched: boolean
  link: string
  targetLink: string
  rule: string
  alias: string
}

/** A row that a junction can read instead of joining its table again. */
interface TakenTable {
  row: JoinedTable
  /** True for a join in the primary cube's own `sql`, false for another cube's table. */
  own: boolean
  /** Whether the row follows the junction's access rule too. */
  sameRule: boolean
}

/** A cube's table that a join is about to read, and the join's condition. */
interface JoiningTable {
  cube: Cube
  table: string
  present: boolean
  link: string
  rule: string
  condition: SQL
}

export class JoinedTables {
  private readonly cubes: Array<JoinedTable & { rule: string }> = []
  /** Tables of the joins in the primary cube's own `sql`. */
  private readonly ownJoins: Array<JoinedTable & { on: SQL }>
  private readonly junctions: JunctionJoin[] = []

  constructor(private readonly plan: PhysicalQueryPlan, primaryBase: BaseQueryDefinition, private readonly context: QueryContext) {
    const cube = plan.primaryCube
    this.cubes.push({ table: relationName(primaryBase.from), cube, present: true, link: '', rule: this.parts(primaryBase.where) })
    this.ownJoins = (primaryBase.joins ?? []).map(join => ({
      table: relationName(join.table),
      cube,
      on: join.on,
      present: presence(join.type ?? 'left'),
      link: this.parts(join.on)
    }))
  }

  /**
   * How to join this entry's junction table. Two joins that link the same
   * records under the same security conditions share one junction row: tags
   * and the users who added them return who added which tag. The junction also
   * shares the row of a joined cube, or of a join in the primary cube's `sql`,
   * that joined the table on the same keys. Any other second join gets its own
   * alias, so the entry's conditions read that alias.
   *
   * Throws where sharing needs a condition in WHERE (or a RIGHT/FULL join
   * cannot share) in a plan with a RIGHT or FULL join, and where a second
   * aliased junction would repeat an un-regrouped pre-aggregated total.
   */
  joinJunction(joinCube: JoinCubePlanEntry, junction: JunctionTable): JoinedJunction {
    const table = getTableName(junction.table)
    const link = this.parts(junction.joinCondition)
    const targetLink = this.parts(joinCube.joinCondition)
    const conditions = junction.securitySql ? resolveJunctionSecurity(junction.securitySql, this.context) : []
    const rule = this.parts(...conditions)
    const present = presence(junction.joinType ?? 'left')
    const preserveUnmatched = Boolean(junction.preserveUnmatched)
    const uses = this.junctions.filter(other => other.table === table)
    const same = uses.find(other => other.link === link && other.rule === rule)
    const taken = this.takenTable(joinCube, { table, link, rule, preserveUnmatched }, conditions)
    const { alias, sharing } = this.junctionAlias(table, uses, same, taken)
    const joined: JunctionJoin = { table, cube: joinCube.cube, present, preserveUnmatched, link, targetLink, rule, alias }
    this.junctions.push(joined)

    if (alias !== table) return this.joinAliased(joinCube, junction, joined, same, uses)
    const sharedRow = same
      ? this.shareSameLink(joined, same, junction.joinCondition)
      : sharing ? this.shareTaken(joined, sharing, junction.joinCondition) : undefined
    return { joinCube, junction, sharedRow }
  }

  /**
   * A table that a joined cube, or a join in the primary cube's `sql`, joined on the
   * junction's keys, when the junction can read its row. A junction that keeps unmatched
   * rows can read only a row that follows its own access rule.
   */
  private takenTable(
    joinCube: JoinCubePlanEntry,
    use: Pick<JunctionJoin, 'table' | 'link' | 'rule' | 'preserveUnmatched'>,
    conditions: SQL[]
  ): TakenTable | undefined {
    const linked = this.linkedBy(joinCube)
    const cube = this.cubes.find(other => other.table === use.table && other.cube === linked)
    const own = this.ownJoins.find(other => other.table === use.table)
    const taken = cube
      ? { row: cube, own: false, sameRule: cube.rule === use.rule }
      : own?.link === use.link ? { row: own, own: true, sameRule: conditions.length === 0 } : undefined
    return taken && (!use.preserveUnmatched || taken.sameRule) ? taken : undefined
  }

  /**
   * The name to join the junction's table under, and the taken table whose row it reads
   * there. An earlier join on the same link under the same rule gives its alias. Otherwise
   * the junction gets the table's own name, unless a junction reads the table under that
   * name already, or a cube outside a CTE does and the junction cannot share its row.
   */
  private junctionAlias(table: string, uses: JunctionJoin[], same: JunctionJoin | undefined, taken: TakenTable | undefined) {
    const hasUnaliasedJunction = uses.some(other => other.alias === table)
    const sharing = !same && !hasUnaliasedJunction ? taken : undefined
    const isFree = !hasUnaliasedJunction && (sharing !== undefined || this.cubesOn(table).length === 0)
    return { alias: same?.alias ?? (isFree ? table : `__${table}_${uses.length + 1}`), sharing }
  }

  /** The row of an earlier join through the junction table on the same link under the same rule. */
  private shareSameLink(joined: JunctionJoin, same: JunctionJoin, condition: SQL): SharedRow {
    if (joined.present === undefined) return this.refuse(joined.cube, same.cube, joined.table)
    const filtered = !same.preserveUnmatched || joined.preserveUnmatched
    const where = joined.present && !same.present ? this.presentCondition(condition) : undefined
    return this.share(joined.cube, same.cube, joined.table, { filtered, where })
  }

  /** The row of a taken table, which the junction reads under the table's own name. */
  private shareTaken(joined: JunctionJoin, taken: TakenTable, condition: SQL): SharedRow {
    if (joined.present === undefined || (taken.own && taken.row.present === undefined)) {
      return this.refuse(joined.cube, taken.row.cube, joined.table)
    }
    const filtered = taken.own
      ? taken.sameRule
      : (hasRowPreservingJoin(this.plan) || joined.preserveUnmatched) && taken.sameRule
    const where = joined.present && !taken.row.present ? this.presentCondition(condition) : undefined
    return this.share(joined.cube, taken.row.cube, joined.table, { filtered, where })
  }

  /**
   * The entry and its junction with the junction's table read from `joined.alias`.
   * Throws where a second aliased junction would repeat an un-regrouped pre-aggregated total.
   */
  private joinAliased(
    joinCube: JoinCubePlanEntry,
    junction: JunctionTable,
    joined: JunctionJoin,
    same: JunctionJoin | undefined,
    uses: JunctionJoin[]
  ): JoinedJunction {
    const { table, alias } = joined
    const planned = joinCube.junctionTable!
    const repeatsTotal = this.plan.preAggregationCTEs?.some(cte =>
      cte.measures.some(member => !['min', 'max'].includes(cte.cube.measures[member.split('.')[1]]?.type ?? ''))
    )
    if (!same && uses.length > 0 && repeatsTotal) {
      throw new Error(t('server.errors.join.totalsRepeatPerLink', { cubeName: joinCube.cube.name, otherCube: uses[0].cube.name, table }))
    }

    const onAlias = (condition: SQL) => this.onAlias(condition, table, alias, joinCube.cube.name)
    // Only the junction's side of a key moves: the cubes can be on the same table
    const named = (column: AnyColumn) => aliasedTableColumn(column, alias)
    if (!planned.keys) throw new Error(t('server.errors.join.junctionUsedTwice', { cubeName: joinCube.cube.name, table }))
    const { sourceKey, targetKey } = planned.keys
    const fromSource = junction.joinCondition === planned.joinCondition
      ? and(...sourceKey.map(key => compareJoinKey(key.as, key.source, named(key.target))))!
      : onAlias(junction.joinCondition)
    const aliased = {
      ...junction,
      table: aliasedTable(junction.table, alias),
      joinCondition: fromSource,
      securitySql: junction.securitySql && (() => resolveJunctionSecurity(junction.securitySql!, this.context).map(onAlias))
    }
    const sharedRow = same ? this.shareSameLink(joined, same, fromSource) : undefined
    return {
      joinCube: {
        ...joinCube,
        joinCondition: and(...targetKey.map(key => compareJoinKey(key.as, named(key.source), key.target)))!,
        junctionTable: aliased
      },
      junction: aliased,
      sharedRow
    }
  }

  /**
   * The plan's joins, with a cube before the join that reads its table as the junction
   * over the same link, so that both read one row.
   */
  inOrder(): JoinCubePlanEntry[] {
    const joins = [...this.plan.joinCubes]
    for (const join of this.plan.joinCubes) {
      const linked = joins.find(({ cube }) => cube === this.linkedBy(join))
      if (linked && joins.indexOf(linked) > joins.indexOf(join)) {
        joins.splice(joins.indexOf(linked), 1)
        joins.splice(joins.indexOf(join), 0, linked)
      }
    }
    return joins
  }

  /** The cube whose own record is the link of a join through a junction table. */
  private linkedBy({ junctionTable }: JoinCubePlanEntry): Cube | undefined {
    if (!junctionTable) return undefined
    const table = getTableName(junctionTable.table)
    const link = this.parts(junctionTable.joinCondition)
    // Either end can declare this link. The row may already be the
    // primary record, or the source of a reverse join to the junction owner.
    const edge = this.plan.joinCubes.find(join => !join.junctionTable && this.parts(join.joinCondition) === link)
    if (!edge) return undefined
    return this.cubesOn(table).find(cube =>
      (cube === edge.cube || cube.name === edge.link?.from) &&
      relationName(resolveCubeBase(cube, this.context).from) === table)
  }

  /** The plan's cubes that read a table outside a CTE. */
  private cubesOn(table: string): Cube[] {
    const skipped = new Set<string>()
    for (const cte of this.plan.preAggregationCTEs ?? []) {
      skipped.add(cte.cube.name)
      for (const intermediate of cte.intermediateJoins ?? []) {
        if (!intermediate.joinedOutside) skipped.add(intermediate.cube.name)
      }
    }
    return [this.plan.primaryCube, ...this.plan.joinCubes.map(({ cube }) => cube).filter(({ name }) => !skipped.has(name))].filter(cube => {
      const { from, joins = [] } = resolveCubeBase(cube, this.context)
      return [from, ...joins.map(join => join.table)].some(relation => relationName(relation) === table)
    })
  }

  sharedRow(cube: Cube, base: BaseQueryDefinition, joinType: string, condition: SQL): SharedRow | undefined {
    this.refuseNestedJoinsOnTakenTables(cube, base)
    const table = relationName(base.from)
    if (!table) return undefined
    const link = this.parts(condition)
    const rule = this.parts(base.where)
    const present = presence(joinType)
    const before = this.joinedUnder(table)
    this.cubes.push({ table, cube, present, link, rule })

    if (!before.any) return undefined
    if (base.joins?.length || present === undefined) return this.refuse(cube, before.any.cube, table)
    const joining: JoiningTable = { cube, table, present, link, rule, condition }
    if (before.cube) return this.shareCubeRow(joining, before.cube)
    return before.own ? this.shareOwnJoinRow(joining, before.own, base.where) : this.shareJunctionRow(joining, before.junction!)
  }

  /**
   * Refuses a cube whose own joins read a table that another cube reads.
   * The joined cube's own tables are in scope alongside the other cubes.
   * Their joins are nested, so they cannot reuse an outer row.
   */
  private refuseNestedJoinsOnTakenTables(cube: Cube, base: BaseQueryDefinition): void {
    for (const join of base.joins ?? []) {
      const name = relationName(join.table)
      if (!name) continue
      const other = this.cubesOn(name).find(candidate => candidate.name !== cube.name)
      if (other) this.refuse(cube, other, name)
    }
  }

  /** What the query already joined under the name `table`: another cube's table, a join in the primary cube's `sql`, or a junction. */
  private joinedUnder(table: string) {
    const cube = this.cubes.find(joined => joined.table === table)
    const own = this.ownJoins.find(joined => joined.table === table)
    const junction = this.junctions.find(joined => joined.alias === table)
    return { cube, own, junction, any: cube ?? own ?? junction }
  }

  /** Another cube's row on the table, which the join can read only when it is the same record under the same rule. */
  private shareCubeRow(joining: JoiningTable, other: JoinedTable & { rule: string }): SharedRow {
    const { cube, table, link } = joining
    const self = sameRecord(cube)
    const sameRow = other.rule === joining.rule && (other.link === link || (self !== undefined && link === this.parts(self)))
    if (!sameRow || other.present === undefined) return this.refuse(cube, other.cube, table)
    return this.share(cube, other.cube, table, {
      filtered: true,
      where: joining.present && !other.present ? this.presentCondition(joining.condition) : undefined
    })
  }

  /** The row of a join in the primary cube's own `sql` on the table. */
  private shareOwnJoinRow(joining: JoiningTable, own: JoinedTable & { on: SQL }, where: SQL | undefined): SharedRow {
    const { cube, table, condition } = joining
    // The own join must require the whole key and cannot exclude a row
    // that the cube would show. Its rule may already be in the ON clause.
    if (own.present === undefined || this.parts(own.on, condition) !== own.link ||
        this.parts(own.on, condition, where) !== this.parts(condition, where)) {
      return this.refuse(cube, own.cube, table)
    }
    return this.share(cube, own.cube, table, {
      filtered: this.parts(own.on, where) === own.link,
      where: joining.present && !own.present ? this.presentCondition(condition) : undefined
    })
  }

  /** The row of a junction that joined the table under its own name. */
  private shareJunctionRow(joining: JoiningTable, junction: JunctionJoin): SharedRow {
    const { cube, table, link, condition } = joining
    // Teams reached through the junction, then their memberships: the row shows the link that was
    // followed, not every membership of the team, so a total would leave out the others
    const followedLink = junction.targetLink === link && !this.plan.keysDeduplication
    if (junction.link !== link && !followedLink) return this.refuse(cube, junction.cube, table)
    return this.share(cube, junction.cube, table, { filtered: false, where: joining.present ? this.presentCondition(condition) : undefined })
  }

  /** In a plan with a RIGHT or FULL join, a condition in WHERE would also drop the rows that this join keeps. */
  private share(cube: Cube, other: Cube, table: string, row: SharedRow): SharedRow {
    return hasRowPreservingJoin(this.plan) && (!row.filtered || row.where) ? this.refuse(cube, other, table) : row
  }

  private refuse(cube: Cube, other: Cube, table: string): never {
    throw new Error(t('server.errors.join.tableUsedTwice', { cubeName: cube.name, otherCube: other.name, table }))
  }

  /**
   * A condition for WHERE that drops rows where a shared outer join had no match.
   * Rewrites `x = x` to `x IS NOT NULL` because Databend folds `x = x` to TRUE even when `x` is NULL.
   */
  private presentCondition(condition: SQL): SQL {
    const parts = conjuncts(condition)
    let changed = false
    const rewritten = parts.map(part => {
      const sides = comparedColumns(part)
      if (sides && this.render(sql`${sides[0]}`) === this.render(sql`${sides[1]}`)) {
        changed = true
        return isNotNull(sides[0])
      }
      return sql`(${part})`
    })
    if (!changed) return condition
    return rewritten.length === 1 ? rewritten[0] : and(...rewritten)!
  }

  /** The parts of conditions that must all hold, in a fixed order, so that two ways to write them compare equal. */
  private parts(...conditions: Array<SQL | undefined>): string {
    const parts = conditions.flatMap(condition => condition ? conjuncts(condition) : []).map(part => {
      const sides = comparedColumns(part)
      // SQLite uses the left column's collation. Swapping text columns can change which rows pass.
      if (!sides || sqliteKeyCanMatchSeveralRows(sides[0], sides[1], true)) return this.render(part)
      return sides.map(side => this.render(sql`${side}`)).sort().join('=')
    })
    return JSON.stringify([...new Set(parts)].sort())
  }

  private render(condition: SQL): string {
    const { sql: text, params } = this.context.db.select({ one: sql`1` }).from(sql`joined`).where(condition).toSQL()
    return JSON.stringify([text, params.map(paramText)])
  }

  /** `condition` with the columns of `table` read from `alias`. */
  private onAlias(condition: SQL, table: string, alias: string, cubeName: string): SQL {
    const named = new RegExp(`(?<!\\w)${table.replace(/\W/g, '\\$&')}(?!\\w)`, 'i')
    const rename = (chunk: unknown): unknown => {
      if (Array.isArray(chunk)) return chunk.map(rename)
      if (is(chunk, SQL)) return sql.join(chunk.queryChunks.map(rename) as SQL[])
      if (is(chunk, Column)) return getTableName(chunk.table) === table ? aliasedTableColumn(chunk, alias) : chunk
      if (is(chunk, Param)) return chunk
      if (named.test(this.writtenText(chunk))) throw new Error(t('server.errors.join.junctionUsedTwice', { cubeName, table }))
      return chunk
    }
    return rename(condition) as SQL
  }

  /** The SQL text of a chunk that is written as it is, where it can name a table. */
  private writtenText(chunk: unknown): string {
    if (is(chunk, StringChunk)) return chunk.value.join('')
    if (is(chunk, Name)) return chunk.value
    return isSQLWrapper(chunk) ? this.render(sql`${chunk}`) : ''
  }
}

/** Whether a join of this type gives every row of the query a row of the joined table. */
function presence(joinType: string): boolean | undefined {
  return joinType === 'inner' ? true : joinType === 'left' ? false : undefined
}

/** A bound value as text that differs when the values differ. */
function paramText(param: unknown): string {
  if (param instanceof Date) return param.toISOString()
  if (param instanceof Uint8Array) return `bytes ${Array.from(param).join()}`
  return typeof param === 'object' ? JSON.stringify(param) : `${typeof param} ${String(param)}`
}

const isText = (chunk: unknown, text: string) => is(chunk, StringChunk) && chunk.value.join('') === text
const meaningfulChunks = (condition: SQL) => condition.queryChunks.filter(chunk => !isText(chunk, ''))

/** The conditions that Drizzle's `and()` joined, however deep. */
function conjuncts(condition: SQL): SQL[] {
  const chunks = meaningfulChunks(condition)
  const inner = isText(chunks[0], '(') && isText(chunks[2], ')') && chunks.length === 3 ? chunks[1] : chunks.length === 1 ? chunks[0] : undefined
  if (is(inner, SQL)) return conjuncts(inner)
  const parts = chunks.filter((chunk): chunk is SQL => is(chunk, SQL))
  const joinedByAnd = parts.length > 1 && chunks.every((chunk, index) => index % 2 === 0 ? is(chunk, SQL) : isText(chunk, ' and '))
  return joinedByAnd ? parts.flatMap(conjuncts) : [condition]
}

/** The two columns of `a = b`, which means the same as `b = a`. */
function comparedColumns(condition: SQL): Column[] | undefined {
  const [left, operator, right, ...rest] = meaningfulChunks(condition).map(wrappedColumn)
  return is(left, Column) && isText(operator, ' = ') && is(right, Column) && rest.length === 0 ? [left, right] : undefined
}

/** The column in `sql`${column}``, or the chunk itself. */
function wrappedColumn(chunk: unknown): unknown {
  const inner = is(chunk, SQL) ? meaningfulChunks(chunk) : []
  return inner.length === 1 ? wrappedColumn(inner[0]) : chunk
}

/** The condition of a join from a cube's record to itself, such as `users.id = users.id`. */
function sameRecord(cube: Cube): SQL | undefined {
  const keys = Object.values(cube.dimensions).filter(dimension => dimension.primaryKey).map(dimension => dimension.sql)
  if (keys.length === 0) return undefined
  return and(...keys.map(key => is(key, Column) ? eq(key, key) : sql`false`))
}
