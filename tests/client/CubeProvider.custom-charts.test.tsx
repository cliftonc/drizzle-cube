import type { ChartDefinition } from '../../src/client/charts/chartPlugin'
import { customChartMap } from '../../src/client/charts/chartComponentRegistry'
import { CubeProvider } from '../../src/client/providers'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { server } from '../client-setup/msw-server'

// React mounts a chart again when the component in the registry is a new
// object, so these tests compare the registered components by identity.

const apiUrl = 'https://cube.example.test/cube'

function PagedChart() {
  return <div>Paged</div>
}

function OtherChart() {
  return <div>Other</div>
}

const pagedChart: ChartDefinition = {
  type: 'pagedChart',
  label: 'Paged chart',
  config: { dropZones: [] },
  component: PagedChart,
}

const otherChart = (label: string): ChartDefinition => ({
  type: 'otherChart',
  label,
  config: { dropZones: [] },
  component: OtherChart,
})

function Harness({ charts }: { charts: ChartDefinition[] }) {
  return (
    <CubeProvider apiOptions={{ apiUrl }} customCharts={charts}>
      <div />
    </CubeProvider>
  )
}

beforeEach(() => {
  server.use(http.get(`${apiUrl}/meta`, () => HttpResponse.json({ cubes: [] })))
})

afterEach(() => {
  cleanup()
})

test('keeps the registered component of a custom chart whose definition stays the same', () => {
  const { rerender } = render(<Harness charts={[pagedChart, otherChart('Other')]} />)
  const paged = customChartMap.get('pagedChart')
  const other = customChartMap.get('otherChart')

  rerender(<Harness charts={[pagedChart, otherChart('Other, changed')]} />)

  expect(customChartMap.get('pagedChart')).toBe(paged)
  expect(customChartMap.get('otherChart')).not.toBe(other)
})

test('registers a custom chart again when its definition changes', () => {
  const { rerender } = render(<Harness charts={[pagedChart]} />)
  const paged = customChartMap.get('pagedChart')

  rerender(<Harness charts={[{ ...pagedChart }]} />)

  expect(customChartMap.get('pagedChart')).not.toBe(paged)
})

test('unregisters a custom chart that leaves the list', () => {
  const { rerender } = render(<Harness charts={[pagedChart, otherChart('Other')]} />)

  rerender(<Harness charts={[otherChart('Other')]} />)

  expect(customChartMap.has('pagedChart')).toBe(false)
  expect(customChartMap.has('otherChart')).toBe(true)
})

test('unregisters the custom charts when the provider unmounts', () => {
  const { unmount } = render(<Harness charts={[pagedChart, otherChart('Other')]} />)

  unmount()

  expect(customChartMap.has('pagedChart')).toBe(false)
  expect(customChartMap.has('otherChart')).toBe(false)
})
