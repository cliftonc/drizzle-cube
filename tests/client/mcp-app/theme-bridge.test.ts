import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyFallbackTheme, applyFixedTheme, applyHostContext } from '../../../src/mcp-app/theme-bridge'
import { getTheme } from '../../../src/client/theme'

const hostContext = {
  theme: 'dark' as const,
  styles: {
    variables: {
      '--color-text-primary': '#ffffff',
      '--font-sans': 'Host Sans, sans-serif',
      '--font-mono': 'Host Mono, monospace',
      '--font-weight-bold': '600',
      '--shadow-sm': '0 1px 2px #000',
    },
    css: { fonts: '@font-face { font-family: Host; }' },
  },
  safeAreaInsets: { top: 1, right: 2, bottom: 3, left: 4 },
}

function rootVariables(names: string[]) {
  return Object.fromEntries(names.map(name => [name, document.documentElement.style.getPropertyValue(name)]))
}

function hostFontFamilyRules() {
  const element = document.querySelector<HTMLStyleElement>('style[data-dc-mcp-app-host-font-families]')
  return Array.from(element?.sheet?.cssRules ?? [], rule => rule.cssText)
}

function addHostStylesheet() {
  const element = document.createElement('style')
  element.setAttribute('data-dc-mcp-app-stylesheet', '')
  element.textContent = ':root { --font-mono: Stylesheet Mono; }'
  document.head.appendChild(element)
}

function hostFontCss() {
  return document.getElementById('__mcp-host-fonts')?.textContent ?? null
}

function mockSystemTheme(dark: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ matches: dark && query.includes('dark') }) as MediaQueryList)
}

const colorVariables = ['--dc-surface', '--dc-surface-secondary', '--dc-text', '--dc-text-secondary', '--dc-text-muted', '--dc-border', '--dc-accent', '--color-background-primary', '--color-text-primary']

function headStyleAttributes() {
  return Array.from(document.head.querySelectorAll('style'), element => element.getAttributeNames())
}

