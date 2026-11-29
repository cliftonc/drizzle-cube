/**
 * FloatingEditToolbar - Vertical floating toolbar for dashboard editing
 *
 * Appears when the static edit bar scrolls out of view, providing quick access
 * to edit controls in a compact vertical format with icon-only buttons.
 *
 * Features:
 * - Icon-only buttons with tooltips
 * - Configurable left/right positioning
 * - Smooth slide-in/out animation
 * - Only visible on desktop (features.desktopMinWidth, default ≥1200px)
 * - Compact palette dropdown that opens opposite to toolbar position
 */

import React, { useState, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { getIcon } from '../icons/index.js'
import { useTranslation } from '../hooks/useTranslation.js'
import { getColorPalettes } from '../utils/colorPalettes.js'
import type { DashboardLayoutMode } from '../types.js'

const EditIcon = getIcon('edit')
const CheckIcon = getIcon('check')
const DownloadIcon = getIcon('download')
const UploadIcon = getIcon('upload')
const PauseIcon = getIcon('pause')
const PlayIcon = getIcon('play')
const GridIcon = getIcon('segment')
const RowsIcon = getIcon('table')
const AddIcon = getIcon('add')
function TextIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
      <text x="1" y="20" fontSize="20" fontWeight="700" fontFamily="serif">T</text>
      <text x="14" y="20" fontSize="13" fontWeight="600" fontFamily="serif">t</text>
    </svg>
  )
}
const SwatchIcon = getIcon('swatch')

interface FloatingEditToolbarProps {
  /** Whether the static edit bar is visible (toolbar hidden when true) */
  isEditBarVisible: boolean
  /** Position of the floating toolbar */
  position: 'left' | 'right'
  /** Whether currently in edit mode */
  isEditMode: boolean
  /** Whether the dashboard can be edited at all; when false only the export action is offered (default true) */
  canEdit?: boolean
  /** Toggle edit mode on/off */
  onEditModeToggle: () => void
  /** Current layout mode */
  layoutMode: DashboardLayoutMode
  /** Change layout mode */
  onLayoutModeChange: (mode: DashboardLayoutMode) => void
  /** Available layout modes */
  allowedModes: DashboardLayoutMode[]
  /** Whether layout mode can be changed */
  canChangeLayoutMode: boolean
  /** Current color palette name */
  currentPalette: string
  /** Change color palette */
  onPaletteChange: (palette: string) => void
  /** Add new portlet */
  onAddPortlet: () => void
  /** Add new text portlet */
  onAddText?: () => void
  /** Export the dashboard as JSON (features.dashboardImportExport); button hidden when absent */
  onExportDashboard?: () => void
  /** Import a dashboard JSON file, replacing this one; button hidden when absent, edit mode only */
  onImportDashboard?: () => void
  /** Whether dashboard interval refresh is paused */
  isRefreshPaused?: boolean
  /** Pause or resume dashboard interval refresh; button hidden when absent */
  onToggleRefreshPause?: () => void
}

