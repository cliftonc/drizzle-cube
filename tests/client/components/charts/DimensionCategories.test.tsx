import { cloneElement, type ReactElement } from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DataTable from '../../../../src/client/components/charts/DataTable.js'
import BarChart from '../../../../src/client/components/charts/BarChart.js'
import PieChart from '../../../../src/client/components/charts/PieChart.js'
import RecordsTable from '../../../../src/client/components/charts/RecordsTable.js'
import FilterConfigModal from '../../../../src/client/components/AnalysisBuilder/FilterConfigModal.js'
import AnalysisFilterItem from '../../../../src/client/components/AnalysisBuilder/AnalysisFilterItem.js'
import PortletFilterConfigModal from '../../../../src/client/components/PortletFilterConfigModal.js'
import DashboardFilterPanel from '../../../../src/client/components/DashboardFilterPanel.js'
import FilterChip from '../../../../src/client/components/DashboardFilters/FilterChip.js'
import { buildDrillQuery } from '../../../../src/client/utils/drillQueryBuilder.js'
import { CHART_COLORS } from '../../../../src/client/utils/chartConstants.js'
import { getDimensionCategories } from '../../../../src/client/utils/dimensionCategories.js'
import type { DimensionMeta } from '../../../../src/server/types/dimension-categories.js'
import type { ChartDataPointClickEvent } from '../../../../src/client/types/drill.js'
import type { SimpleFilter } from '../../../../src/client/types.js'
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
const equalityFilter = { member, operator: 'equals', values: [rawId] } satisfies SimpleFilter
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
          '': { label: 'Changes requested (missing ID)', color: '#6b7280' },
          'invalid\x00id': { label: 'Changes requested (invalid ID)' },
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
  { [member]: '', [measure]: 0 },
  { [member]: null, [measure]: 1 }
]

function withCategories(meta: DimensionMeta) {
  const cube = metadata.cubes[0]
  return { cubes: [{ ...cube, dimensions: [{ ...cube.dimensions[0], meta }, cube.dimensions[1]] }] }
}

