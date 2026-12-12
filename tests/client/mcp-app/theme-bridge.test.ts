import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@modelcontextprotocol/ext-apps', () => ({
  applyDocumentTheme: vi.fn(),
  applyHostStyleVariables: vi.fn(),
  applyHostFonts: vi.fn(),
}))

import { applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import { applyFixedTheme, applyHostContext } from '../../../src/mcp-app/theme-bridge'
import { getTheme } from '../../../src/client/theme'

const hostContext = {
  theme: 'dark' as const,
  styles: {
    variables: { '--color-text-primary': '#ffffff' },
    css: { fonts: '@font-face { font-family: Host; }' },
  },
  safeAreaInsets: { top: 1, right: 2, bottom: 3, left: 4 },
}

describe('theme bridge', () => {
  beforeEach(() => {
    vi.mocked(applyDocumentTheme).mockClear()
    vi.mocked(applyHostStyleVariables).mockClear()
    vi.mocked(applyHostFonts).mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('style')
    document.body.removeAttribute('style')
  })

  it('applies the host theme, colors, fonts and insets by default', () => {
    applyHostContext(hostContext as any)

    expect(applyDocumentTheme).toHaveBeenCalledExactlyOnceWith('dark')
    expect(applyHostStyleVariables).toHaveBeenCalledExactlyOnceWith({ '--color-text-primary': '#ffffff' })
    expect(applyHostFonts).toHaveBeenCalledExactlyOnceWith('@font-face { font-family: Host; }')
    expect(document.body.style.padding).toBe('1px 2px 3px 4px')
  })

  it('applies only the host fonts and insets when the host colors are off', () => {
    applyHostContext(hostContext as any, { hostColors: false })

    expect(applyDocumentTheme).not.toHaveBeenCalled()
    expect(applyHostStyleVariables).not.toHaveBeenCalled()
    expect(applyHostFonts).toHaveBeenCalledExactlyOnceWith('@font-face { font-family: Host; }')
    expect(document.body.style.padding).toBe('1px 2px 3px 4px')
  })

  it('sets the theme attribute and the color scheme of the fixed theme', () => {
    applyFixedTheme('light')

    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(document.documentElement.style.colorScheme).toBe('light')
  })
  it('makes the client theme light when the fixed theme is light on a dark system', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList)

    applyFixedTheme('light')

    expect(getTheme()).toBe('light')
  })
})
