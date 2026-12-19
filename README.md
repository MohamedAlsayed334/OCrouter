# OCRouter

Standalone, zero-build-step Node.js OpenCode routing gateway and admin dashboard.

- **No Next.js / React / bundler** — plain `node:http` + ES-module static frontend in `public/`.
- **2 runtime dependencies** (`sql.js`, `undici`) + optional `better-sqlite3` (`0` devDependencies).
- **Zero background polling, SSE streams, or file watchers** — the only intervals are bounded in-memory session-map cleanups with `.unref()`.

## Quick start

Requires Node.js **>= 20.18.1** (Node 22+ recommended for `process.loadEnvFile()` auto-loading of `.env`).

```bash
npm install --omit=dev
cp .env.example .env   # optionally set ADMIN_PASSWORD and SESSION_SECRET
npm start              # listens on http://0.0.0.0:20128
```

On Node 20 (without `process.loadEnvFile()`), pass `--env-file=.env`:

```bash
node --env-file=.env server.js
```

Run the full verification suite (boots scratch servers against temporary `DATA_DIR`s):

```bash
npm run smoke
```

Individual suites: `npm test` (auth/DB/static), `npm run test:v1` (`/v1` routing & usage), `npm run test:admin` (admin REST APIs).

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `20128` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP listen address |
| `PUBLIC_URL` | auto-detected from request | Optional public origin displayed in the dashboard (e.g. `https://ocrouter.example.com`) |
| `DATA_DIR` | `~/.9router` (`%APPDATA%/9router` on Windows) | SQLite directory (`<DATA_DIR>/db/data.sqlite`) |
| `ADMIN_PASSWORD` | `ocrouter` | Admin login password (legacy alias: `INITIAL_PASSWORD`). Change this in production. |
| `SESSION_SECRET` | ephemeral random per boot | HMAC-SHA256 key for `ocrouter_session` cookies |
| `MAX_BODY_MB` | `128` | Max JSON request body size in MB |
| `AUTH_COOKIE_SECURE` | `false` | Add `Secure` flag to session cookies (HTTPS only) |
| `OPENCODE_BASE_URL` | `https://opencode.ai` | Optional upstream override (plaintext `http://` skips TLS impersonation) |

## First login & API examples

1. Open `http://localhost:20128/` and sign in with `ADMIN_PASSWORD` (default: `ocrouter`).
2. Create an API key in the **Endpoint & Keys** tab. You can reveal or copy existing keys anytime from the table.
3. Point any OpenAI- or Anthropic-compatible client at your OCRouter `/v1` URL.

### CLI / curl examples

```bash
# Health check
curl http://localhost:20128/health

# Admin login (saves session cookie)
curl -c cookies.txt -H "Content-Type: application/json" \
  -d '{"password":"ocrouter"}' \
  http://localhost:20128/api/auth/login

# Create an API key
curl -b cookies.txt -X POST -H "Content-Type: application/json" \
  -d '{"name":"dev"}' \
  http://localhost:20128/api/keys

# Reveal an existing API key
curl -b cookies.txt http://localhost:20128/api/keys/<KEY_ID>/reveal

# List models (Bearer or x-api-key)
curl -H "Authorization: Bearer <YOUR_KEY>" \
  http://localhost:20128/v1/models

# Chat completion
curl -H "Authorization: Bearer <YOUR_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"model":"oc/big-pickle","messages":[{"role":"user","content":"Hello"}]}' \
  http://localhost:20128/v1/chat/completions
```

Supported `/v1` routes (also aliased under `/v1/v1/*`):
- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/responses`
- `POST /v1/messages`

Admin API routes (all require `ocrouter_session` cookie):
- `/api/endpoint`, `/api/keys`, `/api/keys/:id`, `/api/keys/:id/reveal`
- `/api/opencode/connections`, `/api/opencode/connections/:id`, `/api/opencode/models`, `/api/models/test`
- `/api/proxy-pools`, `/api/proxy-pools/:id`, `/api/proxy-pools/:id/test`
- `/api/usage/stats`, `/api/usage/history`, `/api/usage/logs`

See `PLAN.md` for full request/response schemas.

## Migrating an existing `OCrouter` database

`DATA_DIR` defaults to the exact same path as the original `OCrouter` (`~/.9router` on POSIX, `%APPDATA%/9router` on Windows), and the SQLite schema is compatible.

To reuse an existing database:
1. Stop the old process.
2. Back up `<DATA_DIR>/db/data.sqlite` (e.g., copy it somewhere safe).
3. Start `OCRouter` with `DATA_DIR` pointing at that directory (or leave it unset to use the default).
4. Set `ADMIN_PASSWORD` and `SESSION_SECRET` in `.env` — existing API keys, OpenCode connections, proxy pools, disabled models, and usage history carry over.

## Docker

```bash
docker build -t ocrouter .
docker run -d --name ocrouter \
  -p 20128:20128 \
  -v ocrouter-data:/data \
  -e ADMIN_PASSWORD=change-me \
  -e SESSION_SECRET=$(openssl rand -hex 32) \
  ocrouter
```

The container runs as the non-root `node` user on `node:22-slim` with production dependencies only and a built-in `HEALTHCHECK` against `GET /health`.
