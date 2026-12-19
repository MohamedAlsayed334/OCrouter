// Password session auth for OCRouter.
// Only node:crypto: scryptSync + timingSafeEqual for password verification,
// createHmac (HMAC-SHA256) for signing the session cookie, randomUUID for ids.
import { createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { getSettings } from "./src/lib/db/repos/settingsRepo.js";

export const SESSION_COOKIE = "ocrouter_session";
export const DEFAULT_ADMIN_PASSWORD = "ocrouter";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const KEY_LEN = 64;

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

// Stored hash format: "scrypt:<saltHex>:<hashHex>"
export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, KEY_LEN);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export function verifyPassword(candidate, stored) {
  if (!candidate || typeof candidate !== "string" || !stored) return false;
  const parts = String(stored).split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  let expected;
  try {
    expected = Buffer.from(parts[2], "hex");
    const actual = scryptSync(candidate, Buffer.from(parts[1], "hex"), KEY_LEN);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

export function createAuth() {
  const envPassword = process.env.ADMIN_PASSWORD || process.env.INITIAL_PASSWORD || "";
  // Hash the env password once at boot so verification always goes through scrypt.
  const envHash = envPassword ? hashPassword(envPassword) : null;
  // Fallback hash used only when no env password AND no stored DB password hash exist.
  const defaultHash = hashPassword(DEFAULT_ADMIN_PASSWORD);

  let secret = process.env.SESSION_SECRET || "";
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    console.warn("[auth] SESSION_SECRET is not set — using an ephemeral secret; sessions will not survive a restart.");
  }

  const cookieAttrs = () => {
    const base = `Path=/; HttpOnly; SameSite=Lax`;
    return process.env.AUTH_COOKIE_SECURE === "true" ? `${base}; Secure` : base;
  };

  function sign(payload) {
    return createHmac("sha256", secret).update(payload).digest("base64url");
  }

  function issueSession(res) {
    const exp = Date.now() + SESSION_TTL_MS;
    const payload = `${exp}.${randomUUID()}`;
    const token = `${payload}.${sign(payload)}`;
    res.setHeader("Set-Cookie", `${SESSION_COOKIE}=${token}; ${cookieAttrs()}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
  }

  function clearSession(res) {
    res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; ${cookieAttrs()}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
  }

  function isAuthenticated(req) {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [expStr, , sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = sign(`${expStr}.${parts[1]}`);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async function hasStoredPasswordHash() {
    try {
      const settings = await getSettings();
      return typeof settings?.adminPasswordHash === "string" && settings.adminPasswordHash.startsWith("scrypt:");
    } catch {
      return false;
    }
  }

  async function usingDefaultPassword() {
    if (envHash) return false;
    return !(await hasStoredPasswordHash());
  }

  // Always configured: ADMIN_PASSWORD (or INITIAL_PASSWORD) wins, then stored
  // settings.adminPasswordHash, and finally the built-in default ("ocrouter").
  async function passwordConfigured() {
    return true;
  }

  async function verifyLogin(password) {
    if (envHash) return verifyPassword(password, envHash);
    try {
      const settings = await getSettings();
      if (typeof settings?.adminPasswordHash === "string" && settings.adminPasswordHash.startsWith("scrypt:")) {
        return verifyPassword(password, settings.adminPasswordHash);
      }
    } catch {}
    return verifyPassword(password, defaultHash);
  }

  // Guard for admin routes. Returns true when authenticated; otherwise writes 401 JSON.
  function requireAdmin(req, res) {
    if (isAuthenticated(req)) return true;
    sendJson(res, 401, { error: "unauthorized" });
    return false;
  }

  return {
    requireAdmin,
    isAuthenticated,
    passwordConfigured,
    usingDefaultPassword,
    verifyLogin,
    issueSession,
    clearSession,
    sendJson,
  };
}
