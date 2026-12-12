/**
 * DashboardContext
 *
 * Published once by DashboardCoordinator and consumed by the composable dashboard
 * pieces (DashboardToolbar, DashboardFilterBar, DashboardGridSurface, DashboardModals)
 * as well as any host-supplied custom toolbar via useDashboardContext().
 *
 * The coordinator runs useDashboard() plus the responsive/scroll/drag hooks exactly
 * once; everything those produce is threaded through this context so the sibling
 * pieces never re-run the state machine.
 */

import {
  createContext,
  useContext,
  type ReactNode,
  type HTMLAttributes,
  type DragEvent,
  type MouseEvent,
  type MutableRefObject
} from 'react'
import type { GridLayoutItem as LayoutItem, GridLayout as Layout } from '../../types/gridLayout.js'
import type { UseDashboardActions } from '../../hooks/useDashboardHook.js'
import type { DashboardDisplayMode } from '../../hooks/useResponsiveDashboard.js'
import type { DashboardImportExportState } from '../../hooks/dashboard/useDashboardImportExport.js'
import type { ColorPalette } from '../../utils/colorPalettes.js'
import type {
  DashboardConfig,
  PortletConfig,
  DashboardFilter,
  DashboardFilterMapping,
  CubeMeta,
  DashboardLayoutMode,
  DashboardGridSettings,
  RowLayout,
  PortletGroup,
  FeaturesConfig,
  DashboardMeta,
  DateRangeHint,
  DashboardEntryType,
  PortletExpandPayload
} from '../../types.js'
import type { MaxAgeOptions } from '../../client/maxAge.js'

/**
 * Props accepted by DashboardProvider (the public composable entry point).
 * Mirrors the former DashboardGridProps plus `hideToolbar` and `children`.
 */
export interface DashboardProviderProps {
  config: DashboardConfig
  editable?: boolean
  /** Dashboard-level filters to apply to portlets */
  dashboardFilters?: DashboardFilter[]
  /** IDs of host-owned filters that viewers cannot change; the filter bar disables their controls */
  readOnlyFilterIds?: string[]
  /** Custom loading indicator for all portlets */
  loadingComponent?: ReactNode
  onConfigChange?: (config: DashboardConfig) => void
  onPortletRefresh?: (portletId: string) => void
  onSave?: (config: DashboardConfig) => Promise<void> | void
  /** Callback to save thumbnail separately - called on edit mode exit when thumbnail feature is enabled */
  onSaveThumbnail?: (thumbnailData: string) => Promise<string | void>
  /** Complete palette with both colors and gradient */
  colorPalette?: ColorPalette
  /** Cube metadata for filter panel */
  schema?: CubeMeta | null
  /**
   * Receives viewer value changes from the view-mode filter bar, with the ID of the
   * filter the viewer changed. Filter definition edits in edit mode go to
   * onConfigChange and then onSave, and the edit-mode list reads config.filters,
   * not dashboardFilters.
   */
  onDashboardFiltersChange?: (filters: DashboardFilter[], changedFilterId: string) => void
  dashboardModes?: DashboardLayoutMode[]
  /** When true, DashboardToolbar renders nothing (both the top bar and floating toolbar) */
  hideToolbar?: boolean
  /** Name/description of the host's dashboard record, written into exports (features.dashboardImportExport) */
  dashboardMeta?: DashboardMeta
  /** Called after an import replaced the config when the file carries a name, so the host can rename its record */
  onDashboardMetaChange?: (meta: { name: string; description?: string }) => Promise<void> | void
  /** Replaces the built-in Expand modal; features.portletExpand shows the button */
  onPortletExpand?: (payload: PortletExpandPayload) => void
  /**
   * The time window the host applies itself (e.g. on its server), as date-time
   * strings. It does not filter: with features.autoGranularity on, portlets
   * whose query has no date range pick their granularity from it.
   */
  dateRangeHint?: DateRangeHint
  /**
   * The host's ID for this dashboard. With it, the dashboard sends one
   * `dashboard.view` usage event per visit; see `AnalyticsDashboardProps.dashboardId`.
   */
  dashboardId?: string
  /** How the viewer reached this dashboard, read when a visit starts (default `navigated`) */
  entryType?: DashboardEntryType
  children: ReactNode
}

/**
 * Everything the composable pieces need. Built fresh each render by the coordinator,
 * matching the re-render cadence of the former monolithic DashboardGrid.
 */
export interface DashboardContextValue {
  // ---- Props threaded through ----
  config: DashboardConfig
  editable: boolean
  readOnlyFilterIds?: string[]
  dashboardFilters?: DashboardFilter[]
  loadingComponent?: ReactNode
  colorPalette?: ColorPalette
  schema?: CubeMeta | null
  onSave?: (config: DashboardConfig) => Promise<void> | void
  onConfigChange?: (config: DashboardConfig) => void
  onDashboardFiltersChange?: (filters: DashboardFilter[], changedFilterId: string) => void
  hideToolbar?: boolean
  dashboardMeta?: DashboardMeta

