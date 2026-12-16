/**
 * Tests for the portlet minimum-height exemption.
 *
 * The 200px floor stops a chart collapsing, but it overflows a card shorter
 * than that — content centred in the oversized box then renders near the bottom
 * and clips. Charts that are short by design opt out.
 */

import { describe, it, expect } from 'vitest'
import { hasIntrinsicChartHeight } from '../../../../src/client/components/analyticsPortlet/intrinsicChartHeight'

describe('hasIntrinsicChartHeight', () => {
  it('exempts chart types that size to their content', () => {
    expect(hasIntrinsicChartHeight('markdown')).toBe(true)
    expect(hasIntrinsicChartHeight('proportionBar')).toBe(true)
  })

  it('exempts KPI charts, which fit a short box on their own', () => {
    expect(hasIntrinsicChartHeight('kpiNumber')).toBe(true)
    expect(hasIntrinsicChartHeight('kpiDelta')).toBe(true)
  })

  it('keeps the floor for ordinary charts', () => {
    expect(hasIntrinsicChartHeight('bar')).toBe(false)
    expect(hasIntrinsicChartHeight('line')).toBe(false)
    expect(hasIntrinsicChartHeight('table')).toBe(false)
  })

  it('keeps the floor for a chart that is not a KPI', () => {
    expect(hasIntrinsicChartHeight('area')).toBe(false)
    expect(hasIntrinsicChartHeight('pie')).toBe(false)
  })
})
