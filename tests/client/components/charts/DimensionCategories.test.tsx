import { cloneElement, type ReactElement } from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DataTable from '../../../../src/client/components/charts/DataTable.js'
import PieChart from '../../../../src/client/components/charts/PieChart.js'
import RecordsTable from '../../../../src/client/components/charts/RecordsTable.js'
import FilterConfigModal from '../../../../src/client/components/AnalysisBuilder/FilterConfigModal.js'
import { buildDrillQuery } from '../../../../src/client/utils/drillQueryBuilder.js'
import type { ChartDataPointClickEvent } from '../../../../src/client/types/drill.js'
import { server } from '../../../client-setup/msw-server.js'
import { renderWithProviders } from '../../../client-setup/test-utils.js'

// Give Recharts fixed geometry in jsdom.
vi.mock('../../../../src/client/components/charts/ChartContainer.js', () => ({
  default: ({ children }: { children: ReactElement<{ width?: number; height?: number }> }) =>
    <div data-testid="pie">{cloneElement(children, { width: 800, height: 400 })}</div>
}))

const member = 'PREvents.eventType'
const measure = 'PREvents.count'
const rawId = 'changes_requested'
const label = 'Changes requested'
const color = '#b45309'
const paletteColor = '#ef4444'
const palette = { name: 'sample', label: 'Sample', colors: ['#3b82f6', paletteColor], gradient: [] }
const equalityFilter = { member, operator: 'equals', values: [rawId] }
const labelSearch = { or: [
  { member, operator: 'contains', values: [label] },
  equalityFilter
] }
const metadata = {
  cubes: [{
    name: 'PREvents',
    title: 'PR Events',
    description: 'Pull request lifecycle events',
    measures: [{ name: measure, title: 'Event Count', shortTitle: 'Count', type: 'count' }],
    dimensions: [
      {
        name: member,
        title: 'Event Type',
        shortTitle: 'Event Type',
        type: 'string',
        meta: { categories: {
          [rawId]: { label, color: { paletteIndex: 1, fallback: color } },
          reviewed: { label: 'Reviewed', color: '#0369a1' },
          Unknown: { label: 'Unclassified' }
        } }
      },
      { name: 'PREvents.prNumber', title: 'PR Number', shortTitle: 'PR', type: 'number' }
    ],
    segments: []
  }]
}
const rows = [
  { [member]: rawId, [measure]: 2 },
  { [member]: 'future_event', [measure]: 1 },
  { [member]: 'reviewed', [measure]: 1 },
  { [member]: 'Unknown', [measure]: 1 },
  { [member]: null, [measure]: 1 }
]

