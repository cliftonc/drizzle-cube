/**
 * A measure reached through a hasMany join, when the query also needs a cube in
 * between or a junction table on the way.
 *
 * The planner moves every cube in between into the measure's pre-aggregation.
 * These queries then failed, because the outer query read a cube that was no
 * longer there ("missing FROM-clause entry" on PostgreSQL).
 *
 * The first suite checks exact rows on an in-memory SQLite fixture. The second
 * runs the same shapes on the configured test engine and compares them with
 * totals counted from the records.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { and, eq, inArray, sql, type AnyColumn } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { PlanOptimiser, QueryNode } from '../src/server/logical-plan'
import type { BaseQueryDefinition, Cube, Filter, QueryContext, SemanticQuery } from '../src/server/types'
import { t } from '../src/i18n/runtime'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { expectRefusedBeforeSql } from './helpers/refused-before-sql'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'

const org = integer('org').notNull()
const orders = sqliteTable('orders', { id: integer('id').primaryKey(), org, region: text('region') })
const parcels = sqliteTable('parcels', { id: integer('id').primaryKey(), org, orderId: integer('order_id'), carrier: text('carrier'), depotId: integer('depot_id') })
const depots = sqliteTable('depots', { id: integer('id').primaryKey(), org, city: text('city') })
const items = sqliteTable('items', { id: integer('id').primaryKey(), org, parcelId: integer('parcel_id'), sku: text('sku'), quantity: integer('quantity'), packedAt: integer('packed_at', { mode: 'timestamp' }) })
const tags = sqliteTable('tags', { id: integer('id').primaryKey(), org, name: text('name'), weight: integer('weight') })
const parcelTags = sqliteTable('parcel_tags', { org, parcelId: integer('parcel_id'), tagId: integer('tag_id') })
const invoices = sqliteTable('invoices', { id: integer('id').primaryKey(), org, orderId: integer('order_id') })
const campaigns = sqliteTable('campaigns', { id: integer('id').primaryKey(), org, name: text('name') })
const campaignOrders = sqliteTable('campaign_orders', { org, campaignId: integer('campaign_id'), orderId: integer('order_id') })

/**
 * Rows of tenant 1, with rows of tenant 2 linked to them:
 * - North has two orders, 1 and 4. Order 1 has two Air parcels and a Sea
 *   parcel, and tenant 2's parcel 90. Order 4's parcel has no items.
 * - South's Sea parcel 15 and East's only parcel have no items. West has no parcels.
 * - Parcels 10, 13 and 14, all North and Air, share tag 1.
 * - Tenant 2 owns item 900, the link from parcel 12 to tag 2, and tag 3.
 * - Campaigns 1 and 2 share a name and both contain order 1.
 * - Items 101 and 102 were packed in February 2024, the others in January.
 */
const ROWS = `
  CREATE TABLE orders (id INTEGER PRIMARY KEY, org INTEGER, region TEXT);
  CREATE TABLE parcels (id INTEGER PRIMARY KEY, org INTEGER, order_id INTEGER, carrier TEXT, depot_id INTEGER);
  CREATE TABLE depots (id INTEGER PRIMARY KEY, org INTEGER, city TEXT);
  CREATE TABLE items (id INTEGER PRIMARY KEY, org INTEGER, parcel_id INTEGER, sku TEXT, quantity INTEGER, packed_at INTEGER);
  CREATE TABLE tags (id INTEGER PRIMARY KEY, org INTEGER, name TEXT, weight INTEGER);
  CREATE TABLE parcel_tags (org INTEGER, parcel_id INTEGER, tag_id INTEGER);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, org INTEGER, order_id INTEGER);
  CREATE TABLE campaigns (id INTEGER PRIMARY KEY, org INTEGER, name TEXT);
  CREATE TABLE campaign_orders (org INTEGER, campaign_id INTEGER, order_id INTEGER);
  INSERT INTO orders VALUES (1, 1, 'North'), (2, 1, 'South'), (3, 1, 'West'), (4, 1, 'North'), (5, 1, 'East');
  INSERT INTO parcels VALUES (10, 1, 1, 'Air', 1), (11, 1, 1, 'Sea', 1), (12, 1, 2, 'Air', 1), (13, 1, 1, 'Air', 2), (14, 1, 4, 'Air', 2),
    (15, 1, 2, 'Sea', 2), (16, 1, 5, 'Air', 2), (90, 2, 1, 'Air', 1);
  INSERT INTO depots VALUES (1, 1, 'Oslo'), (2, 1, 'Bergen');
  INSERT INTO items VALUES (100, 1, 10, 'a', 1, 1705276800), (101, 1, 10, 'b', 2, 1707955200), (102, 1, 11, 'a', 3, 1707955200),
    (103, 1, 12, 'a', 4, 1705276800), (104, 1, 13, 'a', 10, 1705276800), (900, 2, 10, 'a', 1000, 1707955200), (901, 1, 90, 'a', 1000, 1707955200);
  INSERT INTO tags VALUES (1, 1, 'fragile', 5), (2, 1, 'heavy', 7), (3, 2, 'secret', 1000);
  INSERT INTO parcel_tags VALUES (1, 10, 1), (1, 13, 1), (1, 14, 1), (1, 11, 2), (1, 12, 1), (2, 12, 2), (1, 10, 3);
  INSERT INTO invoices VALUES (1, 1, 1), (2, 1, 1), (3, 1, 2);
  INSERT INTO campaigns VALUES (1, 1, 'Spring'), (2, 1, 'Spring'), (3, 1, 'Autumn'), (4, 1, 'Winter');
  INSERT INTO campaign_orders VALUES (1, 1, 1), (1, 2, 1), (1, 3, 2), (2, 4, 2);
`

