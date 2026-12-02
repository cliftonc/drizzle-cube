import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable } from 'drizzle-orm/sqlite-core'
import { eq, sql } from 'drizzle-orm'
import { defineCube, SemanticLayerCompiler } from '../src/server'
import type { Filter, FilterOperator } from '../src/server/types'

const events = sqliteTable('events', {
  id: integer().primaryKey(),
  organisationId: integer('organisation_id').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  createdEpoch: integer('created_epoch').notNull()
})

const eventsCube = defineCube('Events', {
  sql: ({ securityContext }) => ({
    from: events,
    where: eq(events.organisationId, Number(securityContext.organisationId))
  }),
  dimensions: {
    id: { name: 'id', type: 'number', sql: events.id, primaryKey: true },
    createdAt: { name: 'createdAt', type: 'time', sql: events.createdAt },
    timestampExpr: { name: 'timestampExpr', type: 'time', sql: sql`${events.createdAt}` },
    createdEpoch: { name: 'createdEpoch', type: 'number', sql: events.createdEpoch }
  },
  measures: {}
})

describe('SQLite timestamp filters', () => {
  it('keeps numeric comparison operands in storage units', async () => {
    await withEvents(async run => {
      const cutoff = Date.parse('2024-01-02')
      const cases: Array<[FilterOperator, number[], number[]]> = [
        ['gt', [cutoff], [2, 3]],
        ['between', [cutoff, Date.parse('2024-01-31')], [2]],
        ['in', [Date.parse('2024-01-03')], [2]],
        ['notEquals', [Date.parse('2024-01-03')], [1, 3]]
      ]
      for (const [operator, values, expected] of cases) {
        expect(await run({ member: 'Events.createdAt', operator, values })).toEqual(expected)
      }
    })
  })

  it('keeps date operators on an integer epoch dimension', async () => {
    await withEvents(async run => {
      expect(await run({
        member: 'Events.createdEpoch',
        operator: 'inDateRange',
        values: ['2024-01-01', '2024-01-31']
      })).toEqual([1, 2])
    })
  })

  it('keeps Date cutoffs in a millisecond timestamp column and in an opaque expression', async () => {
    await withEvents(async run => {
      const cutoff = new Date('2024-01-02')
      expect(await run({ member: 'Events.createdAt', operator: 'gt', values: [cutoff] })).toEqual([2, 3])
      expect(await run({ member: 'Events.createdAt', operator: 'gt', values: ['2024-01-02'] })).toEqual([2, 3])
      expect(await run({ member: 'Events.timestampExpr', operator: 'gt', values: [cutoff] })).toEqual([2, 3])
    })
  })
})

async function withEvents(check: (run: (filter: Filter) => Promise<number[]>) => Promise<void>) {
  const client = new Database(':memory:')
  const db = drizzle(client)
  try {
    client.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, organisation_id INTEGER, created_at INTEGER, created_epoch INTEGER)')
    db.insert(events).values(['2024-01-01', '2024-01-03', '2024-02-01'].map((date, index) => ({
      id: index + 1,
      organisationId: 1,
      createdAt: new Date(date),
      createdEpoch: Date.parse(date) / 1000
    }))).run()
    const compiler = new SemanticLayerCompiler({ drizzle: db, engineType: 'sqlite' })
    compiler.registerCube(eventsCube)
    const context = { organisationId: 1 }
    await check(async filter => {
      const result = await compiler.executeMultiCubeQuery({
        dimensions: ['Events.id'],
        filters: [filter],
        order: { 'Events.id': 'asc' }
      }, context)
      return result.data.map(row => Number(row['Events.id']))
    })
  } finally {
    client.close()
  }
}
