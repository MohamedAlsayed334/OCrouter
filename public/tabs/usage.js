// Usage tab: summary cards, CSS-only history chart, model/endpoint breakdown,
// paginated & filterable logs, manual Refresh button, and optional Auto-refresh toggle.

const RANGES = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "60d", label: "60d" },
  { value: "all", label: "All time" },
];

const INTERVALS = [
  { value: 5000, label: "5s" },
  { value: 10000, label: "10s" },
  { value: 30000, label: "30s" },
  { value: 60000, label: "60s" },
];

const PAGE_SIZE = 25;
const STORAGE_AUTO_KEY = "ocrouter_usage_autorefresh";
const STORAGE_INTERVAL_KEY = "ocrouter_usage_interval";

function readSavedAutoRefresh() {
  try {
    return localStorage.getItem(STORAGE_AUTO_KEY) === "true";
  } catch {
    return false;
  }
}

function readSavedInterval() {
  try {
    const val = Number(localStorage.getItem(STORAGE_INTERVAL_KEY));
    return INTERVALS.some((i) => i.value === val) ? val : 10000;
  } catch {
    return 10000;
  }
}

let state = {
  range: "7d",
  stats: null,
  history: [],
  logs: [],
  logsTotal: 0,
  offset: 0,
  modelFilter: "",
  statusFilter: "",
  loading: false,
  refreshing: false,
  lastUpdated: null,
  error: null,
  expandedLogId: null,
  autoRefresh: readSavedAutoRefresh(),
  refreshIntervalMs: readSavedInterval(),
};

let autoTimer = null;
let activeContainer = null;
let activeCtx = null;
let visibilityBound = false;

function stopAutoTimer() {
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
}

function startAutoTimer() {
  stopAutoTimer();
  if (!state.autoRefresh || !activeContainer || !activeCtx) return;
  autoTimer = setInterval(() => {
    if (!activeContainer || activeContainer.hidden || document.hidden) return;
    if (state.loading || state.refreshing) return;
    load(activeContainer, activeCtx, { silent: true });
  }, state.refreshIntervalMs);
}

function bindVisibilityOnce() {
  if (visibilityBound) return;
  visibilityBound = true;
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.autoRefresh && activeContainer && !activeContainer.hidden && !state.loading && !state.refreshing) {
      load(activeContainer, activeCtx, { silent: true });
    }
  });
}

