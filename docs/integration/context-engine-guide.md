# Context-Engine (n8n) Integration & Setup Guide

How the external **context engine** — an n8n environment driving per-connector MCP agents
— integrates with the MemoFlow API. This is the practical setup companion to the wire
contract in [`../contracts/context-engine.md`](../contracts/context-engine.md) and its two
JSON schemas ([request](../contracts/context-request.schema.json),
[result](../contracts/context-result.schema.json)).

## 1. Your role

For each planning job, the MemoFlow API publishes a **context-gather request** to a
RabbitMQ queue. Your job:

1. **Consume** the request from `ctx.gather.requests`.
2. **Gather** context by driving your agent for each connector, in one of two modes
   (see "Choosing a mode" below): **direct** (your own Composio credentials) or the
   optional API **tool gateway** (HTTP, `docs/contracts/context-engine.md` §7).
3. **Publish** the gathered context back as ordered chunks on `ctx.gather.results`, ending
   with a terminal status.

You never receive provider OAuth tokens — Composio is the vault. In direct mode you
resolve each connector's MCP server from `provider` + `composio_account_id`; in gateway
mode the API resolves the connection itself.

### Choosing a mode

The RabbitMQ contract is identical in both modes. Pick per connector, or switch over
gradually; nothing forces a migration. Full comparison and trade-offs: "Connector
access: direct vs gateway" in the contract.

| | Direct mode | Gateway mode (optional) |
| --- | --- | --- |
| Composio access | your own key | none: the API holds it |
| Steps | resolve the MCP server from `provider` + `composio_account_id`, call tools yourself | set `CONTEXT_ENGINE_SERVICE_KEY` on the API and in n8n; `GET /internal/context/jobs/:jobId/tools`, then `POST .../tools/execute` per call |
| Scoping, read-only, budget, audit | yours to enforce; nothing is enforced or audited by the API | enforced and audited by the API |
| Cost | none extra | an extra hop per call inside the 2-minute gather timeout |

To roll back from gateway mode, stop calling the endpoints.

```
MemoFlow API --publish--> [ctx.gather.requests] --trigger--> n8n workflow
                                                                 │  gather (direct, or via API tool gateway)
n8n workflow --publish chunks--> [ctx.gather.results] --consume--> MemoFlow API --WS--> browser
```

## 2. Prerequisites

- **RabbitMQ access** — connection string `amqps://<user>:<pass>@<host>/<vhost>` (TLS).
  Shared with the MemoFlow API. Managed (e.g. CloudAMQP) or self-hosted — the
  `development` environment uses CloudAMQP's free tier (LavinMQ under the hood,
  TLS-only on port `5671`), confirmed compatible with this contract.
- **API base URL + `CONTEXT_ENGINE_SERVICE_KEY`** — per environment, stored as an n8n
  credential and sent as `Authorization: Bearer <key>` to the tool-gateway endpoints.
- **n8n** — with the **RabbitMQ Trigger** and **RabbitMQ** (producer) nodes available.

## 3. RabbitMQ topology (must match the API)

