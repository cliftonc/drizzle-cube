/**
 * DashboardFilterPanel Component
 *
 * Orchestrates dashboard-level filtering UI
 * - Edit mode: Shows filter chips with edit/delete actions
 * - View mode: Shows interactive read-only filters, also on read-only dashboards (`editable={false}`)
 *
 * Pattern: Simplified coordination layer (matches portlet editing pattern)
 * - No local editing state (modal owns all edit state)
 * - Just tracks which filter is being edited; the modal shows while one is set
 * - Delegates to FilterEditModal for all editing logic
 */

import React, { useState, useCallback } from 'react'
import FilterEditModal from './DashboardFilters/FilterEditModal.js'
import EditModeFilterList from './DashboardFilters/EditModeFilterList.js'
import CompactFilterBar from './DashboardFilters/CompactFilterBar.js'
import { useCubeFeatures } from '../providers/CubeFeaturesProvider.js'
import type { DashboardFilter, CubeMeta, DashboardConfig } from '../types.js'
import type { MetaResponse } from '../shared/types.js'

interface DashboardFilterPanelProps {
  dashboardFilters: DashboardFilter[]
  readOnlyFilterIds?: string[]
  editable: boolean
  schema: CubeMeta | null
  dashboardConfig: DashboardConfig
  onDashboardFiltersChange: (filters: DashboardFilter[], changedFilterId: string) => void
  onFilterDefinitionsChange: (filters: DashboardFilter[]) => void | Promise<void>
  selectedFilterId?: string | null
  onFilterSelect?: (filterId: string) => void
  isEditMode?: boolean
}

