# OCRouter-slim — PLAN / handoff

Standalone slim Node server extracted from `OCrouter/` (the original repo is
kept untouched as reference). This project lives in `OCRouter-slim/` — the
`sibling of OCrouter/` role the issue file calls `slim/`. All `slim/...` paths
in the issue files map to this repo's root.

## Status by session

| Session | Scope | State |
|---|---|---|
| 1 | Core extraction, slim server skeleton, DB layer, password auth, static serving, health | **Done** |
| 2 | OpenCode routing (`/v1`) + API-key gate | **Done** |
| 3 | Admin REST APIs | **Done** |
| 4 | Static frontend (multi-file) | **Done** |
| 5 | Cleanup, packaging, verification | Not started |

## Folder layout

```
server.js                  node:http server + router table + graceful shutdown
auth.js                    scrypt password verify + HMAC session cookie + requireAdmin()
v1.js                      OpenCode /v1 routing, API-key gate, proxy resolution, usage hook
admin.js                   Admin REST API handlers (keys, endpoint, opencode, proxy-pools, usage)
public/                    Multi-file static ES-module UI (zero build step, zero polling)
  index.html               login view + app shell with 4-tab nav, modal & toast roots
  styles.css               responsive light/dark CSS (variables, tables, forms, CSS bar chart)
  api.js                   fetch wrapper (cookies, JSON errors, 401 -> login redirect)
  app.js                   auth bootstrap, login/logout, lazy tab loader, shared UI helpers
  tabs/keys.js             Endpoint & Keys tab (copy URLs, create/copy/toggle/revoke keys)
  tabs/opencode.js         OpenCode tab (connections + proxy pool dropdown, model toggles)
  tabs/proxies.js          Proxy Pools tab (CRUD + on-demand test with spinner & result)
  tabs/usage.js            Usage tab (stats, CSS bar chart, paginated logs, manual refresh)
scripts/smoke-test.mjs     `npm test` — boots a scratch server and checks Session 1 contract
scripts/smoke-v1.mjs       `npm run test:v1` — mock-upstream /v1 auth, routing, stream & usage checks
scripts/smoke-admin.mjs    `npm run test:admin` — verifies all admin REST APIs, auth, CRUD, test & usage
open-sse/                  OpenCode executor, TLS client, fingerprint & transitive deps (77 files)
src/mitm/antigravityIdeVersion.js  transitive helper imported by open-sse
src/lib/dataDir.js         DATA_DIR resolution (from OCrouter/src/lib/dataDir.js)
src/lib/db/                SQLite layer copied from OCrouter/src/lib/db/
  driver.js                driver selection: bun:sqlite → better-sqlite3 → node:sqlite (22.5+) → sql.js
  index.js               barrel exports for the copied repos + initDb/exportDb/importDb
  paths.js schema.js version.js backup.js migrate.js
  adapters/                betterSqlite / bunSqlite / nodeSqlite / sqljs
  helpers/                 jsonCol, kvStore, metaStore, nullBytes
  migrations/              001-initial
  repos/                   apiKeys, connections, disabledModels, proxyPools,
                           settings, usage, requestDetails
src/shared/constants/      keyAccess.js, apiKeys.js (needed by apiKeysRepo)
src/shared/utils/          keyAccess.js, keyLimits.js, apiKey.js (needed by apiKeysRepo)
```

Not copied in Session 1: `nodesRepo`, `combosRepo`, `aliasRepo`, `pricingRepo`
(their tables still exist in the schema and in `exportDb`/`importDb`).
Adaptations made while copying — no behavior changes beyond these:

- `uuid` → `node:crypto` `randomUUID` (`apiKeysRepo`, `connectionsRepo`, `proxyPoolsRepo`).
- `@/…` imports → relative paths (no Next.js alias in plain Node).
- Adapters: removed the periodic WAL-checkpoint `setInterval` and self-registered
  `SIGINT`/`SIGTERM`/`beforeExit` handlers — the server owns lifecycle and calls
  `adapter.close()` on shutdown. There are no `setInterval` loops in the slim tree.
