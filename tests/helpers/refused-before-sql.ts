/**
 * A refusal of the planner, seen through the public API: `dryRun` and `execute`
 * of a semantic layer both refuse the query with the translated message, before
 * any SQL reaches the database.
 */

import { expect, vi } from 'vitest'
import { SemanticLayerCompiler } from '../../src/server/compiler'
import type { QueryValidationReason } from '../../src/server/query-validation-error'
import type { Cube, DatabaseExecutor, SemanticQuery } from '../../src/server/types'
import { createTestDatabaseExecutor } from './test-database'
import { testSecurityContexts } from './enhanced-test-data'

/**
 * @param message - The translated message, which `execute` puts after its own prefix
 * @param reasons - The reasons of a refusal that is a QueryValidationError
 */
export async function expectRefusedBeforeSql(
  cubes: Iterable<Cube>,
  query: SemanticQuery,
  message: string,
  reasons?: QueryValidationReason[]
): Promise<void> {
  const securityContext = testSecurityContexts.org1
  const { executor: database, close } = await createTestDatabaseExecutor()
  // The semantic layer builds an executor of the same class for each query
  const engine: DatabaseExecutor = Object.getPrototypeOf(database)
  const runs = vi.spyOn(engine, 'execute')
  try {
    const semanticLayer = new SemanticLayerCompiler({ databaseExecutor: database })
    for (const cube of cubes) semanticLayer.registerCube(cube)

    for (const attempt of [() => semanticLayer.dryRun(query, securityContext), () => semanticLayer.execute(query, securityContext)]) {
      const refused = await attempt().then(() => undefined, (error: unknown) => error)
      expect(refused).toBeInstanceOf(Error)
      expect(refused).toMatchObject({ message: expect.stringContaining(message), ...(reasons && { name: 'QueryValidationError', reasons }) })
    }
    expect(runs).not.toHaveBeenCalled()
  } finally {
    runs.mockRestore()
    close()
  }
}
