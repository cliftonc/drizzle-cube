import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import { handleLoad } from '../src/server/query-handlers'

describe('MCP load ordered by a time dimension (SQLite execution)', () => {
  const documents = sqliteTable('order_documents', {
    name: text('name').primaryKey(),
    uploadedAt: integer('uploaded_at').notNull(),
    organisationId: integer('organisation_id').notNull()
  })
  const client = new Database(':memory:')
  const db = drizzle(client)
  const securityContext = { organisationId: 1 }
  const semanticLayer = new SemanticLayerCompiler({ drizzle: db, engineType: 'sqlite' })

  const monthlyCounts = async (order: unknown, limit?: number) => {
    const response = await handleLoad(semanticLayer, securityContext, {
      query: {
        measures: ['Documents.count'],
        timeDimensions: [{ dimension: 'Documents.uploadedAt', granularity: 'month' }],
        order,
        ...(limit === undefined ? {} : { limit })
      } as never
    })
    return response.data.map(row => [new Date(row['Documents.uploadedAt'] as string | Date).toISOString().slice(0, 7), Number(row['Documents.count'])])
  }

  const firstQuarterCount = async (order: unknown) => {
    const response = await handleLoad(semanticLayer, securityContext, {
      query: {
        measures: ['Documents.count'],
        timeDimensions: [{ dimension: 'Documents.uploadedAt', dateRange: ['2026-01-01', '2026-03-31'] }],
        order
      } as never
    })
    return {
      order: response.query.order,
      data: response.data.map(row => Number(row['Documents.count']))
    }
  }

  beforeAll(() => {
    client.exec(`CREATE TABLE order_documents (
      name TEXT PRIMARY KEY, uploaded_at INTEGER NOT NULL, organisation_id INTEGER NOT NULL
    )`)
    const records: Array<[string, string]> = [
      ['January 1', '2026-01-05T10:00:00Z'],
      ['January 2', '2026-01-12T10:00:00Z'],
      ['January 3', '2026-01-20T10:00:00Z'],
      ['February 1', '2026-02-10T10:00:00Z'],
      ['March 1', '2026-03-03T10:00:00Z'],
      ['March 2', '2026-03-17T10:00:00Z'],
      ['April 1', '2026-04-01T10:00:00Z'],
      ['April 2', '2026-04-08T10:00:00Z'],
      ['April 3', '2026-04-15T10:00:00Z'],
      ['April 4', '2026-04-22T10:00:00Z'],
      ['April 5', '2026-04-29T10:00:00Z']
    ]
    db.insert(documents).values(records.map(([name, uploadedAt]) => ({
      name, uploadedAt: new Date(uploadedAt).getTime() / 1000, organisationId: 1
    }))).run()
    semanticLayer.registerCube(defineCube('Documents', {
      sql: ctx => ({ from: documents, where: eq(documents.organisationId, ctx.securityContext.organisationId as number) }),
      measures: {
        count: { name: 'count', type: 'count', sql: () => sql`${documents.name}` }
      },
      dimensions: {
        name: { name: 'name', type: 'string', sql: () => sql`${documents.name}` },
        uploadedAt: { name: 'uploadedAt', type: 'time', sql: () => sql`${documents.uploadedAt}` }
      }
    }))
  })

  afterAll(() => client.close())

  it('should return the months in date order when the order names the time dimension', async () => {
    expect(await monthlyCounts({ 'Documents.uploadedAt': 'asc' })).toEqual([
      ['2026-01', 3],
      ['2026-02', 1],
      ['2026-03', 2],
      ['2026-04', 5]
    ])
  })

  it('should return the latest months when a limit follows a descending time dimension order', async () => {
    expect(await monthlyCounts({ 'Documents.uploadedAt': 'desc' }, 2)).toEqual([
      ['2026-04', 5],
      ['2026-03', 2]
    ])
  })

  it('should return the latest months when the order names the time dimension with its granularity', async () => {
    expect(await monthlyCounts({ 'Documents.uploadedAt.month': 'desc' }, 2)).toEqual([
      ['2026-04', 5],
      ['2026-03', 2]
    ])
  })

  it('should replace an order on a granularity that the query does not use with the first measure', async () => {
    expect(await monthlyCounts({ 'Documents.uploadedAt.week': 'asc' })).toEqual([
      ['2026-04', 5],
      ['2026-01', 3],
      ['2026-03', 2],
      ['2026-02', 1]
    ])
  })

  it('should keep a time dimension order given in the array form', async () => {
    expect(await monthlyCounts([{ 'Documents.uploadedAt': 'desc' }])).toEqual([
      ['2026-04', 5],
      ['2026-03', 2],
      ['2026-02', 1],
      ['2026-01', 3]
    ])
  })

  it('should still replace an order on a field that the query does not select with the first measure', async () => {
    expect(await monthlyCounts({ 'Documents.name': 'asc' })).toEqual([
      ['2026-04', 5],
      ['2026-01', 3],
      ['2026-03', 2],
      ['2026-02', 1]
    ])
  })

  it('should replace an order on a time dimension without a granularity with the first measure', async () => {
    expect(await firstQuarterCount({ 'Documents.uploadedAt': 'desc' })).toEqual({
      order: { 'Documents.count': 'desc' },
      data: [6]
    })
  })

  it('should replace an order with a granularity on a time dimension without a granularity with the first measure', async () => {
    expect(await firstQuarterCount({ 'Documents.uploadedAt.month': 'desc' })).toEqual({
      order: { 'Documents.count': 'desc' },
      data: [6]
    })
  })

  it('should keep only the selected fields of an order that also names a time dimension without a granularity', async () => {
    expect(await firstQuarterCount({ 'Documents.uploadedAt': 'desc', 'Documents.count': 'desc' })).toEqual({
      order: { 'Documents.count': 'desc' },
      data: [6]
    })
  })
})
