// OCRouter — Admin API handlers: endpoint discovery & API keys.
import { getAdapter } from "../../lib/db/driver.js";
import { getProviderConnections } from "../../lib/db/repos/connectionsRepo.js";
import { PROVIDERS } from "../../../open-sse/config/providers.js";
import { PROVIDER_ID, PROVIDER_ALIAS } from "../v1/index.js";
import {
  getApiKeys,
  getApiKeyById,
  createApiKey,
  updateApiKey,
  deleteApiKey,
} from "../../lib/db/repos/apiKeysRepo.js";
import {
  sendJson,
  sendError,
  getMachineId,
  serializeKey,
  validateAccess,
  validateExpiresAt,
} from "./helpers.js";

export function createKeyHandlers({ host, port }) {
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

  return {
    handleGetEndpoint,
    handleListKeys,
    handleRevealKey,
    handleCreateKey,
    handleUpdateKey,
    handleDeleteKey,
  };
}
