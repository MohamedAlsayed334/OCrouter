// Smoke test for Session 3 admin REST APIs (npm run test:admin).
// Boots a scratch server against a temp DATA_DIR, a mock OpenCode upstream
// (/zen/v1/models), and a mock HTTP forward proxy for POST /api/proxy-pools/:id/test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN_PASSWORD = "admin-smoke-password";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocrouter-admin-smoke-"));

let mockUpstream = null;
let mockProxy = null;
let serverProc = null;

function listenRandom(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Server did not become healthy in time");
}

function runChecks(baseUrl, proxyPort, mockTargetUrl) {
  let cookie = "";

  async function req(method, urlPath, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (cookie && !("cookie" in extraHeaders)) headers.cookie = cookie;
    let payload;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  return (async () => {
    // 1. All admin routes reject unauthenticated requests with 401
    const protectedEndpoints = [
      ["GET", "/api/endpoint"],
      ["GET", "/api/keys"],
      ["POST", "/api/keys", { name: "x" }],
      ["PATCH", "/api/keys/fake", { name: "y" }],
      ["DELETE", "/api/keys/fake"],
      ["GET", "/api/opencode/connections"],
      ["POST", "/api/opencode/connections", { name: "c" }],
      ["PATCH", "/api/opencode/connections/fake", { name: "d" }],
      ["DELETE", "/api/opencode/connections/fake"],
      ["GET", "/api/opencode/models"],
      ["PATCH", "/api/opencode/models", { id: "big-pickle", enabled: false }],
      ["POST", "/api/models/test", { model: "oc/big-pickle" }],
      ["GET", "/api/proxy-pools"],
      ["POST", "/api/proxy-pools", { name: "p", proxyUrl: "http://127.0.0.1:8080" }],
      ["PATCH", "/api/proxy-pools/fake", { name: "q" }],
      ["DELETE", "/api/proxy-pools/fake"],
      ["POST", "/api/proxy-pools/fake/test"],
      ["GET", "/api/usage/stats"],
      ["GET", "/api/usage/history"],
      ["GET", "/api/usage/logs"],
    ];
    for (const [m, p, b] of protectedEndpoints) {
      const r = await req(m, p, b);
      assert.equal(r.status, 401, `expected 401 unauth for ${m} ${p}, got ${r.status}`);
      assert.equal(typeof r.json?.error, "string", `expected { error } shape for ${m} ${p}`);
    }
    console.log("  ok: all 20 admin routes return 401 when unauthenticated");

    // 2. Login
    const login = await req("POST", "/api/auth/login", { password: ADMIN_PASSWORD });
    assert.equal(login.status, 200, `login failed: ${login.text}`);
    const setCookie = login.headers.get("set-cookie") || "";
    cookie = setCookie.split(";")[0];
    assert.ok(cookie.startsWith("ocrouter_session="), "expected session cookie");
    console.log("  ok: admin login issued session cookie");

    // 3. Excluded routes return 404
    for (const excluded of [
      "/api/usage/stream",
      "/api/proxy-pools/cloudflare-deploy",
      "/api/proxy-pools/deno-deploy",
      "/api/proxy-pools/netlify-deploy",
      "/api/proxy-pools/vercel-deploy",
    ]) {
      const r = await req("GET", excluded);
      assert.equal(r.status, 404, `expected 404 for excluded route ${excluded}, got ${r.status}`);
    }
    console.log("  ok: excluded SSE & deploy routes do not exist (404)");

    // 4. GET /api/endpoint
    const ep = await req("GET", "/api/endpoint");
    assert.equal(ep.status, 200);
    assert.ok(ep.json.baseUrl.endsWith("/v1"));
    assert.ok(Array.isArray(ep.json.baseUrls) && ep.json.baseUrls.length >= 1);
    assert.equal(ep.json.activeApiKeyCount, 0);
    assert.equal(ep.json.routing.provider, "opencode");
    assert.equal(ep.json.routing.usingPublicFallback, true);
    console.log("  ok: GET /api/endpoint returns derived URLs, counts, routing status");

    // 5. API Keys CRUD
    const badKey = await req("POST", "/api/keys", { name: "   " });
    assert.equal(badKey.status, 400);

    const createdKey = await req("POST", "/api/keys", { name: "Smoke Key" });
    assert.equal(createdKey.status, 201, `create key: ${createdKey.text}`);
    assert.ok(createdKey.json.key.startsWith("sk-"), "plaintext key must be returned on create");
    assert.ok(createdKey.json.keyMasked.includes("***"), "keyMasked must be masked");
    const fullKey = createdKey.json.key;
    const keyId = createdKey.json.id;

    const listKeys = await req("GET", "/api/keys");
    assert.equal(listKeys.status, 200);
    assert.equal(listKeys.json.keys.length, 1);
    assert.equal(listKeys.json.keys[0].key, undefined, "GET /api/keys must NOT expose plaintext key");
    assert.equal(listKeys.json.keys[0].name, "Smoke Key");

    const patchKey = await req("PATCH", `/api/keys/${keyId}`, { name: "Renamed Key", isActive: false });
    assert.equal(patchKey.status, 200);
    assert.equal(patchKey.json.name, "Renamed Key");
    assert.equal(patchKey.json.isActive, false);
    assert.equal(patchKey.json.key, undefined);

    const reEnableKey = await req("PATCH", `/api/keys/${keyId}`, { isActive: true });
    assert.equal(reEnableKey.status, 200);
    assert.equal(reEnableKey.json.isActive, true);
    console.log("  ok: API keys CRUD (create returns key once, list/patch mask key)");

    // 6. Proxy Pools CRUD + test
    const pool1 = await req("POST", "/api/proxy-pools", {
      name: "Mock Forward Proxy",
      proxyUrl: `http://alice:supersecret@127.0.0.1:${proxyPort}`,
      noProxy: "internal.local",
    });
    assert.equal(pool1.status, 201, `create pool1: ${pool1.text}`);
    assert.ok(!JSON.stringify(pool1.json).includes("supersecret"), "password must never leak");
    assert.equal(pool1.json.hasAuth, true);
    assert.equal(pool1.json.proxyUrlMasked, `http://alice:***@127.0.0.1:${proxyPort}`);

    const pool2 = await req("POST", "/api/proxy-pools", {
      name: "Parts Pool",
      protocol: "http",
      host: "127.0.0.1",
      port: 1,
      username: "bob",
      password: "hiddenpassword",
    });
    assert.equal(pool2.status, 201, `create pool2: ${pool2.text}`);
    assert.ok(!JSON.stringify(pool2.json).includes("hiddenpassword"), "password must never leak");

    const listPools = await req("GET", "/api/proxy-pools");
    assert.equal(listPools.status, 200);
    assert.equal(listPools.json.pools.length, 2);

    // On-demand proxy test (pass)
    const testPass = await req("POST", `/api/proxy-pools/${pool1.json.id}/test`, {
      targetUrl: mockTargetUrl,
      timeoutMs: 3000,
    });
    assert.equal(testPass.status, 200, `test pass: ${testPass.text}`);
    assert.equal(testPass.json.ok, true, `expected ok=true, got ${testPass.text}`);
    assert.equal(testPass.json.ip, "203.0.113.42");
    assert.equal(testPass.json.status, 200);
    assert.equal(typeof testPass.json.latencyMs, "number");

    // On-demand proxy test (fail against unreachable port 1)
    const testFail = await req("POST", `/api/proxy-pools/${pool2.json.id}/test`, {
      targetUrl: mockTargetUrl,
      timeoutMs: 2000,
    });
    assert.equal(testFail.status, 200);
    assert.equal(testFail.json.ok, false);
    assert.ok(testFail.json.error, "expected error message on failed proxy test");
    console.log("  ok: proxy pools CRUD, credential masking, and on-demand test (pass & fail)");

    // 7. OpenCode Connections CRUD + proxyPoolId set/clear
    const conn = await req("POST", "/api/opencode/connections", {
      name: "OC Primary",
      apiKey: "oc-secret-key-987654321",
      proxyPoolId: pool1.json.id,
    });
    assert.equal(conn.status, 201, `create conn: ${conn.text}`);
    assert.ok(!JSON.stringify(conn.json).includes("oc-secret-key-987654321"), "apiKey must be masked");
    assert.equal(conn.json.hasApiKey, true);
    assert.equal(conn.json.proxyPoolId, pool1.json.id);

    const dupConn = await req("POST", "/api/opencode/connections", {
      name: "OC Primary",
      apiKey: "oc-other-key-123",
    });
    assert.equal(dupConn.status, 409, "duplicate apikey connection name should 409");

    // Updating a pool currently assigned to a connection resets TLS sessions
    const poolPatch = await req("PATCH", `/api/proxy-pools/${pool1.json.id}`, {
      noProxy: "localhost,internal.local",
    });
    assert.equal(poolPatch.status, 200);
    assert.equal(poolPatch.json.usageCount, 1);
    assert.equal(poolPatch.json.tlsSessionsReset, true);

    // Deleting a pool clears references from connections safely & resets TLS sessions
    const poolDel = await req("DELETE", `/api/proxy-pools/${pool1.json.id}`);
    assert.equal(poolDel.status, 200);
    assert.equal(poolDel.json.clearedConnections, 1);
    assert.equal(poolDel.json.tlsSessionsReset, true);

    const connsAfter = await req("GET", "/api/opencode/connections");
    assert.equal(connsAfter.status, 200);
    assert.equal(connsAfter.json.connections[0].proxyPoolId, null, "deleted pool ref should be cleared");

    // Update connection & delete
    const connPatch = await req("PATCH", `/api/opencode/connections/${conn.json.id}`, {
      name: "OC Renamed",
      proxyPoolId: pool2.json.id,
    });
    assert.equal(connPatch.status, 200);
    assert.equal(connPatch.json.name, "OC Renamed");
    assert.equal(connPatch.json.proxyPoolId, pool2.json.id);

    const connClear = await req("PATCH", `/api/opencode/connections/${conn.json.id}`, {
      proxyPoolId: null,
    });
    assert.equal(connClear.status, 200);
    assert.equal(connClear.json.proxyPoolId, null);

    const connDel = await req("DELETE", `/api/opencode/connections/${conn.json.id}`);
    assert.equal(connDel.status, 200);
    assert.equal((await req("DELETE", `/api/opencode/connections/${conn.json.id}`)).status, 404);
    console.log("  ok: OpenCode connections CRUD, secret masking, proxyPoolId set/clear, TLS reset");

    // 8. OpenCode Models toggle affects GET /v1/models immediately
    const models1 = await req("GET", "/api/opencode/models");
    assert.equal(models1.status, 200);
    assert.ok(models1.json.models.some((m) => m.id === "big-pickle" && m.enabled === true));

    const v1Before = await req("GET", "/v1/models", undefined, { authorization: `Bearer ${fullKey}` });
    assert.equal(v1Before.status, 200);
    assert.ok(v1Before.json.data.some((m) => m.id === "oc/big-pickle"));

    const disableRes = await req("PATCH", "/api/opencode/models", { id: "big-pickle", enabled: false });
    assert.equal(disableRes.status, 200);
    assert.ok(disableRes.json.models.some((m) => m.id === "big-pickle" && m.enabled === false));

    const v1Disabled = await req("GET", "/v1/models", undefined, { authorization: `Bearer ${fullKey}` });
    assert.equal(v1Disabled.status, 200);
    assert.ok(!v1Disabled.json.data.some((m) => m.id === "oc/big-pickle"), "disabled model must disappear from /v1/models");

    const disabledChat = await req("POST", "/v1/chat/completions", {
      model: "oc/big-pickle",
      messages: [{ role: "user", content: "hi" }],
    }, { authorization: `Bearer ${fullKey}` });
    assert.equal(disabledChat.status, 404, "disabled model must be rejected with 404 on /v1/chat/completions");

    const disabledTest = await req("POST", "/api/models/test", { model: "oc/big-pickle" });
    assert.equal(disabledTest.status, 200);
    assert.equal(disabledTest.json.ok, false, "disabled model test must fail");
    assert.equal(disabledTest.json.status, 404, "disabled model test must report 404");

    const enableRes = await req("PATCH", "/api/opencode/models", { id: "big-pickle", enabled: true });
    assert.equal(enableRes.status, 200);
    const v1Reenabled = await req("GET", "/v1/models", undefined, { authorization: `Bearer ${fullKey}` });
    assert.equal(v1Reenabled.status, 200);
    assert.ok(v1Reenabled.json.data.some((m) => m.id === "oc/big-pickle"), "re-enabled model must reappear in /v1/models");

    const badTest = await req("POST", "/api/models/test", {});
    assert.equal(badTest.status, 400);

    const enabledTest = await req("POST", "/api/models/test", { model: "oc/big-pickle" });
    assert.equal(enabledTest.status, 200);
    assert.equal(enabledTest.json.ok, true, `expected enabled model test to pass, got ${enabledTest.text}`);
    assert.equal(enabledTest.json.status, 200);
    assert.equal(typeof enabledTest.json.latencyMs, "number");
    console.log("  ok: OpenCode model toggle blocks /v1/models, /v1/chat/completions, and /api/models/test; enabled test passes");

    // Trigger one error usage log too (missing model -> 400)
    const errReq = await req("POST", "/v1/chat/completions", {}, { authorization: `Bearer ${fullKey}` });
    assert.equal(errReq.status, 400);

    // Give async fire-and-forget usage writes a moment to flush.
    await new Promise((r) => setTimeout(r, 150));

    // 9. Usage endpoints
    const stats = await req("GET", "/api/usage/stats?range=24h");
    assert.equal(stats.status, 200);
    assert.ok(stats.json.totalRequests >= 4, `expected >=4 requests, got ${stats.json.totalRequests}`);
    assert.ok(stats.json.successCount >= 3);
    assert.ok(stats.json.errorCount >= 1);
    assert.equal(typeof stats.json.avgLatencyMs, "number");
    assert.ok(Array.isArray(stats.json.byEndpoint));

    const hist7d = await req("GET", "/api/usage/history?range=7d");
    assert.equal(hist7d.status, 200);
    assert.equal(hist7d.json.buckets.length, 7);
    assert.ok(hist7d.json.buckets.some((b) => b.requests > 0));

    const hist24h = await req("GET", "/api/usage/history?range=24h");
    assert.equal(hist24h.status, 200);
    assert.equal(hist24h.json.buckets.length, 24);

    const logsAll = await req("GET", "/api/usage/logs?limit=2&offset=0");
    assert.equal(logsAll.status, 200);
    assert.equal(logsAll.json.logs.length, 2);
    assert.ok(logsAll.json.total >= 4);
    assert.equal(logsAll.json.limit, 2);
    assert.equal(logsAll.json.offset, 0);

    const logsErr = await req("GET", "/api/usage/logs?status=error");
    assert.equal(logsErr.status, 200);
    assert.ok(logsErr.json.logs.length >= 1);
    assert.ok(logsErr.json.logs.every((l) => l.status === "error"));

    // Verify lastUsedAt is now populated on GET /api/keys
    const keysAfter = await req("GET", "/api/keys");
    assert.ok(keysAfter.json.keys[0].lastUsedAt, "expected lastUsedAt to be populated after /v1 calls");
    console.log("  ok: usage stats, history (7d/24h), paginated/filtered logs, key lastUsedAt");

    // 10. Delete remaining key and verify 404 on repeat delete
    const delKey = await req("DELETE", `/api/keys/${keyId}`);
    assert.equal(delKey.status, 200);
    assert.equal((await req("DELETE", `/api/keys/${keyId}`)).status, 404);
    console.log("  ok: DELETE /api/keys/:id removes key and returns 404 on repeat");
  })();
}

async function main() {
  // Mock OpenCode upstream returning a small catalog
  mockUpstream = http.createServer((req, res) => {
    if (req.url?.startsWith("/zen/v1/models")) {
      const body = JSON.stringify({
        data: [
          { id: "big-pickle" },
          { id: "muse-spark-1.2-contributor-free" },
          { id: "deepseek-v4-flash-free" },
        ],
      });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      return res.end(body);
    }
    if (req.url === "/inference/v1/chat/completions") {
      const chunk = (delta, finish = null, usage = undefined, id = "chatcmpl-test") => ({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model: "big-pickle",
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      });
      const sse =
        `data: ${JSON.stringify(chunk({ role: "assistant", content: "" }))}\n\n` +
        `data: ${JSON.stringify(chunk({ content: "pong" }))}\n\n` +
        `data: ${JSON.stringify(chunk({}, "stop", { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }))}\n\n` +
        `data: [DONE]\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(sse);
    }
    if (req.url?.startsWith("/ip")) {
      const body = JSON.stringify({ ip: "203.0.113.42" });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      return res.end(body);
    }
    res.writeHead(404);
    res.end("not found");
  });
  const upstreamPort = await listenRandom(mockUpstream);
  const upstreamBase = `http://127.0.0.1:${upstreamPort}`;

  // Mock HTTP forward proxy (supports both absolute-URI GET and HTTP CONNECT tunneling)
  mockProxy = http.createServer((req, res) => {
    const target = req.url;
    const u = new URL(target);
    const proxyReq = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: { host: u.host } },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on("error", (err) => {
      res.writeHead(502);
      res.end(err.message);
    });
    proxyReq.end();
  });
  mockProxy.on("connect", (req, clientSocket, head) => {
    const [hostname, portStr] = req.url.split(":");
    const serverSocket = net.connect(Number(portStr) || 80, hostname, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) serverSocket.write(head);
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
    });
    serverSocket.on("error", () => clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    clientSocket.on("error", () => serverSocket.destroy());
  });
  const proxyPort = await listenRandom(mockProxy);

  // Pick a free port for the slim server by binding briefly
  const probe = http.createServer();
  const serverPort = await listenRandom(probe);
  await new Promise((r) => probe.close(r));

  serverProc = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(serverPort),
      HOST: "127.0.0.1",
      DATA_DIR: tmpDir,
      ADMIN_PASSWORD,
      SESSION_SECRET: "smoke-admin-secret",
      OPENCODE_BASE_URL: upstreamBase,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  serverProc.stderr.on("data", (d) => { stderr += d.toString(); });

  const baseUrl = `http://127.0.0.1:${serverPort}`;
  try {
    await waitForHealth(baseUrl);
    console.log(`[smoke-admin] server up on ${baseUrl}`);
    await runChecks(baseUrl, proxyPort, `${upstreamBase}/ip`);
    console.log("[smoke-admin] ALL PASSED");
  } catch (err) {
    console.error("[smoke-admin] FAILED:", err);
    if (stderr) console.error("[smoke-admin] server stderr:\n", stderr);
    process.exitCode = 1;
  } finally {
    if (serverProc && serverProc.exitCode === null) {
      serverProc.kill("SIGTERM");
      await new Promise((r) => serverProc.once("exit", r));
    }
    mockProxy?.close();
    mockUpstream?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
