/**
 * Gap Filling Test Suite
 * Tests the fillMissingDates functionality for time series queries
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createTestDatabaseExecutor } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { QueryExecutor } from '../src/server/executor'
import { TestQueryBuilder, TestExecutor } from './helpers/test-utilities'
import { getTestCubes } from './helpers/test-cubes'
import type { Cube, Filter, QueryResult, SemanticQuery } from '../src/server/types'
import {
  generateTimeBuckets,
  fillTimeSeriesGaps,
  parseDateRange,
  applyGapFilling
} from '../src/shared/gap-filler'
import { applyServerGapFilling } from '../src/server/gap-filler'
import type { GapFillFilter } from '../src/shared/gap-filler'
import { fillChartRows } from '../src/client/utils/gapFilling'

/** Fill every eligible time dimension — isolates the bucket mechanics from the policy. */
const fillAll = () => true

describe('Gap Filling', () => {
  let testExecutor: TestExecutor
  let queryExecutor: QueryExecutor
  let cubes: Map<string, Cube>
  let close: () => void

  beforeAll(async () => {
    const { executor: dbExecutor, close: cleanup } = await createTestDatabaseExecutor()
    queryExecutor = new QueryExecutor(dbExecutor)
    close = cleanup
    cubes = await getTestCubes(['Productivity', 'Employees'])
    testExecutor = new TestExecutor(queryExecutor, cubes, testSecurityContexts.org1)
  })

  afterAll(() => {
    if (close) {
      close()
    }
  })

  describe('Unit Tests - generateTimeBuckets', () => {
    it('should generate daily buckets correctly', () => {
      const start = new Date('2024-01-01T00:00:00Z')
      const end = new Date('2024-01-05T00:00:00Z')
      const buckets = generateTimeBuckets(start, end, 'day')

      expect(buckets).toHaveLength(5)
      expect(buckets[0].toISOString()).toBe('2024-01-01T00:00:00.000Z')
      expect(buckets[4].toISOString()).toBe('2024-01-05T00:00:00.000Z')
    })

    it('should generate weekly buckets aligned to Monday', () => {
      const start = new Date('2024-01-01T00:00:00Z') // Monday
      const end = new Date('2024-01-15T00:00:00Z') // Monday
      const buckets = generateTimeBuckets(start, end, 'week')

      expect(buckets).toHaveLength(3)
      // Each bucket should be a Monday
      for (const bucket of buckets) {
        expect(bucket.getUTCDay()).toBe(1) // Monday = 1
      }
    })

    it('should generate monthly buckets correctly', () => {
      const start = new Date('2024-01-15T00:00:00Z')
      const end = new Date('2024-04-15T00:00:00Z')
      const buckets = generateTimeBuckets(start, end, 'month')

      expect(buckets).toHaveLength(4)
      expect(buckets[0].toISOString()).toBe('2024-01-01T00:00:00.000Z')
      expect(buckets[1].toISOString()).toBe('2024-02-01T00:00:00.000Z')
      expect(buckets[2].toISOString()).toBe('2024-03-01T00:00:00.000Z')
      expect(buckets[3].toISOString()).toBe('2024-04-01T00:00:00.000Z')
    })

    it('should generate quarterly buckets correctly', () => {
      const start = new Date('2024-01-01T00:00:00Z')
      const end = new Date('2024-12-31T00:00:00Z')
      const buckets = generateTimeBuckets(start, end, 'quarter')

      expect(buckets).toHaveLength(4)
      expect(buckets[0].toISOString()).toBe('2024-01-01T00:00:00.000Z')
      expect(buckets[1].toISOString()).toBe('2024-04-01T00:00:00.000Z')
      expect(buckets[2].toISOString()).toBe('2024-07-01T00:00:00.000Z')
      expect(buckets[3].toISOString()).toBe('2024-10-01T00:00:00.000Z')
    })

    it('should generate yearly buckets correctly', () => {
      const start = new Date('2022-06-15T00:00:00Z')
      const end = new Date('2024-06-15T00:00:00Z')
      const buckets = generateTimeBuckets(start, end, 'year')

      expect(buckets).toHaveLength(3)
      expect(buckets[0].toISOString()).toBe('2022-01-01T00:00:00.000Z')
      expect(buckets[1].toISOString()).toBe('2023-01-01T00:00:00.000Z')
      expect(buckets[2].toISOString()).toBe('2024-01-01T00:00:00.000Z')
    })

    it('should generate hourly buckets correctly', () => {
      const start = new Date('2024-01-01T00:00:00Z')
      const end = new Date('2024-01-01T05:00:00Z')
      const buckets = generateTimeBuckets(start, end, 'hour')

      expect(buckets).toHaveLength(6)
      expect(buckets[0].toISOString()).toBe('2024-01-01T00:00:00.000Z')
      expect(buckets[5].toISOString()).toBe('2024-01-01T05:00:00.000Z')
    })

    it('should limit buckets to prevent infinite loops', () => {
      const start = new Date('2000-01-01T00:00:00Z')
      const end = new Date('2100-01-01T00:00:00Z')
      const buckets = generateTimeBuckets(start, end, 'day')

      // Should be limited to 10000 buckets
      expect(buckets.length).toBeLessThanOrEqual(10000)
    })
  })

  describe('Unit Tests - parseDateRange', () => {
    it('should parse array date range', () => {
      const result = parseDateRange(['2024-01-01', '2024-01-31'])

      expect(result).not.toBeNull()
      expect(result![0].toISOString()).toBe('2024-01-01T00:00:00.000Z')
      expect(result![1].toISOString()).toBe('2024-01-31T00:00:00.000Z')
    })

    it('should parse ISO date strings', () => {
      const result = parseDateRange(['2024-01-01T00:00:00Z', '2024-01-31T23:59:59Z'])

      expect(result).not.toBeNull()
      expect(result![0].toISOString()).toBe('2024-01-01T00:00:00.000Z')
      expect(result![1].toISOString()).toBe('2024-01-31T23:59:59.000Z')
    })

    it('should return null for undefined', () => {
      expect(parseDateRange(undefined)).toBeNull()
    })

    it('should return null for invalid array', () => {
      expect(parseDateRange(['2024-01-01'])).toBeNull() // Only one element
    })

    it('should return null for invalid dates', () => {
      expect(parseDateRange(['not-a-date', 'also-not-a-date'])).toBeNull()
    })
  })

  describe('Unit Tests - fillTimeSeriesGaps', () => {
    it('should fill missing days with default value', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 },
        { 'Sales.date': '2024-01-03T00:00:00.000Z', 'Sales.revenue': 150 }
      ]

      const result = fillTimeSeriesGaps(data, {
        timeDimensionKey: 'Sales.date',
        granularity: 'day',
        dateRange: [new Date('2024-01-01'), new Date('2024-01-03')],
        fillValue: 0,
        measures: ['Sales.revenue'],
        dimensions: []
      })

      expect(result).toHaveLength(3)
      expect(result[0]['Sales.revenue']).toBe(100) // Original
      expect(result[1]['Sales.revenue']).toBe(0)   // Filled
      expect(result[2]['Sales.revenue']).toBe(150) // Original
    })

    it('should fill with null when specified', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 }
      ]

      const result = fillTimeSeriesGaps(data, {
        timeDimensionKey: 'Sales.date',
        granularity: 'day',
        dateRange: [new Date('2024-01-01'), new Date('2024-01-02')],
        fillValue: null,
        measures: ['Sales.revenue'],
        dimensions: []
      })

      expect(result).toHaveLength(2)
      expect(result[0]['Sales.revenue']).toBe(100)
      expect(result[1]['Sales.revenue']).toBeNull()
    })

    it('should fill multiple measures', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100, 'Sales.count': 5 }
      ]

      const result = fillTimeSeriesGaps(data, {
        timeDimensionKey: 'Sales.date',
        granularity: 'day',
        dateRange: [new Date('2024-01-01'), new Date('2024-01-02')],
        fillValue: 0,
        measures: ['Sales.revenue', 'Sales.count'],
        dimensions: []
      })

      expect(result).toHaveLength(2)
      expect(result[1]['Sales.revenue']).toBe(0)
      expect(result[1]['Sales.count']).toBe(0)
    })

    it('should fill within dimension groups', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.region': 'US', 'Sales.revenue': 100 },
        { 'Sales.date': '2024-01-03T00:00:00.000Z', 'Sales.region': 'US', 'Sales.revenue': 150 },
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.region': 'EU', 'Sales.revenue': 80 }
      ]

      const result = fillTimeSeriesGaps(data, {
        timeDimensionKey: 'Sales.date',
        granularity: 'day',
        dateRange: [new Date('2024-01-01'), new Date('2024-01-03')],
        fillValue: 0,
        measures: ['Sales.revenue'],
        dimensions: ['Sales.region']
      })

      // Should have 3 days x 2 regions = 6 rows
      expect(result).toHaveLength(6)

      // Check US region has all 3 days
      const usRows = result.filter(r => r['Sales.region'] === 'US')
      expect(usRows).toHaveLength(3)
      expect(usRows[1]['Sales.revenue']).toBe(0) // Filled gap for Jan 2

      // Check EU region has all 3 days
      const euRows = result.filter(r => r['Sales.region'] === 'EU')
      expect(euRows).toHaveLength(3)
      expect(euRows[1]['Sales.revenue']).toBe(0) // Filled gap for Jan 2
      expect(euRows[2]['Sales.revenue']).toBe(0) // Filled gap for Jan 3
    })

    it('should handle empty data array', () => {
      const result = fillTimeSeriesGaps([], {
        timeDimensionKey: 'Sales.date',
        granularity: 'day',
        dateRange: [new Date('2024-01-01'), new Date('2024-01-03')],
        fillValue: 0,
        measures: ['Sales.revenue'],
        dimensions: []
      })

      // Should create 3 empty rows for each day
      expect(result).toHaveLength(3)
      expect(result[0]['Sales.revenue']).toBe(0)
    })

    // Regression tests for issue #849, item 3 — gap filling must not drop real data.
    it('should keep real rows whose time carries a time-of-day (MySQL/SingleStore week)', () => {
      // MySQL/SingleStore previously produced a week bucket that retained the
      // time component (e.g. Monday 14:30) which never matched the JS-generated
      // Monday 00:00 bucket — so real data was replaced with fill values.
      const data = [
        { 'Sales.date': '2024-06-03T14:30:00.000Z', 'Sales.revenue': 100 }, // Mon
        { 'Sales.date': '2024-06-10T09:15:00.000Z', 'Sales.revenue': 200 }  // Mon
      ]

      const result = fillTimeSeriesGaps(data, {
        timeDimensionKey: 'Sales.date',
        granularity: 'week',
        dateRange: [new Date('2024-06-03'), new Date('2024-06-10')],
        fillValue: 0,
        measures: ['Sales.revenue'],
        dimensions: []
      })

      // Exactly the two real weeks — no spurious fill rows replacing real data
      expect(result).toHaveLength(2)
      // Real values must survive (not be replaced by the 0 fill value): the
      // time-of-day-bearing rows align to their week bucket and are kept.
      const revenues = result.map(r => r['Sales.revenue']).sort()
      expect(revenues).toEqual([100, 200])
      expect(revenues).not.toContain(0)
    })

    it('keeps both endpoints when filling many sparse groups would exceed the row limit', () => {
      const start = '2025-01-01T00:00:00.000Z'
      const end = '2026-01-01T00:00:00.000Z'
      const data = Array.from({ length: 12 }, (_, region) => [start, end].map(date => ({
        'Sales.region': region, 'Sales.date': date, 'Sales.revenue': 7
      }))).flat()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const result = fillTimeSeriesGaps(data, {
          timeDimensionKey: 'Sales.date', granularity: 'hour', dateRange: [new Date(start), new Date(end)],
          fillValue: 0, measures: ['Sales.revenue'], dimensions: ['Sales.region']
        })
        expect(result).toBe(data)
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('100000-row limit'))
      } finally {
        warn.mockRestore()
      }
    })

    it('should return data unmodified (not truncate) when the range exceeds the bucket cap', () => {
      // 30 days at minute granularity = 43,200 buckets, well over the 10,000 cap.
      // Real rows spread across the whole range must all survive.
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 1 },
        { 'Sales.date': '2024-01-20T12:00:00.000Z', 'Sales.revenue': 2 },
        { 'Sales.date': '2024-01-30T23:59:00.000Z', 'Sales.revenue': 3 }
      ]

      const result = fillTimeSeriesGaps(data, {
        timeDimensionKey: 'Sales.date',
        granularity: 'minute',
        dateRange: [new Date('2024-01-01T00:00:00Z'), new Date('2024-01-31T00:00:00Z')],
        fillValue: 0,
        measures: ['Sales.revenue'],
        dimensions: []
      })

      // Data returned unchanged — no fill, no truncation
      expect(result).toHaveLength(3)
      expect(result).toEqual(data)
    })
  })

  describe('Unit Tests - applyGapFilling', () => {
    it('should not fill unless the caller says so', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 }
      ]

      const result = applyGapFilling(data, {
        timeDimensions: [{
          dimension: 'Sales.date',
          granularity: 'day',
          dateRange: ['2024-01-01', '2024-01-03']
        }]
      }, ['Sales.revenue'], () => false)

      expect(result).toHaveLength(1)
    })

    it('should skip when no granularity', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 }
      ]

      const result = applyGapFilling(data, {
        measures: ['Sales.revenue'],
        timeDimensions: [{
          dimension: 'Sales.date',
          dateRange: ['2024-01-01', '2024-01-03']
          // No granularity - cannot fill gaps
        }]
      }, ['Sales.revenue'], fillAll)

      expect(result).toHaveLength(1) // Not filled
    })

    it('should skip when no dateRange', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 }
      ]

      const result = applyGapFilling(data, {
        measures: ['Sales.revenue'],
        timeDimensions: [{
          dimension: 'Sales.date',
          granularity: 'day'
          // No dateRange - cannot determine bounds
        }]
      }, ['Sales.revenue'], fillAll)

      expect(result).toHaveLength(1) // Not filled
    })

    it('should fill gaps when dateRange is on an inDateRange filter instead of timeDimension', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 },
        { 'Sales.date': '2024-01-03T00:00:00.000Z', 'Sales.revenue': 200 }
      ]

      const result = applyGapFilling(data, {
        measures: ['Sales.revenue'],
        timeDimensions: [{
          dimension: 'Sales.date',
          granularity: 'day'
          // No dateRange on timeDimension — it's on the filter
        }],
        filters: [{
          member: 'Sales.date',
          operator: 'inDateRange',
          values: ['2024-01-01', '2024-01-03']
        }]
      }, ['Sales.revenue'], fillAll)

      expect(result).toHaveLength(3)
      expect(result[0]['Sales.revenue']).toBe(100)
      expect(result[1]['Sales.revenue']).toBe(0) // Filled gap
      expect(result[2]['Sales.revenue']).toBe(200)
    })

    it('should fill gaps when filter uses relative date range string', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 }
      ]

      // "this year" should resolve to a full year range
      const result = applyGapFilling(data, {
        measures: ['Sales.revenue'],
        timeDimensions: [{
          dimension: 'Sales.date',
          granularity: 'month'
        }],
        filters: [{
          member: 'Sales.date',
          operator: 'inDateRange',
          values: [],
          dateRange: 'this year'
        }]
      }, ['Sales.revenue'], fillAll)

      // Should have 12 months for the current year
      expect(result).toHaveLength(12)
    })

    it('should fill gaps when filter uses dateRange property', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 },
        { 'Sales.date': '2024-01-05T00:00:00.000Z', 'Sales.revenue': 200 }
      ]

      const result = applyGapFilling(data, {
        measures: ['Sales.revenue'],
        timeDimensions: [{
          dimension: 'Sales.date',
          granularity: 'day'
        }],
        filters: [{
          member: 'Sales.date',
          operator: 'inDateRange',
          values: [],
          dateRange: ['2024-01-01', '2024-01-05']
        }]
      }, ['Sales.revenue'], fillAll)

      expect(result).toHaveLength(5)
      expect(result[0]['Sales.revenue']).toBe(100)
      expect(result[1]['Sales.revenue']).toBe(0)
      expect(result[4]['Sales.revenue']).toBe(200)
    })

    it('should find inDateRange filter inside logical AND group', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 },
        { 'Sales.date': '2024-01-03T00:00:00.000Z', 'Sales.revenue': 200 }
      ]

      const result = applyGapFilling(data, {
        measures: ['Sales.revenue'],
        timeDimensions: [{
          dimension: 'Sales.date',
          granularity: 'day'
        }],
        filters: [{
          and: [{
            member: 'Sales.date',
            operator: 'inDateRange',
            values: ['2024-01-01', '2024-01-03']
          }]
        }]
      }, ['Sales.revenue'], fillAll)

      expect(result).toHaveLength(3)
    })

    describe('with several conditions on the date', () => {
      const day = (date: number) => `2024-01-${String(date).padStart(2, '0')}T00:00:00.000Z`
      const between = (start: number, end: number) => ({
        member: 'Sales.date', operator: 'inDateRange', values: [day(start).slice(0, 10), day(end).slice(0, 10)]
      })
      const filledDays = (days: number[], filters: GapFillFilter[]) => applyGapFilling(
        days.map(date => ({ 'Sales.date': day(date), 'Sales.revenue': 100 })),
        { measures: ['Sales.revenue'], timeDimensions: [{ dimension: 'Sales.date', granularity: 'day' }], filters },
        ['Sales.revenue'],
        fillAll
      ).map(row => new Date(row['Sales.date'] as string).getUTCDate())

      it.each([
        ['in one order', [between(1, 3), between(2, 5)]],
        ['in the other order', [between(2, 5), between(1, 3)]],
        ['in a group', [{ and: [between(1, 3), between(2, 5)] }]]
      ])('fills only the days that every range allows, %s', (_name, filters) => {
        expect(filledDays([2], filters)).toEqual([2, 3])
      })

      it.each([
        { end: '2024-01-03', hours: 48 },
        { end: '2024-01-03T00:00:00Z', hours: 25 },
        { end: '2024-01-03T12:30:00Z', hours: 37 }
      ])('preserves the observed hours through $end in either filter order', ({ end, hours }) => {
        // Reconstruct a known series from sparse observations at midnight, noon and 23:00 on Jan 3.
        const observations = new Map([[24, 100], [36, 200], [47, 300]])
        const expected = Array.from({ length: hours }, (_, hour) => ({
          'Sales.date': new Date(Date.UTC(2024, 0, 2, hour)).toISOString(),
          'Sales.revenue': observations.get(hour) ?? 0
        }))
        const data = expected.filter(row => row['Sales.revenue'] > 0).map(row => ({ ...row }))
        const time = { dimension: 'Sales.date', granularity: 'hour' }
        const range = ['2024-01-02', end]
        const condition = { member: 'Sales.date', operator: 'inDateRange' }
        for (const [wide, narrow] of [
          [between(1, 5), { ...condition, values: range }],
          // Include all of Jan 3 before intersecting its date-only bound with a timestamp.
          [between(1, 3), { ...condition, dateRange: range }]
        ]) {
          for (const filters of [[wide, narrow], [narrow, wide]]) {
            expect(applyGapFilling(data, { timeDimensions: [time], filters }, ['Sales.revenue'], fillAll))
              .toEqual(expected)
          }
        }
        expect(applyGapFilling(data, { timeDimensions: [{ ...time, dateRange: range }] }, ['Sales.revenue'], fillAll))
          .toEqual(expected)
      })

      it('keeps the records of every range in an "or"', () => {
        expect(filledDays([1, 5], [{ or: [between(1, 2), between(4, 5)] }])).toEqual([1, 2, 3, 4, 5])
      })

      it('keeps records outside a range that an "or" makes optional', () => {
        const large = { member: 'Sales.size', operator: 'equals', values: ['large'] }
        expect(filledDays([1, 9], [{ or: [between(1, 2), large] }])).toEqual([1, 9])
      })
    })

    it('should prefer timeDimension dateRange over filter dateRange', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 }
      ]

      const result = applyGapFilling(data, {
        measures: ['Sales.revenue'],
        timeDimensions: [{
          dimension: 'Sales.date',
          granularity: 'day',
          dateRange: ['2024-01-01', '2024-01-02'] // Narrower range on timeDimension
        }],
        filters: [{
          member: 'Sales.date',
          operator: 'inDateRange',
          values: ['2024-01-01', '2024-01-05'] // Wider range on filter
        }]
      }, ['Sales.revenue'], fillAll)

      // Should use timeDimension dateRange (2 days), not filter (5 days)
      expect(result).toHaveLength(2)
    })

    it('should use custom fill value', () => {
      const data = [
        { 'Sales.date': '2024-01-01T00:00:00.000Z', 'Sales.revenue': 100 }
      ]

      const result = applyGapFilling(data, {
        measures: ['Sales.revenue'],
        timeDimensions: [{
          dimension: 'Sales.date',
          granularity: 'day',
          dateRange: ['2024-01-01', '2024-01-02']
        }],
        fillMissingDatesValue: null
      }, ['Sales.revenue'], fillAll)

      expect(result).toHaveLength(2)
      expect(result[1]['Sales.revenue']).toBeNull()
    })
  })

  describe('Unit Tests - applyServerGapFilling (issue #1368)', () => {
    const snapshotRows = () => [
      { 'Snapshots.date': '2026-08-01T00:00:00.000Z', 'Snapshots.compliantCount': 12 },
      { 'Snapshots.date': '2026-08-03T00:00:00.000Z', 'Snapshots.compliantCount': 14 }
    ]
    const snapshotQuery = (fillMissingDates?: boolean) => ({
      measures: ['Snapshots.compliantCount'],
      timeDimensions: [{
        dimension: 'Snapshots.date',
        granularity: 'day' as const,
        dateRange: ['2026-08-01', '2026-08-03'],
        ...(fillMissingDates !== undefined && { fillMissingDates })
      }]
    })
    const snapshotCubes = (fillMissingDates?: boolean) => new Map([
      ['Snapshots', { name: 'Snapshots', dimensions: { date: { type: 'time', fillMissingDates } } } as unknown as Cube]
    ])

    it('returns observed rows only when the query omits fillMissingDates', () => {
      expect(applyServerGapFilling(snapshotRows(), snapshotQuery())).toEqual(snapshotRows())
    })

    it('fills the missing bucket when the query enables fillMissingDates', () => {
      const result = applyServerGapFilling(snapshotRows(), snapshotQuery(true))
      expect(result).toHaveLength(3)
      expect(result[1]).toEqual({ 'Snapshots.date': '2026-08-02T00:00:00.000Z', 'Snapshots.compliantCount': 0 })
    })

    it('fills when the cube time dimension enables fillMissingDates', () => {
      expect(applyServerGapFilling(snapshotRows(), snapshotQuery(), snapshotCubes(true))).toHaveLength(3)
    })

    it('lets the query override the cube time dimension', () => {
      expect(applyServerGapFilling(snapshotRows(), snapshotQuery(false), snapshotCubes(true))).toHaveLength(2)
      expect(applyServerGapFilling(snapshotRows(), snapshotQuery(true), snapshotCubes(false))).toHaveLength(3)
    })

    it('fills by default only when asked to (comparison periods)', () => {
      expect(applyServerGapFilling(snapshotRows(), snapshotQuery(), undefined, true)).toHaveLength(3)
      expect(applyServerGapFilling(snapshotRows(), snapshotQuery(), snapshotCubes(false), true)).toHaveLength(2)
    })

    it('never fills ungrouped queries', () => {
      const query = { ...snapshotQuery(), ungrouped: true }
      expect(applyServerGapFilling(snapshotRows(), query, snapshotCubes(true))).toHaveLength(2)
    })

    describe('with a filter on a measure', () => {
      const measuredCubes = new Map([[
        'Snapshots',
        {
          name: 'Snapshots',
          dimensions: { date: { type: 'time' }, site: { type: 'string' } },
          measures: { compliantCount: { type: 'count' } }
        } as unknown as Cube
      ]])
      const onMeasure: Filter = { member: 'Snapshots.compliantCount', operator: 'gt', values: [10] }
      const onSite: Filter = { member: 'Snapshots.site', operator: 'equals', values: ['north'] }

      // A measure filter drops buckets that had records, so a missing bucket is not an empty one (Looker's allow_fill).
      it.each([
        ['on its own', [onMeasure]],
        ['in an "and"', [{ and: [onMeasure] }]],
        ['in an "or"', [{ or: [onMeasure, onSite] }]]
      ])('returns observed rows only, %s', (_name, filters) => {
        expect(applyServerGapFilling(snapshotRows(), { ...snapshotQuery(true), filters }, measuredCubes)).toEqual(snapshotRows())
        expect(applyServerGapFilling(snapshotRows(), { ...snapshotQuery(), filters }, measuredCubes, true)).toEqual(snapshotRows())
      })

      it('still fills when the filters test only dimensions', () => {
        expect(applyServerGapFilling(snapshotRows(), { ...snapshotQuery(true), filters: [onSite] }, measuredCubes)).toHaveLength(3)
      })
    })
  })

  describe('Integration Tests - Query Execution', () => {
    it('should return observed rows only by default (issue #1368)', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'day',
          dateRange: ['2030-01-01', '2030-01-03'] // Future dates - no data
        }])
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data).toHaveLength(0)
    })

    it('should fill when the cube time dimension enables fillMissingDates', async () => {
      const productivity = cubes.get('Productivity')!
      const fillingCubes = new Map(cubes)
      fillingCubes.set('Productivity', {
        ...productivity,
        dimensions: {
          ...productivity.dimensions,
          date: { ...productivity.dimensions.date, fillMissingDates: true }
        }
      })
      const fillingExecutor = new TestExecutor(queryExecutor, fillingCubes, testSecurityContexts.org1)
      const timeDimension = {
        dimension: 'Productivity.date',
        granularity: 'day' as const,
        dateRange: ['2030-01-01', '2030-01-03']
      }

      const filled = await fillingExecutor.executeQuery({
        measures: ['Productivity.recordCount'],
        timeDimensions: [timeDimension]
      })
      expect(filled.data).toHaveLength(3)
      expect(filled.annotation.timeDimensions['Productivity.date'].fillMissingDates).toBe(true)

      const overridden = await fillingExecutor.executeQuery({
        measures: ['Productivity.recordCount'],
        timeDimensions: [{ ...timeDimension, fillMissingDates: false }]
      })
      expect(overridden.data).toHaveLength(0)
    })

    it('should fill gaps in time series query results', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount', 'Productivity.totalLinesOfCode'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'day',
          dateRange: ['2024-01-01', '2024-01-07'],
          fillMissingDates: true
        }])
        .order({ 'Productivity.date': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have 7 days of data (gaps filled)
      expect(result.data).toHaveLength(7)

      // All dates should be present
      const dates = result.data.map(row => {
        const date = new Date(row['Productivity.date'] as string)
        return date.toISOString().split('T')[0]
      })

      expect(dates).toContain('2024-01-01')
      expect(dates).toContain('2024-01-02')
      expect(dates).toContain('2024-01-03')
      expect(dates).toContain('2024-01-04')
      expect(dates).toContain('2024-01-05')
      expect(dates).toContain('2024-01-06')
      expect(dates).toContain('2024-01-07')
    })

    it('should not fill gaps when explicitly disabled', async () => {
      // First, get the unfilled count
      const unfilledQuery = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'day',
          dateRange: ['2024-01-01', '2024-01-31'],
          fillMissingDates: false
        }])
        .build()

      const unfilledResult = await testExecutor.executeQuery(unfilledQuery)

      // Then get the filled count
      const filledQuery = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'day',
          dateRange: ['2024-01-01', '2024-01-31'],
          fillMissingDates: true
        }])
        .build()

      const filledResult = await testExecutor.executeQuery(filledQuery)

      // Filled should have 31 days, unfilled should have <= 31
      expect(filledResult.data).toHaveLength(31)
      expect(unfilledResult.data.length).toBeLessThanOrEqual(31)
    })

    it('should fill gaps with custom fill value', async () => {
      const query = {
        measures: ['Productivity.recordCount'],
        timeDimensions: [{
          dimension: 'Productivity.date',
          granularity: 'day',
          dateRange: ['2024-01-01', '2024-01-03'],
          fillMissingDates: true
        }],
        fillMissingDatesValue: null
      }

      const result = await testExecutor.executeQuery(query as any)

      // Should have 3 days
      expect(result.data).toHaveLength(3)

      // Gaps should be filled with null
      for (const row of result.data) {
        const count = row['Productivity.recordCount']
        // Value should be either a number (real data) or null (filled)
        expect(count === null || typeof count === 'number').toBe(true)
      }
    })

    it('should fill gaps within dimension groups', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.totalLinesOfCode'])
        .dimensions(['Employees.departmentId'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'day',
          dateRange: ['2024-01-01', '2024-01-03'],
          fillMissingDates: true
        }])
        .build()

      const result = await testExecutor.executeQuery(query)

      // Group by departmentId and verify each group has 3 days
      const byDepartment = new Map<string, any[]>()
      for (const row of result.data) {
        const deptId = String(row['Employees.departmentId'])
        if (!byDepartment.has(deptId)) {
          byDepartment.set(deptId, [])
        }
        byDepartment.get(deptId)!.push(row)
      }

      // Each department should have exactly 3 days of data
      for (const [, rows] of byDepartment) {
        expect(rows).toHaveLength(3)
      }
    })

    it('should handle monthly granularity gap filling', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'month',
          dateRange: ['2024-01-01', '2024-06-30'],
          fillMissingDates: true
        }])
        .order({ 'Productivity.date': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have 6 months
      expect(result.data).toHaveLength(6)
    })

    it('should handle weekly granularity gap filling', async () => {
      const period = { dimension: 'Productivity.date', dateRange: ['2024-01-01', '2024-01-28'] }
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{ ...period, granularity: 'week', fillMissingDates: true }])
        .order({ 'Productivity.date': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)
      const total = await testExecutor.executeQuery({ measures: query.measures, timeDimensions: [period] })

      expect(result.data).toHaveLength(4)
      expect(total.data).toHaveLength(1)

      // A nonzero sum can still miss Monday rows assigned to the preceding week.
      const totalRecords = result.data.reduce(
        (sum, row) => sum + Number(row['Productivity.recordCount'] ?? 0),
        0
      )
      expect(totalRecords).toBeGreaterThan(0)
      expect(totalRecords).toBe(Number(total.data[0]['Productivity.recordCount']))
    })

    it('should handle yearly granularity gap filling', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'year',
          dateRange: ['2022-01-01', '2024-12-31'],
          fillMissingDates: true
        }])
        .order({ 'Productivity.date': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have 3 years
      expect(result.data).toHaveLength(3)
    })

    describe('with a filter on a measure', () => {
      const months = { dimension: 'Productivity.date', granularity: 'month' as const, dateRange: ['2024-01-01', '2024-06-30'] }
      const byMonth = (rows: Record<string, unknown>[], measure = 'Productivity.recordCount') =>
        rows.map(row => [new Date(row['Productivity.date'] as string).toISOString().slice(0, 7), Number(row[measure])])
      const monthsOf = (result: QueryResult) => byMonth(result.data).map(([month]) => month)

      // Every month's count from one cube, with no filter and no filling.
      const monthlyCounts = async () => byMonth((await testExecutor.executeQuery({
        measures: ['Productivity.recordCount'],
        timeDimensions: [months],
        order: { 'Productivity.date': 'asc' }
      })).data)

      const filteredBy = (fewest: number, measures = ['Productivity.recordCount'], fillMissingDates?: boolean): SemanticQuery => ({
        measures,
        timeDimensions: [{ ...months, ...(fillMissingDates !== undefined && { fillMissingDates }) }],
        filters: [{ member: 'Productivity.recordCount', operator: 'gt', values: [fewest] }],
        order: { 'Productivity.date': 'asc' }
      })

      it('returns only the months that pass the filter, not a 0 for a month that had records', async () => {
        const counts = await monthlyCounts()
        // Every month has records, so a month missing from the answer failed the filter.
        expect(counts.map(([month]) => month)).toEqual(['2024-01', '2024-02', '2024-03', '2024-04', '2024-05', '2024-06'])
        const fewest = Math.min(...counts.map(([, count]) => Number(count)))
        const passing = counts.filter(([, count]) => Number(count) > fewest)
        expect(passing.length).toBeLessThan(counts.length)

        const filled = await testExecutor.executeQuery(filteredBy(fewest, undefined, true))
        expect(byMonth(filled.data)).toEqual(passing)

        // Control: the same answer without fillMissingDates.
        expect(byMonth((await testExecutor.executeQuery(filteredBy(fewest))).data)).toEqual(passing)
      })

      it('skips filling when the filtered measure is not selected', async () => {
        const counts = await monthlyCounts()
        const fewest = Math.min(...counts.map(([, count]) => Number(count)))
        const passing = counts.filter(([, count]) => Number(count) > fewest).map(([month]) => month)

        const result = await testExecutor.executeQuery(filteredBy(fewest, ['Productivity.totalLinesOfCode'], true))
        expect(monthsOf(result)).toEqual(passing)
      })

      it('keeps charts from filling the months the filter removed', async () => {
        const counts = await monthlyCounts()
        const fewest = Math.min(...counts.map(([, count]) => Number(count)))
        const passing = counts.filter(([, count]) => Number(count) > fewest).map(([month]) => month)

        for (const measures of [['Productivity.recordCount'], ['Productivity.totalLinesOfCode']]) {
          // A chart fills by default from the rows, query and annotation the server returns.
          const query = filteredBy(fewest, measures)
          const result = await testExecutor.executeQuery(query)
          expect(byMonth(fillChartRows(result.data, query, result.annotation), measures[0]).map(([month]) => month)).toEqual(passing)
          expect(fillChartRows(result.data, query, result.annotation, { fillMissingDates: true })).toEqual(result.data)
        }
      })

      it('still fills the empty months when the filters test only dimensions', async () => {
        // The data starts in 2024, so November and December 2023 have no records.
        const query = (fillMissingDates?: boolean): SemanticQuery => ({
          measures: ['Productivity.recordCount'],
          timeDimensions: [{ ...months, dateRange: ['2023-11-01', '2024-02-29'], ...(fillMissingDates !== undefined && { fillMissingDates }) }],
          filters: [{ member: 'Productivity.linesOfCode', operator: 'gt', values: [0] }],
          order: { 'Productivity.date': 'asc' }
        })
        const observed = byMonth((await testExecutor.executeQuery(query())).data)
        expect(observed.map(([month]) => month)).toEqual(['2024-01', '2024-02'])

        expect(byMonth((await testExecutor.executeQuery(query(true))).data))
          .toEqual([['2023-11', 0], ['2023-12', 0], ...observed])
      })
    })
  })

  describe('Edge Cases', () => {
    it('should handle single day date range', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'day',
          dateRange: ['2024-01-15', '2024-01-15'],
          fillMissingDates: true
        }])
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.data).toHaveLength(1)
    })

    it('should handle empty result set', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'day',
          dateRange: ['2030-01-01', '2030-01-03'], // Future dates - no data
          fillMissingDates: true
        }])
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should still fill gaps even with no real data
      expect(result.data).toHaveLength(3)
      for (const row of result.data) {
        expect(row['Productivity.recordCount']).toBe(0)
      }
    })

    it('should preserve original data when no gaps exist', async () => {
      // Query for a range where data exists for all days
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'month',
          dateRange: ['2024-01-01', '2024-01-31'],
          fillMissingDates: true
        }])
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have exactly 1 month bucket
      expect(result.data).toHaveLength(1)
    })

    it('should handle quarter granularity gap filling', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Productivity.recordCount'])
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'quarter',
          dateRange: ['2024-01-01', '2024-12-31'],
          fillMissingDates: true
        }])
        .order({ 'Productivity.date': 'asc' })
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have 4 quarters
      expect(result.data).toHaveLength(4)
    })
  })
})
