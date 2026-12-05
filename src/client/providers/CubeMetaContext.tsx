/**
 * CubeMetaContext - Metadata context definitions.
 *
 * Split from CubeMetaProvider so consumers can access metadata context
 * without pulling in TanStack Query dependencies.
 */

import { createContext, useContext } from 'react'
import type { CubeMeta, FieldLabelMap } from '../types.js'

export interface CubeMetaContextValue {
  meta: CubeMeta | null
  /** Dimension annotations from a query result when the full catalog is unavailable. */
  dimensionAnnotations?: unknown
  labelMap: FieldLabelMap
  metaLoading: boolean
  metaError: string | null
  getFieldLabel: (fieldName: string) => string
  refetchMeta: () => void
}

export const CubeMetaContext = createContext<CubeMetaContextValue | null>(null)

export function useCubeMeta() {
  const context = useContext(CubeMetaContext)
  if (!context) {
    throw new Error('useCubeMeta must be used within CubeMetaProvider')
  }
  return context
}
