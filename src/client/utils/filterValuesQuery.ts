import type { CubeQuery, SimpleFilter } from '../types.js'
import { isDiscardedFilterValue } from '../../shared/filter-values.js'
import { getCategoryLabel, normalizeCategoryLabel, type CategoryPresentation } from './dimensionCategories.js'

/** Search stored IDs and display labels before the distinct-value query is limited. */
export function buildFilterValuesQuery(member: string, searchTerm: string, presentation?: CategoryPresentation): CubeQuery {
  const query: CubeQuery = { dimensions: [member], limit: 25, order: { [member]: 'asc' } }
  const keyComparison = presentation?.unmappedValueDisplay ? { compareAs: 'categoryKey' as const } : {}
  if (presentation?.unmappedValueDisplay) query.filters = [{ member, operator: 'isNotEmpty', values: [], ...keyComparison }]
  const term = searchTerm.trim()
  if (!term) return query

  const rawMatch: SimpleFilter = { member, operator: 'contains', values: [term], ...keyComparison }
  const needle = normalizeCategoryLabel(term).toLowerCase()
  const matchesLabel = (entry: unknown) => normalizeCategoryLabel(getCategoryLabel(entry) ?? '').toLowerCase().includes(needle)
  const defaultMatches = matchesLabel(presentation?.unmappedValueDisplay)
  // If the default matches, exclude only explicit IDs whose labels do not match.
  const ids: string[] = []
  for (const [id, entry] of Object.entries(presentation?.categories ?? {})) {
    if (!isDiscardedFilterValue(id) && matchesLabel(entry) !== defaultMatches) ids.push(id)
  }

  if (defaultMatches && !ids.length) return query
  const labelMatch: SimpleFilter = { member, operator: defaultMatches ? 'notIn' : 'equals', values: ids, ...keyComparison }
  query.filters = [...(query.filters ?? []), ids.length ? { type: 'or', filters: [rawMatch, labelMatch] } : rawMatch]
  return query
}
