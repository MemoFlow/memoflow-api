/**
 * DI token for the resolved `CE_TOOL_CALL_MAX_PER_JOB` value (a plain
 * number): the per-job budget of connector tool calls the context engine may
 * make through the API tool gateway. Pure configuration, like
 * `GATHER_TIMEOUT_MS`.
 */
export const CE_TOOL_CALL_MAX_PER_JOB = Symbol('CeToolCallMaxPerJob');
