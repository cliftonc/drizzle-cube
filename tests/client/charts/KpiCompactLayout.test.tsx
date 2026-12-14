/**
 * Tests for the compact KPI layout shared by KpiNumber and KpiDelta.
 *
 * The point of `layout: 'compact'` is that nothing scales with the container —
 * so these assert on the fixed type scale and on the pieces the reference
 * design calls for (coloured delta, before/after sub-line). The label
 * deliberately matches the default KPI layout so the two read as a set.
 */

import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, it, expect, vi } from 'vitest'
import KpiNumber from '../../../src/client/components/charts/KpiNumber'
import KpiDelta from '../../../src/client/components/charts/KpiDelta'

vi.mock('../../../src/client/icons', () => ({
  getIcon: () => null,
  getChartTypeIcon: () => null,
}))

vi.mock('../../../src/client/hooks/useCubeFieldLabel', () => ({
  useCubeFieldLabel: () => (field: string) => field.split('.').pop() ?? field,
}))

const valueConfig = { yAxis: ['Metrics.engineers'] }

/** A parent box with a fixed content height. jsdom gives no layout. */
function boxOfHeight(height: number): HTMLDivElement {
  const box = document.createElement('div')
  Object.defineProperty(box, 'clientHeight', { configurable: true, value: height })
  document.body.appendChild(box)
  return box
}

/** A parent box whose content height a test can change. */
function boxOfChangingHeight(height: number): { box: HTMLDivElement; setHeight: (next: number) => void } {
  let current = height
  const box = document.createElement('div')
  Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => current })
  document.body.appendChild(box)
  return { box, setHeight: (next) => { current = next } }
}

/**
 * A ResizeObserver that keeps its callbacks. The global mock does nothing,
 * so without this a test cannot report a resize to the KPI.
 */
class RecordingResizeObserver implements ResizeObserver {
  static instances = new Set<RecordingResizeObserver>()
  private readonly targets = new Set<Element>()

  constructor(private readonly callback: ConstructorParameters<typeof ResizeObserver>[0]) {
    RecordingResizeObserver.instances.add(this)
  }

  observe(target: Element) {
    this.targets.add(target)
  }

  unobserve(target: Element) {
    this.targets.delete(target)
  }

  disconnect() {
    this.targets.clear()
    RecordingResizeObserver.instances.delete(this)
  }

  /**
   * Calls the callback of each observer that watches an element on the page.
   * A browser does not report a resize of a detached element.
   */
  static resizeConnectedTargets() {
    for (const observer of RecordingResizeObserver.instances) {
      if ([...observer.targets].some((target) => target.isConnected)) {
        observer.callback([], observer)
      }
    }
  }
}

