import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { Cube, Filter } from '../src/server/types'

const customers = sqliteTable('customers', { id: integer('id').primaryKey(), name: text('name').notNull() })
const invoices = sqliteTable('invoices', {
  id: integer('id').primaryKey(), customerId: integer('customer_id').notNull(), hours: integer('hours')
})
const orders = sqliteTable('orders', {
  id: integer('id').primaryKey(), customerId: integer('customer_id').notNull(),
  status: text('status').notNull(), regionId: integer('region_id')
})
const checks = sqliteTable('checks', { id: integer('id').primaryKey(), orderId: integer('order_id').notNull(), result: text('result').notNull() })
const allocations = sqliteTable('allocations', {
  id: integer('id').primaryKey(),
  invoiceId: integer('invoice_id').notNull(),
  orderId: integer('order_id').notNull(),
  customerId: integer('customer_id').notNull(),
  kind: text('kind').notNull()
})

const regions = sqliteTable('regions', { id: integer('id').primaryKey(), name: text('name') })
const tags = sqliteTable('tags', { id: integer('id').primaryKey(), customerId: integer('customer_id'), label: text('label') })
const customerTags = sqliteTable('customer_tags', { customerId: integer('customer_id'), tagId: integer('tag_id') })

interface RouteOptions {
  oneAllocation?: boolean
  comparator?: boolean
  customerAllocations?: boolean
  customerKeyJoin?: boolean
  customerOrders?: boolean
  noCustomerKey?: boolean
  fullJoin?: boolean
  allocationJoin?: 'right' | 'full'
  regions?: boolean
  joinedTags?: boolean
  opaqueRule?: boolean
}

/** The customers table of a layer, which can lack its primary key */
type CustomersTable = ReturnType<typeof customersTable>
/** A cube of the layer by name, once the layer has them all */
type Target = (name: string) => () => Cube

const customersTable = (options: RouteOptions) => sqliteTable('customers', {
  id: options.noCustomerKey ? integer('id') : integer('id').primaryKey(),
  name: text('name').notNull(),
  regionId: integer('region_id')
})

/**
 * One customer with two invoices and three orders, two of them shipped. Invoice 1 is
 * assigned to a shipped order and invoice 2 to the open one. Invoices names its route to Orders through
 * Allocations; Orders also belongs to the customer. With `customerKeyJoin`, Invoices also joins
 * Allocations on the customer key, and Orders reaches the customer only through Allocations.
 */
