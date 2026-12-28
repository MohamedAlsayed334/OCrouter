# OCRouter — Architecture & API Contract

This document describes the runtime design, HTTP routes, and database contract
of OCRouter, a standalone OpenCode-only AI routing gateway. For setup and
configuration, see [README.md](README.md); for repository conventions, see
[AGENTS.md](AGENTS.md).

## Design goals

1. **OpenCode only** — a single upstream provider (`opencode`), with no
   multi-provider catalog, OAuth flows, or MITM interception.
2. **Zero build step** — `node:http` on the server, native ES modules in the
   browser. `npm start` runs the app directly.
3. **Minimal dependencies** — `sql.js` and `undici` required, `better-sqlite3`
   optional; SQLite adapters also support `node:sqlite` and `bun:sqlite`.
4. **Portable state** — all persistent state lives in one SQLite database under
   `DATA_DIR` (`<DATA_DIR>/db/data.sqlite`).

## Request lifecycle

```text
client → app.js (node:http router, JSON body limit, auth guard)
  ├─ /health, /api/auth/*                  → app.js
  ├─ /api/* (cookie-protected)             → src/routes/admin/*
  ├─ /v1/* (API-key protected)             → src/routes/v1/*
  │    → key/access/expiry/limit checks → model resolution & disabled-model filter
  │    → open-sse/executors/opencode.js  (headers, fingerprint, proxy/TLS)
  │    → open-sse/translator/*           (format conversion, SSE/JSON response)
  │    → usageRepo.saveRequestUsage()    (async, non-blocking)
  └─ GET/HEAD everything else             → traversal-safe static files in public/
```

`server.js` loads `./.env` (Node ≥ 22), calls `initDb()`, starts the listener,
and flushes pending request-detail writes on `SIGINT`/`SIGTERM`.

Routing is registered in `app.js` via
`register(method, pattern, handler, { admin })`, which supports exact paths and
`:param` segments. Handlers receive `(req, res, { params, query, body, url })`.
JSON bodies are limited by `MAX_BODY_MB` (`413` over limit, `400` invalid JSON);
unknown `/api/*` routes return `404` JSON.

## Layout

```text
server.js                  entrypoint (.env, initDb, listen, graceful shutdown)
app.js                     router, body parser, static serving, /health, auth routes
src/auth.js                scrypt password verification, HMAC session cookie
src/lib/dataDir.js         DATA_DIR resolution (default ~/.9router)
src/lib/db/                driver selection, schema, migrations, backups, repos
src/routes/v1/             /v1/models, chat/responses/messages, key gate, converters
src/routes/admin/          /api/endpoint, keys, opencode, models, proxy-pools, usage
src/shared/                API-key generation, access control, limits
open-sse/
  config/                  PROVIDERS barrel, runtime/error/thinking constants
  providers/               single opencode registry, capabilities, thinking levels
  executors/               BaseExecutor + OpenCodeExecutor
  services/                provider config, lazy TLS runtime, thinking store
  translator/              format registry, concerns, request/response pairs
  utils/                   proxyFetch, streaming, fingerprint, usage tracking
public/                    login + 4-tab dashboard (keys, opencode, proxies, usage)
scripts/smoke-*.mjs        self-contained verification suites
```

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `20128` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP listen address |
| `PUBLIC_URL` | request origin / proxy headers | Public origin shown in the dashboard |
| `DATA_DIR` | `~/.9router` (`%APPDATA%/9router` on Windows) | SQLite directory (`<DATA_DIR>/db/data.sqlite`) |
| `ADMIN_PASSWORD` | `ocrouter` | Admin password (legacy alias `INITIAL_PASSWORD`) |
| `SESSION_SECRET` | ephemeral per boot | HMAC-SHA256 key for session cookies |
| `MAX_BODY_MB` | `128` | Max JSON request body size in MB |
| `AUTH_COOKIE_SECURE` | `false` | Adds `Secure` to the session cookie (HTTPS only) |
| `OPENCODE_BASE_URL` | `https://opencode.ai` | Upstream override; plaintext `http://` skips TLS impersonation |

`server.js` auto-loads `./.env` via `process.loadEnvFile()` when present
(Node ≥ 22); on Node 20 use `node --env-file=.env server.js`. See
[.env.example](.env.example).

## Public & auth routes

| Route | Auth | Notes |
|---|---|---|
| `GET /health` | none | `{ status, db, uptime, driver }`; `503` if the DB probe fails |
| `POST /api/auth/login` | password in JSON body | `200` + signed `HttpOnly; SameSite=Lax` `ocrouter_session` cookie; `401` wrong password |
| `POST /api/auth/logout` | none | Clears the session cookie |
| `GET /api/auth/me` | none | `{ authenticated: boolean }` |
| `GET /api/admin/ping` | admin cookie | Protected guard check; returns `{ ok: true }` |

