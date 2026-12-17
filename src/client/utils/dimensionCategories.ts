import type { CubeMetaCube } from '../types.js'
import { CHART_COLORS } from './chartConstants.js'
import { isDiscardedFilterValue } from '../../shared/filter-values.js'

/**
 * The `categories` and `unmappedValueDisplay` of a string dimension, as the
 * cube metadata sends them.
 */
export interface CategoryPresentation {
  categories?: Readonly<Record<string, unknown>>
  unmappedValueDisplay?: unknown
}

type CategoryId = string | number | bigint

function hasCategoryPresentation(meta: unknown): meta is CategoryPresentation {
  return isRecord(meta) && (
    isRecord(meta.categories) || (meta.categories === undefined && isRecord(meta.unmappedValueDisplay))
  )
}

/**
 * Reads the label and colour settings of a string dimension.
 *
 * @param meta - The cube metadata, or null before it loads.
 * @param member - The full member name, for example `Orders.status`.
 * @param dimensionAnnotations - The `dimensionAnnotations` of a result, read when the metadata has no settings.
 * @returns The settings, or undefined when the member has none.
 */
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

/**
 * Creates a function that labels the values of one column. When two values
 * get the same label, it adds the stored ID, so each label stays unique.
 *
 * @param presentation - The settings from `getDimensionCategories`.
 * @param values - Every value that the column shows.
 * @returns A function from a stored value to its label.
 */
export function createCategoryLabeler(presentation: CategoryPresentation | undefined, values: readonly unknown[]) {
  if (!presentation) return String

  const valuesById = new Map<string, Set<CategoryId> | undefined>()
  for (const id of Object.keys(presentation.categories ?? {})) valuesById.set(id, undefined)
  for (const value of values) {
    if (!isCategoryId(value)) continue
    const id = String(value)
    const group = valuesById.get(id) ?? new Set<CategoryId>()
    group.add(presentation.unmappedValueDisplay ? value : id)
    valuesById.set(id, group)
  }

  const options = new Map<CategoryId, { label: string; includesId: boolean }>()
  const labelCounts = new Map<string, number>()
  for (const [id, group] of valuesById) {
    if (isDiscardedFilterValue(id)) continue
    const category = findCategoryEntry(presentation, id)
    const label = getCategoryLabel(category?.entry)
    const hasTypedCollision = group !== undefined && group.size > 1
    for (const value of group ?? [id]) {
      if (category?.usesDefault || hasTypedCollision) {
        let displayId = id
        if (hasTypedCollision && typeof value === 'string') displayId = JSON.stringify(value)
        if (hasTypedCollision && typeof value === 'bigint') displayId = `${value}n`
        const text = label === undefined ? displayId : `${normalizeCategoryLabel(label)} (${displayId})`
        options.set(value, { label: text, includesId: true })
      } else {
        const display = normalizeCategoryLabel(label ?? id)
        options.set(value, { label: display, includesId: false })
        labelCounts.set(display, (labelCounts.get(display) ?? 0) + 1)
      }
    }
  }

  // Reserve the original labels so a disambiguated option cannot shadow another option.
  for (const [value, option] of options) {
    const { label, includesId } = option
    if (!includesId && labelCounts.get(label) === 1) continue
    const baseLabel = includesId ? label : normalizeCategoryLabel(`${label} (${value})`)
    let optionLabel = baseLabel
    for (let suffix = 2; labelCounts.has(normalizeCategoryLabel(optionLabel)); suffix++) {
      optionLabel = `${baseLabel} [${suffix}]`
    }
    option.label = optionLabel
    labelCounts.set(normalizeCategoryLabel(optionLabel), 1)
  }

  return (value: unknown) => {
    if (!isCategoryId(value)) return String(value)
    const id = String(value)
    return options.get(value)?.label ?? options.get(id)?.label ??
      getCategoryLabel(findCategoryEntry(presentation, id)?.entry) ?? id
  }
}

/**
 * Resolves the label and colour of one stored value. A `paletteIndex` colour
 * uses the palette swatch, or its fallback.
 *
 * @param presentation - The settings from `getDimensionCategories`.
 * @param value - The stored value.
 * @param paletteColors - The colours of the active palette.
 * @param formatUnmappedLabel - The label of a value that uses `unmappedValueDisplay`, for example from `createCategoryLabeler`.
 * @returns The label and colour, or undefined when no setting matches the value.
 */
export function getCategory(
  presentation: CategoryPresentation | undefined,
  value: unknown,
  paletteColors?: readonly string[],
  formatUnmappedLabel?: (value: CategoryId) => string
) {
  if (!presentation || !isCategoryId(value)) return
  const id = String(value)
  const category = findCategoryEntry(presentation, id)
  if (!category) return

  const { entry, usesDefault } = category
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
    label: usesDefault ? formatUnmappedLabel?.(value) ?? label ?? id : label,
    color: isHexColor(color) ? color : undefined
  }
}

function findCategoryEntry({ categories, unmappedValueDisplay }: CategoryPresentation, id: string) {
  const mapped = categories !== undefined && Object.hasOwn(categories, id)
  if (!mapped && id === '') return
  const entry = mapped ? categories[id] : unmappedValueDisplay
  if (isRecord(entry)) return { entry, usesDefault: !mapped }
}

export function getCategoryLabel(entry: unknown): string | undefined {
  if (isRecord(entry) && typeof entry.label === 'string') return entry.label
}

function isCategoryId(value: unknown): value is CategoryId {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeCategoryLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ')
}

/** Keep explicit fills, then use distinct free swatches before repeating a color. */
export function getCategoryColors(
  items: readonly { color?: string }[],
  palette: readonly string[],
  chart: 'bar' | 'pie'
): string[] {
  const reserved = new Set(items.flatMap(({ color }) => color ? [color.toLowerCase()] : []))
  // Bars historically use the row index. Keep that order when no palette swatch is reserved.
  if (!reserved.size || (chart === 'bar' && !palette.some(color => isHexColor(color) && reserved.has(color.toLowerCase())))) {
    return items.map(({ color }, index) => color ?? (palette[index % palette.length] || CHART_COLORS[index % CHART_COLORS.length]))
  }

  const available = [...palette, ...CHART_COLORS].filter(color => {
    if (!isHexColor(color) || reserved.has(color.toLowerCase())) return false
    reserved.add(color.toLowerCase())
    return true
  })
  const automatic = available.length ? available : CHART_COLORS
  let next = 0
  return items.map(({ color }) => color ?? automatic[next++ % automatic.length])
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
}