- `requestDetailsRepo`: removed its self-registered signal handlers; exports
  `flushRequestDetails()` for the server's shutdown path. Its debounced write
  still uses a one-shot `setTimeout` after `saveRequestDetail()` calls.
- `usageRepo`: `calculateCost()` is a stub returning 0 (pricing not extracted;
  a caller-supplied `entry.cost` is preserved), and `getUsageStats()` no longer
  imports `nodesRepo` (provider-node names are skipped for now).

## Environment variables

| Var | Default | Notes |
|---|---|---|
| `PORT` | `20128` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP listen host |
| `DATA_DIR` | OS app dir (`%APPDATA%/9router` on Windows, `~/.9router` otherwise) | SQLite lives at `<DATA_DIR>/db/data.sqlite`. The `9router` default matches OCrouter so an existing data dir can be reused by pointing `DATA_DIR` at it. |
| `ADMIN_PASSWORD` | unset | Admin login password. Legacy alias `INITIAL_PASSWORD` also honored. If unset and no `settings.adminPasswordHash` (scrypt) is stored, login is disabled: startup warning + `503` from login. Env password takes precedence over the stored hash. |
| `SESSION_SECRET` | ephemeral random per boot (warning logged) | HMAC-SHA256 key for the session cookie. Set it for sessions to survive restarts. |
| `MAX_BODY_MB` | `128` | Max JSON request body, in megabytes (LLM payloads) |
| `AUTH_COOKIE_SECURE` | `false` | Adds `Secure` to the session cookie (HTTPS only) |
| `OPENCODE_BASE_URL` | unset (`https://opencode.ai`) | Optional upstream override for local/mock OpenCode-compatible endpoints (plaintext `http://` bypasses TLS impersonation) |

`server.js` auto-loads `./.env` via `process.loadEnvFile()` when present
(Node ≥ 22); otherwise use `node --env-file=.env server.js`. See `.env.example`.

## Runtime dependencies

Only `undici` + `sql.js`, with `better-sqlite3` as an optional dependency.
No Next/React/SAML/UI packages. `wreq-js` stays a lazy runtime download (Session 2).

## Routes (Session 1 contract)

| Route | Auth | Notes |
|---|---|---|
| `GET /health` | none | `{ status, db, uptime, driver }`; `503` if the DB probe fails |
| `POST /api/auth/login` | password in JSON body | `200` + signed `HttpOnly; SameSite=Lax` `ocrouter_session` cookie; `401` wrong password; `503` password not configured |
| `POST /api/auth/logout` | any | Clears the session cookie |
| `GET /api/auth/me` | any | `{ authenticated: boolean }`, never leaks secrets |
| `GET /api/admin/ping` | admin cookie (`requireAdmin`) | Protected smoke route proving the guard; Session 3 replaces/augments it |
| `GET /v1/models` (+ `/v1/v1/models`) | API key (`Bearer` or `x-api-key`) | OpenCode model list in OpenAI format; filters disabled models, dead models, and key allow-list |
| `POST /v1/chat/completions` (+ `/v1/v1/chat/completions`) | API key (`Bearer` or `x-api-key`) | OpenAI chat completions; streaming SSE passthrough & non-streaming aggregation |
| `POST /v1/responses` (+ `/v1/v1/responses`) | API key (`Bearer` or `x-api-key`) | OpenAI Responses API (responses-lane models, e.g. `muse-spark-*`) |
| `POST /v1/messages` (+ `/v1/v1/messages`) | API key (`Bearer` or `x-api-key`) | Anthropic Messages API (messages-lane models, e.g. `union-alpha`) |
| everything else | — | `GET`/`HEAD` falls through to static files in `public/` (traversal-safe); unknown `/api/*` → `404` JSON |

Router: `register(method, pattern, handler, { admin })` in `server.js` supports
exact paths and `:param` segments; JSON bodies are parsed with the `MAX_BODY_MB`
limit (`413` over limit, `400` invalid JSON). Handlers receive
`(req, res, { params, query, body, url })`.

## Auth model

- Passwords verified with `scryptSync` + `timingSafeEqual` (stored format:
  `scrypt:<saltHex>:<hashHex>` in `settings.adminPasswordHash`).
