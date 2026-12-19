// OCRouter — HTTP request router & middleware wiring.
// Kept framework-free on node:http; server.js handles DB startup, listen(), and shutdown.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuth } from "./src/auth.js";
import { getAdapter } from "./src/lib/db/driver.js";
import { handleV1Models, handleV1Chat } from "./src/routes/v1/index.js";
import { createAdminHandlers } from "./src/routes/admin/index.js";
import { FORMATS } from "./open-sse/translator/formats.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const startedAt = Date.now();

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
    sendError(res, 404, "not found");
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

export function createApp({ host = "0.0.0.0", port = 20128, maxBodyMb = 128 } = {}) {
  const maxBodyBytes = Math.max(1, Math.floor(maxBodyMb * 1024 * 1024));
  const auth = createAuth();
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
        if (size > maxBodyBytes) { tooBig = true; chunks.length = 0; return; }
        if (!tooBig) chunks.push(chunk);
      });
      req.on("end", () => {
        if (tooBig) {
          const err = new Error(`Request body exceeds ${maxBodyMb}MB limit`);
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

  // Health & auth
  register("GET", "/health", async (_req, res) => {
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

  register("POST", "/api/auth/login", async (_req, res, ctx) => {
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

  register("POST", "/api/auth/logout", async (_req, res) => {
    auth.clearSession(res);
    sendJson(res, 200, { authenticated: false });
  });

  register("GET", "/api/auth/me", async (req, res) => {
    sendJson(res, 200, { authenticated: auth.isAuthenticated(req) });
  });

  register("GET", "/api/admin/ping", async (_req, res) => {
    sendJson(res, 200, { ok: true });
  }, { admin: true });

  // Admin REST APIs
  const admin = createAdminHandlers({ host, port });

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

  // OpenCode routing (/v1 + /v1/v1 aliases)
  register("GET", "/v1/models", handleV1Models);
  register("GET", "/v1/v1/models", handleV1Models);
  register("POST", "/v1/chat/completions", handleV1Chat(FORMATS.OPENAI, "/v1/chat/completions"));
  register("POST", "/v1/v1/chat/completions", handleV1Chat(FORMATS.OPENAI, "/v1/chat/completions"));
  register("POST", "/v1/responses", handleV1Chat(FORMATS.OPENAI_RESPONSES, "/v1/responses"));
  register("POST", "/v1/v1/responses", handleV1Chat(FORMATS.OPENAI_RESPONSES, "/v1/responses"));
  register("POST", "/v1/messages", handleV1Chat(FORMATS.CLAUDE, "/v1/messages"));
  register("POST", "/v1/v1/messages", handleV1Chat(FORMATS.CLAUDE, "/v1/messages"));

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

  return { server, auth };
}
