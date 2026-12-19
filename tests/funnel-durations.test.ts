/** ISO 8601 durations in funnels: which ones are accepted, and that every engine adds them alike. */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable } from 'drizzle-orm/sqlite-core'
import { sql, type SQL } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { createDatabaseAdapter } from '../src/server/database-utils'
import { QueryExecutor } from '../src/server/executor'
import { createSQLiteExecutor } from '../src/server/executors/sqlite-executor'
import type { Cube, DatabaseExecutor, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestDatabaseType } from './helpers/test-database'

const engine = getTestDatabaseType()

describe('Adding a duration to a time', () => {
  let executor: DatabaseExecutor
  let close: () => void

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = database.executor
    close = database.close
  })

  afterAll(() => close?.())

  function time(value: string): SQL {
    if (engine === 'sqlite') return sql`cast(strftime('%s', ${value}) as integer)`
    return engine === 'mysql' ? sql`cast(${value} as datetime)` : sql`cast(${value} as timestamp)`
  }

  it.each([
    ['2024-01-01 00:00:00', 'P1W', '2024-01-08 00:00:00'],
    ['2024-01-01 00:00:00', 'P1W2D', '2024-01-10 00:00:00'],
    ['2024-01-01 10:00:00', 'P1DT12H', '2024-01-02 22:00:00'],
    ['2024-01-01 10:00:00', 'PT90M', '2024-01-01 11:30:00'],
    ['2024-01-01 00:00:00', 'P1M', '2024-02-01 00:00:00'],
    ['2024-01-31 12:30:00', 'P1M', '2024-02-29 12:30:00'],
    ['2024-02-29 12:30:00', 'P1Y', '2025-02-28 12:30:00'],
    ['2023-11-30 23:00:00', 'P3M', '2024-02-29 23:00:00'],
    ['2024-01-15 08:00:00', 'P1Y2M3DT4H5M6S', '2025-03-18 12:05:06']
  ])('%s + %s = %s', async (start, duration, end) => {
    if (engine === 'both') return
    const sum = createDatabaseAdapter(engine).buildDateAddInterval(time(start), duration)
    const result = await executor.execute<unknown[]>(sql`select case when ${sum} = ${time(end)} then 1 else 0 end as is_equal`)
    // Drivers nest the one row differently and return the number as a number, bigint or string
    expect(JSON.stringify(result, (_key, value) => typeof value === 'bigint' ? Number(value) : value)).toMatch(/"is_equal":"?1\b/)
  })
})

describe('Funnel durations', () => {
  const events = sqliteTable('events', {
    id: integer('id').primaryKey(),
    userId: integer('user_id').notNull(),
    at: integer('at', { mode: 'timestamp_ms' }).notNull()
  })
  const cube: Cube = defineCube('Events', {
    sql: () => ({ from: events }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: events.id, primaryKey: true },
      userId: { name: 'userId', type: 'number', sql: events.userId },
      at: { name: 'at', type: 'time', sql: events.at }
    },
    measures: {}
  })
  const times: Record<number, string[]> = {
    1: ['2024-01-01T00:00:00Z', '2024-01-01T01:00:00Z'],
    2: ['2024-01-01T00:00:00Z', '2024-01-05T00:00:00Z'],
    3: ['2024-01-01T00:00:00Z', '2024-01-31T12:00:00Z'],
    4: ['2024-01-01T00:00:00Z', '2024-03-01T00:00:00Z']
  }

  async function secondStep(limits: { total?: string; step?: string }) {
    const client = new Database(':memory:')
    try {
      client.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, at INTEGER NOT NULL)')
      const rows = Object.entries(times).flatMap(([user, all]) => all.map(at => [Number(user), Date.parse(at)]))
      const insert = client.prepare('INSERT INTO events (user_id, at) VALUES (?, ?)')
      rows.forEach(row => insert.run(...row))
      const query: SemanticQuery = {
        funnel: {
          bindingKey: 'Events.userId',
          timeDimension: 'Events.at',
          includeTimeMetrics: true,
          globalTimeWindow: limits.total,
          steps: [{ name: 'First' }, { name: 'Second', timeToConvert: limits.step }]
        }
      }
      const { data } = await new QueryExecutor(createSQLiteExecutor(drizzle(client))).execute(new Map([['Events', cube]]), query, {})
      return data[1]
    } finally {
      client.close()
    }
  }

  describe.skipIf(engine !== 'sqlite')('on a SQLite column that stores milliseconds', () => {
    it.each([['PT1H', 1], ['P1W', 2], ['P1M', 3], ['P2M', 4]])('counts users within %s', async (duration, count) => {
      expect(Number((await secondStep({ total: duration })).count)).toBe(count)
      expect(Number((await secondStep({ step: duration })).count)).toBe(count)
    })

    it('measures the time between steps in seconds', async () => {
      expect(Number((await secondStep({ total: 'PT1H' })).avgSecondsToConvert)).toBe(3600)
    })
  })

  it.each(['P', 'PT', 'P1DT', '7D', 'P1.5D', '1 day'])('rejects %s', async duration => {
    await expect(secondStep({ total: duration })).rejects.toThrow(/globalTimeWindow/)
    await expect(secondStep({ step: duration })).rejects.toThrow(/timeToConvert/)
  })
})
