// OCRouter — /v1/models handler and live OpenCode model catalog fetch.
import { PROVIDERS } from "../../../open-sse/config/providers.js";
import { getProviderConnections } from "../../lib/db/repos/connectionsRepo.js";
import { getDisabledModels } from "../../lib/db/repos/disabledModelsRepo.js";
import {
  PROVIDER_ID,
  PROVIDER_ALIAS,
  parseModel,
  sendJson,
  sendOpenAiError,
  authenticateApiKey,
  isDisabledModel,
  keyAllowsModel,
  recordUsage,
} from "./helpers.js";

const KNOWN_FREE = new Set(["big-pickle"]);
const DEAD_MODELS = new Set(["deepseek-v4-flash-free"]);

export async function fetchLiveOpencodeModels() {
  const url = `${PROVIDERS.opencode?.baseUrl || "https://opencode.ai"}/zen/v1/models`;
  const res = await fetch(url, {
    headers: { "x-opencode-client": "desktop" },
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const raw = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
  return raw
    .filter((m) => {
      const id = m?.id || m?.name;
      return typeof id === "string" && (id.endsWith("-free") || KNOWN_FREE.has(id)) && !DEAD_MODELS.has(id);
    })
    .map((m) => ({ id: m.id || m.name }));
}

export async function handleV1Models(req, res) {
  const keyRow = await authenticateApiKey(req, res);
  if (!keyRow) return;
  const start = Date.now();
  try {
    const disabled = await getDisabledModels().catch(() => ({}));
    // Explicit per-connection model allow-list wins over the live catalog
    // (mirrors the original models route).
    let modelIds = null;
    const connections = await getProviderConnections({ provider: PROVIDER_ID, isActive: true }).catch(() => []);
    const enabled = connections
      .flatMap((c) => (Array.isArray(c.providerSpecificData?.enabledModels) ? c.providerSpecificData.enabledModels : []))
      .filter((id) => typeof id === "string" && id.trim());
    if (enabled.length) {
      modelIds = enabled;
    } else {
      const live = await fetchLiveOpencodeModels().catch(() => null);
      modelIds = live ? live.map((m) => m.id) : [];
    }

    const seen = new Set();
    const data = [];
    for (const rawId of modelIds) {
      const id = parseModel(rawId);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (isDisabledModel(disabled, id)) continue;
      if (!keyAllowsModel(keyRow, id)) continue;
      data.push({ id: `${PROVIDER_ALIAS}/${id}`, object: "model", owned_by: PROVIDER_ALIAS });
    }
    sendJson(res, 200, { object: "list", data });
    recordUsage({
      keyRow, connectionId: null, model: null, endpoint: "/v1/models",
      statusCode: 200, latencyMs: Date.now() - start, tokens: null,
    });
  } catch (e) {
    recordUsage({
      keyRow, connectionId: null, model: null, endpoint: "/v1/models",
      statusCode: 500, latencyMs: Date.now() - start, tokens: null,
    });
    sendOpenAiError(res, 500, e.message || "internal server error");
  }
}
