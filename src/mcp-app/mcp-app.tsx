import React, { useState, useCallback, useMemo, useLayoutEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { useApp } from '@modelcontextprotocol/ext-apps/react'
import type { App } from '@modelcontextprotocol/ext-apps'
import { I18nProvider } from '../client/providers/I18nProvider.js'
import { useTranslation } from '../client/hooks/useTranslation.js'

// Real chart components
import BarChart from '../client/components/charts/BarChart.js'
import LineChart from '../client/components/charts/LineChart.js'
import AreaChart from '../client/components/charts/AreaChart.js'
import PieChart from '../client/components/charts/PieChart.js'
import ScatterChart from '../client/components/charts/ScatterChart.js'
import TreeMapChart from '../client/components/charts/TreeMapChart.js'
import KpiNumber from '../client/components/charts/KpiNumber.js'
import KpiDelta from '../client/components/charts/KpiDelta.js'
import KpiText from '../client/components/charts/KpiText.js'
import DataTable from '../client/components/charts/DataTable.js'
import RecordsTable from '../client/components/charts/RecordsTable.js'
import RadarChart from '../client/components/charts/RadarChart.js'
import RadialBarChart from '../client/components/charts/RadialBarChart.js'
import BubbleChart from '../client/components/charts/BubbleChart.js'
import FunnelChart from '../client/components/charts/FunnelChart.js'
import WaterfallChart from '../client/components/charts/WaterfallChart.js'
import GaugeChart from '../client/components/charts/GaugeChart.js'
import BoxPlotChart from '../client/components/charts/BoxPlotChart.js'
import CandlestickChart from '../client/components/charts/CandlestickChart.js'
import ActivityGridChart from '../client/components/charts/ActivityGridChart.js'
import MeasureProfileChart from '../client/components/charts/MeasureProfileChart.js'
import SankeyChart from '../client/components/charts/SankeyChart.js'
import SunburstChart from '../client/components/charts/SunburstChart.js'
import HeatMapChart from '../client/components/charts/HeatMapChart.js'
import MarkdownChart from '../client/components/charts/MarkdownChart.js'

// Context & types
import { CubeMetaContext, type CubeMetaContextValue } from '../client/providers/CubeMetaContext.js'
import type { ChartAxisConfig, ChartDisplayConfig, FieldLabelMap, ChartProps, ColorPalette } from '../client/types.js'
import { isSankeyData } from '../client/types/flow.js'

// Chart type selector (MCP-specific: only shows types with real components)
import McpChartSwitcher from './McpChartSwitcher.js'

// Auto-selection
import { autoSelectChartType, deriveChartConfig, type ChartSelection } from './chartAutoSelect.js'
import { isMcpAppChartType, type McpAppChartType } from './chartTypes.js'
import { parseLoadResult, type LoadResult } from './parseLoadResult.js'
import { fillChartRows } from '../client/utils/gapFilling.js'
import { applyHostContext, applyFallbackTheme, applyFixedTheme } from './theme-bridge.js'
import './global.css'

// The MCP App is a single inlined HTML bundle, so components are static imports
// rather than ChartLoader's lazy map. Typed as an exhaustive record over
// `McpAppChartType`: listing a type in `MCP_APP_CHART_TYPES` without importing its
// component here is a typecheck error, which is what keeps the two in step.
const chartComponentMap: Record<McpAppChartType, React.ComponentType<ChartProps>> = {
  bar: BarChart,
  line: LineChart,
  area: AreaChart,
  pie: PieChart,
  scatter: ScatterChart,
  treemap: TreeMapChart,
  kpiNumber: KpiNumber,
  kpiDelta: KpiDelta,
  kpiText: KpiText,
  table: DataTable,
  recordsTable: RecordsTable,
  radar: RadarChart,
  radialBar: RadialBarChart,
  bubble: BubbleChart,
  funnel: FunnelChart,
  waterfall: WaterfallChart,
  gauge: GaugeChart,
  boxPlot: BoxPlotChart,
  candlestick: CandlestickChart,
  activityGrid: ActivityGridChart,
  measureProfile: MeasureProfileChart,
  sankey: SankeyChart,
  sunburst: SunburstChart,
  heatmap: HeatMapChart,
  markdown: MarkdownChart,
}

function buildLabelMapFromAnnotation(annotation: any): FieldLabelMap {
  const map: FieldLabelMap = {}
  for (const [key, val] of Object.entries(annotation?.measures || {}))
    map[key] = (val as any).title || key.split('.')[1] || key
  for (const [key, val] of Object.entries(annotation?.dimensions || {}))
    map[key] = (val as any).title || key.split('.')[1] || key
  for (const [key, val] of Object.entries(annotation?.timeDimensions || {}))
    map[key] = (val as any).title || key.split('.')[1] || key
  return map
}

function pluralKey(base: string, count: number): string {
  return count === 1 ? base : `${base}Plural`
}

function formatFooterCounts(
  t: (key: string, params?: Record<string, unknown>) => string,
  rowCount: number,
  measureCount: number,
  dimensionCount: number,
): string {
  const parts: string[] = [t(pluralKey('mcp.footer.rows', rowCount), { count: rowCount })]
  if (measureCount > 0) {
    parts.push(t(pluralKey('mcp.footer.measures', measureCount), { count: measureCount }))
  }
  if (dimensionCount > 0) {
    parts.push(t(pluralKey('mcp.footer.dimensions', dimensionCount), { count: dimensionCount }))
  }
  return parts.join(' | ')
}

function fallbackLabel(field: string): string {
  const parts = field.split('.')
  const name = parts.length > 1 ? parts[1] : parts[0]
  return name
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, s => s.toUpperCase())
    .trim()
}