- Session cookie value: `<exp>.<uuid>.<base64url HMAC-SHA256>`; 7-day TTL,
  verified with `timingSafeEqual`. Forged/expired cookies → `401`.
- `requireAdmin(req, res)` (in `auth.js`, also wired via the router's
  `{ admin: true }` option) returns `401 { error: "unauthorized" }` JSON.

## Session 2 details (for Sessions 3 & 5)

### Usage record schema (`usageHistory` via `usageRepo.saveRequestUsage`)

Recorded asynchronously (fire-and-forget, never blocks streaming) on every `/v1`
completion or error:

| Column / field | Value |
|---|---|
| `timestamp` | ISO-8601 string |
| `provider` | `"opencode"` |
| `model` | stripped model id (e.g. `"big-pickle"`) or `null` for `/v1/models` |
| `connectionId` | active OpenCode connection id (or `"noauth"`) or `null` |
| `apiKey` | full API key string (`keyRow.key`) |
| `endpoint` | `"/v1/models"`, `"/v1/chat/completions"`, `"/v1/responses"`, or `"/v1/messages"` |
| `status` | `"ok"` (2xx) or `"error"` (non-2xx) |
| `promptTokens` / `completionTokens` | parsed from upstream/aggregated `usage` (0 when unavailable) |
| `tokens` (JSON) | `{ prompt_tokens, completion_tokens, input_tokens, output_tokens, total_tokens? }` |
| `meta` (JSON) | `{ apiKeyId, apiKeyName, statusCode, latencyMs }` |

`src/lib/db/repos/usageRepo.js` was updated so `saveRequestUsage()` persists
`entry.meta` instead of hardcoding `{}`.

### Extracted `open-sse/` files (77 files)

Only OpenCode and its transitive dependencies (no other provider executors,
no `backgroundTokenRefresh.js`, no media/audio/video/image/embedding/search
handlers):

- `open-sse/config/`: `appConstants.js`, `defaultThinkingSignature.js`, `errorConfig.js`, `googleTtsLanguages.js`, `kiroConstants.js`, `mediaConfig.js`, `providerModels.js`, `providers.js`, `runtimeConfig.js`, `ttsModels.js`
- `open-sse/executors/`: `base.js`, `opencode.js`
- `open-sse/providers/`: `capabilities.js`, `index.js`, `pricing.js`, `schema.js`, `shared.js`, `thinkingLevels.js`, `visionPatterns.js`
- `open-sse/providers/models/`: `helpers.js`, `namePatterns.js`, `schema.js`
- `open-sse/providers/registry/`: `index.js`, `opencode.js`
- `open-sse/services/`: `claudeThinkingStore.js`, `lazyRuntime.js`, `oauthCredentialManager.js`, `opencodeTlsClient.js`, `provider.js`, `thoughtSignatureStore.js`, `tokenRefresh.js`
- `open-sse/transformer/`: `streamToJsonConverter.js`
- `open-sse/translator/`: `formats.js`, `index.js`
- `open-sse/translator/concerns/`: `chunk.js`, `claudeMessage.js`, `finishReason.js`, `image.js`, `json.js`, `message.js`, `reasoning.js`, `thinking.js`, `thinkingUnified.js`, `toolCall.js`, `usage.js`
- `open-sse/translator/formats/`: `claude.js`, `gemini.js`, `maxTokens.js`, `openai.js`, `responsesApi.js`
- `open-sse/translator/request/`: `claude-to-openai.js`, `openai-responses.js`, `openai-to-claude.js`
- `open-sse/translator/response/`: `claude-to-openai.js`, `openai-responses.js`, `openai-to-claude.js`
- `open-sse/translator/schema/`: `blocks.js`, `defaults.js`, `finishReasons.js`, `index.js`, `roles.js`, `streamEvents.js`
- `open-sse/utils/`: `claudeCliVersion.js`, `claudeCloaking.js`, `claudeSignature.js`, `debugLog.js`, `error.js`, `opencodeFingerprint.js`, `proxyFetch.js`, `reasoningContentInjector.js`, `responsesJsonIdleTimeout.js`, `responsesStreamHelpers.js`, `sessionManager.js`, `sseConstants.js`, `stream.js`, `streamHelpers.js`, `usageTracking.js`, `writableDataDir.js`
- Plus `src/mitm/antigravityIdeVersion.js` (transitive import).

