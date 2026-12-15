/**
 * useCompactFilterBar
 *
 * State + derived values + handlers backing CompactFilterBar. Extracted from the
 * component so the render stays flat. Behaviour is identical to the previous
 * inline implementation.
 */

import { useState, useCallback, useMemo, useRef } from 'react'
import type { DashboardFilter, PortletConfig, SimpleFilter } from '../../types.js'
import { stableStringify } from '../../shared/queryKey.js'
import { settlePendingChanges, type PendingChanges } from '../../shared/pendingChanges.js'
import { useFilterChangeReport } from '../../usage-events/useFilterChangeReport.js'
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
  const startReport = useFilterChangeReport(isEditMode, portlets)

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
    const report = startReport(changed)
    onDashboardFiltersChange(updatedFilters, changed.id)
    report?.()
  }, [dashboardFilters, onDashboardFiltersChange, startReport])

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
