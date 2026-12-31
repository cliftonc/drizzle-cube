/**
 * A link whose own comparison (`as`) is raw SQL with an "or": an order belongs to its customer or to a second one. The access rule of the linked cube
 * holds for the whole comparison: (customer or second) and rule. Drizzle's and() puts no parentheses around raw SQL, so without them the rule holds for
 * the last half alone, and the first half shows the records of another tenant. A comment at the end must not hide what follows it either.
 *
 *   customer       orders of tenant 1                orders of tenant 2   visits
 *   Ann            10, 7 in area 2, 20 as second     500                  Oak, Pine as second
 *   Bea            20                                900 as second        Pine with Oak as the other shop, and Oak in a visit of tenant 2
 *   Cy             none                              none                 Ivy, a shop of tenant 2
 *   Dan, area 2    none                              700 in area 2        Oak
 *   Zed, tenant 2  40                                900                  none
 *
 * Tenant 1 asks. All other customers and orders are in area 1. All rows are counted by hand from this table.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, eq, or, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { integer, pgTable, varchar } from 'drizzle-orm/pg-core'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import { JoinPathResolver } from '../src/server/resolvers/join-path-resolver'
import type { Cube, CubeJoin, SemanticQuery } from '../src/server/types'
import { openOwnTables, ownTablesEngine, type OwnTables } from './helpers/own-tables'

const engine = ownTablesEngine()

const name = () => varchar('name', { length: 5 })
const customers = pgTable('lr_customers', { id: integer('id'), org: integer('org'), area: integer('area'), name: name() })
const orders = pgTable('lr_orders', { id: integer('id'), org: integer('org'), customerId: integer('customer_id'), secondId: integer('second_id'), area: integer('area'), amount: integer('amount') })
const shops = pgTable('lr_shops', { id: integer('id'), org: integer('org'), name: name() })
const visits = pgTable('lr_visits', { id: integer('id'), org: integer('org'), customerId: integer('customer_id'), secondId: integer('second_id'), shopId: integer('shop_id'), otherId: integer('other_id') })

const STATEMENTS = [
  'CREATE TABLE lr_customers (id INTEGER, org INTEGER, area INTEGER, name VARCHAR(5))', 'CREATE TABLE lr_orders (id INTEGER, org INTEGER, customer_id INTEGER, second_id INTEGER, area INTEGER, amount INTEGER)',
  'CREATE TABLE lr_shops (id INTEGER, org INTEGER, name VARCHAR(5))', 'CREATE TABLE lr_visits (id INTEGER, org INTEGER, customer_id INTEGER, second_id INTEGER, shop_id INTEGER, other_id INTEGER)',
  "INSERT INTO lr_customers VALUES (1, 1, 1, 'Ann'), (2, 1, 1, 'Bea'), (3, 1, 1, 'Cy'), (4, 1, 2, 'Dan'), (9, 2, 1, 'Zed')",
  'INSERT INTO lr_orders VALUES (1, 1, 1, NULL, 1, 10), (2, 1, 2, 1, 1, 20), (3, 2, 1, NULL, 1, 500), (4, 2, 4, NULL, 2, 700), (5, 1, 9, NULL, 1, 40), (6, 1, 1, NULL, 2, 7), (7, 2, 9, 2, 1, 900)',
  "INSERT INTO lr_shops VALUES (1, 1, 'Oak'), (2, 1, 'Pine'), (8, 2, 'Ivy')",
  'INSERT INTO lr_visits VALUES (1, 1, 1, NULL, 1, NULL), (2, 1, 2, 1, 2, 1), (3, 2, 2, NULL, 1, NULL), (4, 1, 3, NULL, 8, NULL), (5, 1, 4, NULL, 1, NULL)'
]

/** How the author writes "a = b or a = c" */
const WRITTEN = {
  'without parentheses': (a: AnyColumn, b: AnyColumn, c: AnyColumn): SQL => sql`${a} = ${b} or ${a} = ${c}`,
  'with a comment at the end': (a: AnyColumn, b: AnyColumn, c: AnyColumn): SQL => sql`${a} = ${b} or ${a} = ${c} -- the main customer or the second`,
  'with or()': (a: AnyColumn, b: AnyColumn, c: AnyColumn): SQL => or(eq(a, b), eq(a, c)) ?? sql`false`
}
type Written = keyof typeof WRITTEN
/**
 * `areas` and `tenantKey` add a second pair of keys: the area to the link with the orders, the tenant to the one with the visits, which then have no rule.
 * An author can switch the area off: and() without a part gives undefined, and the first pair decides alone.
 */
type Link = { joinType?: CubeJoin['sqlJoinType']; from?: 'the customers' | 'the orders'; areas?: boolean | 'switched off'; half?: 'visits' | 'shops'; tenantKey?: boolean }

const fields = (table: { id: AnyColumn; name?: AnyColumn; amount?: AnyColumn }): Cube['dimensions'] => ({
  id: { name: 'id', type: 'number', sql: table.id, primaryKey: true }, ...(table.name && { name: { name: 'name', type: 'string', sql: table.name } }), ...(table.amount && { amount: { name: 'amount', type: 'number', sql: table.amount } })
})
const count = (column: AnyColumn): Cube['measures'] => ({ count: { name: 'count', type: 'count', sql: column } })

