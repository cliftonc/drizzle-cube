import { useCallback, useEffect, useState } from 'react'
import type { ChartDataState, ChartProps } from '../types.js'
import { useDashboardUsage, type DashboardDataState } from './DashboardUsageContext.js'

interface DashboardResultReportOptions {
  /** Key of the effective query passed to the self-loading chart. */
  queryKey: string | null
  /** Type of the mounted self-loading chart, or null when no such chart is rendered. */
  selfLoadingChart: string | null
  /** What the portlet's query state means for the view; not read for a chart that loads its own data */
  queryDataState: DashboardDataState
}

interface OwnDataReport {
  chart: string | null
  queryKey: string | null
  generation: number
  state: DashboardDataState
}

/**
 * Tells the dashboard's visit while a card shows a usable result. Returns the
 * `onDataStateChange` for a chart that loads its own data on a dashboard, and
 * undefined otherwise.
 */
export function useDashboardResultReport({
  queryKey,
  selfLoadingChart,
  queryDataState
}: DashboardResultReportOptions): ChartProps['onDataStateChange'] {
  // On a dashboard's grid or mobile layout, the card tells the dashboard's
  // visit when it shows a usable result; elsewhere this is null.
  const dashboardUsage = useDashboardUsage()

  // Each report belongs to a rendered chart and query. A chart that remounts
  // with the same query still needs to report its own result.
  const [ownDataReport, setOwnDataReport] = useState<OwnDataReport>(() => ({
    chart: selfLoadingChart, queryKey, generation: 0, state: null
  }))
  const current = ownDataReport.chart === selfLoadingChart && ownDataReport.queryKey === queryKey
  if (!current) {
    setOwnDataReport({ chart: selfLoadingChart, queryKey, generation: ownDataReport.generation + 1, state: null })
  }
  const generation = ownDataReport.generation
  const handleDataStateChange = useCallback((change: { state: ChartDataState }) => {
    setOwnDataReport(prev => prev.generation === generation && prev.state !== change.state
      ? { ...prev, state: change.state }
      : prev)
  }, [generation])

  // Count toward the dashboard's view only while the card shows a usable result
  const dataState: DashboardDataState = selfLoadingChart !== null
    ? (current ? ownDataReport.state : null)
    : queryDataState
  useEffect(() => {
    if (!dashboardUsage || dataState !== 'usable') return
    return dashboardUsage.addUsableResult()
  }, [dashboardUsage, dataState])

  return selfLoadingChart !== null && dashboardUsage ? handleDataStateChange : undefined
}
