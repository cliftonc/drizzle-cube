import React from 'react'

type KpiStateVariant = 'muted' | 'danger' | 'warning'

const VARIANT_STYLE: Record<KpiStateVariant, React.CSSProperties> = {
  muted: {},
  danger: {
    backgroundColor: 'var(--dc-danger-bg)',
    color: 'var(--dc-danger)',
    borderColor: 'var(--dc-danger-border)'
  },
  warning: {
    backgroundColor: 'var(--dc-warning-bg)',
    color: 'var(--dc-warning)',
    borderColor: 'var(--dc-warning-border)'
  }
}

/**
 * The min height of the default KPI layout. Auto shows the compact layout in a
 * shorter box, also when the default content would fit in it.
 */
export const KPI_DEFAULT_LAYOUT_MIN_HEIGHT = 200

/**
 * Whether a KPI card shows the compact layout.
 *
 * The card shows it when `displayConfig.layout` is `'compact'`. A card that
 * fills its box (`height` is `'100%'`) also shows it when the box is shorter
 * than the min height of the default layout. Only that card gets the min height.
 *
 * @param layout - The `displayConfig.layout` of the card.
 * @param availableHeight - The content height of the parent box, or 0 when it is not known.
 * @param height - The `height` prop of the card.
 */
export function showsCompactKpiLayout(
  layout: 'auto' | 'compact' | undefined,
  availableHeight: number,
  height: string | number
): boolean {
  return layout === 'compact' ||
    (height === '100%' && availableHeight > 0 && availableHeight < KPI_DEFAULT_LAYOUT_MIN_HEIGHT)
}

/**
 * Resolve the shared `height`/`minHeight` style used by every KPI card state.
 *
 * `minHeight` only applies when the card is sized at `100%`; the compact layout
 * passes a smaller floor since it is meant to sit in a short metric strip.
 */
export function kpiHeightStyle(
  height: string | number,
  minHeight: string | number = `${KPI_DEFAULT_LAYOUT_MIN_HEIGHT}px`
): React.CSSProperties {
  return {
    height: height === '100%' ? '100%' : height,
    minHeight: height === '100%' ? minHeight : undefined
  }
}

/**
 * Centred KPI state card (no-data / config-error / insufficient-data).
 *
 * Owns the duplicated centred flex wrapper shared by KpiNumber and KpiDelta.
 * Callers supply already-resolved title/hint text (i18n resolved at the call
 * site) plus an optional colour variant and extra children.
 */
export function KpiCenteredState({
  height,
  title,
  hint,
  variant = 'muted',
  children
}: {
  height: string | number
  title: React.ReactNode
  hint?: React.ReactNode
  variant?: KpiStateVariant
  children?: React.ReactNode
}) {
  return (
    <div
      className="dc:flex dc:items-center dc:justify-center dc:w-full dc:h-full"
      style={{ ...kpiHeightStyle(height), ...VARIANT_STYLE[variant] }}
    >
      <div className={`dc:text-center${variant === 'muted' ? ' text-dc-text-muted' : ''}`}>
        <div className="dc:text-sm dc:font-semibold dc:mb-1">{title}</div>
        {hint != null && (
          <div className={`dc:text-xs${variant === 'muted' ? ' text-dc-text-secondary' : ''}`}>{hint}</div>
        )}
        {children}
      </div>
    </div>
  )
}
