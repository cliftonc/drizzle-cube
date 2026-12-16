import type { ComponentType, ReactNode } from 'react'
import type { ChartAxisConfig, ChartDisplayConfig, ChartType, CubeMeta, CubeQuery } from '../types.js'
import type { AxisBuilderContext } from '../shared/chartConfigBuilders.js'

/**
 * Configuration for a single axis drop zone in the chart configuration UI
 */
export interface AxisDropZoneConfig {
  /** The key to store this field in chartConfig (e.g., 'xAxis', 'yAxis', 'sizeField') */
  key: string

  /** Display label for the drop zone */
  label: string

  /** Optional description/help text shown below the label */
  description?: string

  /** Whether at least one field is required in this drop zone */
  mandatory?: boolean

  /** Maximum number of items allowed in this drop zone */
  maxItems?: number

  /** Which field types this drop zone accepts */
  acceptTypes?: ('dimension' | 'timeDimension' | 'measure')[]

  /** Placeholder text when drop zone is empty */
  emptyText?: string

  /** Enable L/R axis toggle for items in this drop zone (for dual Y-axis support) */
  enableDualAxis?: boolean

  /**
   * Keep this zone out of automatic chart-config inference (the agent's
   * `inferChartConfig`). For zones whose meaning is subtractive or opt-in — the
   * records table's hidden columns being the case in point — filling them from
   * the query changes what renders rather than completing a partial config.
   */
  excludeFromInference?: boolean
}

/**
 * Configuration for a single display option
 */
export interface DisplayOptionConfig {
  /** The key to store this field in displayConfig */
  key: string
  
  /** Display label for the option */
  label: string
  
  /** Type of input control to render */
  type: 'boolean' | 'string' | 'number' | 'select' | 'color' | 'paletteColor' | 'axisFormat' | 'stringArray' | 'buttonGroup' | 'thresholdBands' | 'columnFormats' | 'rowLink'
  
  /** Default value for the option */
  defaultValue?: any
  
  /** Placeholder text for string/number inputs */
  placeholder?: string
  
  /** Options for select type */
  options?: Array<{ value: any; label: string }>
  
  /**
   * Which tab the option belongs on. Defaults to `display`.
   *
   * The Chart tab exists to answer "what feeds this chart", which for most
   * types is the axis drop zones. A content-first chart has no zones, and its
   * equivalent input is a display option — markdown's `content` being the case
   * in point, which is its whole substance and wants the room. Marking it
   * `chart` moves it there rather than leaving the tab empty and the editor
   * squeezed into a sidebar.
   */
  placement?: 'chart' | 'display'

  /** Help text shown below the input */
  description?: string

  /**
   * Shows the colour band picker on progress columns in a `columnFormats`
   * option. Set it only when the chart's renderer reads `progressBands`.
   */
  progressBands?: boolean

  /**
   * Fixed colours that a progress band can take, shown after the palette
   * swatches. A choice saves `{ value, color }` without `colorIndex`, and a
   * palette swatch saves `{ value, colorIndex }` without `color`. `label` is a
   * translation key, like the option `label`. `swatch` is the CSS colour of the
   * button. Give each choice its own `color`. Set it only when the chart's
   * renderer reads a band `color`.
   */
  progressBandColors?: Array<{ color: string; label: string; swatch: string }>

  /**
   * Lists a Plain kind after Text in a `columnFormats` option. Choosing Plain
   * saves `{ kind: 'plain' }`. Set it only when the chart's renderer shows a
   * `plain` column as written, unlike a `text` column.
   */
  plainKind?: boolean

  /**
   * The help under the URL template of a link column in a `columnFormats`
   * option — a translation key, like `label`. Set it when the chart's link
   * cells accept other URLs than the records table does. Defaults to
   * `chart.recordsTable.columnFormats.linkTemplateHelp`.
   */
  linkTemplateHelp?: string

  /** Visible rows for a string option's textarea. Defaults to 8. */
  rows?: number

