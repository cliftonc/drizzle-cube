/**
 * Drizzle Cube Client Components
 *
 * React components for building analytics dashboards with minimal dependencies.
 * Designed to be embedded in existing applications with their own auth/navigation.
 *
 * For modular imports, consider using:
 * - 'drizzle-cube/client/charts' - Chart components only
 * - 'drizzle-cube/client/hooks' - React hooks only
 * - 'drizzle-cube/client/providers' - Context providers only
 * - 'drizzle-cube/client/components' - UI components (no charts)
 * - 'drizzle-cube/client/utils' - Utility functions only
 *
 * IMPORTANT: CSS is NOT auto-imported. Add to your app entry:
 *   import 'drizzle-cube/client/styles.css'
 */

// Import styles to ensure they are processed and bundled
import './styles.css'

// Core analytics components
export { default as AnalyticsPortlet } from './components/AnalyticsPortlet.js'
export { default as AnalyticsDashboard } from './components/AnalyticsDashboard.js'
export { default as AgenticNotebook } from './components/AgenticNotebook/index.js'
export type { AgenticNotebookProps, ChatInputActionProps } from './components/AgenticNotebook/index.js'
export { AnalyticsPage } from './components/AnalyticsPage.js'
export { default as ChartErrorBoundary } from './components/ChartErrorBoundary.js'
export { default as LoadingIndicator } from './components/LoadingIndicator.js'
export type { LoadingIndicatorProps } from './components/LoadingIndicator.js'

// Data browser component
export { default as DataBrowser } from './components/DataBrowser/index.js'
export type { DataBrowserProps } from './components/DataBrowser/index.js'

// Lazy chart loading (for code splitting)
// For static chart imports, use 'drizzle-cube/client/charts' instead
export {
  LazyChart,
  preloadChart,
  preloadCharts,
  isValidChartType,
  getAvailableChartTypes,
  isChartTypeAvailable,
  getUnavailableChartTypes
} from './charts/ChartLoader.js'
export type { LazyChartProps } from './charts/ChartLoader.js'

// Layout components
export { default as DashboardGrid } from './components/DashboardGrid.js'
// Composable dashboard pieces (DashboardGrid is a back-compat composition of these)
export {
  DashboardProvider,
  DashboardToolbar,
  DashboardFilterBar,
  DashboardGridSurface,
  DashboardModals,
  useDashboardContext,
} from './components/dashboard/index.js'
export type { DashboardContextValue, DashboardProviderProps } from './components/dashboard/index.js'
export { default as PortletContainer } from './components/PortletContainer.js'
export { default as DrillMenu } from './components/DrillMenu.js'
export { default as DrillBreadcrumb } from './components/DrillBreadcrumb.js'
export { DashboardThumbnailPlaceholder } from './components/DashboardThumbnailPlaceholder.js'
export type { DashboardThumbnailPlaceholderProps } from './components/DashboardThumbnailPlaceholder.js'

// Modals and configuration
export { default as PortletAnalysisModal } from './components/PortletAnalysisModal.js'
export { default as DashboardEditModal } from './components/DashboardEditModal.js'
export { default as Modal } from './components/Modal.js'
export { default as ConfirmModal } from './components/ConfirmModal.js'

// Analysis Builder (search-based query builder)
export { default as AnalysisBuilder } from './components/AnalysisBuilderLazy.js'
export type { AnalysisBuilderRef } from './components/AnalysisBuilder/types.js'
export { ExecutionPlanPanel } from './components/AnalysisBuilder/ExecutionPlanPanel.js'
export { ExplainAIPanel } from './components/AnalysisBuilder/ExplainAIPanel.js'

// Schema Visualization is exported separately via 'drizzle-cube/client/schema'
// to avoid pulling @xyflow/react and elkjs into the main bundle.
// Import: import { SchemaVisualization } from 'drizzle-cube/client/schema'
export type { SchemaVisualizationProps } from './components/SchemaVisualization/index.js'

