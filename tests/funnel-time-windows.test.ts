/**
 * Funnel time limits, compared with counts worked out from the raw events. Each
 * user enters at their first matching event. Every later step takes the user's
 * first matching event after the previous step, and a limit that rejects all of
 * them ends the user's funnel.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable } from 'drizzle-orm/sqlite-core'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import { createSQLiteExecutor } from '../src/server/executors/sqlite-executor'
import type { Cube, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const DAY = 24 * 60 * 60 * 1000
const MINIMUM_LINES = [50, 120, 120]

it('resolves each funnel timestamp once and preserves millisecond windows', async () => {
  const visits = sqliteTable('visits', {
    org: integer('org'), visitor: integer('visitor'), at: integer('at', { mode: 'timestamp_ms' })
  })
  const timestamp = vi.fn(() => visits.at)
  const cube = defineCube('Visits', {
    sql: ctx => ({ from: visits, where: eq(visits.org, Number(ctx.securityContext.organisationId)) }),
    dimensions: {
      visitor: { name: 'visitor', type: 'number', sql: visits.visitor },
      at: { name: 'at', type: 'time', sql: timestamp }
    },
    measures: {}
  })
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE visits (org INTEGER, visitor INTEGER, at INTEGER);
      INSERT INTO visits VALUES (1, 1, 1000), (1, 1, 1750), (1, 2, 1000), (1, 2, 2000),
                                (1, 3, 1000), (1, 3, 2001), (2, 4, 1000), (2, 4, 1500);
    `)
    const executor = new QueryExecutor(createSQLiteExecutor(drizzle(db)))
    for (const timeDimension of ['Visits.at', [{ cube: 'Visits', dimension: 'Visits.at' }]]) {
      timestamp.mockClear()
      const { data } = await executor.execute(new Map([['Visits', cube]]), {
        funnel: {
          bindingKey: 'Visits.visitor', timeDimension, includeTimeMetrics: true,
          steps: [{ name: 'First' }, { name: 'Next', timeToConvert: 'PT1S' }]
        }
      }, testSecurityContexts.org1)
      expect(data.map(row => Number(row.count))).toEqual([3, 2])
      expect(data[1].avgSecondsToConvert).toBe(0.875)
      expect(timestamp).toHaveBeenCalledTimes(2)
    }
  } finally {
    db.close()
  }
})

interface Event { user: number; at: number; lines: number }
interface Limits { total?: number; step?: number }

function expectedCounts(events: Event[], limits: Limits): number[] {
  const counts = MINIMUM_LINES.map(() => 0)
  for (const user of new Set(events.map(event => event.user))) {
    const reached = stepsReached(events, user, limits)
    for (let index = 0; index < reached; index++) counts[index]++
  }
  return counts
}

/** How many steps the user reaches in order, each within the time limits. */
function stepsReached(events: Event[], user: number, { total, step }: Limits): number {
  let entered: number | undefined
  let previous = -Infinity
  for (const [index, minimum] of MINIMUM_LINES.entries()) {
    const latest = index === 0
      ? Infinity
      : Math.min(step === undefined ? Infinity : previous + step * DAY, total === undefined ? Infinity : entered! + total * DAY)
    const times = events
      .filter(event => event.user === user && event.lines >= minimum && event.at > previous && event.at <= latest)
      .map(event => event.at)
    if (times.length === 0) return index
    previous = Math.min(...times)
    entered ??= previous
  }
  return MINIMUM_LINES.length
}

describe('Funnel time limits', () => {
  let executor: QueryExecutor
  let close: () => void
  let cubes: Map<string, Cube>
  let events: Event[]

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close

    const { productivity } = await getTestSchema()
    const eventsCube = defineCube('Events', {
      sql: ctx => ({ from: productivity, where: eq(productivity.organisationId, ctx.securityContext.organisationId) }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: productivity.id, primaryKey: true },
        userId: { name: 'userId', type: 'number', sql: productivity.employeeId },
        at: { name: 'at', type: 'time', sql: productivity.date },
        lines: { name: 'lines', type: 'number', sql: productivity.linesOfCode }
      },
      measures: {}
    })
    cubes = new Map([['Events', eventsCube]])

    const { data } = await executor.execute(cubes, {
      dimensions: ['Events.id', 'Events.userId', 'Events.lines'],
      timeDimensions: [{ dimension: 'Events.at', granularity: 'day' }]
    }, testSecurityContexts.org1)
    events = data.map(row => ({
      user: Number(row['Events.userId']),
      at: new Date(row['Events.at'] as string).getTime(),
      lines: Number(row['Events.lines'])
    }))
  })

  afterAll(() => close?.())

  async function counts({ total, step }: Limits): Promise<number[]> {
    const query: SemanticQuery = {
      funnel: {
        bindingKey: 'Events.userId',
        timeDimension: 'Events.at',
        globalTimeWindow: total === undefined ? undefined : `P${total}D`,
        steps: MINIMUM_LINES.map((minimum, index) => ({
          name: `Step ${index}`,
          filter: { member: 'Events.lines', operator: 'gte', values: [minimum] },
          timeToConvert: step === undefined || index === 0 ? undefined : `P${step}D`
        }))
      }
    }
    const { data } = await executor.execute(cubes, query, testSecurityContexts.org1)
    return data.map(row => Number(row.count))
  }

  it.each<Limits>([
    {}, { step: 1 }, { step: 4 }, { total: 1 }, { total: 3 }, { total: 6 }, { total: 20 }, { total: 6, step: 4 }
  ])('counts users within $total days in total and $step days per step', async limits => {
    expect(await counts(limits)).toEqual(expectedCounts(events, limits))
  })

  it('uses data where each limit, alone and combined, changes the result', () => {
    const results = [{}, { step: 4 }, { total: 6 }, { total: 6, step: 4 }].map(limits => expectedCounts(events, limits).join())
    expect(new Set(results).size).toBe(results.length)
  })

  it('rejects a total limit that is not an ISO 8601 duration', async () => {
    const query: SemanticQuery = {
      funnel: { bindingKey: 'Events.userId', timeDimension: 'Events.at', globalTimeWindow: '3 days', steps: [{ name: 'A' }, { name: 'B' }] }
    }
    await expect(executor.execute(cubes, query, testSecurityContexts.org1)).rejects.toThrow(/globalTimeWindow/)
  })
})
