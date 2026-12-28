# Contributing to OCRouter

Thanks for helping improve OCRouter. This is a small, deliberately lean
OpenCode-only routing gateway — contributions that keep it simple, secure, and
well-tested are especially welcome.

## Getting started

Requires **Node.js >= 20.18.1** (22+ recommended for automatic `.env` loading).

```bash
git clone https://github.com/MohamedAlsayed334/OCrouter.git
cd OCrouter
git switch main
npm install
cp .env.example .env      # set ADMIN_PASSWORD and SESSION_SECRET
npm start                 # http://localhost:20128
```

On Node 20, load the env file explicitly: `node --env-file=.env server.js`.

There is no build step, bundler, or framework: `server.js` boots `app.js`
(`node:http`), and `public/` is served directly as browser ES modules.

## Verification

Run the full smoke suite before opening a pull request:

```bash
npm run smoke
```

| Command | Covers |
|---|---|
| `npm test` | `/health`, DB driver, login/session cookies, static serving, traversal protection, SIGTERM shutdown |
| `npm run test:v1` | API-key gate, `/v1/models`, chat/responses/messages routing, streaming & non-streaming, usage persistence |
| `npm run test:admin` | Admin authentication, key/connection/proxy-pool CRUD, model toggles, usage endpoints |

The suites boot scratch servers with temporary `DATA_DIR`s and a local mock
upstream, so they do not need credentials or network access. When adding a
feature or fixing a bug, add or update a check in the relevant smoke script.

## Project invariants

- **OpenCode only.** `open-sse/providers/registry/index.js` exports only the
  `opencode` provider. Do not add other upstream provider registries, OAuth
  flows, or MITM/proxy-interception code.
- **Keep dependencies minimal.** Only `sql.js` and `undici` are required at
  runtime, with `better-sqlite3` optional. Avoid adding a web framework,
  bundler, or ORM.
- **Security first.** Never commit `.env`, API keys, session secrets, or
  database files. Do not weaken password/session checks or trust forwarded
  headers for authentication. Change the default `ADMIN_PASSWORD` in any
  non-local deployment.
- **Conventional Commits** for commit messages, e.g.
  `fix(v1): handle empty upstream stream`, `docs: clarify SESSION_SECRET`.
  See the full rules in [AGENTS.md](AGENTS.md#git-commits); agents must never
  add co-author trailers to their commits.

## Pull requests

1. Branch from `main` using a descriptive name (`fix/...`, `feat/...`, `docs/...`).
2. Keep changes focused and update documentation when behavior changes.
3. Run `npm run smoke` and include the result in the PR description.
4. Describe the motivation, the change, and how you verified it.

## Reporting bugs and security issues

For bugs, open an issue with your Node version, OS, relevant config (with
secrets redacted), and steps to reproduce. For security vulnerabilities, please
contact the maintainer privately rather than opening a public issue.

## License

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
