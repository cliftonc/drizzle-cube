import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createTestSemanticLayer, getTestDatabaseType, getTestSchema } from './helpers/test-database'
import { getTestCubes } from './helpers/test-cubes'
import { testSecurityContexts } from './helpers/enhanced-test-data'

describe.skipIf(getTestDatabaseType() !== 'postgres')('PostgreSQL timestamp without time zone operands', () => {
  let fixture: Awaited<ReturnType<typeof createTestSemanticLayer>>
  beforeAll(async () => {
    fixture = await createTestSemanticLayer()
    fixture.semanticLayer.registerCube((await getTestCubes(['Employees'])).get('Employees')!)
  })
  afterAll(() => fixture?.close())

  it('preserves wall-clock values for membership and inequality and the existing equals binding', async () => {
    const { employees } = await getTestSchema()
    const context = testSecurityContexts.org1
    const [employee] = await fixture.db.select({ id: employees.id,
      localTime: sql<string>`to_char(${employees.createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.MS')` })
      .from(employees).where(eq(employees.organisationId, context.organisationId)).limit(1)
    const wallClock: string = employee.localTime
    for (const operator of ['equals', 'in', 'notIn', 'notEquals'] as const) {
      const query = { dimensions: ['Employees.id'], filters: [
        { member: 'Employees.id', operator: 'equals' as const, values: [employee.id] },
        { member: 'Employees.createdAt', operator, values: [wallClock] }
      ] }
      const { params } = await fixture.semanticLayer.dryRun(query, context)
      expect(params).toContain(operator === 'equals' ? new Date(wallClock).toISOString() : wallClock)
      if (operator !== 'equals') {
        const result = await fixture.semanticLayer.execute(query, context)
        expect(result.data.map(row => Number(row['Employees.id']))).toEqual(operator === 'in' ? [employee.id] : [])
      }
    }
  })
})
