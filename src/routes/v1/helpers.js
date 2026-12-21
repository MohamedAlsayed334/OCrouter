// OCRouter — OpenCode routing helpers for /v1.
import { OpenCodeExecutor } from "../../../open-sse/executors/opencode.js";
import { FORMATS } from "../../../open-sse/translator/formats.js";
import { isMuseSparkModel } from "../../../open-sse/providers/models/helpers.js";
import { buildErrorBody } from "../../../open-sse/utils/error.js";
import { getApiKeyByKey } from "../../lib/db/repos/apiKeysRepo.js";
import { getProviderConnections } from "../../lib/db/repos/connectionsRepo.js";
import { getProxyPoolById } from "../../lib/db/repos/proxyPoolsRepo.js";
import { getSettings } from "../../lib/db/repos/settingsRepo.js";
import { saveRequestUsage } from "../../lib/db/repos/usageRepo.js";
import { PROVIDERS } from "../../../open-sse/config/providers.js";

if (process.env.OPENCODE_BASE_URL) {
  PROVIDERS.opencode.baseUrl = process.env.OPENCODE_BASE_URL.replace(/\/$/, "");
}

export const PROVIDER_ID = "opencode";
export const PROVIDER_ALIAS = "oc";

const RESPONSES_MODELS = new Set([
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor-free",
]);
const MESSAGES_MODELS = new Set(["union-alpha"]);

export function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "access-control-allow-origin": "*",
    ...extraHeaders,
  });
  res.end(body);
}

export function sendOpenAiError(res, status, message, code = "") {
  sendJson(res, status, buildErrorBody(status, message));
}

export function parseModel(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let m = raw.trim();
  for (const p of [`${PROVIDER_ALIAS}/`, `${PROVIDER_ID}/`]) {
    if (m.toLowerCase().startsWith(p)) {
      m = m.slice(p.length);
      break;
    }
  }
  return m || null;
}

export function baseModelId(model) {
  return String(model || "").replace(/\([^()]+\)\s*$/, "").trim();
}

export function upstreamFormatFor(model) {
  const base = baseModelId(model);
  if (RESPONSES_MODELS.has(base) || isMuseSparkModel(base)) return FORMATS.OPENAI_RESPONSES;
  if (MESSAGES_MODELS.has(base)) return FORMATS.CLAUDE;
  return FORMATS.OPENAI;
}

export function extractApiKey(req) {
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const key = auth.slice(7).trim();
    if (key) return key;
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) return xApiKey.trim();
  return null;
}

export async function authenticateApiKey(req, res) {
  const presented = extractApiKey(req);
  if (!presented) {
    sendOpenAiError(res, 401, "Missing API key");
    return null;
  }
  let keyRow = null;
  try {
    keyRow = await getApiKeyByKey(presented);
  } catch {
    keyRow = null;
  }
  if (!keyRow || !keyRow.isActive) {
    sendOpenAiError(res, 401, "Invalid API key");
    return null;
  }
  if (keyRow.expiresAt && new Date(keyRow.expiresAt).getTime() <= Date.now()) {
    sendOpenAiError(res, 401, "Invalid API key");
    return null;
  }
  return keyRow;
}

function normalizeModelKey(raw) {
  return baseModelId(parseModel(raw) || raw).toLowerCase();
}

export function isDisabledModel(disabledByAlias, model) {
  const base = normalizeModelKey(model);
  if (!base) return false;
  for (const alias of [PROVIDER_ALIAS, PROVIDER_ID]) {
    const list = disabledByAlias?.[alias];
    if (Array.isArray(list) && list.some((entry) => normalizeModelKey(entry) === base)) {
      return true;
    }
  }
  return false;
}

export function keyAllowsModel(keyRow, model) {
  const access = keyRow?.access;
  if (!access?.restricted) return true;
  const bare = baseModelId(model).toLowerCase();
  const full = `${PROVIDER_ALIAS}/${bare}`;
  const allow = (access.allow || []).map((e) => String(e).trim().toLowerCase());
  return allow.includes(bare) || allow.includes(full) || allow.includes(`${PROVIDER_ID}/${bare}`);
}

export async function resolveOpencodeConnection() {
  let connections = [];
  try {
    connections = await getProviderConnections({ provider: PROVIDER_ID, isActive: true });
  } catch {
    connections = [];
  }
  if (connections.length) return connections[0];
  return {
    id: "noauth",
    provider: PROVIDER_ID,
    authType: "oauth",
    name: "Public",
    accessToken: "public",
    isActive: true,
    providerSpecificData: {},
  };
}

export async function resolveConnectionProxy(conn) {
  const psd = conn?.providerSpecificData || {};
  let poolId = typeof psd.proxyPoolId === "string" ? psd.proxyPoolId.trim() : "";
  if (poolId === "__none__") poolId = "";
  if (!poolId && conn?.id === "noauth") {
    try {
      const settings = await getSettings();
      poolId = settings?.providerStrategies?.[PROVIDER_ID]?.proxyPoolId || "";
    } catch {}
  }

  if (poolId) {
    const pool = await getProxyPoolById(poolId).catch(() => null);
    const proxyUrl = typeof pool?.proxyUrl === "string" ? pool.proxyUrl.trim() : "";
    if (pool && pool.isActive === true && proxyUrl) {
      if (["vercel", "cloudflare", "deno", "netlify"].includes(pool.type)) {
        return {
          connectionProxyEnabled: false,
          connectionProxyUrl: "",
          connectionNoProxy: pool.noProxy || "",
          vercelRelayUrl: proxyUrl,
          proxyPoolId: pool.id,
          strictProxy: pool.strictProxy === true,
        };
      }
      return {
        connectionProxyEnabled: true,
        connectionProxyUrl: proxyUrl,
        connectionNoProxy: pool.noProxy || "",
        vercelRelayUrl: "",
        proxyPoolId: pool.id,
        strictProxy: pool.strictProxy === true,
      };
    }
  }

  return {
    connectionProxyEnabled: psd.connectionProxyEnabled === true,
    connectionProxyUrl: typeof psd.connectionProxyUrl === "string" ? psd.connectionProxyUrl : "",
    connectionNoProxy: typeof psd.connectionNoProxy === "string" ? psd.connectionNoProxy : "",
    vercelRelayUrl: typeof psd.vercelRelayUrl === "string" ? psd.vercelRelayUrl : "",
    proxyPoolId: poolId || null,
    strictProxy: psd.strictProxy === true,
  };
}

export function recordUsage({ keyRow, connectionId, model, endpoint, statusCode, latencyMs, tokens, error }) {
  const t = tokens && typeof tokens === "object" ? tokens : {};
  const prompt = t.prompt_tokens ?? t.input_tokens ?? 0;
  const completion = t.completion_tokens ?? t.output_tokens ?? 0;
  const entry = {
    timestamp: new Date().toISOString(),
    provider: PROVIDER_ID,
    model: model || null,
    connectionId: connectionId || null,
    apiKey: keyRow?.key || null,
    endpoint: endpoint || null,
    status: statusCode >= 200 && statusCode < 300 ? "ok" : "error",
    tokens: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      input_tokens: prompt,
      output_tokens: completion,
      ...(t.total_tokens ? { total_tokens: t.total_tokens } : {}),
    },
    meta: {
      apiKeyId: keyRow?.id || null,
      apiKeyName: keyRow?.name || null,
      statusCode,
      latencyMs,
      ...(error ? { error: String(error).slice(0, 1000) } : {}),
    },
  };
  Promise.resolve()
    .then(() => saveRequestUsage(entry))
    .catch(() => {});
}
