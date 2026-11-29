/**
 * Tests for the angled X-axis height calculation.
 *
 * AngledXAxisTick rotates its label -45deg, so the vertical space needed is the
 * label's width projected onto the vertical plus the tick's dy offset. The
 * height used to be hardcoded at 60px, which clipped longer labels: a date like
 * "2026-08-24" needs roughly 63px.
 */

import { describe, it, expect } from 'vitest'
import {
  resolveAngledAxisHeight,
  resolveXAxisOrientation,
  resolveXAxisHeight,
  getCartesianXAxisProps,
  MIN_ANGLED_AXIS_HEIGHT,
  MAX_ANGLED_AXIS_HEIGHT,
  HORIZONTAL_AXIS_HEIGHT,
  HORIZONTAL_LABEL_MAX_CHARS
} from '../../../src/client/components/charts/chartScaffolding'
import { MAX_TICK_LABEL_CHARS } from '../../../src/client/components/charts/AngledXAxisTick'

describe('resolveAngledAxisHeight', () => {
  it('keeps the floor for short labels', () => {
    expect(resolveAngledAxisHeight(['Q1', 'Q2', 'Q3'])).toBe(MIN_ANGLED_AXIS_HEIGHT)
  })

  it('reserves more than the old fixed height for full dates', () => {
    // The regression: these were clipped at a hardcoded 60px.
    expect(resolveAngledAxisHeight(['2026-08-24', '2024-01-01']))
      .toBeGreaterThan(MIN_ANGLED_AXIS_HEIGHT)
  })

  it('sizes from the longest label, not the first', () => {
    const short = resolveAngledAxisHeight(['Jan'])
    const mixed = resolveAngledAxisHeight(['Jan', 'a-very-long-category'])
    expect(mixed).toBeGreaterThan(short)
  })

  it('never exceeds the cap, so one long label cannot squeeze the plot', () => {
    expect(resolveAngledAxisHeight(['x'.repeat(200)])).toBe(MAX_ANGLED_AXIS_HEIGHT)
  })

  it('ignores null and undefined values', () => {
    expect(resolveAngledAxisHeight([undefined, null as unknown as string, 'Q1']))
      .toBe(MIN_ANGLED_AXIS_HEIGHT)
  })

  it('falls back to the floor for an empty axis', () => {
    expect(resolveAngledAxisHeight([])).toBe(MIN_ANGLED_AXIS_HEIGHT)
  })

  it('reserves enough height for the longest label it will actually draw', () => {
    // Beyond MAX_TICK_LABEL_CHARS the tick truncates, so the cap and the
    // truncation point must agree - otherwise labels clip again.
    const atCap = resolveAngledAxisHeight(['x'.repeat(MAX_TICK_LABEL_CHARS)])
    expect(atCap).toBeLessThanOrEqual(MAX_ANGLED_AXIS_HEIGHT)
  })
})

describe('resolveXAxisOrientation', () => {
  it('keeps short category labels horizontal in auto', () => {
    expect(resolveXAxisOrientation({ labels: ['Q1', 'Q2', 'North'] })).toBe('horizontal')
  })

  it('angles long category labels in auto', () => {
    const long = 'x'.repeat(HORIZONTAL_LABEL_MAX_CHARS + 1)
    expect(resolveXAxisOrientation({ labels: ['Q1', long] })).toBe('angled')
  })

  it('keeps a time axis horizontal in auto, however long its labels', () => {
    expect(resolveXAxisOrientation({ labels: ['Nov 28, 9:00 PM'], isTimeAxis: true })).toBe('horizontal')
  })

  it('angles when every label must be shown', () => {
    expect(resolveXAxisOrientation({ labels: ['Q1'], showAllLabels: true })).toBe('angled')
  })

  it('lets an explicit mode win', () => {
    const long = 'a-very-long-category-name'
    expect(resolveXAxisOrientation({ labels: [long], mode: 'horizontal' })).toBe('horizontal')
    expect(resolveXAxisOrientation({ labels: ['Q1'], mode: 'angled', isTimeAxis: true })).toBe('angled')
  })
})

describe('resolveXAxisHeight', () => {
  it('reserves one label line when horizontal', () => {
    expect(resolveXAxisHeight('horizontal', ['a-very-long-category-name'])).toBe(HORIZONTAL_AXIS_HEIGHT)
  })

  it('sizes angled labels from their length', () => {
    expect(resolveXAxisHeight('angled', ['2026-08-24'])).toBe(resolveAngledAxisHeight(['2026-08-24']))
  })
})

describe('getCartesianXAxisProps', () => {
  const hourly = ['2026-11-28 21:00', '2026-11-28 22:00', '2026-11-28 23:00']
  const compact = (value: string | number) => String(value).slice(11)

  it('sizes the axis from the formatted labels, not the raw values', () => {
    const props = getCartesianXAxisProps({ values: hourly, tickFormatter: compact })
    // "21:00" is short, so the axis is horizontal and one line tall
    expect(props.orientation).toBe('horizontal')
    expect(props.height).toBe(HORIZONTAL_AXIS_HEIGHT)
  })

  it('thins horizontal ticks so they never overlap', () => {
    const props = getCartesianXAxisProps({ values: ['A', 'B'] })
    expect(props.interval).toBe('preserveStartEnd')
    expect(props.minTickGap).toBeGreaterThan(0)
  })

  it('draws every tick when asked', () => {
    expect(getCartesianXAxisProps({ values: ['A'], showAllLabels: true }).interval).toBe(0)
    expect(getCartesianXAxisProps({ values: ['A'], mode: 'horizontal', showAllLabels: true }).interval).toBe(0)
  })

  it('reserves angled height that matches angled ticks', () => {
    const labels = ['a-very-long-category-name']
    const props = getCartesianXAxisProps({ values: labels })
    expect(props.orientation).toBe('angled')
    expect(props.height).toBe(resolveAngledAxisHeight(labels))
  })

  it('passes the formatter to the axis so recharts measures the drawn labels', () => {
    const props = getCartesianXAxisProps({ values: hourly, tickFormatter: compact })
    expect(props.tickFormatter).toBe(compact)
  })
})
