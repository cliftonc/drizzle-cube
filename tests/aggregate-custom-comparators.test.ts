import Database from 'better-sqlite3'
import { eq, gte, lt } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterEach, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { Cube, Filter } from '../src/server/types'
import { getTestDatabaseType } from './helpers/test-database'

const sales = sqliteTable('sales', {
  organisationId: integer('organisation_id'),
  id: integer('id').primaryKey(), categoryId: integer('category_id'), amount: integer('amount'), region: text('region')
})
const visits = sqliteTable('visits', {
  organisationId: integer('organisation_id'),
  id: integer('id').primaryKey(), saleId: integer('sale_id'), status: text('status')
})
const categories = sqliteTable('categories', {
  organisationId: integer('organisation_id'), id: integer('id').primaryKey(), budget: integer('budget')
})
const scope = { organisationId: 1 }
const status: Filter = { member: 'Visits.status', operator: 'equals', values: ['active'] }

describe.skipIf(getTestDatabaseType() !== 'sqlite')('custom comparisons in aggregate joins', () => {
  let database: InstanceType<typeof Database> | undefined

  function createLayer(comparison?: 'visits' | 'categories') {
    database = new Database(':memory:')
    database.exec(`
      CREATE TABLE sales (organisation_id INTEGER, id INTEGER PRIMARY KEY, category_id INTEGER, amount INTEGER, region TEXT);
      CREATE TABLE visits (organisation_id INTEGER, id INTEGER PRIMARY KEY, sale_id INTEGER, status TEXT);
      CREATE TABLE categories (organisation_id INTEGER, id INTEGER PRIMARY KEY, budget INTEGER);
      INSERT INTO sales VALUES (1, 1, 1, 10, 'North'), (1, 2, 2, 40, 'North'), (2, 3, 3, 50, 'North');
      INSERT INTO visits VALUES (1, 1, 2, 'active'), (1, 2, 2, 'active'), (1, 3, 1, 'inactive'), (2, 4, 1, 'active');
      INSERT INTO categories VALUES (1, 1, 5), (1, 2, 20), (2, 3, 70);
    `)
    const category = defineCube('Categories', {
      sql: ctx => ({ from: categories, where: eq(categories.organisationId, Number(ctx.securityContext.organisationId)) }),
      dimensions: { id: { name: 'id', type: 'number', sql: categories.id, primaryKey: true } },
      measures: {
        totalBudget: { name: 'totalBudget', type: 'sum', sql: categories.budget },
        distinctCount: { name: 'distinctCount', type: 'countDistinct', sql: categories.id }
      }
    })
    const visit = defineCube('Visits', {
      sql: ctx => ({ from: visits, where: eq(visits.organisationId, Number(ctx.securityContext.organisationId)) }),
      dimensions: { status: { name: 'status', type: 'string', sql: visits.status } },
      measures: {}
    })
    const sale: Cube = defineCube('Sales', {
      sql: ctx => ({ from: sales, where: eq(sales.organisationId, Number(ctx.securityContext.organisationId)) }),
      joins: {
        Categories: { targetCube: () => category, relationship: 'belongsTo',
          on: [{ source: sales.categoryId, target: categories.id, ...(comparison === 'categories' && { as: gte }) }] },
        Visits: { targetCube: () => visit, relationship: 'hasMany',
          on: [{ source: sales.id, target: visits.saleId, ...(comparison === 'visits' && { as: lt }) }] }
      },
      dimensions: {
        id: { name: 'id', type: 'number', sql: sales.id, primaryKey: true },
        region: { name: 'region', type: 'string', sql: sales.region }
      },
      measures: {
        total: { name: 'total', type: 'sum', sql: sales.amount },
        distinctCount: { name: 'distinctCount', type: 'countDistinct', sql: sales.id }
      }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [sale, visit, category]) layer.registerCube(cube)
    return layer
  }

  afterEach(() => database?.close())

  it('uses the declared comparison when qualifying primary records', async () => {
    const { data } = await createLayer('visits').execute({
      measures: ['Sales.total', 'Sales.distinctCount'],
      filters: [status]
    }, scope)

    expect(data).toEqual([{ 'Sales.total': 10, 'Sales.distinctCount': 1 }])
  })

  it('rejects a multiplied two-owner total when the CTE join and direct comparison match different categories', async () => {
    await expect(createLayer('categories').execute({
      measures: ['Sales.total', 'Categories.totalBudget'],
      dimensions: ['Sales.region'],
      filters: [status]
    }, scope)).rejects.toThrow(/cannot preserve.*aggregate.*custom join comparison/i)
  })

  it('aggregates both owners when the join uses ordinary equality', async () => {
    const { data } = await createLayer().execute({
      measures: ['Sales.total', 'Categories.totalBudget'],
      dimensions: ['Sales.region'],
      filters: [status]
    }, scope)

    expect(data).toEqual([{ 'Sales.region': 'North', 'Sales.total': 40, 'Categories.totalBudget': 20 }])
  })

  it('keeps the existing owner CTE population when each group has one category key', async () => {
    const { data } = await createLayer('categories').execute({
      measures: ['Categories.distinctCount'],
      dimensions: ['Sales.id'],
      order: { 'Sales.id': 'asc' }
    }, scope)

    expect(data).toEqual([
      { 'Sales.id': 1, 'Categories.distinctCount': 1 },
      { 'Sales.id': 2, 'Categories.distinctCount': 1 }
    ])
  })

  it.each([{ minimumId: 0, categories: 2 }, { minimumId: 1, categories: 1 }])(
    'counts $categories categories with sale IDs above $minimumId using the planned CTE match',
    async ({ minimumId, categories }) => {
      const { data } = await createLayer('categories').execute({
        measures: ['Categories.distinctCount'],
        dimensions: ['Sales.region'],
        filters: [{ member: 'Sales.id', operator: 'gt', values: [minimumId] }]
      }, scope)

      // A maximum of subtotals returns 1 for both sales taken together.
      // Sale 2 matches only category 2 through the planned CTE. The direct
      // range comparison would also admit category 1.
      expect(data).toEqual([{ 'Sales.region': 'North', 'Categories.distinctCount': categories }])
    }
  )

  it('preserves the declared comparison in the legacy additive record plan', async () => {
    const { data } = await createLayer('categories').execute({
      measures: ['Categories.totalBudget'],
      dimensions: ['Sales.region'],
      filters: [{ member: 'Sales.id', operator: 'gt', values: [1] }]
    }, scope)

    // The additive keys plan already joins the category table directly.
    expect(data).toEqual([{ 'Sales.region': 'North', 'Categories.totalBudget': 25 }])
  })
})