describe('theme bridge', () => {
  beforeEach(() => {
    localStorage.removeItem('theme')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.removeItem('theme')
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('style')
    document.body.removeAttribute('style')
    document.head.querySelectorAll('style').forEach(element => element.remove())
  })

  it('applies the host theme, colors, fonts and insets by default', () => {
    applyHostContext(hostContext as any)

    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
    expect(rootVariables(['--color-text-primary', '--dc-text', '--font-sans', '--font-mono', '--font-weight-bold', '--shadow-sm'])).toEqual({
      '--color-text-primary': '#ffffff',
      '--dc-text': '#ffffff',
      '--font-sans': 'Host Sans, sans-serif',
      '--font-mono': 'Host Mono, monospace',
      '--font-weight-bold': '600',
      '--shadow-sm': '0 1px 2px #000',
    })
    expect(hostFontCss()).toBe('@font-face { font-family: Host; }')
    expect(document.body.style.padding).toBe('1px 2px 3px 4px')
  })

  it('applies only the host font families, fonts and insets when the host colors are off', () => {
    applyHostContext(hostContext as any, { hostColors: false })

    expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    expect(hostFontFamilyRules()).toEqual([
      ':where(:root) { --font-sans: Host Sans, sans-serif; --font-mono: Host Mono, monospace; }',
    ])
    expect(rootVariables(['--font-sans', '--font-mono', '--font-weight-bold', '--shadow-sm', '--color-text-primary', '--dc-text'])).toEqual({
      '--font-sans': '',
      '--font-mono': '',
      '--font-weight-bold': '',
      '--shadow-sm': '',
      '--color-text-primary': '',
      '--dc-text': '',
    })
    expect(hostFontCss()).toBe('@font-face { font-family: Host; }')
    expect(document.body.style.padding).toBe('1px 2px 3px 4px')
  })

  it('puts the host font families and the font CSS before the host stylesheet when the host colors are off', () => {
    addHostStylesheet()

    applyHostContext(hostContext as any, { hostColors: false })

    expect(headStyleAttributes()).toEqual([
      ['data-dc-mcp-app-host-font-families'],
      ['id'],
      ['data-dc-mcp-app-stylesheet'],
    ])
  })

  it('puts the host font CSS before the host stylesheet when the host colors are on', () => {
    addHostStylesheet()

    applyHostContext({ styles: { css: { fonts: '@font-face { font-family: Host; }' } } })

    expect(headStyleAttributes()).toEqual([['id'], ['data-dc-mcp-app-stylesheet']])
  })

  it('replaces the host font CSS when the host sends other font CSS after the connection', () => {
    const fontA = '@font-face { font-family: "Host A"; src: url(data:font/woff2;base64,AA==); }'
    const fontB = '@font-face { font-family: "Host B"; src: url(data:font/woff2;base64,BB==); }'

    applyHostContext({ styles: { variables: { '--font-sans': '"Host A"' }, css: { fonts: fontA } } } as any)
    applyHostContext({ styles: { variables: { '--font-sans': '"Host B"' }, css: { fonts: fontB } } } as any)

    expect(rootVariables(['--font-sans'])).toEqual({ '--font-sans': '"Host B"' })
    expect(Array.from(document.head.querySelectorAll('style'), element => element.textContent)).toEqual([fontB])
  })

  it('replaces the host font CSS when the host colors are off', () => {
    applyHostContext({ styles: { css: { fonts: '@font-face { font-family: A; }' } } }, { hostColors: false })
    applyHostContext({ styles: { css: { fonts: '@font-face { font-family: B; }' } } }, { hostColors: false })

    expect(Array.from(document.head.querySelectorAll('style'), element => element.textContent)).toEqual(['@font-face { font-family: B; }'])
  })

  it('updates the one host font family rule when the host context changes', () => {
    applyHostContext(hostContext as any, { hostColors: false })
    applyHostContext({ styles: { variables: { '--font-mono': 'Other Mono, monospace' } } } as any, { hostColors: false })

    expect(headStyleAttributes()).toEqual([['data-dc-mcp-app-host-font-families'], ['id']])
    expect(hostFontFamilyRules()).toEqual([
      ':where(:root) { --font-sans: Host Sans, sans-serif; --font-mono: Other Mono, monospace; }',
    ])
  })

  it('ignores a host font family that would add a rule or an important flag', () => {
    applyHostContext({
      styles: {
        variables: {
          '--font-sans': 'Host Sans } body { color: red',
          '--font-mono': 'Host Mono !important',
        },
      },
    } as any, { hostColors: false })

    expect(hostFontFamilyRules()).toEqual([':where(:root) { }'])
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

  it('makes the client theme light when a light host runs on a dark system', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList)

    applyHostContext({ theme: 'light' })

    expect(getTheme()).toBe('light')
  })

  it('takes the dark theme colors that a dark host does not send on a light system', () => {
    mockSystemTheme(false)
    applyFallbackTheme()

    applyHostContext({ theme: 'dark', styles: { variables: { '--color-background-primary': '#121212' } } } as any)

    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(rootVariables(colorVariables)).toEqual({
      '--dc-surface': '#121212',
      '--dc-surface-secondary': '',
      '--dc-text': '',
      '--dc-text-secondary': '',
      '--dc-text-muted': '',
      '--dc-border': '',
      '--dc-accent': '',
      '--color-background-primary': '#121212',
      '--color-text-primary': '',
    })
  })

  it('removes the dark fallback colors when a light host sends no variables on a dark system', () => {
    mockSystemTheme(true)
    applyFallbackTheme()

    applyHostContext({ theme: 'light' })

    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(rootVariables(colorVariables)).toEqual(Object.fromEntries(colorVariables.map(name => [name, ''])))
  })

  it('removes the dark host text color when the host changes to a light theme with a background only', () => {
    mockSystemTheme(false)
    applyFallbackTheme()

    applyHostContext({ theme: 'dark', styles: { variables: { '--color-background-primary': '#121212', '--color-text-primary': '#ffffff' } } } as any)
    applyHostContext({ theme: 'light', styles: { variables: { '--color-background-primary': '#ffffff' } } } as any)

    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(rootVariables(colorVariables)).toEqual({
      '--dc-surface': '#ffffff',
      '--dc-surface-secondary': '',
      '--dc-text': '',
      '--dc-text-secondary': '',
      '--dc-text-muted': '',
      '--dc-border': '',
      '--dc-accent': '',
      '--color-background-primary': '#ffffff',
      '--color-text-primary': '',
    })
  })

  it('keeps the fallback colors when the host sends variables without a theme', () => {
    mockSystemTheme(false)
    applyFallbackTheme()

    applyHostContext({ styles: { variables: { '--color-background-primary': '#fafafa' } } } as any)

    expect(rootVariables(['--dc-surface', '--dc-text'])).toEqual({ '--dc-surface': '#fafafa', '--dc-text': '#1e293b' })
  })
})
