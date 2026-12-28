# OCRouter

A lean, self-hosted **OpenCode-only** AI routing gateway with a zero-build admin
dashboard. It exposes OpenAI-compatible (`/v1/chat/completions`, `/v1/responses`)
and Anthropic-compatible (`/v1/messages`) endpoints backed by OpenCode, plus API
key management, proxy pools, model toggles, and usage statistics.

- **OpenCode only** — one upstream provider, no multi-provider catalog, OAuth, or
  MITM interception.
- **No framework, no build step** — plain `node:http` and browser ES modules in
  `public/`.
- **Minimal dependencies** — `sql.js` and `undici`, with `better-sqlite3` as an
  optional faster SQLite driver.
- **Portable state** — SQLite in `DATA_DIR` (defaults to `~/.9router`), with
  adapter fallback to `node:sqlite` (Node 22.5+) or `sql.js`.

## Requirements

Node.js **>= 20.18.1** (22+ recommended for `process.loadEnvFile()` auto-loading
of `.env` and the built-in `node:sqlite` driver).

## Quick start

```bash
npm install
cp .env.example .env
# Edit .env: set ADMIN_PASSWORD and SESSION_SECRET
npm start
```

Open **http://localhost:20128**, sign in with `ADMIN_PASSWORD`, and create an API
key in **Endpoint & Keys**. Point your client at `http://localhost:20128/v1`.

On Node 20 without `process.loadEnvFile()`, start with:
`node --env-file=.env server.js`.

> **Production:** change the default `ADMIN_PASSWORD` (`ocrouter`), set a long
> random `SESSION_SECRET`, and enable `AUTH_COOKIE_SECURE=true` behind HTTPS.

## Client examples

```bash
export OCROUTER_KEY="sk-..."   # created in the dashboard

# List models
curl -H "Authorization: Bearer $OCROUTER_KEY" \
  http://localhost:20128/v1/models

# OpenAI chat completions (streaming or non-streaming)
curl -H "Authorization: Bearer $OCROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"oc/big-pickle","messages":[{"role":"user","content":"Hello"}]}' \
  http://localhost:20128/v1/chat/completions

# OpenAI Responses API
curl -H "Authorization: Bearer $OCROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"oc/muse-spark-1.3-contributor-free","input":"Hello"}' \
  http://localhost:20128/v1/responses

# Anthropic Messages API
curl -H "x-api-key: $OCROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"oc/union-alpha","max_tokens":128,"messages":[{"role":"user","content":"Hello"}]}' \
  http://localhost:20128/v1/messages
```

All `/v1` routes are also available under `/v1/v1/*` for clients that append
`/v1` to a configured base URL. Authentication accepts `Authorization: Bearer`
or `x-api-key`.

## HTTP API

| Route | Auth | Description |
|---|---|---|
| `GET /health` | none | `{ status, db, uptime, driver }`; `503` if DB probe fails |
| `POST /api/auth/login` | password in body | Issues `ocrouter_session` cookie |
| `POST /api/auth/logout` | none | Clears the session cookie |
| `GET /api/auth/me` | none | `{ authenticated }` |
| `GET /v1/models` | API key | Available OpenCode models, honoring key access and disabled models |
| `POST /v1/chat/completions` | API key | OpenAI chat completions (SSE or JSON) |
| `POST /v1/responses` | API key | OpenAI Responses API |
| `POST /v1/messages` | API key | Anthropic Messages API |

Admin routes (all require the `ocrouter_session` cookie):

- `/api/endpoint`, `/api/keys`, `/api/keys/:id`, `/api/keys/:id/reveal`
- `/api/opencode/connections`, `/api/opencode/connections/:id`, `/api/opencode/models`, `/api/models/test`
- `/api/proxy-pools`, `/api/proxy-pools/:id`, `/api/proxy-pools/:id/test`
- `/api/usage/stats`, `/api/usage/history`, `/api/usage/logs`

See [PLAN.md](PLAN.md) for request/response schemas and architecture details.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `20128` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP listen address |
| `PUBLIC_URL` | auto-detected from request | Public origin shown in the dashboard |
| `DATA_DIR` | `~/.9router` (`%APPDATA%/9router` on Windows) | SQLite directory (`<DATA_DIR>/db/data.sqlite`) |
| `ADMIN_PASSWORD` | `ocrouter` | Admin password (legacy alias: `INITIAL_PASSWORD`) |
| `SESSION_SECRET` | ephemeral per boot | HMAC-SHA256 secret for session cookies |
| `MAX_BODY_MB` | `128` | Max JSON request body size in MB |
| `AUTH_COOKIE_SECURE` | `false` | Adds `Secure` to the session cookie (HTTPS only) |
| `OPENCODE_BASE_URL` | `https://opencode.ai` | Upstream override; plaintext `http://` skips TLS impersonation |

`server.js` auto-loads `./.env` on Node >= 22.

## Docker

```bash
docker build -t ocrouter .
docker run -d --name ocrouter \
  -p 20128:20128 \
  -v ocrouter-data:/data \
  -e ADMIN_PASSWORD=change-me \
  -e SESSION_SECRET="$(openssl rand -hex 32)" \
  ocrouter
```

The image runs as the non-root `node` user on `node:22-slim` and includes a
`HEALTHCHECK` against `/health`.

## Testing

```bash
npm run smoke
```

Runs three self-contained suites against scratch `DATA_DIR`s and a local mock
upstream (no credentials or external network needed):

- `npm test` — auth, DB, static serving, cleanup
- `npm run test:v1` — API keys, `/v1` routing, streaming, usage
- `npm run test:admin` — admin REST APIs

## Contributing & license

See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and
[AGENTS.md](AGENTS.md) for the codebase map. Released under the
[MIT License](LICENSE).
