# Apache Ossie converter — maintainer guide

drizzle-cube ↔ [Apache Ossie](https://github.com/apache/ossie) semantic models. The user documentation and both mapping tables are in `docs/ossie.md`. This file covers how the code fits together and how to keep it in step with the spec.

## Where things live

```
src/server/ossie/          # pure, DB-free; exported from drizzle-cube/server
├── types.ts               # Ossie document types, OSSIE_SPEC_VERSION, DRIZZLE_CUBE_VENDOR
├── validate.ts            # parseOssieModel(): untrusted JSON → typed OssieModel (never cast around it)
├── sql-tokens.ts          # lossless SQL tokenizer, reference finder, identifier/name quoting
├── aggregates.ts          # measure type ↔ aggregate SQL (shared by both directions)
├── render-sql.ts          # Drizzle SQL → dataset-scoped text via the engine's dialect
└── export.ts              # exportOssieModel(cubes, options)
src/cli/ossie/             # import: Ossie → TypeScript (generator conventions: src/cli/CLAUDE.md)
├── normalize.ts           # OssieModel → ImportCube IR (warn-and-skip, security, decomposition)
├── emit.ts                # IR → schema.ts, cubes/*.ts, index.ts
└── generate.ts            # read + validate + normalize + emit + write
src/cli/commands/ossie.ts  # `drizzle-cube ossie export|import`
tests/cli/ossie/           # DB-free tests (npm run test:cli)
tests/fixtures/ossie/      # vendored upstream examples + schema, and committed goldens
```

## The round-trip contract

Each direction writes what it cannot express natively into a place the other direction reads back. **When you change one side, change its counterpart in the same PR.**

| Information | Export writes | Import reads |
| --- | --- | --- |
| cube title, hierarchies, `public`, `sqlAlias`, `dataSource`, user `meta` | dataset `DRIZZLE_CUBE` extension | `createDataset` |
| tenant filter | dataset extension `security {column, contextProperty, datatype}` | `securityFor` |
| dimension type when the datatype would not imply it; format, granularities, `fillMissingDates`, `categories`, `unmappedValueDisplay`, `meta` | field extension | `describeFields` |
| join-only column | hidden field with extension `role: join_key` | creates the column, no dimension |
| measure type with no exact aggregate inverse (`p95`, `number`, ...), `statisticalConfig`, `format`, `drillMembers`, raw `source.column` types | metric extension (`type`, `sourceColumns`, ...) | `measure` |
| join kinds on each side, `sqlJoinType`, `preferredFor` | relationship extension `joins: [{cube, name, relationship, ...}]` | `describeRelationship` |
| relationship names other than `<from>_to_<to>` | — | cube `meta.ossie.relationships` (join key → name), which export reads back (`recordedRelationshipName`) |
| original Ossie names, source string, exact datatype, untyped fields | — | `meta.ossie` on the generated cube or member, which export reads back (`ossieMeta`) |
| model-scoped metric placed on a cube | — | measure `meta.ossie.scope: 'model'` |
| decomposed composite metric parts | — | hidden measures with `meta.ossie.partOf`. Export inlines them into the calculated metric and does not emit them separately. |
| baseline `count` added by import | — | `meta.ossie.generated: true` (never exported) |

The fixed-point test in `tests/cli/ossie/roundtrip.test.ts` enforces this contract. If you break a pairing, it fails.

## Keeping up with the spec

The spec is still moving (`0.3.0.dev0`). When apache/ossie changes:

1. **Re-vendor** `core-spec/ossie-schema.json`, `examples/tpcds_semantic_model.yaml`, `examples/flights.semantic_model.yaml` and `examples/renamed_fields.yaml` into `tests/fixtures/ossie/` as `ossie-schema.json`, `tpcds.ossie.yaml`, `flights.ossie.yaml` and `renamed-fields.ossie.yaml`. Keep the Apache license headers. Note the upstream commit in the PR. The last sync was apache/ossie `10eaa49` (2026-12-05).
2. **Version bump**: update `OSSIE_SPEC_VERSION` in `types.ts`. The schema pins `version` with `const`, so the export tests fail until this matches.
3. **New or changed members**: update `types.ts` and `validate.ts` first, then decide the mapping in both directions:
   - native drizzle-cube field,
   - `DRIZZLE_CUBE` extension, or
   - warning.

   Then add a row to the tables in `docs/ossie.md` and, if a pairing is involved, to the contract table above.
   - Datasets, for example, have **no** `display_name`. `validate.py` rejected it, which is why the cube title rides in the extension. Check the schema's `additionalProperties` before adding a key at any level.
4. **Expression language** (`core-spec/expression_language.md`): `aggregates.ts` maps the aggregate functions, and normalize's `AGGREGATE_FUNCTIONS` lists what a model metric may be split on. New aggregates or reserved words (`AGG`, `METRIC`) belong there. Keep the `KEYWORDS` list in `sql-tokens.ts` conservative: a word in it is never treated as a column unless the model declares it as a field.
5. **Dialect tokens** (`extensions/dialects.md`): `ENGINE_DIALECT` in `render-sql.ts`. If upstream registers a token for one of our engines under a different spelling, follow upstream.
6. **Regenerate the goldens** and review the diff, so that changes to generated code are deliberate:
   ```bash
   npx tsx src/cli/index.ts ossie export --cubes tests/cli/ossie/fixtures/cubes.ts --engine postgres \
     --name fixture_model --security-context '{"organisationId":1}' -o tests/fixtures/ossie/fixture-cubes.ossie.yaml
   for f in tpcds flights fixture-cubes renamed-fields; do
     rm -rf tests/fixtures/ossie/$f/expected
     npx tsx src/cli/index.ts ossie import -i tests/fixtures/ossie/$f.ossie.yaml --dialect postgres --out tests/fixtures/ossie/$f/expected
   done
   ```
   The goldens are typechecked by `npm run typecheck` (`tsconfig.tests.json` aliases `drizzle-cube/server` to source).
7. **Run the upstream validator** on the export outputs. Our ajv check covers the JSON Schema only; `validate.py` also runs the semantic checks (name resolution, key and relationship rules):
   ```bash
   git clone --depth 1 https://github.com/apache/ossie /tmp/ossie
   (cd /tmp/ossie && uv run --no-project validation/validate.py "$OLDPWD/tests/fixtures/ossie/fixture-cubes.ossie.yaml")
   ```
   Also export the TPC-DS and Flights goldens and validate those. Run export with `--tsconfig tsconfig.tests.json` so the generated `drizzle-cube/server` imports resolve to source:
   ```bash
   npx tsx --tsconfig tsconfig.tests.json src/cli/index.ts ossie export --cubes tests/fixtures/ossie/tpcds/expected/index.ts --engine postgres --name tpcds -o /tmp/tpcds.yaml
   ```

## Rules of thumb

- **Never drop silently.** Anything unmapped becomes an `OssieWarning` (export) or a `GeneratorWarning` (import). Prefer the `DRIZZLE_CUBE` extension or `meta.ossie` to a warning whenever the information is plain data.
- **Security is never inferred.** Import emits a tenant filter only from the flags or from our own recorded extension. Otherwise the cube's `sql()` throws a TODO error. Export runs cube `sql()` against a stub context whose unknown keys are sentinel strings (`__ossie_ctx__<key>`), and a sentinel in rendered SQL marks it as context-dependent. Do not inline those values.
- **No database.** Export's stub `db` throws. `drizzle-orm` is external in `vite.config.cli.ts`, so export renders the user's Drizzle objects with the user's own drizzle-orm.
- **Expressions by reference.** A metric over exactly a computed field's SQL exports as `AGG(field)`, not the inlined SQL (`fieldArgument`); import inlines field SQL into measures, so without this the round trip rewrites the metric and invents a field for its source column.
- **Names.** Ossie names are case-insensitive, so `formatName` leaves plain identifiers unquoted. Source columns can fold case, so `formatIdentifier` quotes anything that is not lowercase snake_case. Collisions are checked case-insensitively.
- **Upstream registration** in `apache/ossie-converters` is planned as a thin, SLayer-style uv project that calls `npx drizzle-cube ossie …`. Coordinate on `dev@ossie.apache.org` first, and register the `DRIZZLE_CUBE` token in apache/ossie `extensions/vendors.md`.
