interface ArithmeticToken {
  text: string
  offset: number
}

const VALUE = /\{[\w.]+\}|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i
const VALUE_TOKEN = new RegExp('^(?:' + VALUE.source + ')$', 'i')
const PROMOTION_SUFFIX = ' * 1.0)'
const TOKEN = new RegExp(VALUE.source + String.raw`|\b(?:NULLIF|COALESCE)\b|\S`, 'gi')

function precedence(operator: string | undefined): number {
  if (operator === '*' || operator === '/') return 2
  if (operator === '+' || operator === '-') return 1
  return 0
}

export function promotePostgresValue(value: string): string {
  return '(' + value + PROMOTION_SUFFIX
}

/** Widen arithmetic operands before PostgreSQL evaluates each division numerator. */
export function promotePostgresDivision(template: string): string | undefined {
  if (/--|\/\*|\/\//.test(template)) return undefined

  const tokens = Array.from(template.matchAll(TOKEN), match => ({ text: match[0], offset: match.index }))
  const widened = new Set<ArithmeticToken>()
  let next = 0

  function readOperand(): ArithmeticToken[] | undefined {
    const token = tokens[next++]
    if (!token) return undefined
    if (VALUE_TOKEN.test(token.text)) return [token]
    if (token.text === '+' || token.text === '-') return readOperand()
    if (token.text === '(') {
      const inner = readExpression(1)
      return tokens[next++]?.text === ')' ? inner : undefined
    }
    if (!/^(?:NULLIF|COALESCE)$/i.test(token.text) || tokens[next++]?.text !== '(') return undefined

    if (!readExpression(1)) return undefined
    while (tokens[next]?.text === ',') {
      next++
      if (!readExpression(1)) return undefined
    }
    const close = tokens[next++]
    if (close?.text !== ')') return undefined
    // Keep function argument types intact, including the comparison in NULLIF.
    return [{ text: template.slice(token.offset, close.offset + 1), offset: token.offset }]
  }

  function readExpression(minPrecedence: number): ArithmeticToken[] | undefined {
    let left = readOperand()
    if (!left) return undefined
    while (precedence(tokens[next]?.text) >= minPrecedence) {
      const operator = tokens[next++].text
      const right = readExpression(precedence(operator) + 1)
      if (!right) return undefined
      if (operator === '/') {
        left.forEach(token => widened.add(token))
        left = [] // A division result is already fractional.
      } else {
        left.push(...right)
      }
    }
    return left
  }

  if (!readExpression(1) || next !== tokens.length) return undefined

  const insertions = [...widened].flatMap(({ text, offset }) => [
    { offset, text: '(' },
    { offset: offset + text.length, text: PROMOTION_SUFFIX }
  ]).sort((left, right) => left.offset - right.offset)

  let offset = 0
  let result = ''
  for (const insertion of insertions) {
    result += template.slice(offset, insertion.offset) + insertion.text
    offset = insertion.offset
  }
  return result + template.slice(offset)
}
