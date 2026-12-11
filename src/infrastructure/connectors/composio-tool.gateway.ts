import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConnectorProvider } from '../../domain/connectors/connector-provider';
import {
  ConnectorToolGateway,
  ConnectorToolNotAllowedError,
  ConnectorToolResult,
  ConnectorToolSchema,
  ConnectorToolTimeoutError,
  ConnectorToolUpstreamError,
  ExecuteConnectorToolInput,
} from '../../domain/connectors/connector-tool-gateway.port';
import { isReadOnlyConnectorTool } from '../../domain/connectors/connector-tool-policy';
import { ComposioClientProvider } from './composio-client.provider';

/** Upper bound on tools fetched per toolkit (the SDK's default page is small). */
const TOOL_LIST_LIMIT = 1000;
const MAX_ERROR_CHARS = 1000;

/**
 * Loggable summary of an SDK error: class name plus HTTP status when
 * present. Never the message — Composio messages may echo call arguments.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return 'non-Error';
  const status = httpStatusOf(err);
  const cause = (err as { cause?: unknown }).cause;
  const causeStatus = cause instanceof Error ? httpStatusOf(cause) : undefined;
  const parts = [err.name];
  if (status !== undefined) parts.push(`status ${status}`);
  if (cause instanceof Error) {
    parts.push(
      causeStatus !== undefined
        ? `cause ${cause.name} status ${causeStatus}`
        : `cause ${cause.name}`,
    );
  }
  return parts.length === 1
    ? err.name
    : `${parts[0]} (${parts.slice(1).join(', ')})`;
}

function httpStatusOf(err: object): number | undefined {
  const status =
    (err as { statusCode?: unknown }).statusCode ??
    (err as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * True only for a genuine "tool does not exist" answer. SDK 0.13.1's
 * `getRawComposioToolBySlug` wraps EVERY retrieve failure (401, 429, 5xx,
 * network) in `ComposioToolNotFoundError` with the original error as
 * `cause`, so the wrapper's name alone proves nothing: require an HTTP 404
 * on the error itself or on its cause. Anything else is an upstream failure
 * (fail closed as 502, never as a misleading 403).
 */
function isToolNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (httpStatusOf(err) === 404) return true;
  const cause = (err as { cause?: unknown }).cause;
  return (
    err.name === 'ComposioToolNotFoundError' &&
    typeof cause === 'object' &&
    cause !== null &&
    httpStatusOf(cause) === 404
  );
}

/**
 * Composio publishes MCP-style behaviour hints as plain tags on each tool
 * (`readOnlyHint`, `destructiveHint`, ...). SDK 0.13.1 exposes no typed
 * annotations object, only `tags`. A destructive tag, or an explicit
 * `readOnlyHint:false`-style tag, counts as "explicitly not read-only"; a
 * bare `readOnlyHint` tag as read-only; no tag as "no hint".
 */
export function readOnlyHintFromTags(
  tags: readonly string[] | undefined,
): boolean | undefined {
  if (!tags) return undefined;
  const normalized = tags.map((t) => t.toLowerCase().replace(/\s+/g, ''));
  if (
    normalized.some(
      (t) =>
        t === 'destructivehint' ||
        t === 'destructivehint:true' ||
        t === 'readonlyhint:false' ||
        t === 'readonlyhint=false',
    )
  ) {
    return false;
  }
  if (normalized.some((t) => t === 'readonlyhint' || t === 'readonlyhint:true'))
    return true;
  return undefined;
}

/**
 * Executes connector tools through Composio on behalf of the context engine.
 * Only tools passing the domain read-only policy are listed or executed
 * (the policy is re-checked on execute as defense in depth).
 */
@Injectable()
export class ComposioToolGateway implements ConnectorToolGateway {
  private readonly logger = new Logger(ComposioToolGateway.name);
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(
    private readonly clientProvider: ComposioClientProvider,
    config: ConfigService,
  ) {
    // Defaults live in env.validation.ts only.
    this.timeoutMs = config.getOrThrow<number>('CE_TOOL_TIMEOUT_MS');
    this.maxBytes = config.getOrThrow<number>('CE_TOOL_RESULT_MAX_BYTES');
  }