| Property | Value |
| --- | --- |
| Exchange | `context` (type `topic`, durable) |
| Request queue (you consume) | `ctx.gather.requests`, bound with routing key `ctx.gather.request` |
| Result queue (you publish to) | `ctx.gather.results`, routing key `ctx.gather.result` |
| Dead-letter | `ctx.gather.requests.dlq` (set as the request queue's DLX) |
| Message props | `content_type: application/json`, `delivery_mode: 2` (persistent), `correlation_id` = `message_id` = `job_id` |

Declare the exchange + queues **durable**, with the DLX on the request queue, before
wiring n8n. If the API owns declaration, just bind your consumer to the existing names.

## 4. Setup — step by step

### a. Consume requests
- Add a **RabbitMQ Trigger** node on `ctx.gather.requests`.
- Use **manual ack** — ack only after you've durably started/finished processing; on an
  unrecoverable parse/validation error, **nack without requeue** so it dead-letters
  (`ctx.gather.requests.dlq`) instead of hot-looping.
- Set a sane **prefetch** (e.g. 1–10) to bound concurrency.

### b. Validate + dedupe
- Validate the body against
  [`context-request.schema.json`](../contracts/context-request.schema.json).
- **Dedupe by `job_id`** — a redelivered/duplicate request for a job already in flight
  must not gather twice.

Request body you'll receive:
```json
{
  "schema_version": 1,
  "job_id": "665f1a2b3c4d5e6f7a8b9c0d",
  "user_id": "6f9619ff-8b86-d011-b42d-00cf4fc964ff",
  "prompt": "Draft an outline for chapter 3",
  "connectors": [
    { "provider": "trello", "mcp_url": null, "composio_account_id": "ca_abc123" }
  ],
  "requested_at": "2026-07-05T12:00:00.000Z"
}
```

### c. Gather (direct, or via the optional tool gateway)
- `connectors[]` always has at least one entry: jobs with no active connectors never reach you.
- **Direct mode:** use your own Composio credentials and MCP servers as before.
- **Gateway mode:** `GET /internal/context/jobs/{job_id}/tools` for the job's read-only tool schemas, then
  `POST .../tools/execute` with `{ provider, tool, arguments }` per tool call (see §7 of the
  contract for error handling: 409 stop, 429 finish, 403/500/502/504 skip, 400 fix the arguments and do not retry the same input;
  403 means the tool is unknown or not allowed, 502 a provider/Composio failure including a
  failed tool-metadata lookup, 504 only an execute timeout). `mcp_url` is
  intentionally `null`. Only active connectors are ever sent.

### d. Publish result chunks
Use the **RabbitMQ** producer node to publish to exchange `context`, routing key
`ctx.gather.result`. Emit ordered `data` chunks, then **exactly one terminal `status`
chunk**. Echo `job_id` and `user_id`; set `schema_version: 1`, persistent delivery,
`correlation_id = job_id`. Validate each against
[`context-result.schema.json`](../contracts/context-result.schema.json).

```json
// data chunk (sequence 0, 1, …)
{ "schema_version": 1, "job_id": "665f…9c0d", "user_id": "6f96…64ff",
  "sequence": 0, "type": "data",
  "data": { "provider": "trello", "content": "{…gathered…}", "token_estimate": 420 } }

// optional progress (non-terminal) — termination is gated by `phase`, not `type`
{ "schema_version": 1, "job_id": "665f…9c0d", "user_id": "6f96…64ff",
  "sequence": 1, "type": "status", "status": { "phase": "gathering", "message": "2/3 connectors" } }

// terminal — exactly one, ends the job
{ "schema_version": 1, "job_id": "665f…9c0d", "user_id": "6f96…64ff",
  "sequence": 2, "type": "status", "status": { "phase": "completed" } }
```

Rules:
- `sequence` is **0-based, monotonic per job**. The API treats chunks as idempotent by
  `(job_id, sequence)` — safe to resend, but don't reuse a sequence for different content.
- End with **one** terminal `status`: `completed` (success) or `failed` with an
  `error_code`. `started`/`gathering` are optional non-terminal progress signals.
- On failure, publish a terminal `{ "type": "status", "status": { "phase": "failed",
  "error_code": "…", "message": "…" } }` rather than going silent — the API otherwise
  fails the job on a timeout (`CONTEXT_ENGINE_TIMEOUT`). The API doesn't pass this `message`
  or unlisted codes to clients, so put details in your own logs.
- `message` on `started`/`gathering` is relayed live to the job owner, so keep it safe for
  users to read: no internal addresses, credentials or stack traces.

## 5. Idempotency & ordering — summary

| Concern | Rule |
| --- | --- |
| Duplicate request | Dedupe by `job_id`; gather once |
| Duplicate result chunk | API ignores repeats of `(job_id, sequence)` |
| Ordering | `sequence` ascending; a gap is tolerated, the terminal marker is authoritative |
| Termination | One `status` chunk with `phase` `completed`/`failed` |
| Poison request | `nack` (no requeue) → `ctx.gather.requests.dlq` |

## 6. Local testing

- Run RabbitMQ locally (`docker run -p 5672:5672 -p 15672:15672 rabbitmq:3-management`),
  declare the exchange/queues, point both n8n and a test publisher at it.
- Publish a sample request (body above) to `ctx.gather.requests`; confirm your workflow
  consumes it, then publish `data` + terminal `status` chunks to `ctx.gather.results` and
  confirm the shapes validate against the result schema (`ajv validate`).
- Confirm your consumer **acks** correctly and that a malformed message dead-letters.

## 7. Checklist

- [ ] RabbitMQ reachable (TLS), exchange `context` + both queues + request DLQ declared.
- [ ] n8n RabbitMQ Trigger on `ctx.gather.requests`, manual ack, prefetch set.
- [ ] Request bodies validated against the request schema; deduped by `job_id`.
- [ ] Agent tools use direct Composio access or, in gateway mode, the API tool gateway (bearer key set on both sides).
- [ ] Result chunks validate against the result schema; `job_id`/`user_id` echoed,
      `schema_version: 1`, persistent, `correlation_id = job_id`.
- [ ] Ordered `data` chunks + exactly one terminal `status` (`completed`/`failed`).
- [ ] Failures emit a terminal `failed` status with `error_code`; poison messages DLQ.

> Full field semantics, lifecycle, and versioning:
> [`../contracts/context-engine.md`](../contracts/context-engine.md). The API-side
> producer/consumer is implemented and was verified end-to-end on `development` on
> 2026-07-20. The dev broker (CloudAMQP free tier, LavinMQ under the hood) and n8n were
> recreated and reconnected in November 2026; the owner reports both good, but the round
> trip has not been re-tested from the API side. This guide is the operational
> reference, not a contract-first spec. Staging and production still need their own
> broker before go-live there.