function formatTime(date) {
  if (!date) return "";
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function renderChart(buckets, ui) {
  if (!buckets.length) {
    return `<div class="empty-state">No usage history in this range yet.</div>`;
  }
  const maxReq = Math.max(1, ...buckets.map((b) => Number(b.requests) || 0));
  const labelEvery = buckets.length > 16 ? Math.ceil(buckets.length / 10) : 1;

  return `
    <div class="bar-chart" role="img" aria-label="Request volume chart">
      ${buckets
        .map((b, idx) => {
          const total = Number(b.requests) || 0;
          const ok = Number(b.success) || 0;
          const err = Number(b.errors) || 0;
          const heightPct = total > 0 ? Math.max(4, Math.round((total / maxReq) * 100)) : 0;
          const okPct = total > 0 ? Math.round((ok / total) * 100) : 0;
          const errPct = total > 0 ? 100 - okPct : 0;
          const showLabel = idx % labelEvery === 0 || idx === buckets.length - 1;
          const tip = `${b.label}: ${total} req (${ok} ok, ${err} err) · ${ui.formatNumber(b.tokens || 0)} tokens`;
          return `
            <div class="bar-col" title="${ui.esc(tip)}">
              <div class="bar-stack" style="height:${heightPct}%">
                ${ok > 0 ? `<div class="bar-ok" style="height:${okPct}%"></div>` : ""}
                ${err > 0 ? `<div class="bar-err" style="height:${errPct}%"></div>` : ""}
              </div>
              <span class="bar-label">${showLabel ? ui.esc(b.label) : "&nbsp;"}</span>
            </div>
          `;
        })
        .join("")}
    </div>
    <div class="chart-legend">
      <span><span class="legend-dot" style="background:var(--accent)"></span>Success</span>
      <span><span class="legend-dot" style="background:var(--err)"></span>Error</span>
    </div>
  `;
}

function render(container, ctx) {
  const { ui } = ctx;
  const s = state.stats;
  const totalReq = Number(s?.totalRequests) || 0;
  const okCount = Number(s?.successCount) || 0;
  const errCount = Number(s?.errorCount) || 0;
  const successRate = totalReq > 0 ? `${((okCount / totalReq) * 100).toFixed(1)}%` : "—";
  const pageStart = state.logsTotal === 0 ? 0 : state.offset + 1;
  const pageEnd = Math.min(state.offset + state.logs.length, state.logsTotal);
  const hasPrev = state.offset > 0;
  const hasNext = state.offset + PAGE_SIZE < state.logsTotal;
  const isBusy = state.loading || state.refreshing;

  const modelOptions = Array.isArray(s?.byModel)
    ? s.byModel.map((m) => m.model).filter(Boolean)
    : [];

  let mainContent;
  if (state.loading && !s) {
    mainContent = `<div class="card"><div class="loading-state"><span class="spinner"></span><span>Loading usage data…</span></div></div>`;
  } else if (state.error) {
    mainContent = `<div class="alert alert-error">${ui.esc(state.error)}</div>`;
  } else {
    mainContent = `
      <div class="grid-stats">
        <div class="stat-card">
          <div class="stat-label">Total requests</div>
          <div class="stat-value">${ui.formatNumber(totalReq)}</div>
          <div class="stat-note">Range: ${ui.esc(state.range)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Success rate</div>
          <div class="stat-value">${ui.esc(successRate)}</div>
          <div class="stat-note">${ui.formatNumber(okCount)} ok · ${ui.formatNumber(errCount)} errors</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Total tokens</div>
          <div class="stat-value">${ui.formatNumber(s?.totalTokens || 0)}</div>
          <div class="stat-note">${ui.formatNumber(s?.totalPromptTokens || 0)} in · ${ui.formatNumber(s?.totalCompletionTokens || 0)} out</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Latency</div>
          <div class="stat-value">${ui.esc(ui.formatLatency(s?.avgLatencyMs))}</div>
          <div class="stat-note">Avg · p95 ${ui.esc(ui.formatLatency(s?.p95LatencyMs))}</div>
        </div>
      </div>

      <div class="card">
        <div class="card-header-row" style="margin-bottom:8px">
          <div>
            <h2 class="card-title">Request History</h2>
            <p class="card-subtitle">${state.range === "today" || state.range === "24h" ? "Hourly buckets" : "Daily buckets"}${state.lastUpdated ? ` · Updated ${ui.esc(formatTime(state.lastUpdated))}` : ""}</p>
          </div>
          ${
            state.autoRefresh
              ? `<span class="badge badge-ok live-badge"><span class="live-dot" aria-hidden="true"></span>Live · ${ui.esc(state.refreshIntervalMs / 1000)}s</span>`
              : ""
          }
        </div>
        ${renderChart(state.history, ui)}
      </div>

      <div class="grid-2">
        <div class="card">
          <h2 class="card-title">By Model</h2>
          ${
            Array.isArray(s?.byModel) && s.byModel.length
              ? `
                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Model</th>
                        <th class="td-num">Requests</th>
                        <th class="td-num">Errors</th>
                        <th class="td-num">Latency</th>
                        <th class="td-num">Tokens (in/out)</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${s.byModel
                        .map(
                          (m) => `
                        <tr>
                          <td><code class="mono">${ui.esc(m.model)}</code></td>
                          <td class="td-num">${ui.formatNumber(m.requests)}</td>
                          <td class="td-num">${ui.formatNumber(m.errors)}</td>
                          <td class="td-num muted">${ui.esc(ui.formatLatency(m.avgLatencyMs))}</td>
                          <td class="td-num" title="${ui.formatNumber(m.promptTokens || 0)} in · ${ui.formatNumber(m.completionTokens || 0)} out">${ui.formatNumber(m.totalTokens)} <span class="muted small">(${ui.formatNumber(m.promptTokens || 0)}/${ui.formatNumber(m.completionTokens || 0)})</span></td>
                        </tr>
                      `
                        )
                        .join("")}
                    </tbody>
                  </table>
                </div>
              `
              : `<div class="empty-state">No model data yet.</div>`
          }
        </div>

        <div class="card">
          <h2 class="card-title">By Endpoint</h2>
          ${
            Array.isArray(s?.byEndpoint) && s.byEndpoint.length
              ? `
                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Endpoint</th>
                        <th class="td-num">Requests</th>
                        <th class="td-num">Errors</th>
                        <th class="td-num">Tokens</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${s.byEndpoint
                        .map(
                          (ep) => `
                        <tr>
                          <td><code class="mono">${ui.esc(ep.endpoint)}</code></td>
                          <td class="td-num">${ui.formatNumber(ep.requests)}</td>
                          <td class="td-num">${ui.formatNumber(ep.errors)}</td>
                          <td class="td-num">${ui.formatNumber(ep.totalTokens)}</td>
                        </tr>
                      `
                        )
                        .join("")}
                    </tbody>
                  </table>
                </div>
              `
              : `<div class="empty-state">No endpoint data yet.</div>`
          }
        </div>
      </div>

      <div class="card">
        <div class="row-between" style="margin-bottom:12px">
          <div>
            <h2 class="card-title" style="margin:0">Recent Request Logs</h2>
            <p class="card-subtitle" style="margin:2px 0 0">Showing ${pageStart}–${pageEnd} of ${ui.formatNumber(state.logsTotal)}</p>
          </div>
          <div class="row">
            <input
              type="text"
              class="input input-sm"
              list="usage-model-suggestions"
              data-action="filter-model"
              placeholder="Filter model…"
              value="${ui.esc(state.modelFilter)}"
            />
            <datalist id="usage-model-suggestions">
              ${modelOptions.map((m) => `<option value="${ui.esc(m)}"></option>`).join("")}
            </datalist>
            <select class="select select-sm" data-action="filter-status" aria-label="Filter by status">
              <option value="" ${state.statusFilter === "" ? "selected" : ""}>All statuses</option>
              <option value="ok" ${state.statusFilter === "ok" ? "selected" : ""}>OK only</option>
              <option value="error" ${state.statusFilter === "error" ? "selected" : ""}>Errors only</option>
            </select>
            <button type="button" class="btn btn-sm" data-action="apply-filters">Apply</button>
          </div>
        </div>

        ${
          state.logs.length
            ? `
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Endpoint</th>
                      <th>Model</th>
                      <th>Key</th>
                      <th>Status</th>
                      <th class="td-num">Latency</th>
                      <th class="td-num">Tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${state.logs
                      .map((log) => {
                        const isErr = log.status !== "ok";
                        const hasDetail = isErr || Boolean(log.error);
                        const isExpanded = state.expandedLogId === log.id;
                        return `
                      <tr class="${hasDetail ? "log-row-expandable" : ""}" ${hasDetail ? `data-action="toggle-log" data-log-id="${ui.esc(log.id)}" title="Click to inspect error details"` : ""}>
                        <td class="muted" style="white-space:nowrap">${ui.esc(ui.formatDate(log.timestamp))}</td>
                        <td><code class="mono">${ui.esc(log.endpoint || "—")}</code></td>
                        <td><code class="mono">${ui.esc(log.model || "—")}</code></td>
                        <td>
                          ${log.apiKeyName ? ui.esc(log.apiKeyName) : `<code class="mono muted">${ui.esc(log.apiKeyMasked || "—")}</code>`}
                        </td>
                        <td>
                          <span class="badge ${isErr ? "badge-err" : "badge-ok"}">
                            ${ui.esc(log.status)}${log.statusCode ? ` ${ui.esc(log.statusCode)}` : ""}
                          </span>${hasDetail ? ` <span class="muted small">${isExpanded ? "▴" : "▾"}</span>` : ""}
                        </td>
                        <td class="td-num muted">${ui.esc(ui.formatLatency(log.latencyMs))}</td>
                        <td class="td-num" title="${ui.formatNumber(log.promptTokens || 0)} in · ${ui.formatNumber(log.completionTokens || 0)} out">${ui.formatNumber(log.totalTokens || 0)}</td>
                      </tr>
                      ${
                        hasDetail && isExpanded
                          ? `<tr class="log-detail-row"><td colspan="7"><div class="log-detail-box"><strong>Error detail:</strong> ${ui.esc(log.error || "No error message recorded for this request (older logs created before error capture won't include upstream messages).")}</div></td></tr>`
                          : ""
                      }
                    `;
                      })
                      .join("")}
                  </tbody>
                </table>
              </div>
              <div class="pagination">
                <span class="muted small">${pageStart}–${pageEnd} of ${ui.formatNumber(state.logsTotal)}</span>
                <div class="row">
                  <button type="button" class="btn btn-sm" data-action="prev-page" ${hasPrev ? "" : "disabled"}>Previous</button>
                  <button type="button" class="btn btn-sm" data-action="next-page" ${hasNext ? "" : "disabled"}>Next</button>
                </div>
              </div>
            `
            : `<div class="empty-state">No request logs match the current filters.</div>`
        }
      </div>
    `;
  }

  container.innerHTML = `
    <div class="section-header">
      <div>
        <h1>Usage</h1>
        <p>Request metrics, token counts, and logs.</p>
      </div>
      <div class="row usage-controls">
        <div class="quick-chips" role="group" aria-label="Quick filters">
          <button type="button" class="chip-btn ${state.range === "24h" ? "is-active" : ""}" data-action="quick-range" data-range="24h">24h</button>
          <button type="button" class="chip-btn ${state.range === "7d" ? "is-active" : ""}" data-action="quick-range" data-range="7d">7d</button>
          <button type="button" class="chip-btn chip-err ${state.statusFilter === "error" ? "is-active" : ""}" data-action="quick-errors">Errors only</button>
        </div>
        <select class="select select-sm" data-action="range" aria-label="Time range">
          ${RANGES.map((r) => `<option value="${r.value}" ${state.range === r.value ? "selected" : ""}>${r.label}</option>`).join("")}
        </select>
        <div class="auto-refresh-control">
          <label class="field-inline" title="Automatically refresh usage data while this tab is open">
            <span class="switch">
              <input type="checkbox" data-action="toggle-auto-refresh" ${state.autoRefresh ? "checked" : ""} />
              <span class="switch-track"></span>
            </span>
            <span>Auto-refresh</span>
          </label>
          <select
            class="select select-sm interval-select"
            data-action="refresh-interval"
            aria-label="Auto-refresh interval"
            ${state.autoRefresh ? "" : "disabled"}
          >
            ${INTERVALS.map((i) => `<option value="${i.value}" ${state.refreshIntervalMs === i.value ? "selected" : ""}>${i.label}</option>`).join("")}
          </select>
        </div>
        <button
          type="button"
          class="icon-btn"
          data-action="refresh"
          title="Refresh usage now"
          aria-label="Refresh usage now"
          ${isBusy ? "disabled" : ""}
        >
          ${isBusy ? `<span class="spinner spinner-sm"></span>` : ui.icons.refresh}
        </button>
      </div>
    </div>
    ${mainContent}
  `;

  bind(container, ctx);
}

async function fetchLogs(api) {
  const params = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String(state.offset),
  });
  if (state.modelFilter.trim()) params.set("model", state.modelFilter.trim());
  if (state.statusFilter) params.set("status", state.statusFilter);
  const res = await api.get(`/api/usage/logs?${params.toString()}`);
  state.logs = Array.isArray(res?.logs) ? res.logs : [];
  state.logsTotal = Number(res?.total) || 0;
}