describe('PREvents.eventType categories', () => {
  afterEach(() => vi.restoreAllMocks())

  it('reads one stable presentation from cube metadata or query annotations', () => {
    const current = { unmappedValueDisplay: { label: 'Other' } }
    const annotated = { categories: { old: { label: 'Old' } } }
    const annotations = { [member]: { type: 'string', meta: annotated } }
    expect(getDimensionCategories(withCategories(current), member, annotations)).toBe(current)
    expect(getDimensionCategories(null, member, annotations)).toBe(annotated)
    expect(getDimensionCategories(null, member, { [member]: { type: 'number', meta: current } })).toBeUndefined()
  })

  it('keeps exact entries, missing cells and separately drillable slices with the same default label and color', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...window.matchMedia('(prefers-reduced-motion: reduce)'), matches: true })
    const schema = withCategories({
      categories: {
        '*': { label: 'Star' },
        unmappedValueDisplay: { color: '#0369a1' },
        '': { label: 'Empty ID' }
      },
      unmappedValueDisplay: { label: 'Other', color: { paletteIndex: 1 } }
    })
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(schema)))
    const data = ['*', 'unmappedValueDisplay', 1200, 1800n, '', null].map(id => ({ [member]: id, [measure]: 1 }))
    const query = { dimensions: [member], measures: [measure] }
    const onClick = vi.fn()
    renderWithProviders(<>
      <DataTable data={data} queryObject={query} colorPalette={palette} />
      <PieChart data={data} queryObject={query} colorPalette={palette} chartConfig={{ xAxis: [member], yAxis: [measure] }}
        drillEnabled onDataPointClick={onClick} />
    </>)

    const star = await screen.findByRole('cell', { name: 'Star' })
    expect(star.querySelector('[aria-hidden]')).toBeNull()
    expect(screen.getByRole('cell', { name: 'unmappedValueDisplay' }).querySelector('[aria-hidden]'))
      .toHaveStyle({ backgroundColor: '#0369a1' })
    expect(screen.getByRole('cell', { name: 'Empty ID' }).querySelector('[aria-hidden]')).toBeNull()
    expect(screen.getByRole('cell', { name: '' })).toBeEmptyDOMElement()
    for (const name of ['Other (1200)', 'Other (1800)']) {
      const cell = screen.getByRole('cell', { name })
      expect(cell.querySelector('[aria-hidden]')).toHaveStyle({ backgroundColor: paletteColor })
    }

    const pie = screen.getByTestId('pie')
    const defaultLegend = await within(pie).findByText('Other (1800)')
    expect(within(pie).getByText('Other (1200)')).toBeInTheDocument()
    expect(within(pie).getByText('Unknown')).toBeInTheDocument()
    const slices = () => pie.querySelectorAll(`.recharts-pie-sector path[fill="${paletteColor}"]`)
    await user.hover(defaultLegend)
    await waitFor(() => {
      expect(slices()).toHaveLength(2)
      expect(slices()[0]).toHaveAttribute('fill-opacity', '0.3')
      expect(slices()[1]).toHaveAttribute('fill-opacity', '1')
    })
    await user.unhover(defaultLegend)
    await waitFor(() => expect(slices()[0]).toHaveAttribute('fill-opacity', '1'))
    await user.hover(slices()[1])
    await waitFor(() => expect(pie.querySelector('.recharts-tooltip-item-name')).toHaveTextContent('Other (1800)'))
    await user.click(slices()[0])
    await user.click(slices()[1])
    expect(onClick.mock.calls.map(([event]) => event.xValue)).toEqual([1200, 1800n])

    const targetDimension = 'PREvents.prNumber'
    const hierarchy = { name: 'events', title: 'Events', cubeName: 'PREvents', levels: [member, targetDimension] }
    const drillMeta = { cubes: [{ ...schema.cubes[0], hierarchies: [hierarchy] }] }
    for (const type of ['details', 'drillDown'] as const) {
      const option = { id: type, label: type, type, scope: 'portlet' as const, targetDimension, hierarchy: hierarchy.name }
      const filters = onClick.mock.calls.map(([event]) => buildDrillQuery(option, event, query, drillMeta).query.filters)
      expect(filters).toEqual([
        [{ member, operator: 'equals', values: [1200] }],
        [{ member, operator: 'equals', values: ['1800'] }]
      ])
    }
  })

  it.each([
    { colors: palette.colors, reserved: paletteColor },
    { colors: [], reserved: '#10b981' }
  ])('reserves $reserved when automatic bars exhaust the palette', async ({ colors, reserved }) => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...window.matchMedia('(prefers-reduced-motion: reduce)'), matches: true })
    const schema = withCategories({ categories: { [rawId]: { label, color: { paletteIndex: 1, fallback: '#10b981' } } } })
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(schema)))
    const { container } = renderWithProviders(<BarChart
      data={['future_a', 'future_b', rawId].map(id => ({ [member]: id, [measure]: 1 }))}
      queryObject={{ dimensions: [member], measures: [measure] }}
      colorPalette={{ ...palette, colors }} chartConfig={{ xAxis: [member], yAxis: [measure] }}
    />)
    await within(container).findByText(label)
    const fills = Array.from(container.querySelectorAll('.recharts-bar-rectangle path'), bar => bar.getAttribute('fill'))
    expect(fills).toEqual([palette.colors[0], expect.stringMatching(/^#[\da-f]{6}$/i), reserved])
    expect(new Set(fills).size).toBe(3)
  })

  it('displays and drills new statuses independently in a one-measure bar chart', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...window.matchMedia('(prefers-reduced-motion: reduce)'), matches: true })
    const schema = withCategories({
      categories: { [rawId]: { label: 'Known status', color } },
      unmappedValueDisplay: { label: 'Other', color: '#f59e0b' }
    })
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(schema)))
    const newStatuses = ['pending_review_external', 'pending_review_internal']
    const data = [
      { [member]: rawId, [measure]: 3 },
      { [member]: 'no_result', [measure]: null },
      ...newStatuses.map((value, index) => ({ [member]: value, [measure]: 4 + index })),
      { [member]: null, [measure]: 1 },
      { [member]: '', [measure]: 1 }
    ]
    const query = { dimensions: [member], measures: [measure] }
    const onClick = vi.fn<(event: ChartDataPointClickEvent) => void>()
    const { container } = renderWithProviders(<BarChart
      data={data} queryObject={query} colorPalette={palette}
      chartConfig={{ xAxis: [member], yAxis: [measure] }} drillEnabled onDataPointClick={onClick}
    />)

    expect(await within(container).findByText('Known status')).toBeInTheDocument()
    const tickTitles = [...container.querySelectorAll('.recharts-xAxis-tick-labels title')].map(tick => tick.textContent)
    expect(tickTitles).toEqual(newStatuses.map(status => `Other (${status})`))
    const bars = [...container.querySelectorAll('.recharts-bar-rectangle path')]
    expect(bars).toHaveLength(5)
    expect(bars.map(bar => bar.getAttribute('fill')))
      .toEqual([color, '#f59e0b', '#f59e0b', paletteColor, palette.colors[0]])

    for (const bar of bars.slice(1)) await user.click(bar)
    const clicks = onClick.mock.calls.map(([event]) => event)
    expect(clicks.map(event => event.xValue)).toEqual(newStatuses)
    const details = {
      id: 'details', label: 'Details', type: 'details', scope: 'portlet', targetDimension: 'PREvents.prNumber'
    } as const
    expect(clicks.map(event => buildDrillQuery(details, event, query, schema).query.filters)).toEqual(
      newStatuses.map(value => [{ member, operator: 'equals', values: [value] }])
    )
  })

  it.each([
    { name: 'uses the hex fallback without a palette', colorPalette: undefined, expectedColor: color },
    { name: 'uses the selected swatch', colorPalette: palette, expectedColor: paletteColor },
    {
      name: 'uses the hex fallback when the palette lacks the swatch',
      colorPalette: { ...palette, colors: [palette.colors[0]] },
      expectedColor: color
    }
  ])('$name in both renderers and drills by the raw ID', async ({ colorPalette, expectedColor }) => {
    const user = userEvent.setup()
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
    await user.click(slice)
    expect(onClick).toHaveBeenCalledOnce()
    const drill = buildDrillQuery(
      { id: 'details', label: 'Details', type: 'details', scope: 'portlet', targetDimension: 'PREvents.prNumber' },
      onClick.mock.calls[0][0],
      query,
      metadata
    )
    expect(drill.query.filters).toEqual([equalityFilter])
  })

  it.each([rawId, 200, 200n])('keeps pie hover for raw value %s when metadata arrives', async rawValue => {
    const user = userEvent.setup()
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...reducedMotion, matches: true })
    const dimension = metadata.cubes[0].dimensions[0]
    const sharedLabels = { ...dimension, meta: { categories: {
      [String(rawValue)]: { label, color }, reviewed: { label, color: '#0369a1' }
    } } }
    let sendMetadata = () => {}
    const pendingMetadata = new Promise<void>(resolve => { sendMetadata = resolve })
    server.use(http.get('*/cubejs-api/v1/meta', async () => {
      await pendingMetadata
      return HttpResponse.json({ cubes: [{ ...metadata.cubes[0], dimensions: [sharedLabels] }] })
    }))
    const props = {
      data: [{ [member]: rawValue, [measure]: 1250 }, { [member]: 'reviewed', [measure]: 750 }],
      chartConfig: { xAxis: [member], yAxis: [measure] },
      queryObject: { dimensions: [member], measures: [measure] }
    }
    const { rerender } = renderWithProviders(<PieChart {...props} />)

    try {
      await user.hover(await screen.findByText(String(rawValue)))
    } finally {
      sendMetadata()
    }
    expect(await screen.findAllByLabelText(`${label} legend icon`)).toHaveLength(2)
    const items = screen.getAllByRole('listitem')
    const pie = screen.getByTestId('pie')
    const findSlice = (fill: string) => pie.querySelector(`.recharts-pie-sector path[fill="${fill}"]`)

    await waitFor(() => {
      expect(findSlice(color)).toHaveAttribute('fill-opacity', '1')
      expect(findSlice('#0369a1')).toHaveAttribute('fill-opacity', '0.3')
    })
    await user.hover(items[1])
    await waitFor(() => {
      expect(findSlice(color)).toHaveAttribute('fill-opacity', '0.3')
      expect(findSlice('#0369a1')).toHaveAttribute('fill-opacity', '1')
    })

    // Leaving the legend can replace sector nodes while Recharts restores their styles.
    await user.unhover(items[1])
    const firstSlice = findSlice(color)
    if (!firstSlice) throw new Error('Expected the first pie slice')
    await user.hover(firstSlice)
    const tooltipValue = await within(pie).findByText('1,250')
    expect(tooltipValue.parentElement).toHaveTextContent(label)

    rerender(<PieChart {...props} displayConfig={{ showLegend: false }} />)
    expect(await within(pie).findByText(`${label} 63%`)).toBeInTheDocument()
  })

  it.each([
    { name: 'full', colors: ['#123456', '#abcdef', '#987654', paletteColor], automatic: ['#123456', '#abcdef', '#987654'] },
    { name: 'short', colors: ['#123456', CHART_COLORS[0]], automatic: ['#123456', CHART_COLORS[1], CHART_COLORS[2]] }
  ])('reserves explicit pie colors and labels empty values with a $name palette', async ({ colors, automatic }) => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...reducedMotion, matches: true })
    const dimension = { ...metadata.cubes[0].dimensions[0], meta: { categories: {
      [rawId]: { label, color: { paletteIndex: colors.length - 1 } }
    } } }
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json({
      cubes: [{ ...metadata.cubes[0], dimensions: [dimension] }]
    })))

    renderWithProviders(<PieChart
      data={[rawId, 'created', 'merged', ''].map(value => ({ [member]: value, [measure]: 1 }))}
      queryObject={{ dimensions: [member], measures: [measure] }}
      chartConfig={{ xAxis: [member], yAxis: [measure] }}
      colorPalette={{ ...palette, colors }}
    />)

    const pie = screen.getByTestId('pie')
    expect(await within(pie).findByText(label)).toBeInTheDocument()
    expect(within(pie).getByText('Unknown')).toBeInTheDocument()
    await waitFor(() => {
      const fills = Array.from(pie.querySelectorAll('.recharts-pie-sector path'), sector => sector.getAttribute('fill'))
      expect(fills).toEqual([colors.at(-1), ...automatic])
    })
  })

  it.each([null, 'not-a-color'])('keeps a pie usable with invalid swatch %s', async swatch => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...reducedMotion, matches: true })
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(metadata)))
    const colors = [...palette.colors]
    Reflect.set(colors, 0, swatch)
    renderWithProviders(<PieChart
      data={[rawId, 'unmapped'].map(value => ({ [member]: value, [measure]: 1 }))}
      queryObject={{ dimensions: [member], measures: [measure] }}
      chartConfig={{ xAxis: [member], yAxis: [measure] }}
      colorPalette={{ ...palette, colors }}
    />)

    const pie = screen.getByTestId('pie')
    expect(await within(pie).findByText(label)).toBeInTheDocument()
    await waitFor(() => {
      const fills = Array.from(pie.querySelectorAll('.recharts-pie-sector path'), sector => sector.getAttribute('fill'))
      expect(fills).toHaveLength(2)
      expect(fills[0]).toBe(paletteColor)
      expect(fills[1]).toMatch(/^#[\da-f]{6}$/i)
      expect(fills[1]).not.toBe(paletteColor)
    })
  })

  it('does not drill an unmapped empty pie slice using its display label', async () => {
    const user = userEvent.setup()
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...reducedMotion, matches: true })
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(withCategories({
      unmappedValueDisplay: { label: 'Other', color }
    }))))
    const onClick = vi.fn()
    renderWithProviders(<PieChart
      data={[{ [member]: '', [measure]: 1 }]}
      queryObject={{ dimensions: [member], measures: [measure] }}
      chartConfig={{ xAxis: [member], yAxis: [measure] }}
      drillEnabled
      onDataPointClick={onClick}
    />)

    const pie = screen.getByTestId('pie')
    expect(await within(pie).findByText('Unknown')).toBeInTheDocument()
    const sector = await waitFor(() => {
      const path = pie.querySelector('.recharts-pie-sector path')
      if (!path) throw new Error('Unmapped pie slice was not rendered')
      return path
    })
    await user.click(sector)
    expect(onClick).not.toHaveBeenCalled()
  })

  it.each([200, 200n])('matches category keys for a stored numeric value %s', async value => {
    const user = userEvent.setup()
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    vi.spyOn(window, 'matchMedia').mockReturnValue({ ...reducedMotion, matches: true })
    const dimension = { ...metadata.cubes[0].dimensions[0], meta: { categories: {
      '200': { label: 'OK', color }
    } } }
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json({
      cubes: [{ ...metadata.cubes[0], dimensions: [dimension] }]
    })))
    const query = { dimensions: [member], measures: [measure] }
    const data = [{ [member]: value, [measure]: 1 }]
    const onClick = vi.fn<(event: ChartDataPointClickEvent) => void>()
    renderWithProviders(<>
      <DataTable data={data} queryObject={query} />
      <PieChart
        data={data}
        queryObject={query}
        chartConfig={{ xAxis: [member], yAxis: [measure] }}
        drillEnabled
        onDataPointClick={onClick}
      />
    </>)

    expect(await screen.findByRole('cell', { name: 'OK' })).toBeInTheDocument()
    const pie = screen.getByTestId('pie')
    expect(await within(pie).findByText('OK')).toBeInTheDocument()
    const sector = await waitFor(() => {
      const path = pie.querySelector(`.recharts-pie-sector path[fill="${color}"]`)
      if (!path) throw new Error('Mapped numeric pie slice was not rendered')
      return path
    })
    await user.click(sector)
    expect(onClick).toHaveBeenCalledWith(expect.objectContaining({ xValue: value }))
  })

  it.each([
    { operator: 'equals', value: rawId, text: label },
    { operator: 'equals', value: 'future', text: 'Other (future)' },
    { operator: 'contains', value: 'future', text: 'future' }
  ] satisfies { operator: SimpleFilter['operator']; value: string; text: string }[])(
    'renders $operator $value consistently in standalone filter chips and previews', ({ operator, value, text }) => {
    const schema = withCategories({ categories: { [rawId]: { label } }, unmappedValueDisplay: { label: 'Other' } })
    const filter = { ...equalityFilter, operator, values: [value] }
    renderWithProviders(<>
      <FilterChip filter={{ id: 'events', label: 'Events', filter }} schema={schema} isEditMode={false} onChange={vi.fn()} />
      <AnalysisFilterItem filter={filter} schema={schema} onRemove={vi.fn()} onUpdate={vi.fn()} />
      <PortletFilterConfigModal
        isOpen
        onClose={vi.fn()}
        dashboardFilters={[{ id: 'pr-events', label: 'Review events', filter }]}
        currentMapping={[]}
        onSave={vi.fn()}
        portletTitle="PR Events"
        schema={schema}
      />
    </>)

    expect(screen.getByTitle(`Event Type ${operator} ${text}`)).toHaveTextContent(text)
    expect(screen.getByText(`${member} ${operator} ${text}`)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Events/ })).toHaveTextContent(text)
  })

  it('defaults records-table badges to the cube and keeps raw-value color overrides', async () => {
    const user = userEvent.setup()
    const schema = withCategories({
      ...metadata.cubes[0].dimensions[0].meta,
      unmappedValueDisplay: { color: { paletteIndex: 1, fallback: color } }
    })
    server.use(http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(schema)))
    const onClick = vi.fn<(event: ChartDataPointClickEvent) => void>()
    const props = {
      data: [...rows, { [member]: 1200, [measure]: 1 }],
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
    expect(screen.getByText('Changes requested (missing ID)')).toHaveStyle({ color: '#6b7280' })
    expect(screen.getByText('future_event')).toHaveStyle({ color: paletteColor })
    expect(screen.getByText('1200')).toHaveStyle({ color: paletteColor })
    await user.click(badge)
    expect(onClick).toHaveBeenCalledWith(expect.objectContaining({ xValue: rawId }))

    rerender(
      <RecordsTable
        {...props}
        displayConfig={{ columnFormats: { [member]: {
          kind: 'badge',
          badgeColors: [{ value: rawId, colorIndex: 4 }, { value: rawId, colorIndex: 0 }, { value: '1200', colorIndex: 0 }]
        } } }}
      />
    )
    expect(screen.getByText(label)).toHaveStyle({ color: palette.colors[0] })
    expect(screen.getByText('1200')).toHaveStyle({ color: palette.colors[0] })

    rerender(
      <RecordsTable
        {...props}
        colorPalette={undefined}
        displayConfig={{ columnFormats: { [member]: { kind: 'badge' } } }}
      />
    )
    expect(screen.getByText(label)).toHaveStyle({ color })
    expect(screen.getByText('future_event')).toHaveStyle({ color })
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

  it('preserves original whitespace in color-only picker options and standalone chips', async () => {
    const ids = ['A\u00a0\u00a0B', 'A B']
    const schema = withCategories({ unmappedValueDisplay: { color } })
    server.use(
      http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(schema)),
      http.get('*/cubejs-api/v1/load', () => HttpResponse.json({ data: ids.map(id => ({ [member]: id })) }))
    )
    const user = userEvent.setup()
    const onSave = vi.fn()
    renderWithProviders(<>
      <FilterChip filter={{ id: 'events', label: 'Events', filter: { ...equalityFilter, values: [ids[0]] } }}
        schema={schema} isEditMode={false} onChange={vi.fn()} />
      <FilterConfigModal filter={{ ...equalityFilter, values: [] }} schema={schema} onSave={onSave} onCancel={() => {}} />
    </>)
    expect(screen.getByRole('button', { name: /^Events/ }).textContent).toContain(ids[0])
    await user.click(screen.getByRole('button', { name: 'Select value...' }))
    const originalOption = await screen.findByText(ids[0], { selector: 'button', normalizer: text => text })
    expect(screen.getByRole('button', { name: 'A B [2]' })).toBeInTheDocument()
    await user.click(originalOption)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalledWith({ ...equalityFilter, values: [ids[0]] })
  })

  it('selects the stored number through the analysis picker when only a default is configured', async () => {
    const user = userEvent.setup()
    const schema = withCategories({ unmappedValueDisplay: { label: 'Other' } })
    const filters = [{ member, operator: 'isNotEmpty', values: [], compareAs: 'categoryKey' }]
    const queries: unknown[] = []
    server.use(
      http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(schema)),
      http.get('*/cubejs-api/v1/load', ({ request }) => {
        const query = JSON.parse(new URL(request.url).searchParams.get('query') ?? '{}')
        queries.push(query)
        return HttpResponse.json({ data: query.filters ? [{ [member]: 1200 }, { [member]: '1200' }] : [] })
      })
    )
    const onSave = vi.fn()
    renderWithProviders(<FilterConfigModal filter={{ member, operator: 'equals', values: [] }}
      schema={schema} onSave={onSave} onCancel={() => {}} />)

    await user.click(screen.getByRole('button', { name: 'Select value...' }))
    await user.type(screen.getByRole('textbox'), 'Other')
    await waitFor(() => expect(queries).toContainEqual(expect.objectContaining({ filters, limit: 25 })))
    expect(await screen.findByRole('button', { name: 'Other ("1200")' })).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Other (1200)' }))
    expect(screen.getByTitle('Other (1200)')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalledWith({ member, operator: 'equals', values: [1200] })
  })

  it.each(['inline', 'setup'] as const)('searches and saves stored IDs in the dashboard %s picker', async (picker) => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const legacyId = 'legacy_changes_requested'
    const otherId = 'another_event'
    const otherLabel = `${label} (${rawId})`
    const selectedLabel = `${otherLabel} [2]`
    const categoryIds = Array.from({ length: 450 }, (_, index) => `workflow-${String(index).padStart(32, '0')}`)
    const categories = {
      ...Object.fromEntries(categoryIds.map((id, index) => [id, { label: `${label} for workflow ${index}` }])),
      '': { label },
      'invalid\x00id': { label },
      [legacyId]: { label: 'Changes   requested ' },
      [rawId]: { label },
      [otherId]: { label: otherLabel },
      collision: { label: 'Other   (future_event)' },
      suffixCollision: { label: 'Other (future_event) [2]' }
    }
    const dashboardSchema = { cubes: [{ ...metadata.cubes[0], dimensions: [
      { ...metadata.cubes[0].dimensions[0], meta: { categories, unmappedValueDisplay: { label: 'Other' } } }
    ] }] }
    const initialFilter = { id: 'events', label: 'Event type', filter: { member, operator: 'equals' as const, values: [] } }
    const searchedQueries: unknown[] = []
    server.use(
      http.get('*/cubejs-api/v1/meta', () => HttpResponse.json(dashboardSchema)),
      http.get('*/cubejs-api/v1/load', () => HttpResponse.json({ data: [{ [member]: 'future_event' }] })),
      http.post('*/cubejs-api/v1/load', async ({ request }) => {
        searchedQueries.push(await request.json())
        return HttpResponse.json({ data: [{ [member]: legacyId }, { [member]: rawId }, { [member]: otherId }] })
      })
    )
    renderWithProviders(picker === 'inline'
      ? <FilterChip filter={initialFilter} schema={dashboardSchema} isEditMode={false} onChange={onChange} />
      : <DashboardFilterPanel dashboardFilters={[initialFilter]} schema={dashboardSchema} editable isEditMode
          dashboardConfig={{ portlets: [{
            id: 'events-table', title: 'Events', query: JSON.stringify({ dimensions: [member] }), w: 1, h: 1, x: 0, y: 0
          }] }} onDashboardFiltersChange={() => {}} onFilterDefinitionsChange={onChange} />)

    if (picker === 'inline') await user.click(screen.getByRole('button', { name: 'Event type' }))
    else await user.click(screen.getAllByRole('button', { name: 'Edit filter' })[0])
    await user.click(screen.getByRole('button', { name: 'Select value...' }))
    expect(await screen.findByRole('button', { name: 'Other (future_event) [3]' })).toBeInTheDocument()
    await user.type(screen.getByPlaceholderText(/search/i), label)
    await waitFor(() => expect(searchedQueries).toContainEqual({ query: expect.objectContaining({
      limit: 25,
      filters: [{ member, operator: 'isNotEmpty', values: [], compareAs: 'categoryKey' }, { or: [
        { ...labelSearch.or[0], compareAs: 'categoryKey' },
        { ...equalityFilter, values: [...categoryIds, legacyId, rawId, otherId], compareAs: 'categoryKey' }
      ] }]
    }) }))
    expect(await screen.findByRole('button', { name: otherLabel })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: `${label} (${legacyId})` })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: selectedLabel }))
    expect(screen.getByText(selectedLabel, { selector: 'span' })).toBeInTheDocument()
    const savedFilter = { ...initialFilter, filter: equalityFilter }
    if (picker === 'setup') {
      await user.click(screen.getByRole('button', { name: 'Done' }))
      expect(onChange).toHaveBeenCalledWith([expect.objectContaining(savedFilter)])
    } else {
      expect(onChange).toHaveBeenCalledWith(savedFilter)
    }
  })
})