interface ChartHint {
  /** Raw type from the host payload — narrowed via `isMcpAppChartType` before use. */
  type?: string
  title?: string
  chartConfig?: ChartAxisConfig
  displayConfig?: ChartDisplayConfig
  // Backward-compat flat aliases
  xAxis?: string
  yAxis?: string[]
}

/**
 * The field arrangement a chart component reads, from an auto-derived selection.
 *
 * Both the load path and the switcher go through here: a chart that lays out
 * something other than x/y axes — the records table uses `columns` — would
 * otherwise render unconfigured on whichever path forgot to copy its field.
 */
function toChartAxisConfig(selection: ChartSelection): ChartAxisConfig {
  return {
    xAxis: selection.xAxis,
    yAxis: selection.yAxis,
    series: selection.series,
    valueField: selection.valueField,
    columns: selection.columns,
  }
}

/** Normalize a chart hint into chartConfig + displayConfig */
function normalizeHint(
  hint: ChartHint,
  baseChartConfig: ChartAxisConfig,
  chartType: McpAppChartType,
): {
  chartConfig: ChartAxisConfig
  displayConfig: ChartDisplayConfig
} {
  // Start with derived values for the current chart type
  let chartConfig: ChartAxisConfig = { ...baseChartConfig }
  let displayConfig: ChartDisplayConfig = {}
  const canOverrideChartConfig = hint.type === chartType

  // Structured config from hint takes priority only when the hint explicitly targets this chart type
  if (canOverrideChartConfig && hint.chartConfig) {
    chartConfig = { ...chartConfig, ...hint.chartConfig }
  }
  if (hint.displayConfig) {
    displayConfig = { ...displayConfig, ...hint.displayConfig }
  }

  // Flat aliases override only when the hint explicitly targets this chart type
  if (canOverrideChartConfig && hint.xAxis) {
    chartConfig.xAxis = [hint.xAxis]
  }
  if (canOverrideChartConfig && hint.yAxis) {
    chartConfig.yAxis = hint.yAxis
  }

  return { chartConfig, displayConfig }
}

type ChartConfigSource = 'auto' | 'hint' | 'manual'

