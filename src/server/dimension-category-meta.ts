import type { Dimension } from './types/cube.js'
import type { DimensionCategories, DimensionMeta } from './types/dimension-categories.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
}

function readColor(color: unknown) {
  if (isHexColor(color)) return color
  if (!isPlainRecord(color)) return
  const { paletteIndex, fallback } = color
  if (typeof paletteIndex !== 'number' || !Number.isInteger(paletteIndex) || paletteIndex < 0) return
  return { paletteIndex, ...(isHexColor(fallback) && { fallback }) }
}

export function readDimensionCategories(categories: unknown) {
  if (!isPlainRecord(categories)) return

  const entries: [string, NonNullable<DimensionCategories[string]>][] = []
  for (const [id, entry] of Object.entries(categories)) {
    if (!isPlainRecord(entry)) continue
    const label = typeof entry.label === 'string' ? entry.label : undefined
    const color = readColor(entry.color)
    if (label !== undefined || color !== undefined) {
      entries.push([id, { ...(label !== undefined && { label }), ...(color !== undefined && { color }) }])
    }
  }
  if (entries.length > 0) return Object.fromEntries(entries)
}

/** Project public display fields from the explicit schema opt-in. */
export function getDimensionCategoryMeta(dimension: Dimension | undefined): DimensionMeta | undefined {
  if (dimension?.type !== 'string' || dimension.shown === false) return
  const categories = readDimensionCategories(dimension.categories)
  if (categories) return { categories }
}