// Data provider and hooks
export {
  CubeProvider,
  useCubeContext,
  // Specialized context hooks for performance (only re-render on specific changes)
  useCubeApi,      // Only re-renders on API/auth changes
  useCubeMeta,     // Only re-renders on metadata changes
  useCubeFeatures  // Only re-renders on feature flag changes
} from './providers/CubeProvider.js'
export { ScrollContainerProvider, useScrollContainer } from './providers/ScrollContainerContext.js'
export { useCubeFieldLabel } from './hooks/useCubeFieldLabel.js'
export { createCubeClient } from './client/CubeClient.js'
export { CubeClient, CubeQueryError } from './client/CubeClient.js'
export type { MaxAgeOptions } from './client/maxAge.js'
export type { CubeSubscribeCallback, CubeSubscription } from './client/CubeClient.js'

// TanStack Query hooks for data fetching
export {
  useCubeMetaQuery,
  useCubeLoadQuery,
  useCubeQuery,
  useMultiCubeLoadQuery,
  useDryRunQuery,
  useMultiDryRunQueries,
  useDryRunQueries,
  useExplainQuery,
  createExplainQueryKey,
  useExplainAI,
  // Funnel query hook
  useFunnelQuery,
  createFunnelQueryKey,
  // Flow query hook
  useFlowQuery,
  createFlowQueryKey,
} from './hooks/queries/index.js'
export type {
  UseCubeMetaQueryOptions,
  UseCubeMetaQueryResult,
  UseCubeLoadQueryOptions,
  UseCubeLoadQueryResult,
  UseMultiCubeLoadQueryOptions,
  UseMultiCubeLoadQueryResult,
  DebugDataEntry,
  UseExplainQueryOptions,
  UseExplainQueryResult,
  UseExplainAIOptions,
  UseExplainAIResult,
  // Flow query types
  UseFlowQueryOptions,
  UseFlowQueryResult,
} from './hooks/queries/index.js'

// Master coordination hook for AnalysisBuilder
export { useAnalysisBuilder } from './hooks/useAnalysisBuilderHook.js'
export type {
  UseAnalysisBuilderOptions,
  UseAnalysisBuilderResult,
} from './hooks/useAnalysisBuilderHook.js'

// Master coordination hook for DataBrowser
export { useDataBrowser } from './hooks/useDataBrowser.js'

// Master coordination hook for Dashboard
export { useDashboard } from './hooks/useDashboardHook.js'
export type {
  UseDashboardOptions,
  UseDashboardResult,
  UseDashboardActions,
} from './hooks/useDashboardHook.js'

// Zustand stores - AnalysisBuilder
export {
  useAnalysisBuilderStore,
  selectCurrentState,
  selectMetrics,
  selectBreakdowns,
  selectFilters,
  selectChartConfig,
  selectUIState,
  selectMultiQueryState,
  selectFunnelState,
} from './stores/analysisBuilderStore.js'
export type {
  AnalysisBuilderStore,
  AnalysisBuilderStoreState,
  AnalysisBuilderStoreActions,
  FieldModalMode,
} from './stores/analysisBuilderStore.js'

// Zustand stores - Dashboard
export {
  DashboardStoreProvider,
  useDashboardStore,
  useDashboardStoreApi,
  useDashboardStoreOptional,
  createDashboardStore,
  selectEditModeState,
  selectModalState,
  selectLayoutState,
  selectDebugData,
  selectPortletDebugData,
  selectEditModeActions,
  selectModalActions,
  selectLayoutActions,
  selectDebugDataActions,
  selectThumbnailDirty,
  selectAllActions,
} from './stores/dashboardStore.js'
export type {
  DashboardStore,
  DashboardStoreState,
  DashboardStoreActions,
  PortletDebugDataEntry,
  DragState,
  CreateDashboardStoreOptions,
  DashboardStoreProviderProps,
} from './stores/dashboardStore.js'

