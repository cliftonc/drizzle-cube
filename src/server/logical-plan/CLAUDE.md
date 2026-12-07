# Logical Plan

Transforms a `SemanticQuery` into an optimizable logical node tree before physical SQL generation. The logical plan represents query intent (which cubes, measures, dimensions, joins, CTEs) without committing to SQL syntax, enabling plan-level analysis and optimization.

## Query Flow

```
SemanticQuery
  → LogicalPlanBuilder   (cube resolution, primary cube, joins, CTE decisions)
  → LogicalPlanner        (multi-phase planning)
  → OptimiserPipeline     (pluggable plan rewrites)
  → LogicalNode tree      (consumed by DrizzlePlanBuilder)
```

## Directory Layout

```
src/server/logical-plan/
├── index.ts                    Barrel exports — types, builders, optimisers
├── logical-plan-builder.ts     LogicalPlanBuilder — plan composition + analysis trace
├── logical-planner.ts          LogicalPlanner — thin facade composing the planning phases
├── join-planner.ts             JoinPlanner — join-plan construction
├── cte-planner.ts              CTEPlanner — pre-aggregation CTE decisions (fan-out prevention)
├── cte-planner-helpers.ts      Pure CTE join-key derivation / join-def resolution for CTEPlanner
├── schema-builder.ts           Pure (query, cubes) => LogicalSchema derivation (measure/dimension/time refs)
├── filter-propagation.ts       FilterPropagation — filter propagation into CTEs
├── plan-analysis-reporter.ts   PlanAnalysisReporter — dry-run/EXPLAIN trace + warnings
├── planner-utils.ts            ResolverCache + shared cube-usage helpers
├── optimiser.ts                PlanOptimiser interface, OptimiserPipeline, IdentityOptimiser
└── types.ts                    LogicalNode variants and reference types
```

## Key Components

| Component | Location | Purpose |
|-----------|----------|---------|
| `LogicalPlanBuilder` | `logical-plan-builder.ts` | Builds `LogicalNode` tree from semantic query; produces `LogicalPlanWithAnalysis` (plan + trace) |
| `LogicalPlanner` | `logical-planner.ts` | Facade composing the planning phases: cube usage, primary cube selection, join path resolution, CTE decisions |
| `buildLogicalSchema` | `schema-builder.ts` | Pure `(query, cubes) => LogicalSchema` derivation; consumed by `LogicalPlanBuilder` (unit-testable without a planner) |
| `JoinPlanner` | `join-planner.ts` | Builds the join plan (path resolution, belongsToMany expansion) |
| `CTEPlanner` | `cte-planner.ts` | Decides pre-aggregation CTEs to prevent fan-out; multi-hop absorption |
| `FilterPropagation` | `filter-propagation.ts` | Propagates related-cube filters into CTEs |
| `PlanAnalysisReporter` | `plan-analysis-reporter.ts` | Primary-cube/join-path trace + query warnings (dry-run/EXPLAIN) |
| `OptimiserPipeline` | `optimiser.ts` | Chains multiple `PlanOptimiser` passes; applies them sequentially to a plan |
| `IdentityOptimiser` | `optimiser.ts` | No-op pass-through optimiser (Phase 1 default) |

## Node Types (types.ts)

| Node | Purpose |
|------|---------|
| `QueryNode` | Root node — wraps the full query plan |
| `SimpleSource` | Single-cube scan with optional filters |
| `FullKeyAggregate` | Aggregation with full GROUP BY key |
| `CTEPreAggregate` | CTE-based pre-aggregation for performance |
| `KeysDeduplication` | Deduplication pass for multi-fact queries |
| `MultiFactMerge` | Merges results from multiple fact tables |

Reference types: `CubeRef`, `MeasureRef`, `DimensionRef`, `TimeDimensionRef`, `ColumnRef`, `OrderByRef`, `JoinRef`, `LogicalSchema`

### Contributing records in a multiplying join

For a measure owned by one cube, a record contributes once to every output group
in which the filtered join finds it. Two records with equal measure values both
contribute. The `keysDeduplication` plan with `joinBack` carries the owner's key.
Physical lowering projects the full group tuple and that key, groups those pairs,
and reads the measure arguments from the owner table. This intermediate relation
identifies the records behind a group and can serve as the starting point for
drill-through. A filtered measure still needs its own predicate, and COUNT(column)
only counts contributors with a non-NULL argument.

The owner key can span several columns. Project and rejoin every component of
the declared primary key. Refuse a strict subset of a declared key. If the
database metadata does not establish the model's full key, preserve the
existing model-key route. On engines with informational constraints, the data
must satisfy the uniqueness declared in the model.

Two related owners can share the filtered join when each child determines one
parent through its full key. Group by the output tuple and the child key, then
select one child per parent within each output group for the parent's aggregate.
Text comparisons can match multiple stored parent keys. In that case group by
both identities and select each child and each parent once within the group.
Each measure uses its own raw argument and the engine's aggregate function.
The empty output tuple gives scalar totals. The same planner runs on all seven
engines. Aggregate support and result types come from their database adapters.

Preserve the join that determined which records qualify. A custom direct
comparison and the equality join to a materialised CTE can select different
records. A key-only CTE retains that equality when the owner key is available.
Queries for which the planner detects an unsafe mixed-owner fallback return a
validation error.

## Guard Rails

1. The logical plan is a pure, symbolic data structure — **no Drizzle SQL and no
   baked security context**. `JoinRef` carries a `joinDef` (CubeJoin), not a
   pre-built `joinCondition`; `IntermediateJoinInfo` carries a cube ref, not a
   `securityFilter` SQL. All join conditions and the security WHERE are
   materialized by `DrizzlePlanBuilder` (the `derivePhysicalPlanContext` /
   `materializeJoin` seam and the CTE builder), using the request's security
   context at build time.
2. Planning must not import `builders/` (the SQL-generation layer). Pure measure
   classification used by planning lives in `../measure-classification.ts`.
3. `LogicalPlanWithAnalysis` always includes an analysis trace for dry-run/explain output
4. Optimiser passes must be side-effect-free; they receive and return `LogicalNode`
   trees. The executor derives the `SemanticQuery` the physical builder consumes
   from the **optimised** plan (`DrizzlePlanBuilder.toSemanticQuery`), so optimiser
   rewrites of measures/filters/limit/etc. take effect in the generated SQL.
5. Node types use a discriminated union on `type` field for exhaustive pattern matching
