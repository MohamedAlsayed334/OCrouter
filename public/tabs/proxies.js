// Proxy Pools tab: CRUD + on-demand connectivity test with spinner and inline result.

let state = {
  pools: [],
  testingIds: new Set(),
  testResults: new Map(),
  loading: false,
  error: null,
};

function statusBadge(pool) {
  if (!pool.isActive) return `<span class="badge badge-subtle">Inactive</span>`;
  if (pool.testStatus === "active") return `<span class="badge badge-ok">Healthy</span>`;
  if (pool.testStatus === "error") return `<span class="badge badge-err">Error</span>`;
  return `<span class="badge badge-warn">Untested</span>`;
}

function renderTestResult(pool, ui) {
  if (state.testingIds.has(pool.id)) {
    return `<div class="test-result muted row" style="gap:5px"><span class="spinner spinner-sm"></span>Testing…</div>`;
  }
  const latest = state.testResults.get(pool.id);
  if (latest) {
    if (latest.ok) {
      const ipPart = latest.ip ? ` · IP ${ui.esc(latest.ip)}` : "";
      return `<div class="test-result ok">OK · ${ui.esc(ui.formatLatency(latest.latencyMs))}${ipPart}</div>`;
    }
    return `<div class="test-result err">Failed: ${ui.esc(latest.error || "Unknown error")} (${ui.esc(ui.formatLatency(latest.latencyMs))})</div>`;
  }
  if (pool.lastError) {
    return `<div class="test-result err">${ui.esc(pool.lastError)}</div>`;
  }
  if (pool.lastTestedAt) {
    return `<div class="test-result muted">Tested ${ui.esc(ui.formatDate(pool.lastTestedAt))}</div>`;
  }
  return "";
}

