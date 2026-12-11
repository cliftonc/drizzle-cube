import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { loadCubes, ossieExport, ossieImport } from '../../../src/cli/commands/ossie'
import { SemanticLayerCompiler } from '../../../src/server'
import { allCubes } from './fixtures/cubes'

const fixtureModule = join(process.cwd(), 'tests/cli/ossie/fixtures/cubes.ts')
const temporary: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ossie-command-'))
  temporary.push(dir)
  return dir
}

describe('ossie command', () => {
  it('validates import arguments before reading files', async () => {
    await expect(ossieImport([])).rejects.toThrow('Missing required option --dialect')
    await expect(ossieImport(['--dialect', 'mysql', '-i', 'x', '--out', 'o'])).rejects.toThrow("Unsupported import dialect 'mysql'")
    await expect(ossieImport(['--dialect', 'postgres', '-i', 'x', '--out', 'o', '--security-column', 'org_id'])).rejects.toThrow('Both --security-column')
    await expect(ossieImport(['--dialect', 'postgres', '-i', 'x', '--out', 'o', '--security-column', 'org_id', '--security-context', 'org.id'])).rejects.toThrow('plain identifier')
  })

  it('validates export arguments', async () => {
    await expect(ossieExport(['--engine', 'postgres', '--name', 'm'])).rejects.toThrow('Missing required option --cubes')
    await expect(ossieExport(['--cubes', fixtureModule, '--engine', 'oracle', '--name', 'm'])).rejects.toThrow("Unsupported engine 'oracle'")
    await expect(ossieExport(['--cubes', fixtureModule, '--engine', 'postgres', '--name', 'm', '--security-context', '[1]'])).rejects.toThrow('JSON object')
  })

  it('exports a cube module to YAML on disk', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const output = join(tempDir(), 'model.ossie.yaml')
    await ossieExport(['--cubes', fixtureModule, '--engine', 'postgres', '--name', 'fixture_model', '--security-context', '{"organisationId":1}', '-o', output])
    expect(readFileSync(output, 'utf8')).toBe(readFileSync(join(process.cwd(), 'tests/fixtures/ossie/fixture-cubes.ossie.yaml'), 'utf8'))
  })

  it('imports a document, then --check passes on the written output', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const outDir = tempDir()
    const input = join(process.cwd(), 'tests/fixtures/ossie/tpcds.ossie.yaml')
    await ossieImport(['--dialect', 'postgres', '-i', input, '--out', outDir])
    await expect(ossieImport(['--dialect', 'postgres', '-i', input, '--out', outDir, '--check'])).resolves.toBeUndefined()
  })

  it('rejects an invalid document with every validation error', async () => {
    const input = join(tempDir(), 'bad.yaml')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(input, 'version: "0.3.0.dev0"\nname: m\ndatasets: []\n')
    await expect(ossieImport(['--dialect', 'postgres', '-i', input, '--out', tempDir()])).rejects.toThrow('datasets: must be a non-empty array')
  })

  it('reads cubes from a compiler only with a security context', async () => {
    const compiler = new SemanticLayerCompiler()
    for (const cube of allCubes) compiler.registerCube(cube)
    const modulePath = join(tempDir(), 'compiler.mjs')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(modulePath, 'export const compiler = globalThis.__ossieTestCompiler\n')
    Object.assign(globalThis, { __ossieTestCompiler: compiler })
    await expect(loadCubes(modulePath, 'compiler', undefined)).rejects.toThrow('--security-context')
    const cubes = await loadCubes(modulePath, 'compiler', { organisationId: 1 })
    expect(cubes.map((cube) => cube.name).sort()).toEqual(['Badges', 'Departments', 'Employees', 'OrderLines'])
  })

  it('explains a module with no usable export', async () => {
    const modulePath = join(tempDir(), 'empty.mjs')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(modulePath, 'export const nothing = 1\n')
    await expect(loadCubes(modulePath, undefined, undefined)).rejects.toThrow("no 'allCubes' or 'default' export")
  })

  it('writes JSON when asked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const output = join(tempDir(), 'model.json')
    await ossieExport(['--cubes', fixtureModule, '--engine', 'postgres', '--name', 'fixture_model', '--format', 'json', '-o', output])
    expect(parseYaml(readFileSync(output, 'utf8'))).toMatchObject({ name: 'fixture_model', version: '0.3.0.dev0' })
  })
})
