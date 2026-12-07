/**
 * The `editor` of a display option.
 *
 * A chart can render its own component in place of the standard control of a
 * display option, and render the standard control inside it with
 * `renderInput`, for example to show a URL field for one choice of a select.
 */
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import DisplayOptionControl from '../../../../src/client/components/AnalysisBuilder/DisplayOptionControl'
import type { DisplayOptionConfig, DisplayOptionEditorProps } from '../../../../src/client/charts/chartConfigs'
import type { ChartAxisConfig, ChartDisplayConfig } from '../../../../src/client/types'

const hideHeaderOption: DisplayOptionConfig = {
  key: 'hideHeader',
  label: 'Hide header',
  type: 'boolean'
}

const chartConfig: ChartAxisConfig = { xAxis: ['Employees.name'] }
const displayConfig: ChartDisplayConfig = { showLegend: true }

function renderOption(option: DisplayOptionConfig) {
  const onDisplayConfigChange = vi.fn()
  render(
    <DisplayOptionControl
      option={option}
      chartConfig={chartConfig}
      displayConfig={displayConfig}
      onDisplayConfigChange={onDisplayConfigChange}
    />
  )
  return onDisplayConfigChange
}

describe('DisplayOptionControl — editor', () => {
  it('renders the editor in place of the standard control and passes it the chart state', () => {
    const editor = vi.fn((props: DisplayOptionEditorProps) => (
      <span>{`custom editor for ${props.chartConfig?.xAxis}`}</span>
    ))

    renderOption({ ...hideHeaderOption, editor })

    expect(screen.getByText('custom editor for Employees.name')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(editor).toHaveBeenCalledExactlyOnceWith(
      {
        chartConfig,
        displayConfig,
        onDisplayConfigChange: expect.any(Function),
        renderInput: expect.any(Function)
      },
      undefined
    )
  })

  it('lets the editor change several display options in one update', () => {
    const onDisplayConfigChange = renderOption({
      ...hideHeaderOption,
      editor: ({ displayConfig: current, onDisplayConfigChange: change }) => (
        <button type="button" onClick={() => change({ ...current, hideHeader: true, showLegend: false })}>
          Apply
        </button>
      )
    })

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

    expect(onDisplayConfigChange).toHaveBeenCalledExactlyOnceWith({ hideHeader: true, showLegend: false })
  })

  it('sends a change in the standard control from renderInput to the handler of the editor', () => {
    const onInputChange = vi.fn()
    const onDisplayConfigChange = renderOption({
      ...hideHeaderOption,
      editor: ({ renderInput }) => <div>{renderInput(onInputChange)}</div>
    })

    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide header' }))

    expect(onInputChange).toHaveBeenCalledExactlyOnceWith({ showLegend: true, hideHeader: true })
    expect(onDisplayConfigChange).not.toHaveBeenCalled()
  })

  it('sends a change in the standard control to onDisplayConfigChange when the option has no editor', () => {
    const onDisplayConfigChange = renderOption(hideHeaderOption)

    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide header' }))

    expect(onDisplayConfigChange).toHaveBeenCalledExactlyOnceWith({ showLegend: true, hideHeader: true })
  })
})
