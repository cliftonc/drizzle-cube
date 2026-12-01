/**
 * Dashboard date filters reaching portlets through parsePortletQuery (#1285).
 */

import { describe, it, expect } from 'vitest'
import { parsePortletQuery } from '../../../../src/client/components/analyticsPortlet/parsePortletQuery'
import { getRegularDashboardFilters } from '../../../../src/client/utils/filterUtils'
import type { DashboardFilter, DashboardFilterMapping, Filter } from '../../../../src/client/types'

const universal: DashboardFilter = {
  id: 'date',
  label: 'Date Range',
  isUniversalTime: true,
  filter: { member: '__universal_time__', operator: 'inDateRange', values: [], dateRange: 'last 90 days' }
}

const plainDate: DashboardFilter = {
  id: 'created',
  label: 'Created',
  filter: { member: 'Sessions.createdAt', operator: 'inDateRange', values: [], dateRange: 'last 90 days' }
}

function parse(query: object, dashboardFilters: DashboardFilter[], mapping: DashboardFilterMapping) {
  return parsePortletQuery({
    query: JSON.stringify(query),
    shouldSkipQuery: false,
    regularFilters: getRegularDashboardFilters(dashboardFilters, mapping),
    dashboardFilters,
    dashboardFilterMapping: mapping
  })
}

const kpi = { measures: ['Sessions.count'] }

describe('parsePortletQuery dashboard date filters', () => {
  it('narrows a KPI without time dimensions with a plain inDateRange dashboard filter', () => {
    const { queryObject } = parse(kpi, [plainDate], ['created'])

    expect(queryObject?.filters).toEqual([plainDate.filter])
    expect(queryObject?.timeDimensions).toBeUndefined()
  })

  it('narrows a KPI without time dimensions with a universal filter pinned to a field', () => {
    const { queryObject } = parse(kpi, [universal], [{ filterId: 'date', member: 'Sessions.createdAt' }])

    expect(queryObject?.filters).toEqual([
      { member: 'Sessions.createdAt', operator: 'inDateRange', values: [], dateRange: 'last 90 days' }
    ])
  })

  it('applies a pinned universal filter as a filter rather than to the time dimensions', () => {
    const { queryObject } = parse(
      { ...kpi, timeDimensions: [{ dimension: 'Sessions.updatedAt', granularity: 'week' }] },
      [universal],
      [{ filterId: 'date', member: 'Sessions.createdAt' }]
    )

    expect(queryObject?.filters).toEqual([
      { member: 'Sessions.createdAt', operator: 'inDateRange', values: [], dateRange: 'last 90 days' }
    ])
    expect(queryObject?.timeDimensions).toEqual([{ dimension: 'Sessions.updatedAt', granularity: 'week' }])
  })

  it('keeps applying an unpinned universal filter to time dimensions', () => {
    const { queryObject } = parse(
      { ...kpi, timeDimensions: [{ dimension: 'Sessions.createdAt', granularity: 'day' }] },
      [universal],
      ['date']
    )

    expect(queryObject?.filters).toBeUndefined()
    expect(queryObject?.timeDimensions).toEqual([
      { dimension: 'Sessions.createdAt', granularity: 'day', dateRange: 'last 90 days' }
    ])
  })

  it('applies a pinned universal filter to funnel step 0 only once', () => {
    const funnel = {
      funnel: {
        bindingKey: 'Sessions.userId',
        timeDimension: 'Sessions.createdAt',
        steps: [{ name: 'Start', filter: [] }, { name: 'End', filter: [] }]
      }
    }
    const { serverFunnelQuery } = parse(funnel, [universal], [{ filterId: 'date', member: 'Sessions.startedAt' }])

    expect(serverFunnelQuery?.funnel.steps[0].filter).toEqual([
      { member: 'Sessions.startedAt', operator: 'inDateRange', values: [], dateRange: 'last 90 days' }
    ])
  })
})

describe('parsePortletQuery auto granularity', () => {
  const hourly = {
    measures: ['Sessions.count'],
    timeDimensions: [{ dimension: 'Sessions.createdAt', granularity: 'hour' }]
  }
  const hint = { from: '2026-11-28T21:00:00Z', to: '2026-11-28T21:15:00Z' }

  function parseWith(query: object, options: { autoGranularity?: boolean; dashboardFilters?: DashboardFilter[]; mapping?: DashboardFilterMapping }) {
    const dashboardFilters = options.dashboardFilters ?? []
    const mapping = options.mapping ?? []
    return parsePortletQuery({
      query: JSON.stringify(query),
      shouldSkipQuery: false,
      regularFilters: getRegularDashboardFilters(dashboardFilters, mapping),
      dashboardFilters,
      dashboardFilterMapping: mapping,
      autoGranularity: options.autoGranularity,
      dateRangeHint: hint
    })
  }

  it('keeps the saved granularity when off', () => {
    const { queryObject } = parseWith(hourly, {})

    expect(queryObject?.timeDimensions?.[0].granularity).toBe('hour')
  })

  it('picks the granularity from the host hint when on', () => {
    const { queryObject } = parseWith(hourly, { autoGranularity: true })

    expect(queryObject?.timeDimensions?.[0].granularity).toBe('minute')
  })

  it('picks it from a dashboard date filter before the hint', () => {
    const { queryObject } = parseWith(hourly, { autoGranularity: true, dashboardFilters: [universal], mapping: ['date'] })

    expect(queryObject?.timeDimensions?.[0]).toMatchObject({ dateRange: 'last 90 days', granularity: 'week' })
  })

  it('applies to each query of a multi-query portlet', () => {
    const { multiQueryConfig } = parseWith({ queries: [hourly, hourly], mergeStrategy: 'concat' }, { autoGranularity: true })

    expect(multiQueryConfig?.queries.map(q => q.timeDimensions?.[0].granularity)).toEqual(['minute', 'minute'])
  })
})

