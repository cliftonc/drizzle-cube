/** Time values that a database returns as text, with and without an offset. */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { PostgresAdapter } from '../src/server/adapters/postgres-adapter'
import { postProcessResultRows } from '../src/server/execution/result-post-processor'
import { QueryExecutor } from '../src/server/executor'
import type { SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestDatabaseType, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

describe('Time values returned as text', () => {
  it.each([
    ['2026-01-01 00:00:00', '2026-01-01T00:00:00.000Z'],
    ['2026-01-01 00:00:00.5', '2026-01-01T00:00:00.500Z'],
    ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'],
    ['2026-01-01 00:00:00Z', '2026-01-01T00:00:00.000Z'],
    ['2026-01-01 00:00:00+00', '2026-01-01T00:00:00.000Z'],
    ['2026-01-01 00:00:00-05', '2026-01-01T05:00:00.000Z'],
    ['2026-01-01 00:00:00.123456+02', '2025-12-31T22:00:00.123Z'],
    ['2026-01-01 00:00:00+05:30', '2025-12-31T18:30:00.000Z'],
    ['2026-01-01 00:00:00-03:30', '2026-01-01T03:30:00.000Z'],
    ['2026-01-01 00:00:00-0330', '2026-01-01T03:30:00.000Z']
  ])('reads %s', (text, expected) => {
    const query: SemanticQuery = { timeDimensions: [{ dimension: 'A.at', granularity: 'day' }] }
    const [row] = postProcessResultRows([{ 'A.at': text }], query, new PostgresAdapter())

    expect(row['A.at'] instanceof Date ? (row['A.at'] as Date).toISOString() : row['A.at']).toBe(expected)
  })
})

describe.runIf(getTestDatabaseType() === 'postgres')('A Postgres time with a time zone', () => {
  let executor: QueryExecutor
  let close: () => void

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close
  })
  afterAll(() => close?.())

  it('gives the same months as one without', async () => {
    const { employees } = await getTestSchema()
    const cube = defineCube('Staff', {
      sql: ctx => ({ from: employees, where: eq(employees.organisationId, ctx.securityContext.organisationId) }),
      dimensions: {
        plain: { name: 'plain', type: 'time', sql: employees.createdAt },
        zoned: { name: 'zoned', type: 'time', sql: sql`(${employees.createdAt} AT TIME ZONE 'UTC')` },
        bare: { name: 'bare', type: 'time', sql: sql`${employees.createdAt} AT TIME ZONE 'UTC'` }
      },
      measures: { count: { name: 'count', type: 'count', sql: employees.id } }
    })
    const months = async (name: string) => {
      const query: SemanticQuery = { measures: ['Staff.count'], timeDimensions: [{ dimension: `Staff.${name}`, granularity: 'month' }] }
      const { data } = await executor.execute(new Map([['Staff', cube]]), query, testSecurityContexts.org1)
      return data.map(row => `${new Date(row[`Staff.${name}`] as string).toISOString()} ${row['Staff.count']}`).sort()
    }

    expect(await months('zoned')).toEqual(await months('plain'))
    expect(await months('bare')).toEqual(await months('plain'))
  })
})
