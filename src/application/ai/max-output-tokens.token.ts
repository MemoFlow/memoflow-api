/**
 * DI token for the output-token ceiling (a plain number), resolved from
 * `OPENROUTER_MAX_TOKENS` by `AiModule`. Per-request suggestion budgets are
 * computed below it (see `output-budget.ts`).
 */
export const AI_MAX_OUTPUT_TOKENS = Symbol('AiMaxOutputTokens');

/** Mirrors the `OPENROUTER_MAX_TOKENS` default in `env.validation.ts`. */
export const DEFAULT_AI_MAX_OUTPUT_TOKENS = 16_384;
