// Endpoint & Keys tab: clean public base URL (with collapsible extra paths)
// and API key lifecycle management with reveal/copy support.

let state = {
  endpoint: null,
  keys: [],
  revealedKeys: new Map(), // id -> plaintext key
  revealingIds: new Set(),
  loading: false,
  error: null,
};

function resolvePublicBaseUrl(endpoint) {
  const originBase = `${location.origin}/v1`;
  const serverBase = (endpoint?.baseUrl || "").trim().replace(/\/+$/, "");
  if (!serverBase) return originBase;
  // Prefer the browser's actual public origin if the server returned a loopback URL
  // while the user is viewing the dashboard on a non-loopback host.
  const isLocalServer = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(serverBase);
  const isLocalBrowser = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);
  if (isLocalServer && !isLocalBrowser) return originBase;
  return serverBase;
}

function renderKeyValueCell(k, ui) {
  const revealed = state.revealedKeys.get(k.id);
  const isBusy = state.revealingIds.has(k.id);
  const display = revealed ? revealed : (k.keyMasked || "—");
  const eyeIcon = revealed ? ui.icons.eyeOff : ui.icons.eye;
  const eyeLabel = revealed ? "Hide key" : "Reveal key";

  return `
    <div class="key-cell">
      <code class="mono key-value ${revealed ? "is-revealed" : ""}">${ui.esc(display)}</code>
      <div class="key-actions">
        <button
          type="button"
          class="icon-btn icon-btn-sm"
          data-action="toggle-reveal-key"
          data-id="${ui.esc(k.id)}"
          title="${eyeLabel}"
          aria-label="${eyeLabel}"
          ${isBusy ? "disabled" : ""}
        >${isBusy ? `<span class="spinner spinner-sm"></span>` : eyeIcon}</button>
        <button
          type="button"
          class="icon-btn icon-btn-sm"
          data-action="copy-key"
          data-id="${ui.esc(k.id)}"
          data-name="${ui.esc(k.name)}"
          title="Copy API key"
          aria-label="Copy API key"
          ${isBusy ? "disabled" : ""}
        >${ui.icons.copy}</button>
      </div>
    </div>
  `;
}

