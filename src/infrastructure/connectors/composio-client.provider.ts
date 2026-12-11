import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// Type-only import — erased at compile time, so this does not pull the ESM
// runtime module into a CommonJS `require`. The runtime class is loaded via
// a cached dynamic `import()` below.
import type { Composio as ComposioClient } from '@composio/core';

/**
 * Single, lazily-created Composio client shared by `ComposioGateway`
 * (connections) and `ComposioToolGateway` (tool execution).
 *
 * `@composio/core` is ESM-only; this project compiles to CommonJS. A static
 * `import { Composio } from '@composio/core'` would fail at runtime under
 * `require()`, so the client class is loaded via dynamic `import()` (which
 * Node's CommonJS loader supports natively) and memoized so it only happens
 * once per process.
 */
@Injectable()
export class ComposioClientProvider {
  private clientPromise: Promise<ComposioClient> | null = null;

  constructor(private readonly config: ConfigService) {}

  getClient(): Promise<ComposioClient> {
    if (!this.clientPromise) {
      this.clientPromise = this.createClient();
    }
    return this.clientPromise;
  }

  private async createClient(): Promise<ComposioClient> {
    const { Composio } = await import('@composio/core');
    return new Composio({
      apiKey: this.config.getOrThrow<string>('COMPOSIO_API_KEY'),
      baseURL: this.config.get<string>('COMPOSIO_BASE_URL'),
    });
  }
}
