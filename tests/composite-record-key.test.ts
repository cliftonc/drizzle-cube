import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { int as mysqlInt, mysqlTable, primaryKey as mysqlKey } from 'drizzle-orm/mysql-core'
import { int as storeInt, singlestoreTable, primaryKey as storeKey } from 'drizzle-orm/singlestore-core'
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import { getNonNullablePrimaryKey } from '../src/server/logical-plan/table-primary-key'
import type { Cube, SemanticQuery } from '../src/server/types'

it('uses the schema columns of table-level keys on MySQL and SingleStore', () => {
  const mysql = mysqlTable('items', { batch: mysqlInt(), item: mysqlInt(), price: mysqlInt() },
    table => [mysqlKey({ columns: [table.batch, table.item] })])
  const store = singlestoreTable('items', { batch: storeInt(), item: storeInt(), price: storeInt() },
    table => [storeKey({ columns: [table.batch, table.item] })])
  for (const [table, engine] of [[mysql, 'mysql'], [store, 'singlestore']] as const) {
    const key = getNonNullablePrimaryKey(table, engine)
    expect(key).toHaveLength(2)
    expect(key[0]).toBe(table.batch)
    expect(key[1]).toBe(table.item)
  }
})

const compositeItems = sqliteTable('composite_items', {
  batch: integer().notNull(),
  sku: text().notNull(),
  price: integer()
}, table => [primaryKey({ columns: [table.batch, table.sku] })])

const singleKeyItems = sqliteTable('composite_items', {
  batch: integer().notNull(),
  sku: text().notNull(),
  price: integer()
}, table => [primaryKey({ columns: [table.sku] })])

const witnesses = sqliteTable('item_witnesses', {
  id: integer().primaryKey(),
  batch: integer().notNull(),
  sku: text().notNull(),
  region: text().notNull(),
  channel: text().notNull()
})

const alternative = sqliteTable('alternative_route', {
  batch: integer().notNull(),
  sku: text().notNull()
})

const query: SemanticQuery = {
  dimensions: ['Witnesses.region', 'Witnesses.channel'],
  measures: ['Items.totalPrice', 'Items.count'],
  filters: [{ member: 'Items.count', operator: 'gt', values: [0] }],
  order: { 'Witnesses.region': 'asc', 'Witnesses.channel': 'asc' }
}

