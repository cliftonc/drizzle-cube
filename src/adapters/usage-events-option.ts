export function warnIfUsageEventsIgnored(options: { semanticLayer?: unknown; usageEvents?: unknown }): void {
  if (options.semanticLayer && options.usageEvents) {
    console.warn(
      '[drizzle-cube] The adapter\'s usageEvents option was ignored because a semanticLayer was passed. ' +
      'Pass usageEvents to that SemanticLayerCompiler instead.'
    )
  }
}