const DashboardFilterPanel: React.FC<DashboardFilterPanelProps> = ({
  dashboardFilters,
  readOnlyFilterIds,
  editable,
  schema,
  dashboardConfig,
  onDashboardFiltersChange,
  onFilterDefinitionsChange,
  selectedFilterId,
  onFilterSelect,
  isEditMode = false
}) => {
  // Track which filter is being edited (no local editing state)
  const [editingFilter, setEditingFilter] = useState<DashboardFilter | null>(null)

  // Filters can only be managed while editing an editable dashboard.
  const showEditMode = editable && isEditMode

  // features.dateRangeFilter: false takes date-range (universal time) filters
  // out of the UI. Edits still go through the full list, so they keep them.
  const { features } = useCubeFeatures()
  const allowDateRange = features.dateRangeFilter !== false
  const visibleFilters = allowDateRange
    ? dashboardFilters
    : dashboardFilters.filter(df => !df.isUniversalTime)

  // Leaving edit mode closes the editor, so re-entering does not reopen it.
  if (!showEditMode && editingFilter) {
    setEditingFilter(null)
  }

  // Convert CubeMeta to MetaResponse (QueryBuilder type)
  const convertToMetaResponse = useCallback((cubeMeta: CubeMeta | null): MetaResponse | null => {
    if (!cubeMeta) return null

    return {
      cubes: cubeMeta.cubes.map(cube => ({
        name: cube.name,
        title: cube.title || cube.name,
        description: cube.description || '',
        measures: cube.measures.map(m => ({
          name: m.name,
          title: m.title,
          type: m.type,
          description: '',
          shortTitle: m.shortTitle
        })),
        dimensions: cube.dimensions.map(d => ({
          name: d.name,
          title: d.title,
          type: d.type,
          description: '',
          shortTitle: d.shortTitle,
          meta: d.meta
        })),
        segments: cube.segments?.map(s => ({
          name: s.name,
          title: s.title,
          type: s.type,
          description: '',
          shortTitle: s.shortTitle
        })) || []
      }))
    }
  }, [])

  // Generate unique ID for new filters
  const generateFilterId = useCallback(() => {
    return `df_${Date.now()}_${Math.random().toString(36).substring(7)}`
  }, [])

  // Commit a definition change as a promise callers can catch
  const applyFilters = useCallback(async (updatedFilters: DashboardFilter[]) => {
    await onFilterDefinitionsChange(updatedFilters)
  }, [onFilterDefinitionsChange])

  // Handle adding a new filter - create temporary filter for modal
  const handleAddFilter = useCallback(() => {
    const newFilter: DashboardFilter = {
      id: generateFilterId(),
      label: `Filter ${dashboardFilters.length + 1}`,
      filter: {
        member: '',
        operator: 'equals',
        values: []
      }
    }
    setEditingFilter(newFilter)
  }, [dashboardFilters.length, generateFilterId])

  // Handle adding a universal time filter - applies to all time dimensions
  // Creates filter directly without opening modal (fixed name, user just sets date range in view mode)
  const handleAddTimeFilter = useCallback(() => {
    const newFilter: DashboardFilter = {
      id: generateFilterId(),
      label: 'Date Range Filter',
      isUniversalTime: true,
      filter: {
        member: '__universal_time__', // Placeholder, not used in merge logic
        operator: 'inDateRange',
        values: ['last 30 days']
      }
    }
    // Add directly to filters without opening modal
    const updatedFilters = [...dashboardFilters, newFilter]
    applyFilters(updatedFilters).catch(error => {
      console.error('Failed to save filters:', error)
    })
  }, [generateFilterId, dashboardFilters, applyFilters])

  // Handle editing an existing filter - just open modal with filter
  const handleEditFilter = useCallback((filterId: string) => {
    const filterToEdit = dashboardFilters.find(df => df.id === filterId)
    if (filterToEdit) {
      setEditingFilter(filterToEdit)
    }
  }, [dashboardFilters])

  // Handle removing a filter - update filter list and persist
  const handleRemoveFilter = useCallback((filterId: string) => {
    const updatedFilters = dashboardFilters.filter(df => df.id !== filterId)
    applyFilters(updatedFilters).catch(error => {
      console.error('Failed to save filters:', error)
    })

    // Close modal if we're deleting the filter being edited
    if (editingFilter?.id === filterId) {
      setEditingFilter(null)
    }
  }, [dashboardFilters, editingFilter, applyFilters])

  // Handle save from modal - update or add filter and save
  const handleSaveFilter = useCallback(async (filterData: DashboardFilter) => {
    // Check if this is a new filter (not in current list) or an update
    const existingFilterIndex = dashboardFilters.findIndex(f => f.id === filterData.id)

    let updatedFilters: DashboardFilter[]
    if (existingFilterIndex >= 0) {
      // Update existing filter
      updatedFilters = dashboardFilters.map(f =>
        f.id === filterData.id ? filterData : f
      )
    } else {
      // Add new filter
      updatedFilters = [...dashboardFilters, filterData]
    }

    // Update dashboard state and persist
    try {
      await applyFilters(updatedFilters)
    } catch (error) {
      console.error('Failed to save filters:', error)
      throw error // Re-throw so modal can handle it
    }
  }, [dashboardFilters, applyFilters])

  // Handle modal close - just clean up state
  const handleCloseFilterBuilder = useCallback(() => {
    setEditingFilter(null)
  }, [])

  // Hide if no filters exist and not in edit mode (nothing to show)
  if (!showEditMode && visibleFilters.length === 0) {
    return null
  }

  return (
    <div className="dc:mb-4">
      {/* Edit Mode - Full filter management with chips and actions */}
      {showEditMode ? (
        <div
          className="dc:border dc:rounded-lg"
          style={{
            borderColor: 'var(--dc-border)',
            backgroundColor: 'var(--dc-surface)',
            boxShadow: 'var(--dc-shadow-sm)'
          }}
        >
          <EditModeFilterList
            dashboardFilters={visibleFilters}
            allowDateRange={allowDateRange}
            onAddFilter={handleAddFilter}
            onAddTimeFilter={handleAddTimeFilter}
            onEditFilter={handleEditFilter}
            onRemoveFilter={handleRemoveFilter}
            selectedFilterId={selectedFilterId}
            onFilterSelect={onFilterSelect}
          />
        </div>
      ) : (
        /* View Mode - Compact Mixpanel-style filter bar */
        <CompactFilterBar
          dashboardFilters={dashboardFilters}
          readOnlyFilterIds={readOnlyFilterIds}
          schema={schema}
          isEditMode={false}
          onDashboardFiltersChange={onDashboardFiltersChange}
          portlets={dashboardConfig.portlets}
          allowDateFilterCreation={false}
          allowDateRange={allowDateRange}
        />
      )}

      {/* Filter Edit Modal */}

      {editingFilter && (
        <FilterEditModal
          filter={editingFilter}
          schema={schema}
          dashboardConfig={dashboardConfig}
          isOpen={true}
          onSave={handleSaveFilter}
          onClose={handleCloseFilterBuilder}
          onDelete={() => handleRemoveFilter(editingFilter.id)}
          convertToMetaResponse={convertToMetaResponse}
        />
      )}
    </div>
  )
}

export default DashboardFilterPanel