function layerFor(options: RouteOptions = {}) {
  const customers = customersTable(options)
  const client = new Database(':memory:')
  client.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, hours INTEGER);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, status TEXT NOT NULL);
    CREATE TABLE allocations (id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL, order_id INTEGER NOT NULL, customer_id INTEGER NOT NULL, kind TEXT NOT NULL);
    CREATE TABLE checks (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, result TEXT NOT NULL);
    INSERT INTO customers VALUES (1, 'North');
    INSERT INTO invoices VALUES (1, 1, 10), (2, 1, 20);
    INSERT INTO orders VALUES (10, 1, 'shipped'), (11, 1, 'shipped'), (12, 1, 'open');
    INSERT INTO allocations VALUES (100, 1, 10, 1, 'main'), (101, 2, 12, 1, 'other');
    INSERT INTO checks VALUES (1000, 10, 'failed'), (1001, 11, 'passed');
  `)
  if (options.customerOrders) client.exec("INSERT INTO allocations VALUES (102, 1, 11, 1, 'main')")
  const built: Record<string, Cube> = {}
  const target: Target = name => () => built[name]
  const [customer, invoice, allocation, order, check] = [
    customersCube(options, customers, target),
    invoicesCube(options, customers, target),
    allocationsCube(target),
    ordersCube(options, customers, target),
    checksCube(target)
  ]
  for (const cube of [customer, invoice, allocation, order, check]) built[cube.name] = cube
  const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })
  const cubes = options.customerOrders ? [customer, order, invoice, allocation, check] : [customer, invoice, allocation, order, check]
  for (const cube of cubes) layer.registerCube(cube)
  if (options.fullJoin) client.exec("INSERT INTO customers VALUES (2, 'South')")
  if (options.regions) registerRegions(client, layer, customers)
  if (options.customerOrders) registerLines(client, layer, allocation)
  return layer
}

function customersCube(options: RouteOptions, customers: CustomersTable, target: Target): Cube {
  return defineCube('Customers', {
    sql: () => ({
      from: customers,
      where: options.opaqueRule ? sql`exists (select 1 where ${customers.id} = 1)` : undefined,
      joins: options.joinedTags ? [{ table: customerTags, type: 'left', on: eq(customers.id, customerTags.customerId) }] : []
    }),
    joins: {
      Invoices: {
        targetCube: target('Invoices'), relationship: 'hasMany', sqlJoinType: options.fullJoin ? 'full' : undefined,
        on: [{ source: customers.id, target: invoices.customerId }]
      },
      ...(options.regions && {
        Tags: {
          targetCube: 'Tags', relationship: 'hasMany' as const,
          on: [options.joinedTags ? { source: customerTags.tagId, target: tags.id } : { source: customers.id, target: tags.customerId }]
        }
      }),
      ...(options.customerOrders && {
        CustomerAllocations: {
          targetCube: 'CustomerAllocations', relationship: 'hasMany' as const, sqlJoinType: options.allocationJoin,
          on: [{ source: customers.id, target: allocations.customerId }]
        },
        Orders: { targetCube: target('Orders'), relationship: 'hasMany' as const, on: [{ source: customers.id, target: orders.customerId }] }
      }),
      ...(options.customerAllocations && {
        Allocations: { targetCube: target('Allocations'), relationship: 'hasMany' as const, on: [{ source: customers.id, target: allocations.customerId }] }
      })
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: customers.id, primaryKey: !options.noCustomerKey },
      name: { name: 'name', type: 'string', sql: customers.name }
    },
    measures: { count: { name: 'count', type: 'count', sql: customers.id } }
  })
}

function invoicesCube(options: RouteOptions, customers: CustomersTable, target: Target): Cube {
  return defineCube('Invoices', {
    sql: () => ({ from: invoices }),
    joins: {
      ...(!options.fullJoin && {
        Customers: {
          targetCube: target('Customers'), relationship: 'belongsTo' as const, preferredFor: ['Customers'],
          on: [{ source: invoices.customerId, target: customers.id }]
        }
      }),
      ...(options.customerKeyJoin && {
        CustomerAllocations: { targetCube: target('Allocations'), relationship: 'hasMany' as const, on: [{ source: invoices.customerId, target: allocations.customerId }] }
      }),
      Allocations: {
        targetCube: target('Allocations'),
        relationship: options.oneAllocation ? 'hasOne' : 'hasMany',
        preferredFor: ['Orders'],
        on: [{ source: invoices.id, target: allocations.invoiceId, ...(options.comparator && { as: eq }) }]
      }
    },
    dimensions: { id: { name: 'id', type: 'number', sql: invoices.id, primaryKey: true } },
    measures: {
      count: { name: 'count', type: 'count', sql: invoices.id },
      minHours: { name: 'minHours', type: 'min', sql: invoices.hours },
      avgHours: { name: 'avgHours', type: 'avg', sql: invoices.hours }
    }
  })
}

function allocationsCube(target: Target): Cube {
  return defineCube('Allocations', {
    sql: () => ({ from: allocations }),
    joins: {
      Invoices: { targetCube: target('Invoices'), relationship: 'belongsTo', on: [{ source: allocations.invoiceId, target: invoices.id }] },
      Orders: { targetCube: target('Orders'), relationship: 'belongsTo', on: [{ source: allocations.orderId, target: orders.id }] }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: allocations.id, primaryKey: true },
      kind: { name: 'kind', type: 'string', sql: allocations.kind }
    },
    measures: {}
  })
}

function ordersCube(options: RouteOptions, customers: CustomersTable, target: Target): Cube {
  return defineCube('Orders', {
    sql: () => ({ from: orders }),
    joins: {
      ...(!options.customerKeyJoin && {
        Customers: { targetCube: target('Customers'), relationship: 'belongsTo' as const, preferredFor: ['Customers'], on: [{ source: orders.customerId, target: customers.id }] }
      }),
      Checks: { targetCube: target('Checks'), relationship: 'hasMany', on: [{ source: orders.id, target: checks.orderId }] }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: orders.id, primaryKey: true },
      status: { name: 'status', type: 'string', sql: orders.status }
    },
    measures: { count: { name: 'count', type: 'count', sql: orders.id } }
  })
}

function checksCube(target: Target): Cube {
  return defineCube('Checks', {
    sql: () => ({ from: checks }),
    joins: {
      Orders: { targetCube: target('Orders'), relationship: 'belongsTo', on: [{ source: checks.orderId, target: orders.id }] }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: checks.id, primaryKey: true },
      result: { name: 'result', type: 'string', sql: checks.result }
    },
    measures: {}
  })
}

/** Customers and orders in a region, and customers with tags */
function registerRegions(client: Database.Database, layer: SemanticLayerCompiler, customers: CustomersTable) {
  client.exec(`
    ALTER TABLE customers ADD COLUMN region_id INTEGER DEFAULT 3;
    ALTER TABLE orders ADD COLUMN region_id INTEGER DEFAULT 3;
    CREATE TABLE regions (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE tags (id INTEGER PRIMARY KEY, customer_id INTEGER, label TEXT);
    INSERT INTO regions VALUES (3, 'East');
    INSERT INTO tags VALUES (1, 1, 'vip');
    CREATE TABLE customer_tags (customer_id INTEGER, tag_id INTEGER);
    INSERT INTO customer_tags VALUES (1, 1), (1, 1);
  `)
  layer.registerCube(defineCube('Tags', {
    sql: () => ({ from: tags }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: tags.id, primaryKey: true },
      label: { name: 'label', type: 'string', sql: tags.label }
    },
    measures: {}
  }))
  layer.registerCube(defineCube('Regions', {
    sql: () => ({ from: regions }),
    joins: {
      Customers: {
        targetCube: 'Customers', relationship: 'hasMany', preferredFor: ['Invoices'],
        on: [{ source: regions.id, target: customers.regionId }]
      },
      Orders: { targetCube: 'Orders', relationship: 'hasMany', on: [{ source: regions.id, target: orders.regionId }] }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: regions.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: regions.name }
    },
    measures: {}
  }))
}

/** A second cube on the allocations table, and invoice lines that share the customer key with orders */
function registerLines(client: Database.Database, layer: SemanticLayerCompiler, allocation: Cube) {
  layer.registerCube(defineCube('CustomerAllocations', {
    sql: () => ({ from: allocations }), dimensions: allocation.dimensions, measures: {}
  }))
  const lines = sqliteTable('lines', {
    id: integer('id').primaryKey(), invoiceId: integer('invoice_id'), customerId: integer('customer_id'), sku: text('sku')
  })
  client.exec(`
    CREATE TABLE lines (id INTEGER PRIMARY KEY, invoice_id INTEGER, customer_id INTEGER, sku TEXT);
    INSERT INTO lines VALUES (1, 1, 1, 'x'), (2, 1, 1, 'x'), (3, 2, 1, 'x');
  `)
  layer.registerCube(defineCube('Lines', {
    sql: () => ({ from: lines }),
    joins: {
      Orders: { targetCube: 'Orders', relationship: 'hasMany', on: [{ source: lines.customerId, target: orders.customerId }] },
      Invoices: { targetCube: 'Invoices', relationship: 'belongsTo', on: [{ source: lines.invoiceId, target: invoices.id }] }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: lines.id, primaryKey: true },
      sku: { name: 'sku', type: 'string', sql: lines.sku }
    },
    measures: {}
  }))
}

const shipped: Filter = { member: 'Orders.status', operator: 'equals', values: ['shipped'] }

describe('a measured cube that names its own route to a filtered cube', () => {
  it('counts only invoices assigned to a shipped order when the customer also joins orders directly', async () => {
    const { data } = await layerFor({ customerOrders: true }).execute({
      measures: ['Invoices.count'],
      dimensions: ['Customers.name'],
      filters: [shipped]
    }, {})
    // Invoice 1 has two shipped orders. Invoice 2 belongs to the same customer but has none.
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 1 }])
  })

  it.each([true, false])('keeps the invoice filter when an average needs a subtotal (customer joins orders directly: %s)', async customerOrders => {
    const { data } = await layerFor({ customerOrders }).execute({
      measures: ['Invoices.count', 'Invoices.avgHours'],
      dimensions: ['Customers.name'],
      filters: [shipped]
    }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 1, 'Invoices.avgHours': 10 }])
  })

  const forTag = (label: string, measures = ['Invoices.minHours']) => ({
    measures, dimensions: ['Regions.name'],
    filters: [shipped, { member: 'Tags.label', operator: 'equals' as const, values: [label] }]
  })

  it.each([
    { joinedTags: false, noCustomerKey: false },
    { joinedTags: true, noCustomerKey: false },
    { joinedTags: true, noCustomerKey: true }
  ])('keeps the intermediate customer filter with %o', async options => {
    const layer = layerFor({ regions: true, ...options })
    expect((await layer.execute(forTag('vip'), {})).data).toEqual([{ 'Regions.name': 'East', 'Invoices.minHours': 10 }])
    expect((await layer.execute(forTag('absent'), {})).data).toEqual([])
    const withCount = await layer.execute(forTag('vip', ['Invoices.minHours', 'Invoices.count']), {})
    expect(withCount.data).toEqual([{ 'Regions.name': 'East', 'Invoices.minHours': 10, 'Invoices.count': 1 }])
  })

  it('still rejects an opaque customer access rule without a record key', async () => {
    const layer = layerFor({ regions: true, joinedTags: true, noCustomerKey: true, opaqueRule: true })
    await expect(layer.execute(forTag('vip'), {})).rejects.toThrow(/no primary key/)
  })

  it.each(['full', 'right'] as const)('a later %s join cannot restore rows without a qualifying invoice', async allocationJoin => {
    const layer = layerFor({ customerOrders: true, allocationJoin })
    const query = {
      measures: ['Invoices.count', 'Invoices.avgHours'],
      dimensions: ['Customers.id', 'Customers.name', 'CustomerAllocations.kind']
    }
    const none = await layer.execute({ ...query, filters: [{ ...shipped, values: ['cancelled'] }] }, {})
    expect(none.data).toEqual([])
    const matches = await layer.execute({ ...query, filters: [shipped] }, {})
    expect(matches.data.map(row => [row['CustomerAllocations.kind'], row['Invoices.count'], row['Invoices.avgHours']]).sort())
      .toEqual([['main', 1, 10], ['other', 1, 10]])
  })

  it('drops customers without a qualifying invoice even on a full join', async () => {
    const layer = layerFor({ customerOrders: true, fullJoin: true })
    const query = { measures: ['Invoices.count', 'Invoices.avgHours'], dimensions: ['Customers.name'] }
    const { data } = await layer.execute({ ...query, filters: [shipped] }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 1, 'Invoices.avgHours': 10 }])
    const none = await layer.execute({ ...query, filters: [{ ...shipped, values: ['cancelled'] }] }, {})
    expect(none.data).toEqual([])
  })

  it('tests assignments inside the subtotal when the customer has no declared key', async () => {
    const { data } = await layerFor({ customerOrders: true, noCustomerKey: true }).execute({
      measures: ['Customers.count', 'Invoices.avgHours'], dimensions: ['Customers.name'], filters: [shipped]
    }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Customers.count': 1, 'Invoices.avgHours': 10 }])
  })

  it('keeps a customer grouping separate from the invoice filter on the same table', async () => {
    const { data } = await layerFor({ customerOrders: true }).execute({
      measures: ['Invoices.count', 'Invoices.avgHours'],
      dimensions: ['Customers.name', 'CustomerAllocations.kind'],
      order: { 'CustomerAllocations.kind': 'asc' }, filters: [shipped]
    }, {})
    expect(data).toEqual(['main', 'other'].map(kind => ({
      'Customers.name': 'North', 'CustomerAllocations.kind': kind, 'Invoices.count': 1, 'Invoices.avgHours': 10
    })))
  })

  it('filters the invoice that each line belongs to and counts it once per SKU', async () => {
    const layer = layerFor({ customerOrders: true })
    const query = { measures: ['Invoices.count', 'Invoices.avgHours'], dimensions: ['Lines.sku'] }
    const { data } = await layer.execute({ ...query, filters: [shipped] }, {})
    expect(data).toEqual([{ 'Lines.sku': 'x', 'Invoices.count': 1, 'Invoices.avgHours': 10 }])
    const none = await layer.execute({ ...query, filters: [{ ...shipped, values: ['cancelled'] }] }, {})
    expect(none.data).toEqual([])
  })

  it('should follow the measured route when an invoice has one allocation', async () => {
    const { data } = await layerFor({ oneAllocation: true }).execute({
      measures: ['Invoices.count'],
      dimensions: ['Customers.name'],
      filters: [shipped]
    }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 1 }])
  })

  it('should filter each invoice by its own orders when grouped by customer', async () => {
    const { data } = await layerFor().execute({
      measures: ['Invoices.count'],
      dimensions: ['Customers.name'],
      filters: [shipped]
    }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 1 }])
  })

  it('should keep the direct customer route for a measured order cube', async () => {
    const { data } = await layerFor().execute({
      measures: ['Invoices.count', 'Orders.count'],
      dimensions: ['Customers.name']
    }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 2, 'Orders.count': 3 }])
  })

  it('should keep the customer route and count each invoice once when the preferred join cannot be an existence check', async () => {
    const { data } = await layerFor({ comparator: true }).execute({
      measures: ['Invoices.count'],
      dimensions: ['Customers.name'],
      filters: [shipped]
    }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 2 }])
  })

  it('should test an invoice\'s own allocation and that allocation\'s order together', async () => {
    const { data } = await layerFor({ customerAllocations: true }).execute({
      measures: ['Invoices.count'],
      dimensions: ['Customers.name'],
      filters: [shipped, { member: 'Allocations.kind', operator: 'equals', values: ['other'] }]
    }, {})
    // Only invoice 2 has an allocation of this kind, and that allocation is for the open order.
    // The customer's shipped orders belong to another invoice.
    expect(data).toEqual([])
  })

  it('should keep the customer route when the route would move a filtered cube joined beyond the target', async () => {
    const { data } = await layerFor().execute({
      measures: ['Invoices.count'],
      dimensions: ['Customers.name'],
      filters: [shipped, { member: 'Checks.result', operator: 'equals', values: ['passed'] }]
    }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 2 }])
  })

  it('should follow the preferred join when another join connects the same cubes on a different key', async () => {
    const { data } = await layerFor({ customerKeyJoin: true }).execute({
      measures: ['Invoices.count'],
      dimensions: ['Customers.name'],
      filters: [shipped]
    }, {})
    expect(data).toEqual([{ 'Customers.name': 'North', 'Invoices.count': 1 }])
  })

  it('should keep the route to a cube that a calculated measure reads', async () => {
    const db = new Database(':memory:')
    const table = (name: string) => sqliteTable(name, { id: integer('id').primaryKey(), link: integer('link_id'), status: integer('status') })
    const parent = table('parent')
    const measured = table('measured')
    const related = table('related')
    const dependency = table('dependency')
    const other = table('other')
    for (const name of ['parent', 'measured', 'related', 'dependency', 'other']) {
      db.exec(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, link_id INTEGER, status INTEGER)`)
    }
    db.exec(`
      INSERT INTO parent (id) VALUES (1);
      INSERT INTO measured (id, link_id) VALUES (2, 1);
      INSERT INTO related (id, status) VALUES (1, 1), (2, 1);
      INSERT INTO dependency (id, link_id) VALUES (10, 1), (20, 2);
      INSERT INTO other (id, status) VALUES (10, 1), (20, 0);
    `)
    const cube = (name: string, source: ReturnType<typeof table>, joins: Cube['joins'] = {}, measures: Cube['measures'] = {}): Cube =>
      defineCube(name, {
        sql: () => ({ from: source }),
        dimensions: {
          id: { name: 'id', type: 'number', sql: source.id, primaryKey: true },
          status: { name: 'status', type: 'number', sql: source.status }
        },
        joins,
        measures
      })
    const parentCube: Cube = cube('Parent', parent, {
      Measured: { targetCube: () => measuredCube, relationship: 'hasOne', preferredFor: ['Measured'], on: [{ source: parent.id, target: measured.link }] }
    })
    const measuredCube: Cube = cube('Measured', measured, {
      Related: { targetCube: () => relatedCube, relationship: 'hasOne', preferredFor: ['Related', 'Other'], on: [{ source: measured.id, target: related.id }] }
    }, { calc: { name: 'calc', type: 'calculated', calculatedSql: '{Dependency.count}' } })
    const relatedCube: Cube = cube('Related', related, {
      Parent: { targetCube: () => parentCube, relationship: 'hasOne', preferredFor: ['Parent'], on: [{ source: related.id, target: parent.id }] },
      Dependency: { targetCube: () => dependencyCube, relationship: 'hasOne', on: [{ source: related.id, target: dependency.link }] }
    })
    const dependencyCube: Cube = cube('Dependency', dependency, {
      Other: { targetCube: () => otherCube, relationship: 'hasOne', on: [{ source: dependency.id, target: other.id }] }
    }, { count: { name: 'count', type: 'count', sql: dependency.id } })
    const otherCube: Cube = cube('Other', other)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
    for (const item of [parentCube, dependencyCube, otherCube, relatedCube, measuredCube]) layer.registerCube(item)

    const { data } = await layer.execute({
      measures: ['Measured.calc'],
      dimensions: ['Parent.id'],
      filters: [
        { member: 'Related.status', operator: 'equals', values: [1] },
        { member: 'Other.status', operator: 'equals', values: [1] }
      ]
    }, {})
    expect(data).toEqual([{ 'Parent.id': 1, 'Measured.calc': 1 }])
  })
})

