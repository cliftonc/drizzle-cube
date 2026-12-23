import { useCubeFeatures } from '../providers/CubeFeaturesProvider.js'
import { getColorPalettes, type ColorPalette } from '../utils/colorPalettes.js'

/**
 * The palettes in the order that the palette pickers list them: by label, with
 * the palette named `default` first when `features.defaultPaletteFirst` is on.
 */
export function usePickerColorPalettes(): ColorPalette[] {
  const { features } = useCubeFeatures()
  const palettes = getColorPalettes().slice().sort((a, b) => a.label.localeCompare(b.label))
  if (!features.defaultPaletteFirst) return palettes
  return palettes.sort((a, b) => Number(b.name === 'default') - Number(a.name === 'default'))
}
