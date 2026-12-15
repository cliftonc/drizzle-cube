/**
 * Dashboard visits and the view event, driven through AnalyticsDashboard and
 * CubeProvider against MSW. Each visit sends one `dashboard.view` to
 * `POST /events`, at the first usable result while the page is visible.
 */

import React, { StrictMode, useEffect, useState, type ReactNode } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { QueryClient } from '@tanstack/react-query'

import AnalyticsDashboard from '../../../src/client/components/AnalyticsDashboard'
import AnalyticsPortlet from '../../../src/client/components/AnalyticsPortlet'
import NotebookPortletBlock from '../../../src/client/components/AgenticNotebook/NotebookPortletBlock'
import { CubeProvider } from '../../../src/client/providers/CubeProvider'
import type { ChartDefinition } from '../../../src/client/charts/chartPlugin'
import type { ChartProps, DashboardConfig, DashboardEntryType as ClientDashboardEntryType, FeaturesConfig, PortletConfig } from '../../../src/client/types'
import { USAGE_EVENT_ATTRIBUTE as A, type DashboardEntryType } from '../../../src/shared/usage-events/catalog'
import { createTestQueryClient, server } from '../../client-setup/test-utils'
import { createUsageEventsHandler, mockUsageEventsMeta } from '../../client-setup/msw-handlers'
import { DashboardUsageProvider, useDashboardUsage } from '../../../src/client/usage-events/DashboardUsageContext'
import { useDashboardVisit } from '../../../src/client/usage-events/useDashboardVisit'

const API_URL = 'http://localhost:4000/cubejs-api/v1'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const THIRTY_MINUTES_MS = 30 * 60 * 1000

const COUNT = 'Employees.count'
const SALARY = 'Employees.totalSalary'
const ROWS = [{ [COUNT]: 3 }, { [COUNT]: 4 }, { [COUNT]: 5 }]

const meta = {
  cubes: [{
    name: 'Employees',
    title: 'Employees',
    measures: [
      { name: COUNT, type: 'number', title: 'Count', shortTitle: 'Count' },
      { name: SALARY, type: 'number', title: 'Total Salary', shortTitle: 'Total Salary' }
    ],
    dimensions: [{ name: 'Employees.name', type: 'string', title: 'Name', shortTitle: 'Name' }],
    segments: []
  }],
  usageEvents: mockUsageEventsMeta
}

/** Shows how many rows the portlet handed it. */
function RowsChart({ data }: ChartProps) {
  return <output aria-label="Rows">{data.length} rows</output>
}

/**
 * What a self-loading chart reports as soon as it gets a query, by the query's
 * measure. A measure with no entry is still loading until "Finish loading".
 */
let selfLoadingReports: Record<string, 'usable' | 'failed'> = {}

/** A chart that loads its own rows and reports the outcome for each query it gets. */
function SelfLoadingChart({ queryObject, onDataStateChange }: ChartProps) {
  const measure = queryObject?.measures?.[0] ?? ''
  const [shown, setShown] = useState('loading')
  useEffect(() => {
    const report = selfLoadingReports[measure]
    if (!report) return
    setShown(report)
    onDataStateChange?.({ state: report })
  }, [measure, onDataStateChange])
  const finishLoading = () => {
    setShown('usable')
    onDataStateChange?.({ state: 'usable' })
  }
  return (
    <div>
      <output aria-label="Self-loading chart">{shown}</output>
      <button type="button" onClick={finishLoading}>Finish loading</button>
    </div>
  )
}

const charts: ChartDefinition[] = [
  { type: 'rowsProbe', label: 'Rows', config: { dropZones: [] }, component: RowsChart },
  { type: 'selfLoadingProbe', label: 'Self-loading', config: { dropZones: [], fetchesOwnData: true }, component: SelfLoadingChart }
]

function portlet(id: string, measure: string, chartType = 'rowsProbe'): PortletConfig {
  return {
    id,
    title: `Card ${id}`,
    x: 0,
    y: 0,
    w: 12,
    h: 4,
    analysisConfig: {
      version: 1,
      analysisType: 'query',
      activeView: 'chart',
      query: { measures: [measure] },
      charts: { query: { chartType, chartConfig: {}, displayConfig: {} } }
    }
  }
}