`/v1/*` routes are also mounted under `/v1/v1/*` for clients that append `/v1`
to a base URL. Authentication accepts `Authorization: Bearer <key>` or
`x-api-key: <key>`.

| Route | Description |
|---|---|
| `GET /v1/models` | OpenCode model list in OpenAI format, honoring key access and disabled models |
| `POST /v1/chat/completions` | OpenAI chat completions (SSE stream or aggregated JSON) |
| `POST /v1/responses` | OpenAI Responses API (e.g. `muse-spark-*` models) |
| `POST /v1/messages` | Anthropic Messages API (e.g. `union-alpha` models) |

## Admin REST API contract

Every route below requires the `ocrouter_session` cookie; unauthenticated
requests return `401 { "error": "unauthorized" }`. Errors use
`{ "error": "<message>" }` with `400`, `401`, `404`, `409`, or `500`.

### Endpoint & API keys

- `GET /api/endpoint` → `{ host, port, baseUrl, baseUrls, activeApiKeyCount,
  totalApiKeyCount, routing: { provider, alias, activeConnections,
  usingPublicFallback, upstreamBaseUrl } }`. Base URLs are derived from
  `PUBLIC_URL` and request/forwarded headers.
- `GET /api/keys` → `{ keys: [ ...maskedKey ] }`.
- `GET /api/keys/:id/reveal` → `{ id, name, key }` (plaintext on demand).
- `POST /api/keys` — body `{ name, expiresAt?, access? }`; `201` returns the
  masked key **plus plaintext `key` once**. Keys have the form
  `sk-<machineId>-<keyId>-<crc8>`.
- `PATCH /api/keys/:id` — any subset of `name`, `isActive` (`active` alias),
  `expiresAt`, `access`; `200` returns the masked key.
- `DELETE /api/keys/:id` → `{ ok: true, id }`.

Masked key object:

```json
{
  "id": "uuid",
  "name": "My App",
  "keyMasked": "sk-abcd1***ef23",
  "isActive": true,
  "createdAt": "2026-12-19T21:00:00.000Z",
  "lastUsedAt": "2026-12-19T21:05:00.000Z",
  "expiresAt": null,
  "access": { "restricted": false, "allow": [] }
}
```

`access.restricted = true` limits a key to the model ids in `access.allow`.

### OpenCode provider & models

- `GET /api/opencode/connections` → `{ connections: [ ...maskedConnection ] }`;
  secrets are never returned (`apiKeyMasked`, `hasApiKey`, `hasAccessToken`,
  `hasRefreshToken` only).
- `POST /api/opencode/connections` — optional fields: `name`, `authType`,
  `apiKey`, `accessToken`, `refreshToken`, `email`, `priority`, `isActive`,
  `proxyPoolId`, `enabledModels`; defaults to the public free-lane connection.
  `201` returns the masked connection; `400` if `proxyPoolId` does not exist,
  `409` on duplicate apikey name.
- `PATCH /api/opencode/connections/:id` — any subset of the above;
  `proxyPoolId` of `null`, `""`, or `"__none__"` clears the assignment.
- `DELETE /api/opencode/connections/:id` → `{ ok: true, id }`.
- `GET /api/opencode/models` → `{ models: [{ id, fullId, enabled }] }`.
- `PATCH /api/opencode/models` — `{ id, enabled }` (or `model`, or `ids: []`);
  immediately affects `GET /v1/models`, `POST /v1/*`, and `POST /api/models/test`.
  Returns `{ ok: true, updated: [...], models: [...] }`.
- `POST /api/models/test` — `{ model }`; sends a short chat completion through
  the local `/v1/chat/completions` loopback using an active API key and returns
  `{ ok, latencyMs, status, error }`.

### Proxy pools

Deploy routes (`cloudflare-deploy`, `deno-deploy`, `netlify-deploy`,
`vercel-deploy`) do not exist and return `404`.

- `GET /api/proxy-pools` → `{ pools: [ ...maskedPool ] }` (credentials masked in
  `proxyUrlMasked`).
- `POST /api/proxy-pools` — either `{ name, proxyUrl }` or `{ name, protocol,
  host, port, username?, password? }`; optional `noProxy`, `type`, `isActive`,
  `strictProxy`. `201` returns the masked pool.
- `PATCH /api/proxy-pools/:id` — updates fields and resets cached OpenCode TLS
  sessions when the pool is in use; returns the masked pool plus
  `tlsSessionsReset`.
