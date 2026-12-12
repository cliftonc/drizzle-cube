/**
 * Drizzle Cube - Semantic Layer for Drizzle ORM
 * Drizzle ORM-first semantic layer with Cube.js compatibility
 */

// Export main classes with Drizzle integration
export { SemanticLayerCompiler, BASE_CUBE_SET_ID, SINGLE_TENANT_CONTEXT } from './compiler.js'
export type { DatabaseCapabilities } from './adapters/base-adapter.js'
export type { CubeSetRegistrationInfo, CubeSetStats } from './compiler.js'
export { QueryValidationError } from './query-validator.js'
export type { QueryValidationIssue, QueryValidationReason, QueryValidationResult } from './query-validator.js'
export { buildAttributeDimensions } from './attribute-dimensions.js'
export type {
  AttributeDefinition,
  AttributeValueType,
  BuildAttributeDimensionsOptions
} from './attribute-dimensions.js'
export { QueryExecutor } from './executor.js'

export type { UsageEventRegistry } from './usage-events/registry.js'
export { USAGE_EVENT_ATTRIBUTE } from '../shared/usage-events/catalog.js'

// Query-mode detection (single source of truth for comparison/funnel/flow/retention)
export {
  detectQueryMode,
  detectQueryModes,
  getActiveQueryModes,
  hasComparisonMode,
  hasFunnelMode,
  hasFlowMode,
  hasRetentionMode
} from './query-modes.js'
export type { QueryMode, QueryModeFlags } from './query-modes.js'

// Export unified query building
export { LogicalPlanner } from './logical-plan/index.js'
export { DrizzleSqlBuilder } from './physical-plan/index.js'
export {
  CTEBuilder,
  ComparisonQueryBuilder,
  FunnelQueryBuilder,
  FlowQueryBuilder,
  RetentionQueryBuilder
} from './builders/index.js'
export {
  CalculatedMeasureResolver,
  JoinPathResolver
} from './resolvers/index.js'

// Export logical plan (multi-stage pipeline)
export {
  LogicalPlanBuilder,
  IdentityOptimiser,
  OptimiserPipeline
} from './logical-plan/index.js'
export type {
  LogicalNode,
  QueryNode,
  SimpleSource,
  CTEPreAggregate,
  CubeRef,
  MeasureRef,
  DimensionRef,
  LogicalPlanWithAnalysis,
  PlanOptimiser,
  OptimiserContext
} from './logical-plan/index.js'

// Export physical plan builder (logical -> Drizzle SQL)
export { DrizzlePlanBuilder } from './physical-plan/index.js'

// Export database executors
export {
  createDatabaseExecutor,
  createPostgresExecutor,
  createSQLiteExecutor,
  createMySQLExecutor,
  createDuckDBExecutor,
  createDatabendExecutor,
  createSnowflakeExecutor,
  BaseDatabaseExecutor,
  PostgresExecutor,
  SQLiteExecutor,
  MySQLExecutor,
  DuckDBExecutor,
  DatabendExecutor,
  SnowflakeExecutor
} from './executors/index.js'

// Export cube utilities
export {
  resolveSqlExpression,
  createMultiCubeContext,
  resolveCubeReference,
  getJoinType
} from './cube-utils.js'

// Export cube definitions
export { defineCube } from './cube-utils.js'

// Export cache utilities
export {
  generateCacheKey,
  normalizeQuery,
  fnv1aHash,
  strongHash,
  getCubeInvalidationPattern
} from './cache-utils.js'

// Export cache providers
export { MemoryCacheProvider } from './cache-providers/index.js'

// Export AI prompt templates
export {
  STEP0_VALIDATION_PROMPT,
  SYSTEM_PROMPT_TEMPLATE,
  STEP1_SYSTEM_PROMPT,
  STEP2_SYSTEM_PROMPT,
  buildStep0Prompt,
  buildSystemPrompt,
  buildStep1Prompt,
  buildStep2Prompt,
  // Explain analysis prompts
  EXPLAIN_ANALYSIS_PROMPT,
  buildExplainAnalysisPrompt,
  formatCubeSchemaForExplain,
  formatExistingIndexes
} from './prompts/index.js'
export type { Step0Result, PromptContext, DimensionValues, Step1Result } from './prompts/index.js'

// Export agent (agentic AI notebook)
export { handleAgentChat, getToolDefinitions, createToolExecutor, buildAgentSystemPrompt } from './agent/index.js'
export type {
  AgentChatRequest,
  AgentChartType,
  AgentChartTypeOptions,
  AgentConfig,
  AgentObservabilityHooks,
  AgentSSEEvent,
  PortletBlockData,
  MarkdownBlockData,
  ToolExecutionResult,
  AgentHistoryMessage,
  AgentHistoryToolCall,
  LLMProvider,
  LLMStreamParams,
  ProviderName,
  ToolDefinition,
  InternalMessage,
  ContentBlock,
  ToolResult,
  NormalizedEvent
} from './agent/index.js'

// Export AI-ready data layer utilities
export {
  discoverCubes,
  findBestFieldMatch,
  suggestQuery,
  validateQuery as aiValidateQuery
} from './ai/index.js'
export type {
  CubeDiscoveryResult,
  DiscoveryOptions,
  QuerySuggestion,
  ValidationResult as AIValidationResult,
  ValidationError as AIValidationError,
  ValidationWarning as AIValidationWarning
} from './ai/index.js'

// Import types for use in utility functions
import type { DrizzleDatabase } from './types/index.js'
import { SemanticLayerCompiler } from './compiler.js'

// Export all types
export type * from './types/index.js'

// Re-export Drizzle SQL type for convenience
export type { SQL } from 'drizzle-orm'


/**
 * Create a new semantic layer instance with Drizzle integration.
 *
 * Use this when you need multiple isolated instances. To serve different cube
 * definitions to different tenants from one instance, prefer cube sets —
 * `new SemanticLayerCompiler({ contextToCubeSetId })` plus `registerCubeSet()`
 * per tenant — which shares the base cubes and keeps metadata and result caches
 * correctly partitioned.
 */
export function createDrizzleSemanticLayer(options: {
  drizzle: DrizzleDatabase
  schema?: any
}): SemanticLayerCompiler {
  return new SemanticLayerCompiler({
    drizzle: options.drizzle,
    schema: options.schema
  })
}

// Apache Ossie interchange: describe cubes as a vendor-neutral semantic model.
export * from './ossie/index.js'
