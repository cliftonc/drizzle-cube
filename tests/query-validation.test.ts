/**
 * Tests for query validation logic
 * Validates that cube and field existence checks work correctly
 */

import { describe, it, expect, beforeAll } from 'vitest'
import { 
  createTestDatabaseExecutor
} from './helpers/test-database'


import {
  SemanticLayerCompiler,
  SINGLE_TENANT_CONTEXT
} from '../src/server'

import type { 
  Cube, 
  SemanticQuery
} from '../src/server/types'

import { createTestCubesForCurrentDatabase } from './helpers/test-cubes'

// Cubes will be created using the standard test helper
let employeesCube: Cube
let departmentsCube: Cube

describe('Query Validation', () => {
  let compiler: SemanticLayerCompiler

  beforeAll(async () => {
    // Create database and executor using the unified database utilities
    const { executor } = await createTestDatabaseExecutor()
    
    // Use the standard test cubes
    const { testEmployeesCube, testDepartmentsCube } = await createTestCubesForCurrentDatabase()
    employeesCube = testEmployeesCube
    departmentsCube = testDepartmentsCube
    
    // Create compiler and register cubes
    compiler = new SemanticLayerCompiler({ databaseExecutor: executor })
    compiler.registerCube(employeesCube)
    compiler.registerCube(departmentsCube)
  })

  describe('Cube existence validation', () => {
    it('should pass validation for existing cubes', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(true)
      expect(result.errors).toHaveLength(0)
    })

    it('should fail validation for non-existent cube in measures', () => {
      const query: SemanticQuery = {
        measures: ['NonExistentCube.count']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Cube 'NonExistentCube' not found (referenced in measure 'NonExistentCube.count')")
    })

    it('should fail validation for non-existent cube in dimensions', () => {
      const query: SemanticQuery = {
        dimensions: ['NonExistentCube.name']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Cube 'NonExistentCube' not found (referenced in dimension 'NonExistentCube.name')")
    })
  })

  describe('Field existence validation', () => {
    it('should fail validation for non-existent measure', () => {
      const query: SemanticQuery = {
        measures: ['Employees.nonExistentMeasure']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Measure 'nonExistentMeasure' not found on cube 'Employees'")
    })

    it('should fail validation for non-existent dimension', () => {
      const query: SemanticQuery = {
        dimensions: ['Employees.nonExistentDimension']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Dimension 'nonExistentDimension' not found on cube 'Employees'")
    })

    it('should pass validation for existing measures and dimensions', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count', 'Departments.count'],
        dimensions: ['Employees.name', 'Departments.name']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(true)
      expect(result.errors).toHaveLength(0)
    })
  })

  describe('TimeDimensions validation', () => {
    it('should pass validation for existing time dimension', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        timeDimensions: [{
          dimension: 'Employees.createdAt',
          granularity: 'month'
        }]
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(true)
      expect(result.errors).toHaveLength(0)
    })

    it('should fail validation for non-existent time dimension', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        timeDimensions: [{
          dimension: 'Employees.nonExistentDate',
          granularity: 'month'
        }]
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("TimeDimension 'nonExistentDate' not found on cube 'Employees' (must be a dimension with time type)")
    })

    it('should fail validation for time dimension on non-existent cube', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        timeDimensions: [{
          dimension: 'NonExistentCube.startDate',
          granularity: 'month'
        }]
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Cube 'NonExistentCube' not found (referenced in timeDimension 'NonExistentCube.startDate')")
    })
  })

  // Queries arrive as JSON, so a value outside the types is possible
  const errorsOf = (query: Record<string, unknown>) => compiler.validateQuery(
    JSON.parse(JSON.stringify({ measures: ['Employees.count'], ...query })), SINGLE_TENANT_CONTEXT
  ).errors

  it.each(['asc', 'desc'])('accepts the order direction %s', direction => {
    expect(errorsOf({ order: { 'Employees.count': direction } })).toEqual([])
  })

  it.each(['DESC', 'sideways', '', null, 1])('rejects the order direction %j, which would sort upwards', direction => {
    expect(errorsOf({ order: { 'Employees.count': direction } }))
      .toEqual([`Invalid order direction ${JSON.stringify(direction)} for 'Employees.count'. Use 'asc' or 'desc'`])
  })

  it.each(['second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year', undefined])('accepts the granularity %s', granularity => {
    expect(errorsOf({ timeDimensions: [{ dimension: 'Employees.createdAt', granularity }] })).toEqual([])
  })

  it.each(['fortnight', 'Month', 'toString'])('rejects the granularity %s, which would group by the raw time', granularity => {
    expect(errorsOf({ timeDimensions: [{ dimension: 'Employees.createdAt', granularity }] }))
      .toEqual([`Invalid granularity "${granularity}" for 'Employees.createdAt'. Use one of: second, minute, hour, day, week, month, quarter, year`])
  })

  it.each([
    ['funnel', { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', steps: [{ name: 'A' }, { name: 'B' }] }],
    ['flow', { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', eventDimension: 'Employees.name', startingStep: { name: 'A' }, stepsBefore: 1, stepsAfter: 1 }],
    ['retention', { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', dateRange: { start: '2024-01-01', end: '2024-12-31' }, granularity: 'month', periods: 3, retentionType: 'classic' }]
  ])('rejects ungrouped together with a %s, which would ignore it', (mode, config) => {
    const check = (ungrouped?: boolean) => errorsOf({ measures: undefined, [mode]: config, ungrouped })

    // Some engines refuse the mode itself, with another error
    expect(check().join()).not.toContain('Ungrouped')
    expect(check(true)).toEqual([`Ungrouped queries are incompatible with ${mode} analysis`])
  })

  it.each([
    ['funnel', { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', steps: [{ name: 'A' }] }, 'steps[0], steps[1]'],
    ['funnel', {}, 'steps[0], steps[1]'],
    ['flow', { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', eventDimension: 'Employees.name' }, 'startingStep, eventDimension'],
    ['retention', { timeDimension: 'Employees.createdAt' }, 'timeDimension, bindingKey']
  ])('rejects an incomplete %s, which would leave a regular query', (mode, config, fields) => {
    expect(errorsOf({ [mode]: config }))
      .toEqual([`The ${mode} configuration is incomplete and would be ignored. It needs: ${fields}`])
  })

  it('rejects a date range beside a funnel, which would not apply it', () => {
    const funnel = { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', steps: [{ name: 'A' }, { name: 'B' }] }
    // A funnel reads no top-level measures, so this one asks for none.
    const errors = (range: object) => errorsOf({ funnel, measures: [], timeDimensions: [{ dimension: 'Employees.createdAt', ...range }] })

    expect(errors({})).toEqual([])
    expect(errors({ dateRange: ['2030-01-01', '2030-12-31'] }))
      .toEqual(['A funnel query does not apply a top-level date range. Put it in the funnel configuration instead.'])
  })

  it('rejects a comparison of one period, which would not restrict the dates', () => {
    const errors = (...compareDateRange: string[][]) => errorsOf({ timeDimensions: [{ dimension: 'Employees.createdAt', compareDateRange }] })

    expect(errors(['2024-01-01', '2024-01-31'], ['2024-02-01', '2024-02-29'])).toEqual([])
    expect(errors(['2024-01-01', '2024-01-31'])).toEqual(['compareDateRange requires at least 2 periods'])
  })

  it('rejects a comparison on two time dimensions, of which only one would be used', () => {
    const compared = (dimension: string) => ({
      dimension, granularity: 'month' as const, compareDateRange: [['2024-01-01', '2024-01-31'], ['2024-02-01', '2024-02-29']] as [string, string][]
    })
    const check = (...dimensions: string[]) => compiler.validateQuery(
      { measures: ['Employees.count'], timeDimensions: dimensions.map(compared) }, SINGLE_TENANT_CONTEXT
    ).errors

    expect(check('Employees.createdAt')).toEqual([])
    expect(check('Employees.createdAt', 'Employees.createdAt')).toEqual(['Only one time dimension can have a compareDateRange'])
  })

  describe('Filters validation', () => {
    it('rejects nested inDateRange values even inside logical groups', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [{ and: [{ member: 'Employees.createdAt', operator: 'inDateRange', values: [['2024-01-01', '2024-01-31']] }] }]
      }
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('Employees.createdAt')
      expect(result.issues).toEqual([])
    })

    it('validates flat, relative and malformed date ranges', () => {
      const check = (values: unknown[], dateRange?: string | string[]) => compiler.validateQuery({
        measures: ['Employees.count'],
        filters: [{ member: 'Employees.createdAt', operator: 'inDateRange', values, dateRange }]
      }, SINGLE_TENANT_CONTEXT)
      expect(check(['2024-01-01', '2024-01-31']).isValid).toBe(true)
      // A date-only end includes the whole day, even when the start has a time.
      expect(check(['2024-01-15T12:00:00Z', '2024-01-15']).isValid).toBe(true)
      expect(check(['2024-01-16T00:00:00Z', '2024-01-15']).isValid).toBe(false)
      expect(check(['last 7 days']).isValid).toBe(true)
      expect(check(['2024-01-15']).isValid).toBe(true)
      expect(check([], '2024-01-15').isValid).toBe(true)
      // Saved dashboard filters repeat the range in values; only a disagreement is rejected.
      expect(check(['2024-01-01', '2024-01-31'], ['2024-01-01', '2024-01-31']).isValid).toBe(true)
      expect(check(['last 7 days'], 'last 7 days').isValid).toBe(true)
      expect(check(['2024-01-01', '2024-01-31'], null as unknown as string).isValid).toBe(true)
      for (const values of [[], ['2024-02-30', '2024-03-01'],
        ['2024-12-31', '2024-01-01'], ['2024-01-01', '2024-02-01', '2024-03-01'],
        [null, '2024-01-31'], [true, '2024-01-31']]) {
        const result = check(values)
        expect(result.isValid).toBe(false)
        expect(result.issues).toEqual([])
      }
      expect(check(['last 7 days'], 'today').isValid).toBe(false)
    })

    it('rejects time dimension ranges the SQL builder would refuse', () => {
      const check = (dateRange: string | string[]) => compiler.validateQuery({
        measures: ['Employees.count'],
        timeDimensions: [{ dimension: 'Employees.createdAt', granularity: 'month', dateRange }]
      }, SINGLE_TENANT_CONTEXT)
      const reversed = check(['2024-12-31', '2024-01-01'])
      expect(reversed.isValid).toBe(false)
      expect(reversed.errors.join(' ')).toContain('Employees.createdAt')
      expect(check(['2024-01-01', '2024-12-31']).isValid).toBe(true)
      // A one-element array is a single expression, as the builder treats it.
      expect(check(['last 30 days']).isValid).toBe(true)
      expect(check(['2024-01-15']).isValid).toBe(true)
    })

    it('should pass validation for filter on existing dimension', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [{
          member: 'Employees.name',
          operator: 'contains',
          values: ['John']
        }]
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(true)
      expect(result.errors).toHaveLength(0)
    })

    it('should pass validation for filter on existing measure', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [{
          member: 'Employees.avgSalary',
          operator: 'gt',
          values: [50000]
        }]
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(true)
      expect(result.errors).toHaveLength(0)
    })

    it('should fail validation for filter on non-existent field', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [{
          member: 'Employees.nonExistentField',
          operator: 'equals',
          values: ['value']
        }]
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Filter field 'nonExistentField' not found on cube 'Employees' (must be a dimension or measure)")
    })

    it('should fail validation for filter on non-existent cube', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [{
          member: 'NonExistentCube.name',
          operator: 'equals',
          values: ['value']
        }]
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Cube 'NonExistentCube' not found (referenced in filter 'NonExistentCube.name')")
    })
  })

  describe('Format validation', () => {
    it('should fail validation for invalid measure format', () => {
      const query: SemanticQuery = {
        measures: ['InvalidFormat']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Invalid measure format: InvalidFormat. Expected format: 'CubeName.fieldName'")
    })

    it('should fail validation for invalid dimension format', () => {
      const query: SemanticQuery = {
        dimensions: ['InvalidFormat']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Invalid dimension format: InvalidFormat. Expected format: 'CubeName.fieldName'")
    })

    it('should fail validation for invalid filter format', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [{
          member: 'InvalidFormat',
          operator: 'equals',
          values: ['value']
        }]
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Invalid filter member format: InvalidFormat. Expected format: 'CubeName.fieldName'")
    })
  })

  describe('Empty query validation', () => {
    it('should fail validation for completely empty query', () => {
      const query: SemanticQuery = {}
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain('Query must reference at least one cube through measures, dimensions, or filters')
    })

    it('should fail validation for query with empty arrays', () => {
      const query: SemanticQuery = {
        measures: [],
        dimensions: [],
        filters: []
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain('Query must reference at least one cube through measures, dimensions, or filters')
    })
  })

  describe('Multi-cube validation', () => {
    it('should pass validation for valid multi-cube query', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count', 'Departments.count'],
        dimensions: ['Employees.name', 'Departments.name']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(true)
      expect(result.errors).toHaveLength(0)
    })

    it('should fail validation when one cube in multi-cube query does not exist', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count', 'NonExistentCube.count'],
        dimensions: ['Employees.name']
      }
      
      const result = compiler.validateQuery(query, SINGLE_TENANT_CONTEXT)
      expect(result.isValid).toBe(false)
      expect(result.errors).toContain("Cube 'NonExistentCube' not found (referenced in measure 'NonExistentCube.count')")
    })
  })

  describe('structured issues', () => {
    // The prose errors are joined with ', ' and the per-field hints contain the
    // same separator, so a caller reacting to one specific missing member needs
    // these rather than the string.
    it('names an unknown dimension and where it was referenced', () => {
      const result = compiler.validateQuery(
        { dimensions: ['Employees.name', 'Employees.attr_999'] },
        SINGLE_TENANT_CONTEXT
      )

      expect(result.issues).toEqual([
        expect.objectContaining({ source: 'dimension', member: 'Employees.attr_999' })
      ])
    })

    it('distinguishes a projected member from a filtered one', () => {
      const result = compiler.validateQuery(
        {
          dimensions: ['Employees.attr_999'],
          filters: [{ member: 'Employees.attr_998', operator: 'equals', values: ['x'] }]
        },
        SINGLE_TENANT_CONTEXT
      )

      expect(result.issues.map(i => [i.source, i.member])).toEqual([
        ['dimension', 'Employees.attr_999'],
        ['filter', 'Employees.attr_998']
      ])
    })

    it('reports unknown measures and time dimensions too', () => {
      const result = compiler.validateQuery(
        {
          measures: ['Employees.nope'],
          timeDimensions: [{ dimension: 'Employees.notATime', granularity: 'day' }]
        },
        SINGLE_TENANT_CONTEXT
      )

      expect(result.issues.map(i => i.source).sort()).toEqual(['measure', 'timeDimension'])
    })

    it('reports an unknown cube against the member that referenced it', () => {
      const result = compiler.validateQuery(
        { dimensions: ['Ghost.name'] },
        SINGLE_TENANT_CONTEXT
      )

      expect(result.issues).toEqual([
        expect.objectContaining({ source: 'dimension', member: 'Ghost.name' })
      ])
    })

    it('is empty for a valid query', () => {
      const result = compiler.validateQuery(
        { measures: ['Employees.count'], dimensions: ['Employees.name'] },
        SINGLE_TENANT_CONTEXT
      )

      expect(result.isValid).toBe(true)
      expect(result.issues).toEqual([])
    })
  })
})