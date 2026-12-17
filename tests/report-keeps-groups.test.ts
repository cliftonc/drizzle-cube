import { afterAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { Cube, SemanticQuery } from '../src/server/types'

const companies = sqliteTable('companies', { id: integer('id').primaryKey(), name: text('name').notNull() })
const customers = sqliteTable('customers', { id: integer('id').primaryKey(), companyId: integer('company_id').notNull(), name: text('name').notNull() })
const projects = sqliteTable('projects', { id: integer('id').primaryKey(), companyId: integer('company_id').notNull(), name: text('name').notNull() })
const requests = sqliteTable('requests', {
  id: integer('id').primaryKey(), companyId: integer('company_id').notNull(), customerId: integer('customer_id').notNull(),
  projectId: integer('project_id').notNull(), label: text('label')
})
const staff = sqliteTable('staff', { id: integer('id').primaryKey(), companyId: integer('company_id').notNull(), role: text('role').notNull() })
const items = sqliteTable('items', { id: integer('id').primaryKey(), requestId: integer('request_id').notNull() })
const parts = sqliteTable('parts', { id: integer('id').primaryKey(), itemId: integer('item_id').notNull() })
const files = sqliteTable('files', { id: integer('id').primaryKey(), requestId: integer('request_id'), name: text('name').notNull() })
const calls = sqliteTable('calls', { id: integer('id').primaryKey(), customerId: integer('customer_id').notNull(), vanId: integer('van_id').notNull() })
const visits = sqliteTable('visits', { id: integer('id').primaryKey(), customerId: integer('customer_id').notNull(), vanId: integer('van_id').notNull() })
const vans = sqliteTable('vans', { id: integer('id').primaryKey() })

/**
 * Two customers of one company, which has two members of staff. North has two requests for the bridge project,
 * with two items and one. South has no request, so no project. One file belongs to the first request, one to none.
 */
const sqlite = new Database(':memory:')
sqlite.exec(`
  create table companies (id integer primary key, name text not null);
  create table customers (id integer primary key, company_id integer not null, name text not null);
  create table projects (id integer primary key, company_id integer not null, name text not null);
  create table requests (id integer primary key, company_id integer not null, customer_id integer not null, project_id integer not null, label text);
  create table staff (id integer primary key, company_id integer not null, role text not null);
  create table items (id integer primary key, request_id integer not null);
  create table parts (id integer primary key, item_id integer not null);
  create table files (id integer primary key, request_id integer, name text not null);
  insert into companies values (1, 'Acme');
  insert into customers values (1, 1, 'North'), (2, 1, 'South');
  insert into projects values (1, 1, 'Bridge');
  insert into requests values (1, 1, 1, 1, null), (2, 1, 1, 1, null);
  insert into staff values (1, 1, 'admin'), (2, 1, 'viewer');
  insert into items values (1, 1), (2, 1), (3, 2);
  insert into parts values (1, 1), (2, 1), (3, 2);
  insert into files values (1, 1, 'assigned'), (2, null, 'unassigned');
`)
afterAll(() => { sqlite.close() })

const id = (column: AnySQLiteColumn) => ({ name: 'id', type: 'number' as const, sql: column, primaryKey: true })
const count = (column: AnySQLiteColumn) => ({ count: { name: 'count', type: 'count' as const, sql: column } })

const companiesCube: Cube = defineCube('Companies', {
  sql: () => ({ from: companies }),
  joins: { staff: { targetCube: () => staffCube, relationship: 'hasMany', on: [{ source: companies.id, target: staff.companyId }] } },
  dimensions: { id: id(companies.id), name: { name: 'name', type: 'string', sql: companies.name } },
  measures: count(companies.id)
})
const customersCube: Cube = defineCube('Customers', {
  sql: () => ({ from: customers }),
  joins: { company: { targetCube: () => companiesCube, relationship: 'belongsTo', on: [{ source: customers.companyId, target: companies.id }], preferredFor: ['Companies'] } },
  dimensions: { id: id(customers.id), name: { name: 'name', type: 'string', sql: customers.name } },
  measures: count(customers.id)
})
const projectsCube: Cube = defineCube('Projects', {
  sql: () => ({ from: projects }),
  joins: {
    company: { targetCube: () => companiesCube, relationship: 'belongsTo', on: [{ source: projects.companyId, target: companies.id }], preferredFor: ['Companies'] },
    customers: {
      targetCube: () => customersCube, relationship: 'belongsToMany', sqlJoinType: 'inner', preferredFor: ['Customers'],
      on: [{ source: projects.id, target: requests.projectId }],
      through: {
        table: requests,
        sourceKey: [{ source: projects.id, target: requests.projectId }],
        targetKey: [{ source: requests.customerId, target: customers.id }]
      }
    }
  },
  dimensions: { id: id(projects.id), name: { name: 'name', type: 'string', sql: projects.name } },
  measures: count(projects.id)
})
const requestsCube: Cube = defineCube('Requests', {
  sql: () => ({ from: requests }),
  joins: {
    company: { targetCube: () => companiesCube, relationship: 'belongsTo', on: [{ source: requests.companyId, target: companies.id }], preferredFor: ['Companies'] },
    customer: { targetCube: () => customersCube, relationship: 'belongsTo', on: [{ source: requests.customerId, target: customers.id }], preferredFor: ['Customers'] },
    items: { targetCube: () => itemsCube, relationship: 'hasMany', on: [{ source: requests.id, target: items.requestId }] }
  },
  dimensions: {
    id: id(requests.id),
    __record_0: { name: '__record_0', type: 'number', sql: requests.companyId },
    label: { name: 'label', type: 'string', sql: sql`(select r.label from requests r where r.id = ${requests.id})`, correlatesOn: requests.id }
  },
  measures: count(requests.id)
})
const staffCube: Cube = defineCube('Staff', {
  sql: () => ({ from: staff }),
  joins: { company: { targetCube: () => companiesCube, relationship: 'belongsTo', on: [{ source: staff.companyId, target: companies.id }], preferredFor: ['Companies'] } },
  dimensions: { id: id(staff.id), role: { name: 'role', type: 'string', sql: staff.role } },
  measures: count(staff.id)
})
const itemsCube: Cube = defineCube('Items', {
  sql: () => ({ from: items }),
  joins: {
    request: { targetCube: () => requestsCube, relationship: 'belongsTo', on: [{ source: items.requestId, target: requests.id }] },
    parts: { targetCube: () => partsCube, relationship: 'hasMany', on: [{ source: items.id, target: parts.itemId }] }
  },
  dimensions: { id: id(items.id) },
  measures: count(items.id)
})
const partsCube: Cube = defineCube('Parts', {
  sql: () => ({ from: parts }),
  dimensions: { id: id(parts.id) },
  measures: count(parts.id)
})
const filesCube: Cube = defineCube('Files', {
  sql: () => ({ from: files }),
  joins: { request: { targetCube: () => requestsCube, relationship: 'belongsTo', on: [{ source: files.requestId, target: requests.id }] } },
  dimensions: { id: id(files.id), name: { name: 'name', type: 'string', sql: files.name } },
  measures: count(files.id)
})
const vansCube: Cube = defineCube('Vans', {
  sql: () => ({ from: vans }),
  dimensions: { id: id(vans.id) },
  measures: count(vans.id)
})
const callsCube: Cube = defineCube('Calls', {
  sql: () => ({ from: calls }),
  joins: {
    customer: { targetCube: () => customersCube, relationship: 'belongsTo', on: [{ source: calls.customerId, target: customers.id }] },
    van: { targetCube: () => vansCube, relationship: 'belongsTo', on: [{ source: calls.vanId, target: vans.id }] }
  },
  dimensions: { id: id(calls.id) },
  measures: count(calls.id)
})
const visitsCube: Cube = defineCube('Visits', {
  sql: () => ({ from: visits }),
  joins: {
    customer: { targetCube: () => customersCube, relationship: 'belongsTo', on: [{ source: visits.customerId, target: customers.id }], preferredFor: ['Customers'] },
    van: { targetCube: () => vansCube, relationship: 'belongsTo', on: [{ source: visits.vanId, target: vans.id }] }
  },
  dimensions: { id: id(visits.id) },
  measures: count(visits.id)
})

const layer = new SemanticLayerCompiler({ drizzle: drizzle(sqlite), engineType: 'sqlite' })
for (const cube of [companiesCube, customersCube, projectsCube, requestsCube, staffCube, itemsCube, partsCube, filesCube, vansCube, callsCube, visitsCube]) layer.registerCube(cube)
const load = async (query: SemanticQuery) => (await layer.execute(query, {})).data

describe('a report keeps the groups its own links give it', () => {
  it('reaches a company\'s staff through the customer\'s own company, not through a project', async () => {
    expect(await load({ measures: ['Staff.count'], dimensions: ['Customers.name'], order: { 'Customers.name': 'asc' } })).toEqual([
      { 'Customers.name': 'North', 'Staff.count': 2 },
      { 'Customers.name': 'South', 'Staff.count': 2 }
    ])
  })

  it('keeps the link that prefers the customer when two routes are equally short', () => {
    const { joinPaths } = layer.analyzeQuery({ measures: ['Vans.count'], dimensions: ['Customers.name'] }, {})
    expect(joinPaths.map(({ path }) => path?.map(step => step.toCube))).toEqual([['Visits', 'Vans']])
  })

  it('joins no cube that the query and its routes do not read', async () => {
    const query: SemanticQuery = {
      measures: ['Companies.count'], dimensions: ['Customers.name', 'Staff.role'], order: { 'Customers.name': 'asc', 'Staff.role': 'asc' }
    }
    expect(await load(query)).toEqual(['North', 'South'].flatMap(name => ['admin', 'viewer'].map(role => (
      { 'Customers.name': name, 'Staff.role': role, 'Companies.count': 1 }
    ))))
    expect((await layer.dryRun(query, {})).sql).not.toMatch(/"(?:projects|requests)"/)
  })

  it('keeps a customer without a project when only a filter reads the staff', async () => {
    expect(await load({
      measures: ['Companies.count'], dimensions: ['Customers.name'], order: { 'Customers.name': 'asc' },
      filters: [{ member: 'Staff.role', operator: 'equals', values: ['admin'] }]
    })).toEqual([{ 'Customers.name': 'North', 'Companies.count': 1 }, { 'Customers.name': 'South', 'Companies.count': 1 }])
  })

  it('keeps each record apart when two facts share a dimension that reads its record', async () => {
    const rows = await load({ measures: ['Items.count', 'Files.count'], dimensions: ['Requests.label'] })
    expect(rows.map(row => [row['Requests.label'], row['Items.count'], row['Files.count']]).sort()).toEqual([[null, 1, 0], [null, 2, 1]])
  })

  it('does not replace a declared dimension with the key used to merge records', async () => {
    const rows = await load({ measures: ['Items.count', 'Files.count'], dimensions: ['Requests.label', 'Requests.__record_0'] })
    expect(rows.map(row => row['Requests.__record_0'])).toEqual([1, 1])
  })

  it('shows zero for a file without a request when the request only leads to the measure', async () => {
    expect(await load({ measures: ['Items.count'], dimensions: ['Files.name'], order: { 'Files.name': 'asc' } })).toEqual([
      { 'Files.name': 'assigned', 'Items.count': 2 },
      { 'Files.name': 'unassigned', 'Items.count': 0 }
    ])
    expect(await load({ measures: ['Parts.count'], dimensions: ['Files.name'], order: { 'Files.name': 'asc' } })).toEqual([
      { 'Files.name': 'assigned', 'Parts.count': 3 },
      { 'Files.name': 'unassigned', 'Parts.count': 0 }
    ])
  })
})
