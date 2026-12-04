/**
 * The Plain kind of the column formats editor.
 *
 * A chart that shows a column as written, unlike its `text` rendering, sets
 * `plainKind` on its option. The editor then lists Plain after Text, and a
 * Plain choice stays saved. A saved `text` entry keeps its meaning.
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
  ['Text', 'Plain', 'Number', 'Date', 'Badge', 'Progress', 'Link']
    .filter(name => screen.queryByRole('button', { name }) !== null)

describe('ColumnFormatsOption — Plain kind', () => {
  const withPlain: DisplayOptionConfig = { ...option, plainKind: true }

  it('lists no Plain kind unless the option sets plainKind', () => {
    const { header } = renderNameColumn(option)

    expect(within(header).getByText('Text')).toBeInTheDocument()
    expect(kindButtons()).toEqual(['Text', 'Number', 'Date', 'Badge', 'Progress', 'Link'])
  })

  it('lists Plain after Text and shows Text for a column without a format', () => {
    const { header } = renderNameColumn(withPlain)

    expect(within(header).getByText('Text')).toBeInTheDocument()
    expect(kindButtons()).toEqual(['Text', 'Plain', 'Number', 'Date', 'Badge', 'Progress', 'Link'])
  })

  it('saves a Plain choice', () => {
    const { onDisplayConfigChange } = renderNameColumn(withPlain)

    fireEvent.click(screen.getByRole('button', { name: 'Plain' }))

    expect(onDisplayConfigChange).toHaveBeenCalledWith({
      columnFormats: { 'Employees.name': { kind: 'plain' } }
    })
  })

  it('shows a saved Plain entry as Plain', () => {
    const { header } = renderNameColumn(withPlain, {
      columnFormats: { 'Employees.name': { kind: 'plain' } }
    })

    expect(within(header).getByText('Plain')).toBeInTheDocument()
  })

  it('removes the entry when Text is chosen with nothing else set', () => {
    const { onDisplayConfigChange } = renderNameColumn(withPlain, {
      columnFormats: { 'Employees.name': { kind: 'plain' } }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Text' }))

    expect(onDisplayConfigChange).toHaveBeenCalledWith({ columnFormats: undefined })
  })

  it('keeps a saved Text entry that has a header as Text', () => {
    const { header } = renderNameColumn(withPlain, {
      columnFormats: { 'Employees.name': { kind: 'text', label: 'Full name' } }
    })

    expect(within(header).getByText('Text')).toBeInTheDocument()
  })

  it('renders a Plain cell in the records table as a Text cell', () => {
    expect(renderCellValue(1234, { kind: 'plain' })).toEqual(renderCellValue(1234, { kind: 'text' }))
  })
})
