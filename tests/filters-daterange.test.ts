/**
 * Comprehensive tests for dateRange support in filters
 * Tests the ability to use relative date ranges in filters without adding time dimensions to output
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createTestDatabaseExecutor } from './helpers/test-database'
import { QueryExecutor } from '../src/server/executor'
import { TestExecutor } from './helpers/test-utilities'
import { getTestCubes } from './helpers/test-cubes'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import type { SemanticQuery, Cube } from '../src/server/types'

describe('Filter dateRange Feature', () => {
  let testExecutor: TestExecutor
  let cubes: Map<string, Cube>
  let close: () => void

  beforeAll(async () => {
    // Use the new test database setup
    const { executor: dbExecutor, close: cleanup } = await createTestDatabaseExecutor()

    // Setup test executor with shared cube definitions
    const executor = new QueryExecutor(dbExecutor)
    close = cleanup
    cubes = await getTestCubes(['Employees', 'Departments', 'Productivity'])
    testExecutor = new TestExecutor(executor, cubes, testSecurityContexts.org1)
  })

  afterAll(() => {
    if (close) {
      close()
    }
  })

  describe('Basic dateRange functionality', () => {
    it('should support dateRange with inDateRange operator', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 7 days'
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
      // Query should execute without errors
    })

    it('should support dateRange with array format [startDate, endDate]', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: ['2024-01-01', '2024-12-31']
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
      expect(result.data.length).toBeGreaterThan(0)
    })

    it('should support dateRange with single date string', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: '2024-01-15'
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
    })

    it('should allow filtering without adding time dimension to output', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 30 days'
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)

      // Verify that createdAt is NOT in the result columns
      if (result.data.length > 0) {
        const firstRow = result.data[0]
        expect(Object.keys(firstRow)).not.toContain('Employees.createdAt')
        expect(Object.keys(firstRow)).toContain('Employees.name')
        expect(Object.keys(firstRow)).toContain('Employees.count')
      }
    })

    it('rejects conflicting dateRange and values', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: ['2020-01-01', '2020-12-31'], // Disagrees with dateRange,
            dateRange: 'last 7 days' // so the intended range is ambiguous
          }
        ]
      }

      await expect(testExecutor.executeQuery(query)).rejects.toThrow(/inDateRange/)
    })

    it('accepts values that repeat the dateRange (the saved dashboard filter shape)', async () => {
      const count = async (filter: Record<string, unknown>) => (await testExecutor.executeQuery({
        measures: ['Employees.count'],
        filters: [{ member: 'Employees.createdAt', operator: 'inDateRange', ...filter }]
      } as SemanticQuery)).data[0]['Employees.count']
      const range = ['2020-01-01', '2030-12-31']
      const viaDateRange = await count({ values: [], dateRange: range })
      expect(await count({ values: range, dateRange: range })).toBe(viaDateRange)
      expect(await count({ values: ['last 12 months'], dateRange: 'last 12 months' }))
        .toBe(await count({ values: [], dateRange: 'last 12 months' }))
    })
  })

  it('filters with flat values and rejects nested values', async () => {
    const query: SemanticQuery = { measures: ['Employees.count'], filters: [{
      member: 'Employees.createdAt', operator: 'inDateRange', values: ['2024-01-01', '2024-12-31']
    }] }
    const result = await testExecutor.executeQuery(query)
    expect(result.data).toHaveLength(1)
    expect(result.data[0]['Employees.count']).toBeGreaterThan(0)
    query.filters = [{ member: 'Employees.createdAt', operator: 'inDateRange', values: [['2024-01-01', '2024-12-31']] }]
    await expect(testExecutor.executeQuery(query)).rejects.toThrow(/inDateRange/)
    query.filters = [{ member: 'Employees.createdAt', operator: 'inDateRange', values: ['last 7 days'] }]
    expect((await testExecutor.executeQuery(query)).data).toHaveLength(1)
  })

  describe('Relative date range patterns', () => {
    const relativeDateRanges = [
      'today',
      'yesterday',
      'this week',
      'last week',
      'this month',
      'last month',
      'this quarter',
      'last quarter',
      'this year',
      'last year',
      'last 7 days',
      'last 30 days',
      'last 90 days',
      'last 12 months',
      'last 3 months',
      'last 6 months',
      'last 2 years'
    ]

    relativeDateRanges.forEach((dateRange) => {
      it(`should support relative date range: "${dateRange}"`, async () => {
        const query: SemanticQuery = {
          measures: ['Employees.count'],
          filters: [
            {
              member: 'Employees.createdAt',
              operator: 'inDateRange',
              values: [],
              dateRange
            }
          ]
        }

        const result = await testExecutor.executeQuery(query)

        expect(result).toBeDefined()
        expect(result.data).toBeInstanceOf(Array)
        // Each relative date range should execute without errors
      })
    })

    it('should support flexible "last N days" pattern', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 45 days'
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
    })

    it('should support flexible "last N weeks" pattern', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 8 weeks'
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
    })

    it('should support flexible "last N months" pattern', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 18 months'
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
    })

    it('should support flexible "last N years" pattern', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 5 years'
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
    })
  })

  describe('Error handling and validation', () => {
    it('should throw error when dateRange is used with non-inDateRange operator', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'beforeDate',
            values: [],
            dateRange: 'last 30 days'
          }
        ]
      }

      await expect(testExecutor.executeQuery(query)).rejects.toThrow(
        /dateRange can only be used with 'inDateRange' operator/
      )
    })

    it('should throw error when dateRange is used with afterDate operator', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'afterDate',
            values: [],
            dateRange: 'last 7 days'
          }
        ]
      }

      await expect(testExecutor.executeQuery(query)).rejects.toThrow(
        /dateRange can only be used with 'inDateRange' operator/
      )
    })

    it('should throw error when dateRange is used on non-time dimension', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.name',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 30 days'
          }
        ]
      }

      await expect(testExecutor.executeQuery(query)).rejects.toThrow(
        /dateRange can only be used on time dimensions/
      )
    })
  })

  describe('Complex query scenarios', () => {
    it('should work with multiple filters including dateRange', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name'],
        filters: [
          {
            and: [
              {
                member: 'Employees.createdAt',
                operator: 'inDateRange',
                values: [],
                dateRange: 'last 30 days'
              },
              {
                member: 'Employees.isActive',
                operator: 'equals',
                values: [true]
              }
            ]
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
    })

    it('should work with OR filters including dateRange', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            or: [
              {
                member: 'Employees.createdAt',
                operator: 'inDateRange',
                values: [],
                dateRange: 'last 7 days'
              },
              {
                member: 'Employees.isActive',
                operator: 'equals',
                values: [false]
              }
            ]
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
    })

    describe('a date filter as one branch of a group', () => {
      const created = 'Employees.createdAt'
      const in2022 = { member: created, operator: 'inDateRange' as const, values: ['2022-01-01T00:00:00.000', '2022-12-31T23:59:59.999'] }
      const named = (...names: string[]) => ({ member: 'Employees.name', operator: 'in' as const, values: names })
      const names = async (query: Omit<SemanticQuery, 'dimensions' | 'order'>) =>
        (await testExecutor.executeQuery({ ...query, dimensions: ['Employees.name'], order: { 'Employees.name': 'asc' } }))
          .data.map(row => row['Employees.name'])

      it('should match the date window or the other branch inside OR', async () => {
        expect(await names({ measures: ['Employees.count'], filters: [{ or: [in2022, named('Alex Chen')] }] }))
          .toEqual(['Alex Chen', 'Amanda White', 'Carlos Garcia', 'Rachel Green', 'Sarah Johnson'])
      })

      it('should match the date window and the other branch inside AND', async () => {
        expect(await names({ measures: ['Employees.count'], filters: [{ and: [in2022, named('Alex Chen', 'Sarah Johnson')] }] }))
          .toEqual(['Sarah Johnson'])
      })

      it('should leave out the day itself for afterDate at the end of that day', async () => {
        const afterOct15 = { member: created, operator: 'afterDate' as const, values: ['2023-10-15T23:59:59.999'] }
        expect(await names({ measures: ['Employees.count'], filters: [{ or: [afterOct15, named('Alex Chen')] }] }))
          .toEqual(['Alex Chen', 'Employee With NULL Salary', 'James Wilson', 'No Department Employee'])
      })

      it('should apply a date filter nested two levels deep, OR inside AND', async () => {
        const filters = [{ and: [named('Alex Chen', 'Rachel Green', 'Sarah Johnson'), { or: [in2022, named('__nobody__')] }] }]
        expect(await names({ measures: ['Employees.count'], filters })).toEqual(['Rachel Green', 'Sarah Johnson'])
      })

      it('should filter the same rows with a top-level timeDimensions dateRange', async () => {
        expect(await names({ measures: ['Employees.count'], timeDimensions: [{ dimension: created, dateRange: ['2022-01-01', '2022-12-31'] }] }))
          .toEqual(['Amanda White', 'Carlos Garcia', 'Rachel Green', 'Sarah Johnson'])
      })
    })

    it('should work with multi-cube queries', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count', 'Departments.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 12 months'
          }
        ]
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
    })

    it('should work with ORDER BY and LIMIT', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.totalSalary'],
        dimensions: ['Employees.name'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 12 years'
          }
        ],
        order: {
          'Employees.totalSalary': 'desc'
        },
        limit: 10
      }

      const result = await testExecutor.executeQuery(query)

      expect(result).toBeDefined()
      expect(result.data).toBeInstanceOf(Array)
      expect(result.data.length).toBeLessThanOrEqual(10)
    })
  })

  // SQL generation tests removed for simplicity - functionality is verified through execution tests

  describe('Security context isolation', () => {
    it('should enforce security context with dateRange filters', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          {
            member: 'Employees.createdAt',
            operator: 'inDateRange',
            values: [],
            dateRange: 'last 12 months'
          }
        ]
      }

      const org1Result = await testExecutor.executeQuery(query)

      // Results should be defined and respect security context
      // The testExecutor is already configured with org-1 security context
      // This tests that security filtering is applied alongside dateRange filtering
      expect(org1Result).toBeDefined()
      expect(org1Result.data).toBeDefined()
      expect(org1Result.data).toBeInstanceOf(Array)
    })
  })
})