export function McpApp() {
  const [result, setResult] = useState<LoadResult | null>(null)
  const [chartType, setChartType] = useState<McpAppChartType>('table')
  const [chartConfig, setChartConfig] = useState<ChartAxisConfig>({})
  const [displayConfig, setDisplayConfig] = useState<ChartDisplayConfig>({})
  const [chartConfigSource, setChartConfigSource] = useState<ChartConfigSource>('auto')
  const [chartHint, setChartHint] = useState<ChartHint | null>(null)
  const chartHintRef = useRef<ChartHint | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [appRef, setAppRef] = useState<App | null>(null)
  const { t } = useTranslation()
  const appConfig = useMemo(readMcpAppConfig, [])
  const fixedTheme = appConfig.theme === 'light' || appConfig.theme === 'dark' ? appConfig.theme : null
  const colorPalette = useMemo<ColorPalette | undefined>(() => (
    isUsableColorPalette(appConfig.colorPalette)
      ? { name: 'host', label: 'Host', colors: appConfig.colorPalette.colors, gradient: appConfig.colorPalette.gradient }
      : undefined
  ), [appConfig])

  const labelMap = useMemo<FieldLabelMap>(() => {
    if (!result?.annotation) return {}
    return buildLabelMapFromAnnotation(result.annotation)
  }, [result?.annotation])

  const dimensionAnnotations: unknown = result?.annotation?.dimensions
  const metaContextValue = useMemo<CubeMetaContextValue>(() => ({
    meta: null,
    dimensionAnnotations,
    labelMap,
    metaLoading: false,
    metaError: null,
    getFieldLabel: (fieldName: string) => labelMap[fieldName] || fallbackLabel(fieldName),
    refetchMeta: () => {},
  }), [labelMap, dimensionAnnotations])

  const processResult = useCallback((res: unknown, hint?: ChartHint | null) => {
    try {
      const outcome = parseLoadResult(res)
      if (!outcome.ok) {
        setError(outcome.error === 'noTextContent'
          ? t('mcp.error.noTextContent')
          : t('mcp.error.invalidResultFormat'))
        return
      }

      // The server returns observed rows only; fill time gaps for the chart
      // as the dashboard does (issue #1368)
      const parsed = outcome.result.query
        ? {
          ...outcome.result,
          data: fillChartRows(outcome.result.data, outcome.result.query, outcome.result.annotation, {
            fillMissingDates: hint?.displayConfig?.fillMissingDates
          })
        }
        : outcome.result
      setResult(parsed)
      setError(null)

      const query = parsed.query || {}
      const nextHint = hint || null
      const autoChartType = autoSelectChartType(query, parsed.data)
      // A hint type only wins if the app can actually render it; otherwise fall
      // back to auto-selection rather than rendering an empty frame.
      const resolvedChartType = isMcpAppChartType(nextHint?.type) ? nextHint.type : autoChartType
      const derivedSelection = deriveChartConfig(query, parsed.data, resolvedChartType)
      const derivedChartConfig = toChartAxisConfig(derivedSelection)

      chartHintRef.current = nextHint
      setChartHint(nextHint)

      if (nextHint) {
        const normalizedHint = normalizeHint(nextHint, derivedChartConfig, resolvedChartType)
        setChartType(resolvedChartType)
        setChartConfig(normalizedHint.chartConfig)
        setDisplayConfig(normalizedHint.displayConfig)
        setChartConfigSource('hint')
      } else {
        setChartType(derivedSelection.chartType)
        setChartConfig(derivedChartConfig)
        setDisplayConfig({})
        setChartConfigSource('auto')
      }
    } catch (err) {
      setError(t('mcp.error.parseFailed', { message: err instanceof Error ? err.message : String(err) }))
    }
  }, [t])

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: 'Drizzle Cube Visualization', version: '1.0.0' },
    capabilities: {},
    onAppCreated: (appInstance) => {
      setAppRef(appInstance)
      appInstance.ontoolinput = (params) => {
        setLoading(true)
        const args = params?.arguments as Record<string, unknown> | undefined
        const hint = (args?.chart as ChartHint | undefined) ?? null
        chartHintRef.current = hint
        if (hint) setChartHint(hint)

        const sc = (params as any)?.structuredContent
        if (sc) {
          setLoading(false)
          processResult(sc, hint)
        }
      }
      appInstance.ontoolresult = (res) => {
        setLoading(false)
        processResult(res, chartHintRef.current)
      }
      // The event carries only the changed fields; `getHostContext()` holds the merged context
      appInstance.onhostcontextchanged = (ctx) => {
        applyHostContext(appInstance.getHostContext() ?? ctx, { hostColors: fixedTheme === null })
      }
    },
  })

  // A layout effect sets the theme before the first paint, so a fixed dark theme shows no light frame
  useLayoutEffect(() => {
    if (fixedTheme) {
      applyFixedTheme(fixedTheme)
    } else {
      applyFallbackTheme()
    }
  }, [fixedTheme])

  // `connect()` keeps the host context of `ui/initialize` but fires no change event for it
  useLayoutEffect(() => {
    const hostContext = app?.getHostContext()
    if (hostContext) {
      applyHostContext(hostContext, { hostColors: fixedTheme === null })
    }
  }, [app, fixedTheme])

  const handleChartTypeChange = useCallback((ct: McpAppChartType) => {
    if (!result) return

    const derivedSelection = deriveChartConfig(result.query || {}, result.data || [], ct)

    setChartType(derivedSelection.chartType)
    setChartConfig(toChartAxisConfig(derivedSelection))
    setDisplayConfig({})
    setChartConfigSource('manual')
  }, [result])

  void function handleRequery(query: Record<string, unknown>) {
    const currentApp = appRef || app
    if (!currentApp) return
    setLoading(true)
    currentApp.callServerTool({ name: 'load', arguments: { query } })
      .then(res => processResult(res))
      .catch(err => setError(t('mcp.error.queryFailed', { message: err instanceof Error ? err.message : String(err) })))
      .finally(() => setLoading(false))
  }

  if (connectError) {
    return (
      <div className="dc-mcp-app-error">
        <strong>{t('mcp.error.connectionLabel')}</strong> {connectError.message}
      </div>
    )
  }

  if (error) {
    return (
      <div className="dc-mcp-app-error">
        <strong>{t('mcp.error.errorLabel')}</strong> {error}
      </div>
    )
  }

  if (loading || !isConnected) {
    return (
      <div className="dc-mcp-app-status">
        <svg className="dc-mcp-app-spinner" width="20" height="20" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" fill="none" strokeDasharray="31.4 31.4" strokeLinecap="round" />
        </svg>
        {!isConnected ? t('mcp.status.connecting') : t('mcp.status.loading')}
      </div>
    )
  }

  if (!result) {
    return (
      <div className="dc-mcp-app-status dc-mcp-app-waiting">
        {t('mcp.status.waiting')}
      </div>
    )
  }

  const query = result.query || {}
  const hasFlowData = isSankeyData(result.data[0])
  const ChartComponent = chartComponentMap[chartType] || DataTable
  const chartTitle = chartHint?.title && chartConfigSource !== 'auto'
    ? chartHint.title
    : null

  return (
    <CubeMetaContext.Provider value={metaContextValue}>
      <div className="dc-mcp-app">
        <div className="dc-mcp-app-header">
          {chartTitle ? (
            <div className="dc-mcp-app-title">
              {chartTitle}
            </div>
          ) : <div />}
          <McpChartSwitcher
            selected={chartType}
            query={query}
            rowCount={result.data.length}
            hasFlowData={hasFlowData}
            onSelect={handleChartTypeChange}
          />
        </div>
        {/* The chart reads its height from the prop, so the frame keeps it inline */}
        <div className="dc-mcp-app-chart" style={{ height: 360 }}>
          <ChartComponent
            data={result.data}
            chartConfig={chartConfig}
            displayConfig={displayConfig}
            queryObject={query}
            height={360}
            colorPalette={colorPalette}
          />
        </div>
        <div className="dc-mcp-app-footer">
          {formatFooterCounts(t, result.data.length, query.measures?.length ?? 0, query.dimensions?.length ?? 0)}
        </div>
      </div>
    </CubeMetaContext.Provider>
  )
}