  async listTools(provider: ConnectorProvider): Promise<ConnectorToolSchema[]> {
    const client = await this.clientProvider.getClient();
    let tools: Awaited<ReturnType<typeof client.tools.getRawComposioTools>>;
    try {
      tools = await client.tools.getRawComposioTools({
        toolkits: [provider],
        limit: TOOL_LIST_LIMIT,
      });
    } catch (err) {
      this.logger.warn(
        `Listing ${provider} tools failed: ${describeError(err)}`,
      );
      throw new ConnectorToolUpstreamError();
    }

    return tools
      .filter((tool) =>
        isReadOnlyConnectorTool({
          provider,
          slug: tool.slug,
          readOnlyHint: readOnlyHintFromTags(tool.tags),
        }),
      )
      .map((tool) => ({
        name: tool.slug,
        description: tool.description ?? tool.name,
        provider,
        inputSchema: tool.inputParameters ?? {
          type: 'object',
          properties: {},
        },
      }));
  }

  async executeTool(
    input: ExecuteConnectorToolInput,
  ): Promise<ConnectorToolResult> {
    const provider = this.providerOf(input.tool);
    if (!provider || !isReadOnlyConnectorTool({ provider, slug: input.tool })) {
      throw new ConnectorToolNotAllowedError();
    }

    let client: Awaited<ReturnType<ComposioClientProvider['getClient']>>;
    try {
      client = await this.clientProvider.getClient();
    } catch (err) {
      // e.g. missing COMPOSIO_API_KEY: nothing reached the provider.
      this.logger.error(`Composio client init failed: ${describeError(err)}`);
      throw new ConnectorToolUpstreamError();
    }

    // Fail closed: the tool's own metadata (tags) is authoritative here, so
    // fetch it by slug, under its own deadline. A lookup that never reached
    // the provider's execute path is an upstream failure (502, refunded),
    // not an execute timeout (504).
    let readOnlyHint: boolean | undefined;
    try {
      const meta = await this.withDeadline(
        client.tools.getRawComposioToolBySlug(input.tool),
        () => new ConnectorToolUpstreamError(),
      );
      readOnlyHint = readOnlyHintFromTags(meta.tags);
    } catch (err) {
      if (isToolNotFound(err)) throw new ConnectorToolNotAllowedError();
      this.logger.warn(
        `Tool ${input.tool} metadata lookup failed: ${describeError(err)}`,
      );
      throw err instanceof ConnectorToolUpstreamError
        ? err
        : new ConnectorToolUpstreamError();
    }
    if (
      !isReadOnlyConnectorTool({ provider, slug: input.tool, readOnlyHint })
    ) {
      throw new ConnectorToolNotAllowedError();
    }

    let response: Awaited<ReturnType<typeof client.tools.execute>>;
    try {
      response = await this.withDeadline(
        client.tools.execute(input.tool, {
          userId: input.userId,
          connectedAccountId: input.composioAccountId,
          arguments: input.arguments,
        }),
        () => new ConnectorToolTimeoutError(),
      );
    } catch (err) {
      if (err instanceof ConnectorToolTimeoutError) throw err;
      this.logger.warn(
        `Tool ${input.tool} failed upstream: ${describeError(err)}`,
      );
      throw new ConnectorToolUpstreamError();
    }

    if (!response.successful) {
      return {
        successful: false,
        data: '',
        error: (response.error ?? 'Tool call failed').slice(0, MAX_ERROR_CHARS),
        truncated: false,
      };
    }
    const { text, truncated } = this.serialize(response.data);
    return { successful: true, data: text, truncated };
  }

  /** Races `work` against `CE_TOOL_TIMEOUT_MS`; `onTimeout` builds the error. */
  private async withDeadline<T>(
    work: Promise<T>,
    onTimeout: () => Error,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), this.timeoutMs);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves which allowed provider a slug's toolkit prefix names. */
  private providerOf(slug: string): ConnectorProvider | null {
    const prefix = slug.split('_')[0]?.toLowerCase();
    return (
      Object.values(ConnectorProvider).find((p) => (p as string) === prefix) ??
      null
    );
  }

  private serialize(data: unknown): { text: string; truncated: boolean } {
    let json: string;
    try {
      json = JSON.stringify(data ?? null);
    } catch {
      throw new ConnectorToolUpstreamError('unserializable tool output');
    }
    const buf = Buffer.from(json, 'utf8');
    if (buf.length <= this.maxBytes) return { text: json, truncated: false };
    // Cut on the byte cap; drop a multibyte char split at the boundary.
    const cut = buf
      .subarray(0, this.maxBytes)
      .toString('utf8')
      .replace(/\uFFFD+$/u, '');
    return { text: cut, truncated: true };
  }
}
