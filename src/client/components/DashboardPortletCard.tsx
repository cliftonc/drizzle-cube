import React, { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  AnalyticsPortletProps,
  AnalyticsPortletRef,
  ChartAxisConfig,
  ChartDisplayConfig,
  ChartExportHandler,
  ChartProps,
  ChartType,
  DashboardFilter,
  DashboardFilterMapping,
  DateRangeHint,
  PortletFreshness
} from '../types.js'
import AnalyticsPortlet from './AnalyticsPortlet.js'
import { useChartConfig } from '../charts/lazyChartConfigRegistry.js'
import type { ColorPalette } from '../utils/colorPalettes.js'
import { useDashboardStore, type PortletDebugDataEntry } from '../stores/dashboardStore.js'
import { ensureAnalysisConfig } from '../utils/configMigration.js'
import { mappingIncludesFilter, getUnreachableUniversalTimeFilters } from '../utils/filterUtils.js'
import { arePropsEqual, type DashboardPortletCardProps } from './dashboardPortletCard/propsEqual.js'
import { resolveEffectiveFilterField } from './dashboardPortletCard/filterField.js'
import { usePortletCardActions } from './dashboardPortletCard/usePortletCardActions.js'
import PortletCardHeader from './dashboardPortletCard/PortletCardHeader.js'
import PortletFloatingActions from './dashboardPortletCard/PortletFloatingActions.js'
import FilterFieldChip from './dashboardPortletCard/FilterFieldChip.js'
import { useCubeFeatures } from '../providers/CubeFeaturesProvider.js'
import { isRefreshFeatureEnabled, resolveEffectiveRefresh } from '../utils/freshness.js'
import { buildContainerClassName, buildHeaderClassName, buildContainerStyle, resolveDisplayModes } from './dashboardPortletCard/cardStyles.js'
import { usePortletExported } from '../usage-events/usePortletExported.js'

interface PortletChartBodyProps {
  isTransparent: boolean
  setChartContainerRef: (el: HTMLDivElement | null) => void
  setPortletComponentRef: (el: AnalyticsPortletRef | null) => void
  renderQuery: string
  renderChartType: ChartType
  renderChartConfig: unknown
  renderDisplayConfig: unknown
  dashboardFilters?: DashboardFilter[]
  dashboardFilterMapping?: DashboardFilterMapping
  autoGranularity: boolean
  dateRangeHint?: DateRangeHint
  eagerLoad: boolean
  hasIntervalRefresh: boolean
  title: string
  isMarkdownAutoHeight: boolean
  colorPalette?: ColorPalette
  loadingComponent?: ReactNode
  onDebugDataReady: (data: PortletDebugDataEntry) => void
  onFreshnessChange?: (freshness: PortletFreshness) => void
  onExportReady?: (handler: ChartExportHandler | null) => void
  onExported?: ChartProps['onExported']
}

const PortletChartBody = React.memo(function PortletChartBody({
  isTransparent,
  setChartContainerRef,
  setPortletComponentRef,
  renderQuery,
  renderChartType,
  renderChartConfig,
  renderDisplayConfig,
  dashboardFilters,
  dashboardFilterMapping,
  autoGranularity,
  dateRangeHint,
  eagerLoad,
  hasIntervalRefresh,
  title,
  isMarkdownAutoHeight,
  colorPalette,
  loadingComponent,
  onDebugDataReady,
  onFreshnessChange,
  onExportReady,
  onExported,
}: PortletChartBodyProps) {
  return (
    <div
      ref={setChartContainerRef}
      className={`dc-portlet-card-body dc:flex-1 dc:min-h-0 dc:flex dc:flex-col${isTransparent ? '' : ' dc:px-2 dc:py-3 dc:md:px-4 dc:md:py-4'}`}
    >
      <AnalyticsPortlet
        ref={setPortletComponentRef}
        query={renderQuery}
        chartType={renderChartType}
        chartConfig={renderChartConfig as Record<string, unknown> | undefined}
        displayConfig={renderDisplayConfig as Record<string, unknown> | undefined}
        dashboardFilters={dashboardFilters}
        dashboardFilterMapping={dashboardFilterMapping}
        autoGranularity={autoGranularity}
        dateRangeHint={dateRangeHint}
        eagerLoad={eagerLoad}
        hasIntervalRefresh={hasIntervalRefresh}
        title={title}
        height={isMarkdownAutoHeight ? 'auto' : '100%'}
        colorPalette={colorPalette}
        loadingComponent={loadingComponent}
        onDebugDataReady={onDebugDataReady}
        onFreshnessChange={onFreshnessChange}
        onExportReady={onExportReady}
        onExported={onExported}
      />
    </div>
  )
})