// Zustand stores - Notebook (Agentic AI)
export {
  NotebookStoreProvider,
  useNotebookStore,
  createNotebookStore,
  selectBlocks,
  selectMessages,
  selectIsStreaming,
  selectSessionId,
  selectInputValue,
  selectChatState,
  selectChatActions,
  selectBlockActions,
} from './stores/notebookStore.js'
export type {
  NotebookStore,
  NotebookStoreState,
  NotebookStoreActions,
  NotebookStoreProviderProps,
  NotebookConfig,
  NotebookBlock,
  PortletBlock,
  MarkdownBlock,
  ChatMessage,
  ToolCallRecord,
} from './stores/notebookStore.js'

// Agent chat hook
export { useAgentChat } from './hooks/useAgentChat.js'
export type { UseAgentChatOptions, UseAgentChatResult } from './hooks/useAgentChat.js'

// Multi-query validation utilities
export {
  validateMultiQueryConfig,
  validateTimeDimensionAlignment,
  validateMergeKeys,
  detectMeasureCollisions,
  detectAsymmetricDateRanges,
  isMultiQueryValid,
  getValidationSummary
} from './utils/multiQueryValidation.js'
export type {
  MultiQueryValidationError,
  MultiQueryValidationWarning,
  MultiQueryValidationResult
} from './utils/multiQueryValidation.js'

// Performance hooks
export { useTheme } from './hooks/useTheme.js'
export { useScrollDetection } from './hooks/useScrollDetection.js'
export { useElementVisibility } from './hooks/useElementVisibility.js'
export { useDrillInteraction } from './hooks/useDrillInteraction.js'

// Types
export type {
  PortletConfig,
  ChartType,
  BuiltInChartType,
  ChartAxisConfig,
  ChartDisplayConfig,
  ChartProps,
  ChartDataState,
  ChartExportHandler,
  ColorPalette,
  CubeQuery,
  CubeQueryOptions,
  CubeApiOptions,
  // Usage-event types
  UsageEventsClientOptions,
  UsageEventClientContext,
  UsageEventPayload,
  DashboardEntryType,
  CubeValidationIssue,
  CubeValidationReason,
  ChartPagination,
  ColumnFormatConfig,
  ColumnFormatKind,
  RowLinkConfig,
  DashboardConfig,
  PortletGroup,
  PortletGroupCell,
  // Feature config types
  FeaturesConfig,
  PortletActionId,
  XlsExportFeatureConfig,
  ThumbnailFeatureConfig,
  DashboardImportExportFeatureConfig,
  DashboardMeta,
  // Interval refresh types
  RefreshFeatureConfig,
  PortletRefreshConfig,
  DashboardRefreshConfig,
  PortletFreshness,
  // Portlet expand types
  PortletViewState,
  PortletExpandPayload,
  DateRangeHint,
  AnalyticsPortletRef,
  // Multi-query types
  MultiQueryConfig,
  QueryMergeStrategy,
  // Funnel types
  FunnelBindingKey,
  FunnelBindingKeyMapping,
  FunnelStep,
  FunnelConfig,
  FunnelStepResult,
  FunnelExecutionResult,
  FunnelChartData,
  FunnelValidationError,
  FunnelValidationResult,
  UseFunnelQueryOptions,
  UseFunnelQueryResult,
  // Flow types
  ServerFlowQuery,
  FlowQueryConfig,
  FlowChartData,
  FlowSliceState,
  SankeyNode,
  SankeyLink,
  FlowStartingStep,
  FlowResultRow,
} from './types.js'

export {
  isQueryConfig,
  isFunnelConfig,
  isFlowConfig,
  isRetentionConfig,
  isMultiQuery,
  isSingleQuery,
  isValidAnalysisConfig,
  createDefaultQueryConfig,
  createDefaultFunnelConfig,
  createDefaultFlowConfig,
  createDefaultRetentionConfig,
  createDefaultConfig,
  isValidAnalysisWorkspace,
  createDefaultWorkspace
} from './types/analysisConfig.js'
export type {
  AnalysisConfig,
  QueryAnalysisConfig,
  FunnelAnalysisConfig,
  FlowAnalysisConfig,
  RetentionAnalysisConfig,
  AnalysisWorkspace
} from './types/analysisConfig.js'

// Multi-query type guard
export { isMultiQueryConfig, isServerFunnelQuery, isServerFlowQuery, isSankeyData } from './types.js'

