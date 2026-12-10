import type { CubeMetaCube } from '../types.js'
import { isDiscardedFilterValue } from '../../shared/filter-values.js'

export interface CategoryPresentation {
  categories?: Readonly<Record<string, unknown>>
  unmappedCategory?: unknown
}

function hasCategoryPresentation(meta: unknown): meta is CategoryPresentation {
  return isRecord(meta) && (
    isRecord(meta.categories) || (meta.categories === undefined && isRecord(meta.unmappedCategory))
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

  const labelsById = new Map<string, string>()
  const labelCounts = new Map<string, number>()
  const defaultIds = new Set<string>()
  const defaultLabel = getCategoryLabel(presentation.unmappedCategory)
  for (const value of [...Object.keys(presentation.categories ?? {}), ...values]) {
    const id = getCategoryKey(value)
    if (id === undefined || isDiscardedFilterValue(id) || labelsById.has(id)) continue
    const category = getCategory(presentation, id)
    if (category?.usesDefault) {
      defaultIds.add(id)
      labelsById.set(id, defaultLabel === undefined ? id : `${normalizeCategoryLabel(defaultLabel)} (${id})`)
      continue
    }
    const label = normalizeCategoryLabel(category?.label ?? id)
    labelsById.set(id, label)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  }

  // Reserve the original labels so a disambiguated option cannot shadow another option.
  const usedLabels = new Set(labelCounts.keys())
  for (const [id, label] of labelsById) {
    if (!defaultIds.has(id) && labelCounts.get(label) === 1) continue
    const baseLabel = defaultIds.has(id) ? label : normalizeCategoryLabel(`${label} (${id})`)
    let optionLabel = baseLabel
    for (let suffix = 2; usedLabels.has(normalizeCategoryLabel(optionLabel)); suffix++) {
      optionLabel = `${baseLabel} [${suffix}]`
    }
    labelsById.set(id, optionLabel)
    usedLabels.add(normalizeCategoryLabel(optionLabel))
  }

  return (value: unknown) => {
    const id = getCategoryKey(value)
    return id === undefined ? String(value) : labelsById.get(id) ?? getCategory(presentation, id)?.label ?? id
  }
}

export function getCategory(
  presentation: CategoryPresentation | undefined,
  value: unknown,
  paletteColors?: readonly string[]
) {
  const id = getCategoryKey(value)
  if (!presentation || id === undefined) return

  const { categories, unmappedCategory } = presentation
  const mapped = categories !== undefined && Object.hasOwn(categories, id)
  if (!mapped && id === '') return
  const entry = mapped ? categories[id] : unmappedCategory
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