- `DELETE /api/proxy-pools/:id` — clears `proxyPoolId` from referencing
  connections (and `settings.providerStrategies.opencode`), deletes the pool,
  and resets TLS sessions. Returns `{ ok, id, clearedConnections,
  tlsSessionsReset }`.
- `POST /api/proxy-pools/:id/test` — optional `{ timeoutMs, targetUrl }`
  (`timeoutMs` clamped to `1000..15000`); persists `testStatus`, `lastTestedAt`,
  `lastError`, and returns `{ ok, latencyMs, status, ip, error }`.

### Usage

`GET /api/usage/stream` is intentionally absent (`404`; no SSE).

- `GET /api/usage/stats?range=all` — range: `today`, `24h`, `7d`, `30d`, `60d`,
  `all` (alias `period`). Returns totals plus `byModel` and `byEndpoint` arrays.
- `GET /api/usage/history?range=7d` — 24 hourly buckets for `today`/`24h`, daily
  buckets otherwise: `{ range, buckets: [{ key, label, requests, success,
  errors, promptTokens, completionTokens, tokens, avgLatencyMs }] }`.
- `GET /api/usage/logs?limit=50&offset=0&model=&status=` — `limit` `1..500`,
  `status` `ok` or `error`. Returns `{ logs: [...], total, limit, offset }`
  with `apiKeyMasked` and `apiKeyName` (never plaintext keys).

## Usage record schema

`usageRepo.saveRequestUsage()` records each `/v1` completion or error
asynchronously (fire-and-forget, never blocks streaming) in `usageHistory`:

| Column | Value |
|---|---|
| `timestamp` | ISO-8601 string |
| `provider` | `"opencode"` |
| `model` | stripped model id (e.g. `"big-pickle"`) or `null` |
| `connectionId` | active OpenCode connection id (or `"noauth"`) or `null` |
| `apiKey` | full API key string |
| `endpoint` | `"/v1/models"`, `"/v1/chat/completions"`, `"/v1/responses"`, or `"/v1/messages"` |
| `status` | `"ok"` (2xx) or `"error"` (non-2xx) |
| `promptTokens` / `completionTokens` | parsed upstream usage (0 when unavailable) |
| `tokens` (JSON) | `{ prompt_tokens, completion_tokens, input_tokens, output_tokens, total_tokens? }` |
| `meta` (JSON) | `{ apiKeyId, apiKeyName, statusCode, latencyMs }` |

`calculateCost()` is currently a stub returning `0`; a caller-supplied
`entry.cost` is preserved.

## Database & auth internals

`src/lib/db/driver.js` selects a driver in order: `bun:sqlite` →
`better-sqlite3` → `node:sqlite` (Node 22.5+) → `sql.js`. The declarative
schema in `src/lib/db/schema.js` drives `syncSchemaFromTables()` (additive
auto-sync); `SCHEMA_VERSION` must be bumped on every schema change so
`migrate.js` takes a pre-change safety backup in `<DATA_DIR>/db/backups`.
Destructive changes require a new versioned migration file.

Tables: `_meta`, `settings`, `providerConnections`, `proxyPools`, `apiKeys`,
`kv` (disabled models), `usageHistory`, `usageDaily`, `requestDetails`.

Passwords are verified with `scryptSync` + `timingSafeEqual` (stored format
`scrypt:<saltHex>:<hashHex>` in `settings.adminPasswordHash`). Session cookies
are `<exp>.<uuid>.<base64url HMAC-SHA256>`, 7-day TTL, verified with
`timingSafeEqual`; forged or expired cookies are rejected with `401`.
`ADMIN_PASSWORD` (or legacy `INITIAL_PASSWORD`) takes precedence over the
stored hash; the built-in default is `"ocrouter"`.

## Verification

`npm run smoke` runs three self-contained suites against scratch `DATA_DIR`s
and a local mock upstream (no credentials or external network needed):

- `npm test` (`scripts/smoke-test.mjs`) — `/health`, driver, SQLite creation,
  login/session cookies, static serving, traversal rejection, logout, SIGTERM.
- `npm run test:v1` (`scripts/smoke-v1.mjs`) — proxy forwarding, API-key gate
  and access control, `/v1/models`, chat/responses/messages routing, streaming
  and non-streaming, fingerprint/session headers, usage persistence.
- `npm run test:admin` (`scripts/smoke-admin.mjs`) — unauthenticated `401`
  coverage on all admin routes, endpoint discovery, key/connection/proxy-pool
  CRUD, credential masking, model toggles, proxy/model tests, usage endpoints.
