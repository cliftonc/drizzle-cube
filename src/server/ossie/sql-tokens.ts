/**
 * A small, lossless SQL tokenizer for Ossie expressions.
 *
 * Joining every token's `text` reproduces the input exactly. It knows just
 * enough SQL to tell identifiers from keywords, function names, string
 * literals and parameters. It is not a parser; callers use it to find and
 * rewrite column references.
 */

export type SqlTokenKind = 'word' | 'quoted' | 'string' | 'number' | 'param' | 'space' | 'punct'

export interface SqlToken {
  kind: SqlTokenKind
  text: string
  /** Identifier value: unquoted text for `word`, unescaped text for `quoted`. */
  value: string
}

const WORD_START = /[A-Za-z_]/
const WORD_PART = /[A-Za-z0-9_$]/

function readDelimited(input: string, start: number, close: string): number {
  let index = start + 1
  while (index < input.length) {
    if (input[index] === close) {
      if (input[index + 1] === close) {
        index += 2
        continue
      }
      return index + 1
    }
    index += 1
  }
  return input.length
}

function readWhile(input: string, start: number, pattern: RegExp): number {
  let index = start
  while (index < input.length && pattern.test(input[index] ?? '')) index += 1
  return index
}

function unescapeQuoted(text: string): string {
  const quote = text[0] ?? '"'
  const body = text.endsWith(quote) && text.length > 1 ? text.slice(1, -1) : text.slice(1)
  return body.split(`${quote}${quote}`).join(quote)
}

export function tokenizeSql(input: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let index = 0
  while (index < input.length) {
    const char = input[index] ?? ''
    let end: number
    let kind: SqlTokenKind
    if (/\s/.test(char)) {
      end = readWhile(input, index, /\s/)
      kind = 'space'
    } else if (char === "'") {
      end = readDelimited(input, index, "'")
      kind = 'string'
    } else if (char === '"' || char === '`') {
      end = readDelimited(input, index, char)
      kind = 'quoted'
    } else if (WORD_START.test(char)) {
      end = readWhile(input, index, WORD_PART)
      kind = 'word'
    } else if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(input[index + 1] ?? ''))) {
      end = readWhile(input, index, /[0-9.eE]/)
      kind = 'number'
    } else if (char === '$' && /[0-9]/.test(input[index + 1] ?? '')) {
      end = readWhile(input, index + 1, /[0-9]/)
      kind = 'param'
    } else if (char === '?') {
      end = index + 1
      kind = 'param'
    } else if (char === ':' && input[index + 1] === ':') {
      end = index + 2
      kind = 'punct'
    } else {
      end = index + 1
      kind = 'punct'
    }
    const text = input.slice(index, end)
    tokens.push({ kind, text, value: kind === 'quoted' ? unescapeQuoted(text) : text })
    index = end
  }
  return tokens
}

/** SQL words that are never column references in an Ossie expression. */
const KEYWORDS = new Set([
  'all', 'and', 'any', 'as', 'asc', 'between', 'both', 'by', 'case', 'cast', 'current', 'current_date',
  'current_time', 'current_timestamp', 'day', 'desc', 'distinct', 'else', 'end', 'escape', 'except', 'exists', 'extract',
  'false', 'filter', 'first', 'following', 'for', 'from', 'group', 'having', 'hour', 'ilike', 'in', 'interval',
  'is', 'last', 'leading', 'like', 'limit', 'minute', 'month', 'not', 'null', 'nulls', 'on', 'or', 'order', 'over',
  'partition', 'preceding', 'quarter', 'range', 'row', 'rows', 'second', 'select', 'similar', 'some', 'then',
  'to', 'trailing', 'true', 'unbounded', 'union', 'unknown', 'week', 'when', 'where', 'within', 'year', 'zone',
  'date', 'time', 'timestamp', 'varchar', 'text', 'integer', 'int', 'bigint', 'decimal', 'numeric', 'double',
  'precision', 'float', 'real', 'boolean', 'char', 'character', 'varying', 'with', 'without', 'at', 'epoch', 'dow', 'doy'
])

function isSqlKeyword(word: string): boolean {
  return KEYWORDS.has(word.toLowerCase())
}

/** Index of the next token that is not whitespace, or -1. */
export function nextSignificant(tokens: SqlToken[], from: number): number {
  for (let index = from; index < tokens.length; index += 1) {
    if (tokens[index]?.kind !== 'space') return index
  }
  return -1
}

/** Index of the previous token that is not whitespace, or -1. */
function previousSignificant(tokens: SqlToken[], from: number): number {
  for (let index = from; index >= 0; index -= 1) {
    if (tokens[index]?.kind !== 'space') return index
  }
  return -1
}

export function isIdentifierToken(token: SqlToken | undefined): token is SqlToken {
  return token !== undefined && (token.kind === 'quoted' || token.kind === 'word')
}

/** A reference to a column or member: one or more dotted identifier parts. */
export interface SqlReference {
  /** Token index range [start, end) covering the whole dotted reference. */
  start: number
  end: number
  parts: string[]
}

/**
 * Find column-like references: dotted identifier chains that are not keywords,
 * not function calls (`name(`) and not cast type names (`::type`). A bare
 * keyword counts as a reference when `isKnownName` says the model declares
 * it (a field called `date`, say).
 */
export function findReferences(tokens: SqlToken[], isKnownName: (name: string) => boolean = () => false): SqlReference[] {
  const references: SqlReference[] = []
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (!isIdentifierToken(token)) {
      index += 1
      continue
    }
    const { parts, end } = readDottedChain(tokens, index)
    const previous = tokens[previousSignificant(tokens, index - 1)]
    const following = tokens[nextSignificant(tokens, end)]
    const isCall = following?.text === '('
    const isCastType = previous?.text === '::'
    const isKeyword = parts.length === 1 && token.kind === 'word' && isSqlKeyword(token.value) && !isKnownName(token.value)
    if (!isCall && !isCastType && !isKeyword) references.push({ start: index, end, parts })
    index = end
  }
  return references
}

/** Text of tokens [start, end). */
export function joinTokens(tokens: SqlToken[], start: number, end: number): string {
  return tokens.slice(start, end).map((token) => token.text).join('')
}

/** Index of the `)` closing the `(` at `open`, or -1. */
export function matchingParen(tokens: SqlToken[], open: number): number {
  let depth = 0
  for (let index = open; index < tokens.length; index += 1) {
    const text = tokens[index]?.text
    if (text === '(') depth += 1
    if (text === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** The identifier parts of the dotted chain starting at `start`, and the index just past it. */
export function readDottedChain(tokens: SqlToken[], start: number): { parts: string[]; end: number } {
  const parts = [tokens[start]?.value ?? '']
  let end = start + 1
  while (tokens[end]?.text === '.' && isIdentifierToken(tokens[end + 1])) {
    parts.push(tokens[end + 1]?.value ?? '')
    end += 2
  }
  return { parts, end }
}

/** Quote an identifier for portable SQL only when it needs quoting. */
export function formatIdentifier(name: string): string {
  if (/^[a-z_][a-z0-9_]*$/.test(name) && !isSqlKeyword(name)) return name
  return `"${name.split('"').join('""')}"`
}

/**
 * Spell an Ossie name (field, metric, dataset) in an expression. Ossie names
 * are case-insensitive, so any plain identifier stays unquoted; source
 * column names use `formatIdentifier`, because the warehouse may fold case.
 */
export function formatName(name: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !isSqlKeyword(name)) return name
  return `"${name.split('"').join('""')}"`
}
