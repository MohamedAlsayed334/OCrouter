# OCrouter

OCrouter is an OpenCode-only fork of [9Router](https://github.com/decolua/9router). It keeps the 9Router proxy/gateway core and dashboard, but removes every upstream provider except **OpenCode Free** (`oc`).

The gateway exposes one OpenAI-compatible endpoint (`/v1/*`) and routes requests to OpenCode Free with the 9Router translation, streaming, fallback, quota, and dashboard machinery intact.

## What is kept

- The 9Router routing/translation engine (`open-sse/`).
- The Next.js dashboard and compatible APIs (`src/`).
- The CLI launcher (`cli/`).
- OpenCode Free as the only upstream provider.
- OpenCode as the only client/CLI tool integration.
- Dynamic model discovery from `https://opencode.ai/zen/v1/models`; no hardcoded model catalog.

## What is removed

- All other upstream provider definitions, credentials flows, usage handlers, icons, and provider-specific tests/docs.
- OpenCode Go (`ocg`) and OpenCode Zen (`ocz`) provider lanes.
- All non-OpenCode CLI tool integrations and setup guides.

## Quick start

```bash
cp .env.example .env
npm install
PORT=20128 NEXT_PUBLIC_BASE_URL=http://localhost:20128 npm run dev
```

Production:

```bash
npm run build
PORT=20128 HOSTNAME=0.0.0.0 npm run start
```

The dashboard is served at `/dashboard`, and the compatible API at `/v1`.

CLI launcher:

```bash
cd cli
npm install
npm run dev
```

## Dynamic models

The OpenCode Free provider declares:

```js
models: [],
modelsFetcher: { url: "https://opencode.ai/zen/v1/models", type: "opencode-free" },
passthroughModels: true,
```

`modelsFetcher` discovers the live free catalog (`-free` IDs plus `big-pickle`), and `passthroughModels` keeps routing working for newly added model IDs before the catalog is refreshed. Unknown OpenCode IDs are mapped to an endpoint family by the existing OpenCode-family fallback in the routing engine.

## Tests

```bash
npm install
cd tests && npm install
npx vitest run unit/opencode-only.test.js
```

## Upstream

This project is derived from 9Router, © the 9Router contributors, licensed under MIT. See `LICENSE` and the upstream repository for original attribution.