describe('aggregation by composite owner key', () => {
  let database: Database.Database

  beforeEach(() => {
    database = new Database(':memory:')
    database.exec(`
      CREATE TABLE composite_items (
        batch INTEGER NOT NULL, sku TEXT COLLATE NOCASE NOT NULL, price INTEGER,
        PRIMARY KEY (batch, sku COLLATE BINARY)
      );
      CREATE TABLE item_witnesses (id INTEGER PRIMARY KEY, batch INTEGER NOT NULL, sku TEXT NOT NULL, region TEXT NOT NULL, channel TEXT NOT NULL);
      CREATE TABLE alternative_route (batch INTEGER NOT NULL, sku TEXT NOT NULL);
      INSERT INTO composite_items VALUES (1, 'a', 10), (1, 'b', 10), (2, 'a', 10), (2, 'b', 90);
      INSERT INTO item_witnesses (batch, sku, region, channel) VALUES
        (1, 'a', 'east', 'store'), (1, 'a', 'east', 'store'), (1, 'b', 'east', 'store'), (2, 'a', 'east', 'store'),
        (1, 'a', 'east', 'web'), (1, 'a', 'east', 'web'), (2, 'a', 'east', 'web'),
        (1, 'b', 'west', 'store');
    `)
  })

  afterEach(() => database.close())

  function createLayer(completeKey: boolean, {
    optionalOwner = false, exactSkuMatch = false, reverseLeftJoin = false, ownerJoinType = 'left',
    singleKey = false, batchKey = !singleKey
  }: {
    optionalOwner?: boolean
    exactSkuMatch?: boolean
    reverseLeftJoin?: boolean
    ownerJoinType?: 'left' | 'inner'
    singleKey?: boolean
    batchKey?: boolean
  } = {}) {
    const items = singleKey ? singleKeyItems : compositeItems
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    let itemsCube: Cube
    const alternativeCube = defineCube('Alternative', {
      sql: ctx => ({ from: alternative, where: ctx.securityContext.batch == null ? sql`true` : eq(alternative.batch, Number(ctx.securityContext.batch)) }),
      measures: {},
      dimensions: {},
      joins: {
        Items: {
          targetCube: () => itemsCube,
          relationship: 'belongsTo',
          on: [
            ...(!singleKey ? [{ source: alternative.batch, target: items.batch }] : []),
            { source: alternative.sku, target: items.sku }
          ]
        }
      }
    })
    const witnessesCube = defineCube('Witnesses', {
      sql: ctx => ({ from: witnesses, where: ctx.securityContext.batch == null ? sql`true` : eq(witnesses.batch, Number(ctx.securityContext.batch)) }),
      measures: { count: { name: 'count', type: 'count', sql: witnesses.id } },
      ...(optionalOwner && {
        joins: {
          Items: {
            targetCube: () => itemsCube,
            relationship: 'belongsTo' as const,
            sqlJoinType: ownerJoinType,
            on: [
              ...(!singleKey ? [{ source: witnesses.batch, target: items.batch }] : []),
              { source: witnesses.sku, target: items.sku }
            ]
          }
        }
      }),
      // Make Items reachable from Witnesses during primary-cube selection.
      // The query planner uses the shorter reversed Items -> Witnesses edge.
      ...(reverseLeftJoin && {
        joins: {
          Alternative: {
            targetCube: () => alternativeCube,
            relationship: 'belongsTo' as const,
            on: [
              { source: witnesses.batch, target: alternative.batch },
              { source: witnesses.sku, target: alternative.sku }
            ]
          }
        }
      }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: witnesses.id, primaryKey: true },
        region: { name: 'region', type: 'string', sql: witnesses.region },
        channel: { name: 'channel', type: 'string', sql: witnesses.channel }
      }
    })
    itemsCube = defineCube('Items', {
      sql: ctx => ({ from: items, where: ctx.securityContext.batch == null ? sql`true` : eq(items.batch, Number(ctx.securityContext.batch)) }),
      joins: {
        Witnesses: {
          targetCube: () => witnessesCube,
          relationship: 'hasMany',
          sqlJoinType: reverseLeftJoin ? 'left' : 'inner',
          on: [
            ...(!singleKey ? [{ source: items.batch, target: witnesses.batch }] : []),
            {
              source: items.sku,
              target: witnesses.sku,
              ...(exactSkuMatch && { as: (source, target) => sql`${source} COLLATE BINARY = ${target}` })
            }
          ]
        }
      },
      dimensions: {
        sku: { name: 'sku', type: 'string', sql: items.sku, primaryKey: completeKey },
        batch: { name: 'batch', type: 'number', sql: items.batch, primaryKey: batchKey },
        price: { name: 'price', type: 'number', sql: items.price }
      },
      measures: {
        totalPrice: { name: 'totalPrice', type: 'sum', sql: items.price },
        count: { name: 'count', type: 'count', sql: items.batch },
        countRows: { name: 'countRows', type: 'count', sql: sql`1` },
        distinctBatches: { name: 'distinctBatches', type: 'countDistinct', sql: items.batch }
      }
    })
    layer.registerCube(itemsCube)
    layer.registerCube(witnessesCube)
    if (reverseLeftJoin) layer.registerCube(alternativeCube)
    return layer
  }

  it('keeps both parts of the scoped identity when the same SKU occurs in two batches', async () => {
    database.exec("UPDATE composite_items SET price = 7 WHERE batch = 2 AND sku = 'a'")
    const layer = createLayer(true)
    for (const [batch, total] of [[1, 20], [2, 7], [1, 20]]) {
      const { data } = await layer.execute(query, { batch })
      expect(data[0]).toEqual({
        'Witnesses.region': 'east', 'Witnesses.channel': 'store', 'Items.totalPrice': total, 'Items.count': 3 - batch
      })
    }
  })

  it('counts each full owner key once in each full group tuple', async () => {
    const { data } = await createLayer(true).execute(query, {})
    expect(data).toEqual([
      { 'Witnesses.region': 'east', 'Witnesses.channel': 'store', 'Items.totalPrice': 30, 'Items.count': 3 },
      { 'Witnesses.region': 'east', 'Witnesses.channel': 'web', 'Items.totalPrice': 20, 'Items.count': 2 },
      { 'Witnesses.region': 'west', 'Witnesses.channel': 'store', 'Items.totalPrice': 10, 'Items.count': 1 }
    ])
  })

  it('keeps the group whose optional owner fails a filter inside the key CTE', async () => {
    const { data } = await createLayer(true, { optionalOwner: true }).execute({
      ...query,
      filters: [{ member: 'Items.sku', operator: 'equals', values: ['a'] }]
    }, {})
    expect(data).toEqual([
      { 'Witnesses.region': 'east', 'Witnesses.channel': 'store', 'Items.totalPrice': 20, 'Items.count': 2 },
      { 'Witnesses.region': 'east', 'Witnesses.channel': 'web', 'Items.totalPrice': 20, 'Items.count': 2 },
      { 'Witnesses.region': 'west', 'Witnesses.channel': 'store', 'Items.totalPrice': null, 'Items.count': 0 }
    ])
  })

  it('keeps the exact key identity when a SQLite column has a different collation than its primary key', async () => {
    database.exec("INSERT INTO composite_items VALUES (1, 'A', 20)")
    const { data } = await createLayer(true, { exactSkuMatch: true }).execute(query, {})
    expect(data).toEqual([
      { 'Witnesses.region': 'east', 'Witnesses.channel': 'store', 'Items.totalPrice': 30, 'Items.count': 3 },
      { 'Witnesses.region': 'east', 'Witnesses.channel': 'web', 'Items.totalPrice': 20, 'Items.count': 2 },
      { 'Witnesses.region': 'west', 'Witnesses.channel': 'store', 'Items.totalPrice': 10, 'Items.count': 1 }
    ])
  })

  it('keeps both exact identities in a retained key-only CTE', async () => {
    database.exec(`
      INSERT INTO composite_items VALUES (1, 'A', 20);
      INSERT INTO item_witnesses VALUES (9, 1, 'A', 'east', 'store');
    `)
    const layer = createLayer(true, { optionalOwner: true })
    const retainedKeyQuery: SemanticQuery = {
      measures: query.measures,
      dimensions: ['Witnesses.id'],
      filters: [
        { member: 'Witnesses.id', operator: 'equals', values: [1, 9] },
        { member: 'Items.sku', operator: 'equals', values: ['a'] }
      ],
      order: { 'Witnesses.id': 'asc' }
    }
    const compiled = await layer.dryRun(retainedKeyQuery, {})
    expect(compiled.sql).toMatch(/with\s+"items_agg"\s+as\s*\(/i)
    const { data } = await layer.execute(retainedKeyQuery, {})
    expect(data).toEqual([
      { 'Witnesses.id': 1, 'Items.totalPrice': 10, 'Items.count': 1 },
      { 'Witnesses.id': 9, 'Items.totalPrice': 20, 'Items.count': 1 }
    ])
  })

  it('preserves the CTE comparison collation for a reversed composite join', async () => {
    database.exec(`
      INSERT INTO item_witnesses VALUES (9, 1, 'B', 'east', 'store'), (10, 1, 'b', 'east', 'store');
    `)
    const { data } = await createLayer(true, { reverseLeftJoin: true }).execute({
      measures: ['Items.distinctBatches'],
      dimensions: ['Witnesses.id'],
      filters: [{ member: 'Witnesses.id', operator: 'gte', values: [9] }],
      order: { 'Witnesses.id': 'asc' }
    }, {})
    expect(data).toEqual([
      { 'Witnesses.id': 9, 'Items.distinctBatches': 0 },
      { 'Witnesses.id': 10, 'Items.distinctBatches': 1 }
    ])
  })

  describe('a reversed SQLite text key comparison', () => {
    beforeEach(() => database.exec(`
      DROP TABLE composite_items;
      CREATE TABLE composite_items (
        batch INTEGER NOT NULL, sku TEXT COLLATE NOCASE NOT NULL, price INTEGER,
        PRIMARY KEY (sku COLLATE BINARY)
      );
      INSERT INTO composite_items VALUES (1, 'a', 10), (1, 'A', 20), (1, 'b', 30);
      INSERT INTO item_witnesses VALUES (9, 1, 'A', 'east', 'store'), (10, 1, 'B', 'east', 'store');
    `))

    it('keeps both exact owner keys and the unmatched witness group', async () => {
      const layer = createLayer(true, { reverseLeftJoin: true, singleKey: true })
      const { data } = await layer.execute({
        measures: query.measures,
        dimensions: ['Witnesses.id'],
        filters: [{ member: 'Witnesses.id', operator: 'equals', values: [1, 9, 10] }],
        order: { 'Witnesses.id': 'asc' }
      }, {})
      expect(data).toEqual([
        { 'Witnesses.id': 1, 'Items.totalPrice': 10, 'Items.count': 1 },
        { 'Witnesses.id': 9, 'Items.totalPrice': 20, 'Items.count': 1 },
        { 'Witnesses.id': 10, 'Items.totalPrice': null, 'Items.count': 0 }
      ])
    })

    it('rejects owner-dimension groups when key-only projection cannot preserve the CTE comparison', async () => {
      const measures = ['Items.totalPrice', 'Items.count']
      await expect(createLayer(true, { reverseLeftJoin: true, singleKey: true }).execute({
        ...query,
        measures,
        dimensions: [...(query.dimensions ?? []), 'Items.price']
      }, {})).rejects.toMatchObject({
        name: 'QueryValidationError',
        reasons: [{ code: 'server.errors.aggregateJoinCollation', members: measures }]
      })
    })
  })

  it('aggregates within owner-dimension groups when the direct and CTE joins compare keys in the same order', async () => {
    const { data } = await createLayer(true, { optionalOwner: true, ownerJoinType: 'inner' }).execute({
      ...query,
      dimensions: [...(query.dimensions ?? []), 'Items.price']
    }, {})
    expect(data).toEqual([
      { 'Witnesses.region': 'east', 'Witnesses.channel': 'store', 'Items.price': 10, 'Items.totalPrice': 30, 'Items.count': 3 },
      { 'Witnesses.region': 'east', 'Witnesses.channel': 'web', 'Items.price': 10, 'Items.totalPrice': 20, 'Items.count': 2 },
      { 'Witnesses.region': 'west', 'Witnesses.channel': 'store', 'Items.price': 10, 'Items.totalPrice': 10, 'Items.count': 1 }
    ])
  })

  it.each([
    { label: 'sums', measures: ['Items.totalPrice', 'Items.count'], filters: query.filters },
    { label: 'distinct counts', measures: ['Items.distinctBatches'], filters: undefined }
  ])('refuses $label in owner-dimension groups when the reversed composite join cannot preserve its comparison', async ({ measures, filters }) => {
    await expect(createLayer(true, { reverseLeftJoin: true }).execute({
      ...query,
      measures,
      filters,
      dimensions: [...(query.dimensions ?? []), 'Items.price']
    }, {})).rejects.toMatchObject({
      name: 'QueryValidationError',
      reasons: [{ code: 'server.errors.aggregateJoinCollation', members: measures }]
    })
  })

  it('allows aggregating the owner directly without both key dimensions', async () => {
    const { data } = await createLayer(false).execute({ measures: query.measures }, {})
    expect(data).toEqual([{ 'Items.totalPrice': 120, 'Items.count': 4 }])
  })

  it.each([
    { label: 'without HAVING', filters: undefined },
    { label: 'with HAVING', filters: query.filters }
  ])('aggregates once per identified witness $label', async ({ filters }) => {
    const { data } = await createLayer(false).execute({
      measures: query.measures,
      dimensions: ['Witnesses.id'],
      filters,
      order: { 'Witnesses.id': 'asc' }
    }, {})
    expect(data).toEqual(Array.from({ length: 8 }, (_, index) => ({
      'Witnesses.id': index + 1, 'Items.totalPrice': 10, 'Items.count': 1
    })))
  })

  it.each([true, false])('rejects an incomplete composite identity (batch key selected: %s)', async batchKey => {
    await expect(createLayer(false, { batchKey }).execute({ ...query, filters: undefined }, {})).rejects.toMatchObject({
      name: 'QueryValidationError',
      reasons: [{ code: 'server.errors.incompleteRecordKey', members: query.measures }]
    })
  })

  it('identifies only the owner measures affected by an incomplete key', async () => {
    await expect(createLayer(false, { optionalOwner: true }).execute({
      measures: ['Items.totalPrice', 'Witnesses.count'],
      dimensions: ['Witnesses.region']
    }, {})).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.incompleteRecordKey', members: ['Items.totalPrice'] }]
    })
  })

  it('rejects an incomplete key before the legacy count path can scan it', async () => {
    const measures = ['Items.countRows']
    await expect(createLayer(false).execute({
      measures,
      dimensions: ['Items.batch', 'Items.price', 'Witnesses.region'],
      filters: [{ member: 'Witnesses.id', operator: 'equals', values: [1] }]
    }, {})).rejects.toMatchObject({
      name: 'QueryValidationError',
      reasons: [{ code: 'server.errors.incompleteRecordKey', members: measures }]
    })
  })
})