it('keeps a direct customer collection when a second collection prefers its own customer link', async () => {
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER);
      CREATE TABLE allocations (id INTEGER PRIMARY KEY, customer_id INTEGER, invoice_id INTEGER);
      INSERT INTO customers VALUES (1, 'North'), (2, 'South');
      INSERT INTO invoices VALUES (10, 1), (11, 1);
      INSERT INTO allocations VALUES (20, 1, 10), (21, 1, NULL), (22, 2, NULL);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
    const customer: Cube = defineCube('Customers', {
      sql: () => ({ from: customers }),
      joins: { Allocations: { targetCube: () => allocation, relationship: 'hasMany', on: [{ source: customers.id, target: allocations.customerId }] } },
      dimensions: { name: { name: 'name', type: 'string', sql: customers.name } },
      measures: { count: { name: 'count', type: 'count', sql: customers.id } }
    })
    const invoice: Cube = defineCube('Invoices', {
      sql: () => ({ from: invoices }),
      joins: { Customers: { targetCube: () => customer, relationship: 'belongsTo', preferredFor: ['Customers'], on: [{ source: invoices.customerId, target: customers.id }] } },
      dimensions: {},
      measures: { count: { name: 'count', type: 'count', sql: invoices.id } }
    })
    const allocation: Cube = defineCube('Allocations', {
      sql: () => ({ from: allocations }),
      joins: {
        Customers: { targetCube: () => customer, relationship: 'belongsTo', preferredFor: ['Customers'], on: [{ source: allocations.customerId, target: customers.id }] },
        Invoices: { targetCube: () => invoice, relationship: 'belongsTo', preferredFor: ['Invoices'], on: [{ source: allocations.invoiceId, target: invoices.id }] }
      },
      dimensions: {},
      measures: { count: { name: 'count', type: 'count', sql: allocations.id } }
    })
    for (const cube of [customer, invoice, allocation]) layer.registerCube(cube)
    const measures = ['Invoices.count', 'Customers.count', 'Allocations.count']
    for (const order of [measures, [...measures].reverse()]) {
      const { data } = await layer.execute({ dimensions: ['Customers.name'], measures: order, order: { 'Customers.name': 'asc' } }, {})
      expect(data).toEqual([
        { 'Customers.name': 'North', 'Customers.count': 1, 'Invoices.count': 2, 'Allocations.count': 2 },
        { 'Customers.name': 'South', 'Customers.count': 1, 'Invoices.count': 0, 'Allocations.count': 1 }
      ])
    }
  } finally {
    db.close()
  }
})
