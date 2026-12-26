/**
 * A cube whose own `sql` holds raw SQL that ends in a comment, in the condition of a join or as a table. The comment must not hide what follows it: the
 * cube's access rule, and in a report over two cubes also the condition of the join between them.
 *
 *   owner           records of tenant 1    records of tenant 2
 *   Ann             10, kind k1            700, kind k2
 *   Bea             20, kind k2            none
 *   Cy              none                   none
 *   Zed, tenant 2   none                   500, kind k1
 *
 * Tenant 1 asks. All rows are counted by hand from this table.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { integer, pgTable, varchar } from 'drizzle-orm/pg-core'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, CubeJoin, SemanticQuery } from '../src/server/types'
import { openOwnTables, ownTablesEngine, type OwnTables } from './helpers/own-tables'

const engine = ownTablesEngine()

const name = () => varchar('name', { length: 5 })
const owners = pgTable('oc_owners', { id: integer('id'), org: integer('org'), name: name() })
const kinds = pgTable('oc_kinds', { id: integer('id'), name: name() })
const records = pgTable('oc_records', { id: integer('id'), org: integer('org'), kindId: integer('kind_id'), ownerId: integer('owner_id'), amount: integer('amount') })

const STATEMENTS = [
  'CREATE TABLE oc_owners (id INTEGER, org INTEGER, name VARCHAR(5))', 'CREATE TABLE oc_kinds (id INTEGER, name VARCHAR(5))',
  'CREATE TABLE oc_records (id INTEGER, org INTEGER, kind_id INTEGER, owner_id INTEGER, amount INTEGER)',
  "INSERT INTO oc_owners VALUES (1, 1, 'Ann'), (2, 1, 'Bea'), (3, 1, 'Cy'), (4, 2, 'Zed')", "INSERT INTO oc_kinds VALUES (1, 'k1'), (2, 'k2')",
  'INSERT INTO oc_records VALUES (1, 1, 1, 1, 10), (2, 1, 2, 2, 20), (3, 2, 1, 4, 500), (4, 2, 2, 1, 700)'
]

const RULES = {
  // Without a bound value, a database that counts these can't notice that the rule is gone
  'a rule without a bound value': (org: AnyColumn): SQL => sql`${org} = 1`,
  'a rule with a bound value': (org: AnyColumn): SQL => eq(org, 1)
}
type Link = { joinType?: CubeJoin['sqlJoinType']; as?: CubeJoin['on'][number]['as']; on?: SQL; from?: SQL | typeof records; table?: SQL | typeof kinds; alone?: boolean }

function cubes(rule: (org: AnyColumn) => SQL, { joinType, as, on = sql`${records.kindId} = ${kinds.id} -- the kind`, from = records, table = kinds, alone }: Link): Map<string, Cube> {
  return new Map([
    defineCube('Owners', {
      sql: () => ({ from: owners, where: rule(owners.org) }), measures: {},
      dimensions: { id: { name: 'id', type: 'number', sql: owners.id, primaryKey: true }, name: { name: 'name', type: 'string', sql: owners.name } },
      joins: { Records: { targetCube: 'Records', relationship: 'hasMany', ...(joinType && { sqlJoinType: joinType }), on: [{ source: owners.id, target: records.ownerId, ...(as && { as }) }] } }
    }),
    defineCube('Records', {
      sql: () => ({ from, joins: alone ? [] : [{ table, type: 'inner', on }], where: rule(records.org) }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: records.id, primaryKey: true }, kind: { name: 'kind', type: 'string', sql: kinds.name },
        amount: { name: 'amount', type: 'number', sql: records.amount }
      },
      measures: { sum: { name: 'sum', type: 'sum', sql: records.amount } }
    })
  ].map(cube => [cube.name, cube]))
}

const as = (owner: AnyColumn, record: AnyColumn) => sql`${owner} = ${record}`
const AMOUNTS: SemanticQuery = { dimensions: ['Owners.name', 'Records.amount'] }, SUMS: SemanticQuery = { dimensions: ['Owners.name'], measures: ['Records.sum'] }

const RAW = { from: sql`${records} -- the records`, table: sql`${kinds} -- the kinds` }

const REPORTS: [string, Link, SemanticQuery, string[]][] = [
  ['the sum of all records', {}, { measures: ['Records.sum'] }, ['30']],
  ['the sum of each kind', {}, { dimensions: ['Records.kind'], measures: ['Records.sum'] }, ['k1 10', 'k2 20']],
  ['the records of each owner', {}, AMOUNTS, ['Ann 10', 'Bea 20', 'Cy -']],
  ['the records of each owner who has some', { joinType: 'inner' }, AMOUNTS, ['Ann 10', 'Bea 20']],
  ['the records of each owner, with a comparison of its own', { as }, AMOUNTS, ['Ann 10', 'Bea 20', 'Cy -']],
  ['the records of each owner who has some, with a comparison of its own', { joinType: 'inner', as }, AMOUNTS, ['Ann 10', 'Bea 20']],
  ['the sum of each owner', {}, SUMS, ['Ann 10', 'Bea 20', 'Cy -']],
  ['the sum of all records, with tables that end in a comment', RAW, { measures: ['Records.sum'] }, ['30']],
  ['the records of each owner, with tables that end in a comment', RAW, AMOUNTS, ['Ann 10', 'Bea 20', 'Cy -']],
  ['the sum of each owner, with tables that end in a comment', RAW, SUMS, ['Ann 10', 'Bea 20', 'Cy -']]
]

describe.skipIf(engine === undefined)('A join in a cube\'s own sql that ends in a comment', () => {
  let own: OwnTables
  beforeAll(async () => { own = await openOwnTables(['oc_owners', 'oc_kinds', 'oc_records'], STATEMENTS) })
  afterAll(async () => { await own?.close() })

  describe.each(Object.entries(RULES))('with %s', (_rule, rule) => {
    it.each(REPORTS)('shows %s', async (_report, link, query, expected) => {
      const { data } = await new QueryExecutor(own.executor).execute(cubes(rule, link), query, {})
      const rows = data.map(row => [...query.dimensions ?? [], ...query.measures ?? []].map(member => row[member] === null ? '-' : Number.isNaN(Number(row[member])) ? row[member] : Number(row[member])).join(' '))
      expect(rows.sort()).toEqual(expected)
    })
  })

  // Without the refusal, the open comment would end in the comment of the access rule and hide the rule
  describe.each(['/* not closed', ';'])('refuses a condition that ends in "%s"', end => {
    const rule = (org: AnyColumn) => sql`${org} = 1 /* the tenant */`
    const condition = (a: AnyColumn, b: AnyColumn) => sql`${a} = ${b} ${sql.raw(end)}`
    it.each<[string, Link, SemanticQuery]>([
      ['in the cube\'s own join', { on: condition(records.kindId, kinds.id) }, { measures: ['Records.sum'] }],
      ['in the comparison of a join between cubes', { as: condition }, AMOUNTS]
    ])('%s', async (_place, link, query) => {
      await expect(new QueryExecutor(own.executor).execute(cubes(rule, link), query, {})).rejects.toThrow()
    })
  })

  // A database without comments inside comments ends this one behind the table and can run the report
  it.each<[string, Link]>([
    // Without a join of its own, whose condition would end the comment too
    ['from', { from: sql`${records} /* not closed`, alone: true }],
    ['table of the cube\'s own join', { table: sql`${kinds} /* not closed` }]
  ])('gives the right sum or an error when a comment in the %s is not closed', async (_place, link) => {
    const report = new QueryExecutor(own.executor).execute(cubes(org => sql`${org} = 1`, link), { measures: ['Records.sum'] }, {})
    expect(['30', 'refused']).toContain(await report.then(({ data }) => String(Number(data[0]['Records.sum'])), () => 'refused'))
  })
})
