import {
  CHARS_PER_TOKEN,
  DEFAULT_OUTPUT_RATIO,
  MIN_OUTPUT_TOKENS,
  OUTPUT_OVERHEAD_TOKENS,
  OUTPUT_RATIO,
  estimateTokens,
  outputBudget,
  requiredOutputTokens,
} from './output-budget';

const CEILING = 16384;

describe('output-budget', () => {
  it('estimates tokens conservatively', () => {
    expect(estimateTokens(10)).toBe(Math.ceil(10 / CHARS_PER_TOKEN));
  });

  it.each(Object.entries(OUTPUT_RATIO))(
    'applies the %s ratio',
    (feature, ratio) => {
      expect(requiredOutputTokens(feature, 3000)).toBe(
        Math.ceil(1000 * ratio) + OUTPUT_OVERHEAD_TOKENS,
      );
    },
  );

  it('uses the default ratio for unknown feature types', () => {
    expect(requiredOutputTokens('custom', 3000)).toBe(
      Math.ceil(1000 * DEFAULT_OUTPUT_RATIO) + OUTPUT_OVERHEAD_TOKENS,
    );
    expect(requiredOutputTokens('toString', 3000)).toBe(
      requiredOutputTokens('custom', 3000),
    );
  });

  it('floors short text at MIN_OUTPUT_TOKENS, or the ceiling when lower', () => {
    expect(outputBudget('suggestion', 10, CEILING).maxTokens).toBe(
      MIN_OUTPUT_TOKENS,
    );
    expect(outputBudget('suggestion', 10, 2000).maxTokens).toBe(2000);
  });

  it('fits exactly at the ceiling and not one token beyond', () => {
    const b = outputBudget('suggestion', 0, CEILING);
    const chars = b.maxContentChars;
    expect(outputBudget('suggestion', chars, CEILING).fits).toBe(true);
    expect(outputBudget('suggestion', chars, CEILING).maxTokens).toBe(CEILING);
    expect(
      outputBudget('suggestion', chars + CHARS_PER_TOKEN, CEILING).fits,
    ).toBe(false);
  });

  it('round-trips maxContentChars for every feature', () => {
    for (const f of [...Object.keys(OUTPUT_RATIO), 'other']) {
      const { maxContentChars } = outputBudget(f, 0, CEILING);
      expect(outputBudget(f, maxContentChars, CEILING).fits).toBe(true);
      expect(
        outputBudget(f, maxContentChars + CHARS_PER_TOKEN, CEILING).fits,
      ).toBe(false);
    }
  });

  it('is stricter for expand and looser for summarize', () => {
    const max = (f: string) => outputBudget(f, 0, CEILING).maxContentChars;
    expect(max('expand')).toBeLessThan(max('rewrite'));
    expect(max('summarize')).toBeGreaterThan(max('rewrite'));
  });

  it('never returns a negative maxContentChars', () => {
    expect(outputBudget('suggestion', 0, 100).maxContentChars).toBe(0);
  });
});
