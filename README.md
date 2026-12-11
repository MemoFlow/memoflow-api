# MemoFlow API

REST API for MemoFlow — users, documents, AI-assisted writing features, gamification,
and external connectors. Built with [NestJS 11](https://nestjs.com) on a
**dual-database** design:

- **PostgreSQL** (primary) — everything relational, via TypeORM with migrations only.
- **MongoDB** (specialist) — exactly two collections (`document_versions`,
  `planning_jobs`), via Mongoose.
- **Redis** — BullMQ-backed async job queue (AOF persistence) for the Context module's
  planning-job pipeline, plus the AI daily quota counters, the suggestion cache and the
  login attempt counter. The AI quota fails closed: with Redis down, AI is refused.

The full data design lives in [`docs/database-schema.md`](docs/database-schema.md)
(source of truth) and is visualized in
[`docs/diagrams/database-schema.svg`](docs/diagrams/database-schema.svg):

![Database schema](docs/diagrams/database-schema.svg)

## Quickstart

Prerequisites: Node 24+, Docker (with compose).

```bash
cp .env.example .env   # localhost defaults, works out of the box
npm install
npm run db:up          # postgres:16 + mongo:7 + redis:7 via docker compose
npm run start:dev
```

- Swagger UI: http://localhost:3000/docs (served only when `NODE_ENV` is `development` or `test`; off on staging and production)
- Health (checks Postgres, MongoDB, and Redis): http://localhost:3000/health

## Commands

| command | what it does |
| --- | --- |
| `npm run start:dev` | dev server with watch (needs DBs up + `.env`) |
| `npm test` / `npm run test:e2e` | unit / e2e tests (e2e: Testcontainers PostgreSQL + in-memory Mongo — needs Docker) |
| `npm run lint` / `npm run build` | lint (with autofix) / compile |
| `npm run db:up` / `db:down` / `db:reset` | local dev databases (`reset` wipes volumes) |
| `npm run db:seed` | idempotent dev seed (refuses to run against staging/production) — creates two dev users, `admin@memoflow.dev` / `writer@memoflow.dev` (password `dev-password-123`). **Local development only — never use these credentials on a deployed environment.** |
| `npm run admin:promote` | promotes an existing user to admin: `ADMIN_EMAIL=<email> npm run admin:promote` and re-enables it if disabled (connects with `POSTGRES_*`; idempotent; works under any `NODE_ENV`) |
| `npm run templates:load` | owner-run: loads starter template `keyPoints`/`guidance` through the HTTP API; needs `API_BASE_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`. Dry run by default; write with `npm run templates:load -- --apply` |
| `npm run smoke` | boots the app and polls `/health`; set `SMOKE_BASE_URL` to smoke a deployed environment instead |
| `npm run ai:smoke` | owner-run live check of the AI layer against a deployed API (`scripts/ai-smoke.ts`): lists free models that support structured output, logs in as a throwaway user, creates a document, requests a suggestion, repeats it (should be a cache hit), runs a planning job, checks the quota counters, then deletes the document. Needs `API_BASE_URL`, `SMOKE_EMAIL`, `SMOKE_PASSWORD` and `OPENROUTER_API_KEY` (without it the run prints `SKIPPED` and exits 2); the key is used only to list models, the API under test needs its own key. Optional `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD`/`REDIS_TLS` enable a read-only counter check. Flags: `--accept-notice` (accepts the draft AI notice for the smoke user, test accounts only), `--keep` (keeps the document), `--allow-production` (overrides the guard that refuses hosts not clearly non-production), `--allow-insecure-http` (overrides the refusal to send credentials over plain `http://` to a non-local host). The cache step needs the Redis variables to pass; without them it reports `SKIP`, inconclusive. Uses about 3 or more of the daily AI quota; output never includes text or secrets |
| `npm run migration:generate -- src/infrastructure/persistence/migrations/<Name>` | generate migration from entity diff |
| `npm run migration:run` / `migration:revert` / `migration:show` | apply / revert / list migrations |

## Authentication & endpoints

Users live in PostgreSQL. Passwords are hashed with bcrypt; auth uses JWTs issued
via `@nestjs/jwt` and validated by Passport-JWT.

| method | path | auth | notes |
| --- | --- | --- | --- |
| `POST` | `/auth/register` | — | always **202** with the same body, whether or not the address already has an account; the outcome is sent by email. No user is returned — log in separately; **400** for a password over 72 bytes |
| `POST` | `/auth/login` | — | returns `{ accessToken }`; updates `last_active_at`; **429** with a `Retry-After` header after 10 attempts per email in 15 minutes (a successful login resets the count) |
| `POST` | `/auth/logout` | JWT | **204**; ends all of the user's sessions and closes their sockets |
| `POST` | `/auth/forgot-password` | — | body `{ email }`; always **202**, whether or not the address has an account; emails a reset link |
| `POST` | `/auth/reset-password` | — | body `{ token, new_password }`; **204**; **400** for an invalid, used or expired token or a password over 72 bytes; signs out existing sessions |
| `POST` | `/auth/change-password` | JWT | body `{ current_password, new_password }`; returns a fresh `{ accessToken }`; **400** if the current password is wrong or the new one is over 72 bytes; signs out other sessions and open sockets |
| `POST` | `/auth/verify-email` | — | body `{ token }`; **204**; **400** for an invalid, used or expired token |
| `POST` | `/auth/resend-verification` | JWT | always **202**; sends nothing if already verified or a message was sent in the last 5 minutes |
| `GET` | `/users/me` | JWT | the authenticated user (includes `email_verified` and `ai_consent`) |
| `POST` | `/users/me/ai-consent` | JWT | body `{ version }`; accepts the current AI notice (**200** + the user); **409** if `version` isn't the current one |
| `DELETE` | `/users/me/ai-consent` | JWT | withdraws AI consent; **204**, idempotent |
| `GET` | `/users/:id` | JWT | fetch a user by id; self or admin only, otherwise **404** |
| `POST` | `/users/:id/disable` | JWT (admin) | disables an account; returns **204**; **400** for your own account |
| `POST` | `/users/:id/enable` | JWT (admin) | re-enables an account; returns **204** |
| `POST` | `/documents` | JWT | creates a document owned by the caller; `docType` must be one of `blog`, `planning`, `report`, `thesis`, `internship_report`; **409** over 200 documents per user |
| `GET` | `/documents` | JWT | lists the caller's documents |
| `GET` | `/documents/:id` | JWT | fetch a document by id, owner-scoped |
| `PATCH` | `/documents/:id` | JWT | partial update, owner-scoped |
| `DELETE` | `/documents/:id` | JWT | owner-scoped; cascades to its sections; returns **204** |
| `POST` | `/documents/:documentId/sections` | JWT | creates a section, appended to the end (`order` server-assigned); **409** over 50 sections per document |
| `GET` | `/documents/:documentId/sections` | JWT | lists a document's sections, ordered |
| `PATCH` | `/documents/:documentId/sections/reorder` | JWT | reorders sections; body is the full set of section ids in the new order |
| `GET` | `/documents/:documentId/sections/:id` | JWT | fetch a section by id, owner-scoped |
| `PATCH` | `/documents/:documentId/sections/:id` | JWT | partial update (`title`/`content`/`status`); `order` not settable here |
| `DELETE` | `/documents/:documentId/sections/:id` | JWT | owner-scoped; returns **204** |
| `POST` | `/templates` | JWT | creates a template (with its sections) owned by the caller; publishing (`is_published: true`) and `scope: global` are admin-only (**403** otherwise); **409** over the 50-template cap (admins exempt) |
| `GET` | `/templates` | JWT | lists templates visible to the caller (published or own), newest first; filter by `docType`/`scope` query params; paginated with `limit` (1..100, default 20) and `offset`; response is a plain array |
| `GET` | `/templates/:id` | JWT | fetch a template by id; visible if published or owned by the caller. `created_by` is `null` unless the viewer owns the template or is an admin |
| `PATCH` | `/templates/:id` | JWT | partial update, owner or admin; non-admins cannot edit a published template (**403**) and cannot publish; `sections` replaces the template's sections wholesale when provided |
| `DELETE` | `/templates/:id` | JWT | owner or admin; returns **204** |
| `POST` | `/templates/:id/apply` | JWT | applies a template to a document, appending one section per template section; **400** if the template's `docType` differs from the document's |
| `POST` | `/documents/:documentId/versions` | JWT | snapshots the document's current sections into a new immutable version; **409** over 50 versions per document |
| `GET` | `/documents/:documentId/versions` | JWT | lists the document's version metadata (no sections payload), newest first |
| `GET` | `/documents/:documentId/versions/:versionId` | JWT | fetch a version's full sections snapshot, owner-scoped |
| `POST` | `/documents/:documentId/versions/:versionId/restore` | JWT | replaces the document's current sections with the version's snapshot; writes nothing to Mongo |
| `POST` | `/planning-jobs` | JWT | requires AI consent (else **403** `AI_CONSENT_REQUIRED`); submits a planning prompt (max 5000 characters, else 400; optionally bound to an owned `documentId`/`sectionId`; optional `connectors` must be your active providers, max 10, unique, up to 64 characters each, else 400; 429 (`error` `AI_QUOTA_EXCEEDED` or `AI_GLOBAL_QUOTA_EXCEEDED`, with an explicit message and `Retry-After`; admins are exempt) when the daily AI limit is spent; 503 if the usage limits are unavailable); returns **202** + `{ job_id, status: "pending" }` |
| `GET` | `/planning-jobs/:id` | JWT | fetch a planning job by id, owner-scoped |
| `POST` | `/sections/:sectionId/suggestions` | JWT | requires AI consent (else **403** `AI_CONSENT_REQUIRED`); generates an AI suggestion for a section; 404 if the section isn't owned by the caller or `featureType` isn't a user-invocable type with an active prompt (`suggestion`, `rewrite`, `summarize`, `expand`; `planning` and unknown types get the same 404); 422 if the section text exceeds `AI_MAX_INPUT_CHARS` or is too long for the action's output budget (`Section text is too long for the "<featureType>" AI action (maximum N characters)`; checked before any quota use); 429 (`error` `AI_QUOTA_EXCEEDED` for the user's cap, `AI_GLOBAL_QUOTA_EXCEEDED` for the total, with an explicit message and `Retry-After`; admins are exempt) when the daily AI limit is spent; 502 if the model's reply fails validation or the provider fails; 503 if AI is unavailable (not configured, provider outage, a misconfigured prompt or the usage limits unavailable) |
| `GET` | `/sections/:sectionId/suggestions` | JWT | lists a section's AI suggestions, newest first |
| `PATCH` | `/suggestions/:id` | JWT | accepts or rejects a **pending** suggestion; 409 if already reviewed |
| `GET` | `/admin/prompts` | JWT (admin) | lists prompts, optionally filtered by `feature_type` |
| `POST` | `/admin/prompts` | JWT (admin) | creates an inactive prompt version (`feature_type`, `version`, `system_template`, `user_template`); 409 if that version exists |
| `POST` | `/admin/prompts/:id/activate` | JWT (admin) | makes a prompt the active one for its feature type |
| `POST` | `/connectors/:provider/connect` | JWT | starts a Composio OAuth connection for a provider; returns `{ redirect_url, connection_id, status }` |
| `GET` | `/connectors` | JWT | lists the caller's connector connections; reconciles any `initiated` connection against Composio first |
| `GET` | `/connectors/:id` | JWT | fetch a connector connection by id, owner-scoped; reconciles if `initiated` |
| `POST` | `/connectors/webhook` | — | Composio-signed webhook (public); updates a connection's status |
| `DELETE` | `/connectors/:id` | JWT | owner-scoped; revokes the Composio connection, sets status `revoked`; returns **204** |
| `GET` | `/gamification/me` | JWT | the caller's `xp`/`level`, awarded milestones, and today's active daily missions with progress/completed |
| `GET` | `/gamification/leaderboard` | JWT | top users by `xp`; `?limit=` optional (default 10, max 50); entries carry `is_me` (no `user_id`) |
| `GET` | `/onboarding/me` | JWT | the caller's onboarding answers (`completed: false` before the first submit) |
| `PUT` | `/onboarding/me` | JWT | submits all onboarding answers, replacing earlier ones; body is snake_case |
| `PUT` | `/onboarding/me/consent` | JWT | changes only `marketing_opt_in`; **409** before the first submit |
| `POST` | `/lead-signals` | JWT | records a behaviour signal (`export_paywall_hit`); returns **204** |
| `GET` | `/leads` | JWT (admin) | paged leads by stored score; filters `tier`, `onboarding_completed`, `marketing_opt_in`; returns `{ items, total, page, limit }` |
| `GET` | `/leads/stats` | JWT (admin) | aggregate lead counts and answer distributions |
| `GET` | `/leads/:id` | JWT (admin) | lead detail with score breakdown, onboarding answers and signals |

