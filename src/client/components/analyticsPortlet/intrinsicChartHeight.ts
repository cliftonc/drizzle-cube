import type { ChartType } from '../../types.js'

/**
 * Chart types that size themselves to their content rather than filling the
 * portlet. Everything else gets a 200px floor so a chart cannot collapse.
 */
const INTRINSIC_HEIGHT_CHART_TYPES: ChartType[] = ['markdown', 'proportionBar']

/**
 * KPI chart types. They set their own min height for the default layout, and
 * show the compact layout in a box that is shorter than that. The portlet floor
 * would hide that short box from them, so they are exempt in every layout.
 */
const KPI_CHART_TYPES: ChartType[] = ['kpiNumber', 'kpiDelta']

/**
 * Should this chart be exempt from the portlet's minimum height?
 *
 * The floor overflows a card shorter than 200px, and content centred inside the
 * oversized box then renders near the bottom and clips — so charts that are
 * short by design, or that fit a short box on their own, opt out of it.
 */
export function hasIntrinsicChartHeight(chartType: ChartType): boolean {
  return INTRINSIC_HEIGHT_CHART_TYPES.includes(chartType) || KPI_CHART_TYPES.includes(chartType)
}
