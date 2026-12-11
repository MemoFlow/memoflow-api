# Context-Engine Transport Contract

> **Status: implemented on both sides; the dev round trip after the November 2026
> broker rebuild is not yet confirmed from the API side.** The API side
> (`feature/rabbitmq-transport`) and the n8n-hosted context-engine consumer/producer
> exist. A round trip was verified end-to-end on 2026-07-20 (~600ms, and a result for an
> unknown `job_id` dead-letters correctly instead of hanging). In November 2026 the dev
> broker (CloudAMQP free tier, actually **LavinMQ** under the hood: `amqps://` TLS-only,
> port `5671`) and n8n were recreated and reconnected, which the owner reports as good;
> no end-to-end run from the API side has been recorded since. Flag-gated by
> `RABBITMQ_URL`: unset keeps the legacy synchronous `ContextEngineHttpClient`/stub path
> active, so no broker is required to boot. Staging and production still need their own
> `RABBITMQ_URL` provisioned before their first deploys.
> **Two connector-access modes (gateway code on `feature/ce-tool-gateway`, optional):**
> the CE either holds its own Composio credentials and resolves each connector's MCP
> server itself (**direct mode**, unchanged and fully supported), or runs every connector
> tool call through the API's internal HTTP endpoints (**gateway mode**, §7, opt-in). The
> n8n team chooses, per connector if it likes. The RabbitMQ wire contract is identical
> in both modes (`schema_version` stays 1). See "Connector access: direct vs gateway".
> **Audience:** the context-engine (n8n) team and the MemoFlow frontend team.
> **Machine-readable schemas:** [`context-request.schema.json`](./context-request.schema.json),
> [`context-result.schema.json`](./context-result.schema.json).

