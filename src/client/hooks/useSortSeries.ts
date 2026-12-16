import { useCubeFeatures } from '../providers/CubeFeaturesProvider.js'
import type { ChartDisplayConfig } from '../types.js'

/**
 * Whether a chart orders its series largest first: the chart's own
 * `displayConfig.sortSeries`, else the host default `features.sortSeries`,
 * else false.
 */
export function useSortSeries(displayConfig: ChartDisplayConfig | undefined): boolean {
  const { features } = useCubeFeatures()
  return displayConfig?.sortSeries ?? features.sortSeries ?? false
}
