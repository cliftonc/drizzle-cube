/** An ISO 8601 duration such as `P7D`, `P1W`, `PT90M` or `P1DT12H`, read in one place for client and server. */

export interface IsoDuration {
  years: number
  months: number
  days: number
  hours: number
  minutes: number
  seconds: number
}

const ISO_DURATION = /^P(?=\d|T\d)(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/

/** The duration's parts, with weeks as days, or undefined when it is not an ISO 8601 duration. */
export function parseIsoDuration(duration: string): IsoDuration | undefined {
  const match = ISO_DURATION.exec(duration)
  if (!match) return undefined
  const [years, months, weeks, days, hours, minutes, seconds] = match.slice(1).map(part => Number(part ?? 0))
  return { years, months, days: weeks * 7 + days, hours, minutes, seconds }
}