function render(container, ctx) {
  const { ui } = ctx;

  let bodyHtml;
  if (state.loading && !state.pools.length) {
    bodyHtml = `<div class="loading-state"><span class="spinner"></span><span>Loading proxy pools…</span></div>`;
  } else if (state.error) {
    bodyHtml = `<div class="alert alert-error">${ui.esc(state.error)}</div>`;
  } else if (!state.pools.length) {
    bodyHtml = `<div class="empty-state">No proxy pools configured yet. Add one to route OpenCode connections through a proxy.</div>`;
  } else {
    bodyHtml = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Proxy URL</th>
              <th>Protocol</th>
              <th>Status</th>
              <th>Used by</th>
              <th>Active</th>
              <th class="td-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${state.pools
              .map((p) => {
                const isTesting = state.testingIds.has(p.id);
                return `
                  <tr>
                    <td>
                      <strong>${ui.esc(p.name)}</strong>
                      ${p.strictProxy ? `<span class="badge badge-subtle" style="margin-left:4px">strict</span>` : ""}
                      ${renderTestResult(p, ui)}
                    </td>
                    <td><code class="mono">${ui.esc(p.proxyUrlMasked || "—")}</code></td>
                    <td><span class="badge badge-subtle">${ui.esc(p.protocol || p.type || "http")}</span></td>
                    <td>${statusBadge(p)}</td>
                    <td class="td-num">${ui.formatNumber(p.usageCount || 0)}</td>
                    <td>
                      <label class="switch" title="${p.isActive ? "Disable pool" : "Enable pool"}">
                        <input type="checkbox" data-action="toggle-pool" data-id="${ui.esc(p.id)}" ${p.isActive ? "checked" : ""} />
                        <span class="switch-track"></span>
                      </label>
                    </td>
                    <td class="td-actions">
                      <button type="button" class="btn btn-sm" data-action="test-pool" data-id="${ui.esc(p.id)}" ${isTesting ? "disabled" : ""}>
                        ${isTesting ? `<span class="spinner spinner-sm"></span> Testing` : "Test"}
                      </button>
                      <button type="button" class="btn btn-sm" data-action="edit-pool" data-id="${ui.esc(p.id)}">Edit</button>
                      <button type="button" class="btn btn-danger btn-sm" data-action="delete-pool" data-id="${ui.esc(p.id)}" data-name="${ui.esc(p.name)}" data-usage="${ui.esc(p.usageCount || 0)}">
                        Delete
                      </button>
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
        <h1>Proxy Pools</h1>
        <p>Configure HTTP, HTTPS, or SOCKS proxies and test connectivity on demand.</p>
      </div>
      <div class="row">
        <button type="button" class="btn btn-sm" data-action="refresh">Refresh</button>
        <button type="button" class="btn btn-primary btn-sm" data-action="add-pool">+ Add proxy pool</button>
      </div>
    </div>

    <div class="card">
      <h2 class="card-title">Configured Pools</h2>
      <p class="card-subtitle">Passwords are masked after saving. Deleting a pool clears it from any referencing OpenCode connection.</p>
      ${bodyHtml}
    </div>
  `;

  bind(container, ctx);
}

function openPoolModal(container, ctx, existing = null) {
  const { api, ui } = ctx;
  const isEdit = Boolean(existing);

  ui.openModal({
    title: isEdit ? `Edit Proxy Pool: ${existing.name}` : "Add Proxy Pool",
    bodyHtml: `
      <form id="pool-form" class="stack">
        <label class="field">
          <span>Name</span>
          <input name="name" type="text" value="${ui.esc(existing?.name || "")}" placeholder="e.g. EU Residential" required />
        </label>
        <label class="field">
          <span>Proxy URL ${isEdit ? `<span class="muted small">(leave blank to keep ${ui.esc(existing.proxyUrlMasked)})</span>` : ""}</span>
          <input name="proxyUrl" type="text" placeholder="http://user:pass@1.2.3.4:8080" autocomplete="off" ${isEdit ? "" : "required"} />
        </label>
        <label class="field">
          <span>No Proxy <span class="muted small">(comma-separated hosts, optional)</span></span>
          <input name="noProxy" type="text" value="${ui.esc(existing?.noProxy || "")}" placeholder="localhost,127.0.0.1" />
        </label>
        <div class="row" style="gap:18px">
          <label class="field-inline">
            <input name="isActive" type="checkbox" ${!existing || existing.isActive ? "checked" : ""} />
            <span>Active</span>
          </label>
          <label class="field-inline">
            <input name="strictProxy" type="checkbox" ${existing?.strictProxy ? "checked" : ""} />
            <span>Strict proxy (no direct fallback)</span>
          </label>
        </div>
        <div id="pool-error" class="alert alert-error" hidden></div>
        <div class="modal-footer" style="margin-top:6px">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "Save changes" : "Add pool"}</button>
        </div>
      </form>
    `,
    onMount: (modal, close) => {
      modal.querySelector("[data-cancel]")?.addEventListener("click", close);
      const form = modal.querySelector("#pool-form");
      const errEl = modal.querySelector("#pool-error");
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        errEl.hidden = true;
        const fd = new FormData(form);
        const name = String(fd.get("name") || "").trim();
        const proxyUrl = String(fd.get("proxyUrl") || "").trim();
        const noProxy = String(fd.get("noProxy") || "").trim();
        const isActive = form.querySelector('input[name="isActive"]').checked;
        const strictProxy = form.querySelector('input[name="strictProxy"]').checked;

        const payload = { name, noProxy, isActive, strictProxy };
        if (proxyUrl) payload.proxyUrl = proxyUrl;

        const submitBtn = form.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        try {
          if (isEdit) {
            await api.patch(`/api/proxy-pools/${encodeURIComponent(existing.id)}`, payload);
            state.testResults.delete(existing.id);
            ui.toast("Proxy pool updated", "ok");
          } else {
            await api.post("/api/proxy-pools", payload);
            ui.toast("Proxy pool added", "ok");
          }
          close();
          await load(container, ctx);
        } catch (err) {
          errEl.textContent = err?.message || "Failed to save proxy pool";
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

  container.querySelector('[data-action="add-pool"]')?.addEventListener("click", () => {
    openPoolModal(container, ctx, null);
  });

  for (const btn of container.querySelectorAll('[data-action="edit-pool"]')) {
    btn.addEventListener("click", () => {
      const pool = state.pools.find((p) => p.id === btn.dataset.id);
      if (pool) openPoolModal(container, ctx, pool);
    });
  }

  for (const toggle of container.querySelectorAll('[data-action="toggle-pool"]')) {
    toggle.addEventListener("change", async () => {
      const id = toggle.dataset.id;
      const next = toggle.checked;
      toggle.disabled = true;
      try {
        await api.patch(`/api/proxy-pools/${encodeURIComponent(id)}`, { isActive: next });
        ui.toast(next ? "Proxy pool enabled" : "Proxy pool disabled", "ok");
        await load(container, ctx);
      } catch (err) {
        toggle.checked = !next;
        ui.toast(err?.message || "Failed to update pool", "err");
      } finally {
        toggle.disabled = false;
      }
    });
  }

  for (const btn of container.querySelectorAll('[data-action="test-pool"]')) {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      state.testingIds.add(id);
      render(container, ctx);
      try {
        const result = await api.post(`/api/proxy-pools/${encodeURIComponent(id)}/test`, {});
        state.testResults.set(id, result);
        const pool = state.pools.find((p) => p.id === id);
        if (pool) {
          pool.testStatus = result.ok ? "active" : "error";
          pool.lastTestedAt = new Date().toISOString();
          pool.lastError = result.error || null;
        }
        if (result.ok) {
          ui.toast(`Proxy test passed (${ui.formatLatency(result.latencyMs)})`, "ok");
        } else {
          ui.toast(`Proxy test failed: ${result.error || "error"}`, "err");
        }
      } catch (err) {
        state.testResults.set(id, { ok: false, latencyMs: 0, error: err?.message || "Test failed" });
        ui.toast(err?.message || "Proxy test failed", "err");
      } finally {
        state.testingIds.delete(id);
        render(container, ctx);
      }
    });
  }

  for (const btn of container.querySelectorAll('[data-action="delete-pool"]')) {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const name = btn.dataset.name || "pool";
      const usageCount = Number(btn.dataset.usage || 0);
      const extra = usageCount > 0
        ? ` It will be cleared from ${usageCount} connection${usageCount === 1 ? "" : "s"}.`
        : "";
      const ok = await ui.confirmModal({
        title: "Delete proxy pool",
        message: `Delete "${name}"?${extra}`,
        confirmText: "Delete",
        danger: true,
      });
      if (!ok) return;
      try {
        await api.del(`/api/proxy-pools/${encodeURIComponent(id)}`);
        state.testResults.delete(id);
        ui.toast("Proxy pool deleted", "ok");
        await load(container, ctx);
      } catch (err) {
        ui.toast(err?.message || "Failed to delete proxy pool", "err");
      }
    });
  }
}

export async function load(container, ctx) {
  state.loading = true;
  state.error = null;
  render(container, ctx);
  try {
    const res = await ctx.api.get("/api/proxy-pools");
    state.pools = Array.isArray(res?.pools) ? res.pools : [];
  } catch (err) {
    state.error = err?.message || "Failed to load proxy pools";
    if (err?.status === 401) throw err;
  } finally {
    state.loading = false;
  }
  render(container, ctx);
}
