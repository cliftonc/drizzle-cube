import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { stringify as stringifyYaml } from 'yaml'
import type { OssieEngine } from '../../server/ossie/render-sql.js'
import type { OssieWarning } from '../../server/ossie/types.js'
import type { Cube } from '../../server/types/cube.js'
import type { SecurityContext } from '../../server/types/core.js'
import { isIdentifier } from '../dbt/naming.js'
import type { GenerationResult } from '../dbt/types.js'
import { generateFromOssie } from '../ossie/generate.js'
import type { OssieSecurityOption } from '../ossie/types.js'

const ENGINES: readonly OssieEngine[] = ['postgres', 'mysql', 'sqlite', 'singlestore', 'duckdb', 'databend', 'snowflake']

export function printOssieHelp(): void {
  console.log(`
drizzle-cube ossie — convert between drizzle-cube and Apache Ossie semantic models

Commands:
  drizzle-cube ossie export --cubes ./src/cubes/index.ts --engine postgres --name my_model [-o model.ossie.yaml]
  drizzle-cube ossie import -i model.ossie.yaml --dialect postgres --out ./src/cubes/generated [security]

Export options:
  --cubes <module>          Module exporting the cubes (a Cube[] or a SemanticLayerCompiler)
  --export <name>           Named export to read (default: allCubes, then default)
  --engine <engine>         ${ENGINES.join(' | ')} (renders SQL in that dialect)
  --name <name>             Ossie model name
  --description <text>      Ossie model description
  --security-context <json> Security context for cube sql() and cube-set resolution
  -o, --output <file>       Write to a file instead of stdout
  --format yaml|json        Output format (default: yaml)

  TypeScript cube modules load with Node's type stripping (Node 22.18+). If that
  fails, run the CLI through tsx: node --import tsx ./node_modules/.bin/drizzle-cube ossie export ...

Import options:
  -i, --input <file>        Ossie YAML or JSON document
  --dialect postgres        Target dialect (only postgres today)
  --out <dir>               Output directory for schema.ts, cubes/ and index.ts
  --security-column <column> --security-context <property>
                            Emit a tenant filter. Without them, or when a dataset lacks
                            the column, the cube's sql() throws a TODO error.
  --dry-run | --check | --force

See docs/ossie.md for the mapping and its limits.
`)
}

function printWarnings(warnings: Array<{ code: string; message: string; scope?: string }>): void {
  for (const warning of warnings) {
    console.error(`Warning [${warning.code}]${warning.scope ? ` ${warning.scope}` : ''}: ${warning.message}`)
  }
}

function requireValue(value: string | undefined, flag: string): string {
  if (!value) throw new Error(`Missing required option ${flag}.`)
  return value
}

// -----------------------------------------------------------------------------
// import
// -----------------------------------------------------------------------------

function importSecurity(column: string | undefined, context: string | undefined): OssieSecurityOption {
  if (column && context) {
    if (!isIdentifier(context)) throw new Error(`--security-context must be a plain identifier such as organisationId, got '${context}'.`)
    return { kind: 'filter', columnName: column, contextProperty: context }
  }
  if (column || context) throw new Error('Both --security-column and --security-context are required when configuring security filtering.')
  return { kind: 'none' }
}

function printImportSummary(result: GenerationResult): void {
  printWarnings(result.warnings.map((warning) => ({
    code: warning.code,
    message: warning.message,
    scope: [warning.modelName, warning.columnName].filter(Boolean).join('.')
  })))
  const write = result.writeResult
  console.log(`Generated ${result.files.length} files.`)
  console.log(`Creates: ${write.created.length}; updates: ${write.updated.length}; unchanged: ${write.unchanged.length}; deletes: ${write.deleted.length}; conflicts: ${write.conflicts.length}.`)
}

export async function ossieImport(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      input: { type: 'string', short: 'i' },
      dialect: { type: 'string' },
      out: { type: 'string' },
      'security-column': { type: 'string' },
      'security-context': { type: 'string' },
      'dry-run': { type: 'boolean' },
      check: { type: 'boolean' },
      force: { type: 'boolean' }
    }
  })
  const dialect = requireValue(values.dialect, '--dialect')
  if (dialect !== 'postgres') throw new Error(`Unsupported import dialect '${dialect}'. Only 'postgres' is supported.`)
  const inputPath = requireValue(values.input, '--input')
  const outDir = requireValue(values.out, '--out')
  const security = importSecurity(values['security-column'], values['security-context'])
  const result = await generateFromOssie({
    inputPath,
    dialect,
    outDir,
    security,
    dryRun: values['dry-run'] === true,
    check: values.check === true,
    force: values.force === true
  })
  printImportSummary(result)
}

