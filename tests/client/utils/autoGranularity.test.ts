/**
 * Auto granularity (features.autoGranularity): granularity from the span of
 * the effective date range, applied at query time only.
 */

import { describe, it, expect } from 'vitest'
import {
  applyAutoGranularity,
  dateRangeSpanMs,
  granularityForSpan,
  hintSpanMs
} from '../../../src/client/utils/autoGranularity'
import type { CubeQuery } from '../../../src/client/types'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

describe('granularityForSpan', () => {
  it.each([
    [15 * MINUTE, 'minute'],
    [2 * HOUR, 'minute'],
    [2 * HOUR + 1, 'hour'],
    [2 * DAY, 'hour'],
    [2 * DAY + 1, 'day'],
    [60 * DAY, 'day'],
    [60 * DAY + 1, 'week'],
    [366 * DAY, 'week'],
    [366 * DAY + 1, 'month'],
    [5 * 366 * DAY, 'month']
  ])('maps a span of %d ms to %s', (span, granularity) => {
    expect(granularityForSpan(span)).toBe(granularity)
  })
})

describe('dateRangeSpanMs', () => {
  it('reads a pair of date-times as given', () => {
    expect(dateRangeSpanMs(['2026-11-28T21:00:00Z', '2026-11-28T21:15:00Z'])).toBe(15 * MINUTE)
  })

  it('reads a date-only end as the end of that day', () => {
    expect(dateRangeSpanMs(['2026-11-01', '2026-11-01'])).toBe(DAY - 1)
  })

  it('reads relative expressions', () => {
    expect(granularityForSpan(dateRangeSpanMs('today')!)).toBe('hour')
    expect(granularityForSpan(dateRangeSpanMs('last 30 days')!)).toBe('day')
    expect(granularityForSpan(dateRangeSpanMs('last 12 months')!)).toBe('week')
  })

  it('gives null for what it cannot read', () => {
    expect(dateRangeSpanMs(undefined)).toBeNull()
    expect(dateRangeSpanMs('sometime soon')).toBeNull()
    expect(dateRangeSpanMs(['nope', 'never'])).toBeNull()
    expect(dateRangeSpanMs(['2026-11-02', '2026-11-01'])).toBeNull()
  })
})

describe('hintSpanMs', () => {
  it('reads from and to', () => {
    expect(hintSpanMs({ from: '2026-11-28T21:00:00Z', to: '2026-11-28T21:15:00Z' })).toBe(15 * MINUTE)
  })

  it('gives null for a missing, unreadable or reversed hint', () => {
    expect(hintSpanMs(undefined)).toBeNull()
    expect(hintSpanMs({ from: 'x', to: '2026-11-28T21:15:00Z' })).toBeNull()
    expect(hintSpanMs({ from: '2026-11-28T21:15:00Z', to: '2026-11-28T21:00:00Z' })).toBeNull()
  })
})

describe('applyAutoGranularity', () => {
  const fifteenMinutes = { from: '2026-11-28T21:00:00Z', to: '2026-11-28T21:15:00Z' }

  it('uses the host hint when the query has no range', () => {
    const query: CubeQuery = {
      measures: ['Logs.count'],
      timeDimensions: [{ dimension: 'Logs.timestamp', granularity: 'hour' }]
    }

    expect(applyAutoGranularity(query, fifteenMinutes).timeDimensions).toEqual([
      { dimension: 'Logs.timestamp', granularity: 'minute' }
    ])
  })

  it("prefers the time dimension's own range to the hint", () => {
    const query: CubeQuery = {
      measures: ['Logs.count'],
      timeDimensions: [{ dimension: 'Logs.timestamp', granularity: 'hour', dateRange: 'last 30 days' }]
    }

    expect(applyAutoGranularity(query, fifteenMinutes).timeDimensions?.[0].granularity).toBe('day')
  })

  it('uses an inDateRange filter on the same member', () => {
    const query: CubeQuery = {
      measures: ['Logs.count'],
      timeDimensions: [{ dimension: 'Logs.timestamp', granularity: 'day' }],
      filters: [{
        member: 'Logs.timestamp',
        operator: 'inDateRange',
        values: ['2026-11-28T20:00:00Z', '2026-11-28T21:00:00Z']
      }]
    }

    expect(applyAutoGranularity(query).timeDimensions?.[0].granularity).toBe('minute')
  })

  it('uses the first comparison period', () => {
    const query: CubeQuery = {
      measures: ['Logs.count'],
      timeDimensions: [{
        dimension: 'Logs.timestamp',
        granularity: 'month',
        compareDateRange: ['last 7 days', ['2026-01-01', '2026-01-07']]
      }]
    }

    expect(applyAutoGranularity(query).timeDimensions?.[0].granularity).toBe('day')
  })

  it('leaves time dimensions without a granularity alone', () => {
    const query: CubeQuery = {
      measures: ['Logs.count'],
      timeDimensions: [{ dimension: 'Logs.timestamp', dateRange: 'last 7 days' }]
    }

    expect(applyAutoGranularity(query, fifteenMinutes)).toBe(query)
  })

  it('returns the same query when there is no range or nothing changes', () => {
    const noRange: CubeQuery = {
      measures: ['Logs.count'],
      timeDimensions: [{ dimension: 'Logs.timestamp', granularity: 'hour' }]
    }
    const alreadyMinute: CubeQuery = {
      measures: ['Logs.count'],
      timeDimensions: [{ dimension: 'Logs.timestamp', granularity: 'minute' }]
    }

    expect(applyAutoGranularity(noRange)).toBe(noRange)
    expect(applyAutoGranularity(alreadyMinute, fifteenMinutes)).toBe(alreadyMinute)
  })

  it('does not change the query it was given', () => {
    const query: CubeQuery = {
      measures: ['Logs.count'],
      timeDimensions: [{ dimension: 'Logs.timestamp', granularity: 'hour' }]
    }
    const before = JSON.parse(JSON.stringify(query))

    applyAutoGranularity(query, fifteenMinutes)

    expect(query).toEqual(before)
  })
})