  /**
   * Render a string option with syntax highlighting rather than as a plain
   * textarea. Only `markdownTemplate` exists, colouring `{{ }}` expressions,
   * `{% %}` tags and markdown headings.
   */
  syntax?: 'markdownTemplate'

  /**
   * External reference for options whose full syntax cannot fit in help text.
   * Rendered as a link after the description, so the panel can stay short
   * instead of restating a whole template language badly.
   */
  docsUrl?: string

  /** Label for the `docsUrl` link — a translation key, like `label`. */
  docsLabel?: string

  /** Minimum value for number inputs */
  min?: number
  
  /** Maximum value for number inputs */
  max?: number
  
  /** Step value for number inputs */
  step?: number

  /**
   * The columns a `columnFormats` option lists, in place of
   * `chartConfig.columns`. A chart that builds columns of its own returns them
   * here so each one can be formatted — computed columns, say, or the value
   * field whose format a pivot's columns take. It sees the chart and display
   * config only, not the result data.
   */
  columns?: (context: {
    chartConfig?: ChartAxisConfig
    displayConfig: ChartDisplayConfig
  }) => string[]

  /**
   * A component that renders in place of the standard control of this
   * option. It can wrap the standard control, for example to show it only
   * for one choice of a select, and it can change several display options in
   * one update. Omit it to render the standard control.
   */
  editor?: ComponentType<DisplayOptionEditorProps>
}

/**
 * What the `editor` of a display option receives.
 */
export interface DisplayOptionEditorProps {
  /** The chart's axis config, when the panel has one. */
  chartConfig?: ChartAxisConfig
  /** The current display config of the chart. */
  displayConfig: ChartDisplayConfig
  /** Saves a new display config. */
  onDisplayConfigChange: (config: ChartDisplayConfig) => void
  /**
   * Renders the standard control of the option. The control sends the
   * display config with its new value to `onChange`, in place of
   * `onDisplayConfigChange`.
   */
  renderInput: (onChange: (config: ChartDisplayConfig) => void) => ReactNode
}

/**
 * Split display options by which tab renders them.
 *
 * Shared by the Chart and Display panels so the two cannot disagree and leave
 * an option shown twice or not at all.
 */
export function optionsForPlacement(
  options: DisplayOptionConfig[] | undefined,
  placement: 'chart' | 'display'
): DisplayOptionConfig[] {
  return (options ?? []).filter((option) => (option.placement ?? 'display') === placement)
}

/**
 * Whether a chart type can be rendered with the current query shape.
 * Each chart's .config.ts declares its own `isAvailable` to keep requirements
 * co-located with the chart itself (rather than in a central switch).
 */
export interface ChartAvailability {
  /** Whether the chart type can be used with the current selections */
  available: boolean
  /** Translation key explaining why the chart is unavailable (for tooltip) */
  reason?: string
}

/**
 * Snapshot of the current query shape passed to each chart's `isAvailable`.
 */
export interface ChartAvailabilityContext {
  /** Number of measures selected */
  measureCount: number
  /**
   * Number of dimension-like breakdowns (regular dimensions + time dimensions).
   * A time dimension can serve any role a regular dimension does (categories,
   * axes, heatmap rows/columns, pie slices, etc.), so they are counted together.
   */
  dimensionCount: number
  /**
   * Number of time dimensions specifically. Only needed by charts that *require*
   * a time dimension (e.g. activityGrid).
   */
  timeDimensionCount: number
  /**
   * The chart type of the card, so a chart can refuse a switch from a chart
   * whose config it cannot take over. The same chart reaches
   * `buildChartConfig` as `previousChartType`. The analysis builder sets it in
   * every check: the chart picker and the auto-switch. When it is the chart's
   * own type, the check asks whether the card can keep the chart, and
   * unavailable lets the auto-switch move the card to another chart. The
   * auto-switch waits for the metadata before it checks a custom chart.
   */
  chartType?: ChartType
  /** The chart config of the card. Set with `chartType`. */
  chartConfig?: ChartAxisConfig
  /** The display config of the card. Set with `chartType`. */
  displayConfig?: ChartDisplayConfig
  /**
   * True while the cube metadata loads, false once it has loaded. Set with
   * `chartType`, and `undefined` only when a caller checks availability
   * without the card. A chart that needs the metadata to take over the card
   * can return unavailable while this is true.
   */
  metadataPending?: boolean
}

