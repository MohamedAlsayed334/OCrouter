// OCRouter — Non-streaming SSE aggregation & JSON format converters for /v1.
import { convertResponsesStreamToJson } from "../../../open-sse/transformer/streamToJsonConverter.js";
import { openAICompletionToClaudeMessage } from "../../../open-sse/translator/concerns/claudeMessage.js";
import { extractReasoningText } from "../../../open-sse/translator/concerns/reasoning.js";
import { FORMATS } from "../../../open-sse/translator/formats.js";
import { baseModelId } from "./helpers.js";

export function parseSSEToOpenAIResponse(rawSSE, fallbackModel) {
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

export function aggregateClaudeSSE(rawSSE) {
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

export function convertJsonBody(upstreamBody, upstreamFormat, sourceFormat) {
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

export function usageFromBody(body) {
  const u = body?.usage;
  if (!u || typeof u !== "object") return null;
  return {
    prompt_tokens: u.prompt_tokens ?? u.input_tokens ?? 0,
    completion_tokens: u.completion_tokens ?? u.output_tokens ?? 0,
    total_tokens: u.total_tokens ?? ((u.prompt_tokens ?? u.input_tokens ?? 0) + (u.completion_tokens ?? u.output_tokens ?? 0)),
  };
}
