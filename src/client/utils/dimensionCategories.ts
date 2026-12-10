import type { CubeMetaCube } from '../types.js'
import { isDiscardedFilterValue } from '../../shared/filter-values.js'

export interface CategoryPresentation {
  categories?: Readonly<Record<string, unknown>>
  unmappedValueDisplay?: unknown
}

function hasCategoryPresentation(meta: unknown): meta is CategoryPresentation {
  return isRecord(meta) && (
    isRecord(meta.categories) || (meta.categories === undefined && isRecord(meta.unmappedValueDisplay))
  )
}

export function getDimensionCategories(
  meta: { cubes: Array<Pick<CubeMetaCube, 'name' | 'dimensions'>> } | null | undefined,
  member: string,
  dimensionAnnotations?: unknown
): CategoryPresentation | undefined {
  const cube = meta?.cubes.find(cube => member.startsWith(`${cube.name}.`))
  const dimension = cube?.dimensions.find(dimension => dimension.name === member && dimension.type === 'string')
  if (hasCategoryPresentation(dimension?.meta)) return dimension.meta

  if (!isRecord(dimensionAnnotations) || !Object.hasOwn(dimensionAnnotations, member)) return
  const annotation = dimensionAnnotations[member]
  if (isRecord(annotation) && annotation.type === 'string' && hasCategoryPresentation(annotation.meta)) {
    return annotation.meta
  }
}

/** Distinguish filter values that share a label while selections keep their stored IDs. */
export function createCategoryLabeler(presentation: CategoryPresentation | undefined, values: readonly unknown[]) {
  if (!presentation) return String

  // Metadata keys are strings. Only the returned or selected values establish their stored types.
  const valuesById = new Map<string, Set<string | number | bigint>>()
  for (const id of Object.keys(presentation.categories ?? {})) valuesById.set(id, new Set())
  for (const value of values) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') continue
    const id = String(value)
    const group = valuesById.get(id) ?? new Set<string | number | bigint>()
    group.add(presentation.unmappedValueDisplay ? value : id)
    valuesById.set(id, group)
  }

  const labels = new Map<string | number | bigint, string>()
  const labelCounts = new Map<string, number>()
  const identified = new Set<string | number | bigint>()
  const defaultLabel = getCategoryLabel(presentation.unmappedValueDisplay)
  for (const [id, group] of valuesById) {
    if (isDiscardedFilterValue(id)) continue
    const category = getCategory(presentation, id)
    const label = category?.usesDefault ? defaultLabel : category?.label
    for (const value of group.size ? group : [id]) {
      if (category?.usesDefault || group.size > 1) {
        let displayId = id
        if (group.size > 1 && typeof value === 'string') displayId = JSON.stringify(value)
        if (group.size > 1 && typeof value === 'bigint') displayId = `${value}n`
        labels.set(value, label === undefined ? displayId : `${normalizeCategoryLabel(label)} (${displayId})`)
        identified.add(value)
      } else {
        const display = normalizeCategoryLabel(label ?? id)
        labels.set(value, display)
        labelCounts.set(display, (labelCounts.get(display) ?? 0) + 1)
      }
    }
  }

  // Reserve the original labels so a disambiguated option cannot shadow another option.
  const usedLabels = new Set(labelCounts.keys())
  for (const [value, label] of labels) {
    if (!identified.has(value) && labelCounts.get(label) === 1) continue
    const baseLabel = identified.has(value) ? label : normalizeCategoryLabel(`${label} (${value})`)
    let optionLabel = baseLabel
    for (let suffix = 2; usedLabels.has(normalizeCategoryLabel(optionLabel)); suffix++) {
      optionLabel = `${baseLabel} [${suffix}]`
    }
    labels.set(value, optionLabel)
    usedLabels.add(normalizeCategoryLabel(optionLabel))
  }

  return (value: unknown) => {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return String(value)
    return labels.get(value) ?? labels.get(String(value)) ?? getCategory(presentation, value)?.label ?? String(value)
  }
}

export function getCategory(
  presentation: CategoryPresentation | undefined,
  value: unknown,
  paletteColors?: readonly string[]
) {
  const id = getCategoryKey(value)
  if (!presentation || id === undefined) return

  const { categories, unmappedValueDisplay } = presentation
  const mapped = categories !== undefined && Object.hasOwn(categories, id)
  if (!mapped && id === '') return
  const entry = mapped ? categories[id] : unmappedValueDisplay
  if (!isRecord(entry)) return
  let color = entry.color
  if (isRecord(color)) {
    const { paletteIndex, fallback } = color
    const swatch = typeof paletteIndex === 'number' && Number.isInteger(paletteIndex) && paletteIndex >= 0
      ? paletteColors?.[paletteIndex]
      : undefined
    color = isHexColor(swatch) ? swatch : fallback
  }

  const label = getCategoryLabel(entry)
  return {
    label: label ?? (mapped ? undefined : id),
    usesDefault: !mapped,
    color: isHexColor(color) ? color : undefined
  }
}

export function getCategoryLabel(entry: unknown): string | undefined {
  if (isRecord(entry) && typeof entry.label === 'string') return entry.label
}

function getCategoryKey(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return String(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeCategoryLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ')
}

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
}
