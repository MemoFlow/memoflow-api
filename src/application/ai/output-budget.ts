/**
 * Output-token budgeting for suggestions. Whole-text actions (improve,
 * rewrite, expand) return the entire section inside JSON, so output size
 * scales with input size; a fixed budget truncates long sections.
 */

/** Conservative: French and markup tokenize denser than English. */
export const CHARS_PER_TOKEN = 3;
/** JSON wrapper, escaping and some reasoning headroom. */
export const OUTPUT_OVERHEAD_TOKENS = 1024;
/** Never below the old fixed budget (reasoning models need headroom). */
export const MIN_OUTPUT_TOKENS = 4096;
/** Expected output size relative to the input, per feature type. */
export const OUTPUT_RATIO: Record<string, number> = {
  suggestion: 1.5,
  rewrite: 1.5,
  expand: 3,
  summarize: 0.6,
};
/** Unknown / admin-created feature types. */
export const DEFAULT_OUTPUT_RATIO = 1.5;

export interface OutputBudget {
  /** Token budget to request for the call (clamped to the ceiling). */
  maxTokens: number;
  /** Whether the content can be answered within the ceiling at all. */
  fits: boolean;
  /** Longest content (chars) that fits this action under the ceiling. */
  maxContentChars: number;
}

const ratioFor = (featureType: string): number =>
  Object.prototype.hasOwnProperty.call(OUTPUT_RATIO, featureType)
    ? OUTPUT_RATIO[featureType]
    : DEFAULT_OUTPUT_RATIO;

export const estimateTokens = (chars: number): number =>
  Math.ceil(chars / CHARS_PER_TOKEN);

export const requiredOutputTokens = (
  featureType: string,
  contentChars: number,
): number =>
  Math.ceil(estimateTokens(contentChars) * ratioFor(featureType)) +
  OUTPUT_OVERHEAD_TOKENS;

export function outputBudget(
  featureType: string,
  contentChars: number,
  ceiling: number,
): OutputBudget {
  const required = requiredOutputTokens(featureType, contentChars);
  return {
    maxTokens: Math.min(ceiling, Math.max(MIN_OUTPUT_TOKENS, required)),
    fits: required <= ceiling,
    maxContentChars: Math.max(
      0,
      Math.floor(
        ((ceiling - OUTPUT_OVERHEAD_TOKENS) / ratioFor(featureType)) *
          CHARS_PER_TOKEN,
      ),
    ),
  };
}