MemoFlow's planning pipeline gathers connector context for a job through an **external
context engine** (an n8n environment that drives per-connector agents; their tool calls
go straight to Composio in direct mode, or through the API's optional tool gateway, §7).
Because real
MCP gathering far exceeds a synchronous HTTP timeout, the API↔CE hop is **asynchronous
over RabbitMQ in both directions**, correlated by `job_id`.

> The API implements this transport, but only when `RABBITMQ_URL` is set. Unset (the
> default when developing locally via `.env`, in test/e2e, and in any environment
> without a provisioned broker), it falls back to the synchronous HTTP call
> (`ContextEngineHttpClient`). Setting `RABBITMQ_URL` **supersedes** the HTTP path for
> that environment — it is set today on the deployed `development` Render service.
> This document remains the agreed wire contract the CE team builds against.

## Overview & sequence

```
 Frontend            MemoFlow API                 RabbitMQ                Context engine (n8n)
    |  POST /planning-jobs  |                         |                            |
    |---------------------->| create planning_jobs    |                            |
    |   202 {job_id}        | (status: pending)       |                            |
    |<----------------------|                         |                            |
    |                       | publish request ------->| ctx.gather.requests        |
    |                       | (status: gathering)     |------ trigger ------------>| consume
    |                       |                         |                            | gather via MCP
    |                       |         ctx.gather.results <---- publish chunk (data, seq 0) ----|
    |   WS planning.status  |<-- consume + relay -----|                            |
    |<----------------------|                         |                            |
    |                       |         ctx.gather.results <---- publish chunk (data, seq 1) ----|
    |<-- WS (relay) --------|                         |                            |
    |                       |         ctx.gather.results <---- status: completed (terminal) --|
    |                       | assemble + plan (item 5)|                            |
    |   WS planning.completed| (status: completed)    |                            |
    |<----------------------|                         |                            |
```

The frontend never talks to RabbitMQ or the context engine — it only sees the existing
REST + WebSocket surface. The API relays result chunks to the browser over the WebSocket
gateway it already runs.

## Connector access: direct vs gateway

**What the context engine is for.** For a planning job, the CE gathers context from the
user's connected apps (Trello, Notion, GitHub). The API owns everything else: the job
record, publishing the request, relaying result chunks to the browser, merging the
gathered context with the owner's sections and running the planner. Transport
selection: RabbitMQ (this contract) if `RABBITMQ_URL` is set, else the synchronous
`ContextEngineHttpClient` if `CONTEXT_ENGINE_URL` is set, else the built-in stub
gatherer. A job with no active connectors skips the engine entirely and plans from the
user's own sections.

**Two ways for the CE to reach connector tools.** Both are supported; the n8n team picks.

```
Direct mode (existing behaviour)
  n8n agent --(its own Composio key, MCP server from provider + composio_account_id)--> Composio --> provider

Gateway mode (opt-in)
  n8n agent --HTTP, bearer CONTEXT_ENGINE_SERVICE_KEY--> MemoFlow API --(API's COMPOSIO_API_KEY)--> Composio --> provider
```

| | Direct mode | Gateway mode |
| --- | --- | --- |
| RabbitMQ contract (§1-§4, request/result schemas, `schema_version` 1, chunk rules, timeout) | identical | identical |
| Who holds Composio access | n8n (its own key) and the API (its own key) | the API only |
| How tools are found | n8n resolves each connector's MCP server from `provider` + `composio_account_id` | `GET .../tools` returns the schemas |
| Job and owner scoping | n8n's own responsibility; its key can reach any user's connected account | enforced by the API: only the job's requested, actively connected connectors of the job owner |
| Read-only policy, per-job budget, output cap, call timeout | not enforced by the API | enforced by the API (§7) |
| Audit | none on the API side | `context.tool_executed` in `audit_logs` |
| Gateway endpoints | not used | closed (503) until `CONTEXT_ENGINE_SERVICE_KEY` is set |

`composio_account_id` stays in every request: direct mode uses it to resolve the MCP
server; gateway mode ignores it (the API looks up the connection itself). The gateway
endpoints answer only while the job is `gathering`, which is the RabbitMQ path.

**Trade-offs.**

| | Pros | Cons |
| --- | --- | --- |
| Gateway mode | One holder of Composio access; per-job owner scoping; guaranteed read-only; budget, timeout and output cap; audit `context.tool_executed`; consistent with the rule that Composio is the only token vault | An extra network hop per call, counted against the 2-minute gather timeout; the API becomes a runtime dependency for gathering and its load grows; the name-based read-only rule may refuse some legitimate read tools; n8n's built-in MCP client nodes cannot be used as-is; new capabilities need an API change and coordinated releases; one shared Composio rate-limit pool |
| Direct mode | No extra hop; n8n's MCP client nodes work as-is; new tools need no API change; independent releases; gathering does not depend on the API being up for tool calls; n8n's own Composio rate-limit pool | Several holders of Composio access; n8n's key can reach any user's connected account and nothing on the API side scopes it to the job owner; nothing on the API side enforces read-only, a budget or an output cap; calls are not audited |

**Choosing and migrating.** Nothing forces a move. The n8n team may switch per
connector or all at once, and mixing modes is fine. To adopt gateway mode, set
`CONTEXT_ENGINE_SERVICE_KEY` (min 32 chars) on the API and the same value in n8n, then
follow "Adopting gateway mode (optional)" below. To roll back, stop calling the
endpoints and use direct mode again; no API or queue change is needed.

**Open question.** `CONTEXT_GATHER_TIMEOUT_MS` (default 120000, 2 minutes) bounds the
whole gather. In gateway mode the per-job budget allows 50 calls at up to 20 s each
(`CE_TOOL_CALL_MAX_PER_JOB`, `CE_TOOL_TIMEOUT_MS`), far above that window. Decide
whether to raise the gather timeout, lower the budget or timeout, or rely on the agent
finishing early.

## §1 RabbitMQ topology

| Property | Value |
| --- | --- |
| Exchange | `context` (type: `topic`, durable) |
| Request routing key | `ctx.gather.request` |
| Request queue | `ctx.gather.requests` (durable) — **bound and consumed by n8n/CE** |
| Result routing key | `ctx.gather.result` |
| Result queue | `ctx.gather.results` (durable) — **bound and consumed by the API** |
| Dead-letter | `ctx.gather.requests.dlq`, `ctx.gather.results.dlq` (per-queue DLX for poison/rejected messages) |
| Connection | `amqps://` (TLS), credentials + vhost via `RABBITMQ_URL` |

**Message properties** (both directions):

- `content_type: application/json`, UTF-8 body.
- `message_id` = `correlation_id` = `job_id`.
- `delivery_mode: 2` (persistent).
- `timestamp` set at publish.

Consumers **ack** only after durably handling a message; on an unrecoverable error they
`nack` (no requeue) so it lands in the DLQ rather than hot-looping.

## §2 Request message — API → CE (`ctx.gather.requests`)

Body validated by [`context-request.schema.json`](./context-request.schema.json):

```json
{
  "schema_version": 1,
  "job_id": "665f1a2b3c4d5e6f7a8b9c0d",
  "user_id": "6f9619ff-8b86-d011-b42d-00cf4fc964ff",
  "prompt": "Draft an outline for chapter 3",
  "connectors": [
    { "provider": "trello", "mcp_url": null, "composio_account_id": "ca_abc123" }
  ],
  "requested_at": "2026-07-04T12:00:00.000Z"
}
```

- `connectors[]` is never empty: a job with no active connectors skips the context engine
  and plans directly from the user's own sections, so no request is published for it.
- `connectors[]` mirrors the API's `ConnectorMcpReference`
  (`src/domain/connectors/connector-gateway.port.ts`). `mcp_url` is **always `null`**.
  `composio_account_id` is the Composio connected-account id. In direct mode the CE
  resolves the connector's MCP server from `provider` + `composio_account_id`; in gateway
  mode (§7) it is not needed, because the API looks up the connection itself. Only
  **active** connections are sent.
- **Idempotency:** `job_id` is the dedupe key. A re-published request for a job already
  in flight (BullMQ retry, redelivery) MUST NOT trigger a second gather — the CE keys work
  by `job_id`.

## §3 Result messages — CE → API (`ctx.gather.results`)

Each message is one **chunk**, validated by
[`context-result.schema.json`](./context-result.schema.json). The CE emits `data` chunks
as context is gathered, then a **terminal `status` chunk** (`phase: completed` or
`failed`):

```json
{ "schema_version": 1, "job_id": "665f1a2b3c4d5e6f7a8b9c0d", "user_id": "6f96...64ff",
  "sequence": 0, "type": "data",
  "data": { "provider": "trello", "content": "{...}", "token_estimate": 420 } }
```
```json
{ "schema_version": 1, "job_id": "665f1a2b3c4d5e6f7a8b9c0d", "user_id": "6f96...64ff",
  "sequence": 1, "type": "status", "status": { "phase": "completed" } }
```

- **Ordering:** `sequence` is 0-based and monotonic per `job_id`. Chunks are **idempotent
  by `(job_id, sequence)`** — the API ignores a duplicate sequence.
- **Non-terminal vs terminal `status`:** the CE MAY emit non-terminal `status` chunks
  (`phase: started` / `gathering`) as progress signals interleaved with `data` chunks.
  Termination is gated by **`phase`, not `type`** — a consumer treats a `status` chunk as
  terminal only when `phase` is `completed` or `failed`, never merely because
  `type: status`.
- **Terminal marker:** exactly one terminal `status` chunk ends the job. `completed`
  hands the assembled context to the planning pipeline, which merges it with the job owner's retrieved sections before planning (see `ARCHITECTURE.md`; the CE sees none of this); `failed` (with
  `error_code`) marks the planning job `failed`.
