import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import ResultsHeader from '../../../../src/client/components/AnalysisBuilder/AnalysisResultsHeader'
import { CubeFeaturesProvider } from '../../../../src/client/providers/CubeFeaturesProvider'

it.each([
  { shiftClickCacheBypass: undefined, title: 'Click to refresh and bypass cache', bustCache: true },
  { shiftClickCacheBypass: true, title: 'Click to refresh and bypass cache', bustCache: true },
  { shiftClickCacheBypass: false, title: 'Refresh', bustCache: false }
])('should refresh analysis results with Shift-click bypass $shiftClickCacheBypass', ({
  shiftClickCacheBypass, title, bustCache
}) => {
  const onRefreshClick = vi.fn()
  const noop = () => {}
  render(
    <CubeFeaturesProvider features={{ shiftClickCacheBypass }}>
      <ResultsHeader
        summary={{
          executionResults: [{ count: 1 }], executionStatus: 'success', totalRowCount: 1,
          resultsStale: false, executionError: null, debugDataPerQuery: []
        }}
        toolbar={{
          displayLimit: 20, shareButtonState: 'idle', canShare: false, onRefreshClick, canRefresh: true,
          isRefreshing: false, showCacheBustIndicator: true, setIsHoveringRefresh: noop, canClear: false,
          setIsClearConfirmOpen: noop, setShowDebug: noop, setShowSchema: noop
        }}
        display={{
          activeView: 'chart', showDebug: false, showSchema: false, enableAI: false,
          isFunnelMode: false, showSchemaDiagram: false
        }}
      />
    </CubeFeaturesProvider>
  )
  const button = screen.getByTitle(title)
  fireEvent.click(button)
  fireEvent.click(button, { shiftKey: true })
  expect(onRefreshClick).toHaveBeenCalledTimes(2)
  expect(onRefreshClick).toHaveBeenNthCalledWith(1, { bustCache: false })
  expect(onRefreshClick).toHaveBeenNthCalledWith(2, { bustCache })
})
