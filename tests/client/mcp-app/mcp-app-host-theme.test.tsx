import React from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const mockApp: {
  callServerTool: ReturnType<typeof vi.fn>
  getHostContext: ReturnType<typeof vi.fn>
  onhostcontextchanged?: (context: any) => void
} = {
  callServerTool: vi.fn(),
  getHostContext: vi.fn(),
}

vi.mock('@modelcontextprotocol/ext-apps/react', () => ({
  useApp: ({ onAppCreated }: { onAppCreated?: (app: typeof mockApp) => void }) => {
    const [app, setApp] = React.useState<typeof mockApp | null>(null)
    React.useEffect(() => {
      onAppCreated?.(mockApp)
      setApp(mockApp)
    }, [])
    return { app, isConnected: app !== null, error: null }
  },
}))

import { McpApp } from '../../../src/mcp-app/mcp-app'

function rootVariables(names: string[]) {
  return Object.fromEntries(names.map(name => [name, document.documentElement.style.getPropertyValue(name)]))
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  mockApp.getHostContext.mockReset()
  mockApp.onhostcontextchanged = undefined
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('style')
  document.head.querySelectorAll('style').forEach(element => element.remove())
})

it('takes the dark theme text color when the connection sends a dark host theme with a background only on a light system', () => {
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList)
  mockApp.getHostContext.mockReturnValue({ theme: 'dark', styles: { variables: { '--color-background-primary': '#121212' } } })

  render(<McpApp />)

  expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  expect(rootVariables(['--dc-surface', '--dc-text'])).toEqual({ '--dc-surface': '#121212', '--dc-text': '' })
})

it('replaces the font CSS of the connection when a host context change sends other font CSS', () => {
  const fontA = '@font-face { font-family: "Host A"; src: url(data:font/woff2;base64,AA==); }'
  const fontB = '@font-face { font-family: "Host B"; src: url(data:font/woff2;base64,BB==); }'
  mockApp.getHostContext.mockReturnValue({ theme: 'light', styles: { variables: { '--font-sans': '"Host A"' }, css: { fonts: fontA } } })
  render(<McpApp />)

  mockApp.getHostContext.mockReturnValue({ theme: 'light', styles: { variables: { '--font-sans': '"Host B"' }, css: { fonts: fontB } } })
  act(() => mockApp.onhostcontextchanged?.({ styles: { variables: { '--font-sans': '"Host B"' }, css: { fonts: fontB } } }))

  expect(rootVariables(['--font-sans'])).toEqual({ '--font-sans': '"Host B"' })
  expect(document.getElementById('__mcp-host-fonts')?.textContent).toBe(fontB)
})