## Verification

`npm test` (`scripts/smoke-test.mjs`) boots the server against a scratch
`DATA_DIR`, then checks: `/health` + driver, SQLite file creation, wrong/correct
login, cookie flags, `/api/auth/me` both ways, protected route `401`/`200`/
forged-cookie, static index serving, `/../package.json` traversal rejection,
logout clearing, and clean SIGTERM exit. Verified locally on Node 22 with
`better-sqlite3` (driver reported by `/health`), plus direct checks of the
`sql.js` adapter fallback and the no-password `503` path.

`npm run test:v1` (`scripts/smoke-v1.mjs`) seeds an API key, disabled key,
OpenCode connection, proxy pool, and disabled model in a scratch `DATA_DIR`,
starts `server.js` with `OPENCODE_BASE_URL` pointing at a local mock upstream,
and verifies: `resolveConnectionProxy` pool forwarding, `401` OpenAI-style
rejection on all 4 `/v1` routes (missing/bad/disabled key), `GET /v1/models`
(including `/v1/v1/models` alias and `x-api-key`), disabled model filtering &
404 rejection without hitting upstream, chat/responses/messages routing with
fingerprint tools and session headers, streaming SSE passthrough, non-streaming
aggregation, clean SIGTERM exit, and `usageHistory` persistence with tokens +
`meta`.

`npm run test:admin` (`scripts/smoke-admin.mjs`) verifies all Session 3 admin
REST APIs against a scratch `DATA_DIR` and local mock upstream/proxy: `401`
rejection on every admin route when unauthenticated, `GET /api/endpoint`, full
API key CRUD (plaintext returned only on create, masked on list/update,
`lastUsedAt` populated), OpenCode connection CRUD + secret masking +
`proxyPoolId` set/clear, OpenCode model list + toggle affecting `GET /v1/models`,
proxy pool CRUD + credential masking + on-demand `POST /api/proxy-pools/:id/test`
(pass + timeout/fail) + TLS session cache reset on update/delete + safe
reference clearing on delete, usage stats/history/paginated logs filtering, and
`404` on excluded routes (`/api/usage/stream`, deploy routes).

## Session 3 — Admin REST API Contract (for Session 4 Frontend)

Every route below requires the `ocrouter_session` cookie (from `POST /api/auth/login`).
Unauthenticated requests return `401 { "error": "unauthorized" }`.
Errors consistently return `{ "error": "<message>" }` with appropriate HTTP status (`400`, `401`, `404`, `409`, `500`).

### Endpoint & API Keys

#### `GET /api/endpoint`
Response `200`:
```json
{
  "host": "0.0.0.0",
  "port": 20128,
  "baseUrl": "http://localhost:20128/v1",
  "baseUrls": ["http://localhost:20128/v1", "http://127.0.0.1:20128/v1"],
  "activeApiKeyCount": 2,
  "totalApiKeyCount": 3,
  "routing": {
    "provider": "opencode",
    "alias": "oc",
    "activeConnections": 1,
    "usingPublicFallback": false,
    "upstreamBaseUrl": "https://opencode.ai"
  }
}
```

#### `GET /api/keys`
Response `200`:
```json
{
  "keys": [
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
  ]
}
```

#### `POST /api/keys`
Request body: `{ "name": "My App", "expiresAt": null, "access": { "restricted": false, "allow": [] } }` (`expiresAt` and `access` optional).
Response `201` (plaintext `key` is returned **once** on creation only):
```json
{
  "id": "uuid",
  "name": "My App",
  "key": "sk-<machineId>-<keyId>-<crc8>",
  "keyMasked": "sk-abcd1***ef23",
  "isActive": true,
  "createdAt": "2026-12-19T21:00:00.000Z",
  "lastUsedAt": null,
  "expiresAt": null,
  "access": { "restricted": false, "allow": [] }
}
```

