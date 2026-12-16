import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, sql, type AnyColumn, type Table } from 'drizzle-orm'
import { char, integer, pgTable, varchar } from 'drizzle-orm/pg-core'
import { int, mysqlTable, varchar as mysqlVarchar } from 'drizzle-orm/mysql-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import { drizzle as drizzleSQLite } from 'drizzle-orm/better-sqlite3'
import { sqliteTable, text, integer as sqliteInteger } from 'drizzle-orm/sqlite-core'
import Database from 'better-sqlite3'
import postgres from 'postgres'
import { cleanQueryForServer } from '../src/client/shared/utils'
import { getDimensionCategories } from '../src/client/utils/dimensionCategories'
import { buildFilterValuesQuery } from '../src/client/utils/filterValuesQuery'
import { defineCube, SemanticLayerCompiler, type Dimension, type SemanticQuery } from '../src/server'
import { createInMemoryDuckDBConnection } from './helpers/databases/duckdb/setup'
import { createMySQLConnection } from './helpers/databases/mysql/setup'
import { DATABASE_CONFIGS, getTestDatabaseType } from './helpers/test-database'

function createLookup(
  compiler: SemanticLayerCompiler,
  events: Table & { code: AnyColumn; tenant: AnyColumn },
  display: Pick<Dimension, 'categories' | 'unmappedValueDisplay'>
) {
  compiler.registerCube(defineCube('Events', {
    sql: ({ securityContext }) => ({ from: events, where: eq(events.tenant, Number(securityContext.tenant)) }),
    measures: {},
    dimensions: { code: { name: 'code', type: 'string', sql: events.code, ...display } }
  }))
  return async (term: string) => {
    const query = buildFilterValuesQuery('Events.code', term, display)
    const wire: SemanticQuery = JSON.parse(JSON.stringify(cleanQueryForServer(query)))
    const { data } = await compiler.execute(wire, { tenant: 1 })
    return data.map(row => row['Events.code'])
  }
}

it.skipIf(getTestDatabaseType() !== 'sqlite')('pages only selectable SQLite IDs and preserves their storage types', async () => {
  const client = new Database(':memory:')
  try {
    client.exec('CREATE TABLE events (code, tenant INTEGER)')
    const insert = client.prepare('INSERT INTO events VALUES (?, ?)')
    for (let i = 0; i < 25; i++) insert.run(`A${i}\0Z`, 1)
    // better-sqlite3 binds bigint as INTEGER and number as REAL on this no-affinity column.
    for (const value of [null, '', 7n, '7', 8, 'Z']) insert.run(value, 1)
    insert.run('Z-private', 2)
    const events = sqliteTable('events', { code: text('code'), tenant: sqliteInteger('tenant') })
    const display = { categories: { '7': { label: 'Seven' }, '8': { label: 'Eight' } }, unmappedValueDisplay: { label: 'Other' } }
    const compiler = new SemanticLayerCompiler({ drizzle: drizzleSQLite(client), engineType: 'sqlite' })
    const lookup = createLookup(compiler, events, display)
    expect(await lookup('')).toEqual([7, 8, '7', 'Z'])
    expect(await lookup('Other')).toEqual(['Z'])
    expect(await lookup('Z')).toEqual(['Z'])
    expect(await lookup('Seven')).toEqual([7, '7'])
    expect(await lookup('Eight')).toEqual([8])
  } finally {
    client.close()
  }
})

const lookupEngine = getTestDatabaseType()
it.skipIf(lookupEngine !== 'duckdb' && lookupEngine !== 'mysql')('pages only selectable exact IDs on a case-insensitive column', async ({ onTestFinished }) => {
  const rows = [
    ...Array.from({ length: 25 }, (_, i) => ({ code: `A${i}\0Z`, tenant: 1 })),
    ...[null, '', '7', 'Z'].map(code => ({ code, tenant: 1 })),
    { code: 'Z-private', tenant: 2 }
  ]
  // The lowercase key must not label, or exclude, the stored uppercase ID.
  const display = { categories: { '7': { label: 'Seven' }, z: { label: 'Lowercase' } }, unmappedValueDisplay: { label: 'Other' } }
  let lookup: ReturnType<typeof createLookup>
  if (lookupEngine === 'duckdb') {
    const connection = await createInMemoryDuckDBConnection()
    onTestFinished(connection.close)
    const events = pgTable('category_lookup_events', { code: varchar('code'), tenant: integer('tenant') })
    await connection.db.execute(sql`CREATE TABLE category_lookup_events (code VARCHAR COLLATE NOCASE, tenant INTEGER)`)
    await connection.db.insert(events).values(rows)
    const compiler = new SemanticLayerCompiler({ drizzle: connection.db, engineType: 'duckdb' })
    lookup = createLookup(compiler, events, display)
  } else {
    // One connection owns the temporary table for the whole test.
    const connection = await createMySQLConnection()
    onTestFinished(connection.close)
    const events = mysqlTable('category_lookup_events', { code: mysqlVarchar('code', { length: 16 }), tenant: int('tenant') })
    await connection.db.execute(sql`CREATE TEMPORARY TABLE category_lookup_events
      (code VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci, tenant INT)`)
    await connection.db.insert(events).values(rows)
    const compiler = new SemanticLayerCompiler({ drizzle: connection.db, engineType: 'mysql' })
    lookup = createLookup(compiler, events, display)
  }
  expect(await lookup('')).toEqual(['7', 'Z'])
  expect(await lookup('Z')).toEqual(['Z'])
  expect(await lookup('Other')).toEqual(['Z'])
  expect(await lookup('Seven')).toEqual(['7'])
  expect(await lookup('Lowercase')).toEqual([])
})

