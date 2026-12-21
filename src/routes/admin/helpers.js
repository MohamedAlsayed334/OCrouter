// OCRouter — Admin REST API shared helpers.
import { createHash } from "node:crypto";
import os from "node:os";
import { resetOpencodeTlsSession } from "../../../open-sse/services/opencodeTlsClient.js";

export const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks4:", "socks5:", "socks5h:"]);
export const RANGE_PERIOD_MS = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "60d": 60 * 24 * 60 * 60 * 1000,
};
export const DEFAULT_PROXY_TEST_URL = "https://api.ipify.org?format=json";
export const DEFAULT_PROXY_TEST_TIMEOUT_MS = 6000;

export function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

export function maskSecret(val) {
  if (!val || typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 12) return `${trimmed.charAt(0)}***`;
  return `${trimmed.slice(0, 8)}***${trimmed.slice(-4)}`;
}

export function getMachineId() {
  const raw = process.env.MACHINE_ID || os.hostname() || "ocrouter";
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

export function maskProxyUrl(proxyUrl) {
  if (!proxyUrl || typeof proxyUrl !== "string") {
    return { proxyUrlMasked: "", protocol: "", host: "", port: "", username: "", hasAuth: false };
  }
  try {
    const parsed = new URL(proxyUrl);
    const hasAuth = Boolean(parsed.username || parsed.password);
    const authPart = hasAuth
      ? `${parsed.username ? decodeURIComponent(parsed.username) : ""}:***@`
      : "";
    const hostPort = `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
    return {
      proxyUrlMasked: `${parsed.protocol}//${authPart}${hostPort}`,
      protocol: parsed.protocol.replace(/:$/, ""),
      host: parsed.hostname,
      port: parsed.port || "",
      username: parsed.username ? decodeURIComponent(parsed.username) : "",
      hasAuth,
    };
  } catch {
    return { proxyUrlMasked: "***", protocol: "", host: "", port: "", username: "", hasAuth: false };
  }
}

export function serializeKey(keyRow, lastUsedAt = null, includeFullKey = false) {
  const out = {
    id: keyRow.id,
    name: keyRow.name,
    keyMasked: maskSecret(keyRow.key),
    isActive: keyRow.isActive === true,
    createdAt: keyRow.createdAt || null,
    lastUsedAt: lastUsedAt || null,
    expiresAt: keyRow.expiresAt || null,
    access: keyRow.access || { restricted: false, allow: [] },
  };
  if (includeFullKey) out.key = keyRow.key;
  return out;
}

export function serializeConnection(conn) {
  const psd = conn.providerSpecificData || {};
  const rawPoolId = typeof psd.proxyPoolId === "string" ? psd.proxyPoolId.trim() : "";
  const proxyPoolId = rawPoolId && rawPoolId !== "__none__" ? rawPoolId : null;
  const enabledModels = Array.isArray(psd.enabledModels) ? psd.enabledModels : [];
  return {
    id: conn.id,
    provider: conn.provider,
    authType: conn.authType || "oauth",
    name: conn.name || null,
    email: conn.email || null,
    priority: conn.priority ?? null,
    isActive: conn.isActive === true,
    proxyPoolId,
    enabledModels,
    apiKeyMasked: maskSecret(conn.apiKey),
    hasApiKey: Boolean(conn.apiKey),
    hasAccessToken: Boolean(conn.accessToken && conn.accessToken !== "public"),
    hasRefreshToken: Boolean(conn.refreshToken),
    testStatus: conn.testStatus || null,
    lastError: conn.lastError || null,
    createdAt: conn.createdAt || null,
    updatedAt: conn.updatedAt || null,
  };
}

export function serializePool(pool, usageCount = 0) {
  const masked = maskProxyUrl(pool.proxyUrl);
  return {
    id: pool.id,
    name: pool.name,
    type: pool.type || masked.protocol || "http",
    proxyUrlMasked: masked.proxyUrlMasked,
    protocol: masked.protocol,
    host: masked.host,
    port: masked.port,
    username: masked.username,
    hasAuth: masked.hasAuth,
    noProxy: pool.noProxy || "",
    isActive: pool.isActive === true,
    strictProxy: pool.strictProxy === true,
    testStatus: pool.testStatus || "unknown",
    lastTestedAt: pool.lastTestedAt || null,
    lastError: pool.lastError || null,
    usageCount,
    createdAt: pool.createdAt || null,
    updatedAt: pool.updatedAt || null,
  };
}

export function buildProxyUrlFromInput(body, existingUrl = "") {
  if (typeof body.proxyUrl === "string" && body.proxyUrl.trim()) {
    let raw = body.proxyUrl.trim();
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
      raw = `http://${raw}`;
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return { error: "Invalid proxy URL" };
    }
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
      return { error: `Unsupported proxy protocol: ${parsed.protocol}` };
    }
    return { url: parsed.toString().replace(/\/$/, ""), protocol: parsed.protocol.replace(/:$/, "") };
  }

  const hasParts = body.host !== undefined || body.port !== undefined || body.protocol !== undefined
    || body.username !== undefined || body.password !== undefined;
  if (!hasParts) return { url: null, protocol: null };

  let base = null;
  if (existingUrl) {
    try { base = new URL(existingUrl); } catch { base = null; }
  }

  const rawProto = body.protocol !== undefined
    ? String(body.protocol).trim().replace(/:?\/*$/, "").toLowerCase()
    : (base ? base.protocol.replace(/:$/, "") : "http");
  const proto = `${rawProto}:`;
  if (!ALLOWED_PROXY_PROTOCOLS.has(proto)) {
    return { error: `Unsupported proxy protocol: ${proto}` };
  }

  const host = body.host !== undefined ? String(body.host).trim() : (base ? base.hostname : "");
  if (!host) return { error: "Proxy host is required" };

  const port = body.port !== undefined ? String(body.port).trim() : (base ? base.port : "");
  if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    return { error: "Proxy port must be between 1 and 65535" };
  }

  const username = body.username !== undefined
    ? String(body.username)
    : (base && base.username ? decodeURIComponent(base.username) : "");
  const password = body.password !== undefined
    ? String(body.password)
    : (base && base.password ? decodeURIComponent(base.password) : "");

  const u = new URL(`${proto}//${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}${port ? `:${port}` : ""}`);
  if (username) u.username = username;
  if (password) u.password = password;
  return { url: u.toString().replace(/\/$/, ""), protocol: rawProto };
}

export function safeResetTlsSessions() {
  try {
    resetOpencodeTlsSession();
    return true;
  } catch {
    return false;
  }
}

export function parseRange(raw, defaultRange = "all") {
  const val = String(raw || defaultRange).trim().toLowerCase();
  if (val === "today" || val === "24h" || val === "7d" || val === "30d" || val === "60d" || val === "all") {
    return val;
  }
  return defaultRange;
}

export function rangeCutoffIso(range) {
  if (range === "all") return null;
  if (range === "today") {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }
  const ms = RANGE_PERIOD_MS[range];
  return ms ? new Date(Date.now() - ms).toISOString() : null;
}

export function localDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function validateAccess(access) {
  if (access === undefined) return { value: undefined };
  if (!access || typeof access !== "object" || Array.isArray(access)) {
    return { error: "access must be an object with { restricted, allow }" };
  }
  const restricted = access.restricted === true;
  const allow = Array.isArray(access.allow)
    ? access.allow.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim())
    : [];
  return { value: { restricted, allow } };
}

export function validateExpiresAt(expiresAt) {
  if (expiresAt === undefined) return { value: undefined };
  if (expiresAt === null || expiresAt === "") return { value: null };
  const t = Date.parse(expiresAt);
  if (!Number.isFinite(t)) return { error: "Invalid expiresAt timestamp" };
  return { value: new Date(t).toISOString() };
}