function bind(container, ctx) {
  const { api, ui } = ctx;

  container.querySelector('[data-action="refresh"]')?.addEventListener("click", () => {
    load(container, ctx, { silent: Boolean(state.stats) });
  });

  container.querySelector('[data-action="range"]')?.addEventListener("change", (e) => {
    state.range = e.target.value;
    state.offset = 0;
    load(container, ctx);
  });

  container.querySelector('[data-action="toggle-auto-refresh"]')?.addEventListener("change", (e) => {
    state.autoRefresh = Boolean(e.target.checked);
    try { localStorage.setItem(STORAGE_AUTO_KEY, String(state.autoRefresh)); } catch {}
    if (state.autoRefresh) {
      startAutoTimer();
      ui.toast(`Auto-refresh enabled (every ${state.refreshIntervalMs / 1000}s)`, "ok");
    } else {
      stopAutoTimer();
      ui.toast("Auto-refresh disabled", "info");
    }
    render(container, ctx);
  });

  container.querySelector('[data-action="refresh-interval"]')?.addEventListener("change", (e) => {
    const val = Number(e.target.value);
    if (!INTERVALS.some((i) => i.value === val)) return;
    state.refreshIntervalMs = val;
    try { localStorage.setItem(STORAGE_INTERVAL_KEY, String(val)); } catch {}
    if (state.autoRefresh) startAutoTimer();
    render(container, ctx);
  });

  const applyFilters = async () => {
    const modelInput = container.querySelector('[data-action="filter-model"]');
    const statusSel = container.querySelector('[data-action="filter-status"]');
    state.modelFilter = modelInput ? modelInput.value : "";
    state.statusFilter = statusSel ? statusSel.value : "";
    state.offset = 0;
    try {
      await fetchLogs(api);
      render(container, ctx);
    } catch (err) {
      if (err?.status !== 401) ui.toast(err?.message || "Failed to filter logs", "err");
    }
  };

  container.querySelector('[data-action="apply-filters"]')?.addEventListener("click", applyFilters);
  container.querySelector('[data-action="filter-status"]')?.addEventListener("change", applyFilters);
  container.querySelector('[data-action="filter-model"]')?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyFilters();
    }
  });

  container.querySelector('[data-action="prev-page"]')?.addEventListener("click", async () => {
    state.offset = Math.max(0, state.offset - PAGE_SIZE);
    try {
      await fetchLogs(api);
      render(container, ctx);
    } catch (err) {
      if (err?.status !== 401) ui.toast(err?.message || "Failed to load page", "err");
    }
  });

  container.querySelectorAll('[data-action="quick-range"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.getAttribute("data-range");
      if (!next || state.range === next) return;
      state.range = next;
      state.offset = 0;
      load(container, ctx);
    });
  });

  container.querySelector('[data-action="quick-errors"]')?.addEventListener("click", async () => {
    state.statusFilter = state.statusFilter === "error" ? "" : "error";
    state.offset = 0;
    try {
      await fetchLogs(api);
      render(container, ctx);
    } catch (err) {
      if (err?.status !== 401) ui.toast(err?.message || "Failed to filter logs", "err");
    }
  });

  container.querySelectorAll('[data-action="toggle-log"]').forEach((row) => {
    row.addEventListener("click", () => {
      const id = Number(row.getAttribute("data-log-id"));
      state.expandedLogId = state.expandedLogId === id ? null : id;
      render(container, ctx);
    });
  });

  container.querySelector('[data-action="next-page"]')?.addEventListener("click", async () => {
    state.offset += PAGE_SIZE;
    try {
      await fetchLogs(api);
      render(container, ctx);
    } catch (err) {
      if (err?.status !== 401) ui.toast(err?.message || "Failed to load page", "err");
    }
  });
}

export async function load(container, ctx, { silent = false } = {}) {
  activeContainer = container;
  activeCtx = ctx;
  bindVisibilityOnce();

  if (silent) {
    state.refreshing = true;
  } else {
    state.loading = true;
    state.error = null;
  }
  render(container, ctx);

  try {
    const rangeParam = encodeURIComponent(state.range);
    const [stats, historyRes] = await Promise.all([
      ctx.api.get(`/api/usage/stats?range=${rangeParam}`),
      ctx.api.get(`/api/usage/history?range=${rangeParam}`),
      fetchLogs(ctx.api),
    ]);
    state.stats = stats;
    state.history = Array.isArray(historyRes?.buckets) ? historyRes.buckets : [];
    state.lastUpdated = new Date();
    state.error = null;
  } catch (err) {
    if (!silent) state.error = err?.message || "Failed to load usage data";
    if (err?.status === 401) {
      stopAutoTimer();
      throw err;
    }
  } finally {
    state.loading = false;
    state.refreshing = false;
  }
  render(container, ctx);
  if (state.autoRefresh) startAutoTimer();
}