// Memoize component - now using store for state, so fewer props to compare
const DashboardPortletCard = React.memo(function DashboardPortletCard({
  portlet,
  editable,
  layoutMode = 'grid',
  dashboardFilters,
  dateRangeHint,
  configEagerLoad,
  dashboardRefresh,
  loadingComponent,
  colorPalette,
  containerProps,
  headerProps,
  variant = 'standalone',
  inFixedHeightRow = false,
  setPortletRef,
  setPortletComponentRef,
  callbacks,
  icons,
  onPortletExpand
}: DashboardPortletCardProps) {
  // Normalize portlet to ensure analysisConfig exists (on-the-fly migration from legacy format)
  const normalizedPortlet = useMemo(() => ensureAnalysisConfig(portlet), [portlet])
  const { analysisConfig } = normalizedPortlet

  // Extract rendering props from analysisConfig
  const chartModeConfig = analysisConfig.charts[analysisConfig.analysisType]
  const renderQuery = useMemo(() => JSON.stringify(analysisConfig.query), [analysisConfig.query])
  const renderChartType = chartModeConfig?.chartType || 'line'
  const renderChartConfig = chartModeConfig?.chartConfig
  const renderDisplayConfig = chartModeConfig?.displayConfig

  // Get state from Zustand store - automatic memoization via selectors
  const isEditMode = useDashboardStore(state => state.isEditMode)
  const selectedFilterId = useDashboardStore(state => state.selectedFilterId)
  const debugData = useDashboardStore(state => state.debugData[portlet.id])

  // A chart that loads its own data has no portlet result, so its portlet
  // reports no debug data. Clear the entry of an earlier chart type, so the
  // card shows no debug data and no XLSX download of a stale result.
  const fetchesOwnData = useChartConfig(renderChartType).config.fetchesOwnData === true
  const clearDebugData = useDashboardStore(state => state.clearDebugData)
  useEffect(() => {
    if (fetchesOwnData) clearDebugData(portlet.id)
  }, [fetchesOwnData, portlet.id, clearDebugData])

  // Markdown-specific display modes (transparency, auto-height, header visibility)
  const { isMarkdownAutoHeight, isTransparentContent, isTransparent, shouldHideHeader } = resolveDisplayModes({
    renderChartType,
    renderDisplayConfig,
    layoutMode,
    isEditMode,
    portletTitle: portlet.title,
    variant,
    inFixedHeightRow
  })

  // Get setDebugData action from store
  const setDebugData = useDashboardStore(state => state.setDebugData)

  // The header shows unless the display config hides it. Edit mode always
  // shows it, so the user can reach the edit actions.
  const showsHeader = variant !== 'groupChild' && (!shouldHideHeader || isEditMode)

  // The chart registers its export only when the card shows Download: with
  // features.xlsExport, in the header or in the hover strip of a grouped card.
  // A card that hides its header in view mode has no Download, so its chart
  // keeps its own export control. The card ignores a handler that it keeps
  // after it stops showing Download.
  const { features } = useCubeFeatures()
  const chartExportEnabled = !!features.xlsExport?.enabled && (variant === 'groupChild' || showsHeader)
  const autoGranularity = !!features.autoGranularity
  const [registeredChartExport, setRegisteredChartExport] = useState<ChartExportHandler | null>(null)
  // The updater form stores the handler. setState(handler) would call it.
  const handleExportReady = useCallback((handler: ChartExportHandler | null) => {
    setRegisteredChartExport(() => handler)
  }, [])
  const chartExport = chartExportEnabled ? registeredChartExport : null

  // On a dashboard with a dashboard ID, each export of this card sends one
  // usage event: the built-in export reports itself, a chart reports its own.
  const exportReporting = usePortletExported(portlet.id)
  const onExported = exportReporting?.onExported

  // Copy/export/refresh action state and handlers
  const {
    chartContainerRef,
    copySuccess,
    copyAvailable,
    downloadAvailable,
    exportInProgress,
    showCacheBustIndicator,
    setIsHoveringRefresh,
    handleExportXlsx,
    handleCopyToClipboard
  } = usePortletCardActions({ portletTitle: portlet.title, debugData, chartExport, startExport: exportReporting?.startExport })

  const hasSelectedFilter = selectedFilterId
    ? mappingIncludesFilter(portlet.dashboardFilterMapping, selectedFilterId)
    : false
  const isInSelectionMode = !!selectedFilterId

  // In filter selection mode, show which field the selected filter targets on
  // this portlet (the per-portlet override, or the filter's own field)
  const effectiveFilterField = useMemo(() => resolveEffectiveFilterField({
    isInSelectionMode,
    hasSelectedFilter,
    selectedFilterId,
    dashboardFilters,
    dashboardFilterMapping: portlet.dashboardFilterMapping
  }), [isInSelectionMode, hasSelectedFilter, selectedFilterId, dashboardFilters, portlet.dashboardFilterMapping])

  // Universal date filters mapped here that cannot narrow this portlet (no
  // time dimension and not pinned to a field) - flagged in the header so the
  // portlet never quietly shows all-time values under a narrower date control
  const unreachableDateFilterLabels = useMemo(
    () => getUnreachableUniversalTimeFilters(renderQuery, dashboardFilters, portlet.dashboardFilterMapping)
      .map(df => df.label),
    [renderQuery, dashboardFilters, portlet.dashboardFilterMapping]
  )

  const mergedContainerClassName = buildContainerClassName({
    isTransparent,
    isMarkdownAutoHeight,
    isInSelectionMode,
    extraClassName: containerProps?.className,
    variant
  })

  const mergedHeaderClassName = buildHeaderClassName(isEditMode, headerProps?.className, variant)

  const {
    onClick: containerOnClick,
    className: _containerClassName,
    style: containerStyle,
    ...restContainerProps
  } = containerProps ?? {}

  const {
    onClick: headerOnClick,
    className: _headerClassName,
    style: headerStyle,
    ...restHeaderProps
  } = headerProps ?? {}

  // Memoize debug data callback - now uses store action directly
  const handleDebugDataReady = useCallback((data: PortletDebugDataEntry) => {
    setDebugData(portlet.id, data)
  }, [portlet.id, setDebugData])

  const handleSetPortletRef = useCallback((el: HTMLDivElement | null) => {
    setPortletRef(portlet.id, el)
  }, [portlet.id, setPortletRef])

  // The card keeps its own handle on the chart too, so Expand can read the
  // chart's view state at click time.
  const portletComponentRef = useRef<AnalyticsPortletRef | null>(null)
  const handleSetPortletComponentRef = useCallback((el: AnalyticsPortletRef | null) => {
    portletComponentRef.current = el
    setPortletComponentRef(portlet.id, el)
  }, [portlet.id, setPortletComponentRef])

  const eagerLoad = portlet.eagerLoad ?? configEagerLoad ?? false

  // Interval refresh (features.refresh): the header shows freshness and a
  // pause toggle, the dashboard timer does the refreshing, and the chart
  // holds its queries while scrolled away
  const refreshFeatureEnabled = isRefreshFeatureEnabled(features)
  const effectiveRefresh = useMemo(
    () => resolveEffectiveRefresh(portlet.refresh, dashboardRefresh, features),
    [portlet.refresh, dashboardRefresh, features]
  )
  const isDashboardRefreshPaused = useDashboardStore(state => state.isRefreshPaused)
  const isPortletRefreshPaused = useDashboardStore(state => state.pausedPortletIds.includes(portlet.id))
  const [freshness, setFreshness] = useState<PortletFreshness>({ isFetching: false })
  const onToggleRefreshPaused = callbacks.onToggleRefreshPaused
  const refreshPause = useMemo(() => {
    if (!effectiveRefresh || isEditMode || !onToggleRefreshPaused) return undefined
    // A dashboard-wide pause shows here as a disabled play button; the toolbar resumes it
    return {
      isPaused: isDashboardRefreshPaused || isPortletRefreshPaused,
      isDashboardPaused: isDashboardRefreshPaused,
      onToggle: () => onToggleRefreshPaused(portlet.id)
    }
  }, [effectiveRefresh, isEditMode, onToggleRefreshPaused, isDashboardRefreshPaused, isPortletRefreshPaused, portlet.id])
  const freshnessIndicator = refreshFeatureEnabled
    ? {
        computedAt: freshness.computedAt,
        isFetching: freshness.isFetching,
        intervalSeconds: effectiveRefresh?.intervalSeconds,
        isPaused: !!effectiveRefresh && (isDashboardRefreshPaused || isPortletRefreshPaused)
      }
    : undefined

  // Expand hands the host the exact properties this card gives AnalyticsPortlet,
  // so a chart that the host renders from them shows the same data and shares
  // the card's query cache entry. Only offered in view mode: edit mode and
  // filter selection mode own the card actions.
  const handleExpand = useMemo(() => {
    if (!onPortletExpand || isEditMode || isInSelectionMode) return undefined
    return () => {
      const chartProps: AnalyticsPortletProps = {
        query: renderQuery,
        chartType: renderChartType,
        chartConfig: renderChartConfig as ChartAxisConfig | undefined,
        displayConfig: renderDisplayConfig as ChartDisplayConfig | undefined,
        dashboardFilters,
        dashboardFilterMapping: portlet.dashboardFilterMapping,
        autoGranularity,
        dateRangeHint,
        eagerLoad,
        title: portlet.title,
        colorPalette,
        loadingComponent,
        onExported
      }
      onPortletExpand({
        portletId: portlet.id,
        title: portlet.title,
        chartProps,
        viewState: portletComponentRef.current?.getViewState() ?? {}
      })
    }
  }, [
    onPortletExpand, isEditMode, isInSelectionMode, renderQuery, renderChartType,
    renderChartConfig, renderDisplayConfig, dashboardFilters, portlet.dashboardFilterMapping,
    autoGranularity, dateRangeHint, eagerLoad, portlet.title, portlet.id, colorPalette, loadingComponent, onExported
  ])

  const handleSetChartContainerRef = useCallback((el: HTMLDivElement | null) => {
    chartContainerRef.current = el
  }, [chartContainerRef])

  return (
    <div
      data-portlet-id={portlet.id}
      ref={handleSetPortletRef}
      className={mergedContainerClassName}
      style={buildContainerStyle({ isTransparent, isInSelectionMode, hasSelectedFilter, containerStyle, variant })}
      onClick={(event) => {
        if (isInSelectionMode && selectedFilterId) {
          event.stopPropagation()
          callbacks.onToggleFilter(portlet.id, selectedFilterId)
        }
        containerOnClick?.(event)
      }}
      {...restContainerProps}
    >
      {/* Filter selection mode: show which field the selected filter targets
          on this portlet; click opens the filter config modal to change it */}
      {effectiveFilterField && (
        <FilterFieldChip
          field={effectiveFilterField}
          FilterIcon={icons.FilterIcon}
          onOpenFilterConfig={() => callbacks.onOpenFilterConfig(portlet)}
        />
      )}
      {/* Grouped children have no header, so this strip carries their actions in
          view mode too - not just edit mode. */}
      {variant === 'groupChild' && !isInSelectionMode && (
        <PortletFloatingActions
          portlet={portlet}
          icons={icons}
          showEditActions={editable && isEditMode}
          copyAvailable={copyAvailable}
          copySuccess={copySuccess}
          xlsExportAvailable={downloadAvailable}
          exportInProgress={exportInProgress}
          onRefresh={(options) => callbacks.onRefresh(portlet.id, options)}
          onCopyToClipboard={handleCopyToClipboard}
          onExportXlsx={handleExportXlsx}
          onOpenFilterConfig={() => callbacks.onOpenFilterConfig(portlet)}
          onDuplicate={() => callbacks.onDuplicate(portlet.id)}
          onEdit={() => callbacks.onEdit(portlet)}
          onDelete={() => callbacks.onDelete(portlet.id)}
          onExpand={handleExpand}
          actionOrder={features.portletActionOrder}
        />
      )}
      {showsHeader && (
        <PortletCardHeader
          portlet={portlet}
          className={mergedHeaderClassName}
          headerStyle={headerStyle}
          restHeaderProps={restHeaderProps}
          headerOnClick={headerOnClick}
          editable={editable}
          isEditMode={isEditMode}
          isInSelectionMode={isInSelectionMode}
          debugData={debugData}
          showDebug={features.showDebug !== false}
          copyAvailable={copyAvailable}
          copySuccess={copySuccess}
          xlsExportAvailable={downloadAvailable}
          exportInProgress={exportInProgress}
          showCacheBustIndicator={showCacheBustIndicator}
          unreachableDateFilterLabels={unreachableDateFilterLabels}
          icons={icons}
          isFetching={freshness.isFetching}
          freshness={freshnessIndicator}
          refreshPause={refreshPause}
          onRefresh={(options) => callbacks.onRefresh(portlet.id, options)}
          onHoverRefreshChange={setIsHoveringRefresh}
          onCopyToClipboard={handleCopyToClipboard}
          onExportXlsx={handleExportXlsx}
          onOpenFilterConfig={() => callbacks.onOpenFilterConfig(portlet)}
          onDuplicate={() => callbacks.onDuplicate(portlet.id)}
          onEdit={() => callbacks.onEdit(portlet)}
          onDelete={() => callbacks.onDelete(portlet.id)}
          onExpand={handleExpand}
          actionOrder={features.portletActionOrder}
        />
      )}

      <PortletChartBody
        isTransparent={isTransparentContent}
        setChartContainerRef={handleSetChartContainerRef}
        setPortletComponentRef={handleSetPortletComponentRef}
        renderQuery={renderQuery}
        renderChartType={renderChartType}
        renderChartConfig={renderChartConfig}
        renderDisplayConfig={renderDisplayConfig}
        dashboardFilters={dashboardFilters}
        dashboardFilterMapping={portlet.dashboardFilterMapping}
        autoGranularity={autoGranularity}
        dateRangeHint={dateRangeHint}
        eagerLoad={eagerLoad}
        hasIntervalRefresh={!!effectiveRefresh}
        title={portlet.title}
        isMarkdownAutoHeight={isMarkdownAutoHeight}
        colorPalette={colorPalette}
        loadingComponent={loadingComponent}
        onDebugDataReady={handleDebugDataReady}
        onFreshnessChange={setFreshness}
        onExportReady={chartExportEnabled ? handleExportReady : undefined}
        onExported={onExported}
      />
    </div>
  )
}, arePropsEqual)

export default DashboardPortletCard
