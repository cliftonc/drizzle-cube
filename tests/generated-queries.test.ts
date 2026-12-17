/**
 * Random queries over random cubes against totals worked out from the records.
 *
 * A failure prints a small case with the same problem, as SQL and as data. Add the data to
 * helpers/generated-cases.json under a name that says what is right, so it stays checked.
 * To look for new problems, run other seeds:
 * GENERATED_QUERIES=<first seed>:<count> npm run test:sqlite -- generated-queries
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { getTestDatabaseType } from './helpers/test-database'
import { describeCase, findProblem, generateCase, shrink, type GeneratedCase } from './helpers/generated-queries'

const [first, count] = (process.env.GENERATED_QUERIES ?? '1:2000').split(':').map(Number)
const BATCH = 500
const cases: Record<string, GeneratedCase> = JSON.parse(readFileSync(new URL('./helpers/generated-cases.json', import.meta.url), 'utf8'))

async function expectRightTotals(generated: GeneratedCase): Promise<void> {
  const problem = await findProblem(generated)
  if (problem) expect.fail(`${problem.kind}\n${problem.detail}\n${await describeCase(generated)}\n${JSON.stringify(generated)}`)
}

// The cases have a SQLite database of their own, so one engine's run is enough
describe.skipIf(getTestDatabaseType() !== 'sqlite')('Generated queries', () => {
  it.each(Object.entries(cases))('%s', async (_name, generated) => {
    await expectRightTotals(generated)
  })

  it.each(Array.from({ length: Math.ceil(count / BATCH) }, (_, index) => first + index * BATCH))('should give the totals of the records from seed %i', async start => {
    let answered = 0
    for (let seed = start; seed < Math.min(start + BATCH, first + count); seed++) {
      const generated = generateCase(seed)
      const problem = await findProblem(generated)
      if (!problem) answered++
      if (!problem || problem.kind === 'refused') continue
      await expectRightTotals(await shrink(generated, problem.kind))
    }
    expect(answered).toBeGreaterThan(Math.min(BATCH, first + count - start) * 0.9)
  }, 120_000)
})
