// OCRouter slim — OpenCode routing for /v1 (Session 2).
//
// Wire convention mirrors the original gateway:
//   client format (/v1/chat/completions=openai, /v1/responses=openai-responses,
//   /v1/messages=claude) --translateRequest--> upstream lane format
//   --OpenCodeExecutor (TLS impersonation via opencodeTlsFetch)--> opencode.ai
//   upstream SSE --translateResponse (utils/stream.js)--> client SSE/JSON.
// The upstream lane is chosen by model exactly like the executor's buildUrl():
// muse-spark/gpt responses models -> /inference/v1/responses, union-alpha ->
// /inference/v1/messages, everything else -> /inference/v1/chat/completions.
//
// Every /v1 route is gated by an active API key (Bearer or x-api-key) from
// apiKeysRepo. There is deliberately no background token-refresh scheduler:
// OpenCode connections are no-auth/public on the free lane.
import { OpenCodeExecutor } from "./open-sse/executors/opencode.js";
import { FORMATS } from "./open-sse/translator/formats.js";
import { translateRequest, needsTranslation } from "./open-sse/translator/index.js";
import { extractReasoningText } from "./open-sse/translator/concerns/reasoning.js";
import { openAICompletionToClaudeMessage } from "./open-sse/translator/concerns/claudeMessage.js";
import { isMuseSparkModel } from "./open-sse/providers/models/helpers.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "./open-sse/utils/stream.js";
import { takeRenamedToolNames, restoreToolNames } from "./open-sse/utils/opencodeFingerprint.js";
import { resolveSessionId } from "./open-sse/utils/sessionManager.js";
import { parseUpstreamError, buildErrorBody } from "./open-sse/utils/error.js";
import { convertResponsesStreamToJson } from "./open-sse/transformer/streamToJsonConverter.js";
import { getApiKeyByKey } from "./src/lib/db/repos/apiKeysRepo.js";
import { getProviderConnections } from "./src/lib/db/repos/connectionsRepo.js";
import { getDisabledModels } from "./src/lib/db/repos/disabledModelsRepo.js";
import { getProxyPoolById, getProxyPools } from "./src/lib/db/repos/proxyPoolsRepo.js";
import { getSettings } from "./src/lib/db/repos/settingsRepo.js";
import { saveRequestUsage } from "./src/lib/db/repos/usageRepo.js";

import { PROVIDERS } from "./open-sse/config/providers.js";

// Optional upstream override (local/mock OpenCode-compatible endpoints).
// Unset in production: the registry baseUrl (https://opencode.ai) is used and
// traffic goes through the TLS-impersonating client.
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

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "access-control-allow-origin": "*",
    ...extraHeaders,
  });
  res.end(body);
}

function sendOpenAiError(res, status, message, code = "") {
  sendJson(res, status, buildErrorBody(status, message));
}

// Strip a leading oc/ or opencode/ provider prefix and any (thinking) suffix
// is left intact for the executor/translator, which both handle it.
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

// Upstream lane format for a model — mirrors OpenCodeExecutor.buildUrl().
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

// Validate the presented key against active (non-expired) apiKeys.
// On failure writes the 401 OpenAI-style error and returns null.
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
  // getApiKeyByKey returns expiresAt; validateApiKey() also checks expiry, but
  // rowToKey keeps the field — treat an expired key as invalid here too.
  if (keyRow.expiresAt && new Date(keyRow.expiresAt).getTime() <= Date.now()) {
    sendOpenAiError(res, 401, "Invalid API key");
    return null;
  }
  return keyRow;
}

function normalizeModelKey(raw) {
  return baseModelId(parseModel(raw) || raw).toLowerCase();
}

function isDisabledModel(disabledByAlias, model) {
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

// ---------------------------------------------------------------------------
// Connection + proxy resolution
// ---------------------------------------------------------------------------
// First active OpenCode connection (fill-first by priority, as the original
// gateway's default strategy). With none configured, fall back to the virtual
// no-auth public connection the original injects for the free lane.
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

// Mirror of the original resolveConnectionProxyConfig priority (pool > legacy
// > none), trimmed to what the slim executor path consumes. Relay-type pools
// (vercel/cloudflare/deno/netlify) map to vercelRelayUrl, which proxyFetch
// already understands.
export async function resolveConnectionProxy(conn) {
  const psd = conn?.providerSpecificData || {};
  let poolId = typeof psd.proxyPoolId === "string" ? psd.proxyPoolId.trim() : "";
  if (poolId === "__none__") poolId = "";
  // The virtual no-auth connection may inherit a pool from provider strategies.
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

// ---------------------------------------------------------------------------
// Usage recording (async, never blocks the response stream)
// ---------------------------------------------------------------------------
function recordUsage({ keyRow, connectionId, model, endpoint, statusCode, latencyMs, tokens }) {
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
    },
  };
  // Fire-and-forget: usageRepo.saveRequestUsage already swallows DB errors.
  Promise.resolve()
    .then(() => saveRequestUsage(entry))
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Non-streaming aggregation helpers.
// parseSSEToOpenAIResponse is adapted from open-sse/handlers/chatCore/
// sseToJsonHandler.js (same OpenCode-only cases); the JSON converters are
// adapted from chatCore/nonStreamingHandler.js translateNonStreamingResponse.
// ---------------------------------------------------------------------------
function parseSSEToOpenAIResponse(rawSSE, fallbackModel) {
  const chunks = [];
  let streamError = null;
  for (const line of String(rawSSE || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const chunk = JSON.parse(payload);
      if (chunk?.error) streamError = chunk.error;
      else chunks.push(chunk);
    } catch { /* ignore malformed lines */ }
  }
  if (streamError) return { error: streamError };
  if (chunks.length === 0) return null;

  const first = chunks[0];
  const contentParts = [];
  const reasoningParts = [];
  const toolCallMap = new Map();
  let finishReason = "stop";
  let usage = null;
  for (const chunk of chunks) {
    const choice = chunk?.choices?.[0];
    const delta = choice?.delta || {};
    if (typeof delta.content === "string" && delta.content.length > 0) contentParts.push(delta.content);
    const reasoningText = extractReasoningText(delta);
    if (reasoningText.length > 0) reasoningParts.push(reasoningText);
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (chunk?.usage && typeof chunk.usage === "object") usage = chunk.usage;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        if (!toolCallMap.has(idx)) {
          toolCallMap.set(idx, { id: tc.id || "", type: "function", function: { name: "", arguments: "" } });
        }
        const existing = toolCallMap.get(idx);
        if (tc.id) existing.id = tc.id;
        if (tc.function?.name) existing.function.name += tc.function.name;
        if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
      }
    }
  }
  const message = { role: "assistant", content: contentParts.join("") || (toolCallMap.size > 0 ? null : "") };
  if (reasoningParts.length > 0) message.reasoning_content = reasoningParts.join("");
  if (toolCallMap.size > 0) {
    message.tool_calls = [...toolCallMap.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc);
  }
  const result = {
    id: first.id || `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: first.created || Math.floor(Date.now() / 1000),
    model: first.model || fallbackModel || "unknown",
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (usage) result.usage = usage;
  return result;
}

function aggregateClaudeSSE(rawSSE) {
  let message = null;
  const blocks = new Map();
  let streamError = null;
  for (const line of String(rawSSE || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let ev;
    try { ev = JSON.parse(payload); } catch { continue; }
    if (ev?.error) { streamError = ev.error; continue; }
    if (ev.type === "message_start" && ev.message) {
      message = { ...ev.message, content: [] };
    } else if (ev.type === "content_block_start" && ev.content_block) {
      blocks.set(ev.index, { ...ev.content_block, _json: "" });
    } else if (ev.type === "content_block_delta") {
      const block = blocks.get(ev.index);
      const d = ev.delta || {};
      if (block && d.type === "text_delta") block.text = (block.text || "") + (d.text || "");
      else if (block && d.type === "thinking_delta") block.thinking = (block.thinking || "") + (d.thinking || "");
      else if (block && d.type === "input_json_delta") block._json += d.partial_json || "";
    } else if (ev.type === "message_delta") {
      if (message && ev.delta?.stop_reason) message.stop_reason = ev.delta.stop_reason;
      if (message && ev.usage) message.usage = { ...(message.usage || {}), ...ev.usage };
    }
  }
  if (streamError) return { error: streamError };
  if (!message) return null;
  message.content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => {
    const { _json, ...rest } = b;
    if (rest.type === "tool_use") {
      try { rest.input = _json ? JSON.parse(_json) : rest.input || {}; } catch { rest.input = {}; }
    }
    return rest;
  });
  return message;
}

function chatCompletionToResponses(responseBody) {
  const choice = responseBody?.choices?.[0];
  if (!choice) return responseBody;
  const message = choice.message || {};
  const output = [];
  const reasoning = message.reasoning_content || message.reasoning;
  if (typeof reasoning === "string" && reasoning.length > 0) {
    output.push({ type: "reasoning", summary: [{ type: "summary_text", text: reasoning }] });
  }
  const text = typeof message.content === "string" ? message.content : "";
  if (text.length > 0) {
    output.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const tc of message.tool_calls || []) {
    const fn = tc.function || {};
    output.push({
      type: "function_call",
      id: `fc_${tc.id || ""}`,
      call_id: tc.id || "",
      name: fn.name || "",
      arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments || {}),
    });
  }
  const usage = responseBody.usage || {};
  return {
    id: `resp_${responseBody.id || ""}`.replace(/^resp_chatcmpl-/, "resp_"),
    object: "response",
    created_at: responseBody.created || Math.floor(Date.now() / 1000),
    model: responseBody.model || "unknown",
    status: "completed",
    background: false,
    error: null,
    output,
    usage: {
      input_tokens: usage.prompt_tokens || usage.input_tokens || 0,
      output_tokens: usage.completion_tokens || usage.output_tokens || 0,
      total_tokens: usage.total_tokens || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
    },
  };
}

function responsesToChatCompletion(responseBody) {
  if (responseBody?.object === "response" || Array.isArray(responseBody?.output)) {
    const textParts = [];
    const reasoningParts = [];
    const toolCalls = [];
    for (const item of responseBody.output || []) {
      if (item?.type === "message") {
        for (const c of item.content || []) {
          if (typeof c.text === "string") textParts.push(c.text);
        }
      } else if (item?.type === "reasoning") {
        for (const s of item.summary || []) {
          if (typeof s.text === "string") reasoningParts.push(s.text);
        }
      } else if (item?.type === "function_call") {
        toolCalls.push({
          id: item.call_id || item.id || "",
          type: "function",
          function: { name: item.name || "", arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {}) },
        });
      }
    }
    const message = { role: "assistant", content: textParts.join("") || (toolCalls.length ? null : "") };
    if (reasoningParts.length) message.reasoning_content = reasoningParts.join("");
    if (toolCalls.length) message.tool_calls = toolCalls;
    const usage = responseBody.usage || {};
    return {
      id: responseBody.id || `chatcmpl-${Date.now()}`,
      object: "chat.completion",
      created: responseBody.created_at || Math.floor(Date.now() / 1000),
      model: responseBody.model || "unknown",
      choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }],
      usage: {
        prompt_tokens: usage.input_tokens || 0,
        completion_tokens: usage.output_tokens || 0,
        total_tokens: usage.total_tokens || 0,
      },
    };
  }
  return responseBody;
}

function claudeToChatCompletion(responseBody) {
  if (responseBody?.choices || !Array.isArray(responseBody?.content)) return responseBody;
  let textContent = "";
  let thinkingContent = "";
  const toolCalls = [];
  for (const block of responseBody.content) {
    if (block.type === "text") textContent += block.text ?? "";
    else if (block.type === "thinking") thinkingContent += block.thinking || "";
    else if (block.type === "tool_use") {
      toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input || {}) } });
    }
  }
  const message = { role: "assistant" };
  if (textContent) message.content = textContent;
  if (thinkingContent) message.reasoning_content = thinkingContent;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  if (!message.content && !message.tool_calls) message.content = "";
  let finishReason = responseBody.stop_reason || "stop";
  if (finishReason === "end_turn") finishReason = "stop";
  if (finishReason === "tool_use") finishReason = "tool_calls";
  const result = {
    id: `chatcmpl-${responseBody.id || Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: responseBody.model || "unknown",
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (responseBody.usage) {
    result.usage = {
      prompt_tokens: responseBody.usage.input_tokens || 0,
      completion_tokens: responseBody.usage.output_tokens || 0,
      total_tokens: (responseBody.usage.input_tokens || 0) + (responseBody.usage.output_tokens || 0),
    };
  }
  return result;
}

// Convert an upstream-format JSON body into the client format (non-streaming
// JSON lane: upstream answered JSON instead of SSE).
function convertJsonBody(upstreamBody, upstreamFormat, sourceFormat) {
  if (upstreamFormat === sourceFormat) return upstreamBody;
  if (upstreamFormat === FORMATS.OPENAI) {
    if (sourceFormat === FORMATS.OPENAI_RESPONSES) return chatCompletionToResponses(upstreamBody);
    if (sourceFormat === FORMATS.CLAUDE) return openAICompletionToClaudeMessage(upstreamBody);
    return upstreamBody;
  }
  if (upstreamFormat === FORMATS.OPENAI_RESPONSES) {
    const chat = responsesToChatCompletion(upstreamBody);
    if (sourceFormat === FORMATS.CLAUDE) return openAICompletionToClaudeMessage(chat);
    return chat;
  }
  if (upstreamFormat === FORMATS.CLAUDE) {
    const chat = claudeToChatCompletion(upstreamBody);
    if (sourceFormat === FORMATS.OPENAI_RESPONSES) return chatCompletionToResponses(chat);
    return chat;
  }
  return upstreamBody;
}

function usageFromBody(body) {
  const u = body?.usage;
  if (!u || typeof u !== "object") return null;
  return {
    prompt_tokens: u.prompt_tokens ?? u.input_tokens ?? 0,
    completion_tokens: u.completion_tokens ?? u.output_tokens ?? 0,
    total_tokens: u.total_tokens ?? ((u.prompt_tokens ?? u.input_tokens ?? 0) + (u.completion_tokens ?? u.output_tokens ?? 0)),
  };
}

// ---------------------------------------------------------------------------
// GET /v1/models
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// POST /v1/{chat/completions,responses,messages}
// ---------------------------------------------------------------------------
export function handleV1Chat(sourceFormat, endpoint) {
  return async (req, res, ctx) => {
    const keyRow = await authenticateApiKey(req, res);
    if (!keyRow) return;
    const start = Date.now();
    const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const model = parseModel(body.model);
    const record = (statusCode, tokens = null, connectionId = null) =>
      recordUsage({ keyRow, connectionId, model, endpoint, statusCode, latencyMs: Date.now() - start, tokens });

    if (!model) {
      record(400);
      return sendOpenAiError(res, 400, "Missing model");
    }

    const disabled = await getDisabledModels().catch(() => ({}));
    if (isDisabledModel(disabled, model)) {
      record(404);
      return sendOpenAiError(res, 404, `The model '${PROVIDER_ALIAS}/${baseModelId(model)}' does not exist or is disabled`);
    }
    if (!keyAllowsModel(keyRow, model)) {
      record(403);
      return sendOpenAiError(res, 403, `API key is not allowed to use model '${PROVIDER_ALIAS}/${baseModelId(model)}'`);
    }

    const conn = await resolveOpencodeConnection();
    const proxy = await resolveConnectionProxy(conn);
    const upstreamFormat = upstreamFormatFor(model);
    const clientRequestedStreaming = body.stream === true;

    const credentials = {
      id: conn.id,
      connectionId: conn.id,
      connectionName: conn.displayName || conn.name || conn.email || conn.id,
      accessToken: conn.accessToken || "public",
      apiKey: conn.apiKey || null,
      refreshToken: conn.refreshToken || null,
      providerSpecificData: conn.providerSpecificData || {},
      rawHeaders: req.headers || {},
    };

    const abort = new AbortController();
    const onClientClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on("close", onClientClose);

    let statusCode = 502;
    try {
      // Translate client format -> upstream lane format.
      let translatedBody;
      try {
        translatedBody = translateRequest(
          sourceFormat, upstreamFormat, baseModelId(model), body, true,
          credentials, PROVIDER_ID, null, [], conn.id, null
        );
      } catch (e) {
        record(400, null, conn.id);
        return sendOpenAiError(res, 400, `Failed to translate request: ${e.message}`);
      }
      if (!translatedBody || typeof translatedBody !== "object") {
        record(400, null, conn.id);
        return sendOpenAiError(res, 400, "Failed to translate request");
      }
      const toolNameMapFromTranslator = translatedBody._toolNameMap || null;
      delete translatedBody._toolNameMap;
      const customToolNames = translatedBody._customToolNames || null;
      delete translatedBody._customToolNames;
      translatedBody.model = baseModelId(model);

      let providerSessionId = null;
      try {
        providerSessionId = resolveSessionId({ headers: req.headers, body, connectionId: conn.id, scope: PROVIDER_ID })?.sessionId || null;
      } catch { providerSessionId = null; }

      const executor = new OpenCodeExecutor();
      const { response } = await executor.execute({
        model: baseModelId(model),
        body: translatedBody,
        stream: true,
        clientRequestedStreaming,
        credentials,
        providerSessionId,
        clientTool: null,
        signal: abort.signal,
        proxyOptions: {
          connectionProxyEnabled: proxy.connectionProxyEnabled === true,
          connectionProxyUrl: proxy.connectionProxyUrl || "",
          connectionNoProxy: proxy.connectionNoProxy || "",
          vercelRelayUrl: proxy.vercelRelayUrl || "",
          proxyPoolId: proxy.proxyPoolId || null,
          strictProxy: proxy.strictProxy === true,
        },
      });

      // Fingerprint tool renames recorded by the executor's transformRequest.
      let toolNameMap = toolNameMapFromTranslator ? new Map(toolNameMapFromTranslator) : null;
      const renamed = takeRenamedToolNames(translatedBody);
      if (renamed?.size) toolNameMap = new Map([...(toolNameMap || []), ...renamed]);

      if (!response.ok) {
        const { statusCode: upStatus, message } = await parseUpstreamError(response, executor);
        statusCode = upStatus || 502;
        record(statusCode, null, conn.id);
        return sendOpenAiError(res, statusCode, message);
      }

      statusCode = 200;
      const onStreamComplete = (_content, usage) => {
        record(200, usage && typeof usage === "object" ? usage : null, conn.id);
      };

      const buildClientStream = () =>
        needsTranslation(upstreamFormat, sourceFormat)
          ? createSSETransformStreamWithLogger(
              upstreamFormat, sourceFormat, PROVIDER_ID, null, toolNameMap,
              baseModelId(model), conn.id, body, onStreamComplete,
              keyRow.key, customToolNames, credentials
            )
          : createPassthroughStreamWithLogger(
              PROVIDER_ID, null, baseModelId(model), conn.id, body,
              onStreamComplete, keyRow.key, toolNameMap
            );

      const contentType = (response.headers?.get?.("content-type") || "").toLowerCase();

      // Upstream answered JSON (rare on the forced-stream lane): convert directly.
      if (contentType.includes("application/json")) {
        let upstreamBody;
        try {
          upstreamBody = await response.json();
        } catch {
          record(502, null, conn.id);
          return sendOpenAiError(res, 502, "Invalid JSON response from upstream");
        }
        const converted = restoreToolNames(
          convertJsonBody(upstreamBody, upstreamFormat, sourceFormat), toolNameMap
        );
        record(200, usageFromBody(converted) || usageFromBody(upstreamBody), conn.id);
        return sendJson(res, 200, converted);
      }

      if (!response.body) {
        record(502, null, conn.id);
        return sendOpenAiError(res, 502, "Empty response from upstream");
      }

      const clientStream = response.body.pipeThrough(buildClientStream());

      if (clientRequestedStreaming) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "access-control-allow-origin": "*",
        });
        const reader = clientStream.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(Buffer.from(value))) {
              await new Promise((r) => res.once("drain", r));
            }
          }
        } catch (e) {
          if (!abort.signal.aborted) console.error(`[v1] stream error (${endpoint}):`, e.message);
        } finally {
          try { reader.releaseLock(); } catch {}
          if (!res.writableEnded) res.end();
        }
        return;
      }

      // Non-streaming client on a forced-stream lane: aggregate the client-
      // format SSE into a single JSON body.
      if (sourceFormat === FORMATS.OPENAI_RESPONSES) {
        const jsonBody = await convertResponsesStreamToJson(clientStream);
        const converted = restoreToolNames(jsonBody, toolNameMap);
        record(200, usageFromBody(converted), conn.id);
        return sendJson(res, 200, converted);
      }
      const reader = clientStream.getReader();
      const decoder = new TextDecoder();
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      let converted;
      if (sourceFormat === FORMATS.CLAUDE) {
        converted = aggregateClaudeSSE(text);
      } else {
        converted = parseSSEToOpenAIResponse(text, baseModelId(model));
      }
      if (!converted) {
        record(502, null, conn.id);
        return sendOpenAiError(res, 502, "Invalid SSE response for non-streaming request");
      }
      if (converted.error) {
        const upStatus = Number(converted.error.status);
        const code = Number.isInteger(upStatus) && upStatus >= 400 && upStatus <= 599 ? upStatus : 502;
        record(code, null, conn.id);
        return sendOpenAiError(res, code, converted.error.message || "Upstream SSE stream failed");
      }
      const usage = usageFromBody(converted);
      converted = restoreToolNames(converted, toolNameMap);
      record(200, usage, conn.id);
      return sendJson(res, 200, converted);
    } catch (e) {
      if (e?.name === "AbortError") {
        // Client disconnected; headers may not have been sent yet.
        if (!res.headersSent) return sendOpenAiError(res, 499, "Request aborted");
        return;
      }
      console.error(`[v1] ${endpoint} failed:`, e?.message || e);
      if (!res.headersSent) {
        record(502, null, conn.id);
        return sendOpenAiError(res, 502, e?.message || "Bad gateway");
      }
      if (!res.writableEnded) res.end();
    } finally {
      res.off("close", onClientClose);
    }
  };
}
