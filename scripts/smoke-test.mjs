// Session 1 smoke test: boots server.js on a scratch DATA_DIR + port and
// exercises /health, auth login/me/logout, the protected route, and static
// path-traversal rejection. Run: npm test
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASSWORD = "smoke-test-password";
let failures = 0;

function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const port = await freePort();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocrouter-slim-test-"));
const base = `http://127.0.0.1:${port}`;
console.log(`booting on ${base}, DATA_DIR=${dataDir}`);

const child = spawn(process.execPath, ["server.js"], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    ADMIN_PASSWORD: PASSWORD,
    SESSION_SECRET: "smoke-test-session-secret",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const exitPromise = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
let serverLog = "";
child.stdout.on("data", (d) => { serverLog += d; });
child.stderr.on("data", (d) => { serverLog += d; });

async function waitForHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return r;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not become healthy.\n--- server output ---\n${serverLog}`);
}

try {
  const healthRes = await waitForHealth();
  const health = await healthRes.json();
  check("GET /health 200 + db ok", healthRes.status === 200 && health.status === "ok" && health.db === true, JSON.stringify(health));
  check("GET /health reports a driver", typeof health.driver === "string" && health.driver.length > 0, health.driver);
  check("SQLite file created under DATA_DIR", fs.existsSync(path.join(dataDir, "db", "data.sqlite")));

  const wrong = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "wrong-password" }),
  });
  check("login wrong password -> 401", wrong.status === 401, `status=${wrong.status}`);

  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const setCookie = login.headers.get("set-cookie") || "";
  check("login correct password -> 200", login.status === 200, `status=${login.status}`);
  check("login sets HttpOnly SameSite=Lax cookie", /ocrouter_session=/.test(setCookie) && /HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), setCookie);
  const cookie = setCookie.split(";")[0];

  const meAuthed = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
  check("GET /api/auth/me with cookie -> {authenticated:true}", meAuthed.status === 200 && (await meAuthed.json()).authenticated === true);

  const meAnon = await fetch(`${base}/api/auth/me`);
  check("GET /api/auth/me without cookie -> {authenticated:false}", meAnon.status === 200 && (await meAnon.json()).authenticated === false);

  const pingAnon = await fetch(`${base}/api/admin/ping`);
  check("protected route without cookie -> 401", pingAnon.status === 401, `status=${pingAnon.status}`);

  const pingAuthed = await fetch(`${base}/api/admin/ping`, { headers: { cookie } });
  check("protected route with cookie -> 200", pingAuthed.status === 200, `status=${pingAuthed.status}`);

  const badCookie = await fetch(`${base}/api/admin/ping`, { headers: { cookie: "ocrouter_session=1.2.forged" } });
  check("protected route with forged cookie -> 401", badCookie.status === 401, `status=${badCookie.status}`);

  const index = await fetch(`${base}/`);
  const indexText = await index.text();
  check("GET / serves public/index.html", index.status === 200 && /OCRouter/.test(indexText));

  const traversal = await fetch(`${base}/../package.json`);
  const traversalRejected = traversal.status === 403 || traversal.status === 404;
  const traversalText = await traversal.text();
  check("path traversal /../package.json rejected", traversalRejected && !traversalText.includes("ocrouter-slim"), `status=${traversal.status}`);

  const logout = await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { cookie } });
  const clearing = logout.headers.get("set-cookie") || "";
  check("logout clears cookie", logout.status === 200 && /ocrouter_session=;/.test(clearing) && /Max-Age=0/.test(clearing), clearing);

  const meAfterLogout = await fetch(`${base}/api/auth/me`, { headers: { cookie: "ocrouter_session=" } });
  check("GET /api/auth/me after logout -> {authenticated:false}", (await meAfterLogout.json()).authenticated === false);
} finally {
  child.kill("SIGTERM");
  const exited = await Promise.race([
    exitPromise,
    new Promise((r) => setTimeout(() => r("timeout"), 8000)),
  ]);
  // On Windows, child.kill("SIGTERM") terminates the process without running
  // Node signal handlers (code=null, signal=SIGTERM); on POSIX the handler
  // closes the server and exits 0. Both count as a clean stop here.
  const cleanStop = exited !== "timeout" && (exited.code === 0 || exited.signal === "SIGTERM" || exited.signal === "SIGINT");
  check("server exits cleanly on SIGTERM", cleanStop, `exit=${JSON.stringify(exited)}`);
  if (exited === "timeout") child.kill("SIGKILL");
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED\n--- server output ---\n${serverLog}`);
process.exit(failures === 0 ? 0 : 1);