#### `PATCH /api/keys/:id`
Request body (any subset): `{ "name": "Renamed", "isActive": false, "expiresAt": null, "access": { "restricted": true, "allow": ["big-pickle"] } }`. (`active` boolean accepted as alias for `isActive`.)
Response `200`: same masked key object as `GET /api/keys` item. `404` if not found.

#### `DELETE /api/keys/:id`
Response `200`: `{ "ok": true, "id": "uuid" }`. `404` if not found.

### OpenCode Provider

#### `GET /api/opencode/connections`
Response `200` (secrets are never returned; only masked/boolean indicators):
```json
{
  "connections": [
    {
      "id": "uuid",
      "provider": "opencode",
      "authType": "apikey",
      "name": "Primary",
      "email": null,
      "priority": 1,
      "isActive": true,
      "proxyPoolId": "pool-uuid",
      "enabledModels": [],
      "apiKeyMasked": "oc-live-***1234",
      "hasApiKey": true,
      "hasAccessToken": false,
      "hasRefreshToken": false,
      "testStatus": null,
      "lastError": null,
      "createdAt": "2026-12-19T21:00:00.000Z",
      "updatedAt": "2026-12-19T21:00:00.000Z"
    }
  ]
}
```

#### `POST /api/opencode/connections`
Request body (all fields optional; defaults to public free-lane OAuth connection if no `apiKey`/`accessToken`):
`{ "name": "Primary", "authType": "apikey", "apiKey": "...", "accessToken": "...", "refreshToken": "...", "email": "...", "priority": 1, "isActive": true, "proxyPoolId": "pool-uuid", "enabledModels": [] }`
Response `201`: masked connection object. `400` if `proxyPoolId` does not exist; `409` on duplicate apikey name.

#### `PATCH /api/opencode/connections/:id`
Request body (any subset): `{ "name", "email", "apiKey", "accessToken", "refreshToken", "isActive", "priority", "proxyPoolId" (null/""/"__none__" clears), "enabledModels" }`.
Response `200`: masked connection object. `404` if not found.

#### `DELETE /api/opencode/connections/:id`
Response `200`: `{ "ok": true, "id": "uuid" }`. `404` if not found.

#### `GET /api/opencode/models`
Response `200`:
```json
{
  "models": [
    { "id": "big-pickle", "fullId": "oc/big-pickle", "enabled": true },
    { "id": "muse-spark-1.2-contributor-free", "fullId": "oc/muse-spark-1.2-contributor-free", "enabled": false }
  ]
}
```

#### `PATCH /api/opencode/models`
Request body: `{ "id": "big-pickle", "enabled": false }` (also accepts `"model"` or `"ids": ["a", "b"]`). Immediately affects `GET /v1/models` and `POST /v1/*`.
Response `200`:
```json
{
  "ok": true,
  "updated": [{ "id": "big-pickle", "fullId": "oc/big-pickle", "enabled": false }],
  "models": [{ "id": "big-pickle", "fullId": "oc/big-pickle", "enabled": false }]
}
```

### Proxy Pools

Excluded routes (do not exist, return `404`): `cloudflare-deploy`, `deno-deploy`, `netlify-deploy`, `vercel-deploy`.

#### `GET /api/proxy-pools`
Response `200` (passwords are masked in `proxyUrlMasked`):
```json
{
  "pools": [
    {
      "id": "uuid",
      "name": "EU Residential",
      "type": "http",
      "proxyUrlMasked": "http://user:***@1.2.3.4:8080",
      "protocol": "http",
      "host": "1.2.3.4",
      "port": "8080",
      "username": "user",
      "hasAuth": true,
      "noProxy": "localhost",
      "isActive": true,
      "strictProxy": false,
      "testStatus": "active",
      "lastTestedAt": "2026-12-19T21:05:00.000Z",
      "lastError": null,
      "usageCount": 1,
      "createdAt": "2026-12-19T21:00:00.000Z",
      "updatedAt": "2026-12-19T21:05:00.000Z"
    }
  ]
}
```

