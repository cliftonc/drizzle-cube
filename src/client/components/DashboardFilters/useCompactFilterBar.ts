/**
 * useCompactFilterBar
 *
 * State + derived values + handlers backing CompactFilterBar. Extracted from the
 * component so the render stays flat. Behaviour is identical to the previous
 * inline implementation.
 */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import type { DashboardFilter, PortletConfig, SimpleFilter } from '../../types.js'
import { stableStringify } from '../../shared/queryKey.js'
import { settlePendingChanges, type PendingChanges } from '../../shared/pendingChanges.js'
import { DAY_MS, dateRangeSpanMs, simpleFilterDateRange } from '../../utils/autoGranularity.js'
import { mappingIncludesFilter } from '../../utils/filterUtils.js'
import { useDashboardUsage, type DashboardUsage, type DashboardVisitEventSend } from '../../usage-events/DashboardUsageContext.js'
import type { UsageEventAttributes } from '../../providers/UsageEventsProvider.js'
import { USAGE_EVENT_ATTRIBUTE, USAGE_EVENT_LIMITS } from '../../../shared/usage-events/catalog.js'
import { isUsageEventToken } from '../../../shared/usage-events/validate.js'
import {
  detectPresetFromDateRange,
  calculateDateRange,
  formatDateRangeDisplay,
  XTD_OPTIONS
} from '../shared/utils.js'

/**
 * Find the dashboard filter the date control is bound to: the universal time
 * filter when present, otherwise the first simple `inDateRange` filter.
 */
export function findDateControlFilter(filters: DashboardFilter[]): DashboardFilter | undefined {
  return filters.find(df => df.isUniversalTime) ?? filters.find(df =>
    'member' in df.filter && (df.filter as SimpleFilter).operator === 'inDateRange'
  )
}

const NO_PORTLETS: readonly PortletConfig[] = []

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

interface CompactFilterBarOptions {
  /** Whether the date control may create a universal time filter when the dashboard has none (default true) */
  allowDateFilterCreation?: boolean
  /** In edit mode, requests send no usage event (default false) */
  isEditMode?: boolean
  /** The dashboard's portlets, whose filter mappings say which ones a filter reaches */
  portlets?: readonly PortletConfig[]
}

