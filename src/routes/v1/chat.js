// OCRouter — /v1/chat/completions, /v1/responses, /v1/messages handler.
import { OpenCodeExecutor } from "../../../open-sse/executors/opencode.js";
import { FORMATS } from "../../../open-sse/translator/formats.js";
import { translateRequest, needsTranslation } from "../../../open-sse/translator/index.js";
import { isMuseSparkModel } from "../../../open-sse/providers/models/helpers.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../../open-sse/utils/stream.js";
import { takeRenamedToolNames, restoreToolNames } from "../../../open-sse/utils/opencodeFingerprint.js";
import { resolveSessionId } from "../../../open-sse/utils/sessionManager.js";
import { parseUpstreamError } from "../../../open-sse/utils/error.js";
import { convertResponsesStreamToJson } from "../../../open-sse/transformer/streamToJsonConverter.js";
import { getDisabledModels } from "../../lib/db/repos/disabledModelsRepo.js";
import {
  PROVIDER_ID,
  PROVIDER_ALIAS,
  sendJson,
  sendOpenAiError,
  parseModel,
  baseModelId,
  upstreamFormatFor,
  authenticateApiKey,
  isDisabledModel,
  keyAllowsModel,
  resolveOpencodeConnection,
  resolveConnectionProxy,
  recordUsage,
} from "./helpers.js";
import {
  parseSSEToOpenAIResponse,
  aggregateClaudeSSE,
  convertJsonBody,
  usageFromBody,
} from "./converters.js";

export function handleV1Chat(sourceFormat, endpoint) {
  return async (req, res, ctx) => {
    const keyRow = await authenticateApiKey(req, res);
    if (!keyRow) return;
    const start = Date.now();
    const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const model = parseModel(body.model);
    const record = (statusCode, tokens = null, connectionId = null, error = null) =>
      recordUsage({ keyRow, connectionId, model, endpoint, statusCode, latencyMs: Date.now() - start, tokens, error });

    if (!model) {
      record(400, null, null, "Missing model");
      return sendOpenAiError(res, 400, "Missing model");
    }

    const disabled = await getDisabledModels().catch(() => ({}));
    if (isDisabledModel(disabled, model)) {
      const msg = `The model '${PROVIDER_ALIAS}/${baseModelId(model)}' does not exist or is disabled`;
      record(404, null, null, msg);
      return sendOpenAiError(res, 404, msg);
    }
    if (!keyAllowsModel(keyRow, model)) {
      const msg = `API key is not allowed to use model '${PROVIDER_ALIAS}/${baseModelId(model)}'`;
      record(403, null, null, msg);
      return sendOpenAiError(res, 403, msg);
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
      let translatedBody;
      try {
        translatedBody = translateRequest(
          sourceFormat, upstreamFormat, baseModelId(model), body, true,
          credentials, PROVIDER_ID, null, [], conn.id, null
        );
      } catch (e) {
        const msg = `Failed to translate request: ${e.message}`;
        record(400, null, conn.id, msg);
        return sendOpenAiError(res, 400, msg);
      }
      if (!translatedBody || typeof translatedBody !== "object") {
        record(400, null, conn.id, "Failed to translate request");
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

      let toolNameMap = toolNameMapFromTranslator ? new Map(toolNameMapFromTranslator) : null;
      const renamed = takeRenamedToolNames(translatedBody);
      if (renamed?.size) toolNameMap = new Map([...(toolNameMap || []), ...renamed]);

      if (!response.ok) {
        const { statusCode: upStatus, message } = await parseUpstreamError(response, executor);
        statusCode = upStatus || 502;
        record(statusCode, null, conn.id, message);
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

      if (contentType.includes("application/json")) {
        let upstreamBody;
        try {
          upstreamBody = await response.json();
        } catch {
          record(502, null, conn.id, "Invalid JSON response from upstream");
          return sendOpenAiError(res, 502, "Invalid JSON response from upstream");
        }
        const converted = restoreToolNames(
          convertJsonBody(upstreamBody, upstreamFormat, sourceFormat), toolNameMap
        );
        record(200, usageFromBody(converted) || usageFromBody(upstreamBody), conn.id);
        return sendJson(res, 200, converted);
      }

      if (!response.body) {
        record(502, null, conn.id, "Empty response from upstream");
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
        record(502, null, conn.id, "Invalid SSE response for non-streaming request");
        return sendOpenAiError(res, 502, "Invalid SSE response for non-streaming request");
      }
      if (converted.error) {
        const upStatus = Number(converted.error.status);
        const code = Number.isInteger(upStatus) && upStatus >= 400 && upStatus <= 599 ? upStatus : 502;
        const msg = converted.error.message || "Upstream SSE stream failed";
        record(code, null, conn.id, msg);
        return sendOpenAiError(res, code, msg);
      }
      const usage = usageFromBody(converted);
      converted = restoreToolNames(converted, toolNameMap);
      record(200, usage, conn.id);
      return sendJson(res, 200, converted);
    } catch (e) {
      if (e?.name === "AbortError") {
        if (!res.headersSent) return sendOpenAiError(res, 499, "Request aborted");
        return;
      }
      console.error(`[v1] ${endpoint} failed:`, e?.message || e);
      if (!res.headersSent) {
        const msg = e?.message || "Bad gateway";
        record(502, null, conn.id, msg);
        return sendOpenAiError(res, 502, msg);
      }
      if (!res.writableEnded) res.end();
    } finally {
      res.off("close", onClientClose);
    }
  };
}