describe.skipIf(getTestDatabaseType() !== 'postgres')('category value search on an integer-backed string dimension', () => {
  const events = pgTable('category_search_events', {
    code: integer('code'),
    fixedCode: char('fixed_code', { length: 4 }),
    tenantId: integer('tenant_id').notNull()
  })
  const mappedIds = Array.from({ length: 25 }, (_, i) => i + 1)
  const member = 'Events.code'
  const defaultOnly = 'Events.defaultOnly'
  const unmappedValueDisplay = { label: 'Other status' }
  let client: ReturnType<typeof postgres>
  let semanticLayer: SemanticLayerCompiler

  beforeAll(async () => {
    // A single session owns the temporary table, including during semantic-layer queries.
    client = postgres(process.env.TEST_DATABASE_URL || DATABASE_CONFIGS.postgres.connectionString, { max: 1 })
    const db = drizzle(client)
    await db.execute(sql`CREATE TEMP TABLE ${events} (code integer, fixed_code char(4), tenant_id integer NOT NULL)`)
    await db.insert(events).values([
      ...mappedIds.map(code => ({ code, tenantId: 1 })),
      { code: 782, fixedCode: 'A', tenantId: 1 }, { code: 782, fixedCode: ' ', tenantId: 1 },
      { code: 7820, fixedCode: 'B', tenantId: 2 }, { code: null, tenantId: 2 }
    ])
    semanticLayer = new SemanticLayerCompiler({ drizzle: db, engineType: 'postgres' })
    semanticLayer.registerCube(defineCube('Events', {
      sql: ({ securityContext }) => {
        const { tenantId } = securityContext
        if (typeof tenantId !== 'number') throw new Error('Missing tenant ID')
        return { from: events, where: eq(events.tenantId, tenantId) }
      },
      measures: {},
      dimensions: {
        code: {
          name: 'code', type: 'string', sql: events.code, unmappedValueDisplay,
          categories: {
            ...Object.fromEntries(mappedIds.map(id => [id, { label: 'Mapped' }])),
            '5': { label: 'Under review' },
            '0782': { label: 'Legacy spelling' },
            '9999': { label: 'Under review' },
            missing: { label: 'Under review' }
          }
        },
        defaultOnly: { name: 'defaultOnly', type: 'string', sql: events.code, unmappedValueDisplay },
        fixedCode: {
          name: 'fixedCode', type: 'string', sql: events.fixedCode, unmappedValueDisplay,
          categories: { 'A   ': { label: 'Approved' }, A: { label: 'Short spelling' } }
        }
      }
    }))
  })
  afterAll(() => client?.end())

  async function search(term: string, tenantId = 1, dimension = member) {
    const context = { tenantId }
    const presentation = getDimensionCategories({ cubes: semanticLayer.getMetadata(context) }, dimension)
    const pickerQuery = buildFilterValuesQuery(dimension, term, presentation)
    const query: SemanticQuery = JSON.parse(JSON.stringify(cleanQueryForServer(pickerQuery)))
    const validation = semanticLayer.validateQuery(query, context, { buildSQL: false })
    expect(validation.errors).toEqual([])
    const { data } = await semanticLayer.execute(query, context)
    return data.map(row => row[dimension])
  }

  it('finds present, authorized IDs beyond the first page by partial default label or raw ID', async () => {
    expect(await search('')).toEqual(mappedIds)
    expect(await search('THER st')).toEqual([782])
    expect(await search('78')).toEqual([782])
    expect(await search('THER st', 2)).toEqual([7820])
  })

  it('matches exact map keys as text and returns only stored IDs for a partial explicit label', async () => {
    expect(await search('eview')).toEqual([5])
    expect(await search('Legacy')).toEqual([])
  })

  it('searches a default-only dimension while excluding null', async () => {
    expect(await search('ther st', 2, defaultOnly)).toEqual([7820])
    expect(await search('unrelated', 2, defaultOnly)).toEqual([])
  })

  it('uses the projected spelling of CHAR IDs, including a whitespace-only value', async () => {
    const fixed = 'Events.fixedCode'
    expect(await search('', 1, fixed)).toEqual(['    ', 'A   '])
    expect(await search('Approved', 1, fixed)).toEqual(['A   '])
    expect(await search('Short spelling', 1, fixed)).toEqual([])
    expect(await search('Other status', 1, fixed)).toEqual(['    '])
    expect(await search('Other status', 2, fixed)).toEqual(['B   '])
  })

  it('keeps ordinary numeric comparisons and grouped result values in their native type', async () => {
    const { data } = await semanticLayer.execute({
      dimensions: [member], filters: [{ member, operator: 'gt', values: [24] }], order: { [member]: 'asc' }
    }, { tenantId: 1 })
    expect(data.map(row => row[member])).toEqual([25, 782])
  })
})
