import { useCallback, useEffect, useState } from 'react'
import type { ChartDataState, ChartProps } from '../types.js'
import { useDashboardUsage, type DashboardDataState } from './DashboardUsageContext.js'

interface DashboardResultReportOptions {
  /** The portlet's query, which a self-loading chart's report belongs to */
  query: string
  /** Whether the chart loads its own data and reports it through `onDataStateChange` */
  fetchesOwnData: boolean
  /** What the portlet's query state means for the view; not read for a chart that loads its own data */
  queryDataState: DashboardDataState
}

/**
 * Tells the dashboard's visit while a card shows a usable result. Returns the
 * `onDataStateChange` for a chart that loads its own data on a dashboard, and
 * undefined otherwise.
 */
export function useDashboardResultReport({
  query,
  fetchesOwnData,
  queryDataState
}: DashboardResultReportOptions): ChartProps['onDataStateChange'] {
  // On a dashboard's grid or mobile layout, the card tells the dashboard's
  // visit when it shows a usable result; elsewhere this is null.
  const dashboardUsage = useDashboardUsage()

  // A chart that loads its own data reports it. Each report belongs to the
  // query the chart had when it reported, so after a query change only a
  // report about the new query counts.
  const [ownDataReport, setOwnDataReport] = useState<{ query: string; state: ChartDataState } | null>(null)
  const handleDataStateChange = useCallback((change: { state: ChartDataState }) => {
    setOwnDataReport(prev => prev && prev.query === query && prev.state === change.state ? prev : { query, state: change.state })
  }, [query])

  // Count toward the dashboard's view only while the card shows a usable result
  const dataState: DashboardDataState = fetchesOwnData
    ? (ownDataReport?.query === query ? ownDataReport.state : null)
    : queryDataState
  useEffect(() => {
    if (!dashboardUsage || dataState !== 'usable') return
    return dashboardUsage.addUsableResult()
  }, [dashboardUsage, dataState])

  return fetchesOwnData && dashboardUsage ? handleDataStateChange : undefined
}
