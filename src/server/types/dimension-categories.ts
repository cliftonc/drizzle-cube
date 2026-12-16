export type DimensionCategories = Readonly<Partial<Record<string, {
  label?: string
  /** A six-digit hex color or a palette swatch with an optional hex fallback. */
  color?: string | {
    /** Zero-based position in the active palette's series colors. */
    paletteIndex: number
    /** A six-digit hex color (#RRGGBB) used when the swatch is unavailable. */
    fallback?: string
  }
}>>>

export interface DimensionMeta {
  /** Display defaults keyed by stored category value. Sparse maps are allowed. */
  categories?: DimensionCategories
}
