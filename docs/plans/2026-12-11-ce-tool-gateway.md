# Plan: API runs the MCP tool calls, n8n keeps orchestrating context gathering

> **Superseded in part (2026-12-11):** the gateway shipped as **optional**. n8n may keep
> its own Composio credentials (direct mode) or use these endpoints (gateway mode); see
> `docs/contracts/context-engine.md` → "Connector access: direct vs gateway". The
> decision below records the original intent.

## Context

Today the context engine (CE) is an n8n environment. It consumes `ctx.gather.requests`
over RabbitMQ, uses **its own Composio credentials** to resolve each connector's MCP server
from `provider` + `composio_account_id`, runs per-connector agents, and publishes chunks
to `ctx.gather.results` (`docs/contracts/context-engine.md`).

Decision (from the user): **the API does the MCP work and n8n still orchestrates.** n8n
keeps the RabbitMQ workflow and the agent loop. Every connector tool call goes through new
internal API endpoints, and the API runs them through Composio. Results:
- n8n no longer needs Composio credentials. Composio access stays in one place, the API.
- The API checks every tool call: it must belong to the job's own user and requested
  active connectors, and the job must still be `gathering`.
- The RabbitMQ wire contract (v1) stays the same, so the frontend is unaffected.

## API changes (memoflow-api)

Follows the usual clean-architecture slice: implementer → code-reviewer + api-reviewer →
docs-maintainer → /commit on `feature/ce-tool-gateway` off `development`.

1. **Domain port**: `src/domain/connectors/connector-tool-gateway.port.ts`
   - `CONNECTOR_TOOL_GATEWAY` symbol.
   - `listTools(provider): Promise<ConnectorToolSchema[]>`.
   - `executeTool({ userId, composioAccountId, tool, arguments }): Promise<ConnectorToolResult>`.
   - Plain domain types only; no SDK types leak into the domain.
   - `connector-tool-allowlist.ts`: a fixed list of **read-only** tool slugs for each
     `ConnectorProvider` (trello / notion / github). Gathering context must never write to
     a user's accounts.
2. **Infrastructure**: `src/infrastructure/connectors/composio-tool.gateway.ts`
   - Reuses the lazy dynamic-import client pattern from `composio.gateway.ts` (pull it
     into a shared `composio-client.provider.ts` so there's one client).
   - `composio.tools.getRawComposioTools({ toolkits: [provider] })`, filtered to the allowlist.
   - `composio.tools.execute(slug, { userId, connectedAccountId, arguments })`.
   - Each call has a timeout, and the output is cut down to a byte cap before returning.
3. **Application**: `src/application/context/`
   - `ListJobToolsUseCase(jobId)`: loads the job with `PlanningJobRepository.findById`,
     requires `status === gathering`, and returns the tools for the job's requested
     connectors that are also active connections (reusing
     `resolveActiveConnectorReferences` + `ConnectorConnectionRepository.findActiveByUser`).
   - `ExecuteJobToolUseCase(jobId, provider, tool, args)` makes the same job and connector
     checks. It also checks that the tool is on the allowlist and that the per-job budget
     isn't used up. The budget is enforced with a new repository method
     `incrementToolCalls(id, max)`, an atomic Mongo `$inc` guarded on `tool_calls < max`.
     Over budget → 429. Then it runs the tool and records an audit entry (existing `audit` slice).
4. **Mongo**: add `tool_calls: number` (default 0) to `planning_jobs`, in the schema doc
   first and then in `planning-job.schema.ts`. No PG migration is needed.
5. **Presentation**: `src/presentation/context/context-engine-tools.controller.ts`
   - `GET  /internal/context/jobs/:jobId/tools`
   - `POST /internal/context/jobs/:jobId/tools/execute`, body DTO
     `{ provider: ConnectorProvider, tool: string, arguments: object }`
     (class-validator + Swagger).
   - `ContextEngineServiceGuard`: checks `Authorization: Bearer <CONTEXT_ENGINE_SERVICE_KEY>`
     with a timing-safe compare. Returns 503 when the key isn't configured. Not JWT.
   - Hidden from public Swagger through the existing `shared/swagger-exposure` helper.
     Has its own throttle bucket.
6. **Config**: in `env.validation.ts` + `.env.example`
   - `CONTEXT_ENGINE_SERVICE_KEY`: optional, ≥32 chars.
   - `CE_TOOL_CALL_MAX_PER_JOB`: default 50.
   - `CE_TOOL_RESULT_MAX_BYTES`: default 20000.
   - `CE_TOOL_TIMEOUT_MS`: default 20000.
7. **Docs**
   - `docs/contracts/context-engine.md`: new §7 "Tool gateway (CE → API, HTTP)" covering
     endpoints, auth, error codes and budget. Update §2 so `composio_account_id` is
     informational and n8n no longer resolves MCP itself. `schema_version` stays 1.
   - Also update `database-schema.md`, the README env table, and the roadmap item 7 status.

Kept unchanged: the RabbitMQ topology, the request/result schemas, results consumer, WebSocket
relay, gather timeout and the HTTP/stub fallback.

## What the n8n team changes

1. **Remove Composio credentials and MCP client nodes** from the CE workflows.
2. **Agent tools become HTTP calls to the API**:
   - At job start: `GET {API}/internal/context/jobs/{job_id}/tools` returns the tool
     schemas (name, description, JSON-schema params) for this job's connectors. Register
     them as the agent's tools.
   - Each tool invocation: `POST {API}/internal/context/jobs/{job_id}/tools/execute` with
     `{ provider, tool, arguments }`.
   - Both requests send the header `Authorization: Bearer <CONTEXT_ENGINE_SERVICE_KEY>`,
     stored as an n8n credential.
3. **Handle the new error responses**:
   - 409: the job is no longer gathering. Stop work and publish nothing more.
   - 429: the tool budget is used up. Finish with what was gathered and emit the terminal
     `completed`.
   - 403: the tool isn't allowed. Tell the agent the tool can't be used.
   - 502/504: the provider or Composio failed. The agent may skip that tool.
4. **Unchanged for n8n**: consuming `ctx.gather.requests`, `job_id` dedupe, publishing
   `data` chunks + one terminal `status` chunk to `ctx.gather.results`, and nack→DLQ.
5. **Config per environment**: an API base URL (dev/staging/prod Render URLs) + the service
   key. Every environment's API needs the matching `CONTEXT_ENGINE_SERVICE_KEY`.

## What the frontend team changes

**Nothing is required.** The frontend still only uses `POST /planning-jobs` plus the `planning.*`
WebSocket events, and the new endpoints are internal (service key, not a user JWT).
Optional: show the non-terminal `status` progress messages n8n may now send per tool call
(for example "Reading Trello boards…"). These already arrive over the existing relay.

## Verification

- Unit specs:
  - Both use-cases, testing wrong status → 409, connector not requested or not active → 403,
    tool not on the allowlist → 403, budget exceeded → 429, and that output is truncated.
  - The guard: missing, wrong and unset key.
  - The Composio tool gateway, with the client mocked.
- e2e (`test/`): seed a user + active connection + a `gathering` job, call both endpoints
  with the Composio gateway stubbed, and confirm that a JWT-only call is rejected.
- `npm run lint && npm run build && npm test && npm run test:e2e` all green.
- Live on dev (owner-run): set the key on Render dev, point n8n at it, create a planning job
  for a user with Trello connected, then watch the tool calls in API logs, the chunks over
  WebSocket and the job reaching `completed`.
