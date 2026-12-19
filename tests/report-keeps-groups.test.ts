import { afterAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { eq, sql, type Table } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { Cube, SemanticQuery } from '../src/server/types'

const org1 = { organisationId: 1 }
const record = () => ({ id: integer('id').primaryKey(), organisationId: integer('organisation_id').notNull() })
const forOrganisation = (from: Table & { organisationId: AnySQLiteColumn }): Cube['sql'] => ({ securityContext }) => ({
  from, where: eq(from.organisationId, Number(securityContext.organisationId))
})

const companies = sqliteTable('companies', { ...record(), name: text('name').notNull() })
const customers = sqliteTable('customers', { ...record(), companyId: integer('company_id').notNull(), name: text('name').notNull() })
const projects = sqliteTable('projects', { ...record(), companyId: integer('company_id').notNull(), name: text('name').notNull() })
const requests = sqliteTable('requests', {
  ...record(), companyId: integer('company_id').notNull(), customerId: integer('customer_id').notNull(),
  projectId: integer('project_id').notNull(), label: text('label')
})
const staff = sqliteTable('staff', { ...record(), companyId: integer('company_id').notNull(), role: text('role').notNull() })
const items = sqliteTable('items', { ...record(), requestId: integer('request_id').notNull() })
const parts = sqliteTable('parts', { ...record(), itemId: integer('item_id').notNull() })
const files = sqliteTable('files', { ...record(), requestId: integer('request_id'), name: text('name').notNull() })
const calls = sqliteTable('calls', { ...record(), customerId: integer('customer_id').notNull(), vanId: integer('van_id').notNull() })
const visits = sqliteTable('visits', { ...record(), customerId: integer('customer_id').notNull(), vanId: integer('van_id').notNull() })
const vans = sqliteTable('vans', record())

/**
 * Two customers of one company, which has two members of staff. North has two requests for the bridge project,
 * with two items and one. South has no request, so no project. One file belongs to the first request, one to none.
 */
const visible = `
  create table companies (id integer primary key, organisation_id integer not null, name text not null);
  create table customers (id integer primary key, organisation_id integer not null, company_id integer not null, name text not null);
  create table projects (id integer primary key, organisation_id integer not null, company_id integer not null, name text not null);
  create table requests (id integer primary key, organisation_id integer not null, company_id integer not null, customer_id integer not null, project_id integer not null, label text);
  create table staff (id integer primary key, organisation_id integer not null, company_id integer not null, role text not null);
  create table items (id integer primary key, organisation_id integer not null, request_id integer not null);
  create table parts (id integer primary key, organisation_id integer not null, item_id integer not null);
  create table files (id integer primary key, organisation_id integer not null, request_id integer, name text not null);
  insert into companies values (1, 1, 'Acme');
  insert into customers values (1, 1, 1, 'North'), (2, 1, 1, 'South');
  insert into projects values (1, 1, 1, 'Bridge');
  insert into requests values (1, 1, 1, 1, 1, null), (2, 1, 1, 1, 1, null);
  insert into staff values (1, 1, 1, 'admin'), (2, 1, 1, 'viewer');
  insert into items values (1, 1, 1), (2, 1, 1), (3, 1, 2);
  insert into parts values (1, 1, 1), (2, 1, 1), (3, 1, 2);
  insert into files values (1, 1, 1, 'assigned'), (2, 1, null, 'unassigned');
`

// Different primary keys, but shared join targets. Hidden facts would change both request totals.
const otherOrganisation = `
  insert into companies values (2, 2, 'Other');
  insert into customers values (3, 2, 1, 'West');
  insert into projects values (2, 2, 1, 'Station');
  insert into requests values (3, 2, 1, 2, 1, 'hidden');
  insert into staff values (3, 2, 1, 'editor');
  insert into items values (4, 2, 1), (5, 2, 3);
  insert into parts values (4, 2, 1);
  insert into files values (3, 2, 2, 'hidden'), (4, 2, 3, 'other');
`

const id = (column: AnySQLiteColumn) => ({ name: 'id', type: 'number' as const, sql: column, primaryKey: true })
const count = (column: AnySQLiteColumn) => ({ count: { name: 'count', type: 'count' as const, sql: column } })

const companiesCube: Cube = defineCube('Companies', {
  sql: forOrganisation(companies),
  joins: { staff: { targetCube: () => staffCube, relationship: 'hasMany', on: [{ source: companies.id, target: staff.companyId }] } },
  dimensions: { id: id(companies.id), name: { name: 'name', type: 'string', sql: companies.name } },
  measures: count(companies.id)
})
const customersCube: Cube = defineCube('Customers', {
  sql: forOrganisation(customers),
  joins: { company: { targetCube: () => companiesCube, relationship: 'belongsTo', on: [{ source: customers.companyId, target: companies.id }], preferredFor: ['Companies'] } },
  dimensions: { id: id(customers.id), name: { name: 'name', type: 'string', sql: customers.name } },
  measures: count(customers.id)
})
const projectsCube: Cube = defineCube('Projects', {
  sql: forOrganisation(projects),
  joins: {
    company: { targetCube: () => companiesCube, relationship: 'belongsTo', on: [{ source: projects.companyId, target: companies.id }], preferredFor: ['Companies'] },
    customers: {
      targetCube: () => customersCube, relationship: 'belongsToMany', sqlJoinType: 'inner', preferredFor: ['Customers'],
      on: [{ source: projects.id, target: requests.projectId }],
      through: {
        table: requests,
        sourceKey: [{ source: projects.id, target: requests.projectId }],
        targetKey: [{ source: requests.customerId, target: customers.id }],
        securitySql: ctx => eq(requests.organisationId, Number(ctx.organisationId))
      }
    }
  },
  dimensions: { id: id(projects.id), name: { name: 'name', type: 'string', sql: projects.name } },
  measures: count(projects.id)
})
const requestsCube: Cube = defineCube('Requests', {
  sql: forOrganisation(requests),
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
  sql: forOrganisation(staff),
  joins: { company: { targetCube: () => companiesCube, relationship: 'belongsTo', on: [{ source: staff.companyId, target: companies.id }], preferredFor: ['Companies'] } },
  dimensions: { id: id(staff.id), role: { name: 'role', type: 'string', sql: staff.role } },
  measures: count(staff.id)
})
const itemsCube: Cube = defineCube('Items', {
  sql: forOrganisation(items),
  joins: {
    request: { targetCube: () => requestsCube, relationship: 'belongsTo', on: [{ source: items.requestId, target: requests.id }] },
    parts: { targetCube: () => partsCube, relationship: 'hasMany', on: [{ source: items.id, target: parts.itemId }] }
  },
  dimensions: { id: id(items.id) },
  measures: count(items.id)
})
const partsCube: Cube = defineCube('Parts', {
  sql: forOrganisation(parts),
  dimensions: { id: id(parts.id) },
  measures: count(parts.id)
})
const filesCube: Cube = defineCube('Files', {
  sql: forOrganisation(files),
  joins: { request: { targetCube: () => requestsCube, relationship: 'belongsTo', on: [{ source: files.requestId, target: requests.id }] } },
  dimensions: { id: id(files.id), name: { name: 'name', type: 'string', sql: files.name } },
  measures: count(files.id)
})
const vansCube: Cube = defineCube('Vans', {
  sql: forOrganisation(vans),
  dimensions: { id: id(vans.id) },
  measures: count(vans.id)
})
const callsCube: Cube = defineCube('Calls', {
  sql: forOrganisation(calls),
  joins: {
    customer: { targetCube: () => customersCube, relationship: 'belongsTo', on: [{ source: calls.customerId, target: customers.id }] },
    van: { targetCube: () => vansCube, relationship: 'belongsTo', on: [{ source: calls.vanId, target: vans.id }] }
  },
  dimensions: { id: id(calls.id) },
  measures: count(calls.id)
})
const visitsCube: Cube = defineCube('Visits', {
  sql: forOrganisation(visits),
  joins: {
    customer: { targetCube: () => customersCube, relationship: 'belongsTo', on: [{ source: visits.customerId, target: customers.id }], preferredFor: ['Customers'] },
    van: { targetCube: () => vansCube, relationship: 'belongsTo', on: [{ source: visits.vanId, target: vans.id }] }
  },
  dimensions: { id: id(visits.id) },
  measures: count(visits.id)
})

it('keeps the customer company and the requested supplier separate when both keys are called company_id', async () => {
  const suppliers = sqliteTable('suppliers', record())
  const sqlite = new Database(':memory:')
  try {
    // Customer 1 belongs to company 1 but sends requests to companies 7 and 8.
    sqlite.exec(visible + `
      create table suppliers (id integer primary key, organisation_id integer);
      insert into suppliers values (7, 1), (8, 1);
      update requests set company_id = id + 6;
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(sqlite), engineType: 'sqlite' })
    layer.registerCube(defineCube('Companies', {
      sql: forOrganisation(companies), dimensions: { id: id(companies.id) }, measures: {},
      joins: { customers: { targetCube: 'Customers', relationship: 'hasMany', on: [
        { source: companies.id, target: customers.companyId },
        { source: companies.organisationId, target: customers.organisationId }
      ] } }
    }))
    layer.registerCube(defineCube('Customers', {
      sql: forOrganisation(customers), dimensions: { id: id(customers.id) }, measures: {},
      joins: { requests: { targetCube: 'Requests', relationship: 'hasMany', on: [{ source: customers.id, target: requests.customerId }] } }
    }))
    layer.registerCube(defineCube('Requests', {
      sql: forOrganisation(requests), dimensions: { id: id(requests.id) },
      measures: { latest: { name: 'latest', type: 'max', sql: requests.id } },
      joins: { supplier: { targetCube: 'Suppliers', relationship: 'belongsTo', on: [{ source: requests.companyId, target: suppliers.id }] } }
    }))
    layer.registerCube(defineCube('Suppliers', { sql: forOrganisation(suppliers), dimensions: { id: id(suppliers.id) }, measures: {} }))
    const { data } = await layer.execute({
      dimensions: ['Companies.id', 'Suppliers.id'], measures: ['Requests.latest'], order: { 'Suppliers.id': 'asc' }
    }, org1)
    expect(data).toEqual([
      { 'Companies.id': 1, 'Suppliers.id': 7, 'Requests.latest': 1 },
      { 'Companies.id': 1, 'Suppliers.id': 8, 'Requests.latest': 2 }
    ])
  } finally {
    sqlite.close()
  }
})

it('uses the preferred team of the job when rerouting a client subtotal, in either declaration order', async () => {
  const teams = sqliteTable('teams', record())
  const clients = sqliteTable('clients', { ...record(), team: integer('team') })
  const jobs = sqliteTable('jobs', { ...record(), client: integer('client'), team: integer('team'), assigned: integer('assigned') })
  const teamOf = (source: AnySQLiteColumn) => ({
    targetCube: 'Teams', relationship: 'belongsTo' as const, on: [{ source, target: teams.id }]
  })
  const defaultTeam = teamOf(jobs.team)
  const assigned = { ...teamOf(jobs.assigned), preferredFor: ['Teams'] }
  const sqlite = new Database(':memory:')
  try {
    sqlite.exec(`
      create table teams (id integer primary key, organisation_id integer);
      create table clients (id integer primary key, organisation_id integer, team integer);
      create table jobs (id integer primary key, organisation_id integer, client integer, team integer, assigned integer);
      insert into teams values (20, 1), (21, 1), (30, 1);
      insert into clients values (1, 1, 30);
      insert into jobs values (10, 1, 1, 20, 21), (11, 2, 1, 21, 20);
    `)
    for (const joins of [{ defaultTeam, assigned }, { assigned, defaultTeam }]) {
      const layer = new SemanticLayerCompiler({ drizzle: drizzle(sqlite), engineType: 'sqlite' })
      layer.registerCube(defineCube('Clients', {
        sql: forOrganisation(clients), dimensions: { id: id(clients.id) }, measures: count(clients.id),
        joins: {
          jobs: { targetCube: 'Jobs', relationship: 'hasMany', on: [{ source: clients.id, target: jobs.client }] },
          team: teamOf(clients.team)
        }
      }))
      layer.registerCube(defineCube('Jobs', { sql: forOrganisation(jobs), dimensions: { id: id(jobs.id) }, measures: count(jobs.id), joins }))
      layer.registerCube(defineCube('Teams', { sql: forOrganisation(teams), dimensions: { id: id(teams.id) }, measures: count(teams.id) }))
      const { data } = await layer.execute({ dimensions: ['Clients.id', 'Teams.id'], measures: ['Jobs.count'] }, org1)
      expect(data).toEqual([{ 'Clients.id': 1, 'Teams.id': 21, 'Jobs.count': 1 }])
    }
  } finally {
    sqlite.close()
  }
})

it.each([
  ['fullJoin', [[1, 2, 1], [2, 1, 0], [3, 0, 1]]],
  ['leftJoin', [[1, 2, 1], [2, 1, 0]]],
  ['innerJoin', [[1, 2, 1]]]
] as const)('honours %s when merging calls and visits by van', async (mergeStrategy, expected) => {
  const sqlite = new Database(':memory:')
  try {
    // Van 1 has both facts, 2 only calls, 3 only visits in this organisation.
    sqlite.exec(`
      create table vans (id integer primary key, organisation_id integer);
      create table calls (id integer primary key, organisation_id integer, customer_id integer, van_id integer);
      create table visits (id integer primary key, organisation_id integer, customer_id integer, van_id integer);
      insert into vans values (1, 1), (2, 1), (3, 1);
      insert into calls values (1, 1, 1, 1), (2, 1, 1, 1), (3, 1, 1, 2), (4, 2, 1, 3);
      insert into visits values (1, 1, 1, 1), (2, 1, 1, 3), (3, 2, 1, 2);
    `)
    const layer = new SemanticLayerCompiler({
      drizzle: drizzle(sqlite), engineType: 'sqlite',
      planOptimiser: {
        name: 'choose fact merge',
        optimise(plan) {
          if (plan.type !== 'query' || plan.source.type !== 'multiFactMerge') throw new Error('Expected a multi-fact report')
          return { ...plan, source: { ...plan.source, mergeStrategy } }
        }
      }
    })
    for (const cube of [vansCube, callsCube, visitsCube]) layer.registerCube(cube)
    const { data } = await layer.execute({
      dimensions: ['Vans.id'], measures: ['Calls.count', 'Visits.count'], order: { 'Vans.id': 'asc' }
    }, org1)
    expect(data.map(row => [row['Vans.id'], row['Calls.count'], row['Visits.count']])).toEqual(expected)
  } finally {
    sqlite.close()
  }
})

describe.each([
  { scenario: 'with visible rows only', extraRows: '' },
  { scenario: 'with matching rows from another organisation', extraRows: otherOrganisation }
])('a report keeps the groups its own links give it $scenario', ({ extraRows }) => {
  const sqlite = new Database(':memory:')
  afterAll(() => { sqlite.close() })
  sqlite.exec(visible + extraRows)
  const layer = new SemanticLayerCompiler({ drizzle: drizzle(sqlite), engineType: 'sqlite' })
  for (const cube of [companiesCube, customersCube, projectsCube, requestsCube, staffCube, itemsCube, partsCube, filesCube, vansCube, callsCube, visitsCube]) layer.registerCube(cube)
  const load = async (query: SemanticQuery) => (await layer.execute(query, org1)).data

  it('reaches a company\'s staff through the customer\'s own company, not through a project', async () => {
    expect(await load({ measures: ['Staff.count'], dimensions: ['Customers.name'], order: { 'Customers.name': 'asc' } })).toEqual([
      { 'Customers.name': 'North', 'Staff.count': 2 },
      { 'Customers.name': 'South', 'Staff.count': 2 }
    ])
  })

  it('keeps the link that prefers the customer when two routes are equally short', () => {
    const { joinPaths } = layer.analyzeQuery({ measures: ['Vans.count'], dimensions: ['Customers.name'] }, org1)
    expect(joinPaths.map(({ path }) => path?.map(step => step.toCube))).toEqual([['Visits', 'Vans']])
  })

  it('joins no cube that the query and its routes do not read', async () => {
    const query: SemanticQuery = {
      measures: ['Companies.count'], dimensions: ['Customers.name', 'Staff.role'], order: { 'Customers.name': 'asc', 'Staff.role': 'asc' }
    }
    expect(await load(query)).toEqual(['North', 'South'].flatMap(name => ['admin', 'viewer'].map(role => (
      { 'Customers.name': name, 'Staff.role': role, 'Companies.count': 1 }
    ))))
    expect((await layer.dryRun(query, org1)).sql).not.toMatch(/"(?:projects|requests)"/)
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

  it('keeps South out of the customers with a visible request', async () => {
    expect(await load({
      measures: ['Requests.count'], dimensions: ['Customers.name'],
      filters: [{ member: 'Requests.id', operator: 'set', values: [] }]
    })).toEqual([{ 'Customers.name': 'North', 'Requests.count': 2 }])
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

it.each([false, true])('keeps each order’s own lines when the line cube is registered first: %s', async linesFirst => {
  const orders = sqliteTable('orders', { ...record(), number: text() })
  const products = sqliteTable('products', { ...record(), name: text() })
  const lines = sqliteTable('order_items', { ...record(), orderId: integer('order_id'), productId: integer('product_id'), quantity: integer() })
  const orderKey = [{ source: orders.id, target: lines.orderId }]
  const productKey = [{ source: lines.productId, target: products.id }]
  const order = defineCube('Orders', {
    sql: forOrganisation(orders),
    dimensions: { id: id(orders.id), number: { name: 'number', type: 'string', sql: orders.number } },
    measures: count(orders.id),
    joins: {
      Lines: { targetCube: 'Lines', relationship: 'hasMany', on: orderKey },
      Products: {
        targetCube: 'Products', relationship: 'belongsToMany', on: [],
        through: {
          table: lines, sourceKey: orderKey, targetKey: productKey,
          securitySql: ctx => eq(lines.organisationId, Number(ctx.organisationId))
        }
      }
    }
  })
  const line = defineCube('Lines', {
    sql: forOrganisation(lines), dimensions: { id: id(lines.id) },
    measures: { quantity: { name: 'quantity', type: 'sum', sql: lines.quantity } },
    joins: { Products: { targetCube: 'Products', relationship: 'belongsTo', on: productKey } }
  })
  const product = defineCube('Products', {
    sql: forOrganisation(products),
    dimensions: { id: id(products.id), name: { name: 'name', type: 'string', sql: products.name } },
    measures: count(products.id)
  })
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, organisation_id INTEGER, number TEXT);
      CREATE TABLE products (id INTEGER PRIMARY KEY, organisation_id INTEGER, name TEXT);
      CREATE TABLE order_items (id INTEGER PRIMARY KEY, organisation_id INTEGER, order_id INTEGER, product_id INTEGER, quantity INTEGER);
      INSERT INTO orders VALUES (1,1,'A-1'),(2,1,'A-2');
      INSERT INTO products VALUES (10,1,'Bolt');
      INSERT INTO order_items VALUES (101,1,1,10,2),(102,1,2,10,5),(103,2,1,10,500);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
    for (const cube of linesFirst ? [order, line, product] : [order, product, line]) layer.registerCube(cube)
    const dimensions = ['Orders.number', 'Products.name']
    const sorted = { 'Orders.number': 'asc' } as const
    const totals = await layer.execute({ dimensions, measures: ['Lines.quantity'], order: sorted }, org1)
    expect.soft(totals.data).toEqual([
      { 'Orders.number': 'A-1', 'Products.name': 'Bolt', 'Lines.quantity': 2 },
      { 'Orders.number': 'A-2', 'Products.name': 'Bolt', 'Lines.quantity': 5 }
    ])
    const detail = await layer.execute({ dimensions: [...dimensions, 'Lines.id'], order: sorted }, org1)
    expect(detail.data).toEqual([
      { 'Orders.number': 'A-1', 'Products.name': 'Bolt', 'Lines.id': 101 },
      { 'Orders.number': 'A-2', 'Products.name': 'Bolt', 'Lines.id': 102 }
    ])
  } finally {
    db.close()
  }
})
