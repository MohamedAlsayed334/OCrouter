// OpenCode tab: connections (with proxy pool assignment) + model enable/disable toggles.

let state = {
  connections: [],
  pools: [],
  models: [],
  modelQuery: "",
  testingModels: new Set(),
  testResults: new Map(),
  testingAll: false,
  loading: false,
  error: null,
};

function poolLabel(poolId) {
  if (!poolId) return "Direct (none)";
  const p = state.pools.find((x) => x.id === poolId);
  return p ? p.name : poolId;
}

function filteredModels() {
  const q = state.modelQuery.trim().toLowerCase();
  if (!q) return state.models;
  return state.models.filter(
    (m) => m.id.toLowerCase().includes(q) || (m.fullId || "").toLowerCase().includes(q)
  );
}

function render(container, ctx) {
  const { ui } = ctx;
  const models = filteredModels();
  const enabledCount = state.models.filter((m) => m.enabled).length;

  let connsHtml;
  if (state.loading && !state.connections.length && !state.models.length) {
    connsHtml = `<div class="loading-state"><span class="spinner"></span><span>Loading OpenCode settings…</span></div>`;
  } else if (state.error) {
    connsHtml = `<div class="alert alert-error">${ui.esc(state.error)}</div>`;
  } else if (!state.connections.length) {
    connsHtml = `
      <div class="empty-state">
        No custom OpenCode connections configured. Requests use the public free lane until you add one.
      </div>
    `;
  } else {
    connsHtml = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Type</th>
              <th>Credentials</th>
              <th>Priority</th>
              <th>Proxy Pool</th>
              <th>Active</th>
              <th class="td-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${state.connections
              .map(
                (c) => `
              <tr>
                <td>
                  <strong>${ui.esc(c.name || "OpenCode")}</strong>
                  ${c.email ? `<div class="small muted">${ui.esc(c.email)}</div>` : ""}
                </td>
                <td><span class="badge badge-subtle">${ui.esc(c.authType || "oauth")}</span></td>
                <td>
                  ${
                    c.apiKeyMasked
                      ? `<code class="mono">${ui.esc(c.apiKeyMasked)}</code>`
                      : c.hasAccessToken
                        ? `<span class="badge badge-accent">OAuth token</span>`
                        : `<span class="muted small">Public / none</span>`
                  }
                </td>
                <td class="td-num">${c.priority ?? "—"}</td>
                <td>
                  <span class="badge ${c.proxyPoolId ? "badge-accent" : "badge-subtle"}">
                    ${ui.esc(poolLabel(c.proxyPoolId))}
                  </span>
                </td>
                <td>
                  <label class="switch" title="${c.isActive ? "Disable connection" : "Enable connection"}">
                    <input type="checkbox" data-action="toggle-conn" data-id="${ui.esc(c.id)}" ${c.isActive ? "checked" : ""} />
                    <span class="switch-track"></span>
                  </label>
                </td>
                <td class="td-actions">
                  <button type="button" class="btn btn-sm" data-action="edit-conn" data-id="${ui.esc(c.id)}">Edit</button>
                  <button type="button" class="btn btn-danger btn-sm" data-action="delete-conn" data-id="${ui.esc(c.id)}" data-name="${ui.esc(c.name || "connection")}">
                    Delete
                  </button>
                </td>
              </tr>
            `
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  let modelsHtml;
  if (state.loading && !state.models.length) {
    modelsHtml = `<div class="loading-state"><span class="spinner"></span><span>Loading models…</span></div>`;
  } else if (!models.length) {
    modelsHtml = `<div class="empty-state">${state.modelQuery ? "No models match your filter." : "No OpenCode models available."}</div>`;
  } else {
    modelsHtml = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th>Full ID</th>
              <th>Status</th>
              <th>Test</th>
              <th class="td-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${models
              .map((m) => {
                const isTesting = state.testingModels.has(m.id);
                const result = state.testResults.get(m.id);
                let testCell;
                if (isTesting) {
                  testCell = `<span class="badge badge-subtle"><span class="spinner spinner-sm"></span> Testing…</span>`;
                } else if (result?.ok) {
                  const title = result.note ? ` title="${ui.esc(result.note)}"` : "";
                  testCell = `<span class="badge badge-ok"${title}>OK · ${ui.esc(ui.formatLatency(result.latencyMs))}</span>`;
                } else if (result && !result.ok) {
                  const errText = result.error || "Test failed";
                  const label = result.latencyMs ? `Failed · ${ui.formatLatency(result.latencyMs)}` : "Failed";
                  testCell = `<span class="badge badge-err" title="${ui.esc(errText)}">${ui.esc(label)}</span><div class="test-result err small" title="${ui.esc(errText)}">${ui.esc(errText.length > 72 ? `${errText.slice(0, 72)}…` : errText)}</div>`;
                } else {
                  testCell = `<span class="muted small">—</span>`;
                }
                return `
              <tr>
                <td><code class="mono">${ui.esc(m.id)}</code></td>
                <td class="muted"><code class="mono">${ui.esc(m.fullId || `oc/${m.id}`)}</code></td>
                <td>
                  <span class="badge ${m.enabled ? "badge-ok" : "badge-subtle"}">
                    ${m.enabled ? "Enabled" : "Disabled"}
                  </span>
                </td>
                <td>${testCell}</td>
                <td class="td-actions">
                  <div class="row" style="justify-content:flex-end;flex-wrap:nowrap">
                    <button
                      type="button"
                      class="btn btn-sm"
                      data-action="test-model"
                      data-id="${ui.esc(m.id)}"
                      ${!m.enabled || isTesting || state.testingAll ? "disabled" : ""}
                      title="${!m.enabled ? "Enable model to test" : isTesting ? "Testing…" : `Test ${m.fullId || `oc/${m.id}`}`}"
                    >
                      ${isTesting ? "Testing…" : "Test"}
                    </button>
                    <label class="switch" title="${m.enabled ? "Disable model" : "Enable model"}">
                      <input type="checkbox" data-action="toggle-model" data-id="${ui.esc(m.id)}" ${m.enabled ? "checked" : ""} />
                      <span class="switch-track"></span>
                    </label>
                  </div>
                </td>
              </tr>
            `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  container.innerHTML = `
    <div class="section-header">
      <div>
        <h1>OpenCode</h1>
        <p>Manage upstream connections, proxy pool assignments, and enabled models.</p>
      </div>
      <div class="row">
        <button type="button" class="btn btn-sm" data-action="refresh">Refresh</button>
        <button type="button" class="btn btn-primary btn-sm" data-action="add-conn">+ Add connection</button>
      </div>
    </div>

    <div class="card">
      <h2 class="card-title">Connections</h2>
      <p class="card-subtitle">Lower priority numbers are preferred. Assign a proxy pool to route requests through it.</p>
      ${connsHtml}
    </div>

    <div class="card">
      <div class="row-between" style="margin-bottom:12px">
        <div>
          <h2 class="card-title" style="margin:0">Models</h2>
          <p class="card-subtitle" style="margin:2px 0 0">${enabledCount} of ${state.models.length} enabled. Disabling a model hides it from <code>/v1/models</code> and blocks requests to it.</p>
        </div>
        <div class="row">
          <button
            type="button"
            class="btn btn-sm"
            data-action="test-all-models"
            ${state.testingAll || !models.some((m) => m.enabled) ? "disabled" : ""}
          >
            ${state.testingAll ? "Testing…" : "Test enabled"}
          </button>
          <input
            type="search"
            class="input input-sm"
            data-action="filter-models"
            placeholder="Filter models…"
            value="${ui.esc(state.modelQuery)}"
          />
        </div>
      </div>
      ${modelsHtml}
    </div>
  `;

  bind(container, ctx);
}

function openConnectionModal(container, ctx, existing = null) {
  const { api, ui } = ctx;
  const isEdit = Boolean(existing);
  const poolOptions = [
    `<option value="">None (direct)</option>`,
    ...state.pools.map(
      (p) => `
      <option value="${ui.esc(p.id)}" ${existing?.proxyPoolId === p.id ? "selected" : ""}>
        ${ui.esc(p.name)}${p.isActive ? "" : " (inactive)"}
      </option>
    `
    ),
  ].join("");

  ui.openModal({
    title: isEdit ? `Edit Connection: ${existing.name || "OpenCode"}` : "Add OpenCode Connection",
    bodyHtml: `
      <form id="conn-form" class="stack">
        <div class="field-grid">
          <label class="field">
            <span>Name</span>
            <input name="name" type="text" value="${ui.esc(existing?.name || "")}" placeholder="e.g. Primary" required />
          </label>
          <label class="field">
            <span>Auth type</span>
            <select name="authType" ${isEdit ? "disabled" : ""}>
              <option value="apikey" ${(existing?.authType || "apikey") === "apikey" ? "selected" : ""}>API Key</option>
              <option value="oauth" ${existing?.authType === "oauth" ? "selected" : ""}>OAuth / Public</option>
            </select>
          </label>
        </div>
        <label class="field">
          <span>API Key ${isEdit && existing.hasApiKey ? `<span class="muted small">(leave blank to keep ${ui.esc(existing.apiKeyMasked)})</span>` : `<span class="muted small">(optional for public/OAuth)</span>`}</span>
          <input name="apiKey" type="password" placeholder="${isEdit && existing.hasApiKey ? "Unchanged" : "oc-..."}" autocomplete="new-password" />
        </label>
        <div class="field-grid">
          <label class="field">
            <span>Access Token <span class="muted small">(optional)</span></span>
            <input name="accessToken" type="password" placeholder="${isEdit && existing.hasAccessToken ? "Unchanged" : ""}" autocomplete="new-password" />
          </label>
          <label class="field">
            <span>Refresh Token <span class="muted small">(optional)</span></span>
            <input name="refreshToken" type="password" placeholder="${isEdit && existing.hasRefreshToken ? "Unchanged" : ""}" autocomplete="new-password" />
          </label>
        </div>
        <div class="field-grid">
          <label class="field">
            <span>Email <span class="muted small">(optional)</span></span>
            <input name="email" type="email" value="${ui.esc(existing?.email || "")}" placeholder="you@example.com" />
          </label>
          <label class="field">
            <span>Priority</span>
            <input name="priority" type="number" min="1" step="1" value="${ui.esc(existing?.priority ?? 1)}" />
          </label>
        </div>
        <label class="field">
          <span>Proxy Pool</span>
          <select name="proxyPoolId">${poolOptions}</select>
        </label>
        <label class="field-inline">
          <input name="isActive" type="checkbox" ${!existing || existing.isActive ? "checked" : ""} />
          <span>Active</span>
        </label>
        <div id="conn-error" class="alert alert-error" hidden></div>
        <div class="modal-footer" style="margin-top:6px">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "Save changes" : "Add connection"}</button>
        </div>
      </form>
    `,
    onMount: (modal, close) => {
      modal.querySelector("[data-cancel]")?.addEventListener("click", close);
      const form = modal.querySelector("#conn-form");
      const errEl = modal.querySelector("#conn-error");
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        errEl.hidden = true;
        const fd = new FormData(form);
        const payload = {
          name: String(fd.get("name") || "").trim(),
          email: String(fd.get("email") || "").trim() || null,
          priority: Number(fd.get("priority")) || 1,
          proxyPoolId: String(fd.get("proxyPoolId") || "").trim() || null,
          isActive: form.querySelector('input[name="isActive"]').checked,
        };
        if (!isEdit) {
          payload.authType = String(fd.get("authType") || "apikey");
        }
        const apiKey = String(fd.get("apiKey") || "").trim();
        const accessToken = String(fd.get("accessToken") || "").trim();
        const refreshToken = String(fd.get("refreshToken") || "").trim();
        if (apiKey) payload.apiKey = apiKey;
        if (accessToken) payload.accessToken = accessToken;
        if (refreshToken) payload.refreshToken = refreshToken;

        const submitBtn = form.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        try {
          if (isEdit) {
            await api.patch(`/api/opencode/connections/${encodeURIComponent(existing.id)}`, payload);
            ui.toast("Connection updated", "ok");
          } else {
            await api.post("/api/opencode/connections", payload);
            ui.toast("Connection added", "ok");
          }
          close();
          await load(container, ctx);
        } catch (err) {
          errEl.textContent = err?.message || "Failed to save connection";
          errEl.hidden = false;
        } finally {
          submitBtn.disabled = false;
        }
      });
    },
  });
}

function bind(container, ctx) {
  const { api, ui } = ctx;

  container.querySelector('[data-action="refresh"]')?.addEventListener("click", () => {
    load(container, ctx);
  });

  container.querySelector('[data-action="add-conn"]')?.addEventListener("click", () => {
    openConnectionModal(container, ctx, null);
  });

  for (const btn of container.querySelectorAll('[data-action="edit-conn"]')) {
    btn.addEventListener("click", () => {
      const conn = state.connections.find((c) => c.id === btn.dataset.id);
      if (conn) openConnectionModal(container, ctx, conn);
    });
  }

  for (const toggle of container.querySelectorAll('[data-action="toggle-conn"]')) {
    toggle.addEventListener("change", async () => {
      const id = toggle.dataset.id;
      const next = toggle.checked;
      toggle.disabled = true;
      try {
        await api.patch(`/api/opencode/connections/${encodeURIComponent(id)}`, { isActive: next });
        ui.toast(next ? "Connection enabled" : "Connection disabled", "ok");
        await load(container, ctx);
      } catch (err) {
        toggle.checked = !next;
        ui.toast(err?.message || "Failed to update connection", "err");
      } finally {
        toggle.disabled = false;
      }
    });
  }

  for (const btn of container.querySelectorAll('[data-action="delete-conn"]')) {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const name = btn.dataset.name || "connection";
      const ok = await ui.confirmModal({
        title: "Delete connection",
        message: `Delete OpenCode connection "${name}"?`,
        confirmText: "Delete",
        danger: true,
      });
      if (!ok) return;
      try {
        await api.del(`/api/opencode/connections/${encodeURIComponent(id)}`);
        ui.toast("Connection deleted", "ok");
        await load(container, ctx);
      } catch (err) {
        ui.toast(err?.message || "Failed to delete connection", "err");
      }
    });
  }

  const filterInput = container.querySelector('[data-action="filter-models"]');
  if (filterInput) {
    filterInput.addEventListener("input", () => {
      state.modelQuery = filterInput.value;
      const pos = filterInput.selectionStart;
      render(container, ctx);
      const nextInput = container.querySelector('[data-action="filter-models"]');
      if (nextInput) {
        nextInput.focus();
        try { nextInput.setSelectionRange(pos, pos); } catch {}
      }
    });
  }

  for (const btn of container.querySelectorAll('[data-action="test-model"]')) {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      if (!id || state.testingModels.has(id)) return;
      await runModelTest(id, container, ctx);
    });
  }

  container.querySelector('[data-action="test-all-models"]')?.addEventListener("click", async () => {
    if (state.testingAll) return;
    const targets = filteredModels().filter((m) => m.enabled).map((m) => m.id);
    if (!targets.length) return;
    state.testingAll = true;
    render(container, ctx);
    let okCount = 0;
    let failCount = 0;
    try {
      const queue = [...targets];
      const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
        while (queue.length) {
          const id = queue.shift();
          const res = await runModelTest(id, container, ctx, { silent: true });
          if (res?.ok) okCount++;
          else failCount++;
        }
      });
      await Promise.all(workers);
      ui.toast(
        `Tested ${targets.length} model${targets.length === 1 ? "" : "s"}: ${okCount} ok, ${failCount} failed`,
        failCount > 0 ? "err" : "ok"
      );
    } finally {
      state.testingAll = false;
      render(container, ctx);
    }
  });

  for (const toggle of container.querySelectorAll('[data-action="toggle-model"]')) {
    toggle.addEventListener("change", async () => {
      const id = toggle.dataset.id;
      const next = toggle.checked;
      toggle.disabled = true;
      try {
        const res = await api.patch("/api/opencode/models", { id, enabled: next });
        if (Array.isArray(res?.models)) state.models = res.models;
        if (!next) state.testResults.delete(id);
        ui.toast(`${id} ${next ? "enabled" : "disabled"}`, "ok");
        render(container, ctx);
      } catch (err) {
        toggle.checked = !next;
        ui.toast(err?.message || "Failed to update model", "err");
      } finally {
        toggle.disabled = false;
      }
    });
  }
}

