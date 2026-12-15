import { useCallback, useEffect, useRef } from 'react'
import type { DashboardFilter, PortletConfig } from '../types.js'
import { DAY_MS, dateRangeSpanMs, simpleFilterDateRange } from '../utils/autoGranularity.js'
import { mappingIncludesFilter } from '../utils/filterUtils.js'
import { useDashboardUsage, type DashboardUsage, type DashboardVisitEventSend } from './DashboardUsageContext.js'
import type { UsageEventAttributes } from '../providers/UsageEventsProvider.js'
import { USAGE_EVENT_ATTRIBUTE, USAGE_EVENT_LIMITS } from '../../shared/usage-events/catalog.js'
import { isUsageEventToken } from '../../shared/usage-events/validate.js'

/**
 * How long a filter change waits for another change to the same filter before
 * its `dashboard.filter_change` goes out, so typing a value sends one event.
 */
export const FILTER_CHANGE_SETTLE_MS = 1000

/** A filter change whose event waits for the filter to settle. */
interface PendingFilterChange {
  filterId: string
  /** The visit the change happened in. */
  usage: DashboardUsage
  /** Sends the event in that visit with the credentials of the viewer's request, even after the bar moves on. */
  send: DashboardVisitEventSend
  attributes: UsageEventAttributes
  timer: ReturnType<typeof setTimeout>
}

/**
 * The `dashboard.filter_change` attributes of a requested filter, or null for a
 * group filter, which the event can't describe. The universal time filter has
 * no cube member of its own, so its event leaves the member out. They hold the
 * number of values and the length of a date range in days, never the values or
 * dates themselves. The reached portlets
 * are those whose mapping includes the filter, in dashboard order; an ID the
 * catalog would refuse is left out, and so is any past its list limit, so the
 * event is never dropped for them.
 */
function filterChangeAttributes(changed: DashboardFilter, portlets: readonly PortletConfig[]): UsageEventAttributes | null {
  if (!('member' in changed.filter)) return null
  const filter = changed.filter
  const range = filter.operator === 'inDateRange' ? simpleFilterDateRange(filter) : undefined
  const values = range === undefined ? (filter.values ?? []) : Array.isArray(range) ? range : [range]
  const spanMs = range === undefined ? null : dateRangeSpanMs(range)
  const portletIds = portlets
    .filter(portlet => mappingIncludesFilter(portlet.dashboardFilterMapping, changed.id))
    .map(portlet => portlet.id)
    .filter(isUsageEventToken)
    .slice(0, USAGE_EVENT_LIMITS.maxListItems)
  return {
    ...(!changed.isUniversalTime && { [USAGE_EVENT_ATTRIBUTE.filterMember]: filter.member }),
    [USAGE_EVENT_ATTRIBUTE.filterOperator]: filter.operator,
    [USAGE_EVENT_ATTRIBUTE.filterValueCount]: values.length,
    ...(spanMs !== null && { [USAGE_EVENT_ATTRIBUTE.filterRangeDays]: Math.ceil(spanMs / DAY_MS) }),
    [USAGE_EVENT_ATTRIBUTE.filterPortletIds]: portletIds
  }
}

// Bind before notifying the host, which may synchronously switch workspaces.
// Only schedule the report once the host callback has returned.
export function useFilterChangeReport(isEditMode: boolean, portlets: readonly PortletConfig[]) {
  const usage = useDashboardUsage()
  // The latest change whose event is waiting for its filter to settle
  const pendingChange = useRef<PendingFilterChange | null>(null)

  const sendPendingChange = useCallback(() => {
    const pending = pendingChange.current
    if (!pending) return
    pendingChange.current = null
    clearTimeout(pending.timer)
    pending.send('dashboard.filter_change', pending.attributes)
  }, [])

  // A change still waiting when the bar unmounts goes out at once
  useEffect(() => sendPendingChange, [sendPendingChange])

  return useCallback((changed: DashboardFilter) => {
    if (isEditMode || !usage) return
    const send = usage.bind()
    return () => {
      const attributes = filterChangeAttributes(changed, portlets)
      if (!attributes) return
      const pending = pendingChange.current
      if (pending) {
        if (pending.filterId !== changed.id || pending.usage !== usage) sendPendingChange()
        else clearTimeout(pending.timer)
      }
      pendingChange.current = {
        filterId: changed.id, usage, send, attributes,
        timer: setTimeout(sendPendingChange, FILTER_CHANGE_SETTLE_MS)
      }
    }
  }, [isEditMode, usage, portlets, sendPendingChange])
}
