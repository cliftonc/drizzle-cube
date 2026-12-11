import React from 'react'
import { render, fireEvent, cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import McpChartSwitcher from '../../../src/mcp-app/McpChartSwitcher'

const query = { measures: ['Docs.count'], dimensions: ['Docs.month'] }

describe('McpChartSwitcher', () => {
  afterEach(() => {
    cleanup()
  })

  it('renders the switcher parts with the dc-mcp-chart-switcher class names', () => {
    const { container } = render(
      <McpChartSwitcher selected="bar" query={query} rowCount={2} hasFlowData={false} onSelect={() => {}} />
    )
    const trigger = container.querySelector('.dc-mcp-chart-switcher-trigger') as HTMLButtonElement
    fireEvent.click(trigger)

    expect(container.firstElementChild?.className).toBe('dc-mcp-chart-switcher')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelectorAll('.dc-mcp-chart-switcher-menu')).toHaveLength(1)
    expect(
      Array.from(container.querySelectorAll('.dc-mcp-chart-switcher-option[data-selected="true"]')).map(option => option.textContent)
    ).toEqual([trigger.textContent])
  })
})
