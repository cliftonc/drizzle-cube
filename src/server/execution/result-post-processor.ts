/**
 * ResultPostProcessor — post-processes raw query result rows before they are
 * returned: normalises time-dimension date values via the database adapter and
 * applies time-series gap filling. Extracted from QueryExecutor.
 */

import type { Cube, SemanticQuery } from '../types/index.js'
import type { DatabaseAdapter } from '../adapters/base-adapter.js'
import { applyServerGapFilling } from '../gap-filler.js'

/**
 * A date from a time that the database returns as text, such as Postgres's
 * '2026-01-01 00:00:00-05'. Without an offset the time is UTC. Other values stay
 * as they are.
 */
function parseTimeText(value: unknown): unknown {
  const parts = typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:Z|([+-]\d{2}):?(\d{2})?)?$/.exec(value)
  if (!parts) return value
  const [, date, time, hours, minutes = '00'] = parts
  return new Date(`${date}T${time}${hours ? `${hours}:${minutes}` : 'Z'}`)
}

/**
 * Normalise time-dimension values in result rows and apply gap filling.
 *
 * @param data Raw rows from the database executor
 * @param query The semantic query (for timeDimensions + measures)
 * @param databaseAdapter Adapter used to convert engine-specific date results
 * @param cubes Cube definitions, for each time dimension's `fillMissingDates`
 * @param fillByDefault Gap-fill time dimensions neither the query nor the cube configures
 */
export function postProcessResultRows(
  data: unknown,
  query: SemanticQuery,
  databaseAdapter: DatabaseAdapter,
  cubes?: Map<string, Cube>,
  fillByDefault = false
): Record<string, unknown>[] {
  // Process time dimension results
  const mappedData = Array.isArray(data) ? data.map(row => {
    const mappedRow = { ...row }
    if (query.timeDimensions) {
      for (const timeDim of query.timeDimensions) {
        if (timeDim.dimension in mappedRow) {
          mappedRow[timeDim.dimension] =
            databaseAdapter.convertTimeDimensionResult(parseTimeText(mappedRow[timeDim.dimension]))
        }
      }
    }
    return mappedRow
  }) : [data]

  // Apply gap filling for time series if requested
  return applyServerGapFilling(mappedData, query, cubes, fillByDefault)
}
