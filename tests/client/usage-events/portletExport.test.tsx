/**
 * The `portlet.export` event, driven through AnalyticsDashboard and
 * CubeProvider against MSW. Each export sends one event with its format and
 * row count: the card's built-in XLSX export reports its own rows, and a chart
 * that runs its own export reports it through `ChartProps.onExported`.
 */

import { useEffect } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'

import AnalyticsDashboard from '../../../src/client/components/AnalyticsDashboard'
import AnalyticsPortlet from '../../../src/client/components/AnalyticsPortlet'
import { CubeProvider } from '../../../src/client/providers/CubeProvider'
import type { ChartDefinition } from '../../../src/client/charts/chartPlugin'
import type { ChartProps, DashboardConfig, PortletConfig } from '../../../src/client/types'
import { USAGE_EVENT_ATTRIBUTE as A } from '../../../src/shared/usage-events/catalog'
import { createTestQueryClient, server } from '../../client-setup/test-utils'
import { createUsageEventsHandler, mockUsageEventsMeta } from '../../client-setup/msw-handlers'

// The built-in Download writes its file for real. A test can hold the file
// back, as a slow export would, to act while the export is still running.
let exportHold: Promise<void> | null = null
vi.mock('../../../src/client/utils/exportXlsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/client/utils/exportXlsx')>()
  return {
    ...actual,
    downloadPortletXlsx: async (...args: Parameters<typeof actual.downloadPortletXlsx>) => {
      const rowCount = await actual.downloadPortletXlsx(...args)
      await exportHold
      return rowCount
    }
  }
})

const API_URL = 'http://localhost:4000/cubejs-api/v1'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DOWNLOAD = 'Download data as XLSX'
const EXPORT_FROM_CHART = 'Export from chart'

const COUNT = 'Employees.count'
const ROWS_120 = Array.from({ length: 120 }, (_, index) => ({ [COUNT]: index }))

const meta = {
  cubes: [{
    name: 'Employees',
    title: 'Employees',
    measures: [{ name: COUNT, type: 'number', title: 'Count', shortTitle: 'Count' }],
    dimensions: [],
    segments: []
  }],
  usageEvents: mockUsageEventsMeta
}

/** Shows its rows, and has its own export control, like a table that exports what it shows. */
function OwnExportChart({ data, onExported }: ChartProps) {
  return (
    <div>
      <output aria-label="Rows">{data.length} rows</output>
      <button type="button" onClick={() => onExported?.({ format: 'csv', rowCount: data.length })}>
        {EXPORT_FROM_CHART}
      </button>
    </div>
  )
}

/** Whether the export that RegisteringChart registers reports itself through `onExported`. */
let registeredExportReports = true

/** Registers its own export for the card's Download, which writes 5000 rows it loads itself. */
function RegisteringChart({ data, onExportReady, onExported }: ChartProps) {
  useEffect(() => {
    if (!onExportReady) return
    onExportReady(async () => {
      if (registeredExportReports) onExported?.({ format: 'xlsx', rowCount: 5000 })
    })
    return () => onExportReady(null)
  }, [onExportReady, onExported])
  return <output aria-label="Rows">{data.length} rows</output>
}

const charts: ChartDefinition[] = [
  { type: 'ownExportProbe', label: 'Own export', config: { dropZones: [] }, component: OwnExportChart },
  { type: 'registeringProbe', label: 'Registering', config: { dropZones: [] }, component: RegisteringChart }
]

function portlet(id: string, chartType: string): PortletConfig {
  return {
    id,
    title: 'Salaries by office',
    x: 0,
    y: 0,
    w: 12,
    h: 4,
    analysisConfig: {
      version: 1,
      analysisType: 'query',
      activeView: 'chart',
      query: { measures: [COUNT] },
      charts: { query: { chartType, chartConfig: {}, displayConfig: {} } }
    }
  }
}

function dashboard(...portlets: PortletConfig[]): DashboardConfig {
  return { eagerLoad: true, portlets }
}

/** Serves `/meta` with a usage-event sink, answers every `/load` with `data`, and records every `POST /events`. */
function serve(data: Array<Record<string, unknown>>) {
  const events = createUsageEventsHandler()
  server.use(
    http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(meta)),
    events.handler,
    http.get('*/cubejs-api/v1/load', ({ request }) => {
      const query: unknown = JSON.parse(new URL(request.url).searchParams.get('query') ?? '{}')
      return HttpResponse.json({
        query,
        data,
        annotation: {
          measures: { [COUNT]: { title: 'Count', shortTitle: 'Count', type: 'number' } },
          dimensions: {},
          segments: {},
          timeDimensions: {}
        }
      })
    })
  )
  return events
}