  // ---- Store state (from useDashboard) ----
  isEditMode: boolean
  selectedFilterId: string | null
  isPortletModalOpen: boolean
  editingPortlet: PortletConfig | null
  isTextModalOpen: boolean
  editingTextPortlet: PortletConfig | null
  isFilterConfigModalOpen: boolean
  filterConfigPortlet: PortletConfig | null
  deleteConfirmPortletId: string | null
  deleteConfirmGroupId: string | null
  draftRows: RowLayout[] | null
  isDraggingPortlet: boolean
  isInitialized: boolean

  // ---- Computed (from useDashboard) ----
  canEdit: boolean
  canChangeLayoutMode: boolean
  selectedFilter: DashboardFilter | null
  resolvedRows: RowLayout[]
  resolvedGroups: PortletGroup[]
  layoutMode: DashboardLayoutMode
  allowedModes: DashboardLayoutMode[]
  /** Modes the toggle should offer; a subset of allowedModes. */
  selectableModes: DashboardLayoutMode[]

  // ---- Actions ----
  actions: UseDashboardActions

  // ---- Responsive ----
  displayMode: DashboardDisplayMode
  scaleFactor: number
  designWidth: number
  gridWidth: number
  isResponsiveEditable: boolean

  // ---- Scroll / visibility ----
  isScrolled: boolean
  isEditBarVisible: boolean
  scrollContainer: HTMLElement | null

  // ---- Features ----
  features: FeaturesConfig
  /** Dashboard JSON export/import flow (features.dashboardImportExport); `enabled` is false when the feature is off */
  importExport: DashboardImportExportState
  /** Interval refresh (features.refresh): whether any portlet refreshes, and the dashboard-level pause */
  refresh: DashboardRefreshState

  // ---- Refs (attached by the consuming pieces) ----
  editBarRef: MutableRefObject<HTMLDivElement | null>
  gridContentRef: MutableRefObject<HTMLDivElement | null>

  // ---- Layout data ----
  gridSettings: DashboardGridSettings
  baseLayout: LayoutItem[]

  // ---- Render helpers ----
  renderPortletCard: (
    portlet: PortletConfig,
    containerProps?: HTMLAttributes<HTMLDivElement>,
    headerProps?: HTMLAttributes<HTMLDivElement>
  ) => ReactNode
  /** Renders the active (grid or row) layout. A function so it's not evaluated in mobile/empty cases. */
  renderActiveLayout: () => ReactNode

  // ---- Handlers ----
  handleAddPortlet: () => void
  handleAddText: () => void
  handlePaletteChange: (paletteName: string) => Promise<void>
  handleFilterSelect: (filterId: string) => void
  handleSelectAllForFilter: (filterId: string) => Promise<void>
  handleSaveFilterConfig: (mapping: DashboardFilterMapping) => Promise<void>
  handlePortletSave: (portletData: PortletConfig | Omit<PortletConfig, 'id' | 'x' | 'y'>) => Promise<void>
  handlePortletRefresh: (portletId: string, options?: MaxAgeOptions) => void
  /** Registers a chart so handlePortletRefresh reaches it (used by the mobile layout) */
  handleSetPortletComponentRef: (portletId: string, element: { refresh: (options?: MaxAgeOptions) => void } | null) => void
  handleLayoutChange: (layout: Layout) => void
  handleDragStop: (layout: Layout, oldItem: LayoutItem | null, newItem: LayoutItem | null, placeholder: LayoutItem | null, e: Event, element: HTMLElement | null) => void
  handleResizeStop: (layout: Layout, oldItem: LayoutItem | null, newItem: LayoutItem | null, placeholder: LayoutItem | null, e: Event, element: HTMLElement | null) => void
  startRowResize: (rowIndex: number, event: MouseEvent<HTMLDivElement>) => void
  startColumnResize: (rowIndex: number, columnIndex: number, event: MouseEvent<HTMLDivElement>) => void
  handlePortletDragStart: (rowIndex: number, colIndex: number, portletId: string, event: DragEvent<HTMLDivElement>) => void
  handlePortletDragEnd: () => void
  handleRowDrop: (rowIndex: number, insertIndex: number | null) => void
  handleNewRowDrop: (insertIndex: number) => void
}

/** Dashboard-level interval refresh state published to the toolbar. */
export interface DashboardRefreshState {
  /** Whether any portlet has an effective refresh interval */
  hasRefresh: boolean
  /** Whether the viewer paused refresh for the whole dashboard */
  isPaused: boolean
  togglePaused: () => void
}

const DashboardContext = createContext<DashboardContextValue | null>(null)

/**
 * Access the dashboard context published by DashboardProvider.
 * Lets a host render its own toolbar/controls while drizzle-cube owns the
 * edit/save state machine.
 *
 * @throws if used outside a DashboardProvider (or DashboardGrid).
 */
export function useDashboardContext(): DashboardContextValue {
  const ctx = useContext(DashboardContext)
  if (!ctx) {
    throw new Error('useDashboardContext must be used within a DashboardProvider')
  }
  return ctx
}

export default DashboardContext
