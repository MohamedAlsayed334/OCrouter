// OCRouter — Admin API handlers: OpenCode models & model test runner.
import { getApiKeys } from "../../lib/db/repos/apiKeysRepo.js";
import { getProviderConnections } from "../../lib/db/repos/connectionsRepo.js";
import {
  getDisabledModels,
  disableModels,
  enableModels,
} from "../../lib/db/repos/disabledModelsRepo.js";
import {
  PROVIDER_ID,
  PROVIDER_ALIAS,
  parseModel,
  baseModelId,
  keyAllowsModel,
  fetchLiveOpencodeModels,
} from "../v1/index.js";
import { sendJson, sendError } from "./helpers.js";

export function createModelHandlers({ host, port }) {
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

  return {
    handleGetModels,
    handleUpdateModels,
    handleTestModel,
  };
}
