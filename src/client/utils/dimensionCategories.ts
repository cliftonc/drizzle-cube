import type { CubeMetaCube } from '../types.js'
import { isDiscardedFilterValue } from '../../shared/filter-values.js'

export type CategoryEntries = Readonly<Record<string, unknown>>

export function getDimensionCategories(
  meta: { cubes: Array<Pick<CubeMetaCube, 'name' | 'dimensions'>> } | null | undefined,
  member: string,
  dimensionAnnotations?: unknown
): CategoryEntries | undefined {
  const cube = meta?.cubes.find(cube => member.startsWith(`${cube.name}.`))
  const dimension = cube?.dimensions.find(dimension => dimension.name === member && dimension.type === 'string')
  if (isRecord(dimension?.meta?.categories)) return dimension.meta.categories

  if (!isRecord(dimensionAnnotations) || !Object.hasOwn(dimensionAnnotations, member)) return
  const annotation = dimensionAnnotations[member]
  if (!isRecord(annotation) || annotation.type !== 'string' || !isRecord(annotation.meta)) return
  if (isRecord(annotation.meta.categories)) return annotation.meta.categories
}

/** Distinguish filter values that share a label while selections keep their stored IDs. */
export function createCategoryLabeler(categories: CategoryEntries | undefined, values: readonly unknown[]) {
  if (!categories) return String

  const labelsById = new Map<string, string>()
  const labelCounts = new Map<string, number>()
  for (const value of [...Object.keys(categories), ...values]) {
    if (typeof value !== 'string' || isDiscardedFilterValue(value) || labelsById.has(value)) continue
    const label = normalizeCategoryLabel(getCategory(categories, value)?.label ?? value)
    labelsById.set(value, label)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  }

  // Reserve the original labels so a disambiguated option cannot shadow another option.
  const usedLabels = new Set(labelCounts.keys())
  for (const [id, label] of labelsById) {
    if (labelCounts.get(label) === 1) continue
    const baseLabel = normalizeCategoryLabel(`${label} (${id})`)
    let optionLabel = baseLabel
    for (let suffix = 2; usedLabels.has(optionLabel); suffix++) {
      optionLabel = `${baseLabel} [${suffix}]`
    }
    labelsById.set(id, optionLabel)
    usedLabels.add(optionLabel)
  }

  return (value: unknown) => typeof value === 'string'
    ? labelsById.get(value) ?? getCategory(categories, value)?.label ?? value
    : String(value)
}

export function getCategory(
  categories: CategoryEntries | undefined,
  value: unknown,
  paletteColors?: readonly string[]
) {
  if (!categories || typeof value !== 'string' || !Object.hasOwn(categories, value)) return

  const entry = categories[value]
  if (!isRecord(entry)) return
  let color = entry.color
  if (isRecord(color)) {
    const { paletteIndex, fallback } = color
    const swatch = typeof paletteIndex === 'number' && Number.isInteger(paletteIndex) && paletteIndex >= 0
      ? paletteColors?.[paletteIndex]
      : undefined
    color = isHexColor(swatch) ? swatch : fallback
  }

  return {
    label: typeof entry.label === 'string' ? entry.label : undefined,
    color: isHexColor(color) ? color : undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeCategoryLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ')
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
}
