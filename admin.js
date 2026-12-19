// OCRouter — Admin REST APIs.
// All handlers here are mounted behind auth.requireAdmin (session cookie) in server.js.
// Consistent error shape: { error: "message" }.
// Explicitly excluded: third-party serverless deploy routes and /api/usage/stream SSE.
import { createHash } from "node:crypto";
import net from "node:net";
import os from "node:os";
import { getAdapter } from "./src/lib/db/driver.js";
import { parseJson } from "./src/lib/db/helpers/jsonCol.js";
import {
  getApiKeys,
  getApiKeyById,
  createApiKey,
  updateApiKey,
  deleteApiKey,
} from "./src/lib/db/repos/apiKeysRepo.js";
import {
  getProviderConnections,
  getProviderConnectionById,
  createProviderConnection,
  updateProviderConnection,
  deleteProviderConnection,
} from "./src/lib/db/repos/connectionsRepo.js";
import {
  getDisabledModels,
  disableModels,
  enableModels,
} from "./src/lib/db/repos/disabledModelsRepo.js";
import {
  getProxyPools,
  getProxyPoolById,
  createProxyPool,
  updateProxyPool,
  deleteProxyPool,
} from "./src/lib/db/repos/proxyPoolsRepo.js";
import { getSettings, updateSettings } from "./src/lib/db/repos/settingsRepo.js";
import { PROVIDERS } from "./open-sse/config/providers.js";
import { resetOpencodeTlsSession } from "./open-sse/services/opencodeTlsClient.js";
import {
  PROVIDER_ID,
  PROVIDER_ALIAS,
  parseModel,
  baseModelId,
  keyAllowsModel,
  fetchLiveOpencodeModels,
} from "./v1.js";

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks4:", "socks5:", "socks5h:"]);
const RANGE_PERIOD_MS = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "60d": 60 * 24 * 60 * 60 * 1000,
};
const DEFAULT_PROXY_TEST_URL = "https://api.ipify.org?format=json";
const DEFAULT_PROXY_TEST_TIMEOUT_MS = 6000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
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

function maskSecret(val) {
  if (!val || typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 12) return `${trimmed.charAt(0)}***`;
  return `${trimmed.slice(0, 8)}***${trimmed.slice(-4)}`;
}

function getMachineId() {
  const raw = process.env.MACHINE_ID || os.hostname() || "ocrouter";
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function maskProxyUrl(proxyUrl) {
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

function serializeKey(keyRow, lastUsedAt = null, includeFullKey = false) {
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

function serializeConnection(conn) {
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

function serializePool(pool, usageCount = 0) {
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

function buildProxyUrlFromInput(body, existingUrl = "") {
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

function safeResetTlsSessions() {
  try {
    resetOpencodeTlsSession();
    return true;
  } catch {
    return false;
  }
}

function parseRange(raw, defaultRange = "all") {
  const val = String(raw || defaultRange).trim().toLowerCase();
  if (val === "today" || val === "24h" || val === "7d" || val === "30d" || val === "60d" || val === "all") {
    return val;
  }
  return defaultRange;
}

function rangeCutoffIso(range) {
  if (range === "all") return null;
  if (range === "today") {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }
  const ms = RANGE_PERIOD_MS[range];
  return ms ? new Date(Date.now() - ms).toISOString() : null;
}

function localDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function validateAccess(access) {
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

function validateExpiresAt(expiresAt) {
  if (expiresAt === undefined) return { value: undefined };
  if (expiresAt === null || expiresAt === "") return { value: null };
  const t = Date.parse(expiresAt);
  if (!Number.isFinite(t)) return { error: "Invalid expiresAt timestamp" };
  return { value: new Date(t).toISOString() };
}

// ---------------------------------------------------------------------------
// 1. Endpoint & API Keys
// ---------------------------------------------------------------------------
export function createAdminHandlers({ host, port }) {
  async function handleGetEndpoint(req, res) {
    const [keys, conns] = await Promise.all([
      getApiKeys().catch(() => []),
      getProviderConnections({ provider: PROVIDER_ID, isActive: true }).catch(() => []),
    ]);
    const activeApiKeyCount = keys.filter((k) => k.isActive).length;

    const rawFwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    const proto = rawFwdProto === "https" || rawFwdProto === "http"
      ? rawFwdProto
      : (req.socket?.encrypted ? "https" : "http");
    const rawFwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    const reqHost = rawFwdHost || (typeof req.headers.host === "string" ? req.headers.host.trim() : "");
    const configuredPublic = String(process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");

    const urls = new Set();
    if (configuredPublic) {
      const pubUrl = configuredPublic.endsWith("/v1") ? configuredPublic : `${configuredPublic}/v1`;
      urls.add(pubUrl);
    }
    if (reqHost) {
      urls.add(`${proto}://${reqHost}/v1`);
    }
    if (urls.size === 0) {
      if (host === "0.0.0.0" || host === "::" || !host) {
        urls.add(`${proto}://localhost:${port}/v1`);
      } else {
        const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
        urls.add(`${proto}://${formattedHost}:${port}/v1`);
      }
    }
    const baseUrls = [...urls];

    sendJson(res, 200, {
      host,
      port,
      baseUrl: baseUrls[0],
      baseUrls,
      activeApiKeyCount,
      totalApiKeyCount: keys.length,
      routing: {
        provider: PROVIDER_ID,
        alias: PROVIDER_ALIAS,
        activeConnections: conns.length,
        usingPublicFallback: conns.length === 0,
        upstreamBaseUrl: PROVIDERS.opencode?.baseUrl || "https://opencode.ai",
      },
    });
  }

  async function handleListKeys(_req, res) {
    const keys = await getApiKeys();
    const lastUsedMap = new Map();
    try {
      const db = await getAdapter();
      const rows = db.all(
        `SELECT apiKey, MAX(timestamp) AS lastUsedAt FROM usageHistory WHERE apiKey IS NOT NULL GROUP BY apiKey`
      );
      for (const r of rows) {
        if (r.apiKey) lastUsedMap.set(r.apiKey, r.lastUsedAt || null);
      }
    } catch {}
    sendJson(res, 200, {
      keys: keys.map((k) => serializeKey(k, lastUsedMap.get(k.key) || null, false)),
    });
  }

  async function handleCreateKey(_req, res, ctx) {
    const name = typeof ctx.body?.name === "string" ? ctx.body.name.trim() : "";
    if (!name) return sendError(res, 400, "Key name is required");

    const expCheck = validateExpiresAt(ctx.body?.expiresAt);
    if (expCheck.error) return sendError(res, 400, expCheck.error);
    const accessCheck = validateAccess(ctx.body?.access);
    if (accessCheck.error) return sendError(res, 400, accessCheck.error);

    let created = await createApiKey(name, getMachineId(), {
      expiresAt: expCheck.value ?? null,
    });
    if (accessCheck.value) {
      created = (await updateApiKey(created.id, { access: accessCheck.value })) || created;
    }
    sendJson(res, 201, serializeKey(created, null, true));
  }

  async function handleUpdateKey(_req, res, ctx) {
    const { id } = ctx.params;
    const existing = await getApiKeyById(id);
    if (!existing) return sendError(res, 404, "API key not found");

    const patch = {};
    if (ctx.body?.name !== undefined) {
      const name = typeof ctx.body.name === "string" ? ctx.body.name.trim() : "";
      if (!name) return sendError(res, 400, "Key name cannot be empty");
      patch.name = name;
    }
    const activeInput = ctx.body?.isActive !== undefined ? ctx.body.isActive : ctx.body?.active;
    if (activeInput !== undefined) {
      if (typeof activeInput !== "boolean") return sendError(res, 400, "isActive must be a boolean");
      patch.isActive = activeInput;
    }
    const expCheck = validateExpiresAt(ctx.body?.expiresAt);
    if (expCheck.error) return sendError(res, 400, expCheck.error);
    if (expCheck.value !== undefined) patch.expiresAt = expCheck.value;

    const accessCheck = validateAccess(ctx.body?.access);
    if (accessCheck.error) return sendError(res, 400, accessCheck.error);
    if (accessCheck.value !== undefined) patch.access = accessCheck.value;

    const updated = await updateApiKey(id, patch);
    if (!updated) return sendError(res, 404, "API key not found");

    let lastUsedAt = null;
    try {
      const db = await getAdapter();
      const row = db.get(`SELECT MAX(timestamp) AS lastUsedAt FROM usageHistory WHERE apiKey = ?`, [updated.key]);
      lastUsedAt = row?.lastUsedAt || null;
    } catch {}
    sendJson(res, 200, serializeKey(updated, lastUsedAt, false));
  }

  async function handleRevealKey(_req, res, ctx) {
    const { id } = ctx.params;
    const existing = await getApiKeyById(id);
    if (!existing) return sendError(res, 404, "API key not found");
    sendJson(res, 200, {
      id: existing.id,
      name: existing.name,
      key: existing.key,
    });
  }

  async function handleDeleteKey(_req, res, ctx) {
    const { id } = ctx.params;
    const deleted = await deleteApiKey(id);
    if (!deleted) return sendError(res, 404, "API key not found");
    sendJson(res, 200, { ok: true, id });
  }

  // -------------------------------------------------------------------------
  // 2. OpenCode Connections & Models
  // -------------------------------------------------------------------------
  async function handleListConnections(_req, res) {
    const conns = await getProviderConnections({ provider: PROVIDER_ID });
    sendJson(res, 200, { connections: conns.map(serializeConnection) });
  }

  async function handleCreateConnection(_req, res, ctx) {
    const b = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const name = typeof b.name === "string" ? b.name.trim() : "";
    const apiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : null;
    const accessToken = typeof b.accessToken === "string" ? b.accessToken.trim() : null;
    const refreshToken = typeof b.refreshToken === "string" ? b.refreshToken.trim() : null;
    const email = typeof b.email === "string" ? b.email.trim() : null;
    const isActive = b.isActive === undefined ? true : Boolean(b.isActive);

    let priority;
    if (b.priority !== undefined && b.priority !== null && b.priority !== "") {
      const p = Number(b.priority);
      if (!Number.isFinite(p) || p < 1) return sendError(res, 400, "priority must be a positive number");
      priority = Math.floor(p);
    }

    const psd = b.providerSpecificData && typeof b.providerSpecificData === "object" && !Array.isArray(b.providerSpecificData)
      ? { ...b.providerSpecificData }
      : {};

    if (b.proxyPoolId !== undefined) {
      if (b.proxyPoolId === null || b.proxyPoolId === "" || b.proxyPoolId === "__none__") {
        delete psd.proxyPoolId;
      } else if (typeof b.proxyPoolId === "string") {
        const pool = await getProxyPoolById(b.proxyPoolId.trim());
        if (!pool) return sendError(res, 400, "Referenced proxy pool not found");
        psd.proxyPoolId = pool.id;
      } else {
        return sendError(res, 400, "proxyPoolId must be a string or null");
      }
    }

    if (b.enabledModels !== undefined) {
      if (!Array.isArray(b.enabledModels)) return sendError(res, 400, "enabledModels must be an array");
      psd.enabledModels = b.enabledModels.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim());
    }

    const authType = typeof b.authType === "string" && b.authType.trim()
      ? b.authType.trim()
      : (apiKey ? "apikey" : "oauth");

    try {
      const created = await createProviderConnection({
        provider: PROVIDER_ID,
        authType,
        name: name || (authType === "apikey" ? "OpenCode Key" : "OpenCode Public"),
        email,
        apiKey,
        accessToken: accessToken || (apiKey ? null : "public"),
        refreshToken,
        priority,
        isActive,
        allowOverwrite: false,
        providerSpecificData: psd,
      });
      sendJson(res, 201, serializeConnection(created));
    } catch (e) {
      if (e?.code === "PROVIDER_NAME_CONFLICT") return sendError(res, 409, e.message);
      throw e;
    }
  }

  async function handleUpdateConnection(_req, res, ctx) {
    const { id } = ctx.params;
    const existing = await getProviderConnectionById(id);
    if (!existing || existing.provider !== PROVIDER_ID) {
      return sendError(res, 404, "OpenCode connection not found");
    }

    const b = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const patch = {};

    if (b.name !== undefined) {
      if (typeof b.name !== "string" || !b.name.trim()) return sendError(res, 400, "Connection name cannot be empty");
      patch.name = b.name.trim();
    }
    if (b.email !== undefined) patch.email = b.email === null ? null : String(b.email).trim() || null;
    if (b.apiKey !== undefined) patch.apiKey = b.apiKey === null ? null : String(b.apiKey).trim() || null;
    if (b.accessToken !== undefined) patch.accessToken = b.accessToken === null ? null : String(b.accessToken).trim() || null;
    if (b.refreshToken !== undefined) patch.refreshToken = b.refreshToken === null ? null : String(b.refreshToken).trim() || null;
    if (b.isActive !== undefined) {
      if (typeof b.isActive !== "boolean") return sendError(res, 400, "isActive must be a boolean");
      patch.isActive = b.isActive;
    }
    if (b.priority !== undefined) {
      const p = Number(b.priority);
      if (!Number.isFinite(p) || p < 1) return sendError(res, 400, "priority must be a positive number");
      patch.priority = Math.floor(p);
    }

    const hasPsdChange = b.proxyPoolId !== undefined || b.enabledModels !== undefined || b.providerSpecificData !== undefined;
    if (hasPsdChange) {
      const psd = {
        ...(existing.providerSpecificData || {}),
        ...(b.providerSpecificData && typeof b.providerSpecificData === "object" && !Array.isArray(b.providerSpecificData)
          ? b.providerSpecificData
          : {}),
      };
      if (b.proxyPoolId !== undefined) {
        if (b.proxyPoolId === null || b.proxyPoolId === "" || b.proxyPoolId === "__none__") {
          delete psd.proxyPoolId;
        } else if (typeof b.proxyPoolId === "string") {
          const pool = await getProxyPoolById(b.proxyPoolId.trim());
          if (!pool) return sendError(res, 400, "Referenced proxy pool not found");
          psd.proxyPoolId = pool.id;
        } else {
          return sendError(res, 400, "proxyPoolId must be a string or null");
        }
      }
      if (b.enabledModels !== undefined) {
        if (!Array.isArray(b.enabledModels)) return sendError(res, 400, "enabledModels must be an array");
        psd.enabledModels = b.enabledModels.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim());
      }
      patch.providerSpecificData = psd;
    }

    const updated = await updateProviderConnection(id, patch);
    if (!updated) return sendError(res, 404, "OpenCode connection not found");
    sendJson(res, 200, serializeConnection(updated));
  }

  async function handleDeleteConnection(_req, res, ctx) {
    const { id } = ctx.params;
    const existing = await getProviderConnectionById(id);
    if (!existing || existing.provider !== PROVIDER_ID) {
      return sendError(res, 404, "OpenCode connection not found");
    }
    await deleteProviderConnection(id);
    sendJson(res, 200, { ok: true, id });
  }

  async function buildOpencodeModelList() {
    const [disabledMap, conns, live] = await Promise.all([
      getDisabledModels().catch(() => ({})),
      getProviderConnections({ provider: PROVIDER_ID }).catch(() => []),
      fetchLiveOpencodeModels().catch(() => null),
    ]);

    const disabledSet = new Set();
    for (const alias of [PROVIDER_ALIAS, PROVIDER_ID]) {
      const list = disabledMap?.[alias];
      if (Array.isArray(list)) {
        for (const id of list) {
          const base = baseModelId(parseModel(id) || id);
          if (base) disabledSet.add(base);
        }
      }
    }

    const knownSet = new Set();
    if (Array.isArray(live)) {
      for (const m of live) {
        const base = baseModelId(parseModel(m?.id) || m?.id);
        if (base) knownSet.add(base);
      }
    }
    for (const c of conns) {
      const list = c.providerSpecificData?.enabledModels;
      if (Array.isArray(list)) {
        for (const id of list) {
          const base = baseModelId(parseModel(id) || id);
          if (base) knownSet.add(base);
        }
      }
    }
    for (const id of disabledSet) knownSet.add(id);

    return [...knownSet]
      .sort((a, b) => a.localeCompare(b))
      .map((id) => ({
        id,
        fullId: `${PROVIDER_ALIAS}/${id}`,
        enabled: !disabledSet.has(id),
      }));
  }

  async function handleGetModels(_req, res) {
    const models = await buildOpencodeModelList();
    sendJson(res, 200, { models });
  }

  async function handleUpdateModels(_req, res, ctx) {
    const b = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const rawIds = Array.isArray(b.ids)
      ? b.ids
      : typeof b.id === "string"
        ? [b.id]
        : typeof b.model === "string"
          ? [b.model]
          : [];
    const ids = [...new Set(rawIds.map((r) => baseModelId(parseModel(r) || r)).filter(Boolean))];
    if (ids.length === 0) return sendError(res, 400, "Model id (or ids array) is required");
    if (typeof b.enabled !== "boolean") return sendError(res, 400, "enabled must be a boolean");

    if (b.enabled) {
      await Promise.all([
        enableModels(PROVIDER_ALIAS, ids),
        enableModels(PROVIDER_ID, ids),
      ]);
    } else {
      await disableModels(PROVIDER_ALIAS, ids);
    }

    const models = await buildOpencodeModelList();
    sendJson(res, 200, {
      ok: true,
      updated: ids.map((id) => ({ id, fullId: `${PROVIDER_ALIAS}/${id}`, enabled: b.enabled })),
      models,
    });
  }

  // -------------------------------------------------------------------------
  // 2b. Single-model ping test (ported from OCrouter /api/models/test)
  // -------------------------------------------------------------------------
  function pickInternalTestApiKey(keys, model) {
    const now = Date.now();
    const activeKeys = (Array.isArray(keys) ? keys : []).filter((k) => {
      if (!k || k.isActive === false || !k.key) return false;
      if (k.expiresAt && new Date(k.expiresAt).getTime() <= now) return false;
      return true;
    });
    const unrestricted = activeKeys.find((k) => !k.access?.restricted);
    if (unrestricted) return unrestricted.key;
    for (const key of activeKeys) {
      if (keyAllowsModel(key, model)) return key.key;
    }
    return activeKeys[0]?.key || null;
  }

  async function handleTestModel(_req, res, ctx) {
    const b = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const rawModel = typeof b.model === "string" ? b.model.trim() : "";
    const parsedModel = parseModel(rawModel);
    if (!parsedModel) return sendError(res, 400, "Model required");

    const fullModel = `${PROVIDER_ALIAS}/${parsedModel}`;
    const keys = await getApiKeys().catch(() => []);
    const apiKey = pickInternalTestApiKey(keys, parsedModel);
    if (!apiKey) {
      return sendJson(res, 200, {
        ok: false,
        latencyMs: 0,
        status: null,
        error: "No active API key configured. Create one in the API Keys tab to test models.",
      });
    }

    const loopbackHost = !host || host === "0.0.0.0" || host === "::"
      ? "127.0.0.1"
      : (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);
    const targetUrl = `http://${loopbackHost}:${port}/v1/chat/completions`;
    const timeoutMs = 15000;
    const start = Date.now();

    let resp;
    try {
      resp = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: fullModel,
          // 1024 tokens: reasoning models spend budget on chain-of-thought before
          // emitting an answer; a tiny probe yields false "no choices" failures.
          max_tokens: 1024,
          stream: false,
          messages: [{ role: "user", content: "hi" }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const latencyMs = Date.now() - start;
      const msg = e?.name === "TimeoutError" || e?.name === "AbortError"
        ? `Timed out after ${timeoutMs}ms`
        : (e?.message || "Model test failed");
      return sendJson(res, 200, { ok: false, latencyMs, status: null, error: msg });
    }

    const latencyMs = Date.now() - start;
    const rawText = await resp.text().catch(() => "");
    let parsed = null;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}

    if (!resp.ok) {
      const detail = parsed?.error?.message || parsed?.msg || parsed?.message || parsed?.error || rawText;
      return sendJson(res, 200, {
        ok: false,
        latencyMs,
        status: resp.status,
        error: `HTTP ${resp.status}${detail ? `: ${String(detail).slice(0, 500)}` : ""}`,
      });
    }

    const providerStatus = parsed?.status;
    const providerMsg = parsed?.msg || parsed?.message;
    const hasProviderErrorStatus = providerStatus !== undefined
      && providerStatus !== null
      && String(providerStatus) !== "200"
      && String(providerStatus) !== "0";
    if (hasProviderErrorStatus && providerMsg) {
      return sendJson(res, 200, {
        ok: false,
        latencyMs,
        status: resp.status,
        error: `Provider status ${providerStatus}: ${String(providerMsg).slice(0, 240)}`,
      });
    }

    if (parsed?.error) {
      const providerError = parsed?.error?.message || parsed?.error || "Provider returned an error";
      return sendJson(res, 200, {
        ok: false,
        latencyMs,
        status: resp.status,
        error: String(providerError).slice(0, 240),
      });
    }

    const hasChoices = Array.isArray(parsed?.choices) && parsed.choices.length > 0;
    const firstChoice = parsed?.choices?.[0] || {};
    const hasReasoning =
      firstChoice.message?.reasoning ||
      firstChoice.message?.reasoning_content ||
      firstChoice.message?.thinking ||
      firstChoice.message?.thinking_content;
    const contentEmpty = !String(firstChoice.message?.content || "").trim();
    if (hasChoices && firstChoice.finish_reason === "length" && contentEmpty && hasReasoning) {
      return sendJson(res, 200, {
        ok: true,
        latencyMs,
        error: null,
        status: resp.status,
        note: "reasoning-only response (length-limited)",
      });
    }

    if (!hasChoices) {
      return sendJson(res, 200, {
        ok: false,
        latencyMs,
        status: resp.status,
        error: "Provider returned no completion choices for this model",
      });
    }

    sendJson(res, 200, { ok: true, latencyMs, error: null, status: resp.status });
  }

  // -------------------------------------------------------------------------
  // 3. Proxy Pools (CRUD + on-demand test; no serverless deploy routes)
  // -------------------------------------------------------------------------
  async function handleListProxyPools(_req, res) {
    const [pools, conns] = await Promise.all([
      getProxyPools(),
      getProviderConnections({ provider: PROVIDER_ID }).catch(() => []),
    ]);
    const usage = new Map();
    for (const c of conns) {
      const pid = c.providerSpecificData?.proxyPoolId;
      if (pid && pid !== "__none__") usage.set(pid, (usage.get(pid) || 0) + 1);
    }
    sendJson(res, 200, {
      pools: pools.map((p) => serializePool(p, usage.get(p.id) || 0)),
    });
  }

  async function handleCreateProxyPool(_req, res, ctx) {
    const b = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name) return sendError(res, 400, "Proxy pool name is required");

    const parsed = buildProxyUrlFromInput(b);
    if (parsed.error) return sendError(res, 400, parsed.error);
    if (!parsed.url) return sendError(res, 400, "proxyUrl or host is required");

    const pool = await createProxyPool({
      name,
      proxyUrl: parsed.url,
      noProxy: typeof b.noProxy === "string" ? b.noProxy.trim() : "",
      type: typeof b.type === "string" && b.type.trim() ? b.type.trim() : (parsed.protocol || "http"),
      isActive: b.isActive === undefined ? true : Boolean(b.isActive),
      strictProxy: b.strictProxy === true,
    });
    sendJson(res, 201, serializePool(pool, 0));
  }

  async function handleUpdateProxyPool(_req, res, ctx) {
    const { id } = ctx.params;
    const existing = await getProxyPoolById(id);
    if (!existing) return sendError(res, 404, "Proxy pool not found");

    const b = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const patch = {};
    let shouldResetTls = false;

    if (b.name !== undefined) {
      const name = typeof b.name === "string" ? b.name.trim() : "";
      if (!name) return sendError(res, 400, "Proxy pool name cannot be empty");
      patch.name = name;
    }

    const parsed = buildProxyUrlFromInput(b, existing.proxyUrl);
    if (parsed.error) return sendError(res, 400, parsed.error);
    if (parsed.url !== null) {
      patch.proxyUrl = parsed.url;
      if (parsed.url !== existing.proxyUrl) shouldResetTls = true;
      if (b.type === undefined && parsed.protocol) patch.type = parsed.protocol;
    }

    if (b.type !== undefined) {
      const type = String(b.type || "").trim();
      if (type) {
        patch.type = type;
        if (type !== existing.type) shouldResetTls = true;
      }
    }
    if (b.noProxy !== undefined) {
      patch.noProxy = String(b.noProxy || "").trim();
      if (patch.noProxy !== (existing.noProxy || "")) shouldResetTls = true;
    }
    if (b.isActive !== undefined) {
      if (typeof b.isActive !== "boolean") return sendError(res, 400, "isActive must be a boolean");
      patch.isActive = b.isActive;
      if (b.isActive !== existing.isActive) shouldResetTls = true;
    }
    if (b.strictProxy !== undefined) {
      if (typeof b.strictProxy !== "boolean") return sendError(res, 400, "strictProxy must be a boolean");
      patch.strictProxy = b.strictProxy;
      if (b.strictProxy !== existing.strictProxy) shouldResetTls = true;
    }

    const updated = await updateProxyPool(id, patch);
    if (!updated) return sendError(res, 404, "Proxy pool not found");

    const conns = await getProviderConnections({ provider: PROVIDER_ID }).catch(() => []);
    const usageCount = conns.filter((c) => c.providerSpecificData?.proxyPoolId === id).length;
    const tlsSessionsReset = shouldResetTls && usageCount > 0 ? safeResetTlsSessions() : false;

    sendJson(res, 200, { ...serializePool(updated, usageCount), tlsSessionsReset });
  }

  async function handleDeleteProxyPool(_req, res, ctx) {
    const { id } = ctx.params;
    const existing = await getProxyPoolById(id);
    if (!existing) return sendError(res, 404, "Proxy pool not found");

    // Clear references from all connections safely before deleting.
    let clearedConnections = 0;
    const allConns = await getProviderConnections().catch(() => []);
    for (const c of allConns) {
      if (c.providerSpecificData?.proxyPoolId === id) {
        const nextPsd = { ...c.providerSpecificData };
        delete nextPsd.proxyPoolId;
        await updateProviderConnection(c.id, { providerSpecificData: nextPsd });
        clearedConnections++;
      }
    }

    // Clear default strategy reference if present.
    try {
      const settings = await getSettings();
      if (settings?.providerStrategies?.[PROVIDER_ID]?.proxyPoolId === id) {
        const nextStrategies = { ...settings.providerStrategies };
        const nextOc = { ...nextStrategies[PROVIDER_ID] };
        delete nextOc.proxyPoolId;
        nextStrategies[PROVIDER_ID] = nextOc;
        await updateSettings({ providerStrategies: nextStrategies });
      }
    } catch {}

    await deleteProxyPool(id);
    const tlsSessionsReset = safeResetTlsSessions();
    sendJson(res, 200, { ok: true, id, clearedConnections, tlsSessionsReset });
  }

  async function testTcpConnect(host, port, timeoutMs) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Connection timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.end();
        resolve();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      });
    });
  }

  async function handleTestProxyPool(_req, res, ctx) {
    const { id } = ctx.params;
    const pool = await getProxyPoolById(id);
    if (!pool) return sendError(res, 404, "Proxy pool not found");

    const rawTimeout = Number(ctx.body?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.max(1000, Math.min(15000, Math.floor(rawTimeout)))
      : DEFAULT_PROXY_TEST_TIMEOUT_MS;
    const targetUrl = typeof ctx.body?.targetUrl === "string" && ctx.body.targetUrl.trim()
      ? ctx.body.targetUrl.trim()
      : DEFAULT_PROXY_TEST_URL;

    let parsedProxy;
    try {
      parsedProxy = new URL(pool.proxyUrl);
    } catch {
      const errMsg = "Invalid proxy URL";
      await updateProxyPool(id, { testStatus: "error", lastTestedAt: new Date().toISOString(), lastError: errMsg });
      return sendJson(res, 200, { ok: false, latencyMs: 0, status: null, ip: null, error: errMsg });
    }

    const start = Date.now();
    let ok = false;
    let status = null;
    let ip = null;
    let error = null;

    try {
      if (parsedProxy.protocol === "http:" || parsedProxy.protocol === "https:") {
        const { ProxyAgent, fetch: undiciFetch } = await import("undici");
        const agent = new ProxyAgent({ uri: pool.proxyUrl });
        try {
          const resp = await undiciFetch(targetUrl, {
            method: "GET",
            dispatcher: agent,
            signal: AbortSignal.timeout(timeoutMs),
          });
          status = resp.status;
          ok = resp.ok;
          const text = await resp.text().catch(() => "");
          if (text) {
            try {
              const json = JSON.parse(text);
              if (typeof json?.ip === "string") ip = json.ip;
            } catch {
              const trimmed = text.trim();
              if (/^[0-9a-fA-F.:]+$/.test(trimmed)) ip = trimmed;
            }
          }
          if (!ok) error = `HTTP ${status}`;
        } finally {
          agent.close?.().catch?.(() => {});
        }
      } else {
        // SOCKS proxies: verify TCP reachability of the proxy endpoint directly.
        const port = Number(parsedProxy.port) || 1080;
        await testTcpConnect(parsedProxy.hostname, port, timeoutMs);
        ok = true;
        status = 200;
      }
    } catch (e) {
      ok = false;
      error = e?.name === "TimeoutError" || e?.name === "AbortError"
        ? `Timed out after ${timeoutMs}ms`
        : (e?.cause?.message || e?.message || "Proxy test failed");
    }

    const latencyMs = Date.now() - start;
    await updateProxyPool(id, {
      testStatus: ok ? "active" : "error",
      lastTestedAt: new Date().toISOString(),
      lastError: error,
    }).catch(() => {});

    sendJson(res, 200, { ok, latencyMs, status, ip, error });
  }

  // -------------------------------------------------------------------------
  // 4. Usage Stats, History, Logs (no SSE stream)
  // -------------------------------------------------------------------------
  async function handleUsageStats(_req, res, ctx) {
    const range = parseRange(ctx.query.get("range") || ctx.query.get("period"), "all");
    const cutoff = rangeCutoffIso(range);
    const db = await getAdapter();

    const rows = cutoff
      ? db.all(
          `SELECT model, endpoint, status, promptTokens, completionTokens, meta FROM usageHistory WHERE timestamp >= ?`,
          [cutoff]
        )
      : db.all(
          `SELECT model, endpoint, status, promptTokens, completionTokens, meta FROM usageHistory`
        );

    let totalRequests = 0;
    let successCount = 0;
    let errorCount = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let latencySum = 0;
    let latencyCount = 0;
    const byModel = {};
    const byEndpoint = {};

    for (const r of rows) {
      const prompt = Number(r.promptTokens) || 0;
      const completion = Number(r.completionTokens) || 0;
      const meta = parseJson(r.meta, {}) || {};
      const latency = Number(meta.latencyMs);
      const isOk = r.status === "ok";

      totalRequests++;
      if (isOk) successCount++;
      else errorCount++;
      totalPromptTokens += prompt;
      totalCompletionTokens += completion;
      if (Number.isFinite(latency) && latency >= 0) {
        latencySum += latency;
        latencyCount++;
      }

      if (r.model) {
        const m = (byModel[r.model] ??= { model: r.model, requests: 0, success: 0, errors: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 });
        m.requests++;
        if (isOk) m.success++; else m.errors++;
        m.promptTokens += prompt;
        m.completionTokens += completion;
        m.totalTokens += prompt + completion;
      }

      if (r.endpoint) {
        const ep = (byEndpoint[r.endpoint] ??= { endpoint: r.endpoint, requests: 0, success: 0, errors: 0, totalTokens: 0 });
        ep.requests++;
        if (isOk) ep.success++; else ep.errors++;
        ep.totalTokens += prompt + completion;
      }
    }

    sendJson(res, 200, {
      range,
      totalRequests,
      successCount,
      errorCount,
      totalPromptTokens,
      totalCompletionTokens,
      totalTokens: totalPromptTokens + totalCompletionTokens,
      avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
      byModel: Object.values(byModel).sort((a, b) => b.requests - a.requests),
      byEndpoint: Object.values(byEndpoint).sort((a, b) => b.requests - a.requests),
    });
  }

  async function handleUsageHistory(_req, res, ctx) {
    const range = parseRange(ctx.query.get("range") || ctx.query.get("period"), "7d");
    const db = await getAdapter();
    const isHourly = range === "24h" || range === "today";

    const buckets = [];
    const bucketMap = new Map();
    const makeBucket = (key, label) => ({
      key,
      label,
      requests: 0,
      success: 0,
      errors: 0,
      promptTokens: 0,
      completionTokens: 0,
      tokens: 0,
      _latencySum: 0,
      _latencyCount: 0,
    });

    let cutoffIso;
    if (isHourly) {
      const hourMs = 3600000;
      const start = range === "today"
        ? (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })()
        : Math.floor((Date.now() - 23 * hourMs) / hourMs) * hourMs;
      cutoffIso = new Date(start).toISOString();
      for (let i = 0; i < 24; i++) {
        const d = new Date(start + i * hourMs);
        const key = `${localDateKey(d)} ${String(d.getHours()).padStart(2, "0")}:00`;
        const label = `${String(d.getHours()).padStart(2, "0")}:00`;
        const b = makeBucket(key, label);
        buckets.push(b);
        bucketMap.set(key, b);
      }
    } else {
      const days = range === "7d" ? 7 : range === "30d" ? 30 : range === "60d" ? 60 : null;
      if (days) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const start = new Date(today);
        start.setDate(start.getDate() - (days - 1));
        cutoffIso = start.toISOString();
        for (let i = 0; i < days; i++) {
          const d = new Date(start);
          d.setDate(d.getDate() + i);
          const key = localDateKey(d);
          const label = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
          const b = makeBucket(key, label);
          buckets.push(b);
          bucketMap.set(key, b);
        }
      } else {
        cutoffIso = null;
      }
    }

    const rows = cutoffIso
      ? db.all(
          `SELECT timestamp, status, promptTokens, completionTokens, meta FROM usageHistory WHERE timestamp >= ? ORDER BY timestamp ASC`,
          [cutoffIso]
        )
      : db.all(
          `SELECT timestamp, status, promptTokens, completionTokens, meta FROM usageHistory ORDER BY timestamp ASC`
        );

    for (const r of rows) {
      const d = new Date(r.timestamp);
      if (!Number.isFinite(d.getTime())) continue;
      const key = isHourly
        ? `${localDateKey(d)} ${String(d.getHours()).padStart(2, "0")}:00`
        : localDateKey(d);
      let b = bucketMap.get(key);
      if (!b) {
        if (range !== "all") continue;
        const label = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        b = makeBucket(key, label);
        buckets.push(b);
        bucketMap.set(key, b);
      }
      const prompt = Number(r.promptTokens) || 0;
      const completion = Number(r.completionTokens) || 0;
      const meta = parseJson(r.meta, {}) || {};
      const latency = Number(meta.latencyMs);
      b.requests++;
      if (r.status === "ok") b.success++; else b.errors++;
      b.promptTokens += prompt;
      b.completionTokens += completion;
      b.tokens += prompt + completion;
      if (Number.isFinite(latency) && latency >= 0) {
        b._latencySum += latency;
        b._latencyCount++;
      }
    }

    sendJson(res, 200, {
      range,
      buckets: buckets.map(({ _latencySum, _latencyCount, ...rest }) => ({
        ...rest,
        avgLatencyMs: _latencyCount > 0 ? Math.round(_latencySum / _latencyCount) : 0,
      })),
    });
  }

  async function handleUsageLogs(_req, res, ctx) {
    const rawLimit = Number(ctx.query.get("limit"));
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 50;
    const rawOffset = Number(ctx.query.get("offset"));
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    const modelFilter = (ctx.query.get("model") || "").trim();
    const statusFilter = (ctx.query.get("status") || "").trim().toLowerCase();

    const conds = [];
    const params = [];
    if (modelFilter) {
      conds.push("model = ?");
      params.push(baseModelId(parseModel(modelFilter) || modelFilter));
    }
    if (statusFilter === "ok" || statusFilter === "error") {
      conds.push("status = ?");
      params.push(statusFilter);
    }

    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const db = await getAdapter();
    const countRow = db.get(`SELECT COUNT(*) AS total FROM usageHistory ${where}`, params);
    const total = Number(countRow?.total) || 0;

    const rows = db.all(
      `SELECT id, timestamp, provider, model, endpoint, connectionId, apiKey, status, promptTokens, completionTokens, meta
       FROM usageHistory ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const logs = rows.map((r) => {
      const meta = parseJson(r.meta, {}) || {};
      const promptTokens = Number(r.promptTokens) || 0;
      const completionTokens = Number(r.completionTokens) || 0;
      return {
        id: r.id,
        timestamp: r.timestamp,
        provider: r.provider || null,
        model: r.model || null,
        endpoint: r.endpoint || null,
        connectionId: r.connectionId || null,
        apiKeyMasked: maskSecret(r.apiKey),
        apiKeyName: meta.apiKeyName || null,
        status: r.status || "ok",
        statusCode: meta.statusCode ?? null,
        latencyMs: meta.latencyMs ?? null,
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      };
    });

    sendJson(res, 200, { logs, total, limit, offset });
  }

  return {
    handleGetEndpoint,
    handleListKeys,
    handleRevealKey,
    handleCreateKey,
    handleUpdateKey,
    handleDeleteKey,
    handleListConnections,
    handleCreateConnection,
    handleUpdateConnection,
    handleDeleteConnection,
    handleGetModels,
    handleUpdateModels,
    handleTestModel,
    handleListProxyPools,
    handleCreateProxyPool,
    handleUpdateProxyPool,
    handleDeleteProxyPool,
    handleTestProxyPool,
    handleUsageStats,
    handleUsageHistory,
    handleUsageLogs,
  };
}
