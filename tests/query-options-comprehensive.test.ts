/**
 * Comprehensive Query Options Test Suite
 * Tests limit/offset, ordering, complex combinations, and query parameter validation
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import {
  createTestDatabaseExecutor,
  getTestSchema,
  skipIfDuckDB,
  skipIfDatabend,
  skipIfSnowflake
} from './helpers/test-database'

import { testSecurityContexts } from './helpers/enhanced-test-data'

import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, QueryContext, SemanticQuery } from '../src/server/types'

import { 
  TestQueryBuilder, 
  TestExecutor, 
  QueryValidator, 
  PerformanceMeasurer 
} from './helpers/test-utilities'
import { getTestCubes } from './helpers/test-cubes'

const { departments, employees } = await getTestSchema()
const org = (ctx: QueryContext) => ctx.securityContext.organisationId
const toDepartments = (key: typeof employees.departmentId | typeof departments.id) => ({
  Departments: { targetCube: 'Departments', relationship: 'belongsTo' as const, on: [{ source: key, target: departments.id }] }
})

/**
 * Org 1's departments with two facts each: their staff's balance, salaries as money going
 * out, below 0, and their budgets. A query with both merges the totals of each fact by
 * department. A department also reaches the hire dates of its staff.
 */
const mergedCubes = new Map<string, Cube>([
  defineCube('Departments', {
    sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
    joins: { Hires: { targetCube: 'Hires', relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] } },
    dimensions: {
      id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: departments.name }
    },
    measures: { count: { name: 'count', type: 'count', sql: departments.id } }
  }),
  defineCube('Hires', {
    sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
      hiredAt: { name: 'hiredAt', type: 'time', sql: employees.createdAt }
    },
    measures: {}
  }),
  defineCube('Staff', {
    sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
    joins: toDepartments(employees.departmentId),
    dimensions: { id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true } },
    measures: {
      balance: { name: 'balance', type: 'sum', sql: sql`0 - ${employees.salary}` },
      averageBalance: { name: 'averageBalance', type: 'avg', sql: sql`0 - ${employees.salary}` }
    }
  }),
  defineCube('Budgets', {
    sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
    joins: toDepartments(departments.id),
    dimensions: { id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true } },
    measures: { total: { name: 'total', type: 'sum', sql: departments.budget } }
  })
].map(cube => [cube.name, cube]))

const numberOrNull = (value: unknown) => value === null ? null : Number(value)

