/**
 * Test data that PostgreSQL, MySQL, SQLite and DuckDB insert the same way, whether or not their inserts return the new rows.
 * Databend and Snowflake insert the same dashboards with an explicit id each.
 */

import { enhancedSales, enhancedInventory } from '../enhanced-test-data'

/** What the seed needs of a Drizzle database: an insert of plain rows */
export interface InsertingDatabase<Table> {
  insert(table: Table): {
    values(rows: object[]): PromiseLike<unknown>
  }
}

/** The id that an insert gave a row of the seed data, whose ids count from 1 */
export const insertedId = (inserted: { id?: unknown }[], seedId: number) => inserted[seedId - 1]?.id

/**
 * Two dashboards of organisation 1. Their config is JSON text: PostgreSQL and MySQL keep it as a
 * JSON string in their JSON columns, and DuckDB, Databend and Snowflake, whose config column is text, as that text.
 */
export const analyticsPageRows = [
  {
    name: 'Employee Dashboard',
    organisationId: 1,
    createdAt: new Date('2024-01-01'),
    config: JSON.stringify({
      layout: [
        { i: 'employees-count', x: 0, y: 0, w: 6, h: 3 },
        { i: 'avg-salary', x: 6, y: 0, w: 6, h: 3 },
      ],
      portlets: [
        { id: 'employees-count', type: 'metric', title: 'Total Employees' },
        { id: 'avg-salary', type: 'metric', title: 'Average Salary' }
      ]
    })
  },
  {
    name: 'Productivity Analytics',
    organisationId: 1,
    createdAt: new Date('2024-01-15'),
    config: JSON.stringify({
      layout: [
        { i: 'productivity-chart', x: 0, y: 0, w: 12, h: 6 },
      ],
      portlets: [
        { id: 'productivity-chart', type: 'chart', title: 'Lines of Code Over Time' }
      ]
    })
  }
]

export async function insertAnalyticsPages<Table>(db: InsertingDatabase<Table>, analyticsPages: Table): Promise<void> {
  await db.insert(analyticsPages).values(analyticsPageRows)
}

/**
 * Sales and inventory, the fact tables of the star schema.
 * Each row points to the id that the insert of products gave its product.
 */
export async function insertSalesAndInventory<Table>(db: InsertingDatabase<Table>, tables: { sales: Table, inventory: Table }, insertedProducts: { id?: unknown }[]): Promise<void> {
  const { sales, inventory } = tables

  // Insert sales (fact table #1)
  await db.insert(sales).values(enhancedSales.map(sale => ({
    ...sale,
    productId: insertedId(insertedProducts, sale.productId) || sale.productId
  })))

  // Insert inventory (fact table #2)
  await db.insert(inventory).values(enhancedInventory.map(inv => ({
    ...inv,
    productId: insertedId(insertedProducts, inv.productId) || inv.productId
  })))
}
