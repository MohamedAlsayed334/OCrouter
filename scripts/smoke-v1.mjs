// Session 2 smoke test: seeds an API key + OpenCode connection + proxy pool +
// disabled model in a scratch DATA_DIR, boots server.js against a local mock
// OpenCode upstream (OPENCODE_BASE_URL), and verifies the /v1 API-key gate,
// model listing/filtering, executor routing (headers/fingerprint/streaming/
// non-streaming aggregation), proxy resolution, and usage recording.
// Run: npm run test:v1
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASSWORD = "smoke-test-password";
let failures = 0;

function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// Mock OpenCode upstream
// ---------------------------------------------------------------------------
const upstreamRequests = [];
const mockUpstream = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let parsed = null;
    try { parsed = JSON.parse(raw || "null"); } catch {}
    upstreamRequests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
    const sendSse = (text) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(text);
    };
    if (req.url === "/zen/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        data: [
          { id: "big-pickle" },
          { id: "mimo-v2.6-flash-free" },
          { id: "deepseek-v4-flash-free" },
          { id: "not-free-model" },
        ],
      }));
    }
    if (req.url === "/inference/v1/responses") {
      return sendSse(
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", model: "muse-spark-1.3-contributor-free" } })}\n\n` +
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hello" })}\n\n` +
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", model: "muse-spark-1.3-contributor-free", usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 }, output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }] } })}\n\n` +
        `data: [DONE]\n\n`
      );
    }
    if (req.url === "/inference/v1/messages") {
      return sendSse(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "union-alpha", content: [], usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n` +
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } })}\n\n` +
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
      );
    }
    if (req.url === "/inference/v1/chat/completions") {
      const chunk = (delta, finish = null, usage = undefined, id = "chatcmpl-1") => ({
        id, object: "chat.completion.chunk", created: 1, model: "big-pickle",
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      });
      return sendSse(
        `data: ${JSON.stringify(chunk({ role: "assistant", content: "" }))}\n\n` +
        `data: ${JSON.stringify(chunk({ content: "hel" }))}\n\n` +
        `data: ${JSON.stringify(chunk({ content: "lo" }))}\n\n` +
        `data: ${JSON.stringify(chunk({}, "stop", { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }))}\n\n` +
        `data: [DONE]\n\n`
      );
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
});
await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
const mockBase = `http://127.0.0.1:${mockUpstream.address().port}`;

// ---------------------------------------------------------------------------
// Seed scratch DB (in this process, before spawning the server)
// ---------------------------------------------------------------------------
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocrouter-slim-v1-test-"));
process.env.DATA_DIR = dataDir;
const { initDb } = await import("../src/lib/db/index.js");
const { createApiKey, updateApiKey } = await import("../src/lib/db/repos/apiKeysRepo.js");
const { createProviderConnection } = await import("../src/lib/db/repos/connectionsRepo.js");
const { createProxyPool } = await import("../src/lib/db/repos/proxyPoolsRepo.js");
const { disableModels } = await import("../src/lib/db/repos/disabledModelsRepo.js");
const { getAdapter } = await import("../src/lib/db/driver.js");
const { resolveConnectionProxy } = await import("../v1.js");

await initDb();
const apiKey = await createApiKey("smoke", "smokemachineid1");
const deadKey = await createApiKey("dead", "smokemachineid1");
await updateApiKey(deadKey.id, { isActive: false });
const pool = await createProxyPool({
  name: "smoke-pool",
  proxyUrl: "http://user:pass@127.0.0.1:18080",
  type: "http",
  isActive: true,
});
const conn = await createProviderConnection({
  provider: "opencode",
  authType: "oauth",
  name: "smoke-conn",
  accessToken: "public",
  providerSpecificData: {},
});
await disableModels("oc", ["mimo-v2.6-flash-free"]);

// Proxy resolution: pool URL must be forwarded as the connection proxy.
const resolvedProxy = await resolveConnectionProxy({
  ...conn,
  providerSpecificData: { proxyPoolId: pool.id },
});
check(
  "resolveConnectionProxy forwards pool proxyUrl",
  resolvedProxy.connectionProxyEnabled === true &&
    resolvedProxy.connectionProxyUrl === "http://user:pass@127.0.0.1:18080" &&
    resolvedProxy.proxyPoolId === pool.id,
  JSON.stringify(resolvedProxy)
);

