import { useState } from 'react'
import { getChartTypeIcon } from '../client/icons/index.js'
import { chartConfigRegistry } from '../client/charts/chartConfigRegistry.js'
import { useTranslation } from '../client/hooks/useTranslation.js'
import { isChartAvailable } from './chartAutoSelect.js'
// The picker offers exactly what the app can render, in list order — see chartTypes.ts.
import { MCP_APP_CHART_TYPES, type McpAppChartType } from './chartTypes.js'

interface McpChartSwitcherProps {
  selected: McpAppChartType
  query: any
  rowCount: number
  hasFlowData: boolean
  onSelect: (chartType: McpAppChartType) => void
}

export default function McpChartSwitcher({ selected, query, rowCount, hasFlowData, onSelect }: McpChartSwitcherProps) {
  const [isOpen, setIsOpen] = useState(false)
  const { t } = useTranslation()

  // Chart configs store translation keys (e.g., 'chart.bar.label') —
  // resolve them via t() at render time. Falls back to the type id
  // if no config/label is registered for the chart type.
  const getLabel = (type: string): string => {
    const key = chartConfigRegistry[type]?.label
    return key ? t(key) : type
  }

  const SelectedIcon = getChartTypeIcon(selected)
  const selectedLabel = getLabel(selected)

  return (
    <div className="dc-mcp-chart-switcher">
      {/* Trigger button */}
      <button
        type="button"
        className="dc-mcp-chart-switcher-trigger"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
      >
        <SelectedIcon className="dc-mcp-chart-switcher-icon" />
        <span>{selectedLabel}</span>
        <svg
          className="dc-mcp-chart-switcher-caret"
          width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* Dropdown */}
      {isOpen && (
        <div className="dc-mcp-chart-switcher-menu">
          <div className="dc-mcp-chart-switcher-grid">
            {MCP_APP_CHART_TYPES.map(ct => {
              const available = isChartAvailable(ct, query, rowCount, hasFlowData)
              const Icon = getChartTypeIcon(ct)

              return (
                <button
                  key={ct}
                  type="button"
                  className="dc-mcp-chart-switcher-option"
                  data-selected={ct === selected}
                  onClick={() => {
                    if (!available) return
                    onSelect(ct)
                    setIsOpen(false)
                  }}
                  disabled={!available}
                >
                  <Icon className="dc-mcp-chart-switcher-option-icon" />
                  <span className="dc-mcp-chart-switcher-option-label">{getLabel(ct)}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
