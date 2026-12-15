/**
 * A usage-event dispatch whose identify throws must not affect query serving.
 * Needs a database; the rest of the registry is tested DB-free in
 * tests/cli/usage-events-registry.test.ts.
 */

import { describe, it, expect, vi, beforeAll } from 'vitest'
import { createTestDatabaseExecutor } from './helpers/test-database'
import { createTestCubesForCurrentDatabase } from './helpers/test-cubes'
import { SemanticLayerCompiler, USAGE_EVENT_ATTRIBUTE } from '../src/server'
import type { Cube, DatabaseExecutor, SecurityContext, UsageEvent, UsageEventInput } from '../src/server'
import { getUsageEventRegistry } from '../src/server/usage-events/registry'

const A = USAGE_EVENT_ATTRIBUTE

const securityContext: SecurityContext = { organisationId: 1, userId: 'user-1', role: 'admin' }

const viewEvent = {
  name: 'dashboard.view',
  id: '0b6f3a52-6a4e-4f0e-9a51-0f0f6c1d2e3a',
  timestamp: '2026-12-07T21:55:00.000Z',
  schemaVersion: 1,
  attributes: { [A.dashboardId]: 'dash-42', [A.visitId]: 'visit-1', [A.entryType]: 'navigated' }
} as const satisfies UsageEventInput

describe('usage-event dispatch with a database', () => {
  let executor: DatabaseExecutor
  let employeesCube: Cube

  beforeAll(async () => {
    executor = (await createTestDatabaseExecutor()).executor
    employeesCube = (await createTestCubesForCurrentDatabase()).testEmployeesCube
  })

  it('reports an identify that throws, delivers nothing, and keeps serving queries', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const failure = new Error('identify failed')
      const batches: UsageEvent[][] = []
      const onError = vi.fn()
      const compiler = new SemanticLayerCompiler({
        databaseExecutor: executor,
        usageEvents: {
          sinks: [{ name: 'sink', handle: (events) => { batches.push([...events]) } }],
          identify: () => { throw failure },
          onError
        }
      })
      compiler.registerCube(employeesCube)

      await expect(getUsageEventRegistry(compiler).dispatch([viewEvent], securityContext, 'browser')).resolves.toBeUndefined()
      const result = await compiler.execute({ measures: ['Employees.count'] }, securityContext)
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(onError.mock.calls).toEqual([[failure, { stage: 'identify' }]])
      expect(batches).toEqual([])
      expect(result.data).toHaveLength(1)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
