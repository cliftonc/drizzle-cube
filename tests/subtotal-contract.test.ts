import Database from 'better-sqlite3'
import { eq, sql, type AnyColumn } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'

const offices = sqliteTable('offices', { id: integer('id').primaryKey(), org: integer('org'), city: text('city') })
const staff = sqliteTable('staff', { id: integer('id').primaryKey(), org: integer('org'), office: integer('office'), pay: integer('pay') })
const tags = sqliteTable('tags', { office: integer('office'), category: text('category') })
const shifts = sqliteTable('shifts', { person: integer('person'), hours: integer('hours') })
const rates = sqliteTable('rates', { id: integer('id').primaryKey(), org: integer('org'), rate: integer('rate') })
const db = new Database(':memory:')
const context = { org: 1 }
beforeAll(() => {
  db.exec(`
    CREATE TABLE offices (id INTEGER PRIMARY KEY, org INTEGER, city TEXT);
    CREATE TABLE staff (id INTEGER PRIMARY KEY, org INTEGER, office INTEGER, pay INTEGER);
    CREATE TABLE tags (office INTEGER, category TEXT);
    CREATE TABLE shifts (person INTEGER, hours INTEGER);
    CREATE TABLE rates (id INTEGER PRIMARY KEY, org INTEGER, rate INTEGER);
    INSERT INTO offices VALUES (1,1,'East'),(2,1,'East'),(3,2,'West');
    INSERT INTO staff VALUES (1,1,1,20),(2,1,1,30),(3,1,2,30),(4,1,2,40),(5,1,2,50),(6,2,1,1000);
    INSERT INTO tags VALUES (1,'Group'),(1,'Group'),(2,'Group');
    INSERT INTO shifts VALUES (1,5),(1,7);
    INSERT INTO rates VALUES (1,1,7),(2,1,9),(3,2,13);
  `)
})
afterAll(() => { db.close() })
const key = (sql: AnyColumn) => ({ name: 'id', type: 'number' as const, sql, primaryKey: true })
function compiler(detail = false) {
  const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
  layer.registerCube(defineCube('Offices', {
    sql: ctx => ({
      from: offices, where: eq(offices.org, ctx.securityContext.org as number),
      joins: [{ table: tags, type: 'left', on: eq(offices.id, tags.office) }]
    }),
    joins: {
      Staff: { targetCube: 'Staff', relationship: 'hasMany', on: [{ source: offices.id, target: staff.office }] },
      Rates: { targetCube: 'Rates', relationship: 'hasOne', on: [{ source: offices.id, target: rates.id }] }
    },
    dimensions: {
      id: key(offices.id), city: { name: 'city', type: 'string', sql: offices.city },
      category: { name: 'category', type: 'string', sql: tags.category }
    },
    measures: {}
  }))
  layer.registerCube(defineCube('Staff', {
    sql: ctx => ({
      from: staff, where: eq(staff.org, ctx.securityContext.org as number),
      joins: detail ? [{ table: shifts, type: 'inner', on: eq(staff.id, shifts.person) }] : []
    }),
    dimensions: { id: key(staff.id), hours: { name: 'hours', type: 'number', sql: shifts.hours } },
    measures: {
      people: { name: 'people', type: 'countDistinct', sql: staff.id },
      count: { name: 'count', type: 'count', sql: staff.id },
      custom: { name: 'custom', type: 'number', sql: sql`count(${staff.id})` },
      pay: { name: 'pay', type: 'sum', sql: staff.pay },
      worked: { name: 'worked', type: 'sum', sql: shifts.hours },
      average: { name: 'average', type: 'avg', sql: shifts.hours }
    }
  }))
  layer.registerCube(defineCube('Rates', {
    sql: ctx => ({ from: rates, where: eq(rates.org, ctx.securityContext.org as number) }),
    dimensions: { id: key(rates.id) },
    measures: { rate: { name: 'rate', type: 'sum', sql: rates.rate } }
  }))
  return layer
}

it('does not count staff twice for repeated tags in the same category', async () => {
  const { data } = await compiler().execute({ dimensions: ['Offices.category'], measures: ['Staff.count'] }, context)
  expect(data).toEqual([{ 'Offices.category': 'Group', 'Staff.count': 5 }])
})

it('keeps a custom count when a sum is added across offices', async () => {
  const layer = compiler()
  for (const measures of [['Staff.custom'], ['Staff.custom', 'Staff.pay']]) {
    const { data } = await layer.execute({ dimensions: ['Offices.city'], measures }, context)
    expect(data.map(row => row['Staff.custom'])).toEqual([5])
  }
})

it('counts one person across two outcomes of a filter on their shifts', async () => {
  const layer = compiler(true)
  for (const extra of [[], ['Staff.average']]) {
    const { data } = await layer.execute({
      dimensions: ['Offices.id'], measures: ['Staff.people', 'Staff.worked', ...extra],
      filters: [{ or: [
        { member: 'Offices.id', operator: 'equals', values: [1] },
        { member: 'Staff.hours', operator: 'equals', values: [5] }
      ] }]
    }, context)
    expect(data.map(row => [row['Offices.id'], row['Staff.people'], row['Staff.worked']])).toEqual([[1, 1, 12]])
  }
})

it('preserves raw rows with the same city in an ungrouped hasOne report', async () => {
  const { data } = await compiler().execute({
    dimensions: ['Offices.city'], measures: ['Rates.rate'], ungrouped: true, order: { 'Rates.rate': 'asc' }
  }, context)
  expect(data.map(row => [row['Offices.city'], row['Rates.rate']])).toEqual([['East', 7], ['East', 9]])
})
