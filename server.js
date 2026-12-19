// OCRouter — standalone HTTP server.
// Built directly on node:http: no framework, no file watchers, no background
// timers/tickers. Routes are registered in a table below; /v1 routing and the
// admin REST APIs land in Sessions 2-3.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuth } from "./auth.js";
import { getAdapter } from "./src/lib/db/driver.js";
import { initDb } from "./src/lib/db/index.js";
import { flushRequestDetails } from "./src/lib/db/repos/requestDetailsRepo.js";
import { handleV1Models, handleV1Chat } from "./v1.js";
import { createAdminHandlers } from "./admin.js";
import { FORMATS } from "./open-sse/translator/formats.js";

// Optional .env support without a dependency (Node >= 22). Silently skipped if absent.
try {
  if (typeof process.loadEnvFile === "function") process.loadEnvFile();
} catch {}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const PORT = parseInt(process.env.PORT || "20128", 10);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_BODY_MB = Number(process.env.MAX_BODY_MB || "128");
const MAX_BODY_BYTES = Math.max(1, Math.floor(MAX_BODY_MB * 1024 * 1024));
const startedAt = Date.now();

const auth = createAuth();

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

// ---------------------------------------------------------------------------
// Router: exact paths + :param segments, e.g. register("GET", "/api/x/:id", h)
// ---------------------------------------------------------------------------
const routes = [];

function register(method, pattern, handler, opts = {}) {
  routes.push({
    method: method.toUpperCase(),
    pattern,
    segments: pattern.split("/").filter(Boolean),
    handler,
    admin: opts.admin === true,
  });
}

