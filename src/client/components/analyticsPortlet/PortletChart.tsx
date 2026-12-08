/**
 * Resolves the portlet's data for the active mode and renders the lazy chart
 * (with the sankey/sunburst toggle and drill wiring). Extracted from
 * AnalyticsPortlet to keep the component flat. No behaviour change.
 */

import { LazyChart, isValidChartType } from '../../charts/ChartLoader.js'
import { useTranslation } from '../../hooks/useTranslation.js'
import type { ChartAxisConfig, ChartDisplayConfig, ChartExportHandler, ChartPagination, ChartProps, ChartType, CubeQuery } from '../../types.js'
import type { FlowChartData } from '../../types/flow.js'
import type { RetentionChartData } from '../../types/retention.js'
import type { ColorPalette } from '../../utils/colorPalettes.js'

type Height = string | number

interface ResultSetLike {
  tablePivot: () => unknown
  rawData: () => unknown
}

export interface PortletChartProps {
  chartType: ChartType
  height: Height
  shouldSkipQuery: boolean
  isMultiQuery: boolean
  isFunnelMode: boolean
  isFlowMode: boolean
  isRetentionMode: boolean
  resultSet: ResultSetLike | null
  multiQueryData: unknown[] | null
  flowChartData: FlowChartData | null
  retentionChartData: RetentionChartData | null
  chartConfig?: ChartAxisConfig
  displayConfig?: ChartDisplayConfig
  activeQuery: CubeQuery | null
  pagination?: ChartPagination
  colorPalette?: ColorPalette
  drillEnabled: boolean
  currentChartConfig?: ChartAxisConfig | null
  onDataPointClick?: (...args: any[]) => void
  initialViewState?: unknown
  onViewStateChange?: (state: unknown) => void
  /** Registers the export of the chart (`ChartProps.onExportReady`) */
  onExportReady?: (handler: ChartExportHandler | null) => void
  /** Receives each export the chart runs (`ChartProps.onExported`) */
  onExported?: ChartProps['onExported']
  /** The id of the latest portlet Refresh (`ChartProps.refreshId`) */
  refreshId?: string | null
  /** The title of the portlet (`ChartProps.title`) */
  title?: string
  /** Receives the data reports of a chart that loads its own data (`ChartProps.onDataStateChange`) */
  onDataStateChange?: ChartProps['onDataStateChange']
}

/**
 * Resolve the chart data array (or flow/retention structure) for the active mode.
 */
function resolvePortletData(props: PortletChartProps): unknown {
  const {
    shouldSkipQuery,
    isRetentionMode,
    isFlowMode,
    isFunnelMode,
    isMultiQuery,
    resultSet,
    multiQueryData,
    flowChartData,
    retentionChartData,
    chartType
  } = props

  // Charts that don't use query data
  if (shouldSkipQuery) return []
  // Retention charts expect { rows: [], periods: [] } structure
  if (isRetentionMode) return retentionChartData || { rows: [], periods: [] }
  // Sankey chart expects { nodes: [], links: [] } structure
  if (isFlowMode) return flowChartData || { nodes: [], links: [] }
  if (isFunnelMode) return multiQueryData || []
  if (isMultiQuery) return multiQueryData || []
  if (!resultSet) return []

  switch (chartType) {
    case 'pie':
    case 'table':
    case 'recordsTable':
      return resultSet.tablePivot()
    default:
      return resultSet.rawData()
  }
}

export function PortletChart(props: PortletChartProps) {
  const { t } = useTranslation()
  const {
    chartType,
    height,
    chartConfig,
    displayConfig,
    activeQuery,
    pagination,
    colorPalette,
    drillEnabled,
    currentChartConfig,
    onDataPointClick,
    initialViewState,
    onViewStateChange,
    onExportReady,
    onExported,
    refreshId,
    title,
    onDataStateChange
  } = props

  try {
    // Determine effective chart type (handles sankey/sunburst toggle)
    const effectiveChartType = chartType === 'sankey' &&
      (displayConfig as Record<string, unknown>)?.flowVisualization === 'sunburst'
        ? 'sunburst'
        : chartType

    // Handle unsupported chart types
    if (!isValidChartType(effectiveChartType)) {
      return (
        <div className="dc:flex dc:items-center dc:justify-center dc:w-full" style={{ height }}>
          <div className="dc:text-center text-dc-text-muted">
            <div className="dc:text-sm dc:font-semibold dc:mb-1">{t('portlet.unsupportedChartType')}</div>
            <div className="dc:text-xs">{effectiveChartType}</div>
          </div>
        </div>
      )
    }

    // Cast to unknown[] for ChartProps - specific charts (like Sankey) handle their own data format
    // Markdown is no longer special-cased to an empty array: with a query
    // attached it renders its content as a template over these rows.
    const chartData = resolvePortletData(props) as unknown as unknown[]

    // Use drill chart config if available, otherwise fall back to original
    const effectiveChartConfig = (drillEnabled && currentChartConfig)
      ? currentChartConfig
      : chartConfig

    return (
      <LazyChart
        chartType={effectiveChartType}
        data={chartData}
        chartConfig={effectiveChartConfig}
        displayConfig={displayConfig}
        queryObject={activeQuery ?? undefined}
        pagination={pagination}
        height={height}
        colorPalette={colorPalette}
        onDataPointClick={drillEnabled ? onDataPointClick : undefined}
        drillEnabled={drillEnabled}
        initialViewState={initialViewState}
        onViewStateChange={onViewStateChange}
        onExportReady={onExportReady}
        onExported={onExported}
        refreshId={refreshId}
        title={title}
        onDataStateChange={onDataStateChange}
        fallback={
          <div
            className="dc:flex dc:items-center dc:justify-center dc:w-full"
            style={{ height: typeof height === 'number' ? `${height}px` : height }}
          >
            <div className="dc:animate-pulse bg-dc-surface-secondary dc:rounded-sm dc:w-full dc:h-full dc:min-h-[100px]" />
          </div>
        }
      />
    )
  } catch (error) {
    console.error('Chart rendering error:', error)
    return (
      <div className="dc:flex dc:items-center dc:justify-center dc:w-full text-dc-text-muted dc:p-4" style={{ height }}>
        <div className="dc:text-center">
          <div className="dc:text-sm dc:font-semibold dc:mb-1">{t('portlet.unableToRender')}</div>
          <div className="dc:text-xs text-dc-text-secondary">{error instanceof Error ? error.message : t('errorBoundary.unknownError')}</div>
        </div>
      </div>
    )
  }
}