function renderDashboard(config: DashboardConfig, dashboardId?: string, token?: string) {
  const queryClient = createTestQueryClient()
  const tree = (currentToken: string | undefined) => (
    <CubeProvider
      apiOptions={{ apiUrl: API_URL }}
      token={currentToken}
      queryClient={queryClient}
      enableBatching={false}
      customCharts={charts}
      features={{ xlsExport: { enabled: true }, portletExpand: true }}
    >
      <AnalyticsDashboard config={config} dashboardId={dashboardId} />
    </CubeProvider>
  )
  const view = render(tree(token))
  return { switchToken: (nextToken: string) => view.rerender(tree(nextToken)) }
}

type RecordedEvent = Record<string, unknown>

function sent(events: ReturnType<typeof createUsageEventsHandler>, name: string): RecordedEvent[] {
  return events.requests.flatMap(request => request.events).filter(event => event.name === name)
}

function attribute(event: RecordedEvent | undefined, name: string): unknown {
  const attributes = event?.attributes
  return typeof attributes === 'object' && attributes !== null ? Reflect.get(attributes, name) : undefined
}

function exportEvent(portletId: string, format: string, rowCount: number) {
  return {
    name: 'portlet.export',
    id: expect.stringMatching(UUID),
    timestamp: expect.any(String),
    schemaVersion: 1,
    attributes: {
      [A.dashboardId]: 'dash-1',
      [A.visitId]: expect.stringMatching(UUID),
      [A.portletId]: portletId,
      [A.exportFormat]: format,
      [A.exportRowCount]: rowCount
    }
  }
}

/** Lets debounced queries, their responses, an export and any event request finish. */
function settle() {
  return act(() => new Promise(resolve => setTimeout(resolve, 300)))
}

const initialWidth = window.innerWidth

