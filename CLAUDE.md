# CLAUDE.md

## What this is

OCrouter is an OpenCode-only fork of 9Router. It keeps the 9Router local AI routing gateway + Next.js dashboard, but trims the upstream catalog so **OpenCode Free** (`oc` / `opencode`) is the only upstream provider.

Two artifacts live in this repo:
- **Dashboard + gateway** (`package.json`, `ocrouter-app`) — the Next.js server that performs routing.
- **CLI launcher** (`cli/`), published from its own package — installs/starts the server and manages the tray.

## Commands

Dashboard/gateway (repo root):
```bash
cp .env.example .env
npm install
PORT=20128 NEXT_PUBLIC_BASE_URL=http://localhost:20128 npm run dev
npm run build && PORT=20128 HOSTNAME=0.0.0.0 npm run start
```
- Default runtime port: **20128** (dashboard `/dashboard`, API `/v1`).
- Lint: `npx eslint .`

CLI package (`cli/`):
```bash
npm run cli:pack
cd cli && npm run dev
```

Tests (vitest, independent package under `tests/`):
```bash
npm install
cd tests && npm install
npx vitest run unit/opencode-only.test.js
```

## OpenCode-only invariants

- `open-sse/providers/registry/index.js` exports exactly one entry: `opencode`.
- `open-sse/providers/registry/opencode.js` must keep `alias: "oc"`, `category: "free"`, `noAuth: true`, `models: []`, `passthroughModels: true`, and `modelsFetcher` pointing at `https://opencode.ai/zen/v1/models` with filter type `opencode-free`.
- `src/app/api/providers/suggested-models/filters.js` must only expose the `opencode-free` filter.
- `src/shared/constants/cliTools.js` must only expose the `opencode` CLI tool.
- Do not reintroduce other upstream provider registries, OAuth/usage handlers, or CLI tool integrations.

## Architecture

- `src/app/api/v1/*` → `src/sse/handlers/chat.js` → `open-sse/handlers/chatCore.js` → `open-sse/executors/*` → `open-sse/translator/*` → SSE back to the client.
- `open-sse/` is the provider-agnostic routing/translation engine. `src/sse/` is the app-side glue.
- `open-sse/providers/registry/*` is the single source for provider transport + model metadata; `open-sse/providers/index.js` derives `PROVIDERS`, `PROVIDER_MODELS`, `PROVIDER_OAUTH`, and `PROVIDER_MEDIA`.
- `src/shared/constants/providers.js` builds UI provider objects from the registry, so trimming the registry is the correct way to trim the dashboard provider list.
- Models are discovered at runtime by the `opencode` live resolver in `src/app/api/v1/models/route.js` and the dashboard `modelsFetcher` route; the registry model list stays empty.

## Persistence

State uses the SQLite layer under `src/lib/db/` (`src/lib/localDb.js` is a compatibility shim). DB location resolves via `src/lib/db/paths.js` (`DATA_DIR`, else `~/.9router/`). Usage/log files remain under `~/.9router`.

## Conventions and gotchas

- Plain JavaScript (ESM), no TypeScript. `@/*` → `src/*`.
- `custom-server.js` derives client IP from the TCP socket and must not trust arbitrary forwarded headers.
- Security-sensitive env: `JWT_SECRET`, `INITIAL_PASSWORD` (override the default), `API_KEY_SECRET`, `MACHINE_ID_SALT`.
- Translators self-register via `register(...)` imports in `open-sse/translator/index.js`.
- RTK token-saver hooks are fail-open; keep them non-throwing.
- Commit style: Conventional Commits.
