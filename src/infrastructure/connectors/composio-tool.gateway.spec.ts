import { ConfigService } from '@nestjs/config';
import { ConnectorProvider } from '../../domain/connectors/connector-provider';
import {
  ConnectorToolNotAllowedError,
  ConnectorToolTimeoutError,
  ConnectorToolUpstreamError,
} from '../../domain/connectors/connector-tool-gateway.port';
import { ComposioClientProvider } from './composio-client.provider';
import {
  ComposioToolGateway,
  readOnlyHintFromTags,
} from './composio-tool.gateway';

function build(
  client: unknown,
  settings: Record<string, number> = {},
): ComposioToolGateway {
  const provider = {
    getClient: () => Promise.resolve(client),
  } as unknown as ComposioClientProvider;
  const config = {
    getOrThrow: (key: string) =>
      settings[key] ??
      (
        {
          CE_TOOL_TIMEOUT_MS: 20_000,
          CE_TOOL_RESULT_MAX_BYTES: 20_000,
        } as Record<string, number>
      )[key],
  } as unknown as ConfigService;
  return new ComposioToolGateway(provider, config);
}

describe('readOnlyHintFromTags', () => {
  it('maps tags to a tri-state hint', () => {
    expect(readOnlyHintFromTags(undefined)).toBeUndefined();
    expect(readOnlyHintFromTags(['important'])).toBeUndefined();
    expect(readOnlyHintFromTags(['readOnlyHint'])).toBe(true);
    expect(readOnlyHintFromTags(['destructiveHint'])).toBe(false);
    expect(readOnlyHintFromTags(['readOnlyHint:false'])).toBe(false);
    expect(readOnlyHintFromTags(['readOnlyHint', 'destructiveHint'])).toBe(
      false,
    );
  });
});

describe('ComposioToolGateway.listTools', () => {
  const rawTools = [
    { slug: 'GITHUB_GET_A_REPOSITORY', name: 'Get repo', description: 'Gets' },
    { slug: 'GITHUB_CREATE_AN_ISSUE', name: 'Create issue' },
    { slug: 'GITHUB_LIST_ISSUES', name: 'List', tags: ['destructiveHint'] },
    { slug: 'TRELLO_GET_BOARDS', name: 'Boards' },
    {
      slug: 'GITHUB_LIST_COMMITS',
      name: 'Commits',
      tags: ['readOnlyHint'],
      inputParameters: { type: 'object', properties: { repo: {} } },
    },
  ];

  it('keeps only read-only tools of the provider and maps them to domain types', async () => {
    const getRawComposioTools = jest.fn().mockResolvedValue(rawTools);
    const gateway = build({ tools: { getRawComposioTools } });

    const tools = await gateway.listTools(ConnectorProvider.Github);

    expect(getRawComposioTools).toHaveBeenCalledWith(
      expect.objectContaining({ toolkits: ['github'] }),
    );
    expect(tools.map((t) => t.name)).toEqual([
      'GITHUB_GET_A_REPOSITORY',
      'GITHUB_LIST_COMMITS',
    ]);
    expect(tools[0]).toEqual({
      name: 'GITHUB_GET_A_REPOSITORY',
      description: 'Gets',
      provider: 'github',
      inputSchema: { type: 'object', properties: {} },
    });
    expect(tools[1].inputSchema).toEqual({
      type: 'object',
      properties: { repo: {} },
    });
  });

  it('maps an SDK failure to an upstream error', async () => {
    const gateway = build({
      tools: {
        getRawComposioTools: jest.fn().mockRejectedValue(new Error('x')),
      },
    });
    await expect(gateway.listTools(ConnectorProvider.Github)).rejects.toThrow(
      ConnectorToolUpstreamError,
    );
  });
});