describe('portlet export event', () => {
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  let downloads: Blob[] = []

  beforeEach(() => {
    window.innerWidth = 1400
    registeredExportReports = true
    downloads = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    URL.createObjectURL = vi.fn((blob: Blob) => {
      downloads.push(blob)
      return 'blob:portlet-export'
    })
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    exportHold = null
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
    window.innerWidth = initialWidth
    vi.restoreAllMocks()
  })

  it('sends the format and row count of the built-in Download, in the visit of the view', async () => {
    const user = userEvent.setup()
    const events = serve(ROWS_120)
    renderDashboard(dashboard(portlet('p1', 'ownExportProbe')), 'dash-1')
    await screen.findByText('120 rows', undefined, { timeout: 3000 })

    await user.click(await screen.findByTitle(DOWNLOAD))
    await waitFor(() => expect(sent(events, 'portlet.export')).toHaveLength(1))
    await settle()

    expect(downloads).toHaveLength(1)
    // Only the catalog's attributes: no portlet title and no file name
    expect(sent(events, 'portlet.export')).toEqual([exportEvent('p1', 'xlsx', 120)])
    const [view] = sent(events, 'dashboard.view')
    expect(attribute(sent(events, 'portlet.export')[0], A.visitId)).toBe(attribute(view, A.visitId))
  })

  it('sends the built-in Download with the token of the click when the token changes before the file is ready', async () => {
    const user = userEvent.setup()
    const events = serve(ROWS_120)
    let releaseExport = () => {}
    exportHold = new Promise(resolve => { releaseExport = resolve })
    const { switchToken } = renderDashboard(dashboard(portlet('p1', 'ownExportProbe')), 'dash-1', 'token-a')
    await screen.findByText('120 rows')

    await user.click(await screen.findByTitle(DOWNLOAD))
    switchToken('token-b')
    await settle()
    releaseExport()
    await waitFor(() => expect(sent(events, 'portlet.export')).toHaveLength(1))

    const exportRequests = events.requests.filter(request => request.events.some(event => event.name === 'portlet.export'))
    expect(exportRequests.map(request => request.authorization)).toEqual(['token-a'])
  })

  it('sends nothing when the built-in Download fails', async () => {
    const user = userEvent.setup()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    URL.createObjectURL = vi.fn(() => {
      throw new Error('Blob URLs are blocked')
    })
    const events = serve(ROWS_120)
    renderDashboard(dashboard(portlet('p1', 'ownExportProbe')), 'dash-1')
    await screen.findByText('120 rows')

    await user.click(await screen.findByTitle(DOWNLOAD))
    await waitFor(() => expect(screen.getByTitle(DOWNLOAD)).toBeEnabled())
    await settle()

    expect(sent(events, 'portlet.export')).toEqual([])
  })

  it('sends what the chart export reports when the card\'s Download runs it', async () => {
    const user = userEvent.setup()
    const events = serve(ROWS_120)
    renderDashboard(dashboard(portlet('p1', 'registeringProbe')), 'dash-1')
    await screen.findByText('120 rows')

    await user.click(await screen.findByTitle(DOWNLOAD))
    await waitFor(() => expect(sent(events, 'portlet.export')).toHaveLength(1))
    await settle()

    // The chart wrote the file, so the card's built-in export never ran
    expect(downloads).toEqual([])
    expect(sent(events, 'portlet.export')).toEqual([exportEvent('p1', 'xlsx', 5000)])
  })

  it('sends nothing when the chart export the card\'s Download runs reports nothing', async () => {
    const user = userEvent.setup()
    registeredExportReports = false
    const events = serve(ROWS_120)
    renderDashboard(dashboard(portlet('p1', 'registeringProbe')), 'dash-1')
    await screen.findByText('120 rows')

    await user.click(await screen.findByTitle(DOWNLOAD))
    await settle()

    expect(downloads).toEqual([])
    expect(sent(events, 'portlet.export')).toEqual([])
  })

  it.each([400, 1400])('sends one event when the chart reports an export from its own control at %i px', async width => {
    window.innerWidth = width
    const user = userEvent.setup()
    const events = serve(ROWS_120)
    renderDashboard(dashboard(portlet('p1', 'ownExportProbe')), 'dash-1')
    await screen.findByText('120 rows')

    await user.click(screen.getByRole('button', { name: EXPORT_FROM_CHART }))
    await waitFor(() => expect(sent(events, 'portlet.export')).toHaveLength(1))
    await settle()

    const exports = sent(events, 'portlet.export')
    expect(exports).toEqual([exportEvent('p1', 'csv', 120)])
    const [view] = sent(events, 'dashboard.view')
    expect(attribute(exports[0], A.visitId)).toBe(attribute(view, A.visitId))
  })

  it('sends the card\'s export from the chart in the Expand modal, and no view of it', async () => {
    const user = userEvent.setup()
    const events = serve(ROWS_120)
    renderDashboard(dashboard(portlet('p1', 'ownExportProbe')), 'dash-1')
    await screen.findByText('120 rows')
    await waitFor(() => expect(sent(events, 'dashboard.view')).toHaveLength(1))

    await user.click(screen.getByRole('button', { name: 'Expand' }))
    const modal = await screen.findByRole('dialog')
    await within(modal).findByText('120 rows')
    await user.click(within(modal).getByRole('button', { name: EXPORT_FROM_CHART }))
    await waitFor(() => expect(sent(events, 'portlet.export')).toHaveLength(1))
    await settle()

    expect(sent(events, 'portlet.export')).toEqual([exportEvent('p1', 'csv', 120)])
    expect(sent(events, 'dashboard.view')).toHaveLength(1)
  })

  it('sends nothing for the exports of a dashboard without a dashboard ID', async () => {
    const user = userEvent.setup()
    const events = serve(ROWS_120)
    renderDashboard(dashboard(portlet('p1', 'ownExportProbe')))
    await screen.findByText('120 rows')

    await user.click(await screen.findByTitle(DOWNLOAD))
    await user.click(screen.getByRole('button', { name: EXPORT_FROM_CHART }))
    await settle()

    expect(downloads).toHaveLength(1)
    expect(events.requests).toEqual([])
  })

  it('sends nothing for an export from a standalone portlet', async () => {
    const user = userEvent.setup()
    const events = serve(ROWS_120)
    render(
      <CubeProvider apiOptions={{ apiUrl: API_URL }} queryClient={createTestQueryClient()} enableBatching={false} customCharts={charts}>
        <AnalyticsPortlet query={JSON.stringify({ measures: [COUNT] })} chartType="ownExportProbe" eagerLoad />
      </CubeProvider>
    )
    await screen.findByText('120 rows')

    await user.click(screen.getByRole('button', { name: EXPORT_FROM_CHART }))
    await settle()

    expect(events.requests).toEqual([])
  })
})
