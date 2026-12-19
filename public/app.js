// OCRouter-slim dashboard shell: auth check, login/logout, tab routing, and UI helpers.
import { api, onUnauthorized } from "./api.js";
import * as keysTab from "./tabs/keys.js";
import * as opencodeTab from "./tabs/opencode.js";
import * as proxiesTab from "./tabs/proxies.js";
import * as usageTab from "./tabs/usage.js";

const TAB_REGISTRY = {
  keys: { module: keysTab, panelId: "panel-keys" },
  opencode: { module: opencodeTab, panelId: "panel-opencode" },
  proxies: { module: proxiesTab, panelId: "panel-proxies" },
  usage: { module: usageTab, panelId: "panel-usage" },
};

const loadedTabs = new Set();
let activeTab = null;

// ---------------------------------------------------------------------------
// Shared UI helpers (passed to each tab module)
// ---------------------------------------------------------------------------
export function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatNumber(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "0";
  return num.toLocaleString();
}

export function formatLatency(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return "—";
  return `${Math.round(num)} ms`;
}

export function toast(message, kind = "info") {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast ${kind === "ok" ? "ok" : kind === "err" ? "err" : ""}`.trim();
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3200);
}

export async function copyText(text, label = "Copied to clipboard") {
  const value = String(text ?? "");
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
    } else {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    toast(label, "ok");
    return true;
  } catch {
    toast("Copy failed — select and copy manually", "err");
    return false;
  }
}

export function openModal({ title, bodyHtml, onMount, closeLabel = "Close" }) {
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-header">
        <h3>${esc(title)}</h3>
        <button type="button" class="btn btn-ghost btn-sm" data-modal-close aria-label="${esc(closeLabel)}">&times;</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  `;
  root.hidden = false;

  const close = () => {
    root.hidden = true;
    root.innerHTML = "";
    document.removeEventListener("keydown", onKey);
  };

  const onKey = (e) => {
    if (e.key === "Escape") close();
  };

  root.querySelector("[data-modal-close]")?.addEventListener("click", close);
  root.addEventListener("click", (e) => {
    if (e.target === root) close();
  }, { once: false });
  document.addEventListener("keydown", onKey);

  if (typeof onMount === "function") {
    onMount(root.querySelector(".modal"), close);
  }
  return close;
}

export function confirmModal({ title, message, confirmText = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val, close) => {
      if (settled) return;
      settled = true;
      close();
      resolve(val);
    };
    openModal({
      title,
      bodyHtml: `
        <p style="margin:0">${esc(message)}</p>
        <div class="modal-footer">
          <button type="button" class="btn" data-confirm-cancel>Cancel</button>
          <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-confirm-ok>${esc(confirmText)}</button>
        </div>
      `,
      onMount: (modal, close) => {
        modal.querySelector("[data-confirm-cancel]")?.addEventListener("click", () => finish(false, close));
        modal.querySelector("[data-confirm-ok]")?.addEventListener("click", () => finish(true, close));
        modal.querySelector("[data-modal-close]")?.addEventListener("click", () => finish(false, close));
      },
    });
  });
}

const ui = { esc, formatDate, formatNumber, formatLatency, toast, copyText, openModal, confirmModal };

// ---------------------------------------------------------------------------
// Theme toggle
// ---------------------------------------------------------------------------
function initTheme() {
  const saved = localStorage.getItem("ocrouter_theme");
  if (saved === "dark" || saved === "light") {
    document.documentElement.dataset.theme = saved;
  }
  const btn = document.getElementById("theme-toggle");
  const updateLabel = () => {
    const cur = document.documentElement.dataset.theme;
    btn.textContent = cur === "dark" ? "Light" : cur === "light" ? "Dark" : "Theme";
  };
  updateLabel();
  btn?.addEventListener("click", () => {
    const cur = document.documentElement.dataset.theme;
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const next = cur ? (cur === "dark" ? "light" : "dark") : (prefersDark ? "light" : "dark");
    document.documentElement.dataset.theme = next;
    localStorage.setItem("ocrouter_theme", next);
    updateLabel();
  });
}

