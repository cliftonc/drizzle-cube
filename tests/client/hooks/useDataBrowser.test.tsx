import React from 'react'
import { describe, it, expect } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { createHookWrapper } from '../../client-setup/test-utils'
import { DataBrowserStoreProvider } from '../../../src/client/stores/dataBrowserStore'
import { useDataBrowser } from '../../../src/client/hooks/useDataBrowser'

describe('useDataBrowser', () => {
  it('leaves a filter out of the query until it has a value', () => {
    const { wrapper: CubeWrapper } = createHookWrapper()
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <CubeWrapper>
        <DataBrowserStoreProvider>{children}</DataBrowserStoreProvider>
      </CubeWrapper>
    )
    const { result } = renderHook(() => useDataBrowser(), { wrapper })

    act(() => {
      result.current.selectCube('Employees', ['Employees.name'])
      result.current.setFilters([{ member: 'Employees.name', operator: 'equals', values: [] }])
    })
    expect(result.current.query).toMatchObject({ dimensions: ['Employees.name'] })
    expect(result.current.query?.filters).toBeUndefined()

    const chosen = { member: 'Employees.name', operator: 'equals' as const, values: ['Alex Chen'] }
    act(() => result.current.setFilters([chosen]))
    expect(result.current.query?.filters).toEqual([chosen])
  })
})
