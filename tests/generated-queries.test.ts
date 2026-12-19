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
  it('counts the same parents with or without an unused join on the child', async () => {
    const parents = [{ id: 1, org: 1 }, { id: 2, org: 1 }, { id: 3, org: 2 }, { id: 4, org: 1 }]
    const children = [
      { id: 1, org: 1, alpha_id: 1 }, { id: 2, org: 1, alpha_id: 1 },
      { id: 3, org: 2, alpha_id: 2 }, { id: 4, org: 1, alpha_id: 3 }, { id: 5, org: 1, alpha_id: null }
    ]
    const visible = new Set(parents.filter(row => row.org === 1).map(row => row.id))
    const linked = children.filter(row => row.org === 1 && row.alpha_id !== null && visible.has(row.alpha_id))
    const collection = { kind: 'hasMany', declaredOn: 'parent', join: 'left', keyIsDimension: true, prefix: '' } as const
    for (const unused of [false, true]) {
      await expectRightTotals({
        seed: 0,
        cubes: [{ name: 'Alpha', rows: parents }, { name: 'Beta', rows: children }, { name: 'Gamma', rows: [] }]
          .map(cube => ({ ...cube, declaresKey: true, compositeKey: false })),
        links: [
          { ...collection, parent: 'Alpha', child: 'Beta', junction: [], declareInverseLookup: true },
          ...unused ? [{ ...collection, parent: 'Beta', child: 'Gamma', junction: [] }] : []
        ],
        query: { dimensions: [], measures: ['Alpha.count', 'Beta.count'] },
        expectedRows: [{ 'Alpha.count': visible.size, 'Beta.count': linked.length }]
      })
    }
  })

  it('checks the measured records when a filter can match a missing link', async () => {
    await expectRightTotals({ ...generateCase(115), expectedRows: [{ 'Alpha.ratio': 8.5 }] })
  })

  it('keeps qualifying links even when their optional endpoint is missing', async () => {
    await expectRightTotals({ ...generateCase(1783), expectedRows: [
      { 'Delta.id': 3, 'Gamma.id': 7, 'Delta.withOther': 9, 'Delta.max': 0 },
      ...[1, 4, 5].map(id => ({ 'Delta.id': null, 'Gamma.id': id, 'Delta.withOther': 0, 'Delta.max': null }))
    ] })
  })

  it('keeps distinct junctions between three cubes separate', async () => {
    // Only Beta (3, 1) links to a visible Alpha. Its Alpha (4) links only to
    // a Gamma in another organisation, so the formula has no visible input.
    await expectRightTotals({ ...generateCase(1891), expectedRows: [{
      'Beta.id': 3, 'Gamma.beta_part': null, 'Alpha.custom': 7,
      'Alpha.count': 1, 'Beta.formula': 4, 'Gamma.formula': 0
    }] })
  })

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