export function useCompactFilterBar(
  dashboardFilters: DashboardFilter[],
  onDashboardFiltersChange: (filters: DashboardFilter[], changedFilterId: string) => void,
  { allowDateFilterCreation = true, isEditMode = false, portlets = NO_PORTLETS }: CompactFilterBarOptions = {}
) {
  // The visit of the dashboard this bar is on, or null without a dashboard ID
  const dashboardUsage = useDashboardUsage()

  // Dropdown state
  const [showCustomDropdown, setShowCustomDropdown] = useState(false)
  const [showXTDDropdown, setShowXTDDropdown] = useState(false)

  // Refs for dropdown positioning
  const customButtonRef = useRef<HTMLButtonElement>(null)
  const xtdButtonRef = useRef<HTMLButtonElement>(null)

  // The filter the date control drives: the universal time filter if there is
  // one, otherwise the first plain inDateRange filter. Binding to a plain filter
  // lets a dashboard declare a single date filter that narrows every portlet
  // mapped to it, including KPIs and breakdowns without time dimensions.
  const dateControlFilter = useMemo(() => findDateControlFilter(dashboardFilters), [dashboardFilters])

  // Get current date range from the bound date filter
  const currentDateRange = useMemo(() => {
    if (!dateControlFilter) return null
    const filter = dateControlFilter.filter as SimpleFilter
    // Handle both dateRange property and values array
    if (filter.dateRange) return filter.dateRange
    if (filter.values && filter.values.length > 0) {
      // Single string value (preset) - return as string
      if (filter.values.length === 1 && typeof filter.values[0] === 'string') {
        return filter.values[0]
      }
      // Array of dates for custom range
      return filter.values
    }
    return null
  }, [dateControlFilter])

  // Detect active preset from current date range
  const activePresetId = useMemo(() => {
    return detectPresetFromDateRange(currentDateRange as string | string[] | undefined)
  }, [currentDateRange])

  // Check if XTD is active
  const activeXTDId = useMemo(() => {
    if (!currentDateRange || Array.isArray(currentDateRange)) return null
    const preset = detectPresetFromDateRange(currentDateRange)
    return XTD_OPTIONS.find(opt => opt.id === preset)?.id || null
  }, [currentDateRange])

  // Get non-date filters (exclude universal time filter). A plain inDateRange
  // filter bound to the date control keeps its chip, which names its field and
  // allows clearing or editing either endpoint.
  const nonDateFilters = useMemo(() => {
    return dashboardFilters.filter(df => !df.isUniversalTime)
  }, [dashboardFilters])

  // Generate unique ID for new filters
  const generateFilterId = useCallback(() => {
    return `df_${Date.now()}_${Math.random().toString(36).substring(7)}`
  }, [])

  // Requests the host has not shown yet. The bar keeps showing accepted values,
  // but each request builds on the latest one, so a host that applies requests
  // in order keeps every pick.
  const requested = useRef<(PendingChanges & { filters: DashboardFilter[] }) | null>(null)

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

  // Holds a change's event until its filter has been unchanged for the settle
  // time. A change to another filter, or in another visit, sends the held one first.
  const recordChange = useCallback((filterId: string, usage: DashboardUsage, send: DashboardVisitEventSend, attributes: UsageEventAttributes) => {
    const pending = pendingChange.current
    if (pending && (pending.filterId !== filterId || pending.usage !== usage)) sendPendingChange()
    if (pendingChange.current) clearTimeout(pendingChange.current.timer)
    pendingChange.current = { filterId, usage, send, attributes, timer: setTimeout(sendPendingChange, FILTER_CHANGE_SETTLE_MS) }
  }, [sendPendingChange])

  // Requests one changed filter, unless the latest request or the accepted values already have it.
  const requestChange = useCallback((change: (filters: DashboardFilter[]) => DashboardFilter | undefined) => {
    const accepted = stableStringify(dashboardFilters)
    const pending = requested.current && settlePendingChanges(requested.current, accepted)
    const base = pending?.filters ?? dashboardFilters
    const changed = change(base)
    if (!changed) return
    const updatedFilters = base.some(df => df.id === changed.id)
      ? base.map(df => df.id === changed.id ? changed : df)
      : [...base, changed]
    const key = stableStringify(updatedFilters)
    if (key === stableStringify(base)) return
    requested.current = { source: accepted, pending: [...(pending?.pending ?? []), key], filters: updatedFilters }
    // Bound before the host hears of the change, so the event keeps the
    // credentials of the viewer's request even if the host switches them at once
    const send = isEditMode ? undefined : dashboardUsage?.bind()
    onDashboardFiltersChange(updatedFilters, changed.id)
    if (!send || !dashboardUsage) return
    const attributes = filterChangeAttributes(changed, portlets)
    if (attributes) recordChange(changed.id, dashboardUsage, send, attributes)
  }, [dashboardFilters, onDashboardFiltersChange, isEditMode, dashboardUsage, portlets, recordChange])

  // Handle date range change (preset, custom, or XTD)
  const handleDateRangeChange = useCallback((newDateRange: string | string[]) => {
    requestChange(filters => {
      const target = findDateControlFilter(filters)
      if (target) {
        // Update the bound filter, whichever kind it is
        return { ...target, filter: { ...(target.filter as SimpleFilter), values: [], dateRange: newDateRange } }
      }
      if (!allowDateFilterCreation) return undefined
      // No date filter yet - create a universal time filter
      return {
        id: generateFilterId(),
        label: 'Date Range',
        isUniversalTime: true,
        filter: {
          member: '__universal_time__',
          operator: 'inDateRange',
          values: [],
          dateRange: newDateRange
        }
      }
    })
  }, [requestChange, generateFilterId, allowDateFilterCreation])

  // Handle preset selection
  const handlePresetSelect = useCallback((presetValue: string) => {
    handleDateRangeChange(presetValue)
  }, [handleDateRangeChange])

  // Handle XTD selection
  const handleXTDSelect = useCallback((xtdValue: string) => {
    handleDateRangeChange(xtdValue)
    setShowXTDDropdown(false)
  }, [handleDateRangeChange])

  // Handle custom date selection
  const handleCustomDateSelect = useCallback((dateRange: string | string[]) => {
    handleDateRangeChange(dateRange)
    setShowCustomDropdown(false)
  }, [handleDateRangeChange])

  // Handle filter value change (for non-date filters)
  const handleFilterChange = useCallback((filterId: string, updatedFilter: DashboardFilter) => {
    requestChange(() => ({ ...updatedFilter, id: filterId }))
  }, [requestChange])

  // Resolve relative labels on each render because the UTC day can change
  // without a change to the saved expression.
  let dateRangeTooltip: string | null = null
  if (currentDateRange) {
    if (Array.isArray(currentDateRange)) {
      const start = new Date(currentDateRange[0])
      const end = new Date(currentDateRange[1] || currentDateRange[0])
      dateRangeTooltip = formatDateRangeDisplay(start, end)
    } else {
      const range = calculateDateRange(currentDateRange)
      dateRangeTooltip = range
        ? formatDateRangeDisplay(range.start, range.end)
        : currentDateRange
    }
  }

  return {
    dateControlFilter,
    showDateControls: Boolean(dateControlFilter) || allowDateFilterCreation,
    showCustomDropdown,
    setShowCustomDropdown,
    showXTDDropdown,
    setShowXTDDropdown,
    customButtonRef,
    xtdButtonRef,
    currentDateRange,
    activePresetId,
    activeXTDId,
    nonDateFilters,
    handlePresetSelect,
    handleXTDSelect,
    handleCustomDateSelect,
    handleFilterChange,
    dateRangeTooltip
  }
}
