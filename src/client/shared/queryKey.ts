/**
 * Writes a value as text that is the same for equal content, whatever order
 * its object keys are in. The keys of a query's `order` keep theirs: the first
 * one is the main sort.
 */
export function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>()

  const stringify = (input: unknown, keepKeyOrder = false): string => {
    if (input === null || typeof input !== 'object') {
      return JSON.stringify(input)
    }

    if (seen.has(input as object)) {
      return '"[Circular]"'
    }
    seen.add(input as object)

    if (Array.isArray(input)) {
      return `[${input.map((item) => stringify(item)).join(',')}]`
    }

    const record = input as Record<string, unknown>
    const keys = keepKeyOrder ? Object.keys(record) : Object.keys(record).sort()
    const props = keys.map((key) => `${JSON.stringify(key)}:${stringify(record[key], key === 'order')}`)
    return `{${props.join(',')}}`
  }

  return stringify(value)
}
