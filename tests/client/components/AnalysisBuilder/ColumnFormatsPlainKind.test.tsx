/**
 * The Plain kind of the column formats editor.
 *
 * A chart that shows a column as written, unlike its `text` rendering, sets
 * `plainKind` on its option. The editor then lists Plain after Text, and a
 * Plain choice stays saved. A saved `text` entry keeps its meaning.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import DisplayOptionControl from '../../../../src/client/components/AnalysisBuilder/DisplayOptionControl'
import { CubeMetaContext, type CubeMetaContextValue } from '../../../../src/client/providers/CubeMetaContext'
import type { DisplayOptionConfig } from '../../../../src/client/charts/chartConfigs'
import type { ChartDisplayConfig } from '../../../../src/client/types'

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

async function renderNameColumn(columnFormatsOption: DisplayOptionConfig, displayConfig: ChartDisplayConfig = {}) {
  const user = userEvent.setup()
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
  await user.click(header)
  return { user, onDisplayConfigChange, header }
}

// The buttons after the column header, in the order the editor shows them.
const kindButtons = () =>
  screen.getAllByRole('button').slice(1).map(button => button.textContent)

describe('ColumnFormatsOption — Plain kind', () => {
  const withPlain: DisplayOptionConfig = { ...option, plainKind: true }

  it('lists no Plain kind unless the option sets plainKind', async () => {
    const { header } = await renderNameColumn(option)

    expect(within(header).getByText('Text')).toBeInTheDocument()
    expect(kindButtons()).toEqual(['Text', 'Number', 'Date', 'Badge', 'Progress', 'Link'])
  })

  it('lists Plain after Text and shows Text for a column without a format', async () => {
    const { header } = await renderNameColumn(withPlain)

    expect(within(header).getByText('Text')).toBeInTheDocument()
    expect(kindButtons()).toEqual(['Text', 'Plain', 'Number', 'Date', 'Badge', 'Progress', 'Link'])
  })

  it('saves a Plain choice', async () => {
    const { user, onDisplayConfigChange } = await renderNameColumn(withPlain)

    await user.click(screen.getByRole('button', { name: 'Plain' }))

    expect(onDisplayConfigChange).toHaveBeenCalledWith({
      columnFormats: { 'Employees.name': { kind: 'plain' } }
    })
  })

  it('shows a saved Plain entry as Plain', async () => {
    const { header } = await renderNameColumn(withPlain, {
      columnFormats: { 'Employees.name': { kind: 'plain' } }
    })

    expect(within(header).getByText('Plain')).toBeInTheDocument()
  })

  it('removes the entry when Text is chosen with nothing else set', async () => {
    const { user, onDisplayConfigChange } = await renderNameColumn(withPlain, {
      columnFormats: { 'Employees.name': { kind: 'plain' } }
    })

    await user.click(screen.getByRole('button', { name: 'Text' }))

    expect(onDisplayConfigChange).toHaveBeenCalledWith({ columnFormats: undefined })
  })

  it('keeps a saved Text entry that has a header as Text', async () => {
    const { header } = await renderNameColumn(withPlain, {
      columnFormats: { 'Employees.name': { kind: 'text', label: 'Full name' } }
    })

    expect(within(header).getByText('Text')).toBeInTheDocument()
  })
})