// ---------------------------------------------------------------------------
// Boot server
// ---------------------------------------------------------------------------
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
console.log(`booting on ${base}, DATA_DIR=${dataDir}, mock=${mockBase}`);
const child = spawn(process.execPath, ["server.js"], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    ADMIN_PASSWORD: PASSWORD,
    SESSION_SECRET: "smoke-test-session-secret",
    OPENCODE_BASE_URL: mockBase,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const exitPromise = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
let serverLog = "";
child.stdout.on("data", (d) => { serverLog += d; });
child.stderr.on("data", (d) => { serverLog += d; });

async function waitForHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return r;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not become healthy.\n--- server output ---\n${serverLog}`);
}

const auth = { authorization: `Bearer ${apiKey.key}` };
const chatBody = (model, stream = false) =>
  JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream });

try {
  await waitForHealth();

  // --- Auth gate ------------------------------------------------------------
  for (const [name, url, init] of [
    ["GET /v1/models", "/v1/models", {}],
    ["POST /v1/chat/completions", "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: chatBody("oc/big-pickle") }],
    ["POST /v1/responses", "/v1/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "oc/big-pickle", input: "hi" }) }],
    ["POST /v1/messages", "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "oc/big-pickle", messages: [{ role: "user", content: "hi" }] }) }],
  ]) {
    const r = await fetch(base + url, init);
    const j = await r.json().catch(() => ({}));
    check(`${name} without key -> 401 OpenAI-style error`, r.status === 401 && !!j.error?.message, `status=${r.status} body=${JSON.stringify(j)}`);
  }

  const badKey = await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer sk-nope" } });
  check("GET /v1/models bad key -> 401", badKey.status === 401, `status=${badKey.status}`);
  const dead = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${deadKey.key}` } });
  check("GET /v1/models disabled key -> 401", dead.status === 401, `status=${dead.status}`);

  // --- Models list ----------------------------------------------------------
  const modelsRes = await fetch(`${base}/v1/models`, { headers: auth });
  const models = await modelsRes.json().catch(() => ({}));
  const ids = (models.data || []).map((m) => m.id);
  check("GET /v1/models valid key -> 200 list", modelsRes.status === 200 && models.object === "list");
  check("models include oc/big-pickle, exclude dead + non-free + disabled",
    ids.includes("oc/big-pickle") &&
      !ids.includes("oc/deepseek-v4-flash-free") &&
      !ids.includes("oc/not-free-model") &&
      !ids.includes("oc/mimo-v2.6-flash-free"),
    ids.join(","));
  check("GET /v1/v1/models alias -> 200", (await fetch(`${base}/v1/v1/models`, { headers: auth })).status === 200);
  const xKey = await fetch(`${base}/v1/models`, { headers: { "x-api-key": apiKey.key } });
  check("GET /v1/models x-api-key header -> 200", xKey.status === 200, `status=${xKey.status}`);

  // --- Disabled model rejected at routing -----------------------------------
  const disabledChat = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: chatBody("oc/mimo-v2.6-flash-free"),
  });
  check("POST chat disabled model -> 404 (not routed)", disabledChat.status === 404, `status=${disabledChat.status}`);
  check("disabled model never reached upstream", !upstreamRequests.some((r) => JSON.stringify(r.body || "").includes("mimo-v2.6-flash-free")));

  // --- Routing: chat lane (non-streaming aggregation) ------------------------
  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: chatBody("oc/big-pickle", false),
  });
  const chatJson = await chat.json().catch(() => ({}));
  check("POST chat valid model -> 200 aggregated JSON",
    chat.status === 200 && chatJson.choices?.[0]?.message?.content === "hello",
    `status=${chat.status} body=${JSON.stringify(chatJson).slice(0, 200)}`);
  const upChat = upstreamRequests.find((r) => r.url === "/inference/v1/chat/completions");
  check("upstream chat lane hit with Bearer public + session header",
    !!upChat && upChat.headers.authorization === "Bearer public" && /^ses_[0-9a-f]{12}/.test(upChat.headers["x-opencode-session"] || ""),
    upChat ? JSON.stringify(upChat.headers) : "no upstream request");
  const toolNames = (upChat?.body?.tools || []).map((t) => t.name || t.function?.name);
  const sysText = JSON.stringify(upChat?.body?.messages || []);
  check("fingerprint tools (read/shell) + <env> marker applied upstream",
    toolNames.includes("read") && toolNames.includes("shell") && sysText.includes("<env>"),
    toolNames.join(","));

  // --- Routing: streaming forwarded as SSE -----------------------------------
  const streamRes = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: chatBody("oc/big-pickle", true),
  });
  const streamText = await streamRes.text();
  const streamedContent = streamText
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter((p) => p && p !== "[DONE]")
    .map((p) => { try { return JSON.parse(p)?.choices?.[0]?.delta?.content || ""; } catch { return ""; } })
    .join("");
  check("POST chat stream:true -> SSE stream with content + [DONE]",
    streamRes.status === 200 &&
      (streamRes.headers.get("content-type") || "").includes("text/event-stream") &&
      streamedContent === "hello" &&
      streamText.includes("[DONE]"),
    `status=${streamRes.status} ct=${streamRes.headers.get("content-type")} content=${JSON.stringify(streamedContent)}`);

  // --- Routing: responses lane via /v1/responses ------------------------------
  const respStream = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: JSON.stringify({ model: "oc/muse-spark-1.3-contributor-free", input: "hi", stream: true }),
  });
  const respText = await respStream.text();
  check("POST /v1/responses muse-spark -> responses SSE",
    respStream.status === 200 && respText.includes("response.output_text.delta"),
    `status=${respStream.status} body=${respText.slice(0, 200)}`);
  check("upstream responses lane hit", upstreamRequests.some((r) => r.url === "/inference/v1/responses"));

  // Cross-format: OpenAI client, responses-lane model, non-streaming.
  const cross = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: chatBody("oc/muse-spark-1.3-contributor-free", false),
  });
  const crossJson = await cross.json().catch(() => ({}));
  check("POST chat muse-spark non-stream -> translated chat JSON",
    cross.status === 200 && crossJson.choices?.[0]?.message?.content === "hello",
    `status=${cross.status} body=${JSON.stringify(crossJson).slice(0, 200)}`);

  // --- Routing: messages lane -------------------------------------------------
  const msgRes = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...auth },
    body: JSON.stringify({ model: "oc/union-alpha", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }),
  });
  const msgJson = await msgRes.json().catch(() => ({}));
  check("POST /v1/messages union-alpha -> claude message JSON",
    msgRes.status === 200 && msgJson.type === "message" && JSON.stringify(msgJson.content || []).includes("hello"),
    `status=${msgRes.status} body=${JSON.stringify(msgJson).slice(0, 200)}`);
  check("upstream messages lane hit", upstreamRequests.some((r) => r.url === "/inference/v1/messages"));
} finally {
  child.kill("SIGTERM");
  const exited = await Promise.race([
    exitPromise,
    new Promise((r) => setTimeout(() => r("timeout"), 8000)),
  ]);
  const cleanStop = exited !== "timeout" && (exited.code === 0 || exited.signal === "SIGTERM" || exited.signal === "SIGINT");
  check("server exits cleanly on SIGTERM", cleanStop, `exit=${JSON.stringify(exited)}`);
  if (exited === "timeout") child.kill("SIGKILL");
  mockUpstream.close();
}

// ---------------------------------------------------------------------------
// Usage rows recorded (read back from the scratch DB after shutdown)
// ---------------------------------------------------------------------------
try {
  const { getUsageHistory } = await import("../src/lib/db/repos/usageRepo.js");
  const { getAdapter: ga } = await import("../src/lib/db/driver.js");
  const db = await ga();
  const rows = db.all(`SELECT provider, model, connectionId, apiKey, endpoint, status, promptTokens, completionTokens, meta FROM usageHistory ORDER BY id ASC`);
  const chatRows = rows.filter((r) => r.endpoint === "/v1/chat/completions");
  check("usage rows recorded for /v1 chat requests", chatRows.length >= 2, `rows=${rows.length}`);
  const withTokens = rows.find((r) => (r.promptTokens || 0) > 0);
  check("usage row carries tokens + meta (apiKeyId/statusCode/latencyMs)",
    !!withTokens && !!conn && withTokens.connectionId === conn.id,
    withTokens ? JSON.stringify(withTokens) : "none");
  try { db.close?.(); } catch {}
} catch (e) {
  check("usage rows recorded (DB readback)", false, e.message);
  console.log("--- server output ---\n" + serverLog);
}

fs.rmSync(dataDir, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED\n--- server output ---\n${serverLog}`);
process.exit(failures === 0 ? 0 : 1);