const dimension = (name: string, column: Cube['dimensions'][string]['sql']) => ({ name, type: 'string' as const, sql: column })
const primaryKey = (column: Cube['dimensions'][string]['sql']) => ({ name: 'id', type: 'number' as const, sql: column, primaryKey: true })

type OwnJoins = BaseQueryDefinition['joins']

interface LayerOptions {
  /** Declare a join from Items back to its parcel too */
  itemsToParcels?: boolean
  /** Join Tags to an invoice of its own, while Orders still reaches Tags through Parcels */
  tagsToInvoices?: boolean
  /** Invoices also exposes the order from its own join. */
  invoiceOrder?: boolean
  /** Join Orders to Items directly too, while Orders still reaches Items through Parcels */
  ordersToItems?: boolean
  /** Join Tags and Items to each other too, while Parcels still has both */
  tagsAndItems?: 'tags have items' | 'tags have invoices with items' | 'items have tags'
  /** Tables that a cube joins in its own `sql`. Parcels and Items then have the city of a joined depot. */
  ownJoins?: { Orders?: OwnJoins; Parcels?: OwnJoins; Items?: OwnJoins }
  /** Read Parcels from raw SQL instead of its table */
  rawParcels?: boolean
  /** Compare the keys of parcels and tags with raw SQL that also matches tenant 2's rows */
  looseComparators?: boolean
  compareSourceOrg?: boolean
  /** How Campaigns joins Orders and Orders joins Parcels */
  joinTypes?: { orders?: 'inner'; parcels?: 'inner' | 'right' }
  itemsWithoutKey?: boolean
  planOptimiser?: PlanOptimiser
}

/** A cube of the layer by name, once the layer has them all */
type Target = (name: string) => () => Cube

const tenant = (ctx: QueryContext) => ctx.securityContext.org as number

function createLayer(options: LayerOptions = {}) {
  const client = new Database(':memory:')
  client.exec(ROWS)
  const built: Record<string, Cube> = {}
  const target: Target = name => () => built[name]
  const cubes = [
    itemsCube(options, target),
    tagsCube(options, target),
    invoicesCube(options, target),
    depotsCube(),
    parcelsCube(options, target),
    ordersCube(options, target),
    campaignsCube(options, target)
  ]
  for (const cube of cubes) built[cube.name] = cube

  const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite', planOptimiser: options.planOptimiser })
  for (const cube of cubes) layer.registerCube(cube)
  return layer
}

function itemsCube(options: LayerOptions, target: Target): Cube {
  return defineCube('Items', {
    sql: ctx => ({ from: items, joins: options.ownJoins?.Items, where: eq(items.org, tenant(ctx)) }),
    joins: {
      ...(options.itemsToParcels && {
        Parcels: { targetCube: target('Parcels'), relationship: 'belongsTo' as const, on: [{ source: items.parcelId, target: parcels.id }] }
      }),
      ...(options.tagsAndItems === 'items have tags' && {
        Tags: { targetCube: target('Tags'), relationship: 'hasMany' as const, on: [{ source: items.quantity, target: tags.id }] }
      })
    },
    dimensions: {
      id: { ...primaryKey(items.id), primaryKey: !options.itemsWithoutKey },
      sku: dimension('sku', items.sku),
      packedAt: { name: 'packedAt', type: 'time', sql: items.packedAt },
      ...(options.ownJoins?.Items && { depotCity: dimension('depotCity', depots.city) })
    },
    measures: {
      count: { name: 'count', type: 'count', sql: items.id },
      countOfA: { name: 'countOfA', type: 'count', sql: items.id, filters: [() => eq(items.sku, 'a')] },
      quantity: { name: 'quantity', type: 'sum', sql: items.quantity },
      averageQuantity: { name: 'averageQuantity', type: 'avg', sql: items.quantity },
      smallest: { name: 'smallest', type: 'min', sql: items.quantity },
      largest: { name: 'largest', type: 'max', sql: items.quantity },
      skus: { name: 'skus', type: 'countDistinct', sql: items.sku },
      shareOfA: { name: 'shareOfA', type: 'number', sql: sql`sum(${items.sku} = 'a') * 1.0 / count(*)` }
    }
  })
}

function tagsCube(options: LayerOptions, target: Target): Cube {
  return defineCube('Tags', {
    sql: ctx => ({ from: tags, where: eq(tags.org, tenant(ctx)) }),
    joins: {
      ...(options.tagsToInvoices && {
        Invoices: { targetCube: target('Invoices'), relationship: 'belongsTo' as const, on: [{ source: tags.id, target: invoices.id }] }
      }),
      ...(options.tagsAndItems === 'tags have items' && {
        Items: { targetCube: target('Items'), relationship: 'hasMany' as const, on: [{ source: tags.id, target: items.quantity }] }
      }),
      ...(options.tagsAndItems === 'tags have invoices with items' && {
        Invoices: { targetCube: target('Invoices'), relationship: 'hasMany' as const, on: [{ source: tags.id, target: invoices.id }] }
      })
    },
    dimensions: { id: primaryKey(tags.id), name: dimension('name', tags.name) },
    measures: {
      count: { name: 'count', type: 'count', sql: tags.id },
      weight: { name: 'weight', type: 'sum', sql: tags.weight }
    }
  })
}