describe('Comprehensive Query Options', () => {
  let testExecutor: TestExecutor
  let mergedExecutor: TestExecutor
  let performanceMeasurer: PerformanceMeasurer
  let cubes: Map<string, Cube>
  let close: () => void

  beforeAll(async () => {
    // Use the new test database setup
    const { executor: dbExecutor, close: cleanup } = await createTestDatabaseExecutor()
    
    // Setup test executor with shared cube definitions
    const executor = new QueryExecutor(dbExecutor)
    close = cleanup
    cubes = await getTestCubes()
    testExecutor = new TestExecutor(executor, cubes, testSecurityContexts.org1)
    mergedExecutor = new TestExecutor(executor, mergedCubes, testSecurityContexts.org1)
    performanceMeasurer = new PerformanceMeasurer()
  })
  
  afterAll(() => {
    if (close) {
      close()
    }
  })

  describe('Limit and Offset Operations', () => {
    it('should handle basic limit functionality', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .dimensions(['Productivity.employeeId'])
        .limit(5)
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeLessThanOrEqual(5)
      expect(result.data.length).toBeGreaterThan(0)
    })

    it('should handle limit with zero value', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .limit(0)
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data).toHaveLength(0)
    })

    it('should handle large limit values', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .dimensions(['Productivity.employeeId'])
        .limit(10000)
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should return all available rows (up to the limit)
      expect(result.data.length).toBeGreaterThan(0)
      expect(result.data.length).toBeLessThanOrEqual(10000)
    })

    it('should handle basic offset functionality', async () => {
      // First get results without offset
      const baseQuery = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .dimensions(['Productivity.employeeId'])
        .order({ 'Productivity.employeeId': 'asc' })
        .limit(10)
        .build()

      const baseResult = await testExecutor.executeQuery(baseQuery)

      // Then get results with offset
      const offsetQuery = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .dimensions(['Productivity.employeeId'])
        .order({ 'Productivity.employeeId': 'asc' })
        .limit(10)
        .offset(5)
        .build()

      const offsetResult = await testExecutor.executeQuery(offsetQuery)

      expect(baseResult.data.length).toBeGreaterThan(0)
      expect(offsetResult.data.length).toBeGreaterThan(0)

      // Results should be different (offset skips the first 5 rows)
      if (baseResult.data.length >= 6 && offsetResult.data.length > 0) {
        expect(baseResult.data[5]['Productivity.employeeId']).toBe(offsetResult.data[0]['Productivity.employeeId'])
      }
    })

    it('should handle offset larger than result set', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Departments.count'])
        .offset(1000)
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should return empty results
      expect(result.data).toHaveLength(0)
    })

    it('should handle limit and offset combinations (pagination)', async () => {
      const pageSize = 3
      const pages: any[][] = []

      // Get first few pages
      for (let page = 0; page < 3; page++) {
        const query = TestQueryBuilder.create()
          .measures(['Productivity.recordCount'])
          .dimensions(['Productivity.employeeId'])
          .order({ 'Productivity.employeeId': 'asc' })
          .limit(pageSize)
          .offset(page * pageSize)
          .build()

        const result = await testExecutor.executeQuery(query)
        pages.push(result.data)
      }

      // Validate pagination logic
      expect(pages[0].length).toBeGreaterThan(0)

      // Check that pages don't overlap
      for (let i = 1; i < pages.length && pages[i].length > 0; i++) {
        const prevPageLastEmployee = pages[i - 1][pages[i - 1].length - 1]?.['Productivity.employeeId']
        const currentPageFirstEmployee = pages[i][0]?.['Productivity.employeeId']
        
        if (prevPageLastEmployee && currentPageFirstEmployee) {
          expect(prevPageLastEmployee).not.toBe(currentPageFirstEmployee)
        }
      }
    })

    it('should handle edge case pagination scenarios', async () => {
      // Test pagination at the end of the dataset
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.name'])
        .order({ 'Employees.name': 'asc' })
        .limit(2)
        .offset(50) // Likely beyond the dataset
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should handle gracefully - either empty or partial results
      expect(result.data.length).toBeLessThanOrEqual(2)
    })
  })

  describe('Ordering Operations', () => {
    it('should handle single field ascending order', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.name'])
        .order({ 'Employees.name': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeGreaterThan(1)

      // Validate ascending order
      for (let i = 1; i < result.data.length; i++) {
        const prev = result.data[i - 1]['Employees.name']
        const current = result.data[i]['Employees.name']
        
        if (prev && current) {
          expect((prev as any).localeCompare(current)).toBeLessThanOrEqual(0)
        }
      }
    })

    it('should handle single field descending order', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.salary'])
        .order({ 'Employees.salary': 'desc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeGreaterThan(1)

      // Validate descending order (handling NULL values)
      for (let i = 1; i < result.data.length; i++) {
        const prev = result.data[i - 1]['Employees.salary']
        const current = result.data[i]['Employees.salary']
        
        if (prev !== null && current !== null) {
          expect(prev as number).toBeGreaterThanOrEqual(current as number)
        }
      }
    })

    it('should handle multiple field ordering', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .dimensions(['Employees.departmentId', 'Productivity.employeeId'])
        .order({ 
          'Employees.departmentId': 'asc',
          'Productivity.employeeId': 'asc'
        })
        .limit(20)
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeGreaterThan(0)

      // Validate primary sort (department)
      let lastDept: number | null = null
      for (const row of result.data as any[]) {
        const currentDept = row['Employees.departmentId']
        if (lastDept !== null && currentDept !== null) {
          expect(lastDept).toBeLessThanOrEqual(currentDept)
        }
        lastDept = currentDept
      }
    })

    it('should handle ordering by measures', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.totalSalary'])
        .dimensions(['Employees.departmentId'])
        .order({ 'Employees.totalSalary': 'desc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeGreaterThan(1)

      // Validate descending order by total salary (handle null values)
      for (let i = 1; i < result.data.length; i++) {
        const prev = result.data[i - 1]['Employees.totalSalary']
        const current = result.data[i]['Employees.totalSalary']
        
        // Handle null values in ordering - null should be considered smaller than any number
        if (prev === null && current === null) continue
        if (prev === null) {
          expect(current as number).toBeGreaterThanOrEqual(0) // null < number
        } else if (current === null) {
          expect(prev as number).toBeGreaterThanOrEqual(0) // number > null
        } else {
          expect(prev as number).toBeGreaterThanOrEqual(current as number)
        }
      }
    })

    it('should handle ordering by time dimensions', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.totalLinesOfCode'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'day'
        }])
        .filters([
          { member: 'Productivity.date', operator: 'inDateRange', values: ['2024-01-01', '2024-01-31'] }
        ])
        .order({ 'Productivity.date': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)
      expect(result.data.length).toBeGreaterThan(1)

      // Validate ascending time order
      let lastDate: Date | null = null
      for (const row of result.data) {
        const currentDate = new Date(row['Productivity.date'] as any)
        if (lastDate) {
          expect(currentDate.getTime()).toBeGreaterThanOrEqual(lastDate.getTime())
        }
        lastDate = currentDate
      }
    })

    it('should handle ordering with NULL values', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.email'])
        .order({ 'Employees.email': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should handle NULL values gracefully in ordering
      expect(result.data.length).toBeGreaterThan(0)

      // NULL values typically appear first or last depending on database
      const hasNulls = result.data.some(row => row['Employees.email'] === null)
      const hasNonNulls = result.data.some(row => row['Employees.email'] !== null)
      
      // Should have both NULL and non-NULL values if test data is comprehensive
      if (hasNulls && hasNonNulls) {
        console.log('Successfully handled NULL values in ordering')
      }
    })

    it('should handle mixed asc/desc ordering', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.totalLinesOfCode'])
        .dimensions(['Employees.departmentId', 'Productivity.employeeId'])
        .order({ 
          'Employees.departmentId': 'asc',
          'Productivity.totalLinesOfCode': 'desc'
        })
        .limit(15)
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeGreaterThan(0)

      // Within each department, total lines of code should be descending
      let currentDept: string | null = null
      let lastLinesOfCode: number | null = null

      for (const row of result.data as any[]) {
        const dept = row['Employees.departmentId']
        const linesOfCode = row['Productivity.totalLinesOfCode']

        if (dept !== currentDept) {
          // New department, reset tracking
          currentDept = dept
          lastLinesOfCode = null
        }

        if (lastLinesOfCode !== null && linesOfCode !== null) {
          expect(lastLinesOfCode).toBeGreaterThanOrEqual(linesOfCode)
        }
        lastLinesOfCode = linesOfCode
      }
    })

    /**
     * Empty values sort as the smallest value on every database: last when descending and
     * first when ascending. Org 1's salaries by department, added up by hand from
     * enhancedEmployees: 1: 490000, 7: 232000, 2: 225000, 5: 193000, 3: 168000, 4: 160000,
     * 6: 82000, the employee without a department: 50000, and department 8, whose one
     * employee has no salary: empty.
     */
    const salaries = async (order: SemanticQuery['order'], options: Partial<SemanticQuery> = {}) => {
      const result = await testExecutor.executeQuery({
        measures: ['Employees.totalSalary'], dimensions: ['Employees.departmentId'], order, ...options
      })
      return result.data.map(row => [numberOrNull(row['Employees.departmentId']), numberOrNull(row['Employees.totalSalary'])])
    }

    describe('empty values last when descending', () => {
      it('ranks a department without a salary total below every total', async () => {
        expect(await salaries({ 'Employees.totalSalary': 'desc' }, { limit: 3 })).toEqual([[1, 490000], [7, 232000], [2, 225000]])
        expect(await salaries({ 'Employees.totalSalary': 'desc' })).toEqual([
          [1, 490000], [7, 232000], [2, 225000], [5, 193000], [3, 168000], [4, 160000], [6, 82000], [null, 50000], [8, null]
        ])
      })

      it('puts the employee without a department after every department', async () => {
        const byDepartment = await salaries({ 'Employees.departmentId': 'desc' })

        expect(byDepartment.map(([department]) => department)).toEqual([8, 7, 6, 5, 4, 3, 2, 1, null])
      })

      it('keeps the order of totals that are not empty', async () => {
        const firstThree = { filters: [{ member: 'Employees.departmentId', operator: 'equals' as const, values: [1, 2, 3] }] }

        expect(await salaries({ 'Employees.totalSalary': 'asc' }, firstThree)).toEqual([[3, 168000], [2, 225000], [1, 490000]])
        expect(await salaries({ 'Employees.totalSalary': 'desc' }, firstThree)).toEqual([[1, 490000], [2, 225000], [3, 168000]])
      })

      it('ranks a merged report by its totals, not by the 0 it shows for an empty one', async () => {
        // All 12 departments of org 1, through their budgets. The balances are the salary
        // totals above, below 0. Quality Assurance has no salary, and the last four
        // departments have no staff, so their balance is empty and shows as 0.
        const result = await mergedExecutor.executeQuery({
          measures: ['Staff.balance', 'Budgets.total'], dimensions: ['Departments.name'],
          order: { 'Staff.balance': 'desc', 'Departments.name': 'asc' }
        })

        expect(result.data.map(row => row['Departments.name'])).toEqual([
          'Operations', 'HR', 'Sales', 'Finance', 'Marketing', 'R&D', 'Engineering',
          'Consulting', 'Customer Success', 'Legal & Compliance', 'Quality Assurance', 'Temporary Projects'
        ])
        expect(result.data.slice(0, 7).map(row => Number(row['Staff.balance']))).toEqual([
          -82000, -160000, -168000, -193000, -225000, -232000, -490000
        ])
      })
    })

    describe('empty values first when ascending', () => {
      it('ranks a department without a salary total below every total', async () => {
        expect(await salaries({ 'Employees.totalSalary': 'asc' }, { limit: 3 })).toEqual([[8, null], [null, 50000], [6, 82000]])
        expect(await salaries({ 'Employees.totalSalary': 'asc' })).toEqual([
          [8, null], [null, 50000], [6, 82000], [4, 160000], [3, 168000], [5, 193000], [2, 225000], [7, 232000], [1, 490000]
        ])
      })

      it('puts the employee without a department before every department', async () => {
        const byDepartment = await salaries({ 'Employees.departmentId': 'asc' })

        expect(byDepartment.map(([department]) => department)).toEqual([null, 1, 2, 3, 4, 5, 6, 7, 8])
      })

      it('ranks an empty total of a merged report below every total, not as the 0 it shows', async () => {
        // The departments and balances of the descending case: empty for Quality Assurance
        // and the four departments without staff.
        const result = await mergedExecutor.executeQuery({
          measures: ['Staff.balance', 'Budgets.total'], dimensions: ['Departments.name'],
          order: { 'Staff.balance': 'asc', 'Departments.name': 'asc' }
        })

        expect(result.data.map(row => row['Departments.name'])).toEqual([
          'Consulting', 'Customer Success', 'Legal & Compliance', 'Quality Assurance', 'Temporary Projects',
          'Engineering', 'R&D', 'Marketing', 'Finance', 'Sales', 'HR', 'Operations'
        ])
        expect(result.data.slice(5).map(row => Number(row['Staff.balance']))).toEqual([
          -490000, -232000, -225000, -193000, -168000, -160000, -82000
        ])
      })

      it('ranks every average of a merged report that shows 0 as 0, as the report without the merge does', async () => {
        // Org 1's average salary by department from enhancedEmployees, below 0: R&D 116000,
        // Engineering 98000, Finance 96500, Sales 84000, Operations 82000, HR 80000, Marketing
        // 75000. Quality Assurance's one employee has no salary, and the four departments
        // without staff have no records. All five average no values, so they show 0.
        const averages = async (direction: 'asc' | 'desc', options: Partial<SemanticQuery> = {}) => {
          const result = await mergedExecutor.executeQuery({
            measures: ['Staff.averageBalance', 'Budgets.total'], dimensions: ['Departments.name'],
            order: { 'Staff.averageBalance': direction, 'Departments.name': 'asc' }, ...options
          })
          return result.data.map(row => [row['Departments.name'], Number(row['Staff.averageBalance'])])
        }
        const zeros = [['Consulting', 0], ['Customer Success', 0], ['Legal & Compliance', 0], ['Quality Assurance', 0], ['Temporary Projects', 0]]
        const negatives = [['R&D', -116000], ['Engineering', -98000], ['Finance', -96500], ['Sales', -84000], ['Operations', -82000], ['HR', -80000], ['Marketing', -75000]]

        expect(await averages('asc')).toEqual([...negatives, ...zeros])
        expect(await averages('desc')).toEqual([...zeros, ...[...negatives].reverse()])
        // The lowest three are the ones the average alone gives
        const alone = await mergedExecutor.executeQuery({
          measures: ['Staff.averageBalance'], dimensions: ['Departments.name'], order: { 'Staff.averageBalance': 'asc' }, limit: 3
        })
        expect(await averages('asc', { limit: 3 })).toEqual(alone.data.map(row => [row['Departments.name'], Number(row['Staff.averageBalance'])]))
        expect(await averages('asc', { limit: 3 })).toEqual(negatives.slice(0, 3))
      })

      it('puts the departments without staff before the years of hires in the time order', async () => {
        // Customer Success, Legal & Compliance, Consulting and Temporary Projects have no staff
        const result = await mergedExecutor.executeQuery({
          measures: ['Departments.count'], timeDimensions: [{ dimension: 'Hires.hiredAt', granularity: 'year' }]
        })
        const [empty, ...years] = result.data
        const times = years.map(row => new Date(String(row['Hires.hiredAt'])).getTime())

        expect(empty['Hires.hiredAt']).toBeNull()
        expect(Number(empty['Departments.count'])).toBe(4)
        expect(times.every((time, index) => !Number.isNaN(time) && (index === 0 || time > times[index - 1]))).toBe(true)
      })
    })
  })

  describe('Complex Query Option Combinations', () => {
    it('should handle limit + offset + order combinations', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.avgHappinessIndex'])
        .dimensions(['Productivity.employeeId'])
        .order({ 'Productivity.avgHappinessIndex': 'desc' })
        .limit(5)
        .offset(2)
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeLessThanOrEqual(5)
      expect(result.data.length).toBeGreaterThan(0)

      // Validate ordering with pagination
      for (let i = 1; i < result.data.length; i++) {
        const prev = result.data[i - 1]['Productivity.avgHappinessIndex']
        const current = result.data[i]['Productivity.avgHappinessIndex']
        expect(prev as number).toBeGreaterThanOrEqual(current as number)
      }
    })

    it('should handle complex filtering + ordering + pagination', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.totalLinesOfCode'])
        .dimensions(['Productivity.employeeId', 'Employees.departmentId'])
        .andFilter([
          { member: 'Productivity.isWorkDay', operator: 'equals', values: [true] },
          { member: 'Productivity.totalLinesOfCode', operator: 'gt', values: [100] }
        ])
        .order({ 
          'Employees.departmentId': 'asc',
          'Productivity.totalLinesOfCode': 'desc' 
        })
        .limit(10)
        .offset(0)
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeLessThanOrEqual(10)

      // All results should meet filter criteria
      for (const row of result.data) {
        expect(row['Productivity.totalLinesOfCode']).toBeGreaterThan(100)
      }
    })

    it('should handle time dimensions + ordering + pagination', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.totalLinesOfCode'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'week',
          dateRange: ['2024-01-01', '2024-03-31'],
          fillMissingDates: false // Disable gap filling to test pagination behavior
        }])
        .order({ 'Productivity.date': 'desc' })
        .limit(8)
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeLessThanOrEqual(8)
      expect(result.data.length).toBeGreaterThan(0)

      // Validate descending time order
      let lastDate: Date | null = null
      for (const row of result.data) {
        const currentDate = new Date(row['Productivity.date'] as any)
        if (lastDate) {
          expect(lastDate.getTime()).toBeGreaterThanOrEqual(currentDate.getTime())
        }
        lastDate = currentDate
      }
    })

    it('should handle aggregations + grouping + ordering + pagination', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count', 'Employees.avgSalary', 'Employees.totalSalary'])
        .dimensions(['Employees.departmentId'])
        .order({ 
          'Employees.totalSalary': 'desc',
          'Employees.departmentId': 'asc'
        })
        .limit(6)
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeLessThanOrEqual(6)
      expect(result.data.length).toBeGreaterThan(0)

      // Validate ordering by total salary (primary) and department name (secondary)
      for (let i = 1; i < result.data.length; i++) {
        const prevSalary = result.data[i - 1]['Employees.totalSalary']
        const currentSalary = result.data[i]['Employees.totalSalary']
        
        // Handle null values in ordering - null should be considered smaller than any number
        if (prevSalary === null && currentSalary === null) continue
        if (prevSalary === null) {
          expect(currentSalary as number).toBeGreaterThanOrEqual(0) // null < number
        } else if (currentSalary === null) {
          expect(prevSalary as number).toBeGreaterThanOrEqual(0) // number > null
        } else {
          expect(prevSalary as number).toBeGreaterThanOrEqual(currentSalary as number)
        }
      }
    })
  })

  describe('Query Option Edge Cases', () => {
    it('should handle negative limit and offset values', async () => {
      const queryNegativeLimit = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .limit(-5)
        .build()

      // Should either handle gracefully or throw an error
      await expect(async () => {
        await testExecutor.executeQuery(queryNegativeLimit)
      }).rejects.toThrow()

      const queryNegativeOffset = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .offset(-3)
        .build()

      // Should either handle gracefully or throw an error
      await expect(async () => {
        await testExecutor.executeQuery(queryNegativeOffset)
      }).rejects.toThrow()
    })

    // DuckDB: Number.MAX_SAFE_INTEGER causes integer overflow in LIMIT/OFFSET
    // Databend: Number.MAX_SAFE_INTEGER causes integer overflow in LIMIT/OFFSET
    // Snowflake: Number.MAX_SAFE_INTEGER causes integer overflow in LIMIT/OFFSET
    it.skipIf(skipIfDuckDB() || skipIfDatabend() || skipIfSnowflake())('should handle very large limit and offset values', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .limit(Number.MAX_SAFE_INTEGER)
        .offset(Number.MAX_SAFE_INTEGER)
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should return empty results due to large offset
      expect(result.data).toHaveLength(0)
    })

    it('should handle ordering by non-existent fields', async () => {
      const query = {
        measures: ['Employees.count'],
        order: { 'Employees.nonExistentField': 'asc' }
      }

      // Should throw an error for non-existent field
      await expect(async () => {
        await testExecutor.executeQuery(query as any)
      }).rejects.toThrow()
    })

    it('should handle empty order object', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .order({})
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should work fine with empty order
      expect(result.data).toHaveLength(1)
      expect(result.data[0]['Employees.count']).toBeGreaterThan(0)
    })

    it('should handle case sensitivity in ordering', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.name'])
        .order({ 'Employees.name': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data.length).toBeGreaterThan(1)

      // Check if ordering is case-sensitive or case-insensitive
      const names = result.data.map(row => row['Employees.name']).filter(name => name)
      const hasLowerCase = names.some(name => (name as string) !== (name as string).toUpperCase())
      const hasUpperCase = names.some(name => (name as string) !== (name as string).toLowerCase())

      if (hasLowerCase && hasUpperCase) {
        console.log('Ordering handles mixed case names')
      }
    })
  })

  describe('Performance with Query Options', () => {
    it('should efficiently handle large limit values', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .dimensions(['Productivity.employeeId'])
        .limit(1000)
        .build()

      const result = await performanceMeasurer.measure(
        'large-limit',
        () => testExecutor.executeQuery(query)
      )

      expect(result.data.length).toBeLessThanOrEqual(1000)

      const stats = performanceMeasurer.getStats('large-limit')
      expect(stats.avgDuration).toBeLessThan(5000) // Less than 5 seconds
    })

    it('should efficiently handle complex ordering', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.totalLinesOfCode', 'Productivity.avgHappinessIndex'])
        .dimensions(['Productivity.employeeId', 'Employees.departmentId'])
        .order({ 
          'Employees.departmentId': 'asc',
          'Productivity.totalLinesOfCode': 'desc',
          'Productivity.employeeId': 'asc'
        })
        .limit(50)
        .build()

      const result = await performanceMeasurer.measure(
        'complex-ordering',
        () => testExecutor.executeQuery(query)
      )

      expect(result.data.length).toBeLessThanOrEqual(50)

      const stats = performanceMeasurer.getStats('complex-ordering')
      expect(stats.avgDuration).toBeLessThan(3000) // Less than 3 seconds
    })

    it('should efficiently handle pagination through large datasets', async () => {
      const pageSize = 20
      const pagesToTest = 5

      for (let page = 0; page < pagesToTest; page++) {
        const query = TestQueryBuilder.create()
          .measures(['Productivity.recordCount'])
          .dimensions(['Productivity.employeeId'])
          .order({ 'Productivity.employeeId': 'asc' })
          .limit(pageSize)
          .offset(page * pageSize)
          .build()

        await performanceMeasurer.measure(
          `pagination-page-${page}`,
          () => testExecutor.executeQuery(query)
        )
      }

      const paginationStats = performanceMeasurer.getStats('pagination-page')
      expect(paginationStats.count).toBe(pagesToTest)
      expect(paginationStats.avgDuration).toBeLessThan(2000) // Less than 2 seconds per page
    })
  })

  describe('Query Option Validation', () => {
    it('should validate query options in result structure', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count', 'Employees.avgSalary'])
        .dimensions(['Employees.departmentId'])
        .order({ 'Employees.avgSalary': 'desc' })
        .limit(3)
        .build()

      const { result, validation } = await testExecutor.validateQuery(
        query,
        ['Employees.count', 'Employees.avgSalary', 'Employees.departmentId']
      )

      expect(validation.isValid).toBe(true)
      expect(result.data.length).toBeLessThanOrEqual(3)
      expect(result.data.length).toBeGreaterThan(0)

      // Validate that limit was applied correctly
      const rowCountValidation = QueryValidator.validateRowCount(result, { max: 3 })
      expect(rowCountValidation.isValid).toBe(true)
    })

    it('should maintain result integrity with complex options', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.totalLinesOfCode'])
        .dimensions(['Employees.departmentId'])
        .filters([
          { member: 'Productivity.isWorkDay', operator: 'equals', values: [true] }
        ])
        .order({ 'Productivity.totalLinesOfCode': 'desc' })
        .limit(5)
        .offset(1)
        .build()

      const result = await testExecutor.executeQuery(query)

      // Validate that all options were applied correctly
      expect(result.data.length).toBeLessThanOrEqual(5)
      
      // All results should be work days (filter applied)
      // All results should be ordered by lines of code descending
      for (let i = 1; i < result.data.length; i++) {
        const prev = result.data[i - 1]['Productivity.totalLinesOfCode']
        const current = result.data[i]['Productivity.totalLinesOfCode']
        expect(prev as number).toBeGreaterThanOrEqual(current as number)
      }
    })
  })
})