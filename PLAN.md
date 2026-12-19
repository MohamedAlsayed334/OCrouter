# OCRouter-slim — PLAN / handoff

Standalone slim Node server extracted from `OCrouter/` (the original repo is
kept untouched as reference). This project lives in `OCRouter-slim/` — the
`sibling of OCrouter/` role the issue file calls `slim/`. All `slim/...` paths
in the issue files map to this repo's root.

## Status by session

| Session | Scope | State |
|---|---|---|
| 1 | Core extraction, slim server skeleton, DB layer, password auth, static serving, health | **Done** |
| 2 | OpenCode routing (`/v1`) + API-key gate | Not started |
| 3 | Admin REST APIs | Not started |
| 4 | Static frontend (multi-file) | Placeholder only (`public/index.html`) |
| 5 | Cleanup, packaging, verification | Not started |

## Folder layout

```
server.js                  node:http server + router table + graceful shutdown
auth.js                    scrypt password verify + HMAC session cookie + requireAdmin()
public/index.html          placeholder (Session 4 replaces it)
scripts/smoke-test.mjs     `npm test` — boots a scratch server and checks Session 1 contract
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

## Verification

`npm test` (`scripts/smoke-test.mjs`) boots the server against a scratch
`DATA_DIR`, then checks: `/health` + driver, SQLite file creation, wrong/correct
login, cookie flags, `/api/auth/me` both ways, protected route `401`/`200`/
forged-cookie, static index serving, `/../package.json` traversal rejection,
logout clearing, and clean SIGTERM exit. Verified locally on Node 22 with
`better-sqlite3` (driver reported by `/health`), plus direct checks of the
`sql.js` adapter fallback and the no-password `503` path.
