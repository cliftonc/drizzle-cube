import type { CubeQuery, Filter, SimpleFilter } from '../types.js'
import { isDiscardedFilterValue } from '../../shared/filter-values.js'
import { getCategoryLabel, normalizeCategoryLabel, type CategoryPresentation } from './dimensionCategories.js'

/** Search stored IDs and display labels before the distinct-value query is limited. */
export function buildFilterValuesQuery(member: string, searchTerm: string, presentation?: CategoryPresentation): CubeQuery {
  const query: CubeQuery = { dimensions: [member], limit: 25, order: { [member]: 'asc' } }
  const term = searchTerm.trim()
  if (!term) return query

  const keyComparison = presentation?.unmappedCategory ? { compareAs: 'categoryKey' as const } : {}
  const rawMatch: SimpleFilter = { member, operator: 'contains', values: [term], ...keyComparison }
  const needle = normalizeCategoryLabel(term).toLowerCase()
  const matchesLabel = (entry: unknown) => normalizeCategoryLabel(getCategoryLabel(entry) ?? '').toLowerCase().includes(needle)
  const defaultMatches = matchesLabel(presentation?.unmappedCategory)
  // If the default matches, exclude only explicit IDs whose labels do not match.
  const ids: string[] = []
  for (const [id, entry] of Object.entries(presentation?.categories ?? {})) {
    if (!isDiscardedFilterValue(id) && matchesLabel(entry) !== defaultMatches) ids.push(id)
  }

  let labelMatch: Filter | undefined
  if (defaultMatches) {
    const nonempty: SimpleFilter = { member, operator: 'isNotEmpty', values: [], ...keyComparison }
    labelMatch = ids.length
      ? { type: 'and', filters: [nonempty, { member, operator: 'notIn', values: ids, ...keyComparison }] }
      : nonempty
  } else if (ids.length) {
    labelMatch = { member, operator: 'equals', values: ids, ...keyComparison }
  }
  query.filters = labelMatch ? [{ type: 'or', filters: [rawMatch, labelMatch] }] : [rawMatch]
  return query
}
