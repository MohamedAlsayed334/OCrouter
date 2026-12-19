// OCRouter dashboard shell: auth check, login/logout, tab routing, and UI helpers.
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
// Shared SVG Icons
// ---------------------------------------------------------------------------
export const icons = {
  copy: `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>`,
  check: `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`,
  eye: `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>`,
  eyeOff: `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"></path><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"></path><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"></path><line x1="2" x2="22" y1="2" y2="22"></line></svg>`,
  refresh: `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path><path d="M16 16h5v5"></path></svg>`,
  plus: `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`,
  chevronDown: `<svg class="icon icon-sm chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>`,
};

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
    el.classList.add("toast-out");
    setTimeout(() => el.remove(), 180);
  }, 3000);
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

let activeModalCleanup = null;

export function openModal({ title, bodyHtml, onMount, onClose, closeLabel = "Close" }) {
  if (typeof activeModalCleanup === "function") {
    activeModalCleanup();
  }
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-header">
        <h3>${esc(title)}</h3>
        <button type="button" class="icon-btn icon-btn-sm" data-modal-close aria-label="${esc(closeLabel)}">&times;</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  `;
  root.hidden = false;

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    root.hidden = true;
    root.innerHTML = "";
    root.removeEventListener("click", onBackdrop);
    document.removeEventListener("keydown", onKey);
    if (activeModalCleanup === cleanup) activeModalCleanup = null;
  };

  const close = (byUser = true) => {
    cleanup();
    if (byUser && typeof onClose === "function") onClose();
  };

  const onKey = (e) => {
    if (e.key === "Escape") close(true);
  };

  const onBackdrop = (e) => {
    if (e.target === root) close(true);
  };

  activeModalCleanup = cleanup;
  root.querySelector("[data-modal-close]")?.addEventListener("click", () => close(true));
  root.addEventListener("click", onBackdrop);
  document.addEventListener("keydown", onKey);

  if (typeof onMount === "function") {
    onMount(root.querySelector(".modal"), () => close(false));
  }
  return () => close(false);
}

export function confirmModal({ title, message, confirmText = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val, close) => {
      if (settled) return;
      settled = true;
      if (close) close();
      resolve(val);
    };
    openModal({
      title,
      bodyHtml: `
        <p style="margin:0;color:var(--text-muted)">${esc(message)}</p>
        <div class="modal-footer">
          <button type="button" class="btn" data-confirm-cancel>Cancel</button>
          <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-confirm-ok>${esc(confirmText)}</button>
        </div>
      `,
      onClose: () => finish(false),
      onMount: (modal, close) => {
        modal.querySelector("[data-confirm-cancel]")?.addEventListener("click", () => finish(false, close));
        modal.querySelector("[data-confirm-ok]")?.addEventListener("click", () => finish(true, close));
      },
    });
  });
}

const ui = { esc, formatDate, formatNumber, formatLatency, toast, copyText, openModal, confirmModal, icons };

// ---------------------------------------------------------------------------
// Theme toggle (icon button reflecting effective dark/light mode)
// ---------------------------------------------------------------------------
function getEffectiveTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "dark" || explicit === "light") return explicit;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function initTheme() {
  const saved = localStorage.getItem("ocrouter_theme");
  if (saved === "dark" || saved === "light") {
    document.documentElement.dataset.theme = saved;
  }
  const btn = document.getElementById("theme-toggle");
  const updateState = () => {
    const eff = getEffectiveTheme();
    const label = eff === "dark" ? "Switch to light mode" : "Switch to dark mode";
    if (btn) {
      btn.dataset.effectiveTheme = eff;
      btn.title = label;
      btn.setAttribute("aria-label", label);
    }
  };
  updateState();
  btn?.addEventListener("click", () => {
    const next = getEffectiveTheme() === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("ocrouter_theme", next);
    updateState();
  });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
    if (!localStorage.getItem("ocrouter_theme")) updateState();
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