- **WebSocket relay:** the API relays each `data`/`status` chunk to the owning user over
  the existing gateway (`src/presentation/context/planning.gateway.ts`, `planning.*`
  events) — the FE streams context live without knowing a second service exists.

## §4 Correlation & lifecycle

`job_id` (= `planning_jobs._id`) ties both hops. It drives these planning-job states
(the durable record stays `planning_jobs` in Mongo):

```
pending ── publish request ──▶ gathering ── terminal `completed` ──▶ planning ──▶ completed
                                   │
                                   └────────── terminal `failed` ─────────────▶ failed
```

- **Missing/duplicate chunk:** duplicates are ignored by `(job_id, sequence)`; a gap in
  `sequence` is tolerated (best-effort relay) — correctness rests on the terminal marker.
- **`failed` terminal chunk:** the job is marked `failed` and no planning runs. The API
  stores a fixed message, never the chunk's `message`, and keeps `error_code` only if it's
  `CONTEXT_ENGINE_TIMEOUT`; any other code becomes `CONTEXT_ENGINE_FAILED`.
- **Progress chunks:** a non-terminal status `message` is relayed live to the job owner, so
  it must be safe for users to read: no internal addresses, credentials or stack traces.
- **No-result timeout:** if no terminal chunk arrives within a configured window, the API
  fails the job (`error_code: CONTEXT_ENGINE_TIMEOUT`). The request queue's DLQ captures
  requests the CE never acked.

## §5 Responsibilities

**Context-engine (n8n) team implements:**
- Consume `ctx.gather.requests` (RabbitMQ trigger), keyed/deduped by `job_id`.
- Gather context by driving its agents, in either mode: **direct** (its own Composio
  credentials and MCP servers) or **gateway** (the API's tool gateway, §7, no Composio
  credentials needed). The mode is the CE team's choice and may differ per connector.