function cubes(written: Written, { joinType, from = 'the customers', areas = false, half = 'visits', tenantKey = false }: Link): Map<string, Cube> {
  const either = WRITTEN[written], type = joinType && { sqlJoinType: joinType }
  const area = (source: AnyColumn, target: AnyColumn) => areas ? [{ source, target, ...(areas === 'switched off' && { as: () => and()! }) }] : []
  return new Map([
    defineCube('Customers', {
      sql: ({ securityContext }) => ({ from: customers, where: eq(customers.org, Number(securityContext.org)) }), dimensions: fields(customers), measures: count(customers.id),
      joins: {
        ...(from === 'the customers' && { Orders: { targetCube: 'Orders', relationship: 'hasMany', ...type, on: [{ source: customers.id, target: orders.customerId, as: (a, b) => either(a, b, orders.secondId) }, ...area(customers.area, orders.area)] } }),
        Shops: {
          targetCube: 'Shops', relationship: 'belongsToMany', on: [], ...type,
          through: {
            table: visits, ...(!tenantKey && { securitySql: ({ org }) => eq(visits.org, Number(org)) }),
            sourceKey: [{ source: customers.id, target: visits.customerId, ...(half === 'visits' && { as: (a, b) => either(a, b, visits.secondId) }) }, ...(tenantKey ? [{ source: customers.org, target: visits.org }] : [])],
            targetKey: [{ source: visits.shopId, target: shops.id, ...(half === 'shops' && { as: (a, b) => either(b, a, visits.otherId) }) }]
          }
        }
      }
    }),
    defineCube('Orders', {
      sql: ({ securityContext }) => ({ from: orders, where: eq(orders.org, Number(securityContext.org)) }),
      joins: from === 'the orders' ? { Customers: { targetCube: 'Customers', relationship: 'belongsTo', ...type, on: [{ source: orders.customerId, target: customers.id, as: (a, b) => either(b, a, orders.secondId) }, ...area(orders.area, customers.area)] } } : {},
      dimensions: fields(orders), measures: { ...count(orders.id), sum: { name: 'sum', type: 'sum', sql: orders.amount } }
    }),
    defineCube('Shops', { sql: ({ securityContext }) => ({ from: shops, where: eq(shops.org, Number(securityContext.org)) }), dimensions: fields(shops), measures: count(shops.id) })
  ].map(cube => [cube.name, cube]))
}

const over = (amount: number): SemanticQuery['filters'] => [{ member: 'Orders.amount', operator: 'gt', values: [amount] }]
const ORDERS_OF: SemanticQuery = { dimensions: ['Customers.name', 'Orders.amount'] }, SUM_OF: SemanticQuery = { measures: ['Orders.sum'], dimensions: ['Customers.name'] }, SHOPS_OF: SemanticQuery = { dimensions: ['Customers.name', 'Shops.name'] }
const LINKED = ['Ann 10', 'Ann 20', 'Ann 7', 'Bea 20'], WITHOUT_ORDERS = ['Cy -', 'Dan -'], WITHOUT_CUSTOMER = ['- 40']
const byOrder: Link = { from: 'the orders' }, byShop: Link = { half: 'shops' }