function markdownPortlet(id: string, content: string): PortletConfig {
  return {
    id,
    title: '',
    x: 0,
    y: 0,
    w: 12,
    h: 3,
    analysisConfig: {
      version: 1,
      analysisType: 'query',
      activeView: 'chart',
      query: {},
      charts: { query: { chartType: 'markdown', chartConfig: {}, displayConfig: { content, hideHeader: true } } }
    }
  }
}

function dashboard(...portlets: PortletConfig[]): DashboardConfig {
  return { eagerLoad: true, portlets }
}

function rows(query: unknown, data: Array<Record<string, unknown>>) {
  return HttpResponse.json({
    query,
    data,
    annotation: {
      measures: {
        [COUNT]: { title: 'Count', shortTitle: 'Count', type: 'number' },
        [SALARY]: { title: 'Total Salary', shortTitle: 'Total Salary', type: 'number' }
      },
      dimensions: {},
      segments: {},
      timeDimensions: {}
    }
  })
}

function failure() {
  return HttpResponse.json({ error: 'Query failed' }, { status: 500 })
}

type Answer = (query: unknown) => Response | Promise<Response>

/**
 * Serves `/meta` with a usage-event sink, records every `POST /events`, and
 * answers each `/load` with the answer for its first measure. `loads` lists
 * the first measure of every `/load` request in order.
 */
function serve(answers: Record<string, Answer>) {
  const events = createUsageEventsHandler()
  const loads: string[] = []
  server.use(
    http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(meta)),
    events.handler,
    http.get('*/cubejs-api/v1/load', async ({ request }) => {
      const query: unknown = JSON.parse(new URL(request.url).searchParams.get('query') ?? '{}')
      const measures = typeof query === 'object' && query !== null ? Reflect.get(query, 'measures') : undefined
      const measure = Array.isArray(measures) && typeof measures[0] === 'string' ? measures[0] : ''
      loads.push(measure)
      const answer = answers[measure]
      return answer ? answer(query) : failure()
    })
  )
  return { events, loads }
}

/** A `/load` answer that waits until `release()`. */
function heldAnswer(answer: Answer) {
  let release = () => {}
  const released = new Promise<void>(resolve => { release = resolve })
  return {
    answer: async (query: unknown) => {
      await released
      return answer(query)
    },
    release: () => act(() => release())
  }
}

interface DashboardProps {
  config: DashboardConfig
  dashboardId?: string
  entryType?: DashboardEntryType
  editable?: boolean
  features?: FeaturesConfig
}

function Providers({ queryClient, features, children }: { queryClient: QueryClient; features?: FeaturesConfig; children: ReactNode }) {
  return (
    <CubeProvider apiOptions={{ apiUrl: API_URL }} queryClient={queryClient} enableBatching={false} customCharts={charts} features={features}>
      {children}
    </CubeProvider>
  )
}

function renderDashboard(initial: DashboardProps, options: { strict?: boolean; queryClient?: QueryClient } = {}) {
  const queryClient = options.queryClient ?? createTestQueryClient()
  const tree = ({ config, dashboardId, entryType, editable, features }: DashboardProps) => {
    const page = (
      <Providers queryClient={queryClient} features={features}>
        <AnalyticsDashboard config={config} dashboardId={dashboardId} entryType={entryType} editable={editable} />
      </Providers>
    )
    return options.strict ? <StrictMode>{page}</StrictMode> : page
  }
  const view = render(tree(initial))
  return { rerender: (next: DashboardProps) => view.rerender(tree(next)), unmount: view.unmount }
}

type RecordedEvent = Record<string, unknown>

function views(events: ReturnType<typeof createUsageEventsHandler>): RecordedEvent[] {
  return events.requests.flatMap(request => request.events).filter(event => event.name === 'dashboard.view')
}

function attribute(event: RecordedEvent | undefined, name: string): unknown {
  const attributes = event?.attributes
  return typeof attributes === 'object' && attributes !== null ? Reflect.get(attributes, name) : undefined
}

function viewEvent(dashboardId: string, entryType: DashboardEntryType) {
  return {
    name: 'dashboard.view',
    id: expect.stringMatching(UUID),
    timestamp: expect.any(String),
    schemaVersion: 1,
    attributes: {
      [A.dashboardId]: dashboardId,
      [A.visitId]: expect.stringMatching(UUID),
      [A.entryType]: entryType
    }
  }
}

/** Lets debounced queries, their responses and any event request finish. */
function settle() {
  return act(() => new Promise(resolve => setTimeout(resolve, 300)))
}