- Publish ordered `data` chunks then a terminal `status` chunk to `ctx.gather.results`,
  echoing `job_id`/`user_id`, per [`context-result.schema.json`](./context-result.schema.json).
- `nack`→DLQ on unrecoverable errors; keep processing idempotent.

**MemoFlow API provides** (implemented, flag-gated by `RABBITMQ_URL`):
- Publish requests to `ctx.gather.requests` per [`context-request.schema.json`](./context-request.schema.json).
- Consume `ctx.gather.results`, relay chunks to the FE over WebSocket, assemble context,
  resume/complete/fail the planning job.
- **Implementation notes:** the RabbitMQ client is `amqplib` via
  `amqp-connection-manager` (auto-reconnecting channel wrappers for both the publisher
  and the results consumer); topology (exchange/queue/routing-key names) is hardcoded
  per §1, not env-configurable — only the broker URL (`RABBITMQ_URL`) is. When
  `RABBITMQ_URL` is unset, `ContextEngineHttpClient`/the stub gather path stays active
  instead — the queue producer does not retire it, the two paths are switched on
  presence of that var. The `gathering`/`planning` states in §4 now exist in
  `JobStatus` (`src/domain/context/planning-job.ts`); `running` was **kept**, not
  dropped — it remains the status used by the legacy synchronous HTTP/stub path, which
  never transitions through `gathering`/`planning`. `docs/database-schema.md`'s
  `planning_jobs.status` enum reflects the same three-way split.

## §6 Versioning & non-goals

- `schema_version` is `1`; changes within v1 are **additive only** (new optional fields).
  A breaking change bumps the version and the routing keys (`ctx.gather.request.v2`).
- **Non-goals:** this contract does not cover the CE's internal agent orchestration, the
  LLM planner (OpenRouter, see `ARCHITECTURE.md`), or the frontend contract (the existing REST
  + WebSocket surface, Swagger `/docs`).

## §7 Tool gateway (CE → API, HTTP)

**Optional — gateway mode only.** Direct mode does not use these endpoints. In gateway
mode the CE keeps consuming `ctx.gather.requests` and orchestrating its agent, but every
connector tool call is an HTTP call to the API, which runs it through Composio. The
endpoints are internal (hidden from Swagger, own throttle bucket of 120 req/min) and are
not part of the frontend surface.

| Method + path | Purpose |
| --- | --- |
| `GET /internal/context/jobs/:jobId/tools` | tool schemas the agent may use for this job |
| `POST /internal/context/jobs/:jobId/tools/execute` | run one tool; body `{ "provider", "tool", "arguments" }` |

**Auth:** `Authorization: Bearer <CONTEXT_ENGINE_SERVICE_KEY>` (min 32 chars, compared in
constant time). The configured key is trimmed; a blank or whitespace-only value counts as
unset. Key unset on the API: **503** (endpoints closed). Missing or wrong key:
**401**. A user JWT is not accepted.

**`GET .../tools`** returns a JSON array. It covers the job's requested connectors that the
job owner has an **active** connection for, limited to read-only tools:

```json
[ { "name": "GITHUB_GET_A_REPOSITORY", "description": "...", "provider": "github",
    "inputSchema": { "type": "object", "properties": { "owner": {}, "repo": {} } } } ]
```

