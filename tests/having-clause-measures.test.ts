/**
 * Test Suite for HAVING Clause with Measure Filters
 * Verifies that filters on measures use HAVING clause after aggregation
 */

import { and, eq, sql } from 'drizzle-orm'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { 
  createTestDatabaseExecutor, getTestSchema
} from './helpers/test-database'

import { testSecurityContexts } from './helpers/enhanced-test-data'

import { QueryExecutor } from '../src/server/executor'
import { 
  TestQueryBuilder, 
  TestExecutor
} from './helpers/test-utilities'
import { getTestCubes } from './helpers/test-cubes'

describe('HAVING Clause for Measure Filters', () => {
  let testExecutor: TestExecutor
  let executor: QueryExecutor
  let cubes: Map<string, any>
  let close: () => void
  let departmentsAboveThreshold: (activeOnly: boolean) => Promise<{ department: number | null; count: number }[]>

  beforeAll(async () => {
    const { executor: dbExecutor, close: cleanup } = await createTestDatabaseExecutor()
    
    const { employees, productivity } = await getTestSchema()
    const { organisationId } = testSecurityContexts.org1
    departmentsAboveThreshold = async activeOnly => {
      const records = await dbExecutor.db.select({
        department: employees.departmentId,
        count: sql`count(distinct ${employees.id})`
      }).from(employees).leftJoin(productivity, and(
        eq(employees.id, productivity.employeeId), eq(productivity.organisationId, organisationId)
      )).where(and(eq(employees.organisationId, organisationId), activeOnly ? eq(employees.active, true) : undefined))
        .groupBy(employees.departmentId).having(sql`avg(${productivity.linesOfCode}) > 100`)
      return records.map(({ department, count }: { department: number | null; count: unknown }) => ({ department, count: Number(count) }))
    }
    executor = new QueryExecutor(dbExecutor)
    close = cleanup
    cubes = await getTestCubes(['Employees', 'Productivity'])
    testExecutor = new TestExecutor(executor, cubes, testSecurityContexts.org1)
  })
  
  afterAll(() => {
    if (close) {
      close()
    }
  })

  describe('Single Cube Measure Filters', () => {
    it('should use HAVING clause for measure filters', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.departmentId'])
        .filter('Employees.avgSalary', 'gt', [75000])
        .build()

      // Generate SQL to verify HAVING clause
      const sqlResult = await executor.generateSQL(
        cubes.get('Employees')!, 
        query, 
        testSecurityContexts.org1
      )

      // Should contain HAVING clause with AVG aggregation
      expect(sqlResult.sql.toLowerCase()).toContain('having')
      expect(sqlResult.sql.toLowerCase()).toContain('avg(')
      expect(sqlResult.sql.toLowerCase()).not.toContain('where.*avg(')
      
      // Verify query executes correctly
      const { result, validation } = await testExecutor.validateQuery(
        query,
        ['Employees.count', 'Employees.departmentId']
      )

      expect(validation.isValid).toBe(true)
      expect(result.data.length).toBeGreaterThan(0)
    })

    it('should separate dimension filters (WHERE) and measure filters (HAVING)', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.departmentId'])
        .filter('Employees.active', 'equals', [true]) // Dimension -> WHERE
        .filter('Employees.avgSalary', 'gt', [75000]) // Measure -> HAVING
        .build()

      const sqlResult = await executor.generateSQL(
        cubes.get('Employees')!, 
        query, 
        testSecurityContexts.org1
      )

      // Should have both WHERE (for dimension) and HAVING (for measure)
      expect(sqlResult.sql.toLowerCase()).toContain('where')
      expect(sqlResult.sql.toLowerCase()).toContain('having')
      expect(sqlResult.sql.toLowerCase()).toContain('active')
      expect(sqlResult.sql.toLowerCase()).toContain('avg(')
      
      // Verify query executes correctly
      const { validation } = await testExecutor.validateQuery(
        query,
        ['Employees.count', 'Employees.departmentId']
      )

      expect(validation.isValid).toBe(true)
    })
  })

  describe('Multi-Cube Measure Filters', () => {
    it('should apply measure filters from non-joined cubes to the totals', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.departmentId'])
        .filter('Productivity.avgLinesOfCode', 'gt', [100]) // Measure from different cube
        .build()

      const sqlResult = await executor.generateMultiCubeSQL(
        cubes, 
        query, 
        testSecurityContexts.org1
      )

      // Should join Productivity cube and filter its average
      expect(sqlResult.sql.toLowerCase()).toContain('join')
      expect(sqlResult.sql.toLowerCase()).toContain('productivity')
      expect(sqlResult.sql.toLowerCase()).toContain('avg(')
      expect(sqlResult.sql.toLowerCase()).toContain('lines_of_code')
      
      const { data } = await testExecutor.executeQuery(query)
      const expected = await departmentsAboveThreshold(false)
      expect(expected.length).toBeGreaterThan(0)
      expect(data).toHaveLength(expected.length)
      expect(data.map(row => ({
        department: row['Employees.departmentId'], count: Number(row['Employees.count'])
      }))).toEqual(expect.arrayContaining(expected))
    })

    it('should handle mixed dimension and measure filters across cubes', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.departmentId'])
        .filter('Employees.active', 'equals', [true]) // Dimension -> WHERE
        .filter('Productivity.avgLinesOfCode', 'gt', [100]) // Measure -> totals
        .build()

      const sqlResult = await executor.generateMultiCubeSQL(
        cubes, 
        query, 
        testSecurityContexts.org1
      )

      // Should filter the records and the average over them
      expect(sqlResult.sql.toLowerCase()).toContain('where')
      expect(sqlResult.sql.toLowerCase()).toContain('active')
      expect(sqlResult.sql.toLowerCase()).toContain('avg(')
      
      const { data } = await testExecutor.executeQuery(query)
      const expected = await departmentsAboveThreshold(true)
      expect(expected.length).toBeGreaterThan(0)
      expect(data).toHaveLength(expected.length)
      expect(data.map(row => ({
        department: row['Employees.departmentId'], count: Number(row['Employees.count'])
      }))).toEqual(expect.arrayContaining(expected))
    })
  })

  describe('Logical Filters with Mixed Types', () => {
    it('should properly separate dimension and measure filters in AND logic', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.departmentId'])
        .filters([
          {
            and: [
              { member: 'Employees.active', operator: 'equals', values: [true] }, // Dimension
              { member: 'Employees.avgSalary', operator: 'gt', values: [75000] } // Measure
            ]
          }
        ])
        .build()

      const sqlResult = await executor.generateSQL(
        cubes.get('Employees')!, 
        query, 
        testSecurityContexts.org1
      )

      // Dimension filter in WHERE, measure filter in HAVING
      expect(sqlResult.sql.toLowerCase()).toContain('where')
      expect(sqlResult.sql.toLowerCase()).toContain('having')
      expect(sqlResult.sql.toLowerCase()).toContain('active')
      expect(sqlResult.sql.toLowerCase()).toContain('avg(')
      
      // Verify query executes correctly
      const { validation } = await testExecutor.validateQuery(
        query,
        ['Employees.count', 'Employees.departmentId']
      )

      expect(validation.isValid).toBe(true)
    })

    it('should reject OR logic mixing dimension and measure filters', async () => {
      // WHERE (dimension) and HAVING (measure) can only be ANDed together, so an OR
      // across them cannot be expressed — it used to silently become an AND.
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.departmentId'])
        .filters([
          {
            or: [
              { member: 'Employees.active', operator: 'equals', values: [false] }, // Dimension
              { member: 'Employees.avgSalary', operator: 'lt', values: [50000] } // Measure
            ]
          }
        ])
        .build()

      await expect(testExecutor.executeQuery(query)).rejects.toThrow(/cannot mix measure filters/)
    })
  })

  describe('Measure Filter Types', () => {
    it('should handle different aggregation types in HAVING', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        .dimensions(['Employees.departmentId'])
        .filter('Employees.totalSalary', 'gt', [200000]) // SUM aggregation
        .build()

      const sqlResult = await executor.generateSQL(
        cubes.get('Employees')!, 
        query, 
        testSecurityContexts.org1
      )

      // Should use SUM in HAVING clause
      expect(sqlResult.sql.toLowerCase()).toContain('having')
      expect(sqlResult.sql.toLowerCase()).toContain('sum(')
      
      const { validation } = await testExecutor.validateQuery(
        query,
        ['Employees.count', 'Employees.departmentId']
      )

      expect(validation.isValid).toBe(true)
    })
  })
})