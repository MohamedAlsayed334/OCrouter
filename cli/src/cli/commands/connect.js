/**
 * `ocrouter connect <server-url>` — point OpenCode at a remote OCrouter server.
 * Nothing runs locally: log in with the dashboard password, reuse/create an API
 * key for this machine, then write ~/.config/opencode/opencode.json.
 *
 * The password and API key are never printed (key is masked).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { TOOLS } = require("./connectTools");

const HELP = `
Usage: ocrouter connect <server-url> [options]

Configure OpenCode on THIS machine to use a remote OCrouter server.
No local server is started. Run without installing:

  npx ocrouter connect http://<server-host>:20128

Options:
  --password <pw>        Dashboard password (or env NINE_ROUTER_PASSWORD;
                         prompted if omitted — preferred, keeps it out of shell history)
  --save                 After a successful login, save the password for this server
                         to ~/.9router/connect.env (plain text, mode 600) so later
                         runs skip the prompt. Delete that file to forget it.
  --key-name <name>      API key name to reuse/create (default: cli-<hostname>)
  --api-key <key>        Use this API key, skip login + key lookup. Requires --model.
  --model <model>        Model for OpenCode (default: the server's OpenCode model)
  --reset                Remove OCrouter settings from OpenCode and exit
  -h, --help             Show this help

Models come from the server's own OpenCode CLI-tools config (set on its dashboard).
Nothing is hardcoded: a model must be configured on the server or passed with
--model. Flags override:

  npx ocrouter connect http://<server-host>:20128 --model oc/big-pickle
`;

function parseArgs(argv) {
  const opts = {
    password: process.env.NINE_ROUTER_PASSWORD || null,
    keyName: `cli-${os.hostname()}`.slice(0, 64),
    apiKey: null,
    model: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    if (a === "--password") opts.password = next();
    else if (a === "--key-name") opts.keyName = next();
    else if (a === "--api-key") opts.apiKey = next();
    else if (a === "--model") opts.model = next();
    else if (a === "--save") opts.save = true;
    else if (a === "--reset") opts.reset = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (!a.startsWith("-") && !opts.url) opts.url = a;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function normalizeServerUrl(input) {
  let raw = String(input || "").trim();
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  const u = new URL(raw);
  // Accept pasted dashboard/API URLs: keep only origin.
  return u.origin;
}

function maskKey(key) {
  if (!key || key.length < 12) return "****";
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

// Saved login (`--save`): dotenv file in the CLI data dir, bound to one server so a
// password is never sent to a different host.
function savedEnvPath() {
  if (process.env.DATA_DIR) return path.join(process.env.DATA_DIR, "connect.env");
  const base = process.platform === "win32"
    ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "9router")
    : path.join(os.homedir(), ".9router");
  return path.join(base, "connect.env");
}

function loadSavedPassword(server) {
  let text;
  try { text = fs.readFileSync(savedEnvPath(), "utf8"); } catch { return null; }
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line);
    if (!m) continue;
    // Values are written JSON-quoted; accept a hand-edited bare value too
    // rather than crashing the whole command on JSON.parse.
    try { env[m[1]] = JSON.parse(m[2]); } catch { env[m[1]] = m[2]; }
  }
  return env.NINE_ROUTER_SERVER === server && env.NINE_ROUTER_PASSWORD ? env.NINE_ROUTER_PASSWORD : null;
}

function savePassword(server, password) {
  const file = savedEnvPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = `NINE_ROUTER_SERVER=${JSON.stringify(server)}\nNINE_ROUTER_PASSWORD=${JSON.stringify(password)}\n`;
  fs.writeFileSync(file, body, { mode: 0o600 });
  fs.chmodSync(file, 0o600); // mode only applies on create; tighten a pre-existing file too
  return file;
}

// Enquirer rejects with an empty value on Ctrl+C / Esc.
class Cancelled extends Error {}
const prompt = (p) => p.run().catch((err) => { throw err || new Cancelled("Cancelled"); });

async function promptPassword() {
  if (!process.stdin.isTTY) throw new Error("Password required: pass --password or set NINE_ROUTER_PASSWORD");
  const { Password } = require("enquirer");
  return prompt(new Password({ message: "OCrouter dashboard password" }));
}

async function request(url, { method = "GET", body, cookie, apiKey } = {}) {
  const headers = { Accept: "application/json" };
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  let res;
  try {
    res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
  } catch (err) {
    throw new Error(`Cannot reach ${new URL(url).origin}: ${err.cause?.code || err.message}`);
  }
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  // Server-controlled strings get printed later — strip control chars (terminal escape injection).
  if (typeof data?.error === "string") data.error = data.error.replace(/[\x00-\x1f\x7f]/g, "");
  return { status: res.status, headers: res.headers, data };
}

function extractAuthCookie(headers) {
  const list = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie") || ""];
  for (const c of list) {
    const m = /(?:^|,\s*)auth_token=([^;]+)/.exec(c);
    if (m) return `auth_token=${m[1]}`;
  }
  return null;
}

async function login(server, password) {
  const res = await request(`${server}/api/auth/login`, { method: "POST", body: { password } });
  if (res.status === 200 && res.data?.success) {
    const cookie = extractAuthCookie(res.headers);
    if (!cookie) throw new Error("Login succeeded but server returned no session cookie");
    return cookie;
  }
  throw new Error(`Login failed (${res.status}): ${res.data?.error || "unknown error"}`);
}

async function getOrCreateApiKey(server, cookie, keyName) {
  const list = await request(`${server}/api/keys`, { cookie });
  if (list.status === 401) throw new Error("Unauthorized listing API keys — wrong password or session rejected");
  if (list.status !== 200) throw new Error(`Failed to list API keys (${list.status}): ${list.data?.error || ""}`);
  const keys = (list.data?.keys || []).filter((k) => k.isActive !== false);
  const existing = keys.find((k) => k.name === keyName);
  if (existing) return { key: existing.key, created: false };

  const created = await request(`${server}/api/keys`, { method: "POST", cookie, body: { name: keyName } });
  if (created.status !== 201 || !created.data?.key) {
    throw new Error(`Failed to create API key (${created.status}): ${created.data?.error || ""}`);
  }
  return { key: created.data.key, created: true };
}

/**
 * Read the model selected in the server's own OpenCode CLI-tools config.
 * Only the model id is taken — never the server's baseUrl or apiKey, which
 * belong to that host and must not be copied to this machine.
 */