/**
 * Configuration for which elements in a chart support clicking (for drill-down)
 */
export interface ClickableElementsConfig {
  /** Bars in bar charts */
  bar?: boolean
  /** Points/dots in line/scatter charts */
  point?: boolean
  /** Slices in pie/donut charts */
  slice?: boolean
  /** Cells in heatmaps */
  cell?: boolean
  /** Nodes in treemaps, sankey diagrams */
  node?: boolean
  /** Areas in area charts */
  area?: boolean
  /** Rows in data tables */
  row?: boolean
}

/**
 * Complete configuration for a chart type
 */
export interface ChartTypeConfig {
  /** Display label for the chart type in the picker (e.g., 'Bar Chart', 'KPI Number') */
  label?: string

  /** Configuration for each drop zone */
  dropZones: AxisDropZoneConfig[]

  /** Simple display options (backward compatibility) - rendered as boolean checkboxes */
  displayOptions?: string[]

  /** Structured display options with metadata for different input types */
  displayOptionsConfig?: DisplayOptionConfig[]

  /** Optional custom validation function */
  validate?: (config: any) => { isValid: boolean; message?: string }

  /** Brief description of the chart */
  description?: string

  /** When to use this chart type */
  useCase?: string

  /** Whether this chart type skips query requirements (for content-based charts like markdown) */
  skipQuery?: boolean

  /**
   * The chart loads its own data. The dashboard portlet and the
   * AnalysisBuilder preview do not fetch. They still build the effective
   * query (dashboard filters, universal time filter, drill) and pass it to
   * the chart as `queryObject`. The chart owns its loading, error and empty
   * states, and the portlet shows no XLSX download and no debug data for it.
   * A Refresh sends a new `refreshId` to the chart and does not reload the
   * Cube query. A portlet or a preview with more than one query (a
   * multi-query, funnel, flow or retention analysis) shows a message in place
   * of the chart, because the chart reads one query only.
   */
  fetchesOwnData?: boolean

  /**
   * The chart reads one query only. A portlet or a preview with more than one
   * query (a multi-query, funnel, flow or retention analysis) shows a message
   * in place of the chart. A chart that sets `fetchesOwnData` reads one query
   * only also without this key. Set it on a chart that uses the portlet data
   * but must stay valid for a chart that loads its own data.
   */
  oneQueryOnly?: boolean

  /** Configuration for which elements support clicking (for drill-down) */
  clickableElements?: ClickableElementsConfig

  /**
   * Whether this chart type can render with the given query shape.
   * Omit to mean "always available".
   */
  isAvailable?: (ctx: ChartAvailabilityContext) => ChartAvailability

  /**
   * This chart lists individual records rather than aggregates, so the query
   * built for it must be `ungrouped`.
   *
   * Declared here rather than switched on a chart type inside the query
   * builders, and read from the eager registry so those stay data-driven — and
   * so a custom chart can opt in through the same flag.
   */
  recordGrain?: boolean

  /**
   * Builds this chart's config from the selected fields whenever the analysis
   * builder needs a default config for it: when the user picks this chart
   * type, when the builder switches to it, and when it fills an empty config.
   * Omit it to use the built-in rule for the chart type, or the default rule
   * (first breakdown on `xAxis`, every measure on `yAxis`) for a custom chart.
   *
   * When the user picks this chart type, the context also carries the chart
   * they leave, so a chart that shares its drop zones with another chart can
   * keep that chart's config.
   */
  buildChartConfig?: (context: ChartConfigBuildContext) => ChartAxisConfig

  /**
   * Two drop zones whose fields pair by position, such as the pivot field and
   * the cell value of a pivot table. When a field leaves the query, the
   * analysis builder also removes the field at the same position in the other
   * zone, so the later pairs keep their fields. A trailing field that has no
   * pair goes alone. Omit it to remove only the field that left the query.
   */
  pairedDropZones?: [string, string]