function render(container, ctx) {
  const { ui } = ctx;
  const ep = state.endpoint;
  const baseUrl = resolvePublicBaseUrl(ep);
  const extraEndpoints = [
    { label: "Chat Completions", url: `${baseUrl}/chat/completions` },
    { label: "Responses API", url: `${baseUrl}/responses` },
    { label: "Anthropic Messages", url: `${baseUrl}/messages` },
  ];

  let keysBody;
  if (state.loading && !state.keys.length && !state.endpoint) {
    keysBody = `<div class="loading-state"><span class="spinner"></span><span>Loading API keys…</span></div>`;
  } else if (state.error) {
    keysBody = `<div class="alert alert-error">${ui.esc(state.error)}</div>`;
  } else if (!state.keys.length) {
    keysBody = `<div class="empty-state">No API keys yet. Click <strong>Create key</strong> above to get started.</div>`;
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
                <td>${renderKeyValueCell(k, ui)}</td>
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
        <p>Connect any OpenAI- or Anthropic-compatible client to your OCRouter endpoint.</p>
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
          <div class="stat-value stat-value-sm">${ui.esc(ep.routing?.provider || "opencode")}</div>
          <div class="stat-note">Alias: <code>${ui.esc(ep.routing?.alias || "oc")}</code></div>
        </div>
      </div>
    `
        : ""
    }

    <div class="card">
      <div class="card-header-row">
        <div>
          <h2 class="card-title">Base URL</h2>
          <p class="card-subtitle">Use this URL as your API base in OpenCode, Cursor, or any compatible client.</p>
        </div>
      </div>
      <div class="url-row url-row-primary">
        <div class="url-row-main">
          <code class="mono">${ui.esc(baseUrl)}</code>
        </div>
        <button type="button" class="btn btn-sm" data-action="copy-url" data-url="${ui.esc(baseUrl)}" data-label="Base URL">
          ${ui.icons.copy}
          <span>Copy</span>
        </button>
      </div>
      <details class="endpoints-details">
        <summary>
          <span>Show individual endpoint paths</span>
          ${ui.icons.chevronDown}
        </summary>
        <div class="url-list" style="margin-top:10px">
          ${extraEndpoints
            .map(
              (item) => `
            <div class="url-row">
              <div class="url-row-main">
                <span class="url-label">${ui.esc(item.label)}</span>
                <code class="mono">${ui.esc(item.url)}</code>
              </div>
              <button type="button" class="btn btn-sm" data-action="copy-url" data-url="${ui.esc(item.url)}" data-label="${ui.esc(item.label)}">
                ${ui.icons.copy}
                <span>Copy</span>
              </button>
            </div>
          `
            )
            .join("")}
        </div>
      </details>
    </div>

    <div class="card">
      <div class="card-header-row">
        <div>
          <h2 class="card-title">API Keys</h2>
          <p class="card-subtitle">Reveal or copy any existing key anytime using the icons in the table.</p>
        </div>
        <div class="row">
          <button
            type="button"
            class="icon-btn"
            data-action="refresh"
            title="Refresh keys"
            aria-label="Refresh keys"
            ${state.loading ? "disabled" : ""}
          >${state.loading ? `<span class="spinner spinner-sm"></span>` : ui.icons.refresh}</button>
          <button type="button" class="btn btn-primary btn-sm" data-action="create-key">
            ${ui.icons.plus}
            <span>Create key</span>
          </button>
        </div>
      </div>
      ${keysBody}
    </div>
  `;

  bind(container, ctx);
}

async function fetchFullKey(id, api) {
  if (state.revealedKeys.has(id)) {
    return state.revealedKeys.get(id);
  }
  const res = await api.get(`/api/keys/${encodeURIComponent(id)}/reveal`);
  if (!res?.key) throw new Error("Unable to retrieve key value");
  return res.key;
}

function showCreatedKeyModal(created, ui) {
  ui.openModal({
    title: "API Key Created",
    bodyHtml: `
      <div class="alert alert-ok" style="margin-bottom:12px">
        Your new key is ready. You can also reveal or copy it later from the API Keys table.
      </div>
      <div class="field" style="margin-bottom:12px">
        <span>Name</span>
        <div><strong>${ui.esc(created.name)}</strong></div>
      </div>
      <div class="field">
        <span>Secret Key</span>
        <div class="secret-box">
          <code id="created-key-value">${ui.esc(created.key)}</code>
          <button type="button" class="btn btn-primary btn-sm" id="copy-created-key">
            ${ui.icons.copy}
            <span>Copy</span>
          </button>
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
          <span>Expires at <span class="muted small">(optional)</span></span>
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

  for (const btn of container.querySelectorAll('[data-action="toggle-reveal-key"]')) {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      if (state.revealedKeys.has(id)) {
        state.revealedKeys.delete(id);
        render(container, ctx);
        return;
      }
      state.revealingIds.add(id);
      render(container, ctx);
      try {
        const key = await fetchFullKey(id, api);
        state.revealedKeys.set(id, key);
      } catch (err) {
        ui.toast(err?.message || "Failed to reveal key", "err");
      } finally {
        state.revealingIds.delete(id);
        render(container, ctx);
      }
    });
  }

  for (const btn of container.querySelectorAll('[data-action="copy-key"]')) {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const name = btn.dataset.name || "API key";
      state.revealingIds.add(id);
      render(container, ctx);
      try {
        const key = await fetchFullKey(id, api);
        await ui.copyText(key, `Copied key "${name}"`);
      } catch (err) {
        ui.toast(err?.message || "Failed to copy key", "err");
      } finally {
        state.revealingIds.delete(id);
        render(container, ctx);
      }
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
        state.revealedKeys.delete(id);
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
    // Prune any revealed keys that were deleted
    const ids = new Set(state.keys.map((k) => k.id));
    for (const id of state.revealedKeys.keys()) {
      if (!ids.has(id)) state.revealedKeys.delete(id);
    }
  } catch (err) {
    state.error = err?.message || "Failed to load endpoint data";
    if (err?.status === 401) throw err;
  } finally {
    state.loading = false;
  }
  render(container, ctx);
}
