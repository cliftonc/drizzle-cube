import type { ReactElement, ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { http, HttpResponse } from 'msw'
import CompactFilterBar from '../../../../src/client/components/DashboardFilters/CompactFilterBar'
import { FILTER_CHANGE_SETTLE_MS } from '../../../../src/client/components/DashboardFilters/useCompactFilterBar'
import AnalyticsDashboard from '../../../../src/client/components/AnalyticsDashboard'
import { CubeProvider } from '../../../../src/client/providers/CubeProvider'
import { DashboardUsageProvider } from '../../../../src/client/usage-events/DashboardUsageContext'
import { useDashboardVisit } from '../../../../src/client/usage-events/useDashboardVisit'
import { USAGE_EVENT_ATTRIBUTE as A, USAGE_EVENT_LIMITS } from '../../../../src/shared/usage-events/catalog'
import { createTestQueryClient, server } from '../../../client-setup/test-utils'
import { createUsageEventsHandler, mockUsageEventsMeta } from '../../../client-setup/msw-handlers'
import type { DashboardFilter, CubeMeta, SimpleFilter, PortletConfig, DashboardFilterMapping } from '../../../../src/client/types'

// Mock the child components to simplify testing
vi.mock('../../../../src/client/components/DashboardFilters/DatePresetChips', () => ({
  default: function MockDatePresetChips({
    activePreset,
    onPresetSelect
  }: {
    activePreset: string | null
    onPresetSelect: (preset: string) => void
  }) {
    // activePreset is the preset ID ('7d', '30d') from detectPresetFromDateRange
    // onPresetSelect receives the preset value ('last 7 days') to update the filter
    return (
      <div data-testid="date-preset-chips">
        <button data-testid="preset-7d" data-active={activePreset === '7d'} onClick={() => onPresetSelect('last 7 days')}>
          7D
        </button>
        <button data-testid="preset-30d" data-active={activePreset === '30d'} onClick={() => onPresetSelect('last 30 days')}>
          30D
        </button>
      </div>
    )
  }
}))

vi.mock('../../../../src/client/components/DashboardFilters/CustomDateDropdown', () => ({
  default: function MockCustomDateDropdown({
    isOpen,
    onClose,
    onDateRangeChange
  }: {
    isOpen: boolean
    onClose: () => void
    onDateRangeChange: (range: string | string[]) => void
  }) {
    if (!isOpen) return null
    return (
      <div data-testid="custom-date-dropdown">
        <button onClick={() => onDateRangeChange(['2024-01-01', '2024-01-31'])}>
          Apply Custom Range
        </button>
        <button onClick={onClose}>Close</button>
      </div>
    )
  }
}))

vi.mock('../../../../src/client/components/DashboardFilters/XTDDropdown', () => ({
  default: function MockXTDDropdown({
    isOpen,
    onClose,
    onSelect
  }: {
    isOpen: boolean
    onClose: () => void
    onSelect: (xtd: string) => void
  }) {
    if (!isOpen) return null
    return (
      <div data-testid="xtd-dropdown">
        <button onClick={() => onSelect('MTD')}>MTD</button>
        <button onClick={() => onSelect('YTD')}>YTD</button>
        <button onClick={onClose}>Close</button>
      </div>
    )
  }
}))

vi.mock('../../../../src/client/components/DashboardFilters/FilterChip', () => ({
  default: function MockFilterChip({
    filter,
    isEditMode,
    onChange,
    onEdit,
    onRemove
  }: {
    filter: DashboardFilter
    schema: CubeMeta | null
    isEditMode: boolean
    onChange: (filter: DashboardFilter) => void
    onEdit: () => void
    onRemove: () => void
  }) {
    // In view mode the viewer changes a filter's values in its popover
    const setValues = (values: string[]) => {
      if ('member' in filter.filter) onChange({ ...filter, filter: { ...filter.filter, values } })
    }
    return (
      <div data-testid={`filter-chip-${filter.id}`}>
        <span>{filter.label}</span>
        {isEditMode ? (
          <>
            <button data-testid={`edit-${filter.id}`} onClick={onEdit}>Edit</button>
            <button data-testid={`remove-${filter.id}`} onClick={onRemove}>Remove</button>
          </>
        ) : (
          <>
            <button data-testid={`pick-two-${filter.id}`} onClick={() => setValues(['North', 'South'])}>Pick two values</button>
            <button data-testid={`clear-${filter.id}`} onClick={() => setValues([])}>Clear values</button>
            <button data-testid={`type-${filter.id}`} onClick={() => { setValues(['N']); setValues(['No']); setValues(['Nor']) }}>
              Type a value
            </button>
          </>
        )}
      </div>
    )
  }
}))

// Pick the layout CompactFilterBar mounts: matchMedia('(min-width: 48rem)').matches
const originalMatchMedia = window.matchMedia
function mockViewport(isDesktop: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: isDesktop, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn()
  }))
}

