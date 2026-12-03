/**
 * The Default kind of the column formats editor.
 *
 * A chart that draws a `text` column differently from a column without a
 * format sets `defaultKind` on its option. The editor then lists Default
 * before Text, so that a Text choice stays saved.
 */
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import DisplayOptionControl from '../../../../src/client/components/AnalysisBuilder/DisplayOptionControl'
import { CubeMetaContext, type CubeMetaContextValue } from '../../../../src/client/providers/CubeMetaContext'
import type { DisplayOptionConfig } from '../../../../src/client/charts/chartConfigs'
import type { ChartDisplayConfig } from '../../../../src/client/types'
import { renderCellValue } from '../../../../src/client/utils/recordsTableUtils'

const meta: CubeMetaContextValue = {
  meta: null,
  labelMap: {},
  metaLoading: false,
  metaError: null,
  getFieldLabel: (field: string) => ({
    'Employees.name': 'Name'
  }[field] ?? field),
  refetchMeta: () => {}
}

const option: DisplayOptionConfig = {
  key: 'columnFormats',
  label: 'chart.recordsTable.option.columnFormats.label',
  type: 'columnFormats'
}

const chartConfig = { columns: ['Employees.name'] }

function renderNameColumn(columnFormatsOption: DisplayOptionConfig, displayConfig: ChartDisplayConfig = {}) {
  const onDisplayConfigChange = vi.fn()
  render(
    <CubeMetaContext.Provider value={meta}>
      <DisplayOptionControl
        option={columnFormatsOption}
        chartConfig={chartConfig}
        displayConfig={displayConfig}
        onDisplayConfigChange={onDisplayConfigChange}
      />
    </CubeMetaContext.Provider>
  )
  // The column header is the first button; it shows the header or the field title.
  const header = screen.getAllByRole('button')[0]
  fireEvent.click(header)
  return { onDisplayConfigChange, header }
}

const kindButtons = () =>
  ['Default', 'Text', 'Number', 'Date', 'Badge', 'Progress', 'Link']
    .filter(name => screen.queryByRole('button', { name }) !== null)

describe('ColumnFormatsOption — Default kind', () => {
  const withDefault: DisplayOptionConfig = { ...option, defaultKind: true }

  it('lists no Default kind unless the option sets defaultKind', () => {
    const { header } = renderNameColumn(option)

    expect(within(header).getByText('Text')).toBeInTheDocument()
    expect(kindButtons()).toEqual(['Text', 'Number', 'Date', 'Badge', 'Progress', 'Link'])
  })

  it('removes a plain Text entry unless the option sets defaultKind', () => {
    const { onDisplayConfigChange } = renderNameColumn(option, {
      columnFormats: { 'Employees.name': { kind: 'number' } }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Text' }))

    expect(onDisplayConfigChange).toHaveBeenCalledWith({ columnFormats: undefined })
  })

  it('lists Default first and shows it for a column without a format', () => {
    const { header } = renderNameColumn(withDefault)

    expect(within(header).getByText('Default')).toBeInTheDocument()
    expect(kindButtons()).toEqual(['Default', 'Text', 'Number', 'Date', 'Badge', 'Progress', 'Link'])
  })

  it('saves a plain Text choice', () => {
    const { onDisplayConfigChange } = renderNameColumn(withDefault)

    fireEvent.click(screen.getByRole('button', { name: 'Text' }))

    expect(onDisplayConfigChange).toHaveBeenCalledWith({
      columnFormats: { 'Employees.name': { kind: 'text' } }
    })
  })

  it('shows a saved Text entry as Text', () => {
    const { header } = renderNameColumn(withDefault, {
      columnFormats: { 'Employees.name': { kind: 'text' } }
    })

    expect(within(header).getByText('Text')).toBeInTheDocument()
  })

  it('removes the entry when Default is chosen with nothing else set', () => {
    const { onDisplayConfigChange } = renderNameColumn(withDefault, {
      columnFormats: { 'Employees.name': { kind: 'text' } }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Default' }))

    expect(onDisplayConfigChange).toHaveBeenCalledWith({ columnFormats: undefined })
  })

  it('keeps a Default entry that has a header', () => {
    const { onDisplayConfigChange } = renderNameColumn(withDefault, {
      columnFormats: { 'Employees.name': { kind: 'text', label: 'Full name' } }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Default' }))

    expect(onDisplayConfigChange).toHaveBeenCalledWith({
      columnFormats: { 'Employees.name': { kind: 'default', label: 'Full name' } }
    })
  })

  it('renders a Default cell in the records table as text', () => {
    expect(renderCellValue(1234, { kind: 'default' })).toEqual(renderCellValue(1234, undefined))
  })
})