function invoicesCube(options: LayerOptions, target: Target): Cube {
  return defineCube('Invoices', {
    sql: ctx => ({
      from: invoices,
      where: eq(invoices.org, tenant(ctx)),
      joins: options.invoiceOrder ? [{ table: orders, type: 'inner', on: eq(invoices.orderId, orders.id) }] : undefined
    }),
    joins: options.tagsAndItems === 'tags have invoices with items' ? {
      Items: { targetCube: target('Items'), relationship: 'hasMany', on: [{ source: invoices.id, target: items.quantity }] }
    } : {},
    dimensions: {
      id: primaryKey(invoices.id),
      ...(options.invoiceOrder && { order: dimension('order', orders.id) })
    },
    measures: { count: { name: 'count', type: 'count', sql: invoices.id } }
  })
}

function depotsCube(): Cube {
  return defineCube('Depots', {
    sql: ctx => ({ from: depots, where: eq(depots.org, tenant(ctx)) }),
    dimensions: { id: primaryKey(depots.id), city: dimension('city', depots.city) },
    measures: { count: { name: 'count', type: 'count', sql: depots.id } }
  })
}

function parcelsCube(options: LayerOptions, target: Target): Cube {
  return defineCube('Parcels', {
    sql: ctx => ({ from: options.rawParcels ? sql`parcels` : parcels, joins: options.ownJoins?.Parcels, where: eq(parcels.org, tenant(ctx)) }),
    joins: {
      Items: { targetCube: target('Items'), relationship: 'hasMany', on: [{ source: parcels.id, target: items.parcelId }] },
      Depots: { targetCube: target('Depots'), relationship: 'belongsTo', on: [{ source: parcels.depotId, target: depots.id }], sqlJoinType: 'left' },
      Tags: {
        targetCube: target('Tags'),
        relationship: 'belongsToMany',
        on: [],
        through: {
          table: parcelTags,
          sourceKey: [{
            source: parcels.id,
            target: parcelTags.parcelId,
            ...(options.compareSourceOrg && { as: (parcel: AnyColumn, link: AnyColumn) => sql`${parcel} = ${link} and ${parcels.org} = ${parcelTags.org}` }),
            ...(options.looseComparators && { as: (parcel: AnyColumn, link: AnyColumn) => sql`${parcel} = ${link} or ${parcelTags.org} = 2` })
          }],
          targetKey: [{
            source: parcelTags.tagId,
            target: tags.id,
            ...(options.looseComparators && { as: (link: AnyColumn, tag: AnyColumn) => sql`${link} = ${tag} or ${tags.id} = 3` })
          }],
          securitySql: securityContext => eq(parcelTags.org, securityContext.org as number)
        }
      }
    },
    dimensions: {
      id: primaryKey(parcels.id),
      carrier: dimension('carrier', parcels.carrier),
      ...(options.ownJoins?.Parcels && { depotCity: dimension('depotCity', depots.city) })
    },
    measures: {
      count: { name: 'count', type: 'count', sql: parcels.id },
      orderNumbers: { name: 'orderNumbers', type: 'sum', sql: orders.id }
    }
  })
}

function ordersCube(options: LayerOptions, target: Target): Cube {
  return defineCube('Orders', {
    sql: ctx => ({ from: orders, joins: options.ownJoins?.Orders, where: eq(orders.org, tenant(ctx)) }),
    joins: {
      Parcels: {
        targetCube: target('Parcels'),
        relationship: 'hasMany',
        on: [{
          source: orders.id,
          target: parcels.orderId,
          ...(options.looseComparators && { as: (order: AnyColumn, parcel: AnyColumn) => sql`${order} = ${parcel} or ${parcels.id} = 90` })
        }],
        preferredFor: ['Tags', 'Items'],
        sqlJoinType: options.joinTypes?.parcels
      },
      ...(options.ordersToItems && {
        Items: { targetCube: target('Items'), relationship: 'hasMany' as const, on: [{ source: orders.id, target: items.quantity }] }
      }),
      Invoices: { targetCube: target('Invoices'), relationship: 'hasMany', on: [{ source: orders.id, target: invoices.orderId }] }
    },
    dimensions: { id: primaryKey(orders.id), region: dimension('region', orders.region) },
    measures: {
      count: { name: 'count', type: 'count', sql: orders.id },
      parcelNumbers: { name: 'parcelNumbers', type: 'sum', sql: parcels.id }
    }
  })
}

function campaignsCube(options: LayerOptions, target: Target): Cube {
  return defineCube('Campaigns', {
    sql: ctx => ({ from: campaigns, where: eq(campaigns.org, tenant(ctx)) }),
    joins: {
      Orders: {
        targetCube: target('Orders'),
        relationship: 'belongsToMany',
        sqlJoinType: options.joinTypes?.orders,
        on: [],
        through: {
          table: campaignOrders,
          sourceKey: [{ source: campaigns.id, target: campaignOrders.campaignId }],
          targetKey: [{ source: campaignOrders.orderId, target: orders.id }],
          securitySql: securityContext => eq(campaignOrders.org, securityContext.org as number)
        }
      }
    },
    dimensions: { id: primaryKey(campaigns.id), name: dimension('name', campaigns.name) },
    measures: { count: { name: 'count', type: 'count', sql: campaigns.id } }
  })
}

