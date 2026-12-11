import { ConnectorProvider } from './connector-provider';

export const CONNECTOR_TOOL_GATEWAY = Symbol('ConnectorToolGateway');

/**
 * A connector tool the context engine may call, in plain domain types — no
 * SDK types leak here. `name` is the provider's tool slug (e.g.
 * `GITHUB_GET_A_REPOSITORY`), passed back verbatim on execute.
 */
export interface ConnectorToolSchema {
  name: string;
  description: string;
  provider: ConnectorProvider;
  /** JSON Schema of the tool's arguments. */
  inputSchema: Record<string, unknown>;
}

export interface ExecuteConnectorToolInput {
  /** MemoFlow user id — the Composio user the connection belongs to. */
  userId: string;
  composioAccountId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface ConnectorToolResult {
  successful: boolean;
  /** Serialized provider output, cut to the configured byte cap. */
  data: string;
  error?: string;
  /** True when `data` was cut to fit the byte cap. */
  truncated: boolean;
}

/** The tool call did not finish within the configured timeout. */
export class ConnectorToolTimeoutError extends Error {
  constructor(message = 'The connector tool call timed out') {
    super(message);
    this.name = 'ConnectorToolTimeoutError';
  }
}

/** The tool provider (Composio / the connected service) failed the call. */
export class ConnectorToolUpstreamError extends Error {
  constructor(message = 'The connector tool provider failed the call') {
    super(message);
    this.name = 'ConnectorToolUpstreamError';
  }
}

/** The tool is not allowed by the read-only policy. */
export class ConnectorToolNotAllowedError extends Error {
  constructor(message = 'The connector tool is not allowed') {
    super(message);
    this.name = 'ConnectorToolNotAllowedError';
  }
}

/**
 * Runs connector tools on behalf of the context engine. Implemented by
 * `ComposioToolGateway` (infrastructure — the only layer allowed to import
 * `@composio/core`). Implementations list and execute only tools the
 * read-only policy (`isReadOnlyConnectorTool`) allows.
 */
export interface ConnectorToolGateway {
  listTools(provider: ConnectorProvider): Promise<ConnectorToolSchema[]>;
  /**
   * @throws ConnectorToolNotAllowedError the tool fails the read-only policy
   * @throws ConnectorToolTimeoutError the call exceeded the timeout
   * @throws ConnectorToolUpstreamError the provider call itself failed
   */
  executeTool(input: ExecuteConnectorToolInput): Promise<ConnectorToolResult>;
}