#### `POST /api/proxy-pools`
Request body: `{ "name": "EU Residential", "proxyUrl": "http://user:pass@1.2.3.4:8080" }` OR `{ "name": "...", "protocol": "http", "host": "1.2.3.4", "port": 8080, "username": "user", "password": "pass" }`. Optional: `noProxy`, `type`, `isActive`, `strictProxy`.
Response `201`: masked pool object.

#### `PATCH /api/proxy-pools/:id`
Request body (any subset): `name`, `proxyUrl` (or `protocol`/`host`/`port`/`username`/`password`), `noProxy`, `type`, `isActive`, `strictProxy`. Resets cached OpenCode TLS sessions when a pool in use changes.
Response `200`: masked pool object + `"tlsSessionsReset": boolean`. `404` if not found.

#### `DELETE /api/proxy-pools/:id`
Clears `proxyPoolId` from all referencing connections (and `settings.providerStrategies.opencode` if matched), deletes the pool, and resets cached OpenCode TLS sessions.
Response `200`: `{ "ok": true, "id": "uuid", "clearedConnections": 1, "tlsSessionsReset": true }`. `404` if not found.

#### `POST /api/proxy-pools/:id/test`
Request body (optional): `{ "timeoutMs": 6000, "targetUrl": "https://api.ipify.org?format=json" }` (`timeoutMs` clamped `1000..15000`). Persists `testStatus`, `lastTestedAt`, and `lastError` on the pool.
Response `200`:
```json
{ "ok": true, "latencyMs": 142, "status": 200, "ip": "1.2.3.4", "error": null }
```
(On failure: `{ "ok": false, "latencyMs": 6002, "status": null, "ip": null, "error": "Timed out after 6000ms" }`.)

### Usage

Excluded route (does not exist, returns `404`): `GET /api/usage/stream` (no SSE).

#### `GET /api/usage/stats?range=all`
Query param `range` (`today`, `24h`, `7d`, `30d`, `60d`, `all`; default `all`; alias `period`).
Response `200`:
```json
{
  "range": "all",
  "totalRequests": 42,
  "successCount": 40,
  "errorCount": 2,
  "totalPromptTokens": 12000,
  "totalCompletionTokens": 3500,
  "totalTokens": 15500,
  "avgLatencyMs": 412,
  "byModel": [{ "model": "big-pickle", "requests": 42, "success": 40, "errors": 2, "promptTokens": 12000, "completionTokens": 3500, "totalTokens": 15500 }],
  "byEndpoint": [{ "endpoint": "/v1/chat/completions", "requests": 40, "success": 38, "errors": 2, "totalTokens": 15500 }]
}
```

#### `GET /api/usage/history?range=7d`
Query param `range` (`today`, `24h`, `7d`, `30d`, `60d`, `all`; default `7d`). Hourly buckets (24) for `today`/`24h`, daily buckets otherwise.
Response `200`:
```json
{
  "range": "7d",
  "buckets": [
    { "key": "2026-12-19", "label": "Dec 19", "requests": 10, "success": 9, "errors": 1, "promptTokens": 2000, "completionTokens": 500, "tokens": 2500, "avgLatencyMs": 380 }
  ]
}
```

#### `GET /api/usage/logs?limit=50&offset=0&model=&status=`
Query params: `limit` (`1..500`, default `50`), `offset` (`>=0`, default `0`), `model` (optional stripped model id), `status` (`ok` or `error`, optional).
Response `200`:
```json
{
  "logs": [
    {
      "id": 42,
      "timestamp": "2026-12-19T21:05:00.000Z",
      "provider": "opencode",
      "model": "big-pickle",
      "endpoint": "/v1/chat/completions",
      "connectionId": "noauth",
      "apiKeyMasked": "sk-abcd1***ef23",
      "apiKeyName": "My App",
      "status": "ok",
      "statusCode": 200,
      "latencyMs": 390,
      "promptTokens": 120,
      "completionTokens": 45,
      "totalTokens": 165
    }
  ],
  "total": 42,
  "limit": 50,
  "offset": 0
}
```