describe('Measures past a joined cube, on exact rows', () => {
  const carrier = (value: string): Filter => ({ member: 'Parcels.carrier', operator: 'equals', values: [value] })
  const sku = (value: string): Filter => ({ member: 'Items.sku', operator: 'equals', values: [value] })

  /** The result as arrays of the dimensions and then the measures, in dimension order. */
  async function rows(query: SemanticQuery, layer = createLayer()) {
    const members = [...query.dimensions ?? [], ...query.measures ?? []]
    const { data } = await layer.executeMultiCubeQuery(query, { org: 1 })
    return data.map(row => members.map(member => row[member])).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
  }

  it('reads the order once per parcel inside the parcel subtotal, also beside another collection', async () => {
    const query = { dimensions: ['Orders.region'], measures: ['Parcels.count', 'Parcels.orderNumbers'] }
    // North has three parcels on order 1 and one on order 4.
    expect(await rows(query)).toEqual([['East', 1, 5], ['North', 4, 7], ['South', 2, 4], ['West', 0, null]])
    expect(await rows({ ...query, measures: [...query.measures, 'Invoices.count'] }))
      .toEqual([['East', 1, 5, 0], ['North', 4, 7, 2], ['South', 2, 4, 1], ['West', 0, null, 0]])
  })

  it('refuses an order measure that needs a single parcel when several can match', async () => {
    await expect(rows({ dimensions: ['Orders.region'], measures: ['Orders.parcelNumbers', 'Parcels.count'] }))
      .rejects.toThrow(/Orders.parcelNumbers.*Parcels/)
  })

  it('joins parcels to their order even when the invoice subtotal exposes the same order column', async () => {
    const layer = createLayer({ invoiceOrder: true })
    const query = { dimensions: ['Orders.id'], measures: ['Parcels.count', 'Invoices.count'] }
    expect(await rows(query, layer)).toEqual([[1, 3, 2], [2, 2, 1], [3, 0, 0], [4, 1, 0], [5, 1, 0]])
  })

  describe('a dimension on the cube in between', () => {
    const perCarrier = [
      ['East', 'Air', 0],
      ['North', 'Air', 3],
      ['North', 'Sea', 1],
      ['South', 'Air', 1],
      ['South', 'Sea', 0],
      ['West', null, 0]
    ]
    const query: SemanticQuery = { measures: ['Items.count'], dimensions: ['Orders.region', 'Parcels.carrier'] }

    it('counts the items of each parcel group, with 0 for a parcel without items and an order without parcels', async () => {
      expect(await rows(query)).toEqual(perCarrier)
    })

    it('gives the same rows when both cubes declare the join', async () => {
      expect(await rows(query, createLayer({ itemsToParcels: true }))).toEqual(perCarrier)
    })

    it('adds up to the totals without that dimension', async () => {
      expect(await rows({ measures: ['Items.count'], dimensions: ['Orders.region'] }))
        .toEqual([['East', 0], ['North', 4], ['South', 1], ['West', 0]])
    })

    it('reads each item once for filtered counts, sums, minimums and maximums', async () => {
      expect(await rows({
        measures: ['Items.countOfA', 'Items.quantity', 'Items.smallest', 'Items.largest'],
        dimensions: ['Orders.region', 'Parcels.carrier'],
        filters: [carrier('Air')]
      })).toEqual([
        ['East', 'Air', 0, null, null, null],
        ['North', 'Air', 2, 13, 1, 10],
        ['South', 'Air', 1, 4, 4, 4]
      ])
    })

    it('counts only parcel groups with an item matching the requested SKU', async () => {
      // Item 101 on parcel 10 is the only visible item with SKU b.
      expect(await rows({ ...query, filters: [sku('b')] })).toEqual([['North', 'Air', 1]])
    })

    it('applies a filter group that names both cubes to the joined rows', async () => {
      expect(await rows({ ...query, filters: [{ or: [carrier('Sea'), sku('b')] }] }))
        .toEqual([['North', 'Air', 1], ['North', 'Sea', 1], ['South', 'Sea', 0]])
    })

    it('moves each member of an and group to the cube it names', async () => {
      expect(await rows({ measures: ['Items.count'], dimensions: ['Orders.region'], filters: [{ and: [carrier('Air'), sku('b')] }] }))
        .toEqual([['North', 1]])
    })

    it('keeps only parcel groups with items in the requested month', async () => {
      const { data } = await createLayer().executeMultiCubeQuery({
        ...query,
        timeDimensions: [{ dimension: 'Items.packedAt', granularity: 'month', dateRange: ['2024-02-01', '2024-02-29'] }]
      }, { org: 1 })
      const months = data.map(row => [
        row['Orders.region'], row['Parcels.carrier'], row['Items.packedAt'] && new Date(row['Items.packedAt'] as string).toISOString().slice(0, 7), row['Items.count']
      ])
      expect(months.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)).toEqual([
        ['North', 'Air', '2024-02', 1],
        ['North', 'Sea', '2024-02', 1]
      ])
    })

    it('counts by a cube that is joined to the one in between', async () => {
      expect(await rows({ measures: ['Items.count'], dimensions: ['Orders.region', 'Depots.city'] })).toEqual([
        ['East', 'Bergen', 0],
        ['North', 'Bergen', 1],
        ['North', 'Oslo', 3],
        ['South', 'Bergen', 0],
        ['South', 'Oslo', 1],
        ['West', null, 0]
      ])
    })

    it('sorts and pages by the measure', async () => {
      const { data } = await createLayer().executeMultiCubeQuery({ ...query, order: { 'Items.count': 'desc' }, limit: 1 }, { org: 1 })
      expect(data).toEqual([{ 'Orders.region': 'North', 'Parcels.carrier': 'Air', 'Items.count': 3 }])
    })
  })

  describe('a filter on the cube in between', () => {
    it('counts only the items of parcels that match, with 0 for a match without items', async () => {
      expect(await rows({ measures: ['Items.count'], dimensions: ['Orders.region'], filters: [carrier('Air')] }))
        .toEqual([['East', 0], ['North', 3], ['South', 1]])
    })

    it('returns one total without dimensions', async () => {
      expect(await rows({
        measures: ['Items.count'],
        filters: [{ member: 'Orders.region', operator: 'equals', values: ['North'] }, carrier('Air')]
      })).toEqual([[3]])
    })
  })

  describe('a many-to-many join after a hasMany join', () => {
    it('counts a tag once per region, whatever number of parcels have it', async () => {
      expect(await rows({ measures: ['Tags.count', 'Tags.weight'], dimensions: ['Orders.region'] }))
        .toEqual([['East', 0, null], ['North', 2, 12], ['South', 1, 5], ['West', 0, null]])
    })

    it('keeps untagged parcels and their items beside tag totals', async () => {
      const query = { measures: ['Parcels.count', 'Items.count', 'Tags.count'], dimensions: ['Parcels.carrier'] }
      expect(await rows(query)).toEqual([['Air', 5, 4, 1], ['Sea', 2, 1, 1]])
    })

    it('counts a tag once per parcel group', async () => {
      expect(await rows({ measures: ['Tags.count'], dimensions: ['Orders.region', 'Parcels.carrier'] })).toEqual([
        ['East', 'Air', 0],
        ['North', 'Air', 1],
        ['North', 'Sea', 1],
        ['South', 'Air', 1],
        ['South', 'Sea', 0],
        ['West', null, 0]
      ])
    })

    it('counts the tags of parcels that match a filter', async () => {
      expect(await rows({ measures: ['Tags.count'], dimensions: ['Orders.region'], filters: [carrier('Air')] }))
        .toEqual([['East', 0], ['North', 1], ['South', 1]])
    })
  })

  it('counts an item once when several links lead to its order', async () => {
    expect(await rows({ measures: ['Items.count'], dimensions: ['Campaigns.name'] }))
      .toEqual([['Autumn', 1], ['Spring', 4], ['Winter', 0]])
  })

  it.each([{ orders: 'inner' }, { parcels: 'inner' }] as const)('respects an explicit inner join on the path to a subtotal (%o)', async joinTypes => {
    const query = { measures: ['Items.count'], dimensions: ['Campaigns.name'] }
    expect(await rows(query, createLayer({ joinTypes }))).toEqual([['Autumn', 1], ['Spring', 4]])
  })

  it('keeps an empty campaign only when the path to its items is optional', async () => {
    const query = { measures: ['Items.count'], dimensions: ['Campaigns.name', 'Tags.name'] }
    const outer = await rows(query)
    expect(outer).toContainEqual(['Winter', null, 0])
    const inner = await rows(query, createLayer({ joinTypes: { orders: 'inner', parcels: 'inner' } }))
    expect(inner).toEqual(outer.filter(([name]) => name !== 'Winter'))
  })

  it('drops an order without a parcel when the query reads parcels over an inner join', async () => {
    expect(await rows({ measures: ['Items.count'], dimensions: ['Orders.region', 'Parcels.carrier'] }, createLayer({ joinTypes: { parcels: 'inner' } })))
      .toEqual([['East', 'Air', 0], ['North', 'Air', 3], ['North', 'Sea', 1], ['South', 'Air', 1], ['South', 'Sea', 0]])
  })

  it('counts an item once for each tag of its parcel', async () => {
    expect(await rows({ measures: ['Items.count'], dimensions: ['Orders.region', 'Tags.name'] })).toEqual([
      ['East', null, 0],
      ['North', 'fragile', 3],
      ['North', 'heavy', 1],
      ['North', null, 2],
      ['South', 'fragile', 1],
      ['South', null, 0],
      ['West', null, 0]
    ])
  })

  it('keeps the source table in scope when the junction compares a second column', async () => {
    const query = { measures: ['Parcels.count'], dimensions: ['Orders.region', 'Tags.name'] }
    const result = await rows(query, createLayer({ compareSourceOrg: true }))
    expect(result).toEqual(await rows(query))
    expect(result).toContainEqual(['North', 'fragile', 3])
    expect(result).toContainEqual(['West', null, 0])
  })

  it('keeps the tenant filter when a key comparison is raw SQL with an OR', async () => {
    for (const query of [
      { measures: ['Items.count'], dimensions: ['Orders.region', 'Parcels.id'] },
      { measures: ['Tags.count'], dimensions: ['Orders.region', 'Tags.name'] }
    ]) {
      expect(await rows(query, createLayer({ looseComparators: true }))).toEqual(await rows(query))
    }
  })

  it.each<[string, (plan: QueryNode) => QueryNode]>([
    ['a filter on the measure', plan => ({ ...plan, filters: [{ member: 'Items.count', operator: 'gt', values: [100] }] })],
    ['a filter on another measure', plan => ({ ...plan, filters: [{ member: 'Orders.count', operator: 'gt', values: [100] }] })],
  ])('applies %s added by an optimiser to the grouped totals', async (_, rewrite) => {
    const layer = createLayer({ planOptimiser: { name: 'rewrite', optimise: plan => plan.type === 'query' ? rewrite(plan) : plan } })
    expect(await rows({ measures: ['Items.count'], dimensions: ['Orders.region', 'Parcels.carrier'] }, layer)).toEqual([])
  })

  it('uses the average selected by an optimiser, including the new column name', async () => {
    const layer = createLayer({ planOptimiser: {
      name: 'average',
      optimise: plan => plan.type === 'query' ? {
        ...plan, measures: plan.measures.map(measure => ({ ...measure, name: 'Items.averageQuantity', localName: 'averageQuantity' }))
      } : plan
    } })
    const dimensions = ['Orders.region', 'Parcels.carrier']
    const { data } = await layer.executeMultiCubeQuery({ measures: ['Items.count'], dimensions }, { org: 1 })
    expect(data).toHaveLength(6)
    expect(data).toContainEqual({ 'Orders.region': 'North', 'Parcels.carrier': 'Air', 'Items.averageQuantity': 13 / 3 })
    expect(data).toContainEqual({ 'Orders.region': 'North', 'Parcels.carrier': 'Sea', 'Items.averageQuantity': 3 })
  })

  describe('alternative paths and repeated tables', () => {
    const dimensions = ['Orders.region', 'Parcels.carrier']
    const byCarrier: SemanticQuery = { measures: ['Items.count'], dimensions }
    const byTag: SemanticQuery = { measures: ['Items.count'], dimensions: ['Orders.region', 'Tags.name'] }
    const above = (member: string): Filter => ({ member, operator: 'gt', values: [1] })
    const strategy = (query: SemanticQuery, options?: LayerOptions) =>
      createLayer(options).analyzeQuery(query, { org: 1 }).querySummary.measureStrategy

    it.each<[string, SemanticQuery]>([
      ['a measure with its own aggregation', { measures: ['Items.shareOfA'], dimensions }],
      ['an average', { measures: ['Items.averageQuantity'], dimensions }],
      ['a distinct count', { measures: ['Items.skus'], dimensions }],
      ['measures of two cubes', { measures: ['Items.count', 'Invoices.count'], dimensions }],
      ['a filter on the measure', { ...byCarrier, filters: [above('Items.count')] }],
      ['a filter on a measure of the cube in between', { ...byCarrier, filters: [above('Parcels.count')] }],
      ['a filter on a measure of the first cube', { ...byCarrier, filters: [above('Orders.count')] }],
      ['an ungrouped query', { measures: ['Items.quantity'], dimensions, ungrouped: true }]
    ])('does not read %s by key', (_, query) => {
      expect(strategy(query)).not.toBe('keysDeduplication')
    })

    it.each<[string, LayerOptions]>([
      ['the items have no declared primary key', { itemsWithoutKey: true }],
      ['a filtered cube declares another path to them', { ordersToItems: true }]
    ])('follows the preferred parcel path when %s', async (_, options) => {
      const query = { ...byCarrier, filters: [{ member: 'Orders.region', operator: 'set' as const, values: [] }] }
      expect(await rows(query, createLayer(options))).toEqual(await rows(query))
    })

    it('leaves out orders without parcels on a right join', async () => {
      expect(await rows(byCarrier, createLayer({ joinTypes: { parcels: 'right' } })))
        .toEqual((await rows(byCarrier)).filter(([region]) => region !== 'West'))
    })

    it('uses the invoice reached from a tag when it declares its own join', async () => {
      const query = { measures: ['Tags.count'], dimensions: ['Orders.region', 'Invoices.id'] }
      expect(await rows(query, createLayer({ tagsToInvoices: true }))).toEqual([['North', 1, 1], ['North', 2, 1], ['South', 1, 1]])
    })

    it('follows the tags’ own item link', async () => {
      expect(await rows(byTag, createLayer({ tagsAndItems: 'tags have items' })))
        .toEqual([['North', 'fragile', 1], ['North', 'heavy', 1]])
    })

    it.each(['tags have invoices with items', 'items have tags'] as const)('keeps the parcel path when %s', async tagsAndItems => {
      expect(await rows(byTag, createLayer({ tagsAndItems }))).toEqual(await rows(byTag))
    })

    it('counts each item once per depot city when its own join repeats it', async () => {
      const ownJoins = { Items: [{ table: depots, on: eq(depots.org, items.org), type: 'left' as const }] }
      const grouped = await rows({ ...byCarrier, dimensions: [...dimensions, 'Items.depotCity'] }, createLayer({ ownJoins }))
      expect(grouped).toEqual([
        ['East', 'Air', null, 0], ['North', 'Air', 'Bergen', 3], ['North', 'Air', 'Oslo', 3],
        ['North', 'Air', null, 0], ['North', 'Sea', 'Bergen', 1], ['North', 'Sea', 'Oslo', 1],
        ['South', 'Air', 'Bergen', 1], ['South', 'Air', 'Oslo', 1], ['South', 'Sea', null, 0], ['West', null, null, 0]
      ])
    })

    const ofSeaParcel = { on: sql`${parcels.orderId} = ${orders.id} and ${parcels.carrier} = 'Sea'`, type: 'left' as const }
    it.each<[string, LayerOptions]>([
      ['the parcel table', { ownJoins: { Orders: [{ table: parcels, ...ofSeaParcel }] } }],
      ['the parcel table as raw SQL', { ownJoins: { Orders: [{ table: sql`"parcels"`, ...ofSeaParcel }] } }],
      ['the parcel table that Parcels reads as raw SQL', { rawParcels: true, ownJoins: { Orders: [{ table: parcels, ...ofSeaParcel }] } }]
    ])('groups by each parcel’s own carrier when the order cube joins %s', async (_, options) => {
      expect(await rows(byCarrier, createLayer(options)))
        .toEqual(await rows(byCarrier))
    })

    it('groups by each parcel’s depot even when orders join a different depot', async () => {
      const ownJoins: LayerOptions['ownJoins'] = {
        Orders: [{ table: sql`depots`, on: eq(depots.city, 'Oslo'), type: 'left' }],
        Parcels: [{ table: depots, on: eq(depots.id, parcels.depotId), type: 'left' }]
      }
      expect(await rows({ measures: ['Items.count'], dimensions: ['Orders.region', 'Parcels.depotCity'] }, createLayer({ ownJoins })))
        .toEqual([['East', 'Bergen', 0], ['North', 'Bergen', 1], ['North', 'Oslo', 3], ['South', 'Bergen', 0], ['South', 'Oslo', 1], ['West', null, 0]])
    })
  })
})