// The page lifecycle, which jsdom does not drive
let visibility: 'visible' | 'hidden' = 'visible'
let prerendering = false
const initialWidth = window.innerWidth

function setVisibility(state: 'visible' | 'hidden') {
  visibility = state
  act(() => {
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  })
}

function enterBackForwardCache() {
  act(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
  })
}

function restoreFromBackForwardCache() {
  act(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })
}

function activatePrerenderedPage() {
  prerendering = false
  act(() => {
    document.dispatchEvent(new Event('prerenderingchange'))
  })
}

it('declares the same entry types as the usage-event catalog', () => {
  expectTypeOf<ClientDashboardEntryType>().toEqualTypeOf<DashboardEntryType>()
})

describe('dashboard view event', () => {
  beforeEach(() => {
    visibility = 'visible'
    prerendering = false
    selfLoadingReports = {}
    window.innerWidth = 1400
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => visibility === 'hidden' })
    Object.defineProperty(document, 'prerendering', { configurable: true, get: () => prerendering })
  })

  afterEach(() => {
    Reflect.deleteProperty(document, 'visibilityState')
    Reflect.deleteProperty(document, 'hidden')
    Reflect.deleteProperty(document, 'prerendering')
    window.innerWidth = initialWidth
    vi.useRealTimers()
  })

  it.each([
    { layout: 'grid', width: 1400 },
    { layout: 'mobile', width: 500 }
  ])('sends one view when the only card returns zero rows ($layout layout)', async ({ width }) => {
    window.innerWidth = width
    const { events } = serve({ [COUNT]: query => rows(query, []) })
    renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1', entryType: 'navigated' })

    await screen.findByText('0 rows')
    await waitFor(() => expect(views(events)).toHaveLength(1))
    await settle()

    expect(views(events)).toEqual([viewEvent('dash-1', 'navigated')])
  })

  it('sends no view when every query fails', async () => {
    const { events, loads } = serve({ [COUNT]: failure, [SALARY]: failure })
    renderDashboard({ config: dashboard(portlet('p1', COUNT), portlet('p2', SALARY)), dashboardId: 'dash-1' })

    await waitFor(() => expect([...loads].sort()).toEqual([COUNT, SALARY]))
    await settle()

    expect(events.requests).toEqual([])
  })

  it('sends no view for an empty dashboard opened for editing', async () => {
    const { events } = serve({})
    renderDashboard({ config: { portlets: [] }, dashboardId: 'dash-1', editable: true })

    await screen.findByText('No Portlets')
    await settle()

    expect(events.requests).toEqual([])
  })

  it('sends no second view when returning to the tab refetches the dashboard', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } } })
    const { events, loads } = serve({ [COUNT]: query => rows(query, ROWS) })
    renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1' }, { queryClient })
    await waitFor(() => expect(views(events)).toHaveLength(1))

    setVisibility('hidden')
    // Past the portlet's stale time, so the return refetches
    vi.setSystemTime(Date.now() + 2 * 60 * 1000)
    setVisibility('visible')
    await waitFor(() => expect(loads).toHaveLength(2))
    await settle()

    expect(views(events)).toEqual([viewEvent('dash-1', 'navigated')])
  })

  it('sends a view when a self-loading chart reports a usable result', async () => {
    selfLoadingReports = { [COUNT]: 'usable' }
    const { events, loads } = serve({})
    renderDashboard({ config: dashboard(portlet('p1', COUNT, 'selfLoadingProbe')), dashboardId: 'dash-1', entryType: 'automatic' })

    await waitFor(() => expect(views(events)).toHaveLength(1))
    await settle()

    expect(views(events)).toEqual([viewEvent('dash-1', 'automatic')])
    expect(loads).toEqual([])
  })

  it('sends no view when a self-loading chart reports a failure', async () => {
    selfLoadingReports = { [COUNT]: 'failed' }
    const { events } = serve({})
    renderDashboard({ config: dashboard(portlet('p1', COUNT, 'selfLoadingProbe')), dashboardId: 'dash-1' })

    await screen.findByText('failed')
    await settle()

    expect(events.requests).toEqual([])
  })

  it('sends no view for a dashboard of Markdown cards only', async () => {
    const { events } = serve({})
    renderDashboard({ config: dashboard(markdownPortlet('m1', 'Weekly notes'), markdownPortlet('m2', 'Read me first')), dashboardId: 'dash-1' })

    await screen.findByText('Weekly notes')
    await settle()

    expect(events.requests).toEqual([])
  })

  it('sends no view for a new dashboard ID until its own result arrives', async () => {
    const salary = heldAnswer(query => rows(query, ROWS))
    const { events, loads } = serve({ [COUNT]: query => rows(query, ROWS), [SALARY]: salary.answer })
    const { rerender } = renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-a' })
    await waitFor(() => expect(views(events)).toHaveLength(1))

    // The same card now runs the second dashboard's query, which is still loading
    rerender({ config: dashboard(portlet('p1', SALARY)), dashboardId: 'dash-b' })
    await waitFor(() => expect(loads).toEqual([COUNT, SALARY]))
    await settle()
    expect(views(events)).toEqual([viewEvent('dash-a', 'navigated')])

    await salary.release()
    await waitFor(() => expect(views(events)).toHaveLength(2))
    await settle()

    const [first, second] = views(events)
    expect(second).toEqual(viewEvent('dash-b', 'navigated'))
    expect(attribute(second, A.visitId)).not.toBe(attribute(first, A.visitId))
  })

  it('sends no view for a new dashboard ID while its card still shows the previous query\'s rows', async () => {
    const features: FeaturesConfig = { manualRefresh: true }
    const queryClient = createTestQueryClient()
    const { events, loads } = serve({ [COUNT]: query => rows(query, ROWS), [SALARY]: query => rows(query, ROWS) })
    const { rerender } = renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-a', features }, { queryClient })
    await waitFor(() => expect(views(events)).toHaveLength(1))

    // Manual refresh holds the new query until the viewer refreshes, so the
    // card keeps the previous rows once it has moved to the new query
    rerender({ config: dashboard(portlet('p1', SALARY)), dashboardId: 'dash-b', features })
    await waitFor(() => expect(queryClient.getQueryCache().findAll({ queryKey: ['cube', 'load'] })).toHaveLength(2))
    await settle()

    expect(screen.getByText('3 rows')).toBeInTheDocument()
    expect(loads).toEqual([COUNT])
    expect(views(events)).toEqual([viewEvent('dash-a', 'navigated')])
  })

  it('sends no view for a new dashboard ID until its self-loading chart reports on the new query', async () => {
    selfLoadingReports = { [COUNT]: 'usable' }
    const user = userEvent.setup()
    const { events } = serve({})
    const { rerender } = renderDashboard({ config: dashboard(portlet('p1', COUNT, 'selfLoadingProbe')), dashboardId: 'dash-a' })
    await waitFor(() => expect(views(events)).toHaveLength(1))

    // The same card now gets the second dashboard's query, which it is still loading
    rerender({ config: dashboard(portlet('p1', SALARY, 'selfLoadingProbe')), dashboardId: 'dash-b' })
    await settle()
    expect(views(events)).toEqual([viewEvent('dash-a', 'navigated')])

    await user.click(screen.getByRole('button', { name: 'Finish loading' }))
    await waitFor(() => expect(views(events)).toHaveLength(2))
    await settle()

    const [first, second] = views(events)
    expect(second).toEqual(viewEvent('dash-b', 'navigated'))
    expect(attribute(second, A.visitId)).not.toBe(attribute(first, A.visitId))
  })

  it('counts a result reported right after a dashboard ID change for the new dashboard only', async () => {
    const { events } = serve({})
    // A card that reports a usable result as soon as it mounts. The new
    // dashboard's cards run their effects before the visit switches.
    function ReadyCard() {
      const usage = useDashboardUsage()
      useEffect(() => usage?.addUsableResult(), [usage])
      return null
    }
    function Dashboard({ dashboardId, ready }: { dashboardId: string; ready: boolean }) {
      const usage = useDashboardVisit(dashboardId)
      return <DashboardUsageProvider value={usage}>{ready && <ReadyCard />}</DashboardUsageProvider>
    }
    const queryClient = createTestQueryClient()
    const view = render(<Providers queryClient={queryClient}><Dashboard dashboardId="dash-a" ready={false} /></Providers>)
    await settle()

    view.rerender(<Providers queryClient={queryClient}><Dashboard dashboardId="dash-b" ready /></Providers>)
    await waitFor(() => expect(views(events)).toHaveLength(1))
    await settle()

    expect(views(events)).toEqual([viewEvent('dash-b', 'navigated')])
  })

  it('sends the view of results that arrived while the tab was hidden once it is visible', async () => {
    visibility = 'hidden'
    const { events } = serve({ [COUNT]: query => rows(query, ROWS) })
    renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1' })

    await screen.findByText('3 rows')
    await settle()
    expect(events.requests).toEqual([])

    setVisibility('visible')
    await waitFor(() => expect(views(events)).toHaveLength(1))
    await settle()

    expect(views(events)).toEqual([viewEvent('dash-1', 'navigated')])
  })

  it('starts a new visit with the entry type of the mount after 30 minutes hidden', async () => {
    const { events } = serve({ [COUNT]: query => rows(query, ROWS) })
    const { rerender } = renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1', entryType: 'automatic' })
    await waitFor(() => expect(views(events)).toHaveLength(1))
    // The host clears its redirect marker after the landing
    rerender({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1', entryType: 'navigated' })

    setVisibility('hidden')
    vi.setSystemTime(Date.now() + THIRTY_MINUTES_MS)
    setVisibility('visible')
    await waitFor(() => expect(views(events)).toHaveLength(2))
    await settle()

    const [first, second] = views(events)
    expect(views(events)).toEqual([viewEvent('dash-1', 'automatic'), viewEvent('dash-1', 'automatic')])
    expect(attribute(second, A.visitId)).not.toBe(attribute(first, A.visitId))
  })

  it.each([
    { timing: 'while hidden', resultWhileHidden: true, hiddenFor: 60_000 },
    { timing: 'between visibilitychange and pageshow', resultWhileHidden: false, hiddenFor: 60_000 },
    { timing: 'while hidden for 30 minutes', resultWhileHidden: true, hiddenFor: THIRTY_MINUTES_MS }
  ])('counts the first result received $timing on the restored visit', async ({ resultWhileHidden, hiddenFor }) => {
    const pending = heldAnswer(query => rows(query, ROWS))
    const { events, loads } = serve({ [COUNT]: pending.answer })
    renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1', entryType: 'automatic' })
    await waitFor(() => expect(loads).toEqual([COUNT]))

    setVisibility('hidden')
    if (resultWhileHidden) {
      await pending.release()
      await screen.findByText('3 rows')
    }
    enterBackForwardCache()
    vi.setSystemTime(Date.now() + hiddenFor)
    setVisibility('visible')
    if (!resultWhileHidden) {
      await pending.release()
      await screen.findByText('3 rows')
    }
    await settle()
    expect(views(events)).toEqual([])

    restoreFromBackForwardCache()
    await waitFor(() => expect(views(events)).toEqual([viewEvent('dash-1', 'navigated')]))
    await settle()
    expect(views(events)).toEqual([viewEvent('dash-1', 'navigated')])
  })

  it.each([
    { order: 'pageshow before visibilitychange', pageshowFirst: true },
    { order: 'visibilitychange before pageshow', pageshowFirst: false }
  ])('starts a navigated visit on a back-forward cache restore ($order)', async ({ pageshowFirst }) => {
    const { events } = serve({ [COUNT]: query => rows(query, ROWS) })
    renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1', entryType: 'automatic' })
    await waitFor(() => expect(views(events)).toHaveLength(1))

    enterBackForwardCache()
    setVisibility('hidden')
    if (pageshowFirst) {
      restoreFromBackForwardCache()
      setVisibility('visible')
    } else {
      setVisibility('visible')
      restoreFromBackForwardCache()
    }
    await waitFor(() => expect(views(events)).toHaveLength(2))
    await settle()

    const [first, second] = views(events)
    expect(views(events)).toEqual([viewEvent('dash-1', 'automatic'), viewEvent('dash-1', 'navigated')])
    expect(attribute(second, A.visitId)).not.toBe(attribute(first, A.visitId))
  })

  it.skipIf(!React.Activity)('reports a view when the dashboard resumes after missing pageshow while inactive', async () => {
    const pending = heldAnswer(query => rows(query, ROWS))
    const { events, loads } = serve({ [COUNT]: pending.answer })
    const config = dashboard(portlet('p1', COUNT))
    const queryClient = createTestQueryClient()
    const tree = (mode: 'visible' | 'hidden') => (
      <Providers queryClient={queryClient}>
        <React.Activity mode={mode}>
          <AnalyticsDashboard config={config} dashboardId="dash-1" entryType="automatic" />
        </React.Activity>
      </Providers>
    )
    const view = render(tree('visible'))
    await waitFor(() => expect(loads).toEqual([COUNT]))

    enterBackForwardCache()
    setVisibility('hidden')
    view.rerender(tree('hidden'))
    setVisibility('visible')
    restoreFromBackForwardCache()
    view.rerender(tree('visible'))
    await pending.release()

    await waitFor(() => expect(views(events)).toEqual([viewEvent('dash-1', 'automatic')]))
  })

  it('starts one new visit when the page returns visible after 30 minutes and then reports a back-forward cache restore', async () => {
    const { events } = serve({ [COUNT]: query => rows(query, ROWS) })
    renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1', entryType: 'automatic' })
    await waitFor(() => expect(views(events)).toHaveLength(1))

    setVisibility('hidden')
    vi.setSystemTime(Date.now() + THIRTY_MINUTES_MS)
    setVisibility('visible')
    restoreFromBackForwardCache()
    await waitFor(() => expect(views(events)).toHaveLength(2))
    await settle()

    const [first, second] = views(events)
    expect(views(events)).toEqual([viewEvent('dash-1', 'automatic'), viewEvent('dash-1', 'navigated')])
    expect(attribute(second, A.visitId)).not.toBe(attribute(first, A.visitId))
  })

  it('sends nothing while the page is prerendering, and the view once it is activated', async () => {
    prerendering = true
    const { events } = serve({ [COUNT]: query => rows(query, ROWS) })
    renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1' })

    await screen.findByText('3 rows')
    await settle()
    expect(events.requests).toEqual([])

    activatePrerenderedPage()
    await waitFor(() => expect(views(events)).toHaveLength(1))
    await settle()

    expect(views(events)).toEqual([viewEvent('dash-1', 'navigated')])
  })

  it('sends exactly one view under StrictMode with cached results', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
    const { events, loads } = serve({ [COUNT]: query => rows(query, ROWS) })
    const warmUp = renderDashboard({ config: dashboard(portlet('p1', COUNT)) }, { queryClient })
    await screen.findByText('3 rows')
    warmUp.unmount()

    renderDashboard({ config: dashboard(portlet('p1', COUNT)), dashboardId: 'dash-1' }, { strict: true, queryClient })
    await screen.findByText('3 rows')
    await waitFor(() => expect(views(events)).toHaveLength(1))
    await settle()

    expect(views(events)).toEqual([viewEvent('dash-1', 'navigated')])
    expect(loads).toEqual([COUNT])
  })

  it('sends nothing for a dashboard rendered without a dashboard ID', async () => {
    const { events } = serve({ [COUNT]: query => rows(query, ROWS) })
    renderDashboard({ config: dashboard(portlet('p1', COUNT)) })

    await screen.findByText('3 rows')
    await settle()

    expect(events.requests).toEqual([])
  })

  it('sends nothing for a card shown in the Expand modal', async () => {
    // The card on the grid reports a failure; only the expanded copy reports a usable result
    selfLoadingReports = { [COUNT]: 'failed' }
    const user = userEvent.setup()
    const { events } = serve({})
    renderDashboard({
      config: dashboard(portlet('p1', COUNT, 'selfLoadingProbe')),
      dashboardId: 'dash-1',
      features: { portletExpand: true }
    })
    await screen.findByText('failed')

    selfLoadingReports = { [COUNT]: 'usable' }
    await user.click(screen.getByRole('button', { name: 'Expand' }))
    await screen.findByText('usable')
    await settle()

    expect(events.requests).toEqual([])
  })

  it.each([
    {
      surface: 'notebook',
      element: (
        <NotebookPortletBlock
          block={{ id: 'b1', type: 'portlet', title: 'Block', query: JSON.stringify({ measures: [COUNT] }), chartType: 'rowsProbe' }}
          onRemove={() => {}}
          onMoveUp={() => {}}
          onMoveDown={() => {}}
          onEdit={() => {}}
          isFirst
          isLast
        />
      )
    },
    {
      surface: 'standalone portlet',
      element: <AnalyticsPortlet query={JSON.stringify({ measures: [COUNT] })} chartType="rowsProbe" eagerLoad />
    }
  ])('sends nothing for a card in a $surface', async ({ element }) => {
    const { events } = serve({ [COUNT]: query => rows(query, ROWS) })
    render(<Providers queryClient={createTestQueryClient()}>{element}</Providers>)

    await screen.findByText('3 rows')
    await settle()

    expect(events.requests).toEqual([])
  })
})
