import { afterEach, vi } from 'vitest'
import type { CubeMeta, DashboardFilter, SimpleFilter } from '../../../../src/client/types'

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
export function mockViewport(isDesktop: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: isDesktop, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn()
  }))
}

afterEach(() => {
  window.matchMedia = originalMatchMedia
})

export const createUniversalTimeFilter = (dateRange: string | string[]): DashboardFilter => ({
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

export const createRegularFilter = (id: string, label: string): DashboardFilter => ({
  id,
  label,
  isUniversalTime: false,
  filter: {
    member: `Users.${id}`,
    operator: 'equals',
    values: ['value1']
  }
})

export const createDefaultProps = () => ({
  dashboardFilters: [] as DashboardFilter[],
  schema: null as CubeMeta | null,
  isEditMode: false,
  onDashboardFiltersChange: vi.fn(),
  onAddFilter: vi.fn(),
  onEditFilter: vi.fn(),
  onRemoveFilter: vi.fn()
})
