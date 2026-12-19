# OCrouter CLI

Launcher and companion CLI for the OpenCode-only OCrouter gateway. It starts the local dashboard/server and can also point OpenCode at a remote OCrouter server.

## Quick start

```bash
npm install -g ocrouter
ocrouter
```

Or run directly:

```bash
npx ocrouter
```

The dashboard opens at `http://localhost:20128/dashboard`; the OpenAI-compatible API is at `/v1`.

### Options

```bash
ocrouter                    # Start with default settings
ocrouter --port 8080        # Custom port
ocrouter --no-browser       # Don't open browser
ocrouter --skip-update      # Skip auto-update check
ocrouter --help             # Show all options
```

OpenCode Free needs no signup or provider credentials. The gateway discovers its models live from OpenCode.

## Connect OpenCode to a remote server

```bash
npx ocrouter connect http://<server-host>:20128
```

The command logs in with the dashboard password, reuses or creates an API key named `cli-<hostname>`, and writes `~/.config/opencode/opencode.json`. The original file is backed up once as `opencode.json.bak-ocrouter`.

```bash
npx ocrouter connect http://<server-host>:20128 --model oc/model-id
npx ocrouter connect --reset
```

The model comes from the server's OpenCode CLI-tools config; `--model` overrides it. With `--api-key` (no dashboard login), `--model` is required. A model ID not listed by the server is still written, with a warning.

### Saved password

`--save` stores the dashboard password in `~/.9router/connect.env` (plain text, mode 600), bound to that server. Delete the file to forget it.

### Show current config

```bash
npx ocrouter show
npx ocrouter show --json
```

This is read-only and offline. It prints the base URL, masked API key, and models currently written to OpenCode's local config.

> ⚠️ Over plain `http://`, the password and API key travel unencrypted. Use a trusted LAN/VPN or put HTTPS in front.

## Data location

- **macOS/Linux**: `~/.9router/db/data.sqlite`
- **Windows**: `%APPDATA%/9router/db/data.sqlite`
- **Docker**: `/app/data/db/data.sqlite` (mount `$HOME/.9router` to persist)

## Development

```bash
npm install
npm run dev
npm run pack:cli
```

## License

MIT License — see [LICENSE](LICENSE).
