import { describe, it, expect } from 'vitest'
import { buildCubeQuery } from '../../../../src/client/components/AnalysisBuilder/utils/queryUtils'
import { createSimpleFilter } from '../../../../src/client/shared/filters'
import { withoutUnfinishedFilters } from '../../../../src/client/components/portletAnalysisModal/saveValidation'
import type { AnalysisConfig } from '../../../../src/client/types/analysisConfig'
import type { CubeQuery, Filter } from '../../../../src/client/types'

const chart = { chartType: 'bar' as const, chartConfig: {}, displayConfig: {} }
const finished: Filter = { member: 'Employees.department', operator: 'equals', values: ['Sales'] }
const draft: Filter = { member: 'Employees.name', operator: 'contains', values: [] }
const queryConfig = (query: AnalysisConfig['query']): AnalysisConfig =>
  ({ version: 1, analysisType: 'query', activeView: 'chart', charts: { query: chart }, query }) as AnalysisConfig

const modeConfig = (analysisType: 'funnel' | 'flow' | 'retention', query: unknown): AnalysisConfig =>
  ({ version: 1, analysisType, activeView: 'chart', charts: { [analysisType]: chart }, query }) as AnalysisConfig

describe('withoutUnfinishedFilters', () => {
  it('keeps an explicit empty selection when saving alongside an unfinished filter', () => {
    const empty: Filter = { member: 'Employees.name', operator: 'equals', values: [] }
    const edited = queryConfig({ filters: [draft, empty] })
    expect(withoutUnfinishedFilters(edited, queryConfig({ filters: [empty] })).query).toEqual({ filters: [empty] })
    const stored = { name: 'First', filter: empty }
    const steps = [{ name: 'First', filter: [draft, empty] }]
    expect(withoutUnfinishedFilters(modeConfig('funnel', { funnel: { steps } }),
      modeConfig('funnel', { funnel: { steps: [stored] } })).query)
      .toEqual({ funnel: { steps: [{ name: 'First', filter: empty }] } })
    expect(withoutUnfinishedFilters(modeConfig('flow', { flow: { startingStep: steps[0] } }),
      modeConfig('flow', { flow: { startingStep: stored } })).query)
      .toEqual({ flow: { startingStep: { name: 'First', filter: empty } } })
    expect(withoutUnfinishedFilters(modeConfig('retention', {
      retention: { cohortFilters: [empty, draft], activityFilters: [empty, draft] }
    }), modeConfig('retention', { retention: { cohortFilters: empty, activityFilters: empty } })).query)
      .toEqual({ retention: { cohortFilters: empty, activityFilters: empty } })
  })

  it('saves the preview query after adding a filter and leaving it unfinished', () => {
    const metrics = [{ id: 'count', field: 'Employees.count', label: 'A' }]
    const filters = [finished, createSimpleFilter('Employees.name')]
    const preview = buildCubeQuery(metrics, [], filters)
    const edited = queryConfig({ ...preview, filters })
    const loaded = queryConfig({ ...preview, filters: [finished] })
    expect(withoutUnfinishedFilters(edited, loaded).query).toEqual(preview)
    expect(withoutUnfinishedFilters(edited).query).toEqual(preview)
  })

  it('keeps only the loaded empty selection in its original group', () => {
    const empty = createSimpleFilter('Employees.name')
    const group = (filters: Filter[]): Filter => ({ type: 'or', filters })
    const loaded = queryConfig({ filters: [group([empty, finished])] })
    const edited = queryConfig({ filters: [empty, group([finished, empty, empty])] })
    expect(withoutUnfinishedFilters(edited, loaded).query).toEqual({ filters: [group([finished, empty])] })
  })

  it('preserves a loaded group when a new sibling group uses the same member', () => {
    const empty = createSimpleFilter('Employees.name')
    const other = createSimpleFilter('Employees.salary', 'gt', [100])
    const group = (...filters: Filter[]): Filter => ({ type: 'or', filters })
    const loaded = queryConfig({ filters: [group(empty, finished)] })
    const edited = queryConfig({ filters: [group(empty, other), group(empty, finished)] })
    expect(withoutUnfinishedFilters(edited, loaded).query).toEqual({ filters: [group(other), group(empty, finished)] })
  })

  it('preserves the leading blank of a stored funnel equality when another filter changes', () => {
    const legacy = createSimpleFilter('Events.name', 'equals', ['', 'A'])
    const added = createSimpleFilter('Events.id', 'gt', [1])
    const config = (filters: Filter[]) => modeConfig('funnel', { funnel: { steps: [{ name: 'First', filter: filters }] } })
    expect(withoutUnfinishedFilters(config([legacy, added]), config([legacy])).query).toEqual(config([legacy, added]).query)
    const fresh = createSimpleFilter('Events.name', 'equals', ['A'])
    expect(withoutUnfinishedFilters(config([legacy, added])).query).toEqual(config([fresh, added]).query)
  })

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

  it('leaves unfinished filters out of funnel steps, however the step holds its filters', () => {
    const funnel = { bindingKey: 'Events.userId', timeDimension: 'Events.timestamp' }
    const steps = [
      { name: 'One', filter: draft },
      { name: 'Two', filter: { and: [finished, draft] } },
      { name: 'Three', filter: [draft, { type: 'or', filters: [draft, finished] }, finished] },
      { name: 'Four', filter: { and: [draft] }, timeToConvert: 'P7D' },
      { name: 'Five' }
    ]

    expect(withoutUnfinishedFilters(modeConfig('funnel', { funnel: { ...funnel, steps } })).query).toEqual({
      funnel: {
        ...funnel,
        steps: [
          { name: 'One' },
          { name: 'Two', filter: finished },
          { name: 'Three', filter: [{ type: 'or', filters: [finished] }, finished] },
          { name: 'Four', timeToConvert: 'P7D' },
          { name: 'Five' }
        ]
      }
    })
  })

  it('leaves unfinished filters out of the flow starting step', () => {
    const flow = { bindingKey: 'Events.userId', timeDimension: 'Events.timestamp', eventDimension: 'Events.type', stepsBefore: 0, stepsAfter: 2 }
    const config = modeConfig('flow', { flow: { ...flow, startingStep: { name: 'Start', filter: [draft, finished] } } })

    expect(withoutUnfinishedFilters(config).query).toEqual({
      flow: { ...flow, startingStep: { name: 'Start', filter: finished } }
    })
  })

  it('leaves unfinished filters out of retention cohort and activity filters', () => {
    const retention = { bindingKey: 'Events.userId', timeDimension: 'Events.timestamp', granularity: 'month', periods: 3 }
    const config = modeConfig('retention', { retention: { ...retention, cohortFilters: [finished, draft], activityFilters: draft } })

    expect(withoutUnfinishedFilters(config).query).toEqual({ retention: { ...retention, cohortFilters: finished } })
  })

  it('keeps every step filter that is as the portlet was loaded with', () => {
    const funnel = { bindingKey: 'Events.userId', timeDimension: 'Events.timestamp' }
    const stored = { name: 'One', filter: { and: [finished, draft] } }
    const loaded = modeConfig('funnel', { funnel: { ...funnel, steps: [stored, { name: 'Two', filter: draft }] } })
    const edited = modeConfig('funnel', { funnel: { ...funnel, steps: [stored, { name: 'Two', filter: [draft, finished] }] } })

    expect(withoutUnfinishedFilters(loaded, loaded)).toEqual(loaded)
    expect(withoutUnfinishedFilters(edited, loaded).query).toEqual({
      funnel: { ...funnel, steps: [stored, { name: 'Two', filter: finished }] }
    })
  })
})