// Evaluate `(min-width: <n>px|rem)` like a browser: a media query resolves rem
// from the browser default font size, not from the root element's font size.
function mockBrowser(width: number, defaultFontSize: number) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => {
    const minWidth = /\(min-width:\s*([\d.]+)(px|rem)\)/.exec(query)
    const pixels = minWidth ? Number(minWidth[1]) * (minWidth[2] === 'rem' ? defaultFontSize : 1) : 0
    return {
      matches: width >= pixels, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn()
    }
  })
}

// The dc:md: classes use 48rem: the desktop layout has `dc:hidden dc:md:flex`,
// the mobile layout has `dc:md:hidden`.
function mountedLayout(container: HTMLElement): 'desktop' | 'mobile' | 'none' {
  if (container.querySelector('[class~="dc:md:flex"][class~="dc:hidden"]')) return 'desktop'
  if (container.querySelector('[class~="dc:md:hidden"]')) return 'mobile'
  return 'none'
}

describe('CompactFilterBar', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia
  })

  const createUniversalTimeFilter = (dateRange: string | string[]): DashboardFilter => ({
    id: 'universal-time',
    label: 'Date Range',
    isUniversalTime: true,
    filter: {
      member: '__universal_time__',
      operator: 'inDateRange',
      values: Array.isArray(dateRange) ? dateRange : [dateRange],
      dateRange
    } as SimpleFilter & { dateRange: string | string[] }
  })

  const createRegularFilter = (id: string, label: string): DashboardFilter => ({
    id,
    label,
    isUniversalTime: false,
    filter: {
      member: `Users.${id}`,
      operator: 'equals',
      values: ['value1']
    }
  })

  const createDefaultProps = () => ({
    dashboardFilters: [] as DashboardFilter[],
    schema: null as CubeMeta | null,
    isEditMode: false,
    onDashboardFiltersChange: vi.fn(),
    onAddFilter: vi.fn(),
    onEditFilter: vi.fn(),
    onRemoveFilter: vi.fn()
  })

  describe('visibility', () => {
    it('should not render anything when no filters and not in edit mode', () => {
      const props = createDefaultProps()
      props.dashboardFilters = []
      props.isEditMode = false

      const { container } = render(<CompactFilterBar {...props} />)

      expect(container.firstChild).toBeNull()
    })

    it('should render when in edit mode even without filters', () => {
      const props = createDefaultProps()
      props.dashboardFilters = []
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Should show the filter bar with date presets (component has both mobile and desktop layouts)
      const presetChips = screen.getAllByTestId('date-preset-chips')
      expect(presetChips.length).toBeGreaterThan(0)
    })

    it('should render when filters exist even in view mode', () => {
      const props = createDefaultProps()
      props.dashboardFilters = [createUniversalTimeFilter('last 7 days')]
      props.isEditMode = false

      render(<CompactFilterBar {...props} />)

      const presetChips = screen.getAllByTestId('date-preset-chips')
      expect(presetChips.length).toBeGreaterThan(0)
    })
  })

  describe('date preset chips', () => {
    it('should render date preset chips', () => {
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      const presetChips = screen.getAllByTestId('date-preset-chips')
      expect(presetChips.length).toBeGreaterThan(0)
    })

    it('should highlight active preset when universal time filter matches', () => {
      const props = createDefaultProps()
      // Use lowercase value that matches the preset - detectPresetFromDateRange normalizes to lowercase
      props.dashboardFilters = [createUniversalTimeFilter('last 7 days')]

      render(<CompactFilterBar {...props} />)

      // Find first preset-7d button (from desktop layout)
      // The component detects '7d' as preset ID via detectPresetFromDateRange
      const preset7dButtons = screen.getAllByTestId('preset-7d')
      expect(preset7dButtons[0]).toHaveAttribute('data-active', 'true')
    })

    it('should call onDashboardFiltersChange when preset selected', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Click first preset button
      const preset30dButtons = screen.getAllByTestId('preset-30d')
      await user.click(preset30dButtons[0])

      expect(props.onDashboardFiltersChange).toHaveBeenCalled()
      const newFilters = props.onDashboardFiltersChange.mock.calls[0][0]
      expect(newFilters).toHaveLength(1)
      expect(newFilters[0].isUniversalTime).toBe(true)
    })

    it('should update existing universal time filter when preset selected', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.dashboardFilters = [createUniversalTimeFilter('last 7 days')]

      render(<CompactFilterBar {...props} />)

      const preset30dButtons = screen.getAllByTestId('preset-30d')
      await user.click(preset30dButtons[0])

      expect(props.onDashboardFiltersChange).toHaveBeenCalled()
      const newFilters = props.onDashboardFiltersChange.mock.calls[0][0]
      // Should update, not add
      expect(newFilters).toHaveLength(1)
    })
  })

  describe('binding to a plain inDateRange filter (#1285)', () => {
    const createPlainDateFilter = (dateRange: string): DashboardFilter => ({
      id: 'plain-date',
      label: 'Created',
      filter: {
        member: 'Sessions.createdAt',
        operator: 'inDateRange',
        values: [],
        dateRange
      }
    })

    it('reflects the plain filter range in the date control', () => {
      const props = createDefaultProps()
      props.dashboardFilters = [createPlainDateFilter('last 7 days')]

      render(<CompactFilterBar {...props} />)

      expect(screen.getAllByTestId('preset-7d')[0]).toHaveAttribute('data-active', 'true')
      // Keeps its own chip too, which names the field it filters
      expect(screen.getAllByTestId('filter-chip-plain-date').length).toBeGreaterThan(0)
    })

    it('updates the plain filter instead of creating a universal time filter', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.dashboardFilters = [createPlainDateFilter('last 7 days'), createRegularFilter('status', 'Status')]

      render(<CompactFilterBar {...props} />)
      await user.click(screen.getAllByTestId('preset-30d')[0])

      const newFilters: DashboardFilter[] = props.onDashboardFiltersChange.mock.calls[0][0]
      expect(newFilters).toHaveLength(2)
      expect(newFilters.some(f => f.isUniversalTime)).toBe(false)
      expect(newFilters[0]).toEqual({
        id: 'plain-date',
        label: 'Created',
        filter: { member: 'Sessions.createdAt', operator: 'inDateRange', values: [], dateRange: 'last 30 days' }
      })
    })

    it('prefers the universal time filter when both kinds exist', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.dashboardFilters = [createPlainDateFilter('last 7 days'), createUniversalTimeFilter('last 7 days')]

      render(<CompactFilterBar {...props} />)
      await user.click(screen.getAllByTestId('preset-30d')[0])

      const newFilters: DashboardFilter[] = props.onDashboardFiltersChange.mock.calls[0][0]
      expect((newFilters[0].filter as SimpleFilter).dateRange).toBe('last 7 days')
      expect((newFilters[1].filter as SimpleFilter).dateRange).toBe('last 30 days')
    })
  })

  describe('custom date button', () => {
    it('should show Custom button', () => {
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Should have a Custom button (both desktop and mobile)
      const customButtons = screen.getAllByText('Custom')
      expect(customButtons.length).toBeGreaterThan(0)
    })

    it('should open custom date dropdown when clicked', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Click the first Custom button
      const customButtons = screen.getAllByText('Custom')
      await user.click(customButtons[0])

      // Component may render dropdown in multiple places
      const dropdowns = screen.getAllByTestId('custom-date-dropdown')
      expect(dropdowns.length).toBeGreaterThan(0)
    })

    it('should apply custom date range when selected', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Open custom dropdown
      const customButtons = screen.getAllByText('Custom')
      await user.click(customButtons[0])

      // Apply a custom range (use first apply button)
      const applyButtons = screen.getAllByText('Apply Custom Range')
      await user.click(applyButtons[0])

      expect(props.onDashboardFiltersChange).toHaveBeenCalled()
      const newFilters = props.onDashboardFiltersChange.mock.calls[0][0]
      expect(newFilters[0].filter).toMatchObject({ values: [], dateRange: ['2024-01-01', '2024-01-31'] })
    })

    it('should close custom dropdown when close button clicked', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Open and close dropdown
      const customButtons = screen.getAllByText('Custom')
      await user.click(customButtons[0])

      const dropdowns = screen.getAllByTestId('custom-date-dropdown')
      expect(dropdowns.length).toBeGreaterThan(0)

      const closeButtons = screen.getAllByText('Close')
      await user.click(closeButtons[0])

      // After closing, should have no dropdowns visible (or fewer)
      expect(screen.queryByTestId('custom-date-dropdown')).not.toBeInTheDocument()
    })
  })

  describe('XTD button', () => {
    it('should show XTD button', () => {
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Should have XTD buttons (both desktop and mobile)
      const xtdButtons = screen.getAllByText('XTD')
      expect(xtdButtons.length).toBeGreaterThan(0)
    })

    it('should open XTD dropdown when clicked', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      const xtdButtons = screen.getAllByText('XTD')
      await user.click(xtdButtons[0])

      const dropdowns = screen.getAllByTestId('xtd-dropdown')
      expect(dropdowns.length).toBeGreaterThan(0)
    })

    it('should apply XTD option when selected', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      const xtdButtons = screen.getAllByText('XTD')
      await user.click(xtdButtons[0])

      const ytdButtons = screen.getAllByText('YTD')
      await user.click(ytdButtons[0])

      expect(props.onDashboardFiltersChange).toHaveBeenCalled()
      const newFilters = props.onDashboardFiltersChange.mock.calls[0][0]
      expect(newFilters[0].filter).toMatchObject({ values: [], dateRange: 'YTD' })
    })

    it('should close XTD dropdown when close button clicked', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      const xtdButtons = screen.getAllByText('XTD')
      await user.click(xtdButtons[0])

      const dropdowns = screen.getAllByTestId('xtd-dropdown')
      expect(dropdowns.length).toBeGreaterThan(0)

      const closeButtons = screen.getAllByText('Close')
      await user.click(closeButtons[0])

      expect(screen.queryByTestId('xtd-dropdown')).not.toBeInTheDocument()
    })

    it('should close custom dropdown when XTD dropdown opens', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Open custom dropdown first
      const customButtons = screen.getAllByText('Custom')
      await user.click(customButtons[0])
      const customDropdowns = screen.getAllByTestId('custom-date-dropdown')
      expect(customDropdowns.length).toBeGreaterThan(0)

      // Open XTD dropdown
      const xtdButtons = screen.getAllByText('XTD')
      await user.click(xtdButtons[0])

      // Custom should be closed, XTD should be open
      expect(screen.queryByTestId('custom-date-dropdown')).not.toBeInTheDocument()
      const xtdDropdowns = screen.getAllByTestId('xtd-dropdown')
      expect(xtdDropdowns.length).toBeGreaterThan(0)
    })
  })

  describe('non-date filter chips', () => {
    it('should render filter chips for non-date filters', () => {
      const props = createDefaultProps()
      props.dashboardFilters = [
        createRegularFilter('status', 'Status'),
        createRegularFilter('region', 'Region')
      ]

      render(<CompactFilterBar {...props} />)

      // Component has mobile and desktop layouts, so chips appear twice
      const statusChips = screen.getAllByTestId('filter-chip-status')
      const regionChips = screen.getAllByTestId('filter-chip-region')
      expect(statusChips.length).toBeGreaterThan(0)
      expect(regionChips.length).toBeGreaterThan(0)
    })

    it('should call onEditFilter when filter chip edit clicked in edit mode', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.dashboardFilters = [createRegularFilter('status', 'Status')]
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Use first edit button (from desktop layout)
      const editButtons = screen.getAllByTestId('edit-status')
      await user.click(editButtons[0])

      expect(props.onEditFilter).toHaveBeenCalledWith('status')
    })

    it('should call onRemoveFilter when filter chip remove clicked in edit mode', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.dashboardFilters = [createRegularFilter('status', 'Status')]
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      // Use first remove button (from desktop layout)
      const removeButtons = screen.getAllByTestId('remove-status')
      await user.click(removeButtons[0])

      expect(props.onRemoveFilter).toHaveBeenCalledWith('status')
    })

    it('should not show edit/remove buttons in view mode', () => {
      const props = createDefaultProps()
      props.dashboardFilters = [createRegularFilter('status', 'Status')]
      props.isEditMode = false

      render(<CompactFilterBar {...props} />)

      expect(screen.queryByTestId('edit-status')).not.toBeInTheDocument()
      expect(screen.queryByTestId('remove-status')).not.toBeInTheDocument()
    })

    it('should exclude universal time filter from regular filter chips', () => {
      const props = createDefaultProps()
      props.dashboardFilters = [
        createUniversalTimeFilter('Last 7 days'),
        createRegularFilter('status', 'Status')
      ]

      render(<CompactFilterBar {...props} />)

      // Should have filter chip for status but not for universal time
      const statusChips = screen.getAllByTestId('filter-chip-status')
      expect(statusChips.length).toBeGreaterThan(0)
      expect(screen.queryByTestId('filter-chip-universal-time')).not.toBeInTheDocument()
    })
  })

  describe('filter change handling', () => {
    it('should call onDashboardFiltersChange when filter values change', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.dashboardFilters = [createUniversalTimeFilter('last 7 days')]

      render(<CompactFilterBar {...props} />)

      // Select a different preset
      const preset30dButtons = screen.getAllByTestId('preset-30d')
      await user.click(preset30dButtons[0])

      expect(props.onDashboardFiltersChange).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            isUniversalTime: true,
            filter: expect.objectContaining({
              values: [], dateRange: 'last 30 days'
            })
          })
        ]),
        'universal-time'
      )
    })

    it('should not request a date range it has already requested', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.dashboardFilters = [createUniversalTimeFilter('last 30 days')]

      render(<CompactFilterBar {...props} />)
      await user.click(screen.getAllByTestId('preset-7d')[0])
      await user.click(screen.getAllByTestId('preset-7d')[0])

      expect(props.onDashboardFiltersChange).toHaveBeenCalledTimes(1)
    })

    it('should create new universal time filter if none exists when preset selected', async () => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      props.dashboardFilters = []
      props.isEditMode = true

      render(<CompactFilterBar {...props} />)

      const preset7dButtons = screen.getAllByTestId('preset-7d')
      await user.click(preset7dButtons[0])

      const call = props.onDashboardFiltersChange.mock.calls[0][0]
      expect(call).toHaveLength(1)
      expect(call[0]).toMatchObject({
        isUniversalTime: true,
        filter: expect.objectContaining({
          member: '__universal_time__',
          operator: 'inDateRange'
        })
      })
    })
  })

  describe('layout breakpoint', () => {
    it.each([
      { width: 800, defaultFontSize: 16, layout: 'desktop' },
      { width: 700, defaultFontSize: 16, layout: 'mobile' },
      { width: 800, defaultFontSize: 20, layout: 'mobile' },
      { width: 1000, defaultFontSize: 20, layout: 'desktop' },
      { width: 700, defaultFontSize: 12, layout: 'desktop' },
      { width: 500, defaultFontSize: 12, layout: 'mobile' }
    ])('mounts the $layout layout at $width px with a $defaultFontSize px default font size, as the dc:md: classes show', ({ width, defaultFontSize, layout }) => {
      mockBrowser(width, defaultFontSize)
      const props = createDefaultProps()
      props.dashboardFilters = [createRegularFilter('status', 'Status')]

      const { container } = render(<CompactFilterBar {...props} />)

      expect(mountedLayout(container)).toBe(layout)
    })
  })

  describe('date creation permission', () => {
    it.each([
      { layout: 'desktop', matches: true },
      { layout: 'mobile', matches: false }
    ])('hides date creation controls on the $layout layout when creation is forbidden', ({ matches }) => {
      mockViewport(matches)
      const props = createDefaultProps()
      props.dashboardFilters = [createRegularFilter('status', 'Status')]
      render(<CompactFilterBar {...props} allowDateFilterCreation={false} />)

      // One layout is mounted, not both
      expect(screen.getAllByText('Status')).toHaveLength(1)
      for (const name of ['7D', '30D', 'Custom', 'XTD']) {
        expect(screen.queryAllByRole('button', { name })).toHaveLength(0)
      }
      expect(props.onDashboardFiltersChange).not.toHaveBeenCalled()
    })

    it.each([
      { kind: 'universal', isUniversalTime: true, member: '__universal_time__' },
      { kind: 'plain', isUniversalTime: false, member: 'Users.createdAt' }
    ])('preserves $kind date values and IDs when creation is forbidden', async ({ isUniversalTime, member }) => {
      const user = userEvent.setup()
      const props = createDefaultProps()
      const dateFilter: DashboardFilter = {
        id: 'existing-date', label: 'Existing date', isUniversalTime,
        filter: { member, operator: 'inDateRange', values: ['last 7 days'] }
      }
      const otherFilter = createRegularFilter('status', 'Status')
      props.dashboardFilters = [dateFilter, otherFilter]
      render(<CompactFilterBar {...props} allowDateFilterCreation={false} />)

      const expectRange = (dateRange: string | string[]) => {
        expect(props.onDashboardFiltersChange).toHaveBeenLastCalledWith([
          { ...dateFilter, filter: { member, operator: 'inDateRange', values: [], dateRange } },
          otherFilter
        ], 'existing-date')
      }
      await user.click(screen.getAllByRole('button', { name: '30D' })[0])
      expectRange('last 30 days')
      await user.click(screen.getAllByRole('button', { name: 'Custom' })[0])
      await user.click(screen.getAllByRole('button', { name: 'Apply Custom Range' })[0])
      expectRange(['2024-01-01', '2024-01-31'])
      await user.click(screen.getAllByRole('button', { name: 'XTD' })[0])
      await user.click(screen.getAllByRole('button', { name: 'YTD' })[0])
      expectRange('YTD')
    })
  })

  describe('date controls off (allowDateRange={false})', () => {
    it('should not show date controls in edit mode', () => {
      const props = createDefaultProps()
      props.isEditMode = true

      render(<CompactFilterBar {...props} allowDateRange={false} />)

      expect(screen.queryByTestId('date-preset-chips')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'XTD' })).not.toBeInTheDocument()
    })

    it('should render nothing in view mode when the only filter is a date range', () => {
      const props = createDefaultProps()
      props.dashboardFilters = [createUniversalTimeFilter('last 7 days')]

      const { container } = render(<CompactFilterBar {...props} allowDateRange={false} />)

      expect(container.firstChild).toBeNull()
    })

    it('should still show the other filters', () => {
      const props = createDefaultProps()
      props.dashboardFilters = [createUniversalTimeFilter('last 7 days'), createRegularFilter('status', 'Status')]

      render(<CompactFilterBar {...props} allowDateRange={false} />)

      expect(screen.getAllByTestId('filter-chip-status').length).toBeGreaterThan(0)
      expect(screen.queryByTestId('date-preset-chips')).not.toBeInTheDocument()
    })
  })

  describe('component structure', () => {
    it('should render filter bar container', () => {
      const props = createDefaultProps()
      props.isEditMode = true

      const { container } = render(<CompactFilterBar {...props} />)

      // The main container should have border and rounded corners
      const mainDiv = container.firstChild as HTMLElement
      expect(mainDiv.className).toContain('dc:border')
      expect(mainDiv.className).toContain('dc:rounded-lg')
    })
  })

  /**
   * The bar sends a `dashboard.filter_change` for each view-mode change once
   * its filter settles, through the dashboard's visit and the real emitter, to
   * `POST /events`. The emitter drops any event the catalog would refuse, so an
   * event that arrives is a valid one.
   */
  describe('filter change usage event', () => {
    // Time keeps running for the emitter's requests; tests skip the settle time
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }) })
    afterEach(() => { vi.useRealTimers() })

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
      return events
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

    /** Lets the emitter load `/meta` and send what it holds. */
    function settle() {
      return act(() => new Promise(resolve => setTimeout(resolve, 300)))
    }

    /** The visit of a dashboard with this ID, provided around its filter bar as the dashboard does. */
    function DashboardVisit({ dashboardId, children }: { dashboardId?: string; children: ReactNode }) {
      return <DashboardUsageProvider value={useDashboardVisit(dashboardId)}>{children}</DashboardUsageProvider>
    }

    function renderOnDashboard(bar: ReactElement, dashboardId?: string, token?: string) {
      const queryClient = createTestQueryClient()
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
      await settle()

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
      await settle()
      expect(props.onDashboardFiltersChange).toHaveBeenCalledTimes(3)
      expect(filterChanges(events)).toEqual([])

      await passSettleTime()
      await waitFor(() => expect(filterChanges(events)).toHaveLength(1))
      await settle()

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
      await settle()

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
      await settle()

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
      await settle()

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
      await settle()
      expect(filterChanges(events)).toEqual([])

      // Back in view mode, the next request is sent
      rerender(<CompactFilterBar {...props} isEditMode={false} />)
      await user.click(screen.getAllByTestId('preset-7d')[0])
      await passSettleTime()
      await waitFor(() => expect(filterChanges(events)).toHaveLength(1))
      await settle()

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
      await settle()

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
      await settle()
      expect(filterChanges(events)).toEqual([])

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
          <CubeProvider apiOptions={{ apiUrl: API_URL }} queryClient={createTestQueryClient()} enableBatching={false}>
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
        await settle()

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
        await settle()

        expect(screen.getAllByTestId('preset-30d')[0]).toHaveAttribute('data-active', 'true')
        expect(filterChanges(events)).toEqual([])
      })
    })
  })
})
