/**
 * Funnel time limits, compared with counts worked out from the raw events. Each
 * user enters at their first matching event. Every later step takes the user's
 * first matching event after the previous step, and a limit that rejects all of
 * them ends the user's funnel.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const DAY = 24 * 60 * 60 * 1000
const MINIMUM_LINES = [50, 120, 120]

interface Event { user: number; at: number; lines: number }
interface Limits { total?: number; step?: number }

function expectedCounts(events: Event[], { total, step }: Limits): number[] {
  const counts = MINIMUM_LINES.map(() => 0)
  for (const user of new Set(events.map(event => event.user))) {
    let entered: number | undefined
    let previous = -Infinity
    for (const [index, minimum] of MINIMUM_LINES.entries()) {
      const latest = index === 0
        ? Infinity
        : Math.min(step === undefined ? Infinity : previous + step * DAY, total === undefined ? Infinity : entered! + total * DAY)
      const times = events
        .filter(event => event.user === user && event.lines >= minimum && event.at > previous && event.at <= latest)
        .map(event => event.at)
      if (times.length === 0) break
      previous = Math.min(...times)
      entered ??= previous
      counts[index]++
    }
  }
  return counts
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