// -----------------------------------------------------------------------------
// export
// -----------------------------------------------------------------------------

function isCube(value: unknown): value is Cube {
  return typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string' &&
    'sql' in value && typeof value.sql === 'function' && 'dimensions' in value && 'measures' in value
}

function isCubeArray(value: unknown): value is Cube[] {
  return Array.isArray(value) && value.length > 0 && value.every(isCube)
}

interface CubeSource {
  getAllCubes(securityContext: SecurityContext): Cube[]
}

function isCubeSource(value: unknown): value is CubeSource {
  return typeof value === 'object' && value !== null && 'getAllCubes' in value && typeof value.getAllCubes === 'function'
}

function parseSecurityContext(text: string | undefined): SecurityContext | undefined {
  if (text === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('--security-context must be a JSON object, e.g. \'{"organisationId":1}\'.')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('--security-context must be a JSON object.')
  return { ...parsed }
}

/** Load the cube list from a module export: a Cube[] or a SemanticLayerCompiler. */
export async function loadCubes(modulePath: string, exportName: string | undefined, securityContext: SecurityContext | undefined): Promise<Cube[]> {
  let loaded: unknown
  try {
    loaded = await import(pathToFileURL(resolve(modulePath)).href)
  } catch (error) {
    const hint = modulePath.endsWith('.ts')
      ? ' TypeScript modules need Node 22.18+ type stripping with explicit import extensions, or run the CLI through tsx: node --import tsx ./node_modules/.bin/drizzle-cube ossie export ...'
      : ''
    throw new Error(`Could not load '${modulePath}': ${error instanceof Error ? error.message : String(error)}.${hint}`, { cause: error })
  }
  if (typeof loaded !== 'object' || loaded === null) throw new Error(`'${modulePath}' did not load as a module.`)
  const exports = new Map(Object.entries(loaded))
  const names = exportName ? [exportName] : ['allCubes', 'default']
  for (const name of names) {
    const value = exports.get(name)
    if (isCubeArray(value)) return value
    if (isCubeSource(value)) {
      if (!securityContext) throw new Error(`Export '${name}' is a compiler; pass --security-context so its (possibly per-tenant) cube set can be resolved.`)
      return value.getAllCubes(securityContext)
    }
  }
  throw new Error(`'${modulePath}' has no ${names.map((name) => `'${name}'`).join(' or ')} export holding a Cube[] or a SemanticLayerCompiler. Use --export to name it.`)
}

export async function ossieExport(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      cubes: { type: 'string' },
      export: { type: 'string' },
      engine: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      'security-context': { type: 'string' },
      output: { type: 'string', short: 'o' },
      format: { type: 'string' }
    }
  })
  const modulePath = requireValue(values.cubes, '--cubes')
  const engineName = requireValue(values.engine, '--engine')
  const engine = ENGINES.find((candidate) => candidate === engineName)
  if (!engine) throw new Error(`Unsupported engine '${engineName}'. Use one of: ${ENGINES.join(', ')}.`)
  const name = requireValue(values.name, '--name')
  const format = values.format ?? 'yaml'
  if (format !== 'yaml' && format !== 'json') throw new Error(`--format must be yaml or json, got '${format}'.`)
  const securityContext = parseSecurityContext(values['security-context'])

  const cubes = await loadCubes(modulePath, values.export, securityContext)
  const { exportOssieModel } = await import('../../server/ossie/export.js')
  const { model, warnings } = exportOssieModel(cubes, { name, engine, description: values.description, securityContext })
  printWarnings(warnings.map((warning: OssieWarning) => ({
    code: warning.code,
    message: warning.message,
    scope: [warning.dataset, warning.member].filter(Boolean).join('.')
  })))
  const text = format === 'json' ? `${JSON.stringify(model, null, 2)}\n` : stringifyYaml(model, { lineWidth: 0 })
  if (values.output) {
    await writeFile(values.output, text)
    console.error(`Wrote ${model.datasets.length} datasets to ${values.output}.`)
  } else {
    process.stdout.write(text)
  }
}