Email links point at the frontend (`<APP_BASE_URL>/reset-password#token=...`,
`<APP_BASE_URL>/verify-email#token=...`); the frontend reads the token from the URL
fragment and POSTs it in the body. When `EMAIL_VERIFICATION_REQUIRED` is on,
unverified accounts get **403** `Email not verified` on the AI suggestion routes
(`/sections/:sectionId/suggestions`, `/suggestions/*`), `/connectors*` (connect, list,
get, disconnect) and `/planning-jobs*`;
other routes are unaffected. See [`docs/security.md`](docs/security.md#email-identity).

AI is opt-in: `POST /sections/:sectionId/suggestions` and `POST /planning-jobs` return
**403** `AI_CONSENT_REQUIRED` until the user accepts the current AI notice. The notice is a
draft pending legal review: [`docs/ai-data-notice.md`](docs/ai-data-notice.md). Order of
checks on those routes: consent, then (for suggestions) ownership, prompt, size limit and
the suggestion cache, then the daily quota, which is reserved before each provider
attempt. The end-to-end flow is in [`ARCHITECTURE.md`](ARCHITECTURE.md#request-lifecycles).
The AI layer is implemented but not yet proven live: see
[`docs/ROADMAP.md`](docs/ROADMAP.md#ai-rework-on-openrouter---code-complete-not-yet-proven-live).

Protected routes require `Authorization: Bearer <accessToken>`. Full request/response
shapes are in Swagger (`/docs`).

### Connectors (OAuth via Composio)

MemoFlow doesn't run per-provider OAuth or store provider tokens itself. **Composio**
is a hosted vault + MCP host: `POST /connectors/:provider/connect` asks Composio for a
connect URL and stores a `connector_connections` row (`composio_account_id`, `status`)
— never an access/refresh token. Response DTOs expose only
`id, provider, status, connected_at, created_at`. Providers are an allowlist (trello,
notion, github). Status transitions to `active` (or `failed`) via a **Composio
webhook** (`POST /connectors/webhook`, public, verified via HMAC over
`webhook-id`/`webhook-timestamp`/`webhook-signature` with `COMPOSIO_WEBHOOK_SECRET`)
as the primary signal, with **reconcile-on-read** as fallback: any `GET /connectors`
or `GET /connectors/:id` on an `initiated` connection re-checks Composio and
self-heals a missed webhook. Terminal states (`revoked`/`failed`) never revive from a
stale webhook. `DELETE /connectors/:id` (JWT, owner-scoped) revokes the connection at
Composio and marks it `revoked`.

When a planning job runs, the worker resolves the user's **active** connectors and
sends a `{ provider, mcpUrl: null, composioAccountId }` reference per connector
(built from the local `connector_connections` row, no extra Composio call) to the
external context engine, which either resolves the live MCP server itself from
provider + `composioAccountId` (direct mode) or runs its tool calls through the API's
optional tool gateway (gateway mode). This travels as an HTTP POST to `CONTEXT_ENGINE_URL`
on the legacy synchronous path, or as the `connectors[]` field of the RabbitMQ
`ctx.gather.requests` message when `RABBITMQ_URL` is set — see "Planning jobs" below
for the two transports. See
[`docs/ROADMAP.md`](docs/ROADMAP.md#7-connectors-oauth-via-composio---done) for
current implementation status.

### Planning jobs (async, real-time over WebSocket)

`POST /planning-jobs` never runs planning synchronously in the request: it writes a
`pending` job to MongoDB (`planning_jobs`) and enqueues it on the Redis/BullMQ
`planning` queue, returning immediately. An in-process worker (`@Processor`) then
picks the job up and processes it through the context-gatherer + LLM-planner ports.

Two context-gathering transports exist, selected by `RABBITMQ_URL`:

- **Unset (default in dev/test/e2e):** the legacy synchronous path. If
  `CONTEXT_ENGINE_URL` is also set, the worker POSTs the user's active connectors +
  prompt to that URL (`ContextEngineHttpClient`) and awaits the response inline;
  otherwise it uses the built-in stub, which echoes the prompt back. The job's
  status is `running` while this is in flight.
- **Set (`amqp://`/`amqps://`):** the async RabbitMQ transport
  (`docs/contracts/context-engine.md`) — the worker publishes a request to
  `ctx.gather.requests` (job moves to `gathering`) and a consumer assembles the
  context from the `ctx.gather.results` chunk stream published by the external
  context engine (n8n), each chunk relayed live over the WebSocket gateway
  (`planning.chunk`). Once the terminal chunk arrives the job moves to `planning`.
  A job stuck in `gathering` longer than `CONTEXT_GATHER_TIMEOUT_MS` fails with
  `error_code: CONTEXT_ENGINE_TIMEOUT`. Verified end-to-end on `development` on
  2026-07-20 (~600ms round trip) against a CloudAMQP free-tier broker (LavinMQ under the
  hood, `amqps://` TLS-only) and the external n8n-hosted context engine. In November
  2026 the dev broker and n8n were recreated and reconnected; per the owner both are
  good, but the round trip has not been re-tested from the API side. Staging and
  production still need their own `RABBITMQ_URL` provisioned before their first
  deploys — see
  [`docs/contracts/context-engine.md`](docs/contracts/context-engine.md).

A submitted job can optionally be bound to an owned `documentId`/`sectionId` — the
use-case validates the caller owns the document (and that a given section belongs to
it) before writing either into Mongo, 404ing uniformly on any mismatch. The
LLM-planner port is likewise real when `OPENROUTER_API_KEY` is set (model
`openrouter/free` by default), recording the active `planning` prompt's version and
the context used on the job once it runs (before planning, the job owner's own sections are retrieved with Postgres full-text search and offered to the model as numbered sources; `result.sources` is `[{ id, type, title }]` and `context_used.retrieval` holds metadata only); unset keeps the built-in `StubLlmPlanner`
(echoes the prompt back).

The frontend gets the result pushed in real time over WebSocket (`@nestjs/websockets`
+ socket.io) instead of only polling:

- Connect with the same JWT used for REST, passed in the socket.io handshake as
  `auth.token` (not an `Authorization` header — browsers can't set WS headers). A
  missing or invalid token disconnects the socket immediately.
- Each socket is joined server-side to a room derived from the verified token
  (`user:<id>`) — a client only ever receives events for its own planning jobs.
- Four events relay a job's lifecycle: `planning.status` (`running` on the legacy
  path, or `gathering`/`planning` on the RabbitMQ transport path), `planning.chunk`
  (RabbitMQ transport only — one per `ctx.gather.results` chunk, live), and one
  terminal event per outcome: `planning.completed` (with `result`), `planning.failed`
  (with `errorCode`/`errorMessage`). While an AI provider rate-limit retry is pending,
  `planning.status` also carries `message`, `retryAt`, `retryInSeconds` and `retryCount`.
- After connecting (or reconnecting), emit `subscribe { jobId }` to get that job's
  *current* state immediately — covers a client that connects after the job already
  finished, or reconnects mid-job.

Delivery is **best-effort, at-most-once** — MongoDB `planning_jobs` remains the
durable source of truth. `GET /planning-jobs/:id` stays available as the REST
fallback for clients without a live WebSocket connection. Full request/response and
event shapes are in Swagger (`/docs`).

### Internal: context-engine tool gateway

Not for end users and not in Swagger. **Optional.** In gateway mode the context engine
(n8n) runs its connector tool calls through these endpoints and the API executes them via
Composio, so n8n needs no Composio credentials. In direct mode n8n keeps its own Composio
credentials and never calls them; both modes are supported and the RabbitMQ contract is
identical. Auth is `Authorization: Bearer <CONTEXT_ENGINE_SERVICE_KEY>` (a user JWT is
rejected; 503 while the key is unset). Only read-only tools are exposed, and the job must
be `gathering`, which only happens on the RabbitMQ transport. Contract: [`docs/contracts/context-engine.md`](docs/contracts/context-engine.md) §7.

| Endpoint | What it does |
| --- | --- |
| `GET /internal/context/jobs/:jobId/tools` | lists the read-only tools for the job's active connectors |
| `POST /internal/context/jobs/:jobId/tools/execute` | runs one tool: `{ provider, tool, arguments }` |

## Environment variables

Beyond the database connection vars, auth requires:

| var | required | default | notes |
| --- | --- | --- | --- |
| `JWT_SECRET` | yes | — | signing key for access tokens; enforced at boot to be at least 32 characters (`@MinLength(32)`), and must be a unique random value per environment outside dev; boot fails on staging/production if it equals the `.env.example` placeholder |
| `JWT_EXPIRES_IN` | no | `2d` | access token lifetime |
| `REDIS_HOST` | yes | — | Redis host: BullMQ planning queue, AI quota counters, suggestion cache and login attempt counter |
| `REDIS_PORT` | yes | — | Redis port (`0`–`65535`) |
| `REDIS_PASSWORD` | no | — | Redis auth password, if required |
| `POSTGRES_SSL_REJECT_UNAUTHORIZED` | no | `true` | with `POSTGRES_SSL=true`, verify the database server certificate; `false` is for a private-CA database on `development` only — boot fails on staging/production if it is `false` (Neon works with the default) |
| `REDIS_TLS` | no | `false` | set `true` for managed TLS-only Redis (e.g. Upstash); local docker Redis stays `false` — mirrors `POSTGRES_SSL` |
| `THROTTLE_TTL` | no | `60000` | global rate-limit window in ms (in-memory, per instance); auth and AI routes have tighter per-route caps |
| `THROTTLE_LIMIT` | no | `100` | max requests per window under the global rate limit |
| `CORS_ORIGIN` | no | `*` | frontend origin allowed for cross-origin REST API requests; `*` is dev-only — boot fails on staging/production if it is `*` or blank |
| `WS_CORS_ORIGIN` | no | `*` | frontend origin allowed to open the planning WebSocket; `*` is dev-only — boot fails on staging/production if it is `*` or blank |
| `COMPOSIO_API_KEY` | yes | — | authenticates this API to Composio (the OAuth vault for connectors; also runs the context engine's tool calls when it uses the optional gateway mode) |
| `COMPOSIO_BASE_URL` | no | — | override the Composio API base URL (defaults to Composio's hosted endpoint) |
| `COMPOSIO_AUTH_CONFIG_IDS` | yes | — | comma-separated `provider:authConfigId` map, e.g. `trello:ac_...,notion:ac_...` |
| `COMPOSIO_WEBHOOK_SECRET` | yes | — | HMAC secret used to verify `POST /connectors/webhook` signatures from Composio |
| `CONTEXT_ENGINE_URL` | no | — | base URL of the external context engine; unset keeps the planning worker on the built-in stub context-gatherer |
| `CONTEXT_ENGINE_API_KEY` | no | — | sent as `Authorization: Bearer <key>` on context-engine requests, when set |
| `CONTEXT_ENGINE_TIMEOUT_MS` | no | `10000` | aborts the context-engine POST after this many ms, failing the planning job fast instead of hanging |
| `CONTEXT_ENGINE_SERVICE_KEY` | no | — | min 32 chars; trimmed, blank counts as unset; bearer key the context engine sends to the internal tool-gateway endpoints (`/internal/context/jobs/:jobId/tools`); unset keeps them closed (503) |
| `CE_TOOL_CALL_MAX_PER_JOB` | no | `50` | max connector tool calls per planning job; the next one answers 429 |
| `CE_TOOL_RESULT_MAX_BYTES` | no | `20000` | one tool call's output is cut to this many bytes (reply carries `truncated: true`) |
| `CE_TOOL_TIMEOUT_MS` | no | `20000` | a tool call slower than this answers 504 |
| `RABBITMQ_URL` | no | — | `amqp://`/`amqps://` broker URL; unset keeps the legacy synchronous `ContextEngineHttpClient`/stub gather path (`CONTEXT_ENGINE_URL` above); set to switch planning jobs onto the async RabbitMQ transport (`docs/contracts/context-engine.md`) |
| `CONTEXT_GATHER_TIMEOUT_MS` | no | `120000` | only meaningful when `RABBITMQ_URL` is set — fails a job stuck in `gathering` past this many ms with `error_code: CONTEXT_ENGINE_TIMEOUT` |
| `OPENROUTER_API_KEY` | no | — | powers AI suggestion generation and the planning-job LLM planner via OpenRouter; unset keeps both on their null/stub fallbacks (suggestions endpoint returns 503, planning jobs keep using `StubLlmPlanner`). With the default free model, upstream providers may log prompts, which is why AI needs recorded user consent (below) |
| `OPENROUTER_MODEL` | no | `openrouter/free` | OpenRouter model id used for both suggestions and planning; with `OPENROUTER_REQUIRE_ZDR=true` it must have a ZDR endpoint (`openrouter/free` has none) |
| `OPENROUTER_FALLBACK_MODELS` | no | — | comma-separated model ids tried after `OPENROUTER_MODEL` |
| `OPENROUTER_REQUIRE_ZDR` | no | `true` | every request asks OpenRouter for zero-data-retention endpoints only (`provider.zdr`, `data_collection: deny`), plus `require_parameters` (always on); `false` drops the ZDR part, so the provider may log or train on prompts. If no endpoint matches, AI calls fail with 503 |
| `OPENROUTER_MAX_TOKENS` | no | `16384` | ceiling on output tokens of any single LLM call; suggestion budgets are sized per request below it, planning jobs use it directly |
| `OPENROUTER_TIMEOUT_MS` | no | `60000` | aborts an LLM call after this many ms (repair retry and retries included) |
| `OPENROUTER_MAX_RETRIES` | no | `1` | extra attempts (0 to 3) after a 429 with `Retry-After` of 10s or less, a 5xx or a network failure; timeouts and other 4xx are never retried; all attempts share the call's `OPENROUTER_TIMEOUT_MS` deadline |
| `AI_MAX_INPUT_CHARS` | no | `40000` | longest section text sent to the model; longer sections get 422 on suggestions, and planning context is cut to this length |
| `AI_USER_DAILY_LIMIT` | no | `10` | provider attempts per user per UTC day, counted in Redis before each attempt (retries included); over the limit gets 429 with `Retry-After` (a planning job fails with `AI_QUOTA_EXCEEDED`); admin accounts are exempt; `0` blocks all AI use; if Redis is down AI is refused (503) |
| `AI_GLOBAL_DAILY_LIMIT` | no | `40` | provider attempts per UTC day across all users, shared by suggestions and planning; same 429 behaviour |
| `AI_CACHE_TTL_SECONDS` | no | `86400` | how long a validated suggestion is reused for the same user and identical input; a hit makes no provider call and uses no quota; `0` disables the cache |
| `OPENROUTER_BASE_URL` | no | `https://openrouter.ai/api/v1` | OpenRouter API base URL (operator config; overridable for tests) |
| `RESEND_API_KEY` | staging/production | — | Resend API key for transactional email (verification, password reset); unset in development/test sends nothing (a "skipped" line is logged) |
| `EMAIL_FROM` | staging/production | `onboarding@resend.dev` when only the key is set | From address, e.g. `MemoFlow <no-reply@your-domain>`; must belong to a verified sending domain |
| `APP_BASE_URL` | staging/production | — | frontend origin that email links are built from (config only, never request data); unset means emails are skipped |
| `EMAIL_VERIFICATION_REQUIRED` | no | `false` | `true` makes unverified accounts get 403 on gated routes; forced on in staging/production (boot fails if set to `false` there) |
| `SENTRY_DSN` | no | — | error tracking via `@sentry/nestjs`; unset keeps it a complete no-op (mirrors `OPENROUTER_API_KEY`) — set on `development` (error tracking live there, PR #44); staging/production still unset, see [`docs/security.md`](docs/security.md#error-tracking--observability) |
| `SENTRY_ENVIRONMENT` | no | `NODE_ENV` | tags captured events by deploy environment; one Sentry project shared across environments |
| `SENTRY_TRACES_SAMPLE_RATE` | no | `0` | performance-tracing sample rate, `0`–`1`; `0` = errors-only |
| `SENTRY_RELEASE` | no | — | release tag on captured events; deferred — no CI wiring populates it yet |

See [`.env.example`](.env.example) for the full list (`NODE_ENV`, `PORT`,
`MONGODB_URI`, `POSTGRES_*`).

## Architecture

Clean architecture: each feature is a vertical slice across four layers —
`src/domain` (entities + repository interfaces), `src/application` (use-cases),
`src/infrastructure/persistence` (TypeORM/Mongoose implementations — the only layer
that touches a database library), and `src/presentation` (controllers + validated
DTOs). Shared plumbing (exception filter, logging, health) lives in `src/shared`;
env validation in `src/config`.

## Branching & environments (gitflow)

| branch | environment | role |
| --- | --- | --- |
| `main` | production | releases only, tagged |
| `staging` | staging | pre-production validation (release-branch role) |
| `development` | dev | integration — all feature PRs target this |

Work happens on `feature/<slug>` / `bugfix/<slug>` branches off `development`
(`hotfix/<slug>` off `main`); promotion is one-way via PR:
`development` → `staging` → `main`. Database migrations are applied per environment
at deploy time — `synchronize` is always off.

### Branch naming & PR templates

Branch names follow Conventional-Commit types: **`<type>/<slug>`**.

| type | for | base branch |
| --- | --- | --- |
| `feat` | new feature | `development` |
| `fix` | bug fix | `development` |
| `hotfix` | urgent production fix | `main` (back-merged to `staging` + `development`) |
| `docs` | documentation only | `development` |
| `refactor` | behaviour-preserving restructure | `development` |
| `perf` | performance improvement | `development` |
| `test` | tests only | `development` |
| `build` | build system / dependencies | `development` |
| `ci` | CI/CD pipeline | `development` |
| `chore` | tooling / maintenance | `development` |
| `style` | formatting only | `development` |

`slug` is kebab-case (`[a-z0-9._-]+`), e.g. `feat/user-auth`, `fix/token-expiry`.

**Enforcement**

- **CI** — `.github/workflows/branch-naming.yml` fails any PR whose source branch
  doesn't match the convention. Long-lived branches (`development`, `staging`, `main`)
  are exempt so promotion PRs pass.
- **Local** — a `pre-push` hook rejects non-conventional branch names before they leave
  your machine. Install it once per clone:

  ```bash
  bash scripts/install-hooks.sh
  ```

**PR templates** — each type has its own template under
`.github/PULL_REQUEST_TEMPLATE/`. Pick one when opening a PR:

```bash
gh pr create --template feat.md      # or fix.md, hotfix.md, docs.md, ...
```

Or add `?template=feat.md` to the compare URL. Opening a PR without choosing one loads
the default `.github/PULL_REQUEST_TEMPLATE.md`.

## CI/CD

GitHub Actions (`.github/workflows/`):

- `ci.yml` — on every PR to `development`/`staging`/`main`: lint, build, unit tests,
  e2e tests (Testcontainers PostgreSQL + in-memory Mongo; hard-fails if the e2e
  Docker suite would skip).
- `deploy-dev.yml` — on push to `development`: run migrations, trigger a Render
  deploy hook, then smoke-check via `scripts/smoke.sh`. Gated by the GitHub
  Environment `development`.
- `notify-review.yml` — on a PR to `development`/`staging`/`main` being opened or
  marked ready for review (non-draft only): posts the PR recap to Discord and pings
  a reviewer role.

### CI secrets

These are **GitHub Actions secrets**, not application env vars — they are consumed
only inside workflow runs and must not be added to `.env.example`.

| secret | purpose |
| --- | --- |
| `DISCORD_WEBHOOK_URL` | Incoming webhook URL for the reviewer channel (`notify-review.yml`). |
| `DISCORD_REVIEWER_ROLE_ID` | Numeric Discord role id pinged when a PR is ready for review (`notify-review.yml`). |

If either is unset, `notify-review.yml` soft-skips (a `::warning::`, no failure) —
it never blocks the PR.

The `development` tier deploys to **Render** (see [`render.yaml`](render.yaml) for the
web service blueprint) — Render only hosts the web service now; every datastore is
external. Dev MongoDB is an external **MongoDB Atlas M0 (free tier)** instance, with
its connection string set manually as the `MONGODB_URI` secret. Dev Redis is
external — **Upstash free tier**, TLS-only (`REDIS_TLS=true`) — with `REDIS_HOST` /
`REDIS_PORT` / `REDIS_PASSWORD` set manually as secrets. Dev Postgres is external
too, as of 2026-09 — **Neon free tier**, TLS-only (`POSTGRES_SSL=true`) — with
`POSTGRES_HOST` / `POSTGRES_PORT` / `POSTGRES_USER` / `POSTGRES_PASSWORD` /
`POSTGRES_DB` set manually as secrets; Render's own managed free Postgres was used
originally but **expired** (Render free-plan databases live ~30 days) and crash-looped
the dev API for weeks — see [`docs/ROADMAP.md`](docs/ROADMAP.md), "0. CI/CD bootstrap"
incident note. Staging and production deploy targets are not yet decided.

## Documentation

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — system architecture: service topology,
  module boundaries, and shared infrastructure (including the Context module's
  bounded async backbone and future extraction triggers).
- [`docs/database-schema.md`](docs/database-schema.md) — authoritative data design
  (tables, collections, indexes, which database each entity lives in).
- [`docs/security.md`](docs/security.md) — operational security runbook: monitoring,
  backup/restore, the per-environment deploy security checklist, and notes on SSRF
  and prompt-injection posture.
- [`docs/ai-data-notice.md`](docs/ai-data-notice.md) — draft AI data notice shown before
  a user turns on AI (needs legal review and a French version).
- [`docs/integration/frontend-guide.md`](docs/integration/frontend-guide.md) —
  frontend walkthrough of auth, documents, the AI consent flow and planning jobs.
- [`docs/privacy-data-inventory.md`](docs/privacy-data-inventory.md) — internal
  inventory of stored personal data and third-party recipients (not a privacy notice).
- [`docs/ROADMAP.md`](docs/ROADMAP.md) — feature roadmap with per-item specs and
  current status.
- [`docs/diagrams/`](docs/diagrams/) — diagrams authored in
  [D2](https://d2lang.com) (`.d2` sources) with rendered SVGs committed alongside.
  Regenerate with `d2 <name>.d2 <name>.svg`.