// ────────────────────────────────────────────────────────────
// Locale resolution
// ────────────────────────────────────────────────────────────

interface McpAppWindowConfig {
  defaultLocale?: string
  detectBrowserLocale?: boolean
  theme?: 'host' | 'light' | 'dark'
  colorPalette?: Pick<ColorPalette, 'colors' | 'gradient'>
}

/**
 * A palette needs one series color and two gradient colors, or the charts break.
 * The app uses the default palette for anything else.
 */
function isUsableColorPalette(
  palette: McpAppWindowConfig['colorPalette']
): palette is Pick<ColorPalette, 'colors' | 'gradient'> {
  return Array.isArray(palette?.colors) && palette.colors.length >= 1 &&
    palette.colors.every(color => typeof color === 'string') &&
    Array.isArray(palette.gradient) && palette.gradient.length >= 2 &&
    palette.gradient.every(color => typeof color === 'string')
}

/** The config that the server injects into the page (see `injectMcpAppConfig`). */
function readMcpAppConfig(): McpAppWindowConfig {
  return (typeof window !== 'undefined' && (window as any).__DRIZZLE_CUBE_MCP_APP_CONFIG__) || {}
}

function resolveMcpAppLocale(): string {
  const { defaultLocale = 'en-GB', detectBrowserLocale = true } = readMcpAppConfig()

  if (detectBrowserLocale && typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language
  }
  return defaultLocale
}

// ────────────────────────────────────────────────────────────
// Mount
// ────────────────────────────────────────────────────────────

const rootElement = typeof document !== 'undefined' ? document.getElementById('root') : null

if (rootElement) {
  const root = createRoot(rootElement)
  root.render(
    <I18nProvider locale={resolveMcpAppLocale()}>
      <McpApp />
    </I18nProvider>
  )
}