describe('parsePortletQuery dashboard filters with nothing selected', () => {
  const nothingSelected: DashboardFilter[] = [
    { id: 'subject', label: 'Subject', filter: { member: 'Sessions.subject', operator: 'equals', values: [] } },
    { id: 'name', label: 'Name', filter: { member: 'Sessions.name', operator: 'contains', values: [] } },
    { id: 'after', label: 'After', filter: { member: 'Sessions.createdAt', operator: 'afterDate', values: [] } }
  ]
  const mapping = nothingSelected.map(dashboardFilter => dashboardFilter.id)

  it('runs the portlet query with its own filters only', () => {
    const ownFilters = [{ member: 'Sessions.country', operator: 'equals', values: ['NL'] }]

    expect(parse(kpi, nothingSelected, mapping).queryObject?.filters).toBeUndefined()
    expect(parse({ ...kpi, filters: ownFilters }, nothingSelected, mapping).queryObject?.filters).toEqual(ownFilters)
  })
})

describe('parsePortletQuery universal time placeholder', () => {
  const placeholder = '__universal_time__'
  const asCreated: DashboardFilter = {
    id: 'date',
    label: 'Date Range Filter',
    isUniversalTime: true,
    filter: { member: placeholder, operator: 'inDateRange', values: ['last 30 days'] }
  }
  const timeSeries = { ...kpi, timeDimensions: [{ dimension: 'Sessions.createdAt', granularity: 'day' }] }
  const ownFilters = [{ member: 'Sessions.country', operator: 'equals', values: ['NL'] }]
  const sent = (query: object, dashboardFilters: DashboardFilter[], mapping: DashboardFilterMapping) =>
    JSON.stringify(parse(query, dashboardFilters, mapping))

  it('puts the range of a filter mapped by id on the time dimensions and sends no filter for it', () => {
    const { queryObject } = parse({ ...timeSeries, filters: ownFilters }, [asCreated, plainDate], ['date', 'created'])

    expect(queryObject?.timeDimensions).toEqual([
      { dimension: 'Sessions.createdAt', granularity: 'day', dateRange: 'last 30 days' }
    ])
    expect(queryObject?.filters).toEqual([{ and: [plainDate.filter, ...ownFilters] }])
  })

  it('never sends the placeholder member for a filter mapped by id', () => {
    const steps = [{ name: 'Start', filter: [] }, { name: 'End', filter: [] }]
    const portlets = [
      kpi,
      timeSeries,
      { ...timeSeries, filters: ownFilters },
      { queries: [timeSeries, kpi] },
      { funnel: { bindingKey: 'Sessions.userId', timeDimension: 'Sessions.createdAt', steps } },
      { flow: { bindingKey: 'Sessions.userId', timeDimension: 'Sessions.createdAt', eventDimension: 'Sessions.page' } },
      { retention: { bindingKey: 'Sessions.userId', timeDimension: 'Sessions.createdAt' } }
    ]
    const nothingSelected: DashboardFilter = { ...asCreated, filter: { member: placeholder, operator: 'inDateRange', values: [] } }

    for (const portlet of portlets) {
      for (const dashboardFilter of [asCreated, universal, nothingSelected]) {
        expect(sent(portlet, [dashboardFilter], ['date'])).not.toContain(placeholder)
        expect(sent(portlet, [dashboardFilter, plainDate], ['date', 'created'])).not.toContain(placeholder)
      }
    }
  })

  it('applies a filter mapped to a member as inDateRange on that member', () => {
    const mapping: DashboardFilterMapping = [{ filterId: 'date', member: 'Sessions.expiresAt' }]
    const onMember = [{ member: 'Sessions.expiresAt', operator: 'inDateRange', values: ['last 30 days'] }]

    const withoutTime = parse(kpi, [asCreated], mapping)
    expect(withoutTime.queryObject?.filters).toEqual(onMember)
    expect(withoutTime.queryObject?.timeDimensions).toBeUndefined()
    expect(JSON.stringify(withoutTime)).not.toContain(placeholder)

    const withTime = parse({ ...timeSeries, filters: ownFilters }, [asCreated], mapping)
    expect(withTime.queryObject?.filters).toEqual([{ and: [...onMember, ...ownFilters] }])
    expect(withTime.queryObject?.timeDimensions).toEqual(timeSeries.timeDimensions)
    expect(JSON.stringify(withTime)).not.toContain(placeholder)
  })

  it('applies the range to funnel step 0 on the funnel time dimension', () => {
    const funnel = {
      funnel: {
        bindingKey: 'Sessions.userId',
        timeDimension: 'Sessions.createdAt',
        steps: [{ name: 'Start', filter: [] }, { name: 'End', filter: [] }]
      }
    }

    expect(parse(funnel, [asCreated], ['date']).serverFunnelQuery?.funnel.steps[0].filter).toEqual([
      { member: 'Sessions.createdAt', operator: 'inDateRange', values: [], dateRange: 'last 30 days' }
    ])
  })

  it('leaves out a filter mapped by id whatever shape its filter has', () => {
    const shapes = [
      { and: [asCreated.filter] },
      { or: [asCreated.filter] },
      { type: 'and', filters: [asCreated.filter] },
      { member: placeholder, operator: 'inDateRange' }
    ]

    for (const shape of shapes) {
      const dashboardFilter: DashboardFilter = { ...asCreated, filter: shape as unknown as Filter }
      expect(sent(timeSeries, [dashboardFilter], ['date'])).not.toContain(placeholder)
      expect(sent(kpi, [dashboardFilter, plainDate], ['date', 'created'])).not.toContain(placeholder)
    }
  })
})

