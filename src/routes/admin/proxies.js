// OCRouter — Admin API handlers: proxy pools & connectivity test.
import net from "node:net";
import { getSettings, updateSettings } from "../../lib/db/repos/settingsRepo.js";
import { PROVIDER_ID } from "../v1/index.js";
import {
  getProviderConnections,
  updateProviderConnection,
} from "../../lib/db/repos/connectionsRepo.js";
import {
  getProxyPools,
  getProxyPoolById,
  createProxyPool,
  updateProxyPool,
  deleteProxyPool,
} from "../../lib/db/repos/proxyPoolsRepo.js";
import {
  sendJson,
  sendError,
  serializePool,
  buildProxyUrlFromInput,
  safeResetTlsSessions,
  DEFAULT_PROXY_TEST_URL,
  DEFAULT_PROXY_TEST_TIMEOUT_MS,
} from "./helpers.js";

export function createProxyHandlers() {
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

  return {
    handleListProxyPools,
    handleCreateProxyPool,
    handleUpdateProxyPool,
    handleDeleteProxyPool,
    handleTestProxyPool,
  };
}
