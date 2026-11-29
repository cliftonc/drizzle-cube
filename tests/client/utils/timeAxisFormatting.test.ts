/**
 * Compact time-axis tick labels: granularity, day and year boundaries, locale.
 */

import { describe, it, expect } from 'vitest'
import {
  parseTimeAxisLabel,
  buildTimeAxisContext,
  createTimeAxisTickFormatter
} from '../../../src/client/utils/timeAxisFormatting'
import { formatTimeValue } from '../../../src/client/utils/chartUtils'

/** Hourly labels as the chart rows carry them (`2026-11-28 21:00`). */
function hourlyLabels(startIso: string, hours: number): string[] {
  const start = Date.parse(startIso)
  return Array.from({ length: hours }, (_, i) =>
    formatTimeValue(new Date(start + i * 3600_000).toISOString(), 'hour')
  )
}

/** Format every value in order, as recharts does when it draws all ticks. */
function formatAll(values: string[], options: Parameters<typeof createTimeAxisTickFormatter>[1]) {
  const format = createTimeAxisTickFormatter(values, options)
  if (!format) throw new Error('expected a time formatter')
  return values.map((v, i) => format(v, i))
}

describe('parseTimeAxisLabel', () => {
  it('reads each formatTimeValue shape back to a UTC date', () => {
    expect(parseTimeAxisLabel('2026')?.shape).toBe('year')
    expect(parseTimeAxisLabel('2026-Q4')?.date.toISOString()).toBe('2026-10-01T00:00:00.000Z')
    expect(parseTimeAxisLabel('2026-11')?.shape).toBe('month')
    expect(parseTimeAxisLabel('2026-11-28')?.shape).toBe('day')
    expect(parseTimeAxisLabel('2026-11-28 21:00')?.date.toISOString()).toBe('2026-11-28T21:00:00.000Z')
    expect(parseTimeAxisLabel('2026-11-28 21:05')?.shape).toBe('minute')
  })

  it('reads raw timestamps', () => {
    expect(parseTimeAxisLabel('2026-11-28T21:00:00.000Z')?.shape).toBe('hour')
    expect(parseTimeAxisLabel('2026-11-28 00:00:00+00')?.shape).toBe('day')
  })

  it('rejects category values', () => {
    expect(parseTimeAxisLabel('Electronics')).toBeNull()
    expect(parseTimeAxisLabel('')).toBeNull()
    expect(parseTimeAxisLabel(undefined)).toBeNull()
  })
})

describe('buildTimeAxisContext', () => {
  it('is null when any value is not a time', () => {
    expect(buildTimeAxisContext(['2026-11-28', 'North'])).toBeNull()
    expect(buildTimeAxisContext([])).toBeNull()
  })

  it('prefers the query granularity over the label shape', () => {
    expect(buildTimeAxisContext(['2026-11-23', '2026-11-30'], 'week')?.granularity).toBe('week')
    expect(buildTimeAxisContext(['2026-11-23', '2026-11-30'])?.granularity).toBe('day')
  })

  it('records whether the data crosses a day or a year', () => {
    const sameDay = buildTimeAxisContext(['2026-11-28 01:00', '2026-11-28 23:00'], 'hour')
    expect(sameDay).toMatchObject({ spansDays: false, spansYears: false })
    const acrossYear = buildTimeAxisContext(['2026-12-31 23:00', '2027-01-01 01:00'], 'hour')
    expect(acrossYear).toMatchObject({ spansDays: true, spansYears: true })
  })
})

describe('createTimeAxisTickFormatter', () => {
  it('returns undefined for a category axis', () => {
    expect(createTimeAxisTickFormatter(['North', 'South'])).toBeUndefined()
  })

  it('shows only the time for hours within one day', () => {
    const labels = hourlyLabels('2026-11-28T00:00:00Z', 24)
    const ticks = formatAll(labels, { granularity: 'hour', locale: 'en-GB' })
    expect(ticks[0]).toBe('00:00')
    expect(ticks[21]).toBe('21:00')
  })

  it('shows the date only where the day changes across a 24h window', () => {
    const labels = hourlyLabels('2026-11-28T21:00:00Z', 24)
    const ticks = formatAll(labels, { granularity: 'hour', locale: 'en-GB' })
    expect(ticks[0]).toBe('28 Nov, 21:00') // first tick: date and time
    expect(ticks[1]).toBe('22:00')
    expect(ticks[3]).toBe('29 Nov') // midnight: the date alone
    expect(ticks[6]).toBe('03:00')
  })

  it('carries the date from the previous drawn tick when recharts thins ticks', () => {
    const labels = hourlyLabels('2026-11-28T21:00:00Z', 24)
    const format = createTimeAxisTickFormatter(labels, { granularity: 'hour', locale: 'en-GB' })!
    // Drawn ticks every 6 hours: 21:00, 03:00 (next day), 09:00, 15:00
    const drawn = [labels[0], labels[6], labels[12], labels[18]].map((v, i) => format(v, i))
    expect(drawn).toEqual(['28 Nov, 21:00', '29 Nov, 03:00', '09:00', '15:00'])
  })

  it('formats day, week, month, quarter and year granularities', () => {
    expect(formatAll(['2026-11-28', '2026-11-29'], { granularity: 'day', locale: 'en-GB' }))
      .toEqual(['28 Nov', '29 Nov'])
    expect(formatAll(['2026-11-23', '2026-11-30'], { granularity: 'week', locale: 'en-GB' }))
      .toEqual(['23 Nov', '30 Nov'])
    expect(formatAll(['2026-11', '2026-12', '2027-01'], { granularity: 'month', locale: 'en-GB' }))
      .toEqual(['Nov 2026', 'Dec', 'Jan 2027'])
    expect(formatAll(['2026-Q3', '2026-Q4'], { granularity: 'quarter', locale: 'en-GB' }))
      .toEqual(['Q3 2026', 'Q4 2026'])
    expect(formatAll(['2025', '2026'], { granularity: 'year', locale: 'en-GB' }))
      .toEqual(['2025', '2026'])
  })

  it('adds the year to day ticks only where it changes, when the data spans years', () => {
    expect(formatAll(['2026-12-31', '2027-01-01', '2027-01-02'], { granularity: 'day', locale: 'en-GB' }))
      .toEqual(['31 Dec 2026', '1 Jan 2027', '2 Jan'])
  })

  it('uses the translated quarter template', () => {
    const ticks = formatAll(['2026-Q4'], {
      granularity: 'quarter',
      formatQuarter: (q, year) => `K${q} ${year}`
    })
    expect(ticks).toEqual(['K4 2026'])
  })

  it('follows the locale for month names and the clock', () => {
    const labels = hourlyLabels('2026-11-28T21:00:00Z', 4)
    expect(formatAll(labels, { granularity: 'hour', locale: 'en-US' }))
      .toEqual(['Nov 28, 9:00 PM', '10:00 PM', '11:00 PM', 'Nov 29'])
    expect(formatAll(['2026-11-28', '2026-11-29'], { granularity: 'day', locale: 'nl-NL' }))
      .toEqual(['28 nov', '29 nov'])
  })

  it('falls back to en-GB for an invalid locale tag', () => {
    expect(formatAll(['2026-11-28'], { granularity: 'day', locale: 'not a locale!' }))
      .toEqual(['28 Nov'])
  })

  it('formats in UTC, not the viewer clock', () => {
    // 23:00 UTC must not roll over to the next day in a later timezone.
    expect(formatAll(['2026-11-28 23:00'], { granularity: 'hour', locale: 'en-GB' }))
      .toEqual(['23:00'])
  })
})