describe('PREvents.eventType categories', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each([
    { name: 'uses the hex fallback without a palette', colorPalette: undefined, expectedColor: color },
    { name: 'uses the selected swatch', colorPalette: palette, expectedColor: paletteColor },
    {
      name: 'uses the hex fallback when the palette lacks the swatch',
      colorPalette: { ...palette, colors: [palette.colors[0]] },
      expectedColor: color
    }
  ])('$name in both renderers and drills by the raw ID', async ({ colorPalette, expectedColor }) => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...reducedMotion, matches: true })
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(metadata)))
    const onClick = vi.fn<(event: ChartDataPointClickEvent) => void>()
    const query = { dimensions: [member], measures: [measure] }
    renderWithProviders(
      <>
        <DataTable data={rows} queryObject={query} colorPalette={colorPalette} />
        <PieChart
          data={rows}
          queryObject={query}
          chartConfig={{ xAxis: [member], yAxis: [measure] }}
          colorPalette={colorPalette}
          drillEnabled
          onDataPointClick={onClick}
        />
      </>
    )

    const cell = await screen.findByRole('cell', { name: label })
    expect(cell.querySelector('[aria-hidden]')).toHaveStyle({ backgroundColor: expectedColor })
    expect(screen.getByRole('cell', { name: 'Reviewed' }).querySelector('[aria-hidden]'))
      .toHaveStyle({ backgroundColor: '#0369a1' })
    expect(screen.getByRole('cell', { name: 'future_event' })).toBeInTheDocument()
    const pie = screen.getByTestId('pie')
    expect(await within(pie).findByText(label)).toBeInTheDocument()
    expect(within(pie).getByText('future_event')).toBeInTheDocument()
    expect(within(pie).getByText('Unclassified')).toBeInTheDocument()
    expect(within(pie).getByText('Unknown')).toBeInTheDocument()
    const slice = await waitFor(() => {
      const sector = pie.querySelector(`.recharts-pie-sector path[fill="${expectedColor}"]`)
      if (!sector) throw new Error('Mapped pie slice was not rendered')
      return sector
    })
    fireEvent.click(slice)
    expect(onClick).toHaveBeenCalledOnce()
    const drill = buildDrillQuery(
      { id: 'details', label: 'Details', type: 'details', scope: 'portlet', targetDimension: 'PREvents.prNumber' },
      onClick.mock.calls[0][0],
      query,
      metadata
    )
    expect(drill.query.filters).toEqual([equalityFilter])
  })

  it('defaults records-table badges to the cube and keeps raw-value color overrides', async () => {
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(metadata)))
    const onClick = vi.fn<(event: ChartDataPointClickEvent) => void>()
    const props = {
      data: rows,
      chartConfig: { columns: [member] },
      colorPalette: palette,
      drillEnabled: true,
      onDataPointClick: onClick
    }
    const { rerender } = renderWithProviders(
      <RecordsTable {...props} displayConfig={{ columnFormats: { [member]: { kind: 'badge' } } }} />
    )

    const badge = await screen.findByText(label)
    expect(badge).toHaveStyle({ color: paletteColor })
    expect(screen.getByText('Reviewed')).toHaveStyle({ color: '#0369a1' })
    expect(screen.getByText('future_event')).toBeInTheDocument()
    fireEvent.click(badge)
    expect(onClick).toHaveBeenCalledWith(expect.objectContaining({ xValue: rawId }))

    rerender(
      <RecordsTable
        {...props}
        displayConfig={{ columnFormats: { [member]: {
          kind: 'badge',
          badgeColors: [{ value: rawId, colorIndex: 4 }, { value: rawId, colorIndex: 0 }]
        } } }}
      />
    )
    expect(screen.getByText(label)).toHaveStyle({ color: palette.colors[0] })

    rerender(
      <RecordsTable
        {...props}
        colorPalette={undefined}
        displayConfig={{ columnFormats: { [member]: { kind: 'badge' } } }}
      />
    )
    expect(screen.getByText(label)).toHaveStyle({ color })
  })

  it('searches by display label and saves an equality filter on the raw ID', async () => {
    const queries: unknown[] = []
    server.use(
      http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(metadata)),
      http.get('*/cubejs-api/v1/load', ({ request }) => {
        const params = new URL(request.url).searchParams
        const query = JSON.parse(params.get('query') ?? '{}')
        queries.push(query)
        const searched = JSON.stringify(query.filters) === JSON.stringify([labelSearch])
        return HttpResponse.json({ data: searched ? rows.filter(row => row[member] === rawId) : rows })
      })
    )
    const user = userEvent.setup()
    const onSave = vi.fn()
    renderWithProviders(
      <FilterConfigModal
        filter={{ member, operator: 'equals', values: [] }}
        schema={metadata}
        onSave={onSave}
        onCancel={() => {}}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Select value...' }))
    expect(await screen.findByRole('button', { name: 'future_event' })).toBeInTheDocument()
    await user.type(screen.getByRole('textbox'), label)
    await waitFor(() => expect(queries).toContainEqual(expect.objectContaining({
      filters: [labelSearch]
    })))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'future_event' })).not.toBeInTheDocument())
    await user.click(await screen.findByRole('button', { name: label }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalledWith(equalityFilter)
  })
})