const REPORTS: [string, Link, SemanticQuery, string[]][] = [
  ['the orders of each customer', {}, ORDERS_OF, [...LINKED, ...WITHOUT_ORDERS]],
  ['the orders of each customer, inner join', { joinType: 'inner' }, ORDERS_OF, LINKED],
  ['the orders of each customer, right join', { joinType: 'right' }, ORDERS_OF, [...LINKED, ...WITHOUT_CUSTOMER]],
  // MySQL has no full join, and PostgreSQL has none over an "or"
  ...(engine === 'sqlite' || engine === 'duckdb' ? [['the orders of each customer, full join', { joinType: 'full' }, ORDERS_OF, [...LINKED, ...WITHOUT_ORDERS, ...WITHOUT_CUSTOMER]] as [string, Link, SemanticQuery, string[]]] : []),
  ['the orders of each customer in the same area', { areas: true }, ORDERS_OF, ['Ann 10', 'Ann 20', 'Bea 20', ...WITHOUT_ORDERS]],
  ['the orders of each customer, with the area switched off', { areas: 'switched off' }, ORDERS_OF, [...LINKED, ...WITHOUT_ORDERS]],
  ['the number of customers of each order', {}, { measures: ['Customers.count'], dimensions: ['Orders.amount'] }, ['- 2', '10 1', '20 2', '7 1']],
  ['the customers with an order over 5', {}, { dimensions: ['Customers.name'], filters: over(5) }, ['Ann', 'Bea']],
  ['the customers with an order over 100', {}, { dimensions: ['Customers.name'], filters: over(100) }, []],
  ['the number of customers with an order over 100', {}, { measures: ['Customers.count'], filters: over(100) }, ['0']],
  ['the customer of each order', byOrder, ORDERS_OF, LINKED],
  ['the customer of each order, left join', { ...byOrder, joinType: 'left' }, ORDERS_OF, [...LINKED, ...WITHOUT_CUSTOMER]],
  ['the customer of each order, left join, one row for each record', { ...byOrder, joinType: 'left' }, { ...ORDERS_OF, ungrouped: true }, [...LINKED, ...WITHOUT_CUSTOMER]],
  ['the customer of each order, right join', { ...byOrder, joinType: 'right' }, ORDERS_OF, [...LINKED, ...WITHOUT_ORDERS]],
  ['the customer of each order in the same area', { ...byOrder, areas: true }, ORDERS_OF, ['Ann 10', 'Ann 20', 'Bea 20']],
  ['the sum by customer', byOrder, SUM_OF, ['Ann 37', 'Bea 20']],
  ['the sum by customer, left join', { ...byOrder, joinType: 'left' }, SUM_OF, ['Ann 37', 'Bea 20', '- 40']],
  ['the sum by customer in the same area', { ...byOrder, areas: true }, SUM_OF, ['Ann 30', 'Bea 20']],
  ['the sum for one customer in the same area', { ...byOrder, areas: true }, { measures: ['Orders.sum'], filters: [{ member: 'Customers.name', operator: 'equals', values: ['Ann'] }] }, ['30']],
  ['the shops that each customer visited', {}, SHOPS_OF, ['Ann Oak', 'Ann Pine', 'Bea Pine', 'Cy -', 'Dan Oak']],
  ['the number of shops that each customer visited', {}, { measures: ['Shops.count'], dimensions: ['Customers.name'] }, ['Ann 2', 'Bea 1', 'Cy 0', 'Dan 1']],
  ['the customers who visited one shop', {}, { dimensions: ['Customers.name'], filters: [{ member: 'Shops.name', operator: 'equals', values: ['Oak'] }] }, ['Ann', 'Dan']],
  ['the shops that each customer visited, with the tenant as a key', { tenantKey: true }, SHOPS_OF, ['Ann Oak', 'Ann Pine', 'Bea Pine', 'Cy -', 'Dan Oak']],
  ['the customers who visited one shop, with the tenant as a key', { tenantKey: true }, { dimensions: ['Customers.name'], filters: [{ member: 'Shops.name', operator: 'equals', values: ['Oak'] }] }, ['Ann', 'Dan']],
  ['the number of customers of each shop, with the tenant as a key', { tenantKey: true }, { measures: ['Customers.count'], dimensions: ['Shops.name'] }, ['- 1', 'Oak 2', 'Pine 2']],
  ['the shops of each visit', byShop, SHOPS_OF, ['Ann Oak', 'Bea Oak', 'Bea Pine', 'Cy -', 'Dan Oak']],
  ['the number of customers of each shop', byShop, { measures: ['Customers.count'], dimensions: ['Shops.name'] }, ['- 1', 'Oak 3', 'Pine 1']],
  ['the number of customers with a shop', byShop, { measures: ['Customers.count'], filters: [{ member: 'Shops.name', operator: 'set', values: [] }] }, ['3']],
  ['the customers with one shop', byShop, { dimensions: ['Customers.name'], filters: [{ member: 'Shops.name', operator: 'equals', values: ['Oak'] }] }, ['Ann', 'Bea', 'Dan']]
]

describe.skipIf(engine === undefined)('A link with an "or" of its own', () => {
  let own: OwnTables
  beforeAll(async () => { own = await openOwnTables(['lr_customers', 'lr_orders', 'lr_shops', 'lr_visits'], STATEMENTS) })
  afterAll(async () => { await own?.close() })

  /** Each row's names and numbers, a blank as "-". */
  async function rows(written: Written, link: Link, query: SemanticQuery): Promise<string[]> {
    const { data } = await new QueryExecutor(own.executor).execute(cubes(written, link), query, { org: 1 })
    return data.map(row => [...query.dimensions ?? [], ...query.measures ?? []].map(member => { const value = row[member]; return value === null ? '-' : Number.isNaN(Number(value)) ? value : Number(value) }).join(' ')).sort()
  }
  for (const written of Object.keys(WRITTEN) as Written[]) describe(written, () => {
    for (const [name, link, query, expected] of REPORTS) it(`shows ${name}`, async () => {
      expect(await rows(written, link, query)).toEqual([...expected].sort())
    })

    // No access rule here, so the orders of both tenants count
    it('joins the orders of each customer in the same area by a condition from the resolver', async () => {
      const registered = cubes(written, { areas: true })
      const condition = new JoinPathResolver(registered).buildJoinCondition(registered.get('Customers')!.joins!.Orders, null, null)
      const joined = await own.executor.db.select({ name: customers.name, amount: orders.amount }).from(customers).innerJoin(orders, condition)
      expect(joined.map(({ name, amount }: { name: string; amount: number }) => `${name} ${amount}`).sort())
        .toEqual(['Ann 10', 'Ann 20', 'Ann 500', 'Bea 20', 'Bea 900', 'Dan 700', 'Zed 40', 'Zed 900'])
    })
  })
})
