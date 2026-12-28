# AGENTS.md — OCRouter

Guidance for AI agents and contributors working in this repository.

## What this is

OCRouter is a **standalone, OpenCode-only** AI routing gateway with a zero-build
admin dashboard. It exposes OpenAI-compatible and Anthropic-compatible `/v1`
endpoints backed by OpenCode, plus API keys, proxy pools, model toggles, and
usage tracking. It is plain Node.js ESM (`node:http`) plus browser ES modules —
no Next.js, React, bundler, or web framework.

## Non-negotiable invariants

- **OpenCode only.** `open-sse/providers/registry/index.js` exports only
  `opencode`. Do not add other providers, OAuth flows, provider-model catalogs,
  TTS/embedding/media handlers, or MITM/TLS-interception code.
- **No build step.** `public/` is served as-is; ES modules in the browser must
  stay native (`type="module"`), with no import maps or transpilation.
- **Minimal dependencies.** Runtime requires only `sql.js` and `undici`;
  `better-sqlite3` is optional. Prefer Node built-ins over new packages.
- **Secrets stay out of responses/logs.** API keys are returned in plaintext
  only once on creation; list/update responses mask them. Connection secrets
  and proxy passwords are masked. Never log credentials or session signatures.
- **Auth boundaries.** `/v1/*` requires a valid API key (`Bearer` or
  `x-api-key`); `/api/*` admin routes require the `ocrouter_session` cookie.
  Forged/expired cookies and disabled/expired keys must be rejected.

## Codebase map

```
server.js                  entrypoint: .env loading, initDb, listener, SIGINT/SIGTERM
app.js                     node:http router, body limit, static serving, /health
src/
  auth.js                  scrypt password verify, HMAC session cookie, requireAdmin
  lib/dataDir.js           DATA_DIR resolution (defaults to ~/.9router)
  lib/db/                  SQLite layer (driver, schema, migrations, backups, repos)
    driver.js              bun:sqlite → better-sqlite3 → node:sqlite → sql.js
    schema.js              declarative TABLES + SCHEMA_VERSION
    migrate.js             versioned migrations + additive sync + pre-change backup
    adapters/              one file per SQLite driver
    repos/                 apiKeys, connections, disabledModels, proxyPools,
                           settings, usage, requestDetails
    index.js               public barrel + initDb()
  routes/v1/               /v1/models, chat/responses/messages, key gate, converters
  routes/admin/            /api/endpoint, keys, opencode, models, proxy-pools, usage
  shared/                  API-key generation/validation and access-control helpers
open-sse/                  OpenCode execution + request/response translation
  providers/registry/      single opencode registry entry; PROVIDERS built here
  executors/opencode.js    upstream request dispatch, headers, fingerprint
  services/opencodeTlsClient.js  lazy TLS/proxy transport (wreq-js on demand)
  translator/              format registry, concerns, request/response pairs
  utils/                   proxyFetch, streaming, fingerprint, usage tracking
public/                    login + 4-tab dashboard (keys, opencode, proxies, usage)
scripts/smoke-*.mjs        self-contained verification suites
```

## Common changes

- **Adding an HTTP route:** register it in `app.js`; add a handler under
  `src/routes/v1/` or `src/routes/admin/` with `{ admin: true }` for protected
  admin endpoints. Update `scripts/smoke-admin.mjs` or `scripts/smoke-v1.mjs`.
- **Changing `/v1` behavior:** start at `src/routes/v1/index.js` and `chat.js`.
  Upstream headers/fingerprint live in `open-sse/executors/opencode.js`;
  format translation lives in `open-sse/translator/`.
- **Changing the DB schema:** edit `src/lib/db/schema.js` and **bump
  `SCHEMA_VERSION` by +1** so `migrate.js` takes a pre-change safety backup.
  `syncSchemaFromTables()` is additive only; destructive changes need a new
  migration file in `src/lib/db/migrations/`.
- **Changing the dashboard:** edit `public/index.html`, `styles.css`, `app.js`,
  and the relevant `public/tabs/*.js`. No bundler, no npm script to rebuild.

## Verification

Run the complete suite before finishing any change:

```bash
npm run smoke
```

It runs `npm test` (auth/DB/static), `npm run test:v1` (API keys, `/v1` routing,
streaming, usage), and `npm run test:admin` (admin REST APIs). Each suite boots
a scratch server with a temporary `DATA_DIR` and a local mock upstream, so no
credentials or external network are required. When changing behavior, add or
update the matching assertion in `scripts/smoke-*.mjs`.

## Git commits

Use Conventional Commits: `<type>(<optional scope>): <summary>`.

- **Types:** `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `style`, `build`, `ci`, `revert`.
- **Scope:** short lowercase noun for the affected area (`api`, `ui`, `db`, `auth`, `v1`); omit if unclear.
- **Summary:** imperative mood ("add", not "added"), lowercase start, max ~72 chars, no trailing period.
- **Body / footers (optional):** blank line after summary; explain *what and why*, not how (wrap ~72 chars). Use `!` after the type plus a `BREAKING CHANGE:` footer for incompatible changes, and `Closes #42` / `Refs #17` trailers when applicable.
- **Hygiene:** one logical change per commit; never commit secrets, `.env`, generated files, or unrelated changes.
- **No co-authors:** never add `Co-Authored-By:` or any other co-author / AI-attribution trailer to commits you create.

## Documentation

`README.md` is the user-facing quick start; `PLAN.md` documents architecture and
the HTTP/DB contracts; `CONTRIBUTING.md` covers contribution workflow; `LICENSE`
is MIT. Keep them in sync with runtime behavior.