export default function FloatingEditToolbar({
  isEditBarVisible,
  position,
  isEditMode,
  canEdit = true,
  onEditModeToggle,
  layoutMode,
  onLayoutModeChange,
  allowedModes,
  canChangeLayoutMode,
  currentPalette,
  onPaletteChange,
  onAddPortlet,
  onAddText,
  onExportDashboard,
  onImportDashboard,
  isRefreshPaused = false,
  onToggleRefreshPause
}: FloatingEditToolbarProps) {
  const { t } = useTranslation()
  const [isPaletteOpen, setIsPaletteOpen] = useState(false)
  const paletteRef = useRef<HTMLDivElement>(null)

  // Close palette dropdown on outside click
  useEffect(() => {
    if (!isPaletteOpen) return

    const handleClickOutside = (e: MouseEvent) => {
      if (paletteRef.current && !paletteRef.current.contains(e.target as Node)) {
        setIsPaletteOpen(false)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isPaletteOpen])

  // Close palette when toolbar hides
  useEffect(() => {
    if (isEditBarVisible) {
      setIsPaletteOpen(false)
    }
  }, [isEditBarVisible])

  // Position classes - fixed positioning with vertical centering
  const positionClasses = position === 'left'
    ? 'dc:left-4'
    : 'dc:right-4'

  // Animation: slide in from edge when edit bar not visible
  // When edit bar IS visible, slide out and hide
  const isHidden = isEditBarVisible
  const translateClasses = position === 'left'
    ? (isHidden ? 'dc:-translate-x-16 dc:opacity-0 dc:pointer-events-none' : 'dc:translate-x-0 dc:opacity-100')
    : (isHidden ? 'dc:translate-x-16 dc:opacity-0 dc:pointer-events-none' : 'dc:translate-x-0 dc:opacity-100')

  // Use portal to render outside the grid container to avoid react-grid-layout issues.
  // z-40 keeps the toolbar above the dashboard and below the z-50 overlay of a
  // dashboard modal: the portal comes last in the body, so at an equal z-index it
  // would draw over the backdrop and stay clickable (for example the edit toggle
  // while a card is expanded).
  const toolbarContent = (
    <div
      className={`dc:fixed dc:top-1/2 dc:-translate-y-1/2 dc:z-40 dc:flex dc:flex-col dc:gap-1.5 dc:p-2
        bg-dc-surface-tertiary dc:border border-dc-border dc:rounded-lg
        dc:transition-all dc:duration-300 dc:ease-in-out
        ${positionClasses} ${translateClasses}`}
      style={{
        boxShadow: 'var(--dc-shadow-lg)'
      }}
    >
      {/* Edit Toggle - omitted on a read-only dashboard */}
      {canEdit && (
        <ToolbarButton
          icon={isEditMode ? CheckIcon : EditIcon}
          tooltip={isEditMode ? 'Finish Editing' : 'Edit Dashboard'}
          isActive={isEditMode}
          onClick={onEditModeToggle}
        />
      )}

      {/* Refresh pause - the caller passes the toggle only in view mode */}
      {onToggleRefreshPause && (
        <>
          {canEdit && <div className="dc:w-full dc:h-px bg-dc-border dc:my-0.5" />}
          <ToolbarButton
            icon={isRefreshPaused ? PlayIcon : PauseIcon}
            tooltip={isRefreshPaused ? t('dashboard.refresh.resume') : t('dashboard.refresh.pause')}
            isActive={isRefreshPaused}
            onClick={onToggleRefreshPause}
          />
        </>
      )}

      {/* Export / Import - export in any mode, import only while editing */}
      {(onExportDashboard || (isEditMode && onImportDashboard)) && (
        <>
          {(canEdit || onToggleRefreshPause) && <div className="dc:w-full dc:h-px bg-dc-border dc:my-0.5" />}
          {onExportDashboard && (
            <ToolbarButton
              icon={DownloadIcon}
              tooltip={t('dashboard.export.tooltip')}
              onClick={onExportDashboard}
            />
          )}
          {isEditMode && onImportDashboard && (
            <ToolbarButton
              icon={UploadIcon}
              tooltip={t('dashboard.import.tooltip')}
              onClick={onImportDashboard}
            />
          )}
        </>
      )}

      {/* Layout Mode Switcher - only in edit mode with multiple modes */}
      {isEditMode && allowedModes.length > 1 && (
        <>
          <div className="dc:w-full dc:h-px bg-dc-border dc:my-0.5" />
          <ToolbarButton
            icon={GridIcon}
            tooltip="Grid Layout"
            isActive={layoutMode === 'grid'}
            disabled={!canChangeLayoutMode}
            onClick={() => onLayoutModeChange('grid')}
          />
          <ToolbarButton
            icon={RowsIcon}
            tooltip="Rows Layout"
            isActive={layoutMode === 'rows'}
            disabled={!canChangeLayoutMode}
            onClick={() => onLayoutModeChange('rows')}
          />
        </>
      )}

      {/* Color Palette - only in edit mode */}
      {isEditMode && (
        <>
          <div className="dc:w-full dc:h-px bg-dc-border dc:my-0.5" />
          <div ref={paletteRef} className="dc:relative">
            <ToolbarButton
              icon={SwatchIcon}
              tooltip="Color Palette"
              isActive={isPaletteOpen}
              onClick={() => setIsPaletteOpen(!isPaletteOpen)}
            />
            {isPaletteOpen && (
              <CompactPaletteDropdown
                position={position}
                currentPalette={currentPalette}
                onPaletteChange={(palette) => {
                  onPaletteChange(palette)
                  setIsPaletteOpen(false)
                }}
              />
            )}
          </div>
        </>
      )}

      {/* Add Portlet / Add Text - only in edit mode */}
      {isEditMode && (
        <>
          <div className="dc:w-full dc:h-px bg-dc-border dc:my-0.5" />
          {onAddText && (
            <ToolbarButton
              icon={TextIcon}
              tooltip="Add Text"
              onClick={onAddText}
            />
          )}
          <ToolbarButton
            icon={AddIcon}
            tooltip="Add Portlet"
            onClick={onAddPortlet}
          />
        </>
      )}
    </div>
  )

  // Render via portal to document.body to avoid react-grid-layout child iteration issues
  if (typeof document === 'undefined') {
    return null // SSR safety
  }

  return createPortal(toolbarContent, document.body)
}

// Internal ToolbarButton component
interface ToolbarButtonProps {
  icon: React.ComponentType<{ className?: string }>
  tooltip: string
  isActive?: boolean
  disabled?: boolean
  onClick: () => void
}

function ToolbarButton({ icon: Icon, tooltip, isActive, disabled, onClick }: ToolbarButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={tooltip}
      className={`dc:p-2 dc:rounded-md dc:transition-colors focus:outline-hidden dc:focus:ring-2 focus:ring-dc-accent
        ${disabled
          ? 'dc:opacity-50 dc:cursor-not-allowed bg-dc-surface-secondary text-dc-text-muted'
          : isActive
            ? 'bg-dc-accent-bg text-dc-accent'
            : 'bg-dc-surface text-dc-text-secondary hover:bg-dc-surface-hover'
        }`}
    >
      <Icon className="dc:w-5 dc:h-5" />
    </button>
  )
}

// Compact palette dropdown for floating toolbar
interface CompactPaletteDropdownProps {
  position: 'left' | 'right'
  currentPalette: string
  onPaletteChange: (palette: string) => void
}

function CompactPaletteDropdown({ position, currentPalette, onPaletteChange }: CompactPaletteDropdownProps) {
  // Position dropdown opposite to toolbar position to avoid off-screen
  const positionClasses = position === 'left' ? 'dc:left-full dc:ml-2' : 'dc:right-full dc:mr-2'

  return (
    <div
      className={`dc:absolute dc:top-0 ${positionClasses} dc:w-52 bg-dc-surface dc:border border-dc-border dc:rounded-md dc:z-50 dc:max-h-72 dc:overflow-y-auto`}
      style={{
        boxShadow: 'var(--dc-shadow-lg)'
      }}
    >
      <div className="dc:py-1">
        {getColorPalettes().slice().sort((a, b) => a.label.localeCompare(b.label)).map((palette) => (
          <button
            key={palette.name}
            type="button"
            onClick={() => onPaletteChange(palette.name)}
            className={`dc:w-full dc:px-3 dc:py-2 dc:text-left dc:text-sm hover:bg-dc-surface-hover dc:transition-colors ${
              palette.name === currentPalette ? 'bg-dc-surface-secondary text-dc-primary' : 'text-dc-text-secondary'
            }`}
          >
            <div className="dc:flex dc:items-center dc:gap-2">
              {/* Compact color preview - 4 series colors */}
              <div className="dc:flex dc:gap-0.5 dc:shrink-0">
                {palette.colors.slice(0, 4).map((color, index) => (
                  <div
                    key={index}
                    className="dc:w-2.5 dc:h-2.5 rounded-xs dc:border border-dc-border"
                    style={{ backgroundColor: color }}
                  />
                ))}
              </div>
              <span className="dc:text-xs dc:font-medium dc:truncate text-dc-text">{palette.label}</span>
              {/* Current indicator */}
              {palette.name === currentPalette && (
                <div className="dc:ml-auto dc:w-1.5 dc:h-1.5 dc:rounded-full dc:shrink-0 bg-dc-primary" />
              )}
            </div>
          </button>
        ))}
      </div>
    </div>
  )
}