// Chart configuration types
export type {
  ChartTypeConfig,
  ChartConfigBuildContext,
  ChartTypeSelectedContext,
  DisplayOptionConfig,
  DisplayOptionEditorProps,
  AxisDropZoneConfig
} from './charts/chartConfigs.js'

// Chart plugin system
export type { ChartDefinition } from './charts/chartPlugin.js'
export { chartPluginRegistry } from './charts/chartPlugin.js'

// Color palettes
export { registerColorPalettes } from './utils/colorPalettes.js'

// Dimension value labels and colours
export { getDimensionCategories, getCategory, createCategoryLabeler } from './utils/dimensionCategories.js'
export type { CategoryPresentation } from './utils/dimensionCategories.js'

// Utilities
export { createDashboardLayout, formatChartData, highlightCodeBlocks } from './utils/index.js'
export { migrateConfig, migrateLegacyPortlet } from './utils/configMigration.js'
export { captureThumbnail, isThumbnailCaptureAvailable, warnIfScreenshotLibMissing } from './utils/thumbnail.js'
export { exportPortletToXlsx, isExportAvailable, portletXlsxFilename, warnIfExcelJsMissing } from './utils/exportXlsx.js'
export {
  createDashboardExport,
  serializeDashboardExport,
  parseDashboardExport,
  readDashboardExportFile,
  downloadDashboardExport,
  dashboardExportFilename,
  normalizeDashboardConfigForExport,
} from './utils/dashboardExport.js'
export type {
  DashboardExportFile,
  DashboardImportResult,
  DashboardImportError,
  DashboardImportWarning,
} from './utils/dashboardExport.js'
export type {
  DashboardImportExportState,
  PendingDashboardImport,
  FailedDashboardImport,
} from './hooks/dashboard/useDashboardImportExport.js'
export { compressAndEncode, decodeAndDecompress, generateShareUrl, parseShareUrl, isShareableSize } from './utils/shareUtils.js'

// Multi-query utilities
export {
  isMultiQueryData,
  mergeQueryResults,
  mergeResultsConcat,
  mergeResultsByKey,
  getCombinedFields,
  getQueryLabels,
  getQueryIndices,
  generateQueryLabel,
  validateMergeKey
} from './utils/multiQueryUtils.js'

// Chart-side gap filling (issue #1368)
export { fillChartRows, withChartGapFilling } from './utils/gapFilling.js'
export type { ChartGapFillOptions } from './utils/gapFilling.js'

// Funnel utilities
export {
  validateFunnelConfig,
  validateBindingKeyExists,
  validateStepQueries,
  validateBindingKeyForSteps,
  isMinimumFunnelConfigValid,
  getAvailableBindingKeyDimensions,
  getBindingKeyLabel,
} from './utils/funnelValidation.js'
export {
  // Keep for public API
  getBindingKeyField,
  getCubeNameFromQuery,
  formatDuration,
  transformServerFunnelResult,
  buildServerFunnelQuery,
  isFunnelData,
  // Backward compatibility (deprecated - use dedicated funnel mode instead)
  buildFunnelConfigFromQueries,
} from './utils/funnelExecution.js'

// Theme utilities
export {
  getThemeVariable,
  setThemeVariable,
  applyTheme,
  resetTheme,
  getTheme,
  setTheme,
  isDarkMode,
  watchThemeChanges,
  THEME_PRESETS
} from './theme/index.js'
export type { ThemeColorTokens, ThemeConfig, Theme } from './theme/index.js'

// Icon system
export {
  getIcon,
  getIconData,
  setIcon,
  registerIcons,
  resetIcons,
  getIconRegistry,
  getIconsByCategory,
  getMeasureTypeIcon,
  getChartTypeIcon,
  getFieldTypeIcon,
  DEFAULT_ICONS
} from './icons/index.js'
export type {
  IconCategory,
  IconProps,
  IconComponent,
  IconDefinition,
  IconRegistry,
  IconName,
  PartialIconRegistry
} from './icons/index.js'