async function runModelTest(id, container, ctx, { silent = false } = {}) {
  const { api, ui } = ctx;
  state.testingModels.add(id);
  render(container, ctx);
  let result;
  try {
    result = await api.post("/api/models/test", { model: `oc/${id}` });
    state.testResults.set(id, result);
    if (!silent) {
      if (result?.ok) {
        ui.toast(`${id} ok (${ui.formatLatency(result.latencyMs)})`, "ok");
      } else {
        ui.toast(`${id} failed: ${result?.error || "Unknown error"}`, "err");
      }
    }
  } catch (err) {
    result = { ok: false, latencyMs: 0, status: err?.status || null, error: err?.message || "Test failed" };
    state.testResults.set(id, result);
    if (!silent) ui.toast(`${id} failed: ${result.error}`, "err");
  } finally {
    state.testingModels.delete(id);
    render(container, ctx);
  }
  return result;
}

export async function load(container, ctx) {
  state.loading = true;
  state.error = null;
  render(container, ctx);
  try {
    const [connsRes, poolsRes, modelsRes] = await Promise.all([
      ctx.api.get("/api/opencode/connections"),
      ctx.api.get("/api/proxy-pools"),
      ctx.api.get("/api/opencode/models"),
    ]);
    state.connections = Array.isArray(connsRes?.connections) ? connsRes.connections : [];
    state.pools = Array.isArray(poolsRes?.pools) ? poolsRes.pools : [];
    state.models = Array.isArray(modelsRes?.models) ? modelsRes.models : [];
  } catch (err) {
    state.error = err?.message || "Failed to load OpenCode data";
    if (err?.status === 401) throw err;
  } finally {
    state.loading = false;
  }
  render(container, ctx);
}
