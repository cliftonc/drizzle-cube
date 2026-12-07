import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeGeneratedOutput } from '../../../src/cli/dbt/write-output'
import { emitOssieFiles, OSSIE_GENERATED_HEADER } from '../../../src/cli/ossie/emit'
import { readOssieDocument } from '../../../src/cli/ossie/generate'
import { normalizeOssieModel } from '../../../src/cli/ossie/normalize'
import type { OssieSecurityOption } from '../../../src/cli/ossie/types'
import type { OssieModel } from '../../../src/server/ossie/types'
import { ossieFixtures, readFixture } from './helpers'

const none: OssieSecurityOption = { kind: 'none' }

function load(name: string): OssieModel {
  return readOssieDocument(readFixture(name), name)
}

function listFiles(root: string, dir = root): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    return statSync(path).isDirectory() ? listFiles(root, path) : [relative(root, path)]
  }).sort()
}

function generate(model: OssieModel, security: OssieSecurityOption = none) {
  const normalized = normalizeOssieModel(model, { security })
  return { ...normalized, files: emitOssieFiles(normalized.cubes) }
}

const temporary: string[] = []
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ossie import', () => {
  it.each(['tpcds', 'flights', 'fixture-cubes', 'renamed-fields'])('matches the committed %s output byte-for-byte', (name) => {
    const { files } = generate(load(`${name}.ossie.yaml`))
    const expectedRoot = join(ossieFixtures, name, 'expected')
    expect(files.map((file) => file.path).sort()).toEqual(listFiles(expectedRoot))
    for (const file of files) expect(file.content, file.path).toBe(readFileSync(join(expectedRoot, file.path), 'utf8'))
  })

  it('splits a cross-dataset model metric into per-cube parts and a calculated measure', () => {
    const { cubes } = generate(load('tpcds.ossie.yaml'))
    const storeSales = cubes.find((cube) => cube.cubeName === 'store_sales')
    const customer = cubes.find((cube) => cube.cubeName === 'customer')
    expect(storeSales?.measures.find((measure) => measure.key === 'customer_lifetime_value')).toMatchObject({
      type: 'calculated',
      calculatedSql: '{customer_lifetime_value_part1} / {customer.customer_lifetime_value_part2}'
    })
    expect(customer?.measures.find((measure) => measure.key === 'customer_lifetime_value_part2')).toMatchObject({
      type: 'countDistinct',
      shown: false,
      meta: { ossie: { partOf: 'customer_lifetime_value' } }
    })
    expect(storeSales?.measures.find((measure) => measure.key === 'total_sales')).toMatchObject({ type: 'sum', meta: { ossie: { scope: 'model' } } })
  })

  it('keeps a composite primary key', () => {
    const { cubes } = generate(load('tpcds.ossie.yaml'))
    const keys = cubes.find((cube) => cube.cubeName === 'store_sales')?.dimensions.filter((dimension) => dimension.primaryKey).map((dimension) => dimension.key)
    expect(keys).toEqual(['ss_item_sk', 'ss_ticket_number'])
  })

  it('warns instead of silently dropping what it cannot generate', () => {
    const codes = generate(load('tpcds.ossie.yaml')).warnings.map((warning) => warning.code)
    expect(codes.filter((code) => code === 'window_metric_skipped')).toHaveLength(3)
    expect(codes).toEqual(expect.arrayContaining(['untyped_fields', 'no_security', 'foreign_extensions_dropped']))
  })

  it('emits a tenant filter when the dataset has the security column', () => {
    const { cubes, files } = generate(load('fixture-cubes.ossie.yaml'), { kind: 'filter', columnName: 'organisation_id', contextProperty: 'tenantId' })
    expect(cubes.every((cube) => cube.security.kind === 'filter')).toBe(true)
    expect(files.find((file) => file.path === 'cubes/employees.ts')?.content).toContain("ctx.securityContext['tenantId']")
  })

  it('falls back to a throwing TODO stub when the security column is missing', () => {
    const { cubes, warnings, files } = generate(load('tpcds.ossie.yaml'), { kind: 'filter', columnName: 'organisation_id', contextProperty: 'organisationId' })
    expect(cubes.every((cube) => cube.security.kind === 'todo')).toBe(true)
    expect(warnings.filter((warning) => warning.code === 'security_column_missing')).toHaveLength(5)
    expect(files.find((file) => file.path === 'cubes/item.ts')?.content).toContain('throw new Error(\'TODO: add a tenant filter')
  })

  it('skips a dataset with a SQL source and the relationships into it', () => {
    const model = load('tpcds.ossie.yaml')
    const customer = model.datasets.find((dataset) => dataset.name === 'customer')
    if (customer) customer.source = 'SELECT * FROM customer'
    const { cubes, warnings } = generate(model)
    expect(cubes.map((cube) => cube.cubeName)).not.toContain('customer')
    expect(warnings.map((warning) => warning.code)).toEqual(expect.arrayContaining(['unsupported_source', 'relationship_skipped']))
    expect(cubes.find((cube) => cube.cubeName === 'store_sales')?.joins.map((join) => join.targetCube)).not.toContain('customer')
  })

  it('--check reports a removed dataset as drift', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ossie-import-'))
    temporary.push(outDir)
    const write = (model: OssieModel, check: boolean) => writeGeneratedOutput(generate(model).files, { outDir, dryRun: false, check, force: false, header: OSSIE_GENERATED_HEADER, label: 'ossie import' })
    const model = load('tpcds.ossie.yaml')
    await write(model, false)
    await expect(write(model, true)).resolves.toBeDefined()
    model.datasets = model.datasets.filter((dataset) => dataset.name !== 'store')
    await expect(write(model, true)).rejects.toThrow('stale: cubes/store.ts')
  })
})
