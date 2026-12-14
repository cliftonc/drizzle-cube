/**
 * Bridge MCP host CSS variables to drizzle-cube dc-* theme variables.
 *
 * MCP hosts provide variables like --color-background-primary.
 * Drizzle-cube charts use --dc-surface, --dc-text, etc.
 * This bridge maps between the two systems.
 */

import {
  applyDocumentTheme,
  applyHostStyleVariables,
  applyHostFonts,
} from '@modelcontextprotocol/ext-apps'
import type { McpUiHostContext, McpUiStyles } from '@modelcontextprotocol/ext-apps'

/** Map MCP host CSS variables to drizzle-cube theme variables */
const HOST_TO_DC_MAP: Record<string, string> = {
  '--color-background-primary': '--dc-surface',
  '--color-background-secondary': '--dc-surface-secondary',
  '--color-text-primary': '--dc-text',
  '--color-text-secondary': '--dc-text-secondary',
  '--color-text-tertiary': '--dc-text-muted',
  '--color-border-primary': '--dc-border',
  '--color-border-secondary': '--dc-border',
  '--color-accent-primary': '--dc-accent',
  '--color-accent-secondary': '--dc-accent-hover',
  '--color-status-error': '--dc-error',
  '--color-status-success': '--dc-success',
  '--color-status-warning': '--dc-warning',
}

/**
 * Host variables that a fixed theme still takes. The host sends its font families as
 * variables, so the host fonts need them. Other host variables, such as font weights and
 * shadows, would override the same names in a host stylesheet.
 */
const HOST_FONT_FAMILY_VARIABLES = ['--font-sans', '--font-mono'] as const

/** The `<style>` element that the server adds for `McpAppConfig.stylesheet` */
const HOST_STYLESHEET_SELECTOR = 'style[data-dc-mcp-app-stylesheet]'
const HOST_FONT_FAMILIES_ATTRIBUTE = 'data-dc-mcp-app-host-font-families'

/**
 * Apply host context styling: theme, variables, fonts, safe area insets, and dc-* bridge.
 * With `hostColors: false` only the font families, the fonts and the safe area insets
 * apply, so a fixed app theme and a host stylesheet keep their colors.
 */
export function applyHostContext(
  ctx: McpUiHostContext,
  { hostColors = true }: { hostColors?: boolean } = {}
): void {
  if (hostColors && ctx.theme) {
    applyDocumentTheme(ctx.theme)
  }

  if (hostColors && ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables)
    // Bridge host variables to dc-* variables
    bridgeHostVariables()
  } else if (ctx.styles?.variables) {
    applyHostFontFamilies(ctx.styles.variables)
  }

  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts)
  }

  if (ctx.safeAreaInsets) {
    const { top, right, bottom, left } = ctx.safeAreaInsets
    document.body.style.padding = `${top}px ${right}px ${bottom}px ${left}px`
  }
}

/**
 * Set the host font families in a zero-specificity root rule before the host stylesheet,
 * so any root rule of the host stylesheet wins. An inline value would win over it. The
 * CSSOM parses each value on its own, so a value cannot add a rule or `!important`.
 */
function applyHostFontFamilies(variables: McpUiStyles): void {
  const rule = hostFontFamiliesRule()
  if (!rule) return
  for (const name of HOST_FONT_FAMILY_VARIABLES) {
    const value = variables[name]
    if (value !== undefined) {
      rule.style.setProperty(name, value)
    }
  }
}

/** Find or add the root rule of the host font families, before the host stylesheet */
function hostFontFamiliesRule(): CSSStyleRule | null {
  let element = document.querySelector<HTMLStyleElement>(`style[${HOST_FONT_FAMILIES_ATTRIBUTE}]`)
  if (!element) {
    element = document.createElement('style')
    element.setAttribute(HOST_FONT_FAMILIES_ATTRIBUTE, '')
    const hostStylesheet = document.querySelector(HOST_STYLESHEET_SELECTOR)
    if (hostStylesheet?.parentNode) {
      hostStylesheet.parentNode.insertBefore(element, hostStylesheet)
    } else {
      document.head.appendChild(element)
    }
  }
  const sheet = element.sheet
  if (!sheet) return null
  if (sheet.cssRules.length === 0) {
    sheet.insertRule(':where(:root) {}', 0)
  }
  const rule = sheet.cssRules[0]
  return rule instanceof CSSStyleRule ? rule : null
}

function bridgeHostVariables(): void {
  const root = document.documentElement
  const computedStyle = getComputedStyle(root)

  for (const [hostVar, dcVar] of Object.entries(HOST_TO_DC_MAP)) {
    const value = computedStyle.getPropertyValue(hostVar).trim()
    if (value) {
      root.style.setProperty(dcVar, value)
    }
  }
}

/**
 * Set sensible dc-* fallback variables so charts render well even without a host
 */
export function applyFallbackTheme(): void {
  const root = document.documentElement
  const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches

  if (isDark) {
    root.style.setProperty('--dc-surface', '#1a1a2e')
    root.style.setProperty('--dc-surface-secondary', '#16213e')
    root.style.setProperty('--dc-text', '#e0e0e0')
    root.style.setProperty('--dc-text-secondary', '#a0a0a0')
    root.style.setProperty('--dc-text-muted', '#707070')
    root.style.setProperty('--dc-border', '#2a2a4a')
    root.style.setProperty('--dc-accent', '#6366f1')
  } else {
    root.style.setProperty('--dc-surface', '#ffffff')
    root.style.setProperty('--dc-surface-secondary', '#f8fafc')
    root.style.setProperty('--dc-text', '#1e293b')
    root.style.setProperty('--dc-text-secondary', '#64748b')
    root.style.setProperty('--dc-text-muted', '#94a3b8')
    root.style.setProperty('--dc-border', '#e2e8f0')
    root.style.setProperty('--dc-accent', '#6366f1')
  }
}

/**
 * Keep the app in one theme, whatever the host theme. The `data-theme`
 * attribute selects the light or dark `--dc-*` values of the client theme.
 */
export function applyFixedTheme(theme: 'light' | 'dark'): void {
  const root = document.documentElement
  root.setAttribute('data-theme', theme)
  root.style.colorScheme = theme
}