async function fetchServerModel(server, cookie) {
  if (!cookie) return null;
  try {
    const res = await request(`${server}/api/cli-tools/opencode-settings`, { cookie });
    if (res.status !== 200) return null;
    const [tool] = TOOLS;
    return tool.serverModel(res.data);
  } catch {
    return null; // unreachable/unreadable — caller must pass --model
  }
}

async function listModels(server, apiKey) {
  const res = await request(`${server}/v1/models`, { apiKey });
  if (res.status === 401) throw new Error("API key rejected by server (/v1/models returned 401)");
  if (res.status !== 200) return null;
  return new Set((res.data?.data || []).map((m) => m.id));
}

async function run(argv) {
  try {
    return await runConnect(argv);
  } catch (err) {
    if (err instanceof Cancelled) {
      console.log("Cancelled.");
      return 130;
    }
    throw err;
  }
}

async function runConnect(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (!opts.reset && !opts.url) {
    console.log(HELP);
    return 1;
  }

  const [tool] = TOOLS;

  if (opts.reset) {
    try {
      const files = await tool.reset();
      console.log(files.length ? `✅ ${tool.name}: removed OCrouter settings (${files.join(", ")})` : `• ${tool.name}: nothing to reset`);
      return 0;
    } catch (err) {
      console.log(`❌ ${tool.name}: ${err.message}`);
      return 1;
    }
  }

  const server = normalizeServerUrl(opts.url);
  const isRemoteHttp = server.startsWith("http://") && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(server);
  if (isRemoteHttp) {
    console.log("\x1b[33m⚠ Plain HTTP: password and API key travel unencrypted. Use only on a trusted LAN/VPN.\x1b[0m");
  }

  let apiKey = opts.apiKey;
  let cookie = null;
  if (apiKey) {
    console.log("• Using provided API key");
  } else {
    const saved = opts.password ? null : loadSavedPassword(server);
    if (saved) console.log(`• Using saved password (${savedEnvPath()})`);
    const password = opts.password ?? saved ?? (await promptPassword());
    console.log(`• Logging in to ${server}`);
    try {
      cookie = await login(server, password);
    } catch (err) {
      if (saved) err.message += ` — saved password may be stale; delete ${savedEnvPath()} or pass --password`;
      throw err;
    }
    if (opts.save && password !== saved) {
      console.log(`• Saved password to ${savePassword(server, password)} (plain text, mode 600)`);
    }
    const result = await getOrCreateApiKey(server, cookie, opts.keyName);
    apiKey = result.key;
    console.log(`• ${result.created ? "Created" : "Reusing"} API key "${opts.keyName}" (${maskKey(apiKey)})`);
  }

  // Models always come from the server's own cli-tools config; --model overrides.
  const model = opts.model || await fetchServerModel(server, cookie);
  if (!model) {
    console.log("⏭  OpenCode: no model configured on the server — pass --model <model>");
    return 1;
  }

  const available = await listModels(server, apiKey);
  if (available && !available.has(model)) {
    console.log(`\x1b[33m⚠ model: "${model}" not listed by server — override with --model <model>\x1b[0m`);
  }

  try {
    const files = await tool.apply({ baseUrl: server, apiKey, model });
    console.log(`✅ ${tool.name} → ${files.join(", ")}`);
  } catch (err) {
    console.log(`❌ ${tool.name}: ${err.message}`);
    return 1;
  }

  console.log(`   Base URL: ${server}/v1`);
  console.log(`   Model:    ${model}`);
  console.log(`   Restart OpenCode to apply. Undo: npx ocrouter connect --reset`);
  return 0;
}

module.exports = { run, __test__: { parseArgs, normalizeServerUrl, extractAuthCookie, maskKey, Cancelled, loadSavedPassword, savedEnvPath } };
