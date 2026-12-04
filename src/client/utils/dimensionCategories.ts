import type { CubeMetaCube } from '../types.js'

export type CategoryEntries = Readonly<Record<string, unknown>>

export function getDimensionCategories(
  meta: { cubes: Array<Pick<CubeMetaCube, 'name' | 'dimensions'>> } | null | undefined,
  member: string,
  dimensionAnnotations?: unknown
): CategoryEntries | undefined {
  const cube = meta?.cubes.find(cube => member.startsWith(`${cube.name}.`))
  const dimension = cube?.dimensions.find(dimension => dimension.name === member && dimension.type === 'string')
  if (dimension?.meta?.categories) return dimension.meta.categories

  if (!isRecord(dimensionAnnotations) || !Object.hasOwn(dimensionAnnotations, member)) return
  const annotation = dimensionAnnotations[member]
  if (!isRecord(annotation) || annotation.type !== 'string' || !isRecord(annotation.meta)) return
  if (isRecord(annotation.meta.categories)) return annotation.meta.categories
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

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
}
