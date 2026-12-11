/** Whether a value is empty or contains a null byte and cannot be used in a filter. */
export function isDiscardedFilterValue(value: unknown): boolean {
  return value === null || value === undefined || value === '' ||
    (typeof value === 'string' && value.includes('\x00'))
}
