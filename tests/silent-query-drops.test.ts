/**
 * Silent query drops — regression tests.
 *
 * Every query in this file PASSED validation in 0.9.6 but silently returned the
 * wrong rows (a filter was dropped, a condition was pushed to the wrong place,
 * or a time dimension changed the grain). Each case must now either return the
 * rows the user asked for, or be rejected by validation with an actionable
 * error — never silently widened or narrowed.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { and, eq, gte, lt, sql } from 'drizzle-orm'
import { createTestDatabaseExecutor, getTestDatabaseType, getTestSchema, skipIfDatabend } from './helpers/test-database'
import { getTestCubes } from './helpers/test-cubes'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { QueryExecutor } from '../src/server/executor'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { validateQueryAgainstCubes } from '../src/server/query-validator'
import { SUPPORTED_FILTER_OPERATORS } from '../src/server/builders/filter-operators'
import { NO_VALUE_FILTER_OPERATORS } from '../src/server/filter-values'
import type { Cube, SemanticQuery, Filter, FilterCondition, FilterOperator } from '../src/server/types'

describe('Silent query drops', () => {
  let executor: QueryExecutor
  let cubes: Map<string, Cube>
  let close: () => void

  beforeAll(async () => {
    const { executor: dbExecutor, close: cleanup } = await createTestDatabaseExecutor()
    executor = new QueryExecutor(dbExecutor)
    close = cleanup
    cubes = await getTestCubes(['Employees', 'Departments', 'Productivity'])
  })

  afterAll(() => {
    close?.()
  })

  const run = (query: SemanticQuery) => executor.execute(cubes, query, testSecurityContexts.org1)
  const dryRun = (query: SemanticQuery) => executor.dryRunSQL(cubes, query, testSecurityContexts.org1)
  const validate = (query: SemanticQuery) => validateQueryAgainstCubes(cubes, query)
  const countOf = async (query: SemanticQuery, measure: string) => {
    const result = await run(query)
    return Number(result.data[0]?.[measure] ?? 0)
  }

  describe('bug 1: inDateRange with a single relative string in values', () => {
    it('resolves values: ["last 90 days"] exactly like dateRange: "last 90 days"', async () => {
      const viaValues: SemanticQuery = {
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: ['last 90 days'] }]
      }
      const viaDateRange: SemanticQuery = {
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: [], dateRange: 'last 90 days' }]
      }

      expect(validate(viaValues).isValid).toBe(true)
      expect(await countOf(viaValues, 'Productivity.recordCount'))
        .toBe(await countOf(viaDateRange, 'Productivity.recordCount'))

      // The filter must actually reach the SQL (it used to be dropped entirely)
      const { sql: generated } = await dryRun(viaValues)
      expect(generated).toMatch(/>=/)
      expect(generated).toMatch(/<=/)
    })

    it('resolves a single absolute date in values to that whole day', async () => {
      const total = await countOf({ measures: ['Productivity.recordCount'] }, 'Productivity.recordCount')
      const oneDay = await countOf({
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: ['2024-01-15'] }]
      }, 'Productivity.recordCount')
      const oneDayViaDateRange = await countOf({
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: [], dateRange: '2024-01-15' }]
      }, 'Productivity.recordCount')

      expect(oneDay).toBeGreaterThan(0)
      expect(oneDay).toBeLessThan(total)
      expect(oneDay).toBe(oneDayViaDateRange)
    })

    it('applies a single relative string when the date cube is pre-aggregated in a CTE', async () => {
      const allTime = await run({
        measures: ['Employees.count', 'Productivity.recordCount'],
        dimensions: ['Employees.name'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: ['2024-01-15'] }]
      })
      const total = allTime.data.reduce((sum, row) => sum + Number(row['Productivity.recordCount'] ?? 0), 0)
      const expected = await countOf({
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: ['2024-01-15'] }]
      }, 'Productivity.recordCount')
      const unfiltered = await countOf({ measures: ['Productivity.recordCount'] }, 'Productivity.recordCount')
      expect(expected).toBeGreaterThan(0)
      expect(expected).toBeLessThan(unfiltered)
      expect(total).toBe(expected)
    })

    it('still accepts values: [] + dateRange', () => {
      expect(validate({
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: [], dateRange: 'last month' }]
      }).isValid).toBe(true)
    })

    it('accepts the "next ..." relative ranges advertised in the AI guidance', () => {
      for (const range of ['next week', 'next month', 'next quarter', 'next year', 'tomorrow']) {
        const result = validate({
          measures: ['Productivity.recordCount'],
          filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: [range] }]
        })
        expect(result.errors, range).toEqual([])
      }
    })

    it('rejects an unparseable relative string in filter values', () => {
      const result = validate({
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: ['last 90 dayz'] }]
      })
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('last 90 dayz')
    })

    it('rejects an unparseable relative string in filter dateRange', () => {
      const result = validate({
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: [], dateRange: 'the other week' }]
      })
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('the other week')
    })

    it('rejects inDateRange with neither values nor dateRange', () => {
      const result = validate({
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: [] }]
      })
      expect(result.isValid).toBe(false)
    })

    it('rejects an unparseable timeDimension dateRange', () => {
      const result = validate({
        measures: ['Productivity.recordCount'],
        timeDimensions: [{ dimension: 'Productivity.date', granularity: 'month', dateRange: 'past quarter-ish' }]
      })
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('past quarter-ish')
    })

    it('rejects an unparseable compareDateRange entry', () => {
      const result = validate({
        measures: ['Productivity.recordCount'],
        timeDimensions: [{
          dimension: 'Productivity.date',
          granularity: 'day',
          compareDateRange: ['this month', 'the month before']
        }]
      })
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('the month before')
    })
  })

  describe('bug 2: timeDimension with dateRange but no granularity is a filter only', () => {
    const range: [string, string] = ['2024-01-01', '2024-03-31']

    it('returns a single total instead of one row per timestamp', async () => {
      const result = await run({
        measures: ['Productivity.recordCount'],
        timeDimensions: [{ dimension: 'Productivity.date', dateRange: range }]
      })
      const filtered = await countOf({
        measures: ['Productivity.recordCount'],
        filters: [{ member: 'Productivity.date', operator: 'inDateRange', values: range }]
      }, 'Productivity.recordCount')

      expect(result.data).toHaveLength(1)
      expect(Number(result.data[0]['Productivity.recordCount'])).toBe(filtered)
      expect(result.data[0]).not.toHaveProperty('Productivity.date')
      expect(result.annotation.timeDimensions).not.toHaveProperty('Productivity.date')
    })

    it('groups only by the requested dimensions', async () => {
      const result = await run({
        measures: ['Employees.count'],
        dimensions: ['Employees.departmentId'],
        timeDimensions: [{ dimension: 'Employees.createdAt', dateRange: ['2000-01-01', '2100-01-01'] }]
      })
      const plain = await run({
        measures: ['Employees.count'],
        dimensions: ['Employees.departmentId']
      })
      expect(result.data.length).toBe(plain.data.length)
      for (const row of result.data) {
        expect(row).not.toHaveProperty('Employees.createdAt')
      }
    })

    it('still groups by the bucket when a granularity is given', async () => {
      const result = await run({
        measures: ['Productivity.recordCount'],
        timeDimensions: [{ dimension: 'Productivity.date', dateRange: range, granularity: 'month' }]
      })
      expect(result.data).toHaveLength(3)
      expect(result.data[0]).toHaveProperty('Productivity.date')
    })

    it('returns one total per period for compareDateRange without granularity', async () => {
      const result = await run({
        measures: ['Productivity.recordCount'],
        timeDimensions: [{
          dimension: 'Productivity.date',
          compareDateRange: [['2024-01-01', '2024-01-31'], ['2024-02-01', '2024-02-29']]
        }]
      })
      expect(result.data).toHaveLength(2)
      expect(result.data.map(r => r.__periodIndex)).toEqual([0, 1])
    })

    it('keeps the raw column for ungrouped queries', async () => {
      const result = await run({
        ungrouped: true,
        dimensions: ['Productivity.id'],
        timeDimensions: [{ dimension: 'Productivity.date', dateRange: ['2024-01-01', '2024-01-01'] }],
        limit: 5
      })
      expect(result.data.length).toBeGreaterThan(0)
      expect(result.data[0]).toHaveProperty('Productivity.date')
    })

    it('rejects a query whose only member is a granularity-less timeDimension', () => {
      const result = validate({
        timeDimensions: [{ dimension: 'Productivity.date', dateRange: range }]
      })
      expect(result.isValid).toBe(false)
    })
  })

  describe('bug 7: a member in dimensions and in a granular timeDimension', () => {
    const range: [string, string] = ['2024-01-01', '2024-03-31']
    const monthly: SemanticQuery = {
      measures: ['Productivity.recordCount'],
      timeDimensions: [{ dimension: 'Productivity.date', dateRange: range, granularity: 'month' }]
    }

    it('returns one row per bucket, as without the repeated dimension', async () => {
      const repeated = await run({ ...monthly, dimensions: ['Productivity.date'] })
      const plain = await run(monthly)

      expect(plain.data).toHaveLength(3)
      expect(repeated.data).toEqual(plain.data)
    })

    it('generates the same SQL as without the repeated dimension', async () => {
      expect(await dryRun({ ...monthly, dimensions: ['Productivity.date'] })).toEqual(await dryRun(monthly))
    })

    describe('with a correlated time dimension', () => {
      // The subquery reads only the CTE join key (employee_id), so the
      // pre-aggregation CTE can group it on every engine.
      const member = 'Productivity.employeeCreatedAt'
      let correlatedCubes: Map<string, Cube>

      beforeAll(async () => {
        const { employees, productivity } = await getTestSchema()
        const base = cubes.get('Productivity')!
        correlatedCubes = new Map(cubes)
        correlatedCubes.set('Productivity', {
          ...base,
          dimensions: {
            ...base.dimensions,
            employeeCreatedAt: {
              name: 'employeeCreatedAt',
              type: 'time',
              sql: sql`(SELECT MIN(${employees.createdAt}) FROM ${employees} WHERE ${employees.id} = ${productivity.employeeId})`,
              correlatesOn: productivity.employeeId
            }
          }
        })
      })

      const runCorrelated = (query: SemanticQuery) =>
        executor.execute(correlatedCubes, query, testSecurityContexts.org1)
      const yearly: SemanticQuery = {
        measures: ['Productivity.recordCount'],
        timeDimensions: [{ dimension: member, granularity: 'year' }],
        order: { [member]: 'asc' }
      }
      const buckets = (rows: Record<string, unknown>[]) => rows.map(row => String(row[member]))

      const expectOneRowPerBucket = async (query: SemanticQuery) => {
        const repeated = await runCorrelated({ ...query, dimensions: [member] })
        const plain = await runCorrelated(query)

        expect(plain.data.length).toBeGreaterThan(0)
        expect(new Set(buckets(plain.data)).size).toBe(plain.data.length)
        expect(repeated.data).toEqual(plain.data)
      }

      // Databend rejects a correlated subquery in GROUP BY, as in
      // attribute-dimensions.test.ts. Through a CTE the outer query groups by
      // the CTE column, so that case runs everywhere.
      it.skipIf(skipIfDatabend())('returns one row per bucket when read directly', async () => {
        await expectOneRowPerBucket(yearly)
      })

      it('returns one row per bucket when read through a pre-aggregation CTE', async () => {
        const query: SemanticQuery = { ...yearly, measures: ['Employees.count', 'Productivity.recordCount'] }
        const { sql: generated } = await executor.dryRunSQL(correlatedCubes, query, testSecurityContexts.org1)
        expect(generated).toMatch(/productivity_agg/i)
        await expectOneRowPerBucket(query)
      })
    })
  })

  describe('bug 3: set/notSet/isEmpty/isNotEmpty take no values', () => {
    const total = () => countOf({ measures: ['Employees.count'] }, 'Employees.count')

    for (const values of [[], undefined] as const) {
      const label = values === undefined ? 'no values' : 'values: []'

      it(`set + notSet partition the rows (${label})`, async () => {
        const filter = (operator: 'set' | 'notSet'): Filter =>
          (values === undefined
            ? { member: 'Employees.salary', operator }
            : { member: 'Employees.salary', operator, values: [...values] }) as Filter
        const set = await countOf({ measures: ['Employees.count'], filters: [filter('set')] }, 'Employees.count')
        const notSet = await countOf({ measures: ['Employees.count'], filters: [filter('notSet')] }, 'Employees.count')
        expect(set + notSet).toBe(await total())
        expect(set).toBeLessThan(await total())
      })

      it(`isEmpty + isNotEmpty partition the rows (${label})`, async () => {
        const filter = (operator: 'isEmpty' | 'isNotEmpty'): Filter =>
          (values === undefined
            ? { member: 'Employees.email', operator }
            : { member: 'Employees.email', operator, values: [...values] }) as Filter
        const empty = await countOf({ measures: ['Employees.count'], filters: [filter('isEmpty')] }, 'Employees.count')
        const notEmpty = await countOf({ measures: ['Employees.count'], filters: [filter('isNotEmpty')] }, 'Employees.count')
        expect(empty + notEmpty).toBe(await total())
        const { sql: generated } = await dryRun({ measures: ['Employees.count'], filters: [filter('isNotEmpty')] })
        expect(generated.toLowerCase()).toContain('is not null')
      })
    }

    it('accepts values on these operators and runs as if there were none', async () => {
      for (const operator of NO_VALUE_FILTER_OPERATORS) {
        const count = (values: unknown[]) => countOf({
          measures: ['Employees.count'],
          filters: [{ member: 'Employees.email', operator, values } as Filter]
        }, 'Employees.count')
        const withoutValues = await count([])
        for (const values of [[null], ['x'], [null, 'x']]) {
          expect(await count(values), `${operator} ${JSON.stringify(values)}`).toBe(withoutValues)
        }
      }
    })
  })

  describe('bug 4: notStartsWith / notEndsWith and unknown operators', () => {
    it('notStartsWith is the complement of startsWith', async () => {
      const total = await countOf({ measures: ['Employees.count'] }, 'Employees.count')
      const starts = await countOf({
        measures: ['Employees.count'],
        filters: [{ member: 'Employees.name', operator: 'startsWith', values: ['a'] }]
      }, 'Employees.count')
      const notStarts = await countOf({
        measures: ['Employees.count'],
        filters: [{ member: 'Employees.name', operator: 'notStartsWith', values: ['a'] }]
      }, 'Employees.count')
      expect(starts).toBeGreaterThan(0)
      expect(starts + notStarts).toBe(total)
    })

    it('notEndsWith is the complement of endsWith', async () => {
      const total = await countOf({ measures: ['Employees.count'] }, 'Employees.count')
      const ends = await countOf({
        measures: ['Employees.count'],
        filters: [{ member: 'Employees.name', operator: 'endsWith', values: ['N'] }]
      }, 'Employees.count')
      const notEnds = await countOf({
        measures: ['Employees.count'],
        filters: [{ member: 'Employees.name', operator: 'notEndsWith', values: ['N'] }]
      }, 'Employees.count')
      expect(ends).toBeGreaterThan(0)
      expect(ends + notEnds).toBe(total)
    })

    it('rejects an unknown operator and lists the valid ones', () => {
      const result = validate({
        measures: ['Employees.count'],
        filters: [{ member: 'Employees.createdAt', operator: 'notInDateRange', values: ['last week'] } as unknown as Filter]
      })
      expect(result.isValid).toBe(false)
      const message = result.errors.join(' ')
      expect(message).toContain('notInDateRange')
      expect(message).toContain('inDateRange')
      expect(message).toContain('notStartsWith')
    })

    it('rejects an unknown operator nested inside a logical group', () => {
      const result = validate({
        measures: ['Employees.count'],
        filters: [{ or: [
          { member: 'Employees.name', operator: 'equals', values: ['x'] },
          { member: 'Employees.name', operator: 'fuzzyMatch', values: ['y'] } as unknown as Filter
        ] }]
      })
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('fuzzyMatch')
    })
  })

  describe('bug 5: cross-cube OR groups with a pre-aggregated (CTE) cube', () => {
    it('returns exactly the rows the OR describes', async () => {
      // Amanda White is in department 5 (and writes no code), so the two OR
      // branches are disjoint: all of Amanda's rows, plus department-1 rows with
      // linesOfCode >= threshold.
      //
      // Derive the threshold from the fixture. The highest
      // per-employee max in department 1 guarantees one employee qualifies while
      // the rest (with lower maxima) are excluded.
      const maxima = await run({
        measures: ['Productivity.maxLinesOfCode'],
        dimensions: ['Employees.name'],
        filters: [{ member: 'Employees.departmentId', operator: 'equals', values: [1] }]
      })
      const threshold = Math.max(...maxima.data.map(r => Number(r['Productivity.maxLinesOfCode'] ?? 0)))
      expect(threshold).toBeGreaterThan(0)

      const mixed = await run({
        measures: ['Employees.count', 'Productivity.recordCount'],
        dimensions: ['Employees.name'],
        filters: [{
          or: [
            { member: 'Employees.name', operator: 'equals', values: ['Amanda White'] },
            {
              and: [
                { member: 'Employees.departmentId', operator: 'equals', values: [1] },
                { member: 'Productivity.linesOfCode', operator: 'gte', values: [threshold] }
              ]
            }
          ]
        }],
        order: { 'Employees.name': 'asc' }
      })

      // Branch 1: every productivity row for Amanda (no linesOfCode restriction)
      const branch1 = await run({
        measures: ['Employees.count', 'Productivity.recordCount'],
        dimensions: ['Employees.name'],
        filters: [{ member: 'Employees.name', operator: 'equals', values: ['Amanda White'] }]
      })
      // Branch 2: department 1 employees, only their rows with linesOfCode >= threshold
      const branch2 = await run({
        measures: ['Employees.count', 'Productivity.recordCount'],
        dimensions: ['Employees.name'],
        filters: [
          { member: 'Employees.departmentId', operator: 'equals', values: [1] },
          { member: 'Productivity.linesOfCode', operator: 'gte', values: [threshold] }
        ]
      })
      // Sanity: some department-1 employees have no qualifying rows and must be excluded
      expect(branch2.data.length).toBeLessThan(maxima.data.length)
      expect(branch2.data.every(r => Number(r['Productivity.recordCount']) > 0)).toBe(true)

      const normalise = (rows: Record<string, unknown>[]) => rows
        .map(r => ({
          name: String(r['Employees.name']),
          employees: Number(r['Employees.count']),
          records: Number(r['Productivity.recordCount'] ?? 0)
        }))
        .sort((a, b) => a.name.localeCompare(b.name))

      const expected = normalise([...branch1.data, ...branch2.data])
      expect(expected.length).toBeGreaterThan(1) // both branches contribute
      expect(expected.find(r => r.name === 'Amanda White')?.records).toBeGreaterThan(0)
      expect(normalise(mixed.data)).toEqual(expected)
      // No row may appear that satisfies neither branch
      expect(mixed.data.map(r => r['Employees.name']).sort()).toEqual(expected.map(r => r.name))
    })

    it('links an OR branch through an intermediate cube (Departments → Employees → Productivity)', async () => {
      const recordsByDepartment = (rows: Record<string, unknown>[]) => rows
        .map(r => ({ department: String(r['Departments.name']), records: Number(r['Productivity.recordCount'] ?? 0) }))
        .filter(r => r.records > 0)
        .sort((a, b) => a.department.localeCompare(b.department))

      const mixed = await run({
        measures: ['Employees.count', 'Productivity.recordCount'],
        dimensions: ['Departments.name'],
        filters: [{
          or: [
            { member: 'Departments.name', operator: 'equals', values: ['Engineering'] },
            { member: 'Productivity.linesOfCode', operator: 'gte', values: [50] }
          ]
        }]
      })
      const engineering = await run({
        measures: ['Productivity.recordCount'],
        dimensions: ['Departments.name'],
        filters: [{ member: 'Departments.name', operator: 'equals', values: ['Engineering'] }]
      })
      const others = await run({
        measures: ['Productivity.recordCount'],
        dimensions: ['Departments.name'],
        filters: [
          { member: 'Departments.name', operator: 'notEquals', values: ['Engineering'] },
          { member: 'Productivity.linesOfCode', operator: 'gte', values: [50] }
        ]
      })

      const expected = recordsByDepartment([...engineering.data, ...others.data])
      expect(expected.length).toBeGreaterThan(1)
      expect(recordsByDepartment(mixed.data)).toEqual(expected)
      expect(mixed.data.map(r => String(r['Departments.name'])).sort()).toEqual(expected.map(r => r.department))
    })

    it('rejects an OR group that mixes measure and dimension filters', () => {
      const result = validate({
        measures: ['Employees.count'],
        dimensions: ['Employees.name'],
        filters: [{
          or: [
            { member: 'Employees.name', operator: 'equals', values: ['Alex Chen'] },
            { member: 'Employees.count', operator: 'gt', values: [5] }
          ]
        }]
      })
      expect(result.isValid).toBe(false)
    })
  })

  describe('bug 6: ungrouped queries only check the join path actually used', () => {
    it('allows a belongsTo path even when the target declares hasMany back', async () => {
      // Productivity is primary (most dimensions); Productivity → Employees is belongsTo.
      // Employees also declares hasMany → Productivity, which must not matter.
      const query: SemanticQuery = {
        ungrouped: true,
        dimensions: ['Productivity.date', 'Productivity.linesOfCode', 'Employees.name'],
        limit: 5
      }
      expect(validate(query).errors).toEqual([])
      const result = await run(query)
      expect(result.data).toHaveLength(5)
      expect(result.data[0]).toHaveProperty('Employees.name')
    })

    it('still rejects a hasMany path from the primary cube', () => {
      // Employees is primary (most dimensions); Employees → Productivity is hasMany.
      const result = validate({
        ungrouped: true,
        dimensions: ['Employees.name', 'Employees.email', 'Productivity.date'],
        limit: 5
      })
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('hasMany')
    })
  })

  describe('bug 8: ungrouped queries with a query filter on a measure', () => {
    // A measure filter belongs in HAVING, and ungrouped queries have no HAVING.
    // The filter used to be skipped, returning every row.
    const measureFilter: Filter = {
      member: 'Productivity.totalLinesOfCode', operator: 'gt', values: ['100']
    }
    const ungroupedWith = (filters: Filter[]): SemanticQuery => ({
      ungrouped: true,
      dimensions: ['Productivity.date'],
      measures: ['Productivity.totalLinesOfCode'],
      filters
    })

    it('rejects a top-level measure filter instead of returning unfiltered rows', async () => {
      const query = ungroupedWith([measureFilter])
      const result = validate(query)
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('Productivity.totalLinesOfCode')
      await expect(run(query)).rejects.toThrow('Productivity.totalLinesOfCode')
    })

    it('rejects a measure filter nested in a logical group', () => {
      const result = validate(ungroupedWith([{
        and: [
          { member: 'Productivity.linesOfCode', operator: 'gt', values: ['50'] },
          { or: [measureFilter] }
        ]
      }]))
      expect(result.isValid).toBe(false)
      expect(result.errors.join(' ')).toContain('Productivity.totalLinesOfCode')
    })

    it('rejects a filter on a measure that is not selected', () => {
      const result = validate({
        ungrouped: true,
        dimensions: ['Productivity.date'],
        filters: [measureFilter]
      })
      expect(result.isValid).toBe(false)
    })

    it('still allows dimension filters', () => {
      expect(validate(ungroupedWith([
        { member: 'Productivity.linesOfCode', operator: 'gt', values: ['100'] }
      ])).errors).toEqual([])
    })
  })

  const valueOperators: Array<[string, FilterOperator[]]> = [
    ['Employees.name', [
      'equals', 'notEquals', 'in', 'notIn',
      'contains', 'notContains', 'startsWith', 'notStartsWith', 'endsWith', 'notEndsWith',
      'like', 'notLike', 'ilike', 'regex', 'notRegex'
    ]],
    ['Employees.salary', ['gt', 'gte', 'lt', 'lte', 'between', 'notBetween']],
    ['Employees.createdAt', ['beforeDate', 'afterDate']],
    ['Employees.tags', ['arrayContains', 'arrayOverlaps', 'arrayContained']]
  ]
  const valueFilters = (values: unknown): FilterCondition[] => valueOperators.flatMap(([member, operators]) =>
    operators.map(operator => ({ member, operator, values }) as FilterCondition))
  const employeeCount = (filters: Filter[]): SemanticQuery => ({ measures: ['Employees.count'], filters })
  const rejection = (filter: Filter) => {
    const result = validate(employeeCount([filter]))
    return { isValid: result.isValid, message: result.errors.join(' ') }
  }

  describe('bug 9: a filter that needs values and has none', () => {
    it('covers every operator that takes values', () => {
      const covered = [...valueOperators.flatMap(([, operators]) => operators), ...NO_VALUE_FILTER_OPERATORS, 'inDateRange']
      expect(covered.sort()).toEqual([...SUPPORTED_FILTER_OPERATORS].sort())
    })

    it('rejects every value operator given an empty or missing values list, but an empty equals list', () => {
      const empty = valueFilters([]).filter(filter => filter.operator !== 'equals')
      for (const filter of [...empty, ...valueFilters(undefined)]) {
        const label = JSON.stringify(filter)
        const { isValid, message } = rejection(filter)
        expect(isValid, label).toBe(false)
        expect(message, label).toContain(filter.member)
        expect(message, label).toContain(`'${filter.operator}'`)
      }
    })

    it('refuses to run the query instead of returning unfiltered rows', async () => {
      await expect(run(employeeCount([{ member: 'Employees.name', operator: 'in', values: [] }])))
        .rejects.toThrow('Employees.name')
    })

    it('rejects a measure filter with no values', () => {
      expect(rejection({ member: 'Employees.count', operator: 'gt', values: [] }).isValid).toBe(false)
    })

    it('rejects a filter with no values nested in a logical group', () => {
      const { isValid, message } = rejection({ or: [
        { member: 'Employees.name', operator: 'equals', values: ['Alex Chen'] },
        { and: [{ member: 'Employees.email', operator: 'notIn', values: [] }] }
      ] })
      expect(isValid).toBe(false)
      expect(message).toContain('Employees.email')
    })

    it('refuses a filter with no values on a cube joined only for that filter', async () => {
      const allCubes = await getTestCubes()
      await expect(executor.execute(allCubes, {
        measures: ['Productivity.totalLinesOfCode'],
        filters: [{ member: 'EmployeeTeams.role', operator: 'in', values: [] }]
      }, testSecurityContexts.org1)).rejects.toThrow('EmployeeTeams.role')
    })
  })

  describe('bug 10: values the SQL layer does not compare against', () => {
    const discarded: Array<[string, unknown]> = [
      ['null', null], ['undefined', undefined], ['an empty string', ''], ['a null byte', 'a\x00b']
    ]

    for (const [label, value] of discarded) {
      it(`rejects ${label} as the only value`, () => {
        for (const filter of valueFilters([value])) {
          const { isValid, message } = rejection(filter)
          expect(isValid, filter.operator).toBe(false)
          expect(message, filter.operator).toContain(filter.member)
        }
      })
    }

    it('rejects a list that mixes such a value with usable ones', () => {
      const mixed: Filter[] = [
        { member: 'Employees.name', operator: 'equals', values: ['Alex Chen', ''] },
        { member: 'Employees.name', operator: 'notIn', values: ['Alex Chen', null] },
        { member: 'Employees.salary', operator: 'between', values: ['', 80000] }
      ]
      for (const filter of mixed) {
        expect(rejection(filter).isValid, JSON.stringify(filter)).toBe(false)
      }
    })

    it('rejects a value that is not a string, a number, a boolean or a date', () => {
      for (const value of [{}, ['Alex', 'Chen']]) {
        for (const filter of valueFilters([value])) {
          expect(rejection(filter).isValid, `${filter.operator} ${JSON.stringify(value)}`).toBe(false)
        }
      }
    })

    it('rejects a values list with a hole in it', () => {
      const values: unknown[] = [50000]
      values.length = 2
      expect(rejection({ member: 'Employees.salary', operator: 'between', values } as Filter).isValid).toBe(false)
    })

    it('keeps accepting zero, false and strings that only look empty', () => {
      expect(rejection({ member: 'Employees.salary', operator: 'gt', values: [0] }).isValid).toBe(true)
      expect(rejection({ member: 'Employees.isActive', operator: 'equals', values: [false] }).isValid).toBe(true)
      expect(rejection({ member: 'Employees.name', operator: 'in', values: [' ', '0'] }).isValid).toBe(true)
    })

    it('names the operators that test for missing and empty values', () => {
      const { message } = rejection({ member: 'Employees.email', operator: 'equals', values: [null] })
      expect(message).toContain('notSet')
      expect(message).toContain('isEmpty')
    })
  })

  describe('bug 11: operators that read a fixed number of values', () => {
    it('rejects between and notBetween without exactly two values', () => {
      for (const operator of ['between', 'notBetween'] as const) {
        for (const values of [[50000], [50000, 80000, 100000]]) {
          const { isValid, message } = rejection({ member: 'Employees.salary', operator, values })
          expect(isValid, `${operator} ${values.length}`).toBe(false)
          expect(message, `${operator} ${values.length}`).toContain('Employees.salary')
        }
      }
    })

    it('rejects a comparison given more than one value', () => {
      for (const operator of ['gt', 'gte', 'lt', 'lte'] as const) {
        const { isValid, message } = rejection({ member: 'Employees.salary', operator, values: [1, 1000000] })
        expect(isValid, operator).toBe(false)
        expect(message, operator).toContain(`'${operator}'`)
      }
    })

    it('rejects beforeDate and afterDate given more than one date', () => {
      for (const operator of ['beforeDate', 'afterDate'] as const) {
        const { isValid } = rejection({ member: 'Employees.createdAt', operator, values: ['2020-01-01', '2030-01-01'] })
        expect(isValid, operator).toBe(false)
      }
    })

    it('rejects a dateRange on an operator other than inDateRange', () => {
      const { isValid, message } = rejection(
        { member: 'Employees.salary', operator: 'gt', values: [], dateRange: 'last 7 days' }
      )
      expect(isValid).toBe(false)
      expect(message).toContain("dateRange can only be used with 'inDateRange' operator")
    })

    it('reads a null dateRange on another operator as not given', async () => {
      const withNull: Filter = JSON.parse('{"member":"Employees.salary","operator":"gt","values":[0],"dateRange":null}')
      const without: Filter = { member: 'Employees.salary', operator: 'gt', values: [0] }
      expect(rejection(withNull).isValid).toBe(true)
      expect(await countOf(employeeCount([withNull]), 'Employees.count'))
        .toBe(await countOf(employeeCount([without]), 'Employees.count'))
    })

    it('keeps accepting inDateRange with empty values and its range in dateRange', async () => {
      const count = (filter: Filter) =>
        countOf({ measures: ['Productivity.recordCount'], filters: [filter] }, 'Productivity.recordCount')
      const range = ['2024-01-01', '2024-01-31']
      const viaValues = await count({ member: 'Productivity.date', operator: 'inDateRange', values: range })
      expect(viaValues).toBeGreaterThan(0)
      expect(await count({ member: 'Productivity.date', operator: 'inDateRange', values: [], dateRange: range }))
        .toBe(viaValues)
    })
  })

  describe('bug 12: array operators on an engine other than PostgreSQL', () => {
    const arrayFilters = (['arrayContains', 'arrayOverlaps', 'arrayContained'] as const)
      .map((operator): FilterCondition => ({ member: 'Employees.tags', operator, values: ['senior'] }))

    it.skipIf(getTestDatabaseType() === 'postgres')('refuses to run the query instead of ignoring the filter', async () => {
      for (const filter of arrayFilters) {
        await expect(run(employeeCount([filter]))).rejects.toThrow(`Query validation failed: Filter operator '${filter.operator}'`)
      }
    })

    it('rejects them at validation when told the engine, except on PostgreSQL', () => {
      for (const filter of arrayFilters) {
        const query = employeeCount([{ or: [filter] }])
        expect(validateQueryAgainstCubes(cubes, query, 'mysql').errors.join(' ')).toContain(filter.operator)
        expect(validateQueryAgainstCubes(cubes, query, 'postgres').isValid).toBe(true)
      }
    })

    it.skipIf(getTestDatabaseType() !== 'sqlite')('rejects them in validateQuery when the engine is detected from the connection', async () => {
      const { executor: database, close: closeDatabase } = await createTestDatabaseExecutor()
      const compiler = new SemanticLayerCompiler({ drizzle: database.db, schema: database.schema })
      for (const cube of cubes.values()) compiler.registerCube(cube)
      const result = compiler.validateQuery(employeeCount([arrayFilters[0]]), testSecurityContexts.org1)
      closeDatabase()
      expect(result.errors.join(' ')).toContain("'arrayContains' is supported only on PostgreSQL")
    })
  })

  describe('bug 13: a filter that is a group and something else at once', () => {
    const containsA: Filter = { member: 'Employees.name', operator: 'contains', values: ['a'] }
    const nobody: Filter = { member: 'Employees.name', operator: 'equals', values: ['nobody-at-all'] }

    it('rejects a group with both an and list and an or list', async () => {
      const group = { and: [containsA], or: [nobody] }
      const { isValid, message } = rejection(group)
      expect(isValid).toBe(false)
      expect(message).toContain("'and'")
      expect(message).toContain("'or'")
      await expect(run(employeeCount([group]))).rejects.toThrow("'or'")
    })

    it('rejects a group that also carries a condition', () => {
      const { isValid, message } = rejection({ ...nobody, and: [containsA] } as Filter)
      expect(isValid).toBe(false)
      expect(message).toContain("'member'")
    })

    it('rejects a condition that carries an empty and key', () => {
      const { isValid, message } = rejection(
        { and: null, member: 'Employees.name', operator: 'equals', values: ['Alex Chen'] } as unknown as Filter
      )
      expect(isValid).toBe(false)
      expect(message).toContain("'and'")
    })

    it('rejects a group that is not a list of filters', () => {
      for (const group of [{ and: {} }, { or: 'Employees.name' }, { and: undefined }, { or: [{ and: {} }] }]) {
        expect(rejection(group as unknown as Filter).isValid, JSON.stringify(group)).toBe(false)
      }
    })

    it('rejects a group that is not a list in an ungrouped query', () => {
      const result = validate({
        dimensions: ['Employees.name'],
        ungrouped: true,
        filters: [{ and: {} } as unknown as Filter]
      })
      expect(result.errors.join(' ')).toContain("'and' must be a list of filters")
    })

    it('rejects a group that is not a list in an ungrouped query on two cubes', () => {
      const result = validate({
        dimensions: ['Employees.name', 'Departments.name'],
        ungrouped: true,
        filters: [{ and: {} } as unknown as Filter]
      })
      expect(result.errors.join(' ')).toContain("'and' must be a list of filters")
    })
  })

  describe('bug 16: a date operator on a member that is not a time', () => {
    it('rejects inDateRange, beforeDate and afterDate on a string dimension', () => {
      const filters: Filter[] = [
        { member: 'Employees.name', operator: 'inDateRange', values: ['2024-01-01', '2024-12-31'] },
        { member: 'Employees.name', operator: 'inDateRange', values: [], dateRange: 'last 30 days' },
        { member: 'Employees.name', operator: 'beforeDate', values: ['2024-01-01'] },
        { member: 'Employees.name', operator: 'afterDate', values: ['2024-01-01'] }
      ]
      for (const filter of filters) {
        const { isValid, message } = rejection(filter)
        expect(isValid, JSON.stringify(filter)).toBe(false)
        expect(message).toContain('Employees.name')
        expect(message).toContain('time dimension')
      }
    })

    it('keeps accepting them on a time dimension', () => {
      for (const operator of ['beforeDate', 'afterDate'] as const) {
        expect(rejection({ member: 'Employees.createdAt', operator, values: ['2024-01-01'] }).isValid).toBe(true)
      }
      expect(rejection({ member: 'Employees.createdAt', operator: 'inDateRange', values: [], dateRange: 'last 30 days' }).isValid).toBe(true)
    })
  })

  describe('bug 17: filters on funnel, flow and retention steps', () => {
    type Mode = [string, (filter: Filter | Filter[]) => SemanticQuery]
    const modesOn = (events: { bindingKey: string, timeDimension: string }, eventDimension: string): Mode[] => {
      const retention = {
        ...events,
        dateRange: { start: '2023-01-01', end: '2025-12-31' },
        granularity: 'month' as const,
        periods: 1,
        retentionType: 'classic' as const
      }
      return [
        ['funnel step', filter => ({ funnel: { ...events, steps: [{ name: 'Any' }, { name: 'Busy', filter }] } })],
        ['flow starting step', filter => ({
          flow: { ...events, eventDimension, startingStep: { name: 'Start', filter }, stepsBefore: 0, stepsAfter: 1 }
        })],
        ['retention cohort filters', filter => ({ retention: { ...retention, cohortFilters: filter } })],
        ['retention activity filters', filter => ({ retention: { ...retention, activityFilters: filter } })]
      ]
    }
    const modes = modesOn(
      { bindingKey: 'Productivity.employeeId', timeDimension: 'Productivity.date' },
      'Productivity.happinessLevel'
    )
    const busy: Filter = { member: 'Productivity.linesOfCode', operator: 'gt', values: [100] }
    const uiGroup = (filters: unknown) => ({ type: 'and', filters }) as unknown as Filter

    it('accepts a finished filter alone, in a list and in a group of either format', () => {
      for (const [mode, query] of modes) {
        for (const filter of [busy, [busy, busy], { or: [busy] }, uiGroup([busy])]) {
          expect(validate(query(filter)).errors, `${mode} ${JSON.stringify(filter)}`).toEqual([])
        }
      }
    })

    it('rejects what a query filter is rejected for, at any depth', () => {
      const refused: Array<[unknown, string]> = [
        [{ member: 'Productivity.linesOfCode', operator: 'in', values: [] }, "'in'"],
        [{ member: 'Productivity.linesOfCode', operator: 'gt' }, "'gt'"],
        [{ member: 'Productivity.linesOfCode', operator: 'between', values: [5] }, "'between'"],
        [{ member: 'Productivity.linesOfCode', operator: 'fuzzy', values: [1] }, 'fuzzy'],
        [{ and: [busy], or: [busy] }, "'or'"],
        [{ and: {} }, "'and' must be a list of filters"],
        [uiGroup({}), "'and' must be a list of filters"],
        [{ member: 'Productivity.nope', operator: 'gt', values: [1] }, 'nope'],
        [{ member: 'Nope.linesOfCode', operator: 'gt', values: [1] }, 'Nope'],
        [{ member: 'Productivity.linesOfCode', operator: 'beforeDate', values: ['2024-01-01'] }, 'time dimension']
      ]
      for (const [mode, query] of modes) {
        for (const [filter, text] of refused) {
          for (const placed of [filter, [busy, filter], { and: [filter] }, uiGroup([filter])]) {
            const label = `${mode} ${JSON.stringify(placed)}`
            const result = validate(query(placed as Filter))
            expect(result.isValid, label).toBe(false)
            expect(result.errors.join(' '), label).toContain(text)
          }
        }
      }
    })

    it('rejects a filter on a measure, at any depth', () => {
      const onMeasure: Filter = { member: 'Productivity.recordCount', operator: 'gt', values: [1] }
      for (const [mode, query] of modes) {
        for (const placed of [onMeasure, { and: [onMeasure] }, uiGroup([busy, onMeasure])]) {
          const label = `${mode} ${JSON.stringify(placed)}`
          const result = validate(query(placed))
          expect(result.isValid, label).toBe(false)
          expect(result.errors.join(' '), label).toContain("'Productivity.recordCount' is a measure")
        }
      }
    })

    it('rejects a flow or retention filter on a cube the query does not read', () => {
      const onEmployees: Filter = { member: 'Employees.name', operator: 'equals', values: ['Alex Chen'] }
      const [funnel, ...singleCube] = modes
      for (const [mode, query] of singleCube) {
        for (const placed of [onEmployees, { or: [busy, onEmployees] }, uiGroup([onEmployees])]) {
          const label = `${mode} ${JSON.stringify(placed)}`
          const errors = validate(query(placed)).errors.join(' ')
          expect(errors, label).toContain('Employees.name')
          expect(errors, label).toContain("'Productivity'")
        }
      }
      expect(validate(funnel[1](onEmployees)).errors).toEqual([])
    })

    it('rejects the array operators when told an engine other than PostgreSQL', () => {
      const tagged: Filter = { member: 'Employees.tags', operator: 'arrayContains', values: ['senior'] }
      const onEmployees = modesOn({ bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt' }, 'Employees.name')
      for (const [mode, query] of onEmployees) {
        expect(validateQueryAgainstCubes(cubes, query(uiGroup([tagged])), 'mysql').errors.join(' '), mode).toContain('arrayContains')
        expect(validateQueryAgainstCubes(cubes, query(tagged), 'postgres').isValid, mode).toBe(true)
      }
    })

    it('refuses to run a funnel instead of counting the step unfiltered', async () => {
      const [, funnel] = modes[0]
      await expect(run(funnel({ member: 'Productivity.linesOfCode', operator: 'in', values: [] })))
        .rejects.toThrow('Productivity.linesOfCode')
    })

    it('counts no one at a funnel step whose equals list is empty', async () => {
      const [, funnel] = modes[0]
      const { data } = await run(funnel({ member: 'Productivity.linesOfCode', operator: 'equals', values: [] }))
      expect(Number(data[0].count)).toBeGreaterThan(0)
      expect(Number(data[1].count)).toBe(0)
    })
  })

  describe('bug 23: query keys that nothing reads', () => {
    const nobody: Filter = { member: 'Employees.name', operator: 'equals', values: ['nobody-at-all'] }
    const loose = (query: object) => query as unknown as SemanticQuery
    const refusedFor = async (query: SemanticQuery, named: string) => {
      const result = validate(query)
      expect(result.isValid, JSON.stringify(query)).toBe(false)
      expect(result.errors.join(' '), JSON.stringify(query)).toContain(named)
      expect(result.reasons, JSON.stringify(query)).toEqual([{ code: 'server.validation.query.unknownQueryKey', members: [] }])
      await expect(run(query), JSON.stringify(query)).rejects.toThrow(named)
    }
    const count: SemanticQuery = { measures: ['Employees.count'] }
    const daily: SemanticQuery = { measures: ['Employees.count'], timeDimensions: [{ dimension: 'Employees.createdAt', granularity: 'day' }] }
    const warning = (code: string, message: string) => ({ code, severity: 'warning', message })
    /** A flow lists its nodes and links in no set order; DuckDB returns them in a different order each run. */
    const inAnyOrder = (rows: Record<string, unknown>[]) => rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
      [key, Array.isArray(value) ? value.map(item => JSON.stringify(item)).sort() : value])))
    /** Accepted, and where the engine runs the query, the same rows as without the extra keys, and these warnings. */
    const ranAsWithout = async (query: SemanticQuery, extra: object, warnings: unknown[] | undefined, runsHere = true) => {
      const label = JSON.stringify(extra)
      expect(validate(loose({ ...query, ...extra })).errors, label).toEqual([])
      if (!runsHere) return
      const result = await run(loose({ ...query, ...extra }))
      expect(inAnyOrder(result.data), label).toEqual(inAnyOrder((await run(query)).data))
      expect(result.warnings, label).toEqual(warnings)
    }

    it('refuses a key that neither Drizzle Cube nor Cube.js defines instead of ignoring it', async () => {
      // A misspelt `filter` ran unfiltered and counted every employee.
      await refusedFor(loose({ ...count, filter: [nobody] }), "'filter'")
      await refusedFor(loose({ ...count, foo: 1 }), "'foo'")
      // Cube.js refuses subquery joins in a query it is sent
      await refusedFor(loose({ ...count, subqueryJoins: [] }), "'subqueryJoins'")
    })

    it('still applies the filters under their own key', async () => {
      expect(await countOf(employeeCount([nobody]), 'Employees.count')).toBe(0)
    })

    it('accepts every key of a Cube.js query it applies, with no warning', async () => {
      for (const extra of [
        { timezone: 'UTC' }, { timezone: 'Etc/UTC' }, { timezone: 'GMT' }, { timezone: '' }, { timezone: null },
        { renewQuery: true }, { renewQuery: false }, { cache: 'stale-if-slow' }, { cacheMode: 'stale-while-revalidate' },
        { cache: 'must-revalidate' }, { cacheMode: 'no-cache' }, { responseFormat: 'default' },
        { joinHints: [] }, { maskedMembers: [] }, { subQueryFilters: [] }, { segments: [] }, { ungrouped: false }, { total: false }
      ]) {
        await ranAsWithout(daily, extra, undefined)
      }
    })

    it('warns that a time zone other than UTC is not applied, and groups the dates in UTC', async () => {
      await ranAsWithout(daily, { timezone: 'America/New_York' }, [warning('UNSUPPORTED_TIME_ZONE',
        'Time zone "America/New_York" is not supported, so dates are grouped and compared in UTC.')])
      await ranAsWithout(daily, { timezone: 'Not/AZone' }, [warning('INVALID_TIME_ZONE',
        'Time zone "Not/AZone" is not a valid IANA time zone name, such as \'UTC\' or \'Europe/London\', so dates are grouped and compared in UTC.')])
    })

    it('warns that a response format other than the default is not applied, and returns one object per row', async () => {
      for (const format of ['compact', 'columnar']) {
        await ranAsWithout(count, { responseFormat: format }, [warning('UNSUPPORTED_RESPONSE_FORMAT',
          `Response format "${format}" is not supported, so rows are returned in the default format, one object per row.`)])
      }
    })

    it('warns that a cache mode Cube.js does not define is not applied', async () => {
      await ranAsWithout(count, { cache: 'sometimes' }, [warning('UNSUPPORTED_CACHE_MODE',
        'Cache mode "sometimes" is not one of stale-if-slow, stale-while-revalidate, must-revalidate or no-cache, so a cached result can be returned.')])
    })

    it('warns that join hints, masked members and subquery filters are not applied', async () => {
      await ranAsWithout(count, {
        joinHints: [['Employees', 'Departments']],
        maskedMembers: [{ member: 'Employees.name' }],
        subQueryFilters: [{ dimension: 'Employees.name', filter: {} }]
      }, ['joinHints', 'maskedMembers', 'subQueryFilters'].map(key =>
        warning('UNSUPPORTED_QUERY_KEY', `Query key '${key}' is not supported, so it does not change the result.`)))
    })

    it('leaves a limit to the SQL builder, which refuses a negative one, as before', async () => {
      const names = { measures: ['Employees.count'], dimensions: ['Employees.name'] }
      expect(validate({ ...names, limit: -1 }).errors).toEqual([])
      await expect(run({ ...names, limit: -1 })).rejects.toThrow('Limit must be non-negative')
    })

    it('still applies a whole-number limit and offset', async () => {
      const names: SemanticQuery = { measures: ['Employees.count'], dimensions: ['Employees.name'], order: { 'Employees.name': 'asc' } }
      const all = (await run(names)).data
      expect((await run({ ...names, limit: 2 })).data).toEqual(all.slice(0, 2))
      expect((await run({ ...names, limit: 2, offset: 1 })).data).toEqual(all.slice(1, 3))
    })

    const events = { bindingKey: 'Productivity.employeeId', timeDimension: 'Productivity.date' }
    const busy: Filter = { member: 'Productivity.linesOfCode', operator: 'gt', values: [100] }
    const funnel: SemanticQuery = { funnel: { ...events, steps: [{ name: 'Any' }, { name: 'Busy', filter: busy }] } }
    const engine = getTestDatabaseType()
    // Flow does not run on SQLite, and retention not on SQLite or MySQL
    const analyses: Array<[string, SemanticQuery, boolean]> = [
      ['funnel', funnel, true],
      ['flow', { flow: { ...events, eventDimension: 'Productivity.happinessLevel',
        startingStep: { name: 'Start', filter: busy }, stepsBefore: 0, stepsAfter: 1 } }, engine !== 'sqlite'],
      ['retention', { retention: { ...events, dateRange: { start: '2023-01-01', end: '2025-12-31' },
        granularity: 'month', periods: 1, retentionType: 'classic' } }, engine !== 'sqlite' && engine !== 'mysql']
    ]
    const ignored: Array<[string, Record<string, unknown>]> = [
      ['measures', { measures: ['Productivity.recordCount'] }],
      ['dimensions', { dimensions: ['Employees.name'] }],
      ['segments', { segments: ['Productivity.busy'] }],
      ['order', { order: { 'Nope.member': 'asc' } }],
      ['limit', { limit: 1 }],
      ['offset', { offset: 1 }],
      ['total', { total: true }],
      ['timeDimensions', { timeDimensions: [{ dimension: 'Productivity.date', granularity: 'month' }] }],
      ['fillMissingDatesValue', { fillMissingDatesValue: 0 }]
    ]

    it('warns that a funnel, flow or retention does not apply a top-level key, and runs the analysis alone', async () => {
      const allIgnored = Object.assign({}, ...ignored.map(([, extra]) => extra))
      for (const [mode, analysis, runsHere] of analyses) {
        await ranAsWithout(analysis, allIgnored, ignored.map(([key]) => warning('IGNORED_IN_ANALYSIS',
          `A ${mode} query does not apply top-level '${key}', so it does not change the result.`)), runsHere)
      }
      // A limit of 1 still returns both steps of the funnel, and says that it does.
      const limited = await run(loose({ ...funnel, limit: 1 }))
      expect(limited.data.map(row => row.step)).toEqual(['Any', 'Busy'])
      expect(limited.warnings?.map(each => each.message)).toEqual(["A funnel query does not apply top-level 'limit', so it does not change the result."])
    })

    it('gives a dated time dimension beside an analysis one error, not two', () => {
      const dated = loose({ ...funnel, timeDimensions: [{ dimension: 'Productivity.date', dateRange: ['2024-01-01', '2024-12-31'] }] })
      expect(validate(dated).errors).toHaveLength(1)
      expect(validate(dated).errors.join(' ')).not.toContain("'timeDimensions'")
    })

    it('still runs an analysis beside empty keys that ask for nothing', async () => {
      const empty = { measures: [], dimensions: [], segments: [], order: {}, total: false,
        timeDimensions: [{ dimension: 'Productivity.date' }], ungrouped: false, fillMissingDatesValue: null }
      for (const [, analysis, runsHere] of analyses) {
        await ranAsWithout(analysis, empty, undefined, runsHere)
      }
      expect((await run(funnel)).data.map(row => row.step)).toEqual(['Any', 'Busy'])
    })
  })

  describe('bug 19: a filter on a third cube in a query that merges two fact cubes', () => {
    const merged: SemanticQuery = {
      measures: ['Productivity.recordCount', 'TimeEntries.totalHours'],
      dimensions: ['Employees.name']
    }
    const inEngineering: Filter = { member: 'Departments.name', operator: 'equals', values: ['Engineering'] }
    const nobody: Filter = { member: 'Employees.name', operator: 'equals', values: ['nobody-at-all'] }
    const org1 = testSecurityContexts.org1
    let allCubes: Map<string, Cube>

    beforeAll(async () => {
      allCubes = await getTestCubes()
    })

    it('rejects the filter by name, at the top level and inside a group', () => {
      for (const filters of [[inEngineering], [{ or: [nobody, { and: [inEngineering] }] }]]) {
        const result = validateQueryAgainstCubes(allCubes, { ...merged, filters })
        expect(result.isValid, JSON.stringify(filters)).toBe(false)
        expect(result.errors.join(' ')).toContain('Departments.name')
      }
    })

    it('refuses to run the query instead of returning every employee', async () => {
      await expect(executor.execute(allCubes, { ...merged, filters: [inEngineering] }, org1))
        .rejects.toThrow('Departments.name')
    })

    it('refuses to generate SQL that leaves the filter out', async () => {
      await expect(executor.generateMultiCubeSQL(allCubes, { ...merged, filters: [inEngineering] }, org1))
        .rejects.toThrow('Departments.name')
    })

    it('names every filter member the merge would leave out', async () => {
      const filters: Filter[] = [inEngineering, { member: 'Teams.name', operator: 'notSet', values: [] }]

      const errors = validateQueryAgainstCubes(allCubes, { ...merged, filters }).errors.join(' ')
      expect(errors).toContain('Departments.name')
      expect(errors).toContain('Teams.name')
      await expect(executor.generateMultiCubeSQL(allCubes, { ...merged, filters }, org1))
        .rejects.toThrow(/Departments\.name.*Teams\.name/)
    })

    it('still merges the fact cubes with filters on a fact cube and on the shared cube', async () => {
      const query: SemanticQuery = { ...merged, filters: [
        { member: 'Employees.name', operator: 'contains', values: ['a'] },
        { member: 'Productivity.linesOfCode', operator: 'gte', values: [0] }
      ] }

      expect(validateQueryAgainstCubes(allCubes, query).errors).toEqual([])
      expect(executor.analyzeQuery(allCubes, query, org1).querySummary.measureStrategy).toBe('multiFactMerge')
      expect((await executor.execute(allCubes, query, org1)).data.length).toBeGreaterThan(0)
    })

    it('still applies the filter when the query reads one fact cube', async () => {
      const oneFact = (filters?: Filter[]): SemanticQuery =>
        ({ measures: ['Productivity.recordCount'], dimensions: ['Employees.name'], filters })
      const everyone = (await executor.execute(allCubes, oneFact(), org1)).data.length
      const engineers = (await executor.execute(allCubes, oneFact([inEngineering]), org1)).data.length

      expect(engineers).toBeGreaterThan(0)
      expect(engineers).toBeLessThan(everyone)
    })
  })

  describe('bug 20: an or group across cubes in a query that merges two fact cubes', () => {
    const merged: SemanticQuery = {
      measures: ['Productivity.recordCount', 'TimeEntries.totalHours'],
      dimensions: ['Employees.name']
    }
    const anyLines: Filter = { member: 'Productivity.linesOfCode', operator: 'gte', values: [0] }
    const anyHappiness: Filter = { member: 'Productivity.happinessIndex', operator: 'gte', values: [0] }
    const allocated: Filter = { member: 'TimeEntries.allocationType', operator: 'set', values: [] }
    const nobody: Filter = { member: 'Employees.name', operator: 'equals', values: ['nobody-at-all'] }
    const active: Filter = { member: 'Employees.isActive', operator: 'equals', values: [true] }
    const org1 = testSecurityContexts.org1
    let allCubes: Map<string, Cube>

    beforeAll(async () => {
      allCubes = await getTestCubes()
    })

    it('rejects a group on a fact cube and the shared cube, or on two fact cubes, at any depth', () => {
      const refused: Array<[Filter, string[]]> = [
        [{ or: [anyLines, nobody] }, ['Productivity.linesOfCode', 'Employees.name']],
        [{ or: [anyLines, allocated] }, ['Productivity.linesOfCode', 'TimeEntries.allocationType']],
        [{ and: [active, { or: [{ and: [anyLines, anyHappiness] }, nobody] }] }, ['Productivity.happinessIndex', 'Employees.name']]
      ]
      for (const [filter, members] of refused) {
        const result = validateQueryAgainstCubes(allCubes, { ...merged, filters: [filter] })
        expect(result.isValid, JSON.stringify(filter)).toBe(false)
        for (const member of members) {
          expect(result.errors.join(' '), JSON.stringify(filter)).toContain(`'${member}'`)
        }
        expect(result.errors.join(' '), JSON.stringify(filter)).not.toContain('Employees.isActive')
      }
    })

    it('refuses to run the query instead of zeroing the other fact cube', async () => {
      const filters: Filter[] = [{ or: [anyLines, nobody] }]

      await expect(executor.execute(allCubes, { ...merged, filters }, org1)).rejects.toThrow('Employees.name')
      await expect(executor.generateMultiCubeSQL(allCubes, { ...merged, filters }, org1)).rejects.toThrow('Employees.name')
    })

    it('still merges with an or group on one cube and an and group across cubes', async () => {
      const everyone = (await executor.execute(allCubes, merged, org1)).data
      const hours = (rows: Array<Record<string, unknown>>) =>
        rows.reduce((total, row) => total + Number(row['TimeEntries.totalHours'] ?? 0), 0)
      const accepted: Filter[][] = [
        [{ or: [anyLines, anyHappiness] }],
        [{ or: [active, { and: [active, nobody] }] }],
        [{ and: [anyLines, allocated, { or: [active, nobody] }] }]
      ]

      for (const filters of accepted) {
        const query = { ...merged, filters }
        expect(validateQueryAgainstCubes(allCubes, query).errors, JSON.stringify(filters)).toEqual([])
        expect(executor.analyzeQuery(allCubes, query, org1).querySummary.measureStrategy).toBe('multiFactMerge')
      }
      expect(hours((await executor.execute(allCubes, { ...merged, filters: accepted[0] }, org1)).data))
        .toBe(hours(everyone))
    })

    it('keeps an OR with an empty fact selection and a shared predicate', async () => {
      const empty: Filter = { member: 'Productivity.linesOfCode', operator: 'equals', values: [] }
      const order: SemanticQuery['order'] = { 'Employees.name': 'asc' }
      const expected = await executor.execute(allCubes, { ...merged, filters: [active], order }, org1)
      const result = await executor.execute(allCubes, { ...merged, filters: [{ or: [empty, active] }], order }, org1)
      expect(expected.data.length).toBeGreaterThan(0)
      expect(result.data).toEqual(expected.data)

      const otherEmpty: Filter = { member: 'TimeEntries.allocationType', operator: 'equals', values: [] }
      const allFalse = { ...merged, filters: [{ or: [empty, otherEmpty] }] }
      expect(validateQueryAgainstCubes(allCubes, allFalse).reasons).toContainEqual({
        code: 'server.errors.multiFactOrGroupAcrossCubes',
        members: ['Productivity.linesOfCode', 'TimeEntries.allocationType']
      })
    })
  })

  /**
   * A filter on one fact's dimension or time keeps an employee only when that fact has a
   * matching record of theirs. Every fact then totals its records of the employees kept, as
   * the same query does without the merge and as Cube.js does.
   */
  describe('bug 24: a filter on one fact in a query that merges two fact cubes', () => {
    const merged: SemanticQuery = { measures: ['Productivity.recordCount', 'TimeEntries.totalHours'] }
    const byName: SemanticQuery = { ...merged, dimensions: ['Employees.name'] }
    const byDepartment: SemanticQuery = { ...merged, dimensions: ['Employees.departmentId'] }
    const workDay: Filter = { member: 'Productivity.isDayOff', operator: 'equals', values: [false] }
    const january = ['2024-01-01', '2024-01-31']
    const org1 = testSecurityContexts.org1
    let allCubes: Map<string, Cube>
    type Totals = Map<number, number>
    let staff: Array<{ id: number, name: string, departmentId: number | null }>
    let records: Totals, workDays: Totals, hours: Totals, januaryHours: Totals

    beforeAll(async () => {
      allCubes = await getTestCubes()
      const { employees, productivity, timeEntries, dbFalse } = await getTestSchema()
      const { executor: database, close: closeDatabase } = await createTestDatabaseExecutor()
      const organisationId = org1.organisationId
      const totals = async (rows: Promise<Array<{ id: number, total: unknown }>>): Promise<Totals> =>
        new Map((await rows).map(row => [Number(row.id), Number(row.total)]))
      const count = sql<number>`count(*)`
      staff = (await database.db
        .select({ id: employees.id, name: employees.name, departmentId: employees.departmentId })
        .from(employees)
        .where(eq(employees.organisationId, organisationId)))
        .map((row: { id: number, name: string, departmentId: number | null }) =>
          ({ ...row, id: Number(row.id), departmentId: row.departmentId === null ? null : Number(row.departmentId) }))
      records = await totals(database.db.select({ id: productivity.employeeId, total: count }).from(productivity)
        .where(eq(productivity.organisationId, organisationId)).groupBy(productivity.employeeId))
      workDays = await totals(database.db.select({ id: productivity.employeeId, total: count }).from(productivity)
        .where(and(eq(productivity.organisationId, organisationId), eq(productivity.daysOff, dbFalse)))
        .groupBy(productivity.employeeId))
      const hoursOf = sql<number>`sum(${timeEntries.hours})`
      hours = await totals(database.db.select({ id: timeEntries.employeeId, total: hoursOf }).from(timeEntries)
        .where(eq(timeEntries.organisationId, organisationId)).groupBy(timeEntries.employeeId))
      januaryHours = await totals(database.db.select({ id: timeEntries.employeeId, total: hoursOf }).from(timeEntries)
        .where(and(
          eq(timeEntries.organisationId, organisationId),
          gte(timeEntries.date, new Date('2024-01-01T00:00:00Z')),
          lt(timeEntries.date, new Date('2024-02-01T00:00:00Z'))
        ))
        .groupBy(timeEntries.employeeId))
      closeDatabase()
    })

    const rounded = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100
    const sorted = (rows: unknown[][]) => rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    /** Each row's key and totals. A merged report shows a group without records of a fact as 0. */
    const rowsOf = async (query: SemanticQuery) => {
      const [key] = query.dimensions ?? []
      const { data } = await executor.execute(allCubes, query, org1)
      return sorted(data.map(row => [row[key] === null ? null : String(row[key]), rounded(row['Productivity.recordCount']), rounded(row['TimeEntries.totalHours'])]))
    }
    /** The expected row of each group of employees, from the totals of the employees it keeps. */
    const expectedRows = (
      groupOf: (employee: typeof staff[number]) => string | null,
      keeps: (id: number) => boolean,
      recordsOf: Totals,
      hoursOf: Totals,
      keepsGroup: (employees: number) => boolean = () => true
    ) => {
      const groups = new Map<string | null, number[]>()
      for (const employee of staff.filter(employee => keeps(employee.id))) {
        const group = groupOf(employee)
        groups.set(group, [...groups.get(group) ?? [], employee.id])
      }
      return sorted([...groups].filter(([, ids]) => keepsGroup(ids.length)).map(([group, ids]) => [
        group,
        rounded(ids.reduce((total, id) => total + (recordsOf.get(id) ?? 0), 0)),
        rounded(ids.reduce((total, id) => total + (hoursOf.get(id) ?? 0), 0))
      ]))
    }
    const name = (employee: typeof staff[number]) => employee.name
    const department = (employee: typeof staff[number]) => employee.departmentId === null ? null : String(employee.departmentId)
    const everyone = () => true

    it('has employees that only one fact has a record of', () => {
      const withoutWorkDays = staff.filter(employee => !workDays.has(employee.id))
      const withoutJanuaryHours = staff.filter(employee => !januaryHours.has(employee.id))
      expect(withoutWorkDays.length).toBeGreaterThan(0)
      expect(withoutWorkDays.every(employee => hours.has(employee.id))).toBe(true)
      expect(withoutJanuaryHours.length).toBeGreaterThan(0)
      expect(withoutJanuaryHours.every(employee => records.has(employee.id))).toBe(true)
    })

    it('keeps only the employees with a matching record of the filtered fact', async () => {
      const query = { ...byName, filters: [workDay] }
      expect(executor.analyzeQuery(allCubes, query, org1).querySummary.measureStrategy).toBe('multiFactMerge')
      expect(await rowsOf(query)).toEqual(expectedRows(name, id => workDays.has(id), workDays, hours))
    })

    it('applies a date range on one fact as a filter or as a time dimension the same way', async () => {
      const expected = expectedRows(name, id => januaryHours.has(id), records, januaryHours)
      expect(await rowsOf({ ...byName, filters: [{ member: 'TimeEntries.date', operator: 'inDateRange', values: january }] }))
        .toEqual(expected)
      expect(await rowsOf({ ...byName, timeDimensions: [{ dimension: 'TimeEntries.date', dateRange: january }] }))
        .toEqual(expected)
    })

    it('totals each fact over the employees kept, not over every employee of the group', async () => {
      const kept = staff.filter(employee => workDays.has(employee.id))
      const partial = staff.filter(employee => employee.departmentId !== null && !workDays.has(employee.id) &&
        kept.some(other => other.departmentId === employee.departmentId))
      expect(partial.length).toBeGreaterThan(0)
      expect(await rowsOf({ ...byDepartment, filters: [workDay] }))
        .toEqual(expectedRows(department, id => workDays.has(id), workDays, hours))
    })

    it('counts only the employees kept in a filter on the shared cube\'s measure', async () => {
      const moreThanTwo: Filter = { member: 'Employees.count', operator: 'gt', values: [2] }
      expect(await rowsOf({ ...byDepartment, filters: [workDay, moreThanTwo] }))
        .toEqual(expectedRows(department, id => workDays.has(id), workDays, hours, employees => employees > 2))
    })

    it('still counts every employee of the group in a filter on the shared cube\'s measure alone', async () => {
      const moreThanOne: Filter = { member: 'Employees.count', operator: 'gt', values: [1] }
      const expected = expectedRows(department, everyone, records, hours, employees => employees > 1)
      expect(expected.length).toBeGreaterThan(0)
      expect(await rowsOf({ ...byDepartment, filters: [moreThanOne] })).toEqual(expected)
    })

    it('still keeps every employee and every record without a filter', async () => {
      expect(await rowsOf(byName)).toEqual(expectedRows(name, everyone, records, hours))
    })
  })

  describe('bug 21: a measure filter in a query that counts a joined cube once per row', () => {
    const gt = (member: string, value: number): Filter => ({ member, operator: 'gt', values: [value] })
    const strategyOf = (query: SemanticQuery) =>
      executor.analyzeQuery(cubes, query, testSecurityContexts.org1).querySummary.measureStrategy
    const budgetAndSalary: SemanticQuery = {
      measures: ['Departments.totalBudget', 'Employees.totalSalary'],
      dimensions: ['Employees.id'],
      order: { 'Employees.id': 'asc' }
    }

    it('accepts a nonnegative employee count on the existing keys plan', async () => {
      const baseline = await run(budgetAndSalary)
      const query = { ...budgetAndSalary, filters: [{ member: 'Employees.count', operator: 'gte' as const, values: [0] }] }
      expect((await run(query)).data).toEqual(baseline.data)
    })

    it('answers the same query without the measure filter', async () => {
      expect(strategyOf(budgetAndSalary)).toBe('keysDeduplication')
      expect((await run(budgetAndSalary)).data.length).toBeGreaterThan(0)
    })

    it('applies a filter on a measure of the joined cube, which plans without keys deduplication', async () => {
      const filtered = { ...budgetAndSalary, filters: [gt('Departments.totalBudget', 200000)] }
      const { employees, departments } = await getTestSchema()
      const { executor: database, close: closeDatabase } = await createTestDatabaseExecutor()
      const organisationId = testSecurityContexts.org1.organisationId
      const staff: Array<{ id: number, departmentId: number | null, salary: number | null }> = await database.db
        .select({ id: employees.id, departmentId: employees.departmentId, salary: employees.salary })
        .from(employees)
        .where(eq(employees.organisationId, organisationId))
      const departmentRows: Array<{ id: number, budget: number | null }> = await database.db
        .select({ id: departments.id, budget: departments.budget })
        .from(departments)
        .where(eq(departments.organisationId, organisationId))
      closeDatabase()
      const budgets = new Map(departmentRows.map(department => [Number(department.id), Number(department.budget)]))
      const expected = staff
        .map(employee => [Number(employee.id), budgets.get(Number(employee.departmentId)) ?? 0, Number(employee.salary)])
        .filter(([, budget]) => budget > 200000)
        .sort(([a], [b]) => a - b)

      expect(strategyOf(filtered)).toBe('ctePreAggregateFallback')
      const rows = (await run(filtered)).data
      expect(expected.length).toBeGreaterThan(0)
      expect(rows.map(row => [
        Number(row['Employees.id']),
        Number(row['Departments.totalBudget']),
        Number(row['Employees.totalSalary'])
      ])).toEqual(expected)
    })
  })

  describe('bug 22: an or group across a measured cube and a cube joined to it', () => {
    it.each([
      ['counts a joined cube once per row', 'Departments.totalBudget', (budgets: number[]) => budgets.reduce((sum, budget) => sum + budget, 0)],
      ['pre-aggregates a joined cube', 'Departments.maxBudget', (budgets: number[]) => Math.max(...budgets)]
    ])('applies it to the records of a query that %s', async (_label, measure, total) => {
      const { employees, departments } = await getTestSchema()
      const { executor: database, close: closeDatabase } = await createTestDatabaseExecutor()
      const rows: Array<{ id: number, name: string, budget: number | null, salary: number | null }> = await database.db
        .select({ id: departments.id, name: departments.name, budget: departments.budget, salary: employees.salary })
        .from(departments)
        .leftJoin(employees, and(eq(employees.departmentId, departments.id), eq(employees.organisationId, departments.organisationId)))
        .where(eq(departments.organisationId, testSecurityContexts.org1.organisationId))
      closeDatabase()
      // Only R&D qualifies by salary. Its budget beats Marketing's but loses to Engineering's,
      // so either missing branch changes the maximum in one of the two queries.
      const threshold = 130000
      expect(new Set(rows.filter(row => Number(row.salary) > threshold).map(row => row.name))).toEqual(new Set(['R&D']))
      for (const department of ['Marketing', 'Engineering']) {
        const kept = rows.filter(row => Number(row.salary) > threshold || row.name === department)
        const budgets = [...new Map(kept.map(row => [row.id, Number(row.budget)])).values()]
        expect(budgets).toHaveLength(2)
        expect(kept.length).toBeGreaterThan(budgets.length)

        const { data } = await run({ measures: [measure], filters: [{
          or: [
            { member: 'Employees.salary', operator: 'gt', values: [threshold] },
            { member: 'Departments.name', operator: 'equals', values: [department] }
          ]
        }] })
        expect(data.map(row => Number(row[measure]))).toEqual([total(budgets)])
      }
    })
  })

  describe('bug 15: a date that normalises to zero', () => {
    it('applies beforeDate for the first day of 1970', async () => {
      const filter: Filter = { member: 'Employees.createdAt', operator: 'beforeDate', values: ['1970-01-01'] }
      expect(await countOf(employeeCount([filter]), 'Employees.count')).toBe(0)
    })
  })

  describe('bug 18: comparing a time member with a date', () => {
    const created = (operator: FilterOperator, ...values: Array<string | Date>) =>
      countOf(employeeCount([{ member: 'Employees.createdAt', operator, values }]), 'Employees.count')
    const expectSplit = async (date: string | Date) => {
      const after = await created('afterDate', '2022-06-15')
      const before = await created('beforeDate', '2022-06-15')
      expect(after).toBeGreaterThan(0)
      expect(before).toBeGreaterThan(0)
      expect(await created('gt', date)).toBe(after)
      expect(await created('gte', date)).toBe(after)
      expect(await created('lt', date)).toBe(before)
      expect(await created('lte', date)).toBe(before)
    }

    it('applies gt, gte, lt and lte as afterDate and beforeDate apply the same date', async () => {
      await expectSplit('2022-06-15')
    })

    it.skipIf(getTestDatabaseType() !== 'sqlite')('compares a Date object in the unit SQLite stores', async () => {
      await expectSplit(new Date('2022-06-15T00:00:00Z'))
    })

    it('applies between and notBetween to two dates', async () => {
      const after = await created('afterDate', '2022-06-15')
      const before = await created('beforeDate', '2022-06-15')

      expect(await created('between', '2022-06-15', '2100-01-01')).toBe(after)
      expect(await created('notBetween', '2022-06-15', '2100-01-01')).toBe(before)
    })
  })

  describe('bug 14: string operators with several values', () => {
    const nameFilter = (operator: FilterOperator, values: string[]): Filter =>
      ({ member: 'Employees.name', operator, values })
    const nameCount = (filter: Filter) => countOf(employeeCount([filter]), 'Employees.count')
    const regexPatterns: [string, string] = getTestDatabaseType() === 'sqlite' ? ['A*', 'J*'] : ['^A', '^J']

    const matching: Array<[FilterOperator, [string, string]]> = [
      ['contains', ['a', 'z']],
      ['startsWith', ['a', 'j']],
      ['endsWith', ['n', 'e']],
      ['like', ['A%', 'J%']],
      ['ilike', ['a%', 'j%']],
      ['regex', regexPatterns]
    ]
    for (const [operator, [first, second]] of matching) {
      it(`${operator} keeps a row that matches any of its values`, async () => {
        const either = await nameCount({ or: [nameFilter(operator, [first]), nameFilter(operator, [second])] })
        expect(await nameCount(nameFilter(operator, [first, second]))).toBe(either)
        expect(await nameCount(nameFilter(operator, [second, first]))).toBe(either)
      })
    }

    const excluding: Array<[FilterOperator, [string, string]]> = [
      ['notContains', ['a', 'z']],
      ['notStartsWith', ['a', 'j']],
      ['notEndsWith', ['n', 'e']],
      ['notLike', ['A%', 'J%']],
      ['notRegex', regexPatterns]
    ]
    for (const [operator, [first, second]] of excluding) {
      it(`${operator} drops a row that matches any of its values`, async () => {
        const neither = await nameCount({ and: [nameFilter(operator, [first]), nameFilter(operator, [second])] })
        expect(await nameCount(nameFilter(operator, [first, second]))).toBe(neither)
        expect(await nameCount(nameFilter(operator, [second, first]))).toBe(neither)
      })
    }
  })
})
