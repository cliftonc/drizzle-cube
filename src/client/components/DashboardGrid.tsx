/**
 * Dashboard Grid Component
 *
 * Back-compat composition of the composable dashboard pieces. The state machine and
 * all layout/scroll/drag machinery live in DashboardProvider/DashboardCoordinator;
 * this component simply wires the four pieces together to preserve the original
 * `<DashboardGrid config={...} />` API.
 *
 * For full control over the toolbar/layout, compose the pieces yourself:
 *   <DashboardProvider config={config} editable onSave={onSave}>
 *     <DashboardToolbar />        // or your own toolbar via useDashboardContext()
 *     <DashboardFilterBar />
 *     <DashboardGridSurface />
 *     <DashboardModals />
 *   </DashboardProvider>
 */

import type { ReactNode } from 'react'
import DashboardProvider from './dashboard/DashboardProvider.js'
import DashboardToolbar from './dashboard/DashboardToolbar.js'
import DashboardFilterBar from './dashboard/DashboardFilterBar.js'
import DashboardGridSurface from './dashboard/DashboardGridSurface.js'
import DashboardModals from './dashboard/DashboardModals.js'
import type { ColorPalette } from '../utils/colorPalettes.js'
import type {
  DashboardConfig,
  DashboardFilter,
  CubeMeta,
  DashboardLayoutMode,
  DashboardMeta,
  DateRangeHint,
  DashboardEntryType,
  PortletExpandPayload
} from '../types.js'

interface DashboardGridProps {
  config: DashboardConfig
  editable?: boolean
  readOnlyFilterIds?: string[]
  dashboardFilters?: DashboardFilter[] // Dashboard-level filters to apply to portlets
  loadingComponent?: ReactNode // Custom loading indicator for all portlets
  onConfigChange?: (config: DashboardConfig) => void
  onPortletRefresh?: (portletId: string) => void
  onSave?: (config: DashboardConfig) => Promise<void> | void
  /** Callback to save thumbnail separately - called on edit mode exit when thumbnail feature is enabled */
  onSaveThumbnail?: (thumbnailData: string) => Promise<string | void>
  colorPalette?: ColorPalette  // Complete palette with both colors and gradient
  schema?: CubeMeta | null  // Cube metadata for filter panel
  /**
   * Receives viewer value changes from the view-mode filter bar, with the ID of the
   * filter the viewer changed. Filter definition edits in edit mode go to
   * onConfigChange and then onSave, and the edit-mode list reads config.filters,
   * not dashboardFilters.
   */
  onDashboardFiltersChange?: (filters: DashboardFilter[], changedFilterId: string) => void
  dashboardModes?: DashboardLayoutMode[]
  /** When true, no toolbar is rendered (neither the top edit bar nor the floating toolbar) */
  hideToolbar?: boolean
  /** Name/description of the host's dashboard record, written into exports (features.dashboardImportExport) */
  dashboardMeta?: DashboardMeta
  /** Called after an import replaced the config when the file carries a name, so the host can rename its record */
  onDashboardMetaChange?: (meta: { name: string; description?: string }) => Promise<void> | void
  /** Replaces the built-in Expand modal; features.portletExpand shows the button */
  onPortletExpand?: (payload: PortletExpandPayload) => void
  /** Time window the host applies itself; features.autoGranularity reads it */
  dateRangeHint?: DateRangeHint
  /** The host's ID for this dashboard; with it the dashboard sends one view usage event per visit */
  dashboardId?: string
  /** How the viewer reached this dashboard, read when a visit starts */
  entryType?: DashboardEntryType
}

export default function DashboardGrid(props: DashboardGridProps) {
  const isEmpty = !props.config.portlets || props.config.portlets.length === 0

  return (
    <DashboardProvider {...props}>
      {/* Match the original: when empty, only the placeholder + modals render */}
      {!isEmpty && !props.hideToolbar && <DashboardToolbar />}
      {!isEmpty && <DashboardFilterBar />}
      <DashboardGridSurface />
      <DashboardModals />
    </DashboardProvider>
  )
}