function toolsClient(
  execute: jest.Mock,
  meta: unknown = { slug: 'x', tags: [] },
) {
  return {
    tools: {
      execute,
      getRawComposioToolBySlug:
        meta instanceof Error
          ? jest.fn().mockRejectedValue(meta)
          : jest.fn().mockResolvedValue(meta),
    },
  };
}

describe('ComposioToolGateway.executeTool', () => {
  const base = {
    userId: 'user-1',
    composioAccountId: 'ca_1',
    arguments: { owner: 'a' },
  };

  it('executes with the user, connected account and arguments', async () => {
    const execute = jest
      .fn()
      .mockResolvedValue({ successful: true, data: { id: 1 }, error: null });
    const gateway = build(toolsClient(execute));

    const result = await gateway.executeTool({
      ...base,
      tool: 'GITHUB_GET_A_REPOSITORY',
    });

    expect(execute).toHaveBeenCalledWith('GITHUB_GET_A_REPOSITORY', {
      userId: 'user-1',
      connectedAccountId: 'ca_1',
      arguments: { owner: 'a' },
    });
    expect(result).toEqual({
      successful: true,
      data: '{"id":1}',
      truncated: false,
    });
  });

  it('truncates output to the byte cap and flags it', async () => {
    const execute = jest.fn().mockResolvedValue({
      successful: true,
      data: { text: 'é'.repeat(100) },
      error: null,
    });
    const gateway = build(toolsClient(execute), {
      CE_TOOL_RESULT_MAX_BYTES: 21,
    });

    const result = await gateway.executeTool({
      ...base,
      tool: 'NOTION_FETCH_DATA',
    });

    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.data, 'utf8')).toBeLessThanOrEqual(21);
    expect(result.data).not.toContain('�');
  });

  it('returns a failed provider result without throwing', async () => {
    const execute = jest
      .fn()
      .mockResolvedValue({ successful: false, data: {}, error: 'bad args' });
    const gateway = build(toolsClient(execute));

    await expect(
      gateway.executeTool({ ...base, tool: 'GITHUB_GET_A_REPOSITORY' }),
    ).resolves.toEqual({
      successful: false,
      data: '',
      error: 'bad args',
      truncated: false,
    });
  });

  it('rejects write tools and foreign-prefixed tools before calling Composio', async () => {
    const execute = jest.fn();
    const gateway = build(toolsClient(execute));

    for (const tool of ['GITHUB_CREATE_AN_ISSUE', 'SLACK_GET_USERS', 'x']) {
      await expect(gateway.executeTool({ ...base, tool })).rejects.toThrow(
        ConnectorToolNotAllowedError,
      );
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('maps a hung call to a timeout error', async () => {
    jest.useFakeTimers();
    try {
      const execute = jest.fn().mockReturnValue(new Promise(() => undefined));
      const gateway = build(toolsClient(execute), { CE_TOOL_TIMEOUT_MS: 50 });
      const pending = gateway.executeTool({
        ...base,
        tool: 'GITHUB_GET_A_REPOSITORY',
      });
      const assertion = expect(pending).rejects.toThrow(
        ConnectorToolTimeoutError,
      );
      await jest.advanceTimersByTimeAsync(60);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  /** Mirrors SDK 0.13.1: every retrieve failure is wrapped as not-found. */
  function wrappedLookupError(cause?: Error): Error {
    const err = new Error('Unable to retrieve tool', { cause });
    err.name = 'ComposioToolNotFoundError';
    return err;
  }

  function httpError(status: number): Error {
    return Object.assign(new Error(`HTTP ${status}`), { status });
  }

  it('maps a wrapped lookup error whose cause is a 404 to not allowed, without executing', async () => {
    const execute = jest.fn();
    const gateway = build(
      toolsClient(execute, wrappedLookupError(httpError(404))),
    );
    await expect(
      gateway.executeTool({ ...base, tool: 'GITHUB_GET_NOPE' }),
    ).rejects.toThrow(ConnectorToolNotAllowedError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('maps a bare 404 lookup error to not allowed', async () => {
    const execute = jest.fn();
    const gateway = build(toolsClient(execute, httpError(404)));
    await expect(
      gateway.executeTool({ ...base, tool: 'GITHUB_GET_NOPE' }),
    ).rejects.toThrow(ConnectorToolNotAllowedError);
  });

  it.each([
    ['cause 401', () => wrappedLookupError(httpError(401))],
    ['cause 429', () => wrappedLookupError(httpError(429))],
    ['cause 500', () => wrappedLookupError(httpError(500))],
    ['cause without status', () => wrappedLookupError(new Error('ECONNRESET'))],
    ['no cause', () => wrappedLookupError()],
  ])(
    'maps a wrapped not-found lookup error with %s to an upstream error, without executing',
    async (_label, makeErr) => {
      const execute = jest.fn();
      const gateway = build(toolsClient(execute, makeErr()));
      await expect(
        gateway.executeTool({ ...base, tool: 'GITHUB_GET_A_REPOSITORY' }),
      ).rejects.toThrow(ConnectorToolUpstreamError);
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it('maps any other lookup error to an upstream error, without executing', async () => {
    const execute = jest.fn();
    const gateway = build(toolsClient(execute, new Error('network down')));
    await expect(
      gateway.executeTool({ ...base, tool: 'GITHUB_GET_A_REPOSITORY' }),
    ).rejects.toThrow(ConnectorToolUpstreamError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('maps a hung lookup to an upstream error (not a timeout), without executing', async () => {
    jest.useFakeTimers();
    try {
      const execute = jest.fn();
      const client = toolsClient(execute);
      client.tools.getRawComposioToolBySlug = jest
        .fn()
        .mockReturnValue(new Promise(() => undefined));
      const gateway = build(client, { CE_TOOL_TIMEOUT_MS: 50 });
      const pending = gateway.executeTool({
        ...base,
        tool: 'GITHUB_GET_A_REPOSITORY',
      });
      const assertion = expect(pending).rejects.toThrow(
        ConnectorToolUpstreamError,
      );
      await jest.advanceTimersByTimeAsync(60);
      await assertion;
      expect(execute).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('maps a client-init failure to an upstream error', async () => {
    const provider = {
      getClient: () => Promise.reject(new Error('COMPOSIO_API_KEY missing')),
    } as unknown as ComposioClientProvider;
    const config = {
      getOrThrow: () => 20_000,
    } as unknown as ConfigService;
    const gateway = new ComposioToolGateway(provider, config);
    await expect(
      gateway.executeTool({ ...base, tool: 'GITHUB_GET_A_REPOSITORY' }),
    ).rejects.toThrow(ConnectorToolUpstreamError);
  });

  it('enforces the tag hint: a destructive-tagged tool is rejected on execute', async () => {
    const execute = jest.fn();
    const gateway = build(
      toolsClient(execute, { slug: 'GITHUB_GET_A', tags: ['destructiveHint'] }),
    );
    await expect(
      gateway.executeTool({ ...base, tool: 'GITHUB_GET_A' }),
    ).rejects.toThrow(ConnectorToolNotAllowedError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('maps unserializable output to an upstream error', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const execute = jest
      .fn()
      .mockResolvedValue({ successful: true, data: cyclic, error: null });
    const gateway = build(toolsClient(execute));
    await expect(
      gateway.executeTool({ ...base, tool: 'GITHUB_GET_A_REPOSITORY' }),
    ).rejects.toThrow(ConnectorToolUpstreamError);
  });

  it('maps an SDK rejection to an upstream error', async () => {
    const execute = jest.fn().mockRejectedValue(new Error('boom'));
    const gateway = build(toolsClient(execute));
    await expect(
      gateway.executeTool({ ...base, tool: 'GITHUB_GET_A_REPOSITORY' }),
    ).rejects.toThrow(ConnectorToolUpstreamError);
  });
});
