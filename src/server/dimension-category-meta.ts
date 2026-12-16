import { t } from '../i18n/runtime.js'
import type { Cube, Dimension } from './types/cube.js'
import type { DimensionCategories, DimensionMeta } from './types/dimension-categories.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
}

function readColor(color: unknown, onInvalid?: () => void) {
  if (color === undefined) return
  if (isHexColor(color)) return color
  if (isPlainRecord(color)) {
    const { paletteIndex, fallback } = color
    if (typeof paletteIndex === 'number' && Number.isInteger(paletteIndex) && paletteIndex >= 0) {
      const validFallback = isHexColor(fallback)
      if (fallback !== undefined && !validFallback) onInvalid?.()
      return { paletteIndex, ...(validFallback && { fallback }) }
    }
  }
  onInvalid?.()
}

export function readDimensionCategories(categories: unknown, onInvalid?: () => void) {
  if (!isPlainRecord(categories)) {
    if (categories !== undefined) onInvalid?.()
    return
  }

  const entries: [string, NonNullable<DimensionCategories[string]>][] = []
  for (const [id, entry] of Object.entries(categories)) {
    if (!isPlainRecord(entry)) {
      onInvalid?.()
      continue
    }
    const label = typeof entry.label === 'string' ? entry.label : undefined
    if (entry.label !== undefined && label === undefined) onInvalid?.()
    const color = readColor(entry.color, onInvalid)
    if (label !== undefined || color !== undefined) {
      entries.push([id, { ...(label !== undefined && { label }), ...(color !== undefined && { color }) }])
    }
  }
  if (entries.length > 0) return Object.fromEntries(entries)
}

/** Report invalid configuration once per dimension as the cube is registered. */
export function warnInvalidDimensionCategories(cube: Cube): void {
  for (const [name, dimension] of Object.entries(cube.dimensions ?? {})) {
    if (dimension.categories === undefined) continue
    const member = `${cube.name}.${name}`
    if (dimension.type !== 'string') {
      console.warn(t('server.warnings.categoriesRequireString', { member }))
      continue
    }

    let invalid = false
    readDimensionCategories(dimension.categories, () => { invalid = true })
    if (invalid) console.warn(t('server.warnings.invalidDimensionCategories', { member }))
  }
}

/** Project public display fields from the explicit schema opt-in. */
export function getDimensionCategoryMeta(dimension: Dimension | undefined): DimensionMeta | undefined {
  if (dimension?.type !== 'string' || dimension.shown === false) return
  const categories = readDimensionCategories(dimension.categories)
  if (categories) return { categories }
}