describe('stored portlet filter drafts', () => {
  const draft = { member: 'Sessions.name', operator: 'contains', values: [] }
  const emptyMatch = { member: 'Sessions.id', operator: 'equals', values: [] }
  const nested = { or: [{ and: [draft, emptyMatch] }, draft] }
  const kept = { or: [{ and: [emptyMatch] }] }
  it.each([
    [{}, undefined], [{ values: [] }, undefined], [{ values: [''] }, undefined], [{ values: [null] }, emptyMatch]
  ] as const)('restores the saved equality result for each query mode (%j)', (values, funnelCondition) => {
    const filter = { member: 'Sessions.id', operator: 'equals', ...values }
    const query = { ...kpi, filters: [filter] }
    expect(parse(query, [], []).queryObject?.filters).toEqual([emptyMatch])
    expect(parse({ queries: [query, query] }, [], []).multiQueryConfig?.queries.map(q => q.filters))
      .toEqual([[emptyMatch], [emptyMatch]])
    expect(parse({ funnel: { steps: [{ filter }, { filter: [filter] }] } }, [], [])
      .serverFunnelQuery?.funnel.steps.map(step => step.filter)).toEqual([funnelCondition, funnelCondition && [funnelCondition]])
    expect(parse({ flow: { startingStep: { filter } } }, [], []).serverFlowQuery?.flow.startingStep.filter).toEqual(emptyMatch)
    const retention = parse({ retention: { cohortFilters: filter, activityFilters: [filter] } }, [], []).serverRetentionQuery
    expect(retention?.retention.cohortFilters).toEqual(emptyMatch)
    expect(retention?.retention.activityFilters).toEqual([emptyMatch])
  })

  it('keeps the original funnel result when a later equality operand is usable', () => {
    const step = (values: (string | null)[]) => ({ filter: { member: 'Sessions.id', operator: 'equals', values } })
    const steps = [step(['', 'first']), step([null, 'second']), step(['third', ''])]
    expect(parse({ funnel: { steps } }, [], []).serverFunnelQuery?.funnel.steps.map(s => s.filter)).toEqual([
      undefined, step(['second']).filter, step(['third']).filter
    ])
  })

  it('loads the usable values of a stored membership filter inside a group', () => {
    const filter = { member: 'Sessions.name', operator: 'in', values: ['Anna', '', null] }
    const saved = { ...kpi, filters: [{ or: [filter, draft] }] }
    expect(parse(saved, [], []).queryObject?.filters).toEqual([{ or: [{ ...filter, values: ['Anna'] }] }])
  })

  it('cleans stored single and multi-query filters and preserves an empty equals', () => {
    const query = { ...kpi, filters: [draft, nested] }
    expect(parse(query, [], []).queryObject?.filters).toEqual([kept])
    expect(parse({ queries: [query, query] }, [], []).multiQueryConfig?.queries.map(q => q.filters)).toEqual([[kept], [kept]])
  })
  it('cleans stored filters in every analysis step', () => {
    const funnel = parse({ funnel: { steps: [{ filter: nested }, { filter: [draft, nested] }] } }, [], [])
    expect(funnel.serverFunnelQuery?.funnel.steps.map(step => step.filter)).toEqual([undefined, undefined])
    expect(parse({ flow: { startingStep: { filter: nested } } }, [], []).serverFlowQuery?.flow.startingStep.filter).toEqual(kept)
    const retention = parse({ retention: { cohortFilters: nested, activityFilters: [draft] } }, [], []).serverRetentionQuery
    expect(retention?.retention.cohortFilters).toEqual(kept)
    expect(retention?.retention.activityFilters).toBeUndefined()
  })
})
