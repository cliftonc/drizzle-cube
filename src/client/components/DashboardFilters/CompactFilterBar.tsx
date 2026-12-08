/**
 * CompactFilterBar Component
 *
 * A Mixpanel-inspired compact horizontal filter bar for dashboards.
 * Provides quick preset date selection, custom date options, XTD options,
 * and compact non-date filter display.
 *
 * State, derived values, and handlers live in `useCompactFilterBar`; the
 * desktop/mobile layouts live in `CompactFilterBarParts`. This file is the
 * layout shell.
 */

import React, { useEffect, useId, useState } from 'react'
import { useTranslation } from '../../hooks/useTranslation.js'
import type { DashboardFilter, CubeMeta, PortletConfig } from '../../types.js'
import { useCompactFilterBar } from './useCompactFilterBar.js'
import { DesktopLayout, MobileLayout, type CompactFilterBarViewProps } from './CompactFilterBarParts.js'

interface CompactFilterBarProps {
  dashboardFilters: DashboardFilter[]
  readOnlyFilterIds?: string[]
  schema: CubeMeta | null
  isEditMode: boolean
  allowDateFilterCreation?: boolean
  /** Shows the date controls (features.dateRangeFilter, default true) */
  allowDateRange?: boolean
  onDashboardFiltersChange: (filters: DashboardFilter[], changedFilterId: string) => void
  portlets?: PortletConfig[]
  onAddFilter?: () => void
  onEditFilter?: (filterId: string) => void
  onRemoveFilter?: (filterId: string) => void
}

/**
 * Mount ONE layout, chosen by media query, instead of rendering both and
 * hiding one with CSS. The layouts share the dropdown open-state, so mounting
 * both used to mount two CustomDate/XTD dropdowns at once — and each
 * dropdown's document-level outside-click handler treated clicks inside the
 * *other* instance as "outside", closing the shared state on any interaction.
 *
 * The query must use the breakpoint of the dc:md: classes that show and hide
 * the layouts, which is 48rem. A media query resolves rem from the browser
 * default font size, so 768px equals 48rem only at 16px. With a larger or
 * smaller default font size, a px query mounts a layout that those classes
 * hide, and no filter bar shows.
 */
const DESKTOP_QUERY = '(min-width: 48rem)'

// Without matchMedia (SSR, some test environments) fall back to the desktop layout.
const getDesktopQuery = (): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DESKTOP_QUERY)
    : null

function useIsDesktop(): boolean {
  // Read the query on the first render so a narrow screen never flashes the desktop layout.
  const [isDesktop, setIsDesktop] = useState(() => getDesktopQuery()?.matches ?? true)
  useEffect(() => {
    const query = getDesktopQuery()
    if (!query) return
    const update = () => setIsDesktop(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return isDesktop
}

const CompactFilterBar: React.FC<CompactFilterBarProps> = ({
  dashboardFilters,
  readOnlyFilterIds = [],
  schema,
  isEditMode,
  allowDateFilterCreation,
  allowDateRange = true,
  onDashboardFiltersChange,
  portlets,
  onAddFilter,
  onEditFilter,
  onRemoveFilter
}) => {
  const { t } = useTranslation()
  const readOnlyDescriptionId = useId()
  const bar = useCompactFilterBar(dashboardFilters, onDashboardFiltersChange, { allowDateFilterCreation, isEditMode, portlets })
  const isDesktop = useIsDesktop()
  const showDateControls = allowDateRange && bar.showDateControls

  // Nothing to show outside edit mode: no filters, or only date filters with the date controls off
  if (!isEditMode && (dashboardFilters.length === 0 || (!showDateControls && bar.nonDateFilters.length === 0))) {
    return null
  }

  const viewProps: CompactFilterBarViewProps = {
    schema,
    readOnlyFilterIds,
    readOnlyDescriptionId,
    dateReadOnly: !!bar.dateControlFilter && readOnlyFilterIds.includes(bar.dateControlFilter.id),
    showDateControls,
    isEditMode,
    onAddFilter,
    onEditFilter,
    onRemoveFilter,
    currentDateRange: bar.currentDateRange as string | string[] | null,
    activePresetId: bar.activePresetId as string | null,
    activeXTDId: bar.activeXTDId,
    nonDateFilters: bar.nonDateFilters,
    dateRangeTooltip: bar.dateRangeTooltip as string | null,
    showCustomDropdown: bar.showCustomDropdown,
    setShowCustomDropdown: bar.setShowCustomDropdown,
    showXTDDropdown: bar.showXTDDropdown,
    setShowXTDDropdown: bar.setShowXTDDropdown,
    customButtonRef: bar.customButtonRef,
    xtdButtonRef: bar.xtdButtonRef,
    handlePresetSelect: bar.handlePresetSelect,
    handleXTDSelect: bar.handleXTDSelect,
    handleCustomDateSelect: bar.handleCustomDateSelect,
    handleFilterChange: bar.handleFilterChange
  }

  return (
    <div
      className="dc:border dc:rounded-lg"
      style={{
        borderColor: 'var(--dc-border)',
        backgroundColor: 'var(--dc-surface)'
      }}
    >
      {readOnlyFilterIds.length > 0 && (
        <span id={readOnlyDescriptionId} className="dc:sr-only">{t('dashboard.filterControlledByHost')}</span>
      )}
      {isDesktop ? <DesktopLayout {...viewProps} /> : <MobileLayout {...viewProps} />}
    </div>
  )
}

export default CompactFilterBar