**`POST .../tools/execute`** body: `provider` (`trello` | `notion` | `github`, as in the
request's `connectors[]`), `tool` (a `name` from the list, 1-200 chars), `arguments`
(object, per the tool's `inputSchema`). Reply is `200`:

```json
{ "successful": true, "data": "{\"...\":\"...\"}", "truncated": false }
```

`data` is the provider output serialized as JSON text. When `truncated` is `true`, `data`
is cut at the byte cap and is generally **not valid JSON**; do not parse it, treat it as
partial text. `arguments` larger than 16 KB as JSON are rejected with **400**. When the provider reports the call
unsuccessful, the reply is still `200` with `successful: false`, `data: ""` and an `error`
string (max 1000 chars); the agent may adapt or skip.

**Read-only policy.** Gathering must never write to a user's account. A tool is listed and
runnable only if (a) its slug starts with the provider (`GITHUB_...`), (b) the first token
after the prefix is a read verb (`GET`, `LIST`, `SEARCH`, `FIND`, `FETCH`, `RETRIEVE`,
`READ`, `QUERY`, `LOOKUP`, `DESCRIBE`, `COUNT`, `CHECK`) and no `_`-separated token is a
write verb (`CREATE`, `UPDATE`, `DELETE`, `ADD`, `REMOVE`, `MOVE`, `SEND`, `POST`,
`MERGE`, `COMMENT`, ... — both lists live in `src/domain/connectors/connector-tool-policy.ts`),
and (c) when Composio's tool tags carry a hint, it is not an explicit non-read-only one
(`destructiveHint` or `readOnlyHint:false`). The slug rule is conservative: a read tool
with a write verb in its name is dropped, and a name that merely starts like a read, such
as `GITHUB_CHECK_RUN_CREATE`, is rejected by the write-verb check.

On every execute the API also looks up the tool's metadata by slug in Composio and
enforces the tag hint (rule c). This fails closed: a tool Composio reports as not found
(HTTP 404, directly or as the cause of the SDK's not-found wrapper) answers **403** and is refunded. Any other lookup failure,
or a lookup timeout (a transient Composio outage, for example), answers **502** and is
refunded; the lookup never answers 504, which is reserved for execute.

**Limits**

| Limit | Setting | Default | Behavior |
| --- | --- | --- | --- |
| Tool calls per job | `CE_TOOL_CALL_MAX_PER_JOB` | `50` | the next call answers 429; counted atomically in `planning_jobs.tool_calls`. Use-case pre-check rejections (403 before any gateway call) do not consume budget; a 502 or a gateway-side 403 (policy or tool not found) refunds the unit, an execute 504 or a 500 does not (the provider may have executed) |
| Output size | `CE_TOOL_RESULT_MAX_BYTES` | `20000` | `data` is cut to this many bytes and `truncated: true` is set |
| Call duration | `CE_TOOL_TIMEOUT_MS` | `20000` | a slower execute answers 504 (the metadata lookup shares the deadline but answers 502) |

**Errors** (uniform `HttpExceptionFilter` shape) and what the CE should do:

| Status | Meaning | n8n should |
| --- | --- | --- |
| 404 | unknown `jobId` | stop work for that job |
| 409 | the job is not `gathering` (finished, failed or timed out) | stop; publish nothing more |
| 400 | invalid body, for example `arguments` over 16 KB as JSON | fix the arguments; do not retry the same input |
| 403 | connector not requested by the job or not actively connected, or the tool is not allowed (including a tool Composio does not know; refunded when raised by the gateway) | tell the agent that tool is unavailable; do not retry |
| 429 | tool budget for the job is used up | finish with what was gathered and emit the terminal `completed` |
| 502 | provider/Composio failed the execute, the metadata lookup (error or timeout) or the tool list, the Composio client could not initialise (for example a missing `COMPOSIO_API_KEY`), or the tool output was unserializable (budget unit refunded) | skip that tool; the agent may continue |
| 504 | the execute call timed out (reserved for execute; not refunded: the provider may have run it) | skip that tool; the agent may continue |
| 500 | unexpected internal error (audited as `internal_error`, not refunded) | skip that tool; do not loop on it |
| 401 / 503 | bad or missing key / gateway not configured | fix configuration; not a per-job condition |

**Audit.** Every call that reaches the gateway is recorded as `context.tool_executed`
(`audit_logs`, actor `context-engine`, `user_id` null) with `jobId`, `targetUserId`
(the job owner), `provider`, `tool` and `outcome` (`ok`, `tool_error`, `timeout`,
`upstream_error`, `not_allowed`, `internal_error`). **Arguments and output are never stored.**
Use-case pre-check rejections (403 before any gateway call) are not audited. Logs carry
only the error class and status code, never provider error messages, arguments or output.

### Adopting gateway mode (optional)

1. Set `CONTEXT_ENGINE_SERVICE_KEY` on the API and in n8n. Per connector or workflow,
   replace the Composio credentials and MCP client nodes with the gateway calls below;
   connectors you have not switched keep working in direct mode. To roll back, stop
   calling the endpoints.
2. At job start, `GET .../tools` and register the returned schemas as the agent's tools.
3. On each tool invocation, `POST .../tools/execute`; both calls send the bearer key,
   stored as an n8n credential. Configure the API base URL per environment.
4. Handle the error codes above (409 stop, 429 finish, 403/502/504/500 skip the tool, 400 fix the arguments and never
   retry the same input).
5. Unchanged: consuming `ctx.gather.requests`, `job_id` dedupe, publishing `data` chunks
   and one terminal `status` chunk to `ctx.gather.results`, nack to DLQ.
6. The frontend needs no change. Optionally emit non-terminal `status` progress messages
   per tool call (for example "Reading Trello boards..."); they already reach the browser
   through the existing relay (and must stay safe for users to read, see §4).
