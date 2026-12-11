import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from 'node:http';
import { AddressInfo } from 'node:net';
import {
  SuggestionGenerationProviderError,
  SuggestionGenerationRefusedError,
  SuggestionGenerationTruncatedError,
  SuggestionGeneratorRateLimitedError,
  SuggestionGeneratorUnavailableError,
} from '../../domain/ai/suggestion-generation.errors';
import { OpenRouterGateway } from './openrouter.gateway';

const API_KEY = 'sk-or-super-secret-key';
const REQUEST = {
  beforeAttempt: () => Promise.resolve(),
  system: 'sys',
  user: 'usr',
  jsonSchema: {
    name: 'thing',
    schema: { type: 'object', properties: { a: { type: 'string' } } },
  },
};

interface Captured {
  headers: IncomingMessage['headers'];
  url: string;
  body: Record<string, unknown>;
}
type Handler = (req: Captured, res: ServerResponse, n: number) => void;

describe('OpenRouterGateway (fake HTTP server)', () => {
  let server: Server;
  let baseUrl: string;
  let handler: Handler;
  let captured: Captured[];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const c: Captured = {
          headers: req.headers,
          url: req.url ?? '',
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
            string,
            unknown
          >,
        };
        captured.push(c);
        handler(c, res, captured.length);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    captured = [];
  });

  function gateway(extra: Record<string, unknown> = {}): OpenRouterGateway {
    const values: Record<string, unknown> = {
      OPENROUTER_API_KEY: API_KEY,
      OPENROUTER_BASE_URL: baseUrl,
      OPENROUTER_MODEL: 'primary/model',
      OPENROUTER_TIMEOUT_MS: 2000,
      OPENROUTER_MAX_TOKENS: 777,
      OPENROUTER_MAX_RETRIES: 0,
      ...extra,
    };
    return new OpenRouterGateway({
      get: (k: string) => values[k],
    } as unknown as ConfigService);
  }

  const json = (
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const ok = (
    content: unknown,
    extra: Record<string, unknown> = {},
    finish = 'stop',
  ) => ({
    model: 'served/model',
    choices: [{ finish_reason: finish, message: { content } }],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    ...extra,
  });

  async function failure(g: OpenRouterGateway): Promise<Error> {
    try {
      await g.complete(REQUEST);
    } catch (e) {
      return e as Error;
    }
    throw new Error('expected failure');
  }

  it('is unavailable without a key and throws Unavailable without calling out', async () => {
    const g = gateway({ OPENROUTER_API_KEY: '' });
    expect(g.isAvailable()).toBe(false);
    await expect(g.complete(REQUEST)).rejects.toThrow(
      SuggestionGeneratorUnavailableError,
    );
    expect(captured).toHaveLength(0);
  });

  it('sends the expected request and returns parsed JSON, served model and usage', async () => {
    handler = (_r, res) => json(res, 200, ok('{"a":"b"}'));
    const g = gateway();
    expect(g.isAvailable()).toBe(true);

    const result = await g.complete(REQUEST);

    expect(result).toEqual({
      json: { a: 'b' },
      model: 'served/model',
      finishReason: 'stop',
      usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
    });
    const [req] = captured;
    expect(req.url).toBe('/api/v1/chat/completions');
    expect(req.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(req.body).toMatchObject({
      model: 'primary/model',
      max_tokens: 777,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'usr' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'thing', schema: REQUEST.jsonSchema.schema },
      },
    });
    expect(req.body.models).toBeUndefined();
  });

  describe('startup ZDR warning', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });
    afterEach(() => warn.mockRestore());
    const zdrWarnings = (): unknown[] =>
      (warn.mock.calls as unknown[][]).filter((c) =>
        String(c[0]).includes('REQUIRE_ZDR'),
      );

    it('warns once for openrouter/free as the model', () => {
      gateway({ OPENROUTER_MODEL: 'openrouter/free' });
      expect(zdrWarnings()).toHaveLength(1);
    });
    it('warns when the model is unset (default) or a fallback is free', () => {
      gateway({ OPENROUTER_MODEL: undefined });
      gateway({ OPENROUTER_FALLBACK_MODELS: 'a/b, openrouter/free' });
      expect(zdrWarnings()).toHaveLength(2);
    });
    it('is silent for other models, ZDR off, or no key', () => {
      gateway();
      gateway({
        OPENROUTER_MODEL: 'openrouter/free',
        OPENROUTER_REQUIRE_ZDR: false,
      });
      gateway({ OPENROUTER_MODEL: 'openrouter/free', OPENROUTER_API_KEY: '' });
      expect(zdrWarnings()).toHaveLength(0);
    });
  });

  describe('provider routing preferences', () => {
    beforeEach(() => {
      handler = (_r, res) => json(res, 200, ok('{}'));
    });

    it('requires ZDR, data_collection deny and parameters by default', async () => {
      await gateway().complete(REQUEST);
      expect(captured[0].body.provider).toEqual({
        require_parameters: true,
        zdr: true,
        data_collection: 'deny',
      });
    });

    it('keeps only require_parameters when OPENROUTER_REQUIRE_ZDR=false', async () => {
      await gateway({ OPENROUTER_REQUIRE_ZDR: false }).complete(REQUEST);
      expect(captured[0].body.provider).toEqual({ require_parameters: true });
    });

    it('still sends fallbacks alongside the provider object', async () => {
      await gateway({ OPENROUTER_FALLBACK_MODELS: 'fb/one' }).complete(REQUEST);
      expect(captured[0].body.models).toEqual(['primary/model', 'fb/one']);
      expect(captured[0].body.provider).toMatchObject({ zdr: true });
    });

    it('maps "no endpoints match" (404) to Unavailable without leaking or retrying', async () => {
      handler = (_r, res) =>
        json(res, 404, {
          error: { message: 'No endpoints found matching your data policy' },
        });
      const err = await failure(gateway({ OPENROUTER_MAX_RETRIES: 3 }));
      expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
      expect(err.message).toBe('AI provider temporarily unavailable');
      expect(err.message).not.toContain('data policy');
      expect(captured).toHaveLength(1);
    });
  });

  it('lets a per-call maxTokens lower the configured ceiling', async () => {
    handler = (_r, res) => json(res, 200, ok('{}'));
    await gateway().complete({ ...REQUEST, maxTokens: 5 });
    expect(captured[0].body.max_tokens).toBe(5);
  });

  it('clamps a per-call maxTokens to OPENROUTER_MAX_TOKENS', async () => {
    handler = (_r, res) => json(res, 200, ok('{}'));
    await gateway().complete({ ...REQUEST, maxTokens: 99999 });
    expect(captured[0].body.max_tokens).toBe(777);
  });

  it('defaults the ceiling to 16384 when unconfigured', async () => {
    handler = (_r, res) => json(res, 200, ok('{}'));
    await gateway({ OPENROUTER_MAX_TOKENS: undefined }).complete(REQUEST);
    expect(captured[0].body.max_tokens).toBe(16384);
  });

  it('sends a models array when fallbacks are configured', async () => {
    handler = (_r, res) => json(res, 200, ok('{}'));
    await gateway({
      OPENROUTER_FALLBACK_MODELS: ' fb/one, fb/two ,,',
    }).complete(REQUEST);
    expect(captured[0].body.models).toEqual([
      'primary/model',
      'fb/one',
      'fb/two',
    ]);
  });

  it('strips a surrounding markdown code fence', async () => {
    handler = (_r, res) => json(res, 200, ok('```json\n{"a":"b"}\n```'));
    const result = await gateway().complete(REQUEST);
    expect(result.json).toEqual({ a: 'b' });
    expect(captured).toHaveLength(1);
  });

  it('maps 429 with retry-after to RateLimited carrying the seconds', async () => {
    handler = (_r, res) =>
      json(
        res,
        429,
        { error: { message: 'secret detail' } },
        { 'retry-after': '30' },
      );
    const err = await failure(gateway());
    expect(err).toBeInstanceOf(SuggestionGeneratorRateLimitedError);
    expect((err as SuggestionGeneratorRateLimitedError).retryAfterSeconds).toBe(
      30,
    );
    expect(err.message).not.toContain('secret detail');
  });

  it('maps 429 without (or with invalid) retry-after to RateLimited without seconds', async () => {
    handler = (_r, res) => json(res, 429, {});
    let err = await failure(gateway());
    expect(err).toBeInstanceOf(SuggestionGeneratorRateLimitedError);
    expect(
      (err as SuggestionGeneratorRateLimitedError).retryAfterSeconds,
    ).toBeUndefined();

    handler = (_r, res) => json(res, 429, {}, { 'retry-after': 'soon' });
    err = await failure(gateway());
    expect(
      (err as SuggestionGeneratorRateLimitedError).retryAfterSeconds,
    ).toBeUndefined();
  });

  it.each([500, 502, 503])('maps HTTP %i to Unavailable', async (status) => {
    handler = (_r, res) => json(res, status, { error: { message: 'boom' } });
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGeneratorUnavailableError,
    );
  });

  it.each([401, 403, 400, 402])(
    'maps HTTP %i to ProviderError',
    async (status) => {
      handler = (_r, res) =>
        json(res, status, { error: { message: 'raw provider text' } });
      const err = await failure(gateway());
      expect(err).toBeInstanceOf(SuggestionGenerationProviderError);
      expect(err.message).not.toContain('raw provider text');
    },
  );

  it('maps an error object inside HTTP 200 by its code', async () => {
    handler = (_r, res) =>
      json(res, 200, { error: { code: 429, message: 'limited' } });
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGeneratorRateLimitedError,
    );
    handler = (_r, res) =>
      json(res, 200, { error: { code: 503, message: 'down' } });
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGeneratorUnavailableError,
    );
    handler = (_r, res) =>
      json(res, 200, { error: { code: 401, message: 'bad key' } });
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGenerationProviderError,
    );
  });

  it('maps finish_reason length to Truncated', async () => {
    handler = (_r, res) => json(res, 200, ok('{"a"', {}, 'length'));
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGenerationTruncatedError,
    );
  });

  describe('truncation diagnostics', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });
    afterEach(() => warn.mockRestore());
    const truncMsgs = () =>
      (warn.mock.calls as unknown[][])
        .map((c) => String(c[0]))
        .filter((m) => m.includes('response truncated'));

    it('logs model, max_tokens and token counts incl. reasoning', async () => {
      handler = (_r, res) =>
        json(
          res,
          200,
          ok(
            '{"secret-reply"',
            {
              usage: {
                prompt_tokens: 11,
                completion_tokens: 22,
                completion_tokens_details: { reasoning_tokens: 33 },
              },
            },
            'length',
          ),
        );
      expect(await failure(gateway())).toBeInstanceOf(
        SuggestionGenerationTruncatedError,
      );
      const msgs = truncMsgs();
      expect(msgs.length).toBeGreaterThan(0);
      expect(msgs[0]).toContain('model=served/model');
      expect(msgs[0]).toContain('max_tokens=777');
      expect(msgs[0]).toContain('prompt_tokens=11');
      expect(msgs[0]).toContain('completion_tokens=22');
      expect(msgs[0]).toContain('reasoning_tokens=33');
      expect(msgs[0]).not.toContain('secret-reply');
    });

    it('logs unknown when usage is missing', async () => {
      handler = (_r, res) =>
        json(res, 200, ok('{"a"', { usage: undefined }, 'length'));
      expect(await failure(gateway())).toBeInstanceOf(
        SuggestionGenerationTruncatedError,
      );
      const msg = truncMsgs()[0];
      expect(msg).toContain('prompt_tokens=unknown');
      expect(msg).toContain('completion_tokens=unknown');
      expect(msg).toContain('reasoning_tokens=unknown');
    });
  });

  it('maps finish_reason content_filter to Refused', async () => {
    handler = (_r, res) => json(res, 200, ok('', {}, 'content_filter'));
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGenerationRefusedError,
    );
  });

  it('maps empty choices and empty content to ProviderError', async () => {
    handler = (_r, res) => json(res, 200, { model: 'm', choices: [] });
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGenerationProviderError,
    );
    handler = (_r, res) => json(res, 200, ok(''));
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGenerationProviderError,
    );
    handler = (_r, res) => json(res, 200, ok(null));
    expect(await failure(gateway())).toBeInstanceOf(
      SuggestionGenerationProviderError,
    );
  });

  it('repairs once: non-JSON then valid JSON succeeds, re-asking for only JSON', async () => {
    handler = (_r, res, n) =>
      json(res, 200, ok(n === 1 ? 'Sure! Here you go.' : '{"a":"fixed"}'));
    const result = await gateway().complete(REQUEST);

    expect(result.json).toEqual({ a: 'fixed' });
    expect(captured).toHaveLength(2);
    const messages = captured[1].body.messages as Array<{
      role: string;
      content: string;
    }>;
    expect(messages).toHaveLength(4);
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: 'Sure! Here you go.',
    });
    expect(messages[3].role).toBe('user');
    expect(messages[3].content).toMatch(/ONLY the JSON/);
  });

  it('gives up after one repair: non-JSON twice is ProviderError', async () => {
    handler = (_r, res) => json(res, 200, ok('still not json'));
    const err = await failure(gateway());
    expect(err).toBeInstanceOf(SuggestionGenerationProviderError);
    expect(captured).toHaveLength(2);
    expect(err.message).not.toContain('still not json');
  });

  it('maps a timeout to Unavailable', async () => {
    handler = () => {
      /* never respond */
    };
    const err = await failure(gateway({ OPENROUTER_TIMEOUT_MS: 100 }));
    expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
  });

  it('maps a timeout during the body read to Unavailable', async () => {
    handler = (_r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"choices":');
      // body never finishes
    };
    const err = await failure(gateway({ OPENROUTER_TIMEOUT_MS: 150 }));
    expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
  });

  it('keeps the status mapping when the body read fails (429 and 401)', async () => {
    for (const [status, cls] of [
      [429, SuggestionGeneratorRateLimitedError],
      [401, SuggestionGenerationProviderError],
    ] as const) {
      handler = (_r, res) => {
        res.writeHead(status, {
          'content-length': '1000',
          'retry-after': '7',
        });
        res.write('partial');
        setTimeout(() => res.socket?.destroy(), 20);
      };
      const err = await failure(gateway());
      expect(err).toBeInstanceOf(cls);
    }
  });

  it('bounds the whole call, repair included, by one deadline', async () => {
    handler = (_r, res, n) => {
      if (n === 1) {
        setTimeout(() => json(res, 200, ok('prose, not json')), 1000);
      }
      // the retry never answers: it must abort at the shared deadline
    };
    const started = Date.now();
    const err = await failure(gateway({ OPENROUTER_TIMEOUT_MS: 2000 }));
    const elapsed = Date.now() - started;

    expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
    expect(captured).toHaveLength(2);
    // A fresh 2000ms budget for the retry would take >= 3000ms.
    expect(elapsed).toBeLessThan(2800);
  });

  it('skips the repair and fails like a failed repair when no budget remains', async () => {
    const realNow: () => number = Date.now.bind(Date);
    let offset = 0;
    const spy = jest
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + offset);
    handler = (_r, res) => {
      offset = 60_000;
      json(res, 200, ok('prose, not json'));
    };
    try {
      const err = await failure(gateway());
      expect(err).toBeInstanceOf(SuggestionGenerationProviderError);
      expect(captured).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('sums usage across the first call and the repair retry', async () => {
    handler = (_r, res, n) =>
      json(
        res,
        200,
        n === 1
          ? ok('nope', { usage: { prompt_tokens: 3, total_tokens: 3 } })
          : ok('{"a":"b"}', {
              usage: {
                prompt_tokens: 5,
                completion_tokens: 2,
                total_tokens: 7,
              },
            }),
      );
    const result = await gateway().complete(REQUEST);
    expect(result.usage).toEqual({
      promptTokens: 8,
      completionTokens: 2,
      totalTokens: 10,
    });
  });

  it('accepts an HTTP-date retry-after', async () => {
    handler = (_r, res) =>
      json(
        res,
        429,
        {},
        {
          'retry-after': new Date(Date.now() + 30_000).toUTCString(),
        },
      );
    const err = (await failure(
      gateway(),
    )) as SuggestionGeneratorRateLimitedError;
    expect(err.retryAfterSeconds).toBeGreaterThanOrEqual(28);
    expect(err.retryAfterSeconds).toBeLessThanOrEqual(30);

    handler = (_r, res) =>
      json(res, 429, {}, { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' });
    const past = (await failure(
      gateway(),
    )) as SuggestionGeneratorRateLimitedError;
    expect(past.retryAfterSeconds).toBe(0);
  });

  it('maps a network failure to Unavailable', async () => {
    const err = await failure(
      gateway({ OPENROUTER_BASE_URL: 'http://127.0.0.1:1/api/v1' }),
    );
    expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
  });

  it('never leaks the API key in any thrown error message', async () => {
    const handlers: Handler[] = [
      (_r, res) => json(res, 401, { error: { message: `bad key ${API_KEY}` } }),
      (_r, res) => json(res, 429, {}),
      (_r, res) => json(res, 503, {}),
      (_r, res) => json(res, 200, ok('nope')),
      (_r, res) => json(res, 200, { choices: [] }),
    ];
    for (const h of handlers) {
      handler = h;
      const err = await failure(gateway());
      expect(err.message).not.toContain(API_KEY);
      expect(err.stack ?? '').not.toContain(API_KEY);
    }
    const net = await failure(
      gateway({ OPENROUTER_BASE_URL: 'http://127.0.0.1:1/api/v1' }),
    );
    expect(net.message).not.toContain(API_KEY);
  });

  describe('retries', () => {
    const retrying = (extra: Record<string, unknown> = {}) =>
      gateway({
        OPENROUTER_MAX_RETRIES: 1,
        OPENROUTER_TIMEOUT_MS: 10_000,
        ...extra,
      });
    const good = (res: ServerResponse) => json(res, 200, ok('{"a":"fine"}'));

    it('retries a 5xx once after a backoff of 500ms or more, then succeeds', async () => {
      handler = (_r, res, n) => (n === 1 ? json(res, 503, {}) : good(res));
      const started = Date.now();
      const result = await retrying().complete(REQUEST);

      expect(result.json).toEqual({ a: 'fine' });
      expect(captured).toHaveLength(2);
      expect(Date.now() - started).toBeGreaterThanOrEqual(480);
    });

    it('stops after the configured number of retries and surfaces Unavailable', async () => {
      handler = (_r, res) => json(res, 500, {});
      const err = await failure(retrying());
      expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
      expect(captured).toHaveLength(2);
    });

    it('honours a higher OPENROUTER_MAX_RETRIES', async () => {
      handler = (_r, res) => json(res, 502, {});
      await failure(retrying({ OPENROUTER_MAX_RETRIES: 3 }));
      expect(captured).toHaveLength(4);
    });

    it('does not retry when OPENROUTER_MAX_RETRIES is 0', async () => {
      handler = (_r, res) => json(res, 503, {});
      await failure(retrying({ OPENROUTER_MAX_RETRIES: 0 }));
      expect(captured).toHaveLength(1);
    });

    it('retries a network failure', async () => {
      handler = (_r, res, n) => (n === 1 ? res.socket?.destroy() : good(res));
      await expect(retrying().complete(REQUEST)).resolves.toBeDefined();
      expect(captured).toHaveLength(2);
    });

    it('retries a 5xx reported inside HTTP 200', async () => {
      handler = (_r, res, n) =>
        n === 1 ? json(res, 200, { error: { code: 503 } }) : good(res);
      await expect(retrying().complete(REQUEST)).resolves.toBeDefined();
      expect(captured).toHaveLength(2);
    });

    it('retries a 429 that has a short retry-after, waiting for it', async () => {
      handler = (_r, res, n) =>
        n === 1 ? json(res, 429, {}, { 'retry-after': '1' }) : good(res);
      const started = Date.now();
      await expect(retrying().complete(REQUEST)).resolves.toBeDefined();
      expect(captured).toHaveLength(2);
      expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    });

    it('does not retry a 429 without retry-after', async () => {
      handler = (_r, res) => json(res, 429, {});
      const err = await failure(retrying());
      expect(err).toBeInstanceOf(SuggestionGeneratorRateLimitedError);
      expect(captured).toHaveLength(1);
    });

    it('does not retry a 429 whose retry-after is over 10 seconds', async () => {
      handler = (_r, res) => json(res, 429, {}, { 'retry-after': '11' });
      const err = await failure(retrying());
      expect(err).toBeInstanceOf(SuggestionGeneratorRateLimitedError);
      expect(
        (err as SuggestionGeneratorRateLimitedError).retryAfterSeconds,
      ).toBe(11);
      expect(captured).toHaveLength(1);
    });

    it('does not retry a 429 whose retry-after does not fit the deadline', async () => {
      handler = (_r, res) => json(res, 429, {}, { 'retry-after': '5' });
      const err = await failure(retrying({ OPENROUTER_TIMEOUT_MS: 3000 }));
      expect(err).toBeInstanceOf(SuggestionGeneratorRateLimitedError);
      expect(captured).toHaveLength(1);
    });

    it('does not retry a 5xx whose backoff does not fit the deadline', async () => {
      handler = (_r, res) => json(res, 503, {});
      const err = await failure(retrying({ OPENROUTER_TIMEOUT_MS: 400 }));
      expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
      expect(captured).toHaveLength(1);
    });

    it('does not retry when less than a second would remain after the wait', async () => {
      handler = (_r, res) => json(res, 503, {});
      await failure(retrying({ OPENROUTER_TIMEOUT_MS: 1400 }));
      expect(captured).toHaveLength(1);

      captured = [];
      handler = (_r, res) => json(res, 429, {}, { 'retry-after': '1' });
      await failure(retrying({ OPENROUTER_TIMEOUT_MS: 1900 }));
      expect(captured).toHaveLength(1);
    });

    it.each([400, 401, 403, 404, 408, 422])(
      'does not retry a %i',
      async (status) => {
        handler = (_r, res) => json(res, status, {});
        await failure(retrying({ OPENROUTER_MAX_RETRIES: 3 }));
        expect(captured).toHaveLength(1);
      },
    );

    it('does not retry finish_reason length or content_filter', async () => {
      handler = (_r, res) => json(res, 200, ok('x', {}, 'length'));
      expect(await failure(retrying())).toBeInstanceOf(
        SuggestionGenerationTruncatedError,
      );
      expect(captured).toHaveLength(1);

      captured = [];
      handler = (_r, res) => json(res, 200, ok('x', {}, 'content_filter'));
      expect(await failure(retrying())).toBeInstanceOf(
        SuggestionGenerationRefusedError,
      );
      expect(captured).toHaveLength(1);
    });

    it('does not retry a timeout, even with retries available', async () => {
      handler = () => {
        /* never respond */
      };
      const err = await failure(
        retrying({ OPENROUTER_MAX_RETRIES: 3, OPENROUTER_TIMEOUT_MS: 200 }),
      );
      expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
      expect(captured).toHaveLength(1);
    });

    it('shares the retry budget with the repair retry', async () => {
      // 503 (retried), prose, then the repair attempt succeeds.
      handler = (_r, res, n) => {
        if (n === 1) json(res, 503, {});
        else if (n === 2) json(res, 200, ok('prose'));
        else good(res);
      };
      await expect(retrying().complete(REQUEST)).resolves.toBeDefined();
      expect(captured).toHaveLength(3);

      // 503 (retried), prose, then a 503 on the repair: budget is spent.
      captured = [];
      handler = (_r, res, n) => {
        if (n === 2) json(res, 200, ok('prose'));
        else json(res, 503, {});
      };
      const err = await failure(retrying());
      expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
      expect(captured).toHaveLength(3);
    });

    it('bounds all attempts by the single deadline', async () => {
      handler = (_r, res, n) => {
        if (n === 1) json(res, 503, {});
        // the retry hangs and must abort at the shared deadline
      };
      const started = Date.now();
      const err = await failure(retrying({ OPENROUTER_TIMEOUT_MS: 2200 }));
      expect(err).toBeInstanceOf(SuggestionGeneratorUnavailableError);
      expect(captured).toHaveLength(2);
      expect(Date.now() - started).toBeLessThan(2900);
    });
  });

  describe('beforeAttempt hook', () => {
    const withHook = (hook: jest.Mock) => ({ ...REQUEST, beforeAttempt: hook });
    const retrying = () =>
      gateway({ OPENROUTER_MAX_RETRIES: 2, OPENROUTER_TIMEOUT_MS: 10_000 });
    const good = (res: ServerResponse) => json(res, 200, ok('{"a":"fine"}'));

    it('runs once before a single call', async () => {
      handler = (_r, res) => good(res);
      const hook = jest.fn().mockResolvedValue(undefined);

      await gateway().complete(withHook(hook));

      expect(hook).toHaveBeenCalledTimes(1);
      expect(captured).toHaveLength(1);
    });

    it('runs before each attempt of a retry', async () => {
      handler = (_r, res, n) => (n < 3 ? json(res, 503, {}) : good(res));
      const order: string[] = [];
      const hook = jest.fn(() => {
        // Called before the request for this attempt is received.
        order.push(`hook after ${captured.length} requests`);
        return Promise.resolve();
      });

      await retrying().complete(withHook(hook));

      expect(captured).toHaveLength(3);
      expect(hook).toHaveBeenCalledTimes(3);
      expect(order).toEqual([
        'hook after 0 requests',
        'hook after 1 requests',
        'hook after 2 requests',
      ]);
    });

    it('runs again for the repair retry', async () => {
      handler = (_r, res, n) =>
        json(res, 200, ok(n === 1 ? 'not json' : '{"a":"fixed"}'));
      const hook = jest.fn().mockResolvedValue(undefined);

      await gateway().complete(withHook(hook));

      expect(captured).toHaveLength(2);
      expect(hook).toHaveBeenCalledTimes(2);
    });

    it('stops everything when the hook throws, with the error unchanged and no provider call', async () => {
      handler = (_r, res) => good(res);
      const quotaError = new Error('quota spent');
      const hook = jest.fn().mockRejectedValue(quotaError);

      const err = await failure2(retrying(), withHook(hook));

      expect(err).toBe(quotaError);
      expect(hook).toHaveBeenCalledTimes(1);
      expect(captured).toHaveLength(0);
    });

    it('stops retrying when the hook throws on a later attempt', async () => {
      handler = (_r, res) => json(res, 503, {});
      const quotaError = new Error('quota spent');
      const hook = jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValue(quotaError);

      const err = await failure2(retrying(), withHook(hook));

      expect(err).toBe(quotaError);
      expect(hook).toHaveBeenCalledTimes(2);
      expect(captured).toHaveLength(1);
    });

    it('stops the repair retry when the hook throws on it', async () => {
      handler = (_r, res) => json(res, 200, ok('not json'));
      const quotaError = new Error('quota spent');
      const hook = jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValue(quotaError);

      const err = await failure2(gateway(), withHook(hook));

      expect(err).toBe(quotaError);
      expect(captured).toHaveLength(1);
    });

    async function failure2(
      g: OpenRouterGateway,
      request: typeof REQUEST,
    ): Promise<Error> {
      try {
        await g.complete(request);
      } catch (e) {
        return e as Error;
      }
      throw new Error('expected failure');
    }
  });
});
