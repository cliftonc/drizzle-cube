import { describe, it, expect } from 'vitest'
import { withoutUnfinishedFilters } from '../../../../src/client/components/portletAnalysisModal/saveValidation'
import type { AnalysisConfig } from '../../../../src/client/types/analysisConfig'
import type { CubeQuery, Filter } from '../../../../src/client/types'

const chart = { chartType: 'bar' as const, chartConfig: {}, displayConfig: {} }
const finished: Filter = { member: 'Employees.department', operator: 'equals', values: ['Sales'] }
const draft: Filter = { member: 'Employees.name', operator: 'contains', values: [] }
const queryConfig = (query: AnalysisConfig['query']): AnalysisConfig =>
  ({ version: 1, analysisType: 'query', activeView: 'chart', charts: { query: chart }, query }) as AnalysisConfig

describe('withoutUnfinishedFilters', () => {
  it('leaves out the filters the user has not finished, inside groups too', () => {
    const query: CubeQuery = {
      measures: ['Employees.count'],
      filters: [draft, { type: 'and', filters: [finished, { member: 'Employees.salary', operator: 'between', values: [50000] }] }]
    }

    expect(withoutUnfinishedFilters(queryConfig(query)).query).toEqual({
      measures: ['Employees.count'],
      filters: [{ type: 'and', filters: [finished] }]
    })
  })

  it('keeps a filter in a shape the builder does not show, such as a group in the server format', () => {
    const serverGroup = { or: [finished, { member: 'Employees.name', operator: 'contains', values: ['a'] }] } as unknown as Filter
    const filters: Filter[] = [serverGroup, draft, { type: 'and', filters: [finished, serverGroup] }]

    expect(withoutUnfinishedFilters(queryConfig({ measures: ['Employees.count'], filters })).query).toEqual({
      measures: ['Employees.count'],
      filters: [serverGroup, { type: 'and', filters: [finished, serverGroup] }]
    })
  })

  it('keeps every filter of a query whose filters are the ones it was loaded with', () => {
    const loaded = queryConfig({ measures: ['Employees.count'], filters: [finished, draft] })
    const retitled = queryConfig({ measures: ['Employees.count'], dimensions: ['Employees.department'], filters: [finished, draft] })

    expect(withoutUnfinishedFilters(retitled, loaded)).toEqual(retitled)
  })

  it('leaves unfinished filters out once the user has changed the filters of a loaded query', () => {
    const loaded = queryConfig({ measures: ['Employees.count'], filters: [draft] })
    const edited = queryConfig({ measures: ['Employees.count'], filters: [draft, finished] })

    expect(withoutUnfinishedFilters(edited, loaded).query).toEqual({ measures: ['Employees.count'], filters: [finished] })
  })

  it('drops the filters key when no filter is finished, in every query of a multi-query config', () => {
    const multi = { queries: [{ measures: ['Employees.count'], filters: [draft] }, { measures: ['Employees.count'], filters: [finished] }], mergeStrategy: 'concat' as const }

    expect(withoutUnfinishedFilters(queryConfig(multi)).query).toEqual({
      queries: [{ measures: ['Employees.count'] }, { measures: ['Employees.count'], filters: [finished] }],
      mergeStrategy: 'concat'
    })
  })
})
