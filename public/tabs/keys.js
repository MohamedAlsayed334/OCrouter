// Endpoint & Keys tab: base URL copy rows + API key lifecycle management.

let state = {
  endpoint: null,
  keys: [],
  loading: false,
  error: null,
};

function deriveEndpointUrls(endpoint) {
  const fallback = `${location.origin}/v1`;
  const base = (endpoint?.baseUrl || fallback).replace(/\/+$/, "");
  return [
    { label: "Base URL", url: base },
    { label: "Chat Completions", url: `${base}/chat/completions` },
    { label: "Responses API", url: `${base}/responses` },
    { label: "Anthropic Messages", url: `${base}/messages` },
  ];
}

function render(container, ctx) {
  const { ui } = ctx;
  const ep = state.endpoint;
  const urls = deriveEndpointUrls(ep);

  let keysBody;
  if (state.loading && !state.keys.length && !state.endpoint) {
    keysBody = `<div class="loading-state"><span class="spinner"></span><span>Loading endpoint and keys…</span></div>`;
  } else if (state.error) {
    keysBody = `<div class="alert alert-error">${ui.esc(state.error)}</div>`;
  } else if (!state.keys.length) {
    keysBody = `<div class="empty-state">No API keys yet. Create one to start sending requests to <code>/v1</code>.</div>`;
  } else {
    keysBody = `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Key</th>
              <th>Status</th>
              <th>Last used</th>
              <th>Expires</th>
              <th>Active</th>
              <th class="td-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${state.keys
              .map(
                (k) => `
              <tr data-key-id="${ui.esc(k.id)}">
                <td><strong>${ui.esc(k.name)}</strong></td>
                <td><code class="mono">${ui.esc(k.keyMasked || "—")}</code></td>
                <td>
                  <span class="badge ${k.isActive ? "badge-ok" : "badge-subtle"}">
                    ${k.isActive ? "Active" : "Disabled"}
                  </span>
                </td>
                <td class="muted">${ui.esc(ui.formatDate(k.lastUsedAt))}</td>
                <td class="muted">${k.expiresAt ? ui.esc(ui.formatDate(k.expiresAt)) : "Never"}</td>
                <td>
                  <label class="switch" title="${k.isActive ? "Disable key" : "Enable key"}">
                    <input type="checkbox" data-action="toggle-key" data-id="${ui.esc(k.id)}" ${k.isActive ? "checked" : ""} />
                    <span class="switch-track"></span>
                  </label>
                </td>
                <td class="td-actions">
                  <button type="button" class="btn btn-danger btn-sm" data-action="delete-key" data-id="${ui.esc(k.id)}" data-name="${ui.esc(k.name)}">
                    Revoke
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

  container.innerHTML = `
    <div class="section-header">
      <div>
        <h1>Endpoint &amp; Keys</h1>
        <p>Use these OpenCode-compatible endpoints with an API key created below.</p>
      </div>
      <div class="row">
        <button type="button" class="btn btn-sm" data-action="refresh">Refresh</button>
        <button type="button" class="btn btn-primary btn-sm" data-action="create-key">+ Create key</button>
      </div>
    </div>

    ${
      ep
        ? `
      <div class="grid-stats">
        <div class="stat-card">
          <div class="stat-label">Active keys</div>
          <div class="stat-value">${ui.formatNumber(ep.activeApiKeyCount)}</div>
          <div class="stat-note">${ui.formatNumber(ep.totalApiKeyCount)} total</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Active connections</div>
          <div class="stat-value">${ui.formatNumber(ep.routing?.activeConnections ?? 0)}</div>
          <div class="stat-note">${ep.routing?.usingPublicFallback ? "Using public fallback" : "Custom connection active"}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Provider</div>
          <div class="stat-value" style="font-size:19px">${ui.esc(ep.routing?.provider || "opencode")}</div>
          <div class="stat-note">Alias: <code>${ui.esc(ep.routing?.alias || "oc")}</code></div>
        </div>
      </div>
    `
        : ""
    }

    <div class="card">
      <h2 class="card-title">API Endpoints</h2>
      <p class="card-subtitle">Copy any URL directly into your OpenAI or Anthropic-compatible client.</p>
      <div class="url-list">
        ${urls
          .map(
            (item) => `
          <div class="url-row">
            <div class="url-row-main">
              <span class="url-label">${ui.esc(item.label)}</span>
              <code>${ui.esc(item.url)}</code>
            </div>
            <button type="button" class="btn btn-sm" data-action="copy-url" data-url="${ui.esc(item.url)}" data-label="${ui.esc(item.label)}">
              Copy
            </button>
          </div>
        `
          )
          .join("")}
      </div>
    </div>

    <div class="card">
      <div class="row-between" style="margin-bottom:10px">
        <div>
          <h2 class="card-title" style="margin:0">API Keys</h2>
          <p class="card-subtitle" style="margin:2px 0 0">Full plaintext keys are shown only once at creation time.</p>
        </div>
      </div>
      ${keysBody}
    </div>
  `;

  bind(container, ctx);
}

function showCreatedKeyModal(created, ui) {
  ui.openModal({
    title: "API Key Created",
    bodyHtml: `
      <div class="alert alert-warn" style="margin-bottom:12px">
        Copy this key now. For security, it will not be shown again.
      </div>
      <div class="field" style="margin-bottom:12px">
        <span>Name</span>
        <div>${ui.esc(created.name)}</div>
      </div>
      <div class="field">
        <span>Secret Key</span>
        <div class="secret-box">
          <code id="created-key-value">${ui.esc(created.key)}</code>
          <button type="button" class="btn btn-primary btn-sm" id="copy-created-key">Copy</button>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" id="close-created-key">Done</button>
      </div>
    `,
    onMount: (modal, close) => {
      modal.querySelector("#copy-created-key")?.addEventListener("click", () => {
        ui.copyText(created.key, "API key copied");
      });
      modal.querySelector("#close-created-key")?.addEventListener("click", close);
    },
  });
}

function openCreateKeyModal(container, ctx) {
  const { api, ui } = ctx;
  ui.openModal({
    title: "Create API Key",
    bodyHtml: `
      <form id="create-key-form" class="stack">
        <label class="field">
          <span>Key name</span>
          <input name="name" type="text" placeholder="e.g. Local CLI, Cursor, My App" required maxlength="100" />
        </label>
        <label class="field">
          <span>Expires at (optional)</span>
          <input name="expiresAt" type="datetime-local" />
        </label>
        <div id="create-key-error" class="alert alert-error" hidden></div>
        <div class="modal-footer" style="margin-top:6px">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary">Create key</button>
        </div>
      </form>
    `,
    onMount: (modal, close) => {
      modal.querySelector("[data-cancel]")?.addEventListener("click", close);
      const form = modal.querySelector("#create-key-form");
      const errEl = modal.querySelector("#create-key-error");
      const input = form.querySelector('input[name="name"]');
      input?.focus();

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        errEl.hidden = true;
        const fd = new FormData(form);
        const name = String(fd.get("name") || "").trim();
        const expRaw = String(fd.get("expiresAt") || "").trim();
        const payload = { name };
        if (expRaw) {
          const parsed = new Date(expRaw);
          if (!Number.isFinite(parsed.getTime())) {
            errEl.textContent = "Invalid expiration date.";
            errEl.hidden = false;
            return;
          }
          payload.expiresAt = parsed.toISOString();
        }
        const submitBtn = form.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        try {
          const created = await api.post("/api/keys", payload);
          close();
          await load(container, ctx);
          showCreatedKeyModal(created, ui);
        } catch (err) {
          errEl.textContent = err?.message || "Failed to create key";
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

  container.querySelector('[data-action="create-key"]')?.addEventListener("click", () => {
    openCreateKeyModal(container, ctx);
  });

  for (const btn of container.querySelectorAll('[data-action="copy-url"]')) {
    btn.addEventListener("click", () => {
      ui.copyText(btn.dataset.url, `${btn.dataset.label} copied`);
    });
  }

  for (const toggle of container.querySelectorAll('[data-action="toggle-key"]')) {
    toggle.addEventListener("change", async () => {
      const id = toggle.dataset.id;
      const next = toggle.checked;
      toggle.disabled = true;
      try {
        await api.patch(`/api/keys/${encodeURIComponent(id)}`, { isActive: next });
        ui.toast(next ? "API key enabled" : "API key disabled", "ok");
        await load(container, ctx);
      } catch (err) {
        toggle.checked = !next;
        ui.toast(err?.message || "Failed to update key", "err");
      } finally {
        toggle.disabled = false;
      }
    });
  }

  for (const btn of container.querySelectorAll('[data-action="delete-key"]')) {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const name = btn.dataset.name || "this key";
      const ok = await ui.confirmModal({
        title: "Revoke API key",
        message: `Revoke "${name}"? Any client using it will immediately receive 401 Unauthorized.`,
        confirmText: "Revoke",
        danger: true,
      });
      if (!ok) return;
      try {
        await api.del(`/api/keys/${encodeURIComponent(id)}`);
        ui.toast("API key revoked", "ok");
        await load(container, ctx);
      } catch (err) {
        ui.toast(err?.message || "Failed to revoke key", "err");
      }
    });
  }
}

export async function load(container, ctx) {
  state.loading = true;
  state.error = null;
  render(container, ctx);
  try {
    const [endpoint, keysRes] = await Promise.all([
      ctx.api.get("/api/endpoint"),
      ctx.api.get("/api/keys"),
    ]);
    state.endpoint = endpoint;
    state.keys = Array.isArray(keysRes?.keys) ? keysRes.keys : [];
  } catch (err) {
    state.error = err?.message || "Failed to load endpoint data";
    if (err?.status === 401) throw err;
  } finally {
    state.loading = false;
  }
  render(container, ctx);
}
