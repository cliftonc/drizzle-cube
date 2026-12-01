import { describe, it, expect } from 'vitest'
import { buildCubeQuery } from '../../../../src/client/components/AnalysisBuilder/utils/queryUtils'
import { createSimpleFilter } from '../../../../src/client/shared/filters'
import { restoreStoredFilters } from '../../../../src/client/shared/filters/filterOperations'
import { preparePortletForEditing, withoutUnfinishedFilters } from '../../../../src/client/components/portletAnalysisModal/saveValidation'
import { createAnalysisBuilderStore } from '../../../../src/client/stores/analysisBuilderStore'
import { parsePortletQuery } from '../../../../src/client/components/analyticsPortlet/parsePortletQuery'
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
  it('keeps a saved empty retention selection in the preview while leaving out a new empty draft', () => {
    const stored = createSimpleFilter('Events.country')
    const newDraft = createSimpleFilter('Events.name')
    const config = preparePortletForEditing(modeConfig('retention', {
      retention: {
        timeDimension: 'Events.timestamp',
        bindingKey: 'Events.userId',
        dateRange: { start: '2024-01-01', end: '2024-02-01' },
        granularity: 'week',
        periods: 4,
        retentionType: 'classic',
        cohortFilters: { or: [stored, finished] },
        activityFilters: stored
      }
    }))
    const store = createAnalysisBuilderStore({ disableLocalStorage: true })
    store.getState().load(config)
    store.getState().addRetentionCohortFilter(newDraft)
    store.getState().addRetentionActivityFilter(newDraft)

    const preview = store.getState().buildRetentionQuery()
    expect(preview?.retention.cohortFilters).toEqual({ or: [stored, finished] })
    expect(preview?.retention.activityFilters).toEqual(stored)
    expect(withoutUnfinishedFilters(store.getState().save()).query).toEqual(preview)

    store.getState().removeRetentionActivityFilter(0)
    store.getState().addRetentionActivityFilter(createSimpleFilter('Events.country'))
    const withoutStored = store.getState().buildRetentionQuery()
    expect(withoutStored?.retention.activityFilters).toBeUndefined()
    expect(withoutUnfinishedFilters(store.getState().save()).query).toEqual(withoutStored)
  })

  it('keeps an explicit empty selection when saving alongside an unfinished filter', () => {
    const [empty] = restoreStoredFilters([createSimpleFilter('Employees.name')])
    const edited = queryConfig({ filters: [draft, empty] })
    expect(withoutUnfinishedFilters(edited).query).toEqual({ filters: [empty] })
    const steps = [{ name: 'First', filter: [draft, empty] }]
    expect(withoutUnfinishedFilters(modeConfig('funnel', { funnel: { steps } })).query)
      .toEqual({ funnel: { steps: [{ name: 'First', filter: empty }] } })
    expect(withoutUnfinishedFilters(modeConfig('flow', { flow: { startingStep: steps[0] } })).query)
      .toEqual({ flow: { startingStep: { name: 'First', filter: empty } } })
    expect(withoutUnfinishedFilters(modeConfig('retention', {
      retention: { cohortFilters: [empty, draft], activityFilters: [empty, draft] }
    })).query)
      .toEqual({ retention: { cohortFilters: empty, activityFilters: empty } })
  })

  it('saves the preview query after adding a filter and leaving it unfinished', () => {
    const metrics = [{ id: 'count', field: 'Employees.count', label: 'A' }]
    const filters = [finished, createSimpleFilter('Employees.name')]
    const preview = buildCubeQuery(metrics, [], filters)
    const edited = queryConfig({ ...preview, filters })
    expect(withoutUnfinishedFilters(edited).query).toEqual(preview)
  })

  it('keeps only the loaded empty selection in its original group', () => {
    const empty = createSimpleFilter('Employees.name')
    const group = (filters: Filter[]): Filter => ({ type: 'or', filters })
    const [stored] = restoreStoredFilters([empty])
    const edited = queryConfig({ filters: [empty, group([finished, stored, empty])] })
    expect(withoutUnfinishedFilters(edited).query).toEqual({ filters: [group([finished, empty])] })
  })

  it('preserves a loaded group when a new sibling group uses the same member', () => {
    const empty = createSimpleFilter('Employees.name')
    const [stored] = restoreStoredFilters([empty])
    const other = createSimpleFilter('Employees.salary', 'gt', [100])
    const group = (...filters: Filter[]): Filter => ({ type: 'or', filters })
    const edited = queryConfig({ filters: [group(empty, other), group(stored, finished)] })
    expect(withoutUnfinishedFilters(edited).query).toEqual({ filters: [group(other), group(empty, finished)] })
  })

  it('keeps the saved funnel meaning of a leading blank and normalizes a new selection', () => {
    const legacy = createSimpleFilter('Events.name', 'equals', ['', 'A'])
    const added = createSimpleFilter('Events.id', 'gt', [1])
    const config = (filters: Filter[]) => modeConfig('funnel', { funnel: { steps: [{ name: 'First', filter: filters }] } })
    expect(withoutUnfinishedFilters(preparePortletForEditing(config([legacy, added]))).query)
      .toEqual({ funnel: { steps: [{ name: 'First', filter: added }] } })
    const fresh = createSimpleFilter('Events.name', 'equals', ['A'])
    expect(withoutUnfinishedFilters(config([legacy, added])).query).toEqual(config([fresh, added]).query)
  })

  it.each([
    { operator: 'equals', values: [null], expected: createSimpleFilter('Events.name') },
    { operator: 'in', values: ['', 'A'], expected: undefined }
  ])('preserves a saved funnel $operator through preview, save and dashboard reload', ({ operator, values, expected }) => {
    const stored = modeConfig('funnel', {
      funnel: {
        bindingKey: 'Events.userId',
        timeDimension: 'Events.timestamp',
        steps: [
          { name: 'Start', filter: createSimpleFilter('Events.name', operator, values) },
          { name: 'Finish', filter: createSimpleFilter('Events.name', 'equals', ['B']) }
        ]
      }
    })
    const read = (config: AnalysisConfig) => parsePortletQuery({
      query: JSON.stringify(config.query), shouldSkipQuery: false
    }).serverFunnelQuery?.funnel.steps[0].filter

    const store = createAnalysisBuilderStore({ disableLocalStorage: true })
    store.getState().load(preparePortletForEditing(stored))
    const preview = store.getState().buildFunnelQueryFromSteps()
    expect(preview?.funnel.steps[0].filter).toEqual(expected ? [expected] : undefined)
    expect(read(stored)).toEqual(expected)
    expect(read(withoutUnfinishedFilters(store.getState().save()))).toEqual(expected)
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

  it('keeps the effective filters of a saved query when editing its dimensions', () => {
    const empty = createSimpleFilter('Employees.active')
    const fromStorage = preparePortletForEditing(queryConfig({
      measures: ['Employees.count'], filters: [finished, draft, empty]
    }))
    const store = createAnalysisBuilderStore({ disableLocalStorage: true })
    store.getState().load(fromStorage)
    store.getState().addBreakdown('Employees.department', false)

    const saved = withoutUnfinishedFilters(store.getState().save()).query
    expect(saved).toMatchObject({ dimensions: ['Employees.department'], filters: [finished, empty] })
    expect(store.getState().buildCurrentQuery().filters).toEqual([finished, empty])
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

  it('keeps completed filters on a saved step while editing another step', () => {
    const funnel = { bindingKey: 'Events.userId', timeDimension: 'Events.timestamp' }
    const stored = { name: 'One', filter: { and: [finished, draft] } }
    const edited = modeConfig('funnel', { funnel: { ...funnel, steps: [stored, { name: 'Two', filter: [draft, finished] }] } })

    expect(withoutUnfinishedFilters(edited).query).toEqual({
      funnel: { ...funnel, steps: [{ name: 'One', filter: finished }, { name: 'Two', filter: finished }] }
    })
  })
})
