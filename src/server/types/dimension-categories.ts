export type DimensionCategory = {
  label?: string
  /** A six-digit hex color or a palette swatch with an optional hex fallback. */
  color?: string | {
    /** Zero-based position in the active palette's series colors. */
    paletteIndex: number
    /** A six-digit hex color (#RRGGBB) used when the swatch is unavailable. */
    fallback?: string
  }
}

export type DimensionCategories = Readonly<Partial<Record<string, DimensionCategory>>>

export interface DimensionMeta {
  /** String dimension display settings keyed by exact stored value. Sparse maps are allowed. */
  categories?: DimensionCategories
  /**
   * Label or color for nonempty values without an exact entry in categories.
   * An exact entry wins in full. Values sharing a display label keep their own IDs.
   */
  unmappedValueDisplay?: DimensionCategory
}
