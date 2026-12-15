import { createDefaultProps, createRegularFilter, createUniversalTimeFilter, mockViewport } from './compactFilterBarFixtures'
import { CUBE_META_QUERY_KEY } from '../../../../src/client/hooks/queries/useCubeMetaQuery'
import { CubeClient } from '../../../../src/client/client/CubeClient'
import type { ReactElement, ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { http, HttpResponse } from 'msw'
import CompactFilterBar from '../../../../src/client/components/DashboardFilters/CompactFilterBar'
import { FILTER_CHANGE_SETTLE_MS } from '../../../../src/client/usage-events/useFilterChangeReport'
import AnalyticsDashboard from '../../../../src/client/components/AnalyticsDashboard'
import { CubeProvider } from '../../../../src/client/providers/CubeProvider'
import { DashboardUsageProvider } from '../../../../src/client/usage-events/DashboardUsageContext'
import { useDashboardVisit } from '../../../../src/client/usage-events/useDashboardVisit'
import { USAGE_EVENT_ATTRIBUTE as A, USAGE_EVENT_LIMITS } from '../../../../src/shared/usage-events/catalog'
import { createTestQueryClient, server } from '../../../client-setup/test-utils'
import { createUsageEventsHandler, mockUsageEventsMeta } from '../../../client-setup/msw-handlers'
import type { DashboardFilter, PortletConfig, DashboardFilterMapping } from '../../../../src/client/types'

describe('filter change usage event', () => {
  // Time keeps running for the emitter's requests; tests skip the settle time
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }) })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Skips the time a filter change waits to settle, so its event goes out. */
  function passSettleTime() {
    return act(() => vi.advanceTimersByTimeAsync(FILTER_CHANGE_SETTLE_MS))
  }

  const API_URL = 'http://localhost:4000/cubejs-api/v1'
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

  const plainDateFilter: DashboardFilter = {
    id: 'created',
    label: 'Created',
    filter: { member: 'Sessions.createdAt', operator: 'inDateRange', values: [], dateRange: 'last 7 days' }
  }
  const statusFilter = createRegularFilter('status', 'Status')

  function portlet(id: string, dashboardFilterMapping?: DashboardFilterMapping): PortletConfig {
    return {
      id,
      title: '',
      x: 0,
      y: 0,
      w: 12,
      h: 3,
      dashboardFilterMapping,
      analysisConfig: {
        version: 1,
        analysisType: 'query',
        activeView: 'chart',
        query: {},
        charts: { query: { chartType: 'markdown', chartConfig: {}, displayConfig: { content: `Notes ${id}`, hideHeader: true } } }
      }
    }
  }

  function serveUsageEvents() {
    const events = createUsageEventsHandler()
    server.use(
      http.get('*/cubejs-api/v1/meta', () => HttpResponse.json({ cubes: [], usageEvents: mockUsageEventsMeta })),
      events.handler
    )
    const send = vi.spyOn(CubeClient.prototype, 'sendEvents')
    return {
      ...events,
      reportedFilters: () => send.mock.calls.flatMap(([batch]) => batch).filter(event => event.name === 'dashboard.filter_change')
    }
  }

  function filterChanges(events: ReturnType<typeof createUsageEventsHandler>) {
    return events.requests.flatMap(request => request.events).filter(event => event.name === 'dashboard.filter_change')
  }

  function filterChangeEvent(attributes: Record<string, unknown>, dashboardId = 'dash-1') {
    return {
      name: 'dashboard.filter_change',
      id: expect.stringMatching(UUID),
      timestamp: expect.any(String),
      schemaVersion: 1,
      attributes: { [A.dashboardId]: dashboardId, [A.visitId]: expect.stringMatching(UUID), ...attributes }
    }
  }

  /** The visit of a dashboard with this ID, provided around its filter bar as the dashboard does. */
  function DashboardVisit({ dashboardId, children }: { dashboardId?: string; children: ReactNode }) {
    return <DashboardUsageProvider value={useDashboardVisit(dashboardId)}>{children}</DashboardUsageProvider>
  }

  function readyClient() {
    const client = createTestQueryClient()
    client.setQueryData(CUBE_META_QUERY_KEY, { meta: { cubes: [], usageEvents: mockUsageEventsMeta }, labelMap: {} })
    return client
  }

  function renderOnDashboard(bar: ReactElement, dashboardId?: string, token?: string) {
    const queryClient = readyClient()
    const tree = (element: ReactElement, id: string | undefined, currentToken: string | undefined) => (
      <CubeProvider apiOptions={{ apiUrl: API_URL }} token={currentToken} queryClient={queryClient} enableBatching={false}>
        <DashboardVisit dashboardId={id}>{element}</DashboardVisit>
      </CubeProvider>
    )
    const view = render(tree(bar, dashboardId, token))
    return {
      rerender: (next: ReactElement, id = dashboardId, nextToken = token) => view.rerender(tree(next, id, nextToken))
    }
  }

  function barProps(dashboardFilters: DashboardFilter[], portlets: PortletConfig[]) {
    return { ...createDefaultProps(), dashboardFilters, portlets }
  }

  it('sends the member, operator, value count, range in days and reached portlets of a date filter, and no dates', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const portlets = [
      portlet('p1', ['created']),
      portlet('p2', [{ filterId: 'created', member: 'Sessions.updatedAt' }]),
      portlet('p3', ['status']),
      portlet('p4')
    ]
    renderOnDashboard(<CompactFilterBar {...barProps([plainDateFilter, statusFilter], portlets)} />, 'dash-1')

    await user.click(screen.getAllByTestId('preset-30d')[0])
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Sessions.createdAt',
      [A.filterOperator]: 'inDateRange',
      [A.filterValueCount]: 1,
      [A.filterRangeDays]: 30,
      [A.filterPortletIds]: ['p1', 'p2']
    })])
    expect(JSON.stringify(events.requests)).not.toContain('last 30 days')
  })

  it('sends the length in days of a custom range, and no dates', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    renderOnDashboard(<CompactFilterBar {...barProps([plainDateFilter], [portlet('p1', ['created'])])} />, 'dash-1')

    await user.click(screen.getAllByRole('button', { name: 'Custom' })[0])
    await user.click(screen.getAllByRole('button', { name: 'Apply Custom Range' })[0])
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Sessions.createdAt',
      [A.filterOperator]: 'inDateRange',
      [A.filterValueCount]: 2,
      [A.filterRangeDays]: 31,
      [A.filterPortletIds]: ['p1']
    })])
    expect(JSON.stringify(events.requests)).not.toContain('2024-01')
  })

  it('sends a non-date filter with its value count and no range or values', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    renderOnDashboard(<CompactFilterBar {...barProps([statusFilter], [portlet('p1', ['status'])])} />, 'dash-1')

    await user.click(screen.getByTestId('pick-two-status'))
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Users.status',
      [A.filterOperator]: 'equals',
      [A.filterValueCount]: 2,
      [A.filterPortletIds]: ['p1']
    })])
    expect(JSON.stringify(events.requests)).not.toMatch(/North|South/)
  })

  it('sends a value count of 0 when the viewer removes a filter', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    renderOnDashboard(<CompactFilterBar {...barProps([statusFilter], [portlet('p1', ['status'])])} />, 'dash-1')

    await user.click(screen.getByTestId('clear-status'))
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Users.status',
      [A.filterOperator]: 'equals',
      [A.filterValueCount]: 0,
      [A.filterPortletIds]: ['p1']
    })])
  })

  it('sends one event for a value typed into a filter, once the filter settles', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const props = barProps([statusFilter], [portlet('p1', ['status'])])
    renderOnDashboard(<CompactFilterBar {...props} />, 'dash-1')

    await user.click(screen.getByTestId('type-status'))
    expect(props.onDashboardFiltersChange).toHaveBeenCalledTimes(3)
    expect(events.reportedFilters()).toEqual([])

    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Users.status',
      [A.filterOperator]: 'equals',
      [A.filterValueCount]: 1,
      [A.filterPortletIds]: ['p1']
    })])
  })

  it('sends a waiting change at once when the viewer changes another filter', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const regionFilter = createRegularFilter('region', 'Region')
    const portlets = [portlet('p1', ['status']), portlet('p2', ['region'])]
    renderOnDashboard(<CompactFilterBar {...barProps([statusFilter, regionFilter], portlets)} />, 'dash-1')

    await user.click(screen.getByTestId('pick-two-status'))
    await user.click(screen.getByTestId('clear-region'))
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))
    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Users.status',
      [A.filterOperator]: 'equals',
      [A.filterValueCount]: 2,
      [A.filterPortletIds]: ['p1']
    })])

    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(2))
    expect(filterChanges(events)).toEqual([
      filterChangeEvent({
        [A.filterMember]: 'Users.status',
        [A.filterOperator]: 'equals',
        [A.filterValueCount]: 2,
        [A.filterPortletIds]: ['p1']
      }),
      filterChangeEvent({
        [A.filterMember]: 'Users.region',
        [A.filterOperator]: 'equals',
        [A.filterValueCount]: 0,
        [A.filterPortletIds]: ['p2']
      })
    ])
  })

  it('sends a waiting change when the filter bar unmounts', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const { rerender } = renderOnDashboard(<CompactFilterBar {...barProps([statusFilter], [portlet('p1', ['status'])])} />, 'dash-1')

    await user.click(screen.getByTestId('pick-two-status'))
    rerender(<></>)
    expect(events.reportedFilters()).toHaveLength(1)
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Users.status',
      [A.filterOperator]: 'equals',
      [A.filterValueCount]: 2,
      [A.filterPortletIds]: ['p1']
    })])
  })

  it('sends a waiting change with the token of the viewer\'s request when the viewer switches workspace', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const { rerender } = renderOnDashboard(<CompactFilterBar {...barProps([statusFilter], [portlet('p1', ['status'])])} />, 'dash-1', 'token-a')

    await user.click(screen.getByTestId('pick-two-status'))
    rerender(<></>, 'dash-2', 'token-b')
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    const filterRequests = events.requests.filter(request => request.events.some(event => event.name === 'dashboard.filter_change'))
    expect(filterRequests.map(request => request.authorization)).toEqual(['token-a'])
  })

  it('sends a change with the token of the viewer\'s request when the host switches workspace as it hears of the change', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    let switchWorkspace = () => {}
    const props = { ...barProps([statusFilter], [portlet('p1', ['status'])]), onDashboardFiltersChange: () => switchWorkspace() }
    const { rerender } = renderOnDashboard(<CompactFilterBar {...props} />, 'dash-1', 'token-a')
    switchWorkspace = () => flushSync(() => rerender(<CompactFilterBar {...props} />, 'dash-1', 'token-b'))

    await user.click(screen.getByTestId('pick-two-status'))
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    const filterRequests = events.requests.filter(request => request.events.some(event => event.name === 'dashboard.filter_change'))
    expect(filterRequests.map(request => request.authorization)).toEqual(['token-a'])
  })

  it('sends nothing for a request that changes nothing', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const props = barProps([{ ...plainDateFilter, filter: { ...plainDateFilter.filter, dateRange: 'last 30 days' } }], [])
    renderOnDashboard(<CompactFilterBar {...props} />, 'dash-1')

    // The accepted range, then a new one twice: only the first 7D is a change
    await user.click(screen.getAllByTestId('preset-30d')[0])
    await user.click(screen.getAllByTestId('preset-7d')[0])
    await user.click(screen.getAllByTestId('preset-7d')[0])
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(props.onDashboardFiltersChange).toHaveBeenCalledTimes(1)
    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Sessions.createdAt',
      [A.filterOperator]: 'inDateRange',
      [A.filterValueCount]: 1,
      [A.filterRangeDays]: 7,
      [A.filterPortletIds]: []
    })])
  })

  it('sends nothing in edit mode', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const props = barProps([plainDateFilter], [portlet('p1', ['created'])])
    const { rerender } = renderOnDashboard(<CompactFilterBar {...props} isEditMode />, 'dash-1')

    await user.click(screen.getAllByTestId('preset-30d')[0])
    expect(props.onDashboardFiltersChange).toHaveBeenCalledTimes(1)
    await passSettleTime()
    expect(events.reportedFilters()).toEqual([])

    // Back in view mode, the next request is sent
    rerender(<CompactFilterBar {...props} isEditMode={false} />)
    await user.click(screen.getAllByTestId('preset-7d')[0])
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Sessions.createdAt',
      [A.filterOperator]: 'inDateRange',
      [A.filterValueCount]: 1,
      [A.filterRangeDays]: 7,
      [A.filterPortletIds]: ['p1']
    })])
  })

  it('sends the universal time filter without a member, since it has no cube member of its own', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const props = barProps([createUniversalTimeFilter('last 7 days'), statusFilter], [portlet('p1', ['universal-time', 'status']), portlet('p2', ['status'])])
    renderOnDashboard(<CompactFilterBar {...props} />, 'dash-1')

    await user.click(screen.getAllByTestId('preset-30d')[0])
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterOperator]: 'inDateRange',
      [A.filterValueCount]: 1,
      [A.filterRangeDays]: 30,
      [A.filterPortletIds]: ['p1']
    })])
    expect(JSON.stringify(events.requests)).not.toContain('__universal_time__')
  })

  it('sends the first portlet IDs the catalog accepts, up to its list limit', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const validIds = Array.from({ length: USAGE_EVENT_LIMITS.maxListItems + 20 }, (_, index) => `p${index + 1}`)
    const oddIds = ['has space', 'tab\tid', 'x'.repeat(USAGE_EVENT_LIMITS.maxAttributeLength + 1), '']
    const portlets = [...oddIds, ...validIds].map(id => portlet(id, ['status']))
    renderOnDashboard(<CompactFilterBar {...barProps([statusFilter], portlets)} />, 'dash-1')

    await user.click(screen.getByTestId('pick-two-status'))
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Users.status',
      [A.filterOperator]: 'equals',
      [A.filterValueCount]: 2,
      [A.filterPortletIds]: validIds.slice(0, USAGE_EVENT_LIMITS.maxListItems)
    })])
  })

  it('sends nothing until the dashboard has an ID', async () => {
    const user = userEvent.setup()
    const events = serveUsageEvents()
    const props = barProps([statusFilter], [portlet('p1', ['status'])])
    const { rerender } = renderOnDashboard(<CompactFilterBar {...props} />)

    await user.click(screen.getByTestId('clear-status'))
    expect(props.onDashboardFiltersChange).toHaveBeenCalledTimes(1)
    await passSettleTime()
    expect(events.reportedFilters()).toEqual([])

    rerender(<CompactFilterBar {...props} />, 'dash-2')
    await user.click(screen.getByTestId('pick-two-status'))
    await passSettleTime()
    await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

    expect(filterChanges(events)).toEqual([filterChangeEvent({
      [A.filterMember]: 'Users.status',
      [A.filterOperator]: 'equals',
      [A.filterValueCount]: 2,
      [A.filterPortletIds]: ['p1']
    }, 'dash-2')])
  })

  describe('on a dashboard', () => {
    const config = {
      eagerLoad: true,
      filters: [plainDateFilter],
      portlets: [portlet('m1', ['created']), portlet('m2')]
    }

    // Without onConfigChange the dashboard keeps the viewer's picks itself
    function renderDashboard(dashboardId?: string) {
      render(
        <CubeProvider apiOptions={{ apiUrl: API_URL }} queryClient={readyClient()} enableBatching={false}>
          <AnalyticsDashboard config={config} dashboardId={dashboardId} />
        </CubeProvider>
      )
    }

    it.each([
      { layout: 'desktop', isDesktop: true },
      { layout: 'mobile', isDesktop: false }
    ])('sends a view-mode change from the $layout filter bar with the portlets the filter reaches', async ({ isDesktop }) => {
      mockViewport(isDesktop)
      const user = userEvent.setup()
      const events = serveUsageEvents()
      renderDashboard('dash-1')

      await user.click((await screen.findAllByTestId('preset-30d'))[0])
      await passSettleTime()
      await waitFor(() => expect(filterChanges(events)).toHaveLength(1))

      expect(filterChanges(events)).toEqual([filterChangeEvent({
        [A.filterMember]: 'Sessions.createdAt',
        [A.filterOperator]: 'inDateRange',
        [A.filterValueCount]: 1,
        [A.filterRangeDays]: 30,
        [A.filterPortletIds]: ['m1']
      })])
    })

    it('sends nothing for a dashboard without a dashboard ID', async () => {
      const user = userEvent.setup()
      const events = serveUsageEvents()
      renderDashboard()

      await user.click((await screen.findAllByTestId('preset-30d'))[0])
      await passSettleTime()

      expect(screen.getAllByTestId('preset-30d')[0]).toHaveAttribute('data-active', 'true')
      expect(events.reportedFilters()).toEqual([])
    })
  })
})