/** Replaces the global ResizeObserver mock until the end of the test. */
function installRecordingResizeObserver() {
  RecordingResizeObserver.instances.clear()
  vi.stubGlobal('ResizeObserver', RecordingResizeObserver)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const series = [
  { 'Metrics.engineers': 160 },
  { 'Metrics.engineers': 140 },
]

describe('KPI compact layout', () => {
  describe('KpiNumber', () => {
    it('renders the value at the fixed compact size rather than a container-derived one', () => {
      render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'compact' }}
        />
      )
      const value = screen.getByText('604')
      expect(value).toBeInTheDocument()
      expect(value.style.fontSize).toBe('30px')
    })

    it('renders the suffix next to the value', () => {
      render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'compact', suffix: 'FTE' }}
        />
      )
      expect(screen.getByText('FTE')).toBeInTheDocument()
    })

    it('shows the target comparison as the detail line', () => {
      render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'compact', target: '500' }}
        />
      )
      expect(screen.getByText(/vs 500/)).toBeInTheDocument()
    })

    it('styles the label like the default KPI layout', () => {
      render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'compact' }}
        />
      )
      const label = screen.getByText('engineers')
      expect(label.parentElement?.className).toContain('dc:font-bold')
      expect(label.parentElement?.className).toContain('text-dc-text-secondary')
      expect(label.parentElement?.className).not.toContain('uppercase')
      expect(label.parentElement?.style.fontSize).toBe('14px')
    })

    it('falls back to the auto layout when layout is not set', () => {
      render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{}}
        />
      )
      // Auto layout derives its font size from the measured container, which is
      // 0x0 in jsdom, so it clamps to the hook's minimum rather than 30px.
      expect(screen.getByText('604').style.fontSize).not.toBe('30px')
    })

    it('uses the compact layout when the box is shorter than the default layout needs', async () => {
      render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'auto' }}
        />,
        { container: boxOfHeight(100) }
      )
      await waitFor(() => expect(screen.getByText('604').style.fontSize).toBe('30px'))
    })

    it('keeps the auto layout when the box is as tall as the default layout needs', async () => {
      render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{}}
        />,
        { container: boxOfHeight(200) }
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(screen.getByText('604').style.fontSize).not.toBe('30px')
    })

    it('keeps the auto layout at a pixel height in a box that has no set height', async () => {
      const { container } = render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'auto' }}
          height={150}
        />,
        { container: boxOfHeight(150) }
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(container.firstElementChild).toHaveStyle({ height: '150px' })
      expect(screen.getByText('604').style.fontSize).not.toBe('30px')
    })

    it('switches between the compact and the default layout when the box height changes', async () => {
      installRecordingResizeObserver()
      const { box, setHeight } = boxOfChangingHeight(150)
      render(
        <KpiNumber
          data={[{ 'Metrics.engineers': 604 }]}
          chartConfig={valueConfig}
          displayConfig={{}}
        />,
        { container: box }
      )
      await waitFor(() => expect(screen.getByText('604').style.fontSize).toBe('30px'))

      setHeight(260)
      act(() => RecordingResizeObserver.resizeConnectedTargets())
      await waitFor(() => expect(screen.getByText('604').style.fontSize).not.toBe('30px'))

      setHeight(150)
      act(() => RecordingResizeObserver.resizeConnectedTargets())
      await waitFor(() => expect(screen.getByText('604').style.fontSize).toBe('30px'))
    })
  })

  describe('KpiDelta', () => {
    it('keeps the latest value as the headline and puts the delta beside it', () => {
      render(
        <KpiDelta
          data={series}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'compact', decimals: 0 }}
        />
      )
      expect(screen.getByText('140').style.fontSize).toBe('30px')
      expect(screen.getByText(/-12\.5%/)).toBeInTheDocument()
    })

    it('renders the before/after pair when showBaseline is on', () => {
      render(
        <KpiDelta
          data={series}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'compact', showBaseline: true, decimals: 0 }}
        />
      )
      expect(screen.getByText('160 → 140')).toBeInTheDocument()
    })

    it('omits the before/after pair by default', () => {
      render(
        <KpiDelta
          data={series}
          chartConfig={valueConfig}
          displayConfig={{ layout: 'compact', decimals: 0 }}
        />
      )
      expect(screen.queryByText('160 → 140')).not.toBeInTheDocument()
    })

    it('uses the compact layout when the box is shorter than the default layout needs', async () => {
      render(
        <KpiDelta
          data={series}
          chartConfig={valueConfig}
          displayConfig={{ decimals: 0 }}
        />,
        { container: boxOfHeight(160) }
      )
      await waitFor(() => expect(screen.getByText('140').style.fontSize).toBe('30px'))
    })

    it('keeps the auto layout at a pixel height in a box that has no set height', async () => {
      const { container } = render(
        <KpiDelta
          data={series}
          chartConfig={valueConfig}
          displayConfig={{ decimals: 0 }}
          height={150}
        />,
        { container: boxOfHeight(150) }
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(container.firstElementChild).toHaveStyle({ height: '150px' })
      expect(screen.getByText('140').style.fontSize).not.toBe('30px')
    })

    it('switches between the compact and the default layout when the box height changes', async () => {
      installRecordingResizeObserver()
      const { box, setHeight } = boxOfChangingHeight(150)
      render(
        <KpiDelta
          data={series}
          chartConfig={valueConfig}
          displayConfig={{ decimals: 0 }}
        />,
        { container: box }
      )
      await waitFor(() => expect(screen.getByText('140').style.fontSize).toBe('30px'))

      setHeight(260)
      act(() => RecordingResizeObserver.resizeConnectedTargets())
      await waitFor(() => expect(screen.getByText('140').style.fontSize).not.toBe('30px'))

      setHeight(150)
      act(() => RecordingResizeObserver.resizeConnectedTargets())
      await waitFor(() => expect(screen.getByText('140').style.fontSize).toBe('30px'))
    })
  })
})