// ---------------------------------------------------------------------------
// Views & Tabs
// ---------------------------------------------------------------------------
function showBoot() {
  document.getElementById("boot-view").hidden = false;
  document.getElementById("login-view").hidden = true;
  document.getElementById("app-view").hidden = true;
}

function showLogin(errorMessage = "") {
  document.getElementById("boot-view").hidden = true;
  document.getElementById("app-view").hidden = true;
  document.getElementById("login-view").hidden = false;
  const errEl = document.getElementById("login-error");
  if (errorMessage) {
    errEl.textContent = errorMessage;
    errEl.hidden = false;
  } else {
    errEl.textContent = "";
    errEl.hidden = true;
  }
  loadedTabs.clear();
  activeTab = null;
  const pw = document.getElementById("login-password");
  if (pw) {
    pw.value = "";
    pw.focus();
  }
}

function showApp() {
  document.getElementById("boot-view").hidden = true;
  document.getElementById("login-view").hidden = true;
  document.getElementById("app-view").hidden = false;
  const fromHash = location.hash.replace(/^#/, "").trim();
  const initial = TAB_REGISTRY[fromHash] ? fromHash : "keys";
  switchTab(initial);
}

async function switchTab(tabId) {
  if (!TAB_REGISTRY[tabId]) return;
  activeTab = tabId;
  if (location.hash !== `#${tabId}`) {
    history.replaceState(null, "", `#${tabId}`);
  }

  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.setAttribute("aria-selected", btn.dataset.tab === tabId ? "true" : "false");
  }
  for (const [id, entry] of Object.entries(TAB_REGISTRY)) {
    const panel = document.getElementById(entry.panelId);
    if (panel) panel.hidden = id !== tabId;
  }

  const { module, panelId } = TAB_REGISTRY[tabId];
  const panel = document.getElementById(panelId);
  if (!loadedTabs.has(tabId) && panel) {
    loadedTabs.add(tabId);
    try {
      await module.load(panel, { api, ui });
    } catch (e) {
      loadedTabs.delete(tabId);
      if (e?.status !== 401) {
        toast(e?.message || "Failed to load tab", "err");
      }
    }
  }
}

function bindEvents() {
  onUnauthorized(() => {
    showLogin("Session expired. Please sign in again.");
  });

  document.getElementById("login-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pw = document.getElementById("login-password").value;
    const submitBtn = document.getElementById("login-submit");
    const errEl = document.getElementById("login-error");
    errEl.hidden = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "Signing in…";
    try {
      await api.post("/api/auth/login", { password: pw }, { skipAuthRedirect: true });
      showApp();
    } catch (err) {
      errEl.textContent = err?.message || "Invalid password";
      errEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Sign in";
    }
  });

  document.getElementById("logout-btn")?.addEventListener("click", async () => {
    try {
      await api.post("/api/auth/logout", {}, { skipAuthRedirect: true });
    } catch {}
    showLogin();
    toast("Signed out", "ok");
  });

  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.addEventListener("click", () => {
      switchTab(btn.dataset.tab);
    });
  }

  window.addEventListener("hashchange", () => {
    const id = location.hash.replace(/^#/, "").trim();
    if (document.getElementById("app-view").hidden) return;
    if (TAB_REGISTRY[id] && id !== activeTab) switchTab(id);
  });
}

async function boot() {
  initTheme();
  bindEvents();
  showBoot();
  try {
    const me = await api.get("/api/auth/me", { skipAuthRedirect: true });
    if (me?.authenticated) {
      showApp();
    } else {
      showLogin();
    }
  } catch (e) {
    showLogin(e?.message || "Unable to reach server.");
  }
}

boot();