  /**
   * The drop zone that gets each field the user adds to the query while this
   * chart type is selected, as the built-in tables do with their columns.
   * The builder adds a field only when it is new in the query, when no drop
   * zone of the chart holds it, and when this drop zone already holds a
   * field. An empty drop zone keeps its meaning, for example a table that
   * shows every selected field when no column is set. A chart config that
   * changes together with the query, for example when the user cancels a
   * generated query, stays as it is. Omit it to leave added fields
   * unassigned.
   */
  addedFieldsDropZone?: string

  /**
   * Runs when the analysis builder switches the card to this chart type from
   * another chart type, for example when the user picks it in the chart
   * picker. It returns the display config for the first preview and the
   * save. Return `undefined` to cancel the switch, for example while the cube
   * metadata loads: the card keeps its chart, and the user can pick the chart
   * again. Loading a saved card does not run it. Omit it to keep the display
   * config as it is.
   */
  onChartTypeSelected?: (context: ChartTypeSelectedContext) => ChartDisplayConfig | undefined

  /**
   * Runs when the analysis builder switches the card from this chart type to
   * another chart type, before the `onChartTypeSelected` of the next chart.
   * It returns the display config that the next chart receives, for example
   * to keep a setting that this chart applied without a saved value. Omit it
   * to keep the display config as it is.
   */
  onChartTypeDeselected?: (displayConfig: ChartDisplayConfig, nextChartType: ChartType) => ChartDisplayConfig
}

/**
 * What a chart's `onChartTypeSelected` receives.
 */
export interface ChartTypeSelectedContext {
  /** The chart type the card leaves. */
  previousChartType: ChartType
  /**
   * The chart config of the new chart type: the axes from the auto-switch or
   * the AI response, or else the result of `buildChartConfig`.
   */
  chartConfig: ChartAxisConfig
  /**
   * The display config of the card, after the `onChartTypeDeselected` of the
   * chart type the card leaves.
   */
  displayConfig: ChartDisplayConfig
  /** The query of the card. */
  query: CubeQuery
  /** The cube metadata, or `null` when it has not loaded. */
  metadata: CubeMeta | null
  /** True while the cube metadata loads. */
  metadataPending: boolean
}

/**
 * What a chart's `buildChartConfig` receives: the selected fields and, when
 * the user picks the chart type, the chart type and config they leave.
 */
export interface ChartConfigBuildContext extends AxisBuilderContext {
  /** The chart type the user leaves. Set only when the user picks the chart type. */
  previousChartType?: ChartType
  /** The chart config the user leaves. Set only when the user picks the chart type. */
  previousChartConfig?: ChartAxisConfig
}

/**
 * Registry of all chart type configurations
 */
export interface ChartConfigRegistry {
  [chartType: string]: ChartTypeConfig
}

/**
 * Default configuration for charts without specific requirements
 */
export const defaultChartConfig: ChartTypeConfig = {
  dropZones: [
    {
      key: 'xAxis',
      label: 'chart.dropZone.xAxis.label',
      description: 'chart.dropZone.xAxis.description',
      mandatory: false,
      acceptTypes: ['dimension', 'timeDimension'],
      emptyText: 'chart.dropZone.xAxis.empty'
    },
    {
      key: 'yAxis',
      label: 'chart.dropZone.yAxis.label',
      description: 'chart.dropZone.yAxis.description',
      mandatory: false,
      acceptTypes: ['measure', 'dimension'],
      emptyText: 'chart.dropZone.yAxis.empty'
    },
    {
      key: 'series',
      label: 'chart.dropZone.series.label',
      description: 'chart.dropZone.series.description',
      mandatory: false,
      acceptTypes: ['dimension'],
      emptyText: 'chart.dropZone.series.empty'
    }
  ],
  displayOptions: ['showLegend', 'showGrid', 'showTooltip']
}

/**
 * Helper function to get configuration for a chart type
 */
export function getChartConfig(chartType: string, registry: ChartConfigRegistry): ChartTypeConfig {
  return registry[chartType] || defaultChartConfig
}