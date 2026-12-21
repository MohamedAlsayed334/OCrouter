// OCRouter — Admin API handlers: usage stats, history, and logs.
import { getAdapter } from "../../lib/db/driver.js";
import { parseJson } from "../../lib/db/helpers/jsonCol.js";
import { parseModel, baseModelId } from "../v1/index.js";
import {
  sendJson,
  maskSecret,
  parseRange,
  rangeCutoffIso,
  localDateKey,
} from "./helpers.js";

function computePercentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1));
  return Math.round(sortedValues[idx]);
}

export function createUsageHandlers() {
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
    const latencies = [];
    const byModel = {};
    const byEndpoint = {};

    for (const r of rows) {
      const prompt = Number(r.promptTokens) || 0;
      const completion = Number(r.completionTokens) || 0;
      const meta = parseJson(r.meta, {}) || {};
      const latency = Number(meta.latencyMs);
      const hasLatency = Number.isFinite(latency) && latency >= 0;
      const isOk = r.status === "ok";

      totalRequests++;
      if (isOk) successCount++;
      else errorCount++;
      totalPromptTokens += prompt;
      totalCompletionTokens += completion;
      if (hasLatency) {
        latencySum += latency;
        latencyCount++;
        latencies.push(latency);
      }

      if (r.model) {
        const m = (byModel[r.model] ??= {
          model: r.model,
          requests: 0,
          success: 0,
          errors: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          _latencySum: 0,
          _latencyCount: 0,
        });
        m.requests++;
        if (isOk) m.success++; else m.errors++;
        m.promptTokens += prompt;
        m.completionTokens += completion;
        m.totalTokens += prompt + completion;
        if (hasLatency) {
          m._latencySum += latency;
          m._latencyCount++;
        }
      }

      if (r.endpoint) {
        const ep = (byEndpoint[r.endpoint] ??= {
          endpoint: r.endpoint,
          requests: 0,
          success: 0,
          errors: 0,
          totalTokens: 0,
          _latencySum: 0,
          _latencyCount: 0,
        });
        ep.requests++;
        if (isOk) ep.success++; else ep.errors++;
        ep.totalTokens += prompt + completion;
        if (hasLatency) {
          ep._latencySum += latency;
          ep._latencyCount++;
        }
      }
    }

    latencies.sort((a, b) => a - b);

    sendJson(res, 200, {
      range,
      totalRequests,
      successCount,
      errorCount,
      totalPromptTokens,
      totalCompletionTokens,
      totalTokens: totalPromptTokens + totalCompletionTokens,
      avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
      p95LatencyMs: computePercentile(latencies, 95),
      byModel: Object.values(byModel)
        .map(({ _latencySum, _latencyCount, ...rest }) => ({
          ...rest,
          avgLatencyMs: _latencyCount > 0 ? Math.round(_latencySum / _latencyCount) : 0,
        }))
        .sort((a, b) => b.requests - a.requests),
      byEndpoint: Object.values(byEndpoint)
        .map(({ _latencySum, _latencyCount, ...rest }) => ({
          ...rest,
          avgLatencyMs: _latencyCount > 0 ? Math.round(_latencySum / _latencyCount) : 0,
        }))
        .sort((a, b) => b.requests - a.requests),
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
        error: meta.error || meta.errorMessage || null,
      };
    });

    sendJson(res, 200, { logs, total, limit, offset });
  }

  return {
    handleUsageStats,
    handleUsageHistory,
    handleUsageLogs,
  };
}
