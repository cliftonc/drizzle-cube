import { useMemo } from 'react'
import { USAGE_EVENT_ATTRIBUTE } from '../../shared/usage-events/catalog.js'
import type { ChartProps } from '../types.js'
import { useDashboardUsage, type DashboardVisitEventSend } from './DashboardUsageContext.js'

type ExportReport = NonNullable<ChartProps['onExported']>

/** How a dashboard card reports its exports as `portlet.export` events. */
export interface PortletExportReporting {
  /** The chart's `onExported`: each call sends one event, with the credentials in effect when the chart reports it. */
  onExported: ExportReport
  /**
   * For the card's built-in Download. Called when the viewer clicks, it returns
   * where to report the finished export, so the event keeps the credentials of
   * the click even when the file takes a while to write.
   */
  startExport: () => ExportReport
}

function reportTo(send: DashboardVisitEventSend, portletId: string): ExportReport {
  return ({ format, rowCount }) => send('portlet.export', {
    [USAGE_EVENT_ATTRIBUTE.portletId]: portletId,
    [USAGE_EVENT_ATTRIBUTE.exportFormat]: format,
    [USAGE_EVENT_ATTRIBUTE.exportRowCount]: rowCount
  })
}

/**
 * The export reporting of a dashboard card: each export sends one
 * `portlet.export` for the card in the dashboard's visit. Undefined where the
 * dashboard has no visit, such as a dashboard without a `dashboardId`.
 */
export function usePortletExported(portletId: string): PortletExportReporting | undefined {
  const dashboardUsage = useDashboardUsage()
  return useMemo(() => {
    if (!dashboardUsage) return undefined
    return {
      onExported: reportTo((name, attributes) => dashboardUsage.emit(name, attributes), portletId),
      startExport: () => reportTo(dashboardUsage.bind(), portletId)
    }
  }, [dashboardUsage, portletId])
}
