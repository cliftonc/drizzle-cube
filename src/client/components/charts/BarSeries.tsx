import React from 'react'
import { Bar, Cell } from 'recharts'
import { CHART_COLORS, POSITIVE_COLOR, NEGATIVE_COLOR } from '../../utils/chartConstants.js'
import { getCategoryColors } from '../../utils/dimensionCategories.js'
import type { ColorPalette } from '../../types.js'
import type { ChartDataPointClickEvent } from '../../types/drill.js'

interface BarSeriesProps {
  seriesKey: string
  index: number
  /** Original field name backing this series key (for axis assignment + drill). */
  originalField: string | undefined
  axisId: 'left' | 'right'
  stackId: string | undefined
  chartData: Record<string, any>[]
  enhancedChartData: Record<string, any>[]
  categories?: readonly { value: unknown; color?: string }[]
  colorPalette?: ColorPalette
  hoveredLegend: string | null
  usePositiveNegativeColoring: boolean
  useColorByCategory: boolean
  drillEnabled?: boolean
  onDataPointClick?: (event: ChartDataPointClickEvent) => void
}

/** Opacity for a bar/cell given the currently hovered legend key. */
function hoverOpacity(hoveredLegend: string | null, seriesKey: string): number {
  if (!hoveredLegend) return 1
  return hoveredLegend === seriesKey ? 1 : 0.3
}

/**
 * Single `<Bar>` for a series key.
 *
 * Renders per-bar colors and keeps category drill clicks tied to stored values.
 */
export function BarSeries({
  seriesKey,
  index,
  originalField,
  axisId,
  stackId,
  chartData,
  enhancedChartData,
  categories,
  colorPalette,
  hoveredLegend,
  usePositiveNegativeColoring,
  useColorByCategory,
  drillEnabled,
  onDataPointClick
}: BarSeriesProps) {
  const palette = colorPalette?.colors?.length ? colorPalette.colors : CHART_COLORS
  const baseFill = usePositiveNegativeColoring
    ? POSITIVE_COLOR
    : palette[index % palette.length] || CHART_COLORS[index % CHART_COLORS.length]
  const colors = useColorByCategory && categories ? getCategoryColors(categories, palette, 'bar') : palette
  const perBarFill = usePositiveNegativeColoring || useColorByCategory || categories?.some(category => category.color)

  const handleClick = (barData: any, dataIndex: number, event: React.MouseEvent) => {
    if (onDataPointClick && drillEnabled && barData) {
      const category = categories?.[dataIndex]
      if (category && (category.value == null || category.value === '')) return
      onDataPointClick({
        dataPoint: enhancedChartData[dataIndex] || barData,
        clickedField: originalField || seriesKey,
        xValue: category ? category.value : barData.name,
        position: { x: event.clientX, y: event.clientY },
        nativeEvent: event
      })
    }
  }

  return (
    <Bar
      dataKey={seriesKey}
      yAxisId={axisId}
      stackId={stackId}
      // Soften the top corners of standalone bars. Stacked bars keep square
      // corners so segments still butt up against each other cleanly.
      radius={stackId ? undefined : [2, 2, 0, 0]}
      fill={baseFill}
      fillOpacity={hoverOpacity(hoveredLegend, seriesKey)}
      cursor={drillEnabled ? 'pointer' : undefined}
      onClick={handleClick}
    >
      {perBarFill && chartData.map((entry, entryIndex) => {
        const value = entry[seriesKey]
        const automaticFill = useColorByCategory ? colors[entryIndex % colors.length] : baseFill
        const fill = usePositiveNegativeColoring && typeof value === 'number' && value < 0
          ? NEGATIVE_COLOR
          : automaticFill
        return (
          <Cell
            key={`cell-${entryIndex}`}
            fill={categories?.[entryIndex]?.color ?? fill}
            fillOpacity={hoverOpacity(hoveredLegend, seriesKey)}
          />
        )
      })}
    </Bar>
  )
}
