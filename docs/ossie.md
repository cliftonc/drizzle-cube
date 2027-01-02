# Apache Ossie import and export

[Apache Ossie](https://github.com/apache/ossie) is a vendor-neutral YAML/JSON format for semantic models: datasets, fields, metrics and relationships. [apache/ossie-converters](https://github.com/apache/ossie-converters) converts Ossie to and from Cube, dbt, Snowflake, Databricks, Tableau and others. drizzle-cube reads and writes Ossie, so a drizzle-cube model can move to any of those tools and back.

```bash
# drizzle-cube → Ossie
npx drizzle-cube ossie export --cubes ./src/cubes/index.ts --engine postgres --name sales -o sales.ossie.yaml

# Ossie → drizzle-cube (Drizzle schema + cube definitions)
npx drizzle-cube ossie import -i sales.ossie.yaml --dialect postgres --out ./src/cubes/generated \
  --security-column organisation_id --security-context organisationId
```

Both directions run offline: no database, no network. The supported spec version is `0.3.0.dev0`, flat document format (one model per file).

## Export

`ossie export` loads a module and reads one of its exports:

- a `Cube[]` (default export name `allCubes`, then `default`), or
- a `SemanticLayerCompiler`. This needs `--security-context`, because cube sets are tenant-scoped. The context picks the set to export.

| Option | Description |
| --- | --- |
| `--cubes <module>` | Module holding the cubes. |
| `--export <name>` | Named export to read. |
| `--engine <engine>` | `postgres`, `mysql`, `sqlite`, `singlestore`, `duckdb`, `databend` or `snowflake`. SQL is rendered with this engine's Drizzle dialect. |
| `--name <name>` | Ossie model name. |
| `--description <text>` | Ossie model description. |
| `--security-context <json>` | Values for `ctx.securityContext` while cube `sql()` functions run, e.g. `'{"organisationId":1}'`. |
| `-o, --output <file>` | Write to a file (default: stdout). Warnings go to stderr. |
| `--format yaml\|json` | Output format (default `yaml`). |

**Loading TypeScript.** The module is loaded with `import()`. Node 22.18+ strips types itself, but only when relative imports carry file extensions. Otherwise run the CLI through [tsx](https://tsx.is):

```bash
node --import tsx ./node_modules/.bin/drizzle-cube ossie export --cubes ./src/cubes/index.ts ...
```

The module must not open a database connection when it is imported. Export never queries `ctx.db`; a cube that does fails with a clear error.

**Programmatic API.** The same conversion is available from `drizzle-cube/server`:

```ts
import { exportOssieModel } from 'drizzle-cube/server'

const { model, warnings } = exportOssieModel(allCubes, { name: 'sales', engine: 'postgres' })
```

`model` is a plain JSON-serialisable object. Serialise it with any YAML library.

### How cubes map to Ossie

| drizzle-cube | Ossie |
| --- | --- |
| cube | dataset. `source` is the table (`schema.table`). The cube title goes in the dataset's `DRIZZLE_CUBE` extension, because Ossie datasets have no display name. `exampleQuestions` become `ai_context.examples`. |
| tenant filter `eq(table.col, ctx.securityContext.key)` | `nonportable_extensions[DRIZZLE_CUBE].security = { column, contextProperty, datatype }`. Import uses it to regenerate the filter. |
| dimension | field. A single column becomes `sql: column`. A computed expression goes in `sql` and is also kept as an engine-dialect copy (`POSTGRES`, `MYSQL`, ...). |
| dimension datatype | `datatype`, read from the Drizzle column class (integer → `Integer`, numeric → `Decimal`, timestamptz → `DateTimeTz`, ...). |
| string dimension `categories` and `unmappedValueDisplay` | The field's `DRIZZLE_CUBE` extension stores both under their cube property names. An exact `categories` entry with a valid label or color takes precedence in full. Other nonempty values use `unmappedValueDisplay` when configured. |
| `type: 'time'` | `dimension.is_time: true` |
| `primaryKey: true` | `primary_key` (composite keys included) |
| `title`, `description`, `synonyms` | `display_name`, `description`, `ai_context.synonyms` |
| `shown: false` | `extended_metadata.hidden` |
| measure (`count`, `countDistinct`, `sum`, `avg`, `min`, `max`, `stddev*`, `variance*`, `median`, `percentile`, `p95`, `p99`, `countDistinctApprox`, `number`) | dataset-scoped metric, e.g. `SUM(amount)`. Columns that back a field are referenced by field name, others as `source.column`. |
| measure `filters` | `AGG(x) FILTER (WHERE ...)` |
| `calculated` measure (`{a} / {b}`) | model-scoped metric `AGG(Cube.a) / AGG(Cube.b)` |
| join `belongsTo` / `hasMany` / `hasOne` | relationship `ManyToOne` / flipped `ManyToOne` / `OneToOne`. A `belongsTo` and its inverse `hasMany` produce one relationship, and both joins are recorded in its extension. |
| join column without a dimension | an extra hidden field, because relationship endpoints must name fields |
| hierarchies, granularities, format, drill members, `meta`, join type, `preferredFor` and `avoidJoinThrough` | the `DRIZZLE_CUBE` extension |

**Not exported** (each one produces a warning):
- window, rolling and `runningTotal` measures
- `belongsToMany` joins
- joins with a custom comparator (`as`)
- dimensions or measures that read the security context or another table. These are written only as a non-portable dialect expression.

## Import

`ossie import` writes `schema.ts` (Drizzle `pg-core` tables), one `cubes/<dataset>.ts` per dataset, and an `index.ts` that exports `allCubes`. Output is deterministic and owned through a header comment. The `--dry-run`, `--check` and `--force` flags behave exactly as they do for [`dbt generate`](./dbt-generate.md).

| Option | Description |
| --- | --- |
| `-i, --input <file>` | Ossie YAML or JSON document. |
| `--dialect postgres` | Target dialect. Only Postgres is supported for now. |
| `--out <dir>` | Output directory. |
| `--security-column <column>` + `--security-context <property>` | Emit `where: eq(table.column, ctx.securityContext.property)`. |
| `--dry-run` / `--check` / `--force` | Plan only / fail on drift (including removed datasets) / overwrite non-generated files. |

**Security.** Every drizzle-cube cube must filter by the security context. The tenant filter comes from, in order:

1. `--security-column` / `--security-context`, if the dataset has that column (as a field or in its recorded tenant filter);
2. the `DRIZZLE_CUBE` extension written by `ossie export`.

Otherwise the generated cube's `sql()` **throws a TODO error**, with a comment in the file, so nothing can run unscoped. The CLI prints which cubes need a filter.

### How Ossie maps to cubes

- **Datasets** become cubes and tables. `db.schema.table` sources keep the schema; the database part is dropped, and the original string is kept in `meta.ossie.source` so export can restore it. SQL (`SELECT`) sources are skipped, along with any relationship that points to them.
- **Fields** become columns and dimensions. The column type comes from `datatype`.
  - A field with **no datatype** becomes a `text` column and a `string` dimension. A warning lists every such field so you can fix `schema.ts`.
  - Computed fields become ``sql`...${table.column}...` ``.
  - Expressions are chosen in this order: `POSTGRES` dialect, then `sql`, then `ANSI_SQL`.
- **Dataset metrics** become measures. A single aggregate maps to its measure type, and `FILTER (WHERE ...)` becomes `filters`. Anything else becomes `type: 'number'` with the expression as SQL.
- **Model metrics.** A single aggregate over one dataset becomes a measure on that dataset. A composite such as `SUM(sales.x) / COUNT(DISTINCT customer.id)` becomes:
  - hidden per-dataset part measures, one per aggregate, so each aggregate runs on its own cube and is not inflated by join fan-out;
  - plus a `calculated` measure that combines them.

  `AGG(dataset.metric)` becomes `{Cube.metric}`. Window metrics (`OVER (...)`) are skipped with a warning.
- **Relationships** become joins:
  - `ManyToOne` gives a `belongsTo` on `from` and a `hasMany` on `to`.
  - `OneToOne` and `OneToMany` map the same way, with `hasOne` and `hasMany` on `from`.
  - Composite keys become several `on` pairs.
- A baseline `count` measure is added when the dataset has none. It is marked `meta.ossie.generated` and is never exported.
- Other vendors' `nonportable_extensions` cannot be represented in TypeScript. They are dropped, with a warning naming each vendor.

## Round trips

A drizzle-cube → Ossie → drizzle-cube → Ossie cycle reproduces the Ossie document exactly. The tests check this on a fixture covering tenant filters, computed dimensions, composite keys, filtered, statistical and calculated measures, hierarchies and all three join kinds.

Converter-only details ride in `meta.ossie` on generated cubes and members: original names, sources, datatypes, model scope, and decomposition parts. Keep that block if you want to export the cubes again without losses.

Importing the TPC-DS and Flights examples from apache/ossie and exporting them again keeps every dataset, field, metric, key and relationship. The exception is TPC-DS's three window metrics, which import skips.