function matchRoute(method, pathname) {
  const segs = pathname.split("/").filter(Boolean);
  for (const r of routes) {
    if (r.method !== method || r.segments.length !== segs.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      const seg = r.segments[i];
      if (seg.startsWith(":")) {
        try { params[seg.slice(1)] = decodeURIComponent(segs[i]); }
        catch { params[seg.slice(1)] = segs[i]; }
      } else if (seg !== segs[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { tooBig = true; chunks.length = 0; return; }
      if (!tooBig) chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooBig) {
        const err = new Error(`Request body exceeds ${MAX_BODY_MB}MB limit`);
        err.status = 413;
        return reject(err);
      }
      resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

async function parseJsonBody(req) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return {};
  const type = req.headers["content-type"] || "";
  const hasBody = Number(req.headers["content-length"] || 0) > 0 || req.headers["transfer-encoding"] === "chunked";
  if (!hasBody) return {};
  const buf = await readBody(req);
  if (buf.length === 0) return {};
  if (!type.includes("application/json")) return {};
  try {
    return JSON.parse(buf.toString("utf-8"));
  } catch {
    const err = new Error("Invalid JSON body");
    err.status = 400;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Static files (safe resolution: no path traversal outside public/)
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function serveStatic(req, res, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); }
  catch { sendError(res, 400, "bad request"); return true; }

  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const resolved = path.resolve(PUBLIC_DIR, rel);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    sendError(res, 403, "forbidden");
    return true;
  }

  let file = resolved;
  try {
    const stat = fs.statSync(file);
    if (stat.isDirectory()) file = path.join(file, "index.html");
  } catch {
    if (pathname.startsWith("/api/")) sendError(res, 404, "not found");
    else sendError(res, 404, "not found");
    return true;
  }

  let data;
  try { data = fs.readFileSync(file); }
  catch { sendError(res, 404, "not found"); return true; }

  const type = MIME_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, { "content-type": type, "content-length": data.length });
  if (req.method === "HEAD") res.end();
  else res.end(data);
  return true;
}

// ---------------------------------------------------------------------------
// Routes (Session 1 contract)
// ---------------------------------------------------------------------------
register("GET", "/health", async (req, res) => {
  try {
    const db = await getAdapter();
    db.get("SELECT 1 AS ok");
    sendJson(res, 200, {
      status: "ok",
      db: true,
      uptime: Math.round((Date.now() - startedAt) / 1000),
      driver: db.driver,
    });
  } catch (e) {
    sendJson(res, 503, { status: "error", db: false, error: e.message });
  }
});

register("POST", "/api/auth/login", async (req, res, ctx) => {
  if (!(await auth.passwordConfigured())) {
    return sendJson(res, 503, { error: "Admin password is not configured. Set ADMIN_PASSWORD and restart." });
  }
  const password = ctx.body?.password;
  if (typeof password !== "string" || !(await auth.verifyLogin(password))) {
    return sendJson(res, 401, { error: "Invalid password" });
  }
  auth.issueSession(res);
  sendJson(res, 200, { authenticated: true });
});

register("POST", "/api/auth/logout", async (req, res) => {
  auth.clearSession(res);
  sendJson(res, 200, { authenticated: false });
});

register("GET", "/api/auth/me", async (req, res) => {
  sendJson(res, 200, { authenticated: auth.isAuthenticated(req) });
});

// Protected smoke route proving requireAdmin.
register("GET", "/api/admin/ping", async (req, res) => {
  sendJson(res, 200, { ok: true });
}, { admin: true });

// Admin REST APIs (Session 3) — all protected by requireAdmin.
const admin = createAdminHandlers({ host: HOST, port: PORT });

register("GET", "/api/endpoint", admin.handleGetEndpoint, { admin: true });
register("GET", "/api/keys", admin.handleListKeys, { admin: true });
register("GET", "/api/keys/:id/reveal", admin.handleRevealKey, { admin: true });
register("POST", "/api/keys", admin.handleCreateKey, { admin: true });
register("PATCH", "/api/keys/:id", admin.handleUpdateKey, { admin: true });
register("DELETE", "/api/keys/:id", admin.handleDeleteKey, { admin: true });

register("GET", "/api/opencode/connections", admin.handleListConnections, { admin: true });
register("POST", "/api/opencode/connections", admin.handleCreateConnection, { admin: true });
register("PATCH", "/api/opencode/connections/:id", admin.handleUpdateConnection, { admin: true });
register("DELETE", "/api/opencode/connections/:id", admin.handleDeleteConnection, { admin: true });
register("GET", "/api/opencode/models", admin.handleGetModels, { admin: true });
register("PATCH", "/api/opencode/models", admin.handleUpdateModels, { admin: true });
register("POST", "/api/models/test", admin.handleTestModel, { admin: true });

register("GET", "/api/proxy-pools", admin.handleListProxyPools, { admin: true });
register("POST", "/api/proxy-pools", admin.handleCreateProxyPool, { admin: true });
register("PATCH", "/api/proxy-pools/:id", admin.handleUpdateProxyPool, { admin: true });
register("DELETE", "/api/proxy-pools/:id", admin.handleDeleteProxyPool, { admin: true });
register("POST", "/api/proxy-pools/:id/test", admin.handleTestProxyPool, { admin: true });

register("GET", "/api/usage/stats", admin.handleUsageStats, { admin: true });
register("GET", "/api/usage/history", admin.handleUsageHistory, { admin: true });
register("GET", "/api/usage/logs", admin.handleUsageLogs, { admin: true });

// OpenCode routing (Session 2): API-key gated /v1. The /v1/v1/* aliases cover
// clients that already append /v1 to a base URL ending in /v1.
register("GET", "/v1/models", handleV1Models);
register("GET", "/v1/v1/models", handleV1Models);
register("POST", "/v1/chat/completions", handleV1Chat(FORMATS.OPENAI, "/v1/chat/completions"));
register("POST", "/v1/v1/chat/completions", handleV1Chat(FORMATS.OPENAI, "/v1/chat/completions"));
register("POST", "/v1/responses", handleV1Chat(FORMATS.OPENAI_RESPONSES, "/v1/responses"));
register("POST", "/v1/v1/responses", handleV1Chat(FORMATS.OPENAI_RESPONSES, "/v1/responses"));
register("POST", "/v1/messages", handleV1Chat(FORMATS.CLAUDE, "/v1/messages"));
register("POST", "/v1/v1/messages", handleV1Chat(FORMATS.CLAUDE, "/v1/messages"));

export function createServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    try {
      const matched = matchRoute(req.method, pathname);
      if (matched) {
        if (matched.route.admin && !auth.requireAdmin(req, res)) return;
        const body = await parseJsonBody(req);
        await matched.route.handler(req, res, {
          params: matched.params,
          query: url.searchParams,
          body,
          url,
        });
        return;
      }
      if (pathname.startsWith("/api/")) return sendError(res, 404, "not found");
      if (req.method === "GET" || req.method === "HEAD") return serveStatic(req, res, pathname);
      return sendError(res, 404, "not found");
    } catch (e) {
      const status = e.status && Number.isInteger(e.status) ? e.status : 500;
      if (status >= 500) console.error("[server] error:", e);
      if (!res.headersSent) sendError(res, status, status >= 500 ? "internal server error" : e.message);
      else res.end();
    }
  });
  return server;
}

async function main() {
  await initDb();
  const db = await getAdapter();
  if (await auth.usingDefaultPassword()) {
    console.warn("[auth] WARNING: ADMIN_PASSWORD is not set and no adminPasswordHash is stored in settings. " +
      "Using default password \"ocrouter\" — set ADMIN_PASSWORD in .env for production.");
  }
  const server = createServer();

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down…`);
    try { await flushRequestDetails(); } catch {}
    server.close(async () => {
      try { db.close?.(); } catch {}
      process.exit(0);
    });
    server.closeIdleConnections?.();
    // Don't hang forever on stray keep-alive sockets.
    setTimeout(() => process.exit(0), 5000).unref?.();
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  server.listen(PORT, HOST, () => {
    console.log(`[server] OCRouter listening on http://${HOST}:${PORT} (driver: ${db.driver}, maxBody: ${MAX_BODY_MB}MB)`);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error("[server] fatal:", e);
    process.exit(1);
  });
}
