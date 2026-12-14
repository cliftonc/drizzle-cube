import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { SemanticQuery } from '../src/server/types'

const lines = sqliteTable('lines', {
  id: integer().primaryKey(),
  tenant: integer(),
  orderId: text('order_id'),
  product: text()
})

const query: SemanticQuery = {
  dimensions: ['LineItems.product'],
  measures: ['Orders.totalAmount'],
  order: { 'LineItems.product': 'asc' }
}

describe('aggregation by owner key on SQLite', () => {
  let database: Database.Database

  beforeEach(() => {
    database = new Database(':memory:')
    database.exec('CREATE TABLE lines (id INTEGER PRIMARY KEY, tenant INTEGER, order_id TEXT, product TEXT)')
  })

  afterEach(() => database.close())

  it.each([
    { key: 'model-only', idPrimaryKey: false, tablePrimaryKey: false },
    { key: 'extra model dimension', idPrimaryKey: true, tablePrimaryKey: false },
    { key: 'nullable composite', idPrimaryKey: false, tablePrimaryKey: true }
  ])('preserves the legacy route with $key keys', async ({ idPrimaryKey, tablePrimaryKey }) => {
    const orders = sqliteTable('orders', {
      id: idPrimaryKey ? integer().primaryKey() : integer(),
      tenant: integer(),
      amount: integer()
    }, table => tablePrimaryKey ? [primaryKey({ columns: [table.tenant, table.id] })] : [])
    database.exec(`
      CREATE TABLE orders (
        id INTEGER ${idPrimaryKey ? 'PRIMARY KEY' : ''}, tenant INTEGER, amount INTEGER
        ${tablePrimaryKey ? ', PRIMARY KEY (tenant, id)' : ''}
      );
      INSERT INTO orders VALUES (1, 1, 100), (2, 1, 57);
      INSERT INTO lines VALUES (1, 1, '1', 'x'), (2, 1, '1', 'x'), (3, 1, '2', 'x'), (4, 1, '1', 'y');
    `)
    const linesCube = defineCube('LineItems', {
      sql: () => ({ from: lines, where: sql`true` }),
      dimensions: { product: { name: 'product', type: 'string', sql: lines.product } },
      measures: {}
    })
    const ordersCube = defineCube('Orders', {
      sql: () => ({ from: orders, where: sql`true` }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: orders.id, primaryKey: true },
        tenant: { name: 'tenant', type: 'number', sql: orders.tenant, primaryKey: true }
      },
      measures: { totalAmount: { name: 'totalAmount', type: 'sum', sql: orders.amount } },
      joins: {
        LineItems: {
          targetCube: () => linesCube,
          relationship: 'hasMany',
          sqlJoinType: 'inner',
          on: [{ source: orders.id, target: lines.orderId }, { source: orders.tenant, target: lines.tenant }]
        }
      }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(ordersCube)
    layer.registerCube(linesCube)

    const { data } = await layer.execute(query, {})
    expect(data).toEqual([
      { 'LineItems.product': 'x', 'Orders.totalAmount': 157 },
      { 'LineItems.product': 'y', 'Orders.totalAmount': 100 }
    ])
  })

  it.each([
    { label: 'with a distinct measure', measures: ['Orders.totalAmount', 'Orders.distinctAmounts'] },
    { label: 'with only a sum', measures: ['Orders.totalAmount'] },
    { label: 'with a table named record_keys', tableName: 'record_keys', measures: ['Orders.totalAmount'] }
  ])('reduces a text-keyed owner once per group $label', async ({ measures, tableName = 'orders' }) => {
    const orders = sqliteTable(tableName, {
      id: text().notNull(),
      amount: integer()
    }, table => [primaryKey({ columns: [table.id] })])
    database.exec(`
      CREATE TABLE ${tableName} (id TEXT COLLATE NOCASE NOT NULL, amount INTEGER, PRIMARY KEY (id COLLATE BINARY));
      INSERT INTO ${tableName} VALUES ('a', 10), ('A', 10), ('b', 90), ('c', 30);
      INSERT INTO lines VALUES
        (1, 1, 'a', 'x'), (2, 1, 'a', 'x'), (3, 1, 'A', 'x'),
        (4, 1, 'a', 'y'), (5, 1, 'a', NULL), (6, 1, 'a', NULL);
    `)
    const linesCube = defineCube('LineItems', {
      sql: () => ({ from: lines, where: sql`true` }),
      dimensions: { product: { name: 'product', type: 'string', sql: lines.product } },
      measures: {}
    })
    const ordersCube = defineCube('Orders', {
      sql: () => ({ from: orders, where: sql`true` }),
      dimensions: { id: { name: 'id', type: 'string', sql: orders.id, primaryKey: true } },
      measures: {
        totalAmount: { name: 'totalAmount', type: 'sum', sql: orders.amount },
        distinctAmounts: { name: 'distinctAmounts', type: 'countDistinct', sql: orders.amount }
      },
      joins: {
        LineItems: {
          targetCube: () => linesCube,
          relationship: 'hasMany',
          sqlJoinType: 'inner',
          on: [{
            source: orders.id,
            target: lines.orderId,
            as: (source, target) => sql`${source} COLLATE BINARY = ${target}`
          }]
        }
      }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(ordersCube)
    layer.registerCube(linesCube)

    if (tableName === 'record_keys') {
      expect((await layer.dryRun({ ...query, measures }, {})).sql).toContain('owner_record_keys')
    }
    const { data } = await layer.execute({ ...query, measures }, {})
    const distinct = measures.includes('Orders.distinctAmounts') ? { 'Orders.distinctAmounts': 1 } : {}
    expect(data).toEqual([
      { 'LineItems.product': null, 'Orders.totalAmount': 10, ...distinct },
      { 'LineItems.product': 'x', 'Orders.totalAmount': 20, ...distinct },
      { 'LineItems.product': 'y', 'Orders.totalAmount': 10, ...distinct }
    ])
  })
})