describe('Measures past a joined cube, on the test engine', () => {
  type Row = Record<string, unknown>
  const organisationId = Number(testSecurityContexts.org1.organisationId)
  let executor: QueryExecutor
  let cubes: Map<string, Cube>
  let close: () => void
  let departmentRows: Row[]
  let employeeRows: Row[]
  let productivityRows: Row[]
  let membershipRows: Row[]
  let teamRows: Row[]

  beforeAll(async () => {
    const created = await createTestDatabaseExecutor()
    close = created.close
    executor = new QueryExecutor(created.executor)
    const { departments, employees, productivity, employeeTeams, teams } = await getTestSchema()

    const productivityCube: Cube = defineCube('Productivity', {
      sql: ctx => ({ from: productivity, where: eq(productivity.organisationId, ctx.securityContext.organisationId) }),
      dimensions: { id: primaryKey(productivity.id), happinessIndex: { name: 'happinessIndex', type: 'number', sql: productivity.happinessIndex } },
      measures: {
        count: { name: 'count', type: 'count', sql: productivity.id },
        linesOfCode: { name: 'linesOfCode', type: 'sum', sql: productivity.linesOfCode }
      }
    })
    const teamsCube: Cube = defineCube('Teams', {
      sql: ctx => ({
        from: teams,
        where: and(
          eq(teams.organisationId, ctx.securityContext.organisationId),
          ctx.securityContext.onlyTeamsWithLead
            ? inArray(teams.id, ctx.db.select({ id: employeeTeams.teamId }).from(employeeTeams).where(eq(employeeTeams.role, 'lead')))
            : undefined
        )!
      }),
      dimensions: { id: primaryKey(teams.id), name: dimension('name', teams.name) },
      measures: { count: { name: 'count', type: 'count', sql: teams.id } }
    })
    const employeesCube: Cube = defineCube('Employees', {
      sql: ctx => ({ from: employees, where: eq(employees.organisationId, ctx.securityContext.organisationId) }),
      joins: {
        Productivity: { targetCube: () => productivityCube, relationship: 'hasMany', on: [{ source: employees.id, target: productivity.employeeId }] },
        Teams: {
          targetCube: () => teamsCube,
          relationship: 'belongsToMany',
          on: [],
          through: {
            table: employeeTeams,
            sourceKey: [{ source: employees.id, target: employeeTeams.employeeId }],
            targetKey: [{ source: employeeTeams.teamId, target: teams.id }],
            securitySql: securityContext => eq(employeeTeams.organisationId, securityContext.organisationId)
          }
        }
      },
      dimensions: { id: primaryKey(employees.id), name: dimension('name', employees.name) },
      measures: {
        count: { name: 'count', type: 'count', sql: employees.id },
        allocatedBudget: { name: 'allocatedBudget', type: 'sum', sql: departments.budget }
      }
    })
    const departmentsCube: Cube = defineCube('Departments', {
      sql: ctx => ({ from: departments, where: eq(departments.organisationId, ctx.securityContext.organisationId) }),
      joins: {
        Employees: { targetCube: () => employeesCube, relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] }
      },
      dimensions: { id: primaryKey(departments.id), name: dimension('name', departments.name) },
      measures: { count: { name: 'count', type: 'count', sql: departments.id } }
    })
    cubes = new Map([departmentsCube, employeesCube, productivityCube, teamsCube].map(cube => [cube.name, cube]))

    const db = created.executor.db
    const ownRows = (table: typeof departments): Promise<Row[]> =>
      db.select().from(table).where(eq(table.organisationId, organisationId))
    departmentRows = await ownRows(departments)
    employeeRows = await ownRows(employees)
    productivityRows = await ownRows(productivity)
    teamRows = await ownRows(teams)
    const teamIds = new Set(teamRows.map(team => Number(team.id)))
    membershipRows = (await ownRows(employeeTeams)).filter(membership => teamIds.has(Number(membership.teamId)))
    if (created.executor.getEngineType() === 'mysql') {
      // With current statistics, MySQL 26.10 can return rows that a subquery in a join condition excludes
      await created.executor.execute(sql`analyze table ${departments}, ${employees}, ${employeeTeams}, ${teams}`)
    }
  })

  afterAll(() => close?.())

  /** Sum one value per distinct record into the group of each department and employee, keeping groups without records at 0. */
  function totals(
    group: (department: Row, employee: Row | undefined) => string | undefined,
    records: (employee: Row) => Array<[id: unknown, value: number]>
  ) {
    const groups = new Map<string, Map<unknown, number>>()
    for (const department of departmentRows) {
      const staff = employeeRows.filter(employee => Number(employee.departmentId) === Number(department.id))
      for (const employee of staff.length > 0 ? staff : [undefined]) {
        const key = group(department, employee)
        if (key === undefined) continue
        const seen = groups.get(key) ?? new Map<unknown, number>()
        for (const [id, value] of employee ? records(employee) : []) seen.set(id, value)
        groups.set(key, seen)
      }
    }
    return Object.fromEntries(Array.from(groups, ([key, seen]) => [key, Array.from(seen.values()).reduce((sum, value) => sum + value, 0)]))
  }

  async function grouped(query: SemanticQuery, access: Record<string, unknown> = {}) {
    const { data } = await executor.execute(cubes, query, { ...testSecurityContexts.org1, ...access })
    return Object.fromEntries(data.map(row => [
      (query.dimensions ?? []).map(name => row[name]).join('|'), Number(row[query.measures![0]])
    ]))
  }

  const productivityOf = (value: (row: Row) => number) => (employee: Row) => productivityRows
    .filter(row => Number(row.employeeId) === Number(employee.id))
    .map((row): [unknown, number] => [row.id, value(row)])
  const teamsOf = (employee: Row) => membershipRows
    .filter(row => Number(row.employeeId) === Number(employee.id))
    .map((row): [unknown, number] => [row.teamId, 1])
  /** The employee's teams in its department's groups: 1 for a visible team, and the department alone at 0 for a hidden team or no team. */
  const visibleTeamGroups = (department: Row, employee: Row, visible: Row[]) => {
    const groups: Record<string, number> = {}
    const own = teamsOf(employee)
    if (own.length === 0) groups[`${department.name}|`] = 0
    for (const [teamId] of own) {
      const team = visible.find(candidate => Number(candidate.id) === Number(teamId))
      groups[`${department.name}|${team?.name ?? ''}`] = team ? 1 : 0
    }
    return groups
  }

  it('sums a parent column once for each visible employee', async () => {
    const expected = totals(department => String(department.name), employee => {
      const department = departmentRows.find(row => Number(row.id) === Number(employee.departmentId))!
      return [[employee.id, Number(department.budget)]]
    })
    expect(Object.values(expected).some(value => value > 0)).toBe(true)
    expect(await grouped({ measures: ['Employees.allocatedBudget'], dimensions: ['Departments.name'] })).toEqual(expected)
  })

  it('refuses a department measure on an employee column, which several employees can supply, before any SQL runs', async () => {
    const { employees } = await getTestSchema()
    const departmentsCube = cubes.get('Departments')!
    const withStaffSalaries: Cube = {
      ...departmentsCube,
      measures: { ...departmentsCube.measures, staffSalaries: { name: 'staffSalaries', type: 'sum', sql: employees.salary } }
    }
    const member = 'Departments.staffSalaries'
    const key = 'server.errors.join.measureFromMany'

    await expectRefusedBeforeSql(new Map(cubes).set('Departments', withStaffSalaries).values(), { measures: [member, 'Employees.count'] },
      t(key, { member, cube: 'Employees' }), [{ code: key, members: [member] }])
  })

  it('groups by the cube in between', async () => {
    const expected = totals(
      (department, employee) => `${department.name}|${employee?.name ?? ''}`,
      productivityOf(row => Number(row.linesOfCode ?? 0))
    )
    expect(Object.values(expected)).toContain(0)
    expect(await grouped({ measures: ['Productivity.linesOfCode'], dimensions: ['Departments.name', 'Employees.name'] })).toEqual(expected)
  })

  it('filters on the cube in between', async () => {
    const names = employeeRows.slice(0, 5).map(employee => String(employee.name))
    const expected = totals(
      (department, employee) => employee && names.includes(String(employee.name)) ? String(department.name) : undefined,
      productivityOf(() => 1)
    )
    expect(Object.keys(expected).length).toBeGreaterThan(0)
    expect(await grouped({
      measures: ['Productivity.count'],
      dimensions: ['Departments.name'],
      filters: [{ member: 'Employees.name', operator: 'equals', values: names }]
    })).toEqual(expected)
  })

  it('counts each team once per department through the membership table', async () => {
    const expected = totals(department => String(department.name), teamsOf)
    expect(Math.max(...Object.values(expected))).toBeGreaterThan(1)
    expect(await grouped({ measures: ['Teams.count'], dimensions: ['Departments.name'] })).toEqual(expected)
  })

  it('hides the teams that a subquery in the access rule excludes', async () => {
    const withLead = new Set(membershipRows.filter(row => row.role === 'lead').map(row => Number(row.teamId)))
    const visible = teamRows.filter(team => withLead.has(Number(team.id)))
    expect(visible.length).toBeGreaterThan(0)
    expect(visible.length).toBeLessThan(teamRows.length)

    const expected: Record<string, number> = {}
    for (const department of departmentRows) {
      const staff = employeeRows.filter(employee => Number(employee.departmentId) === Number(department.id))
      if (staff.length === 0) expected[`${department.name}|`] = 0
      for (const employee of staff) Object.assign(expected, visibleTeamGroups(department, employee, visible))
    }
    expect(await grouped({ measures: ['Teams.count'], dimensions: ['Departments.name', 'Teams.name'] }, { onlyTeamsWithLead: true })).toEqual(expected)
  })
})
