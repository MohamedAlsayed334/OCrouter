// OCRouter — standalone HTTP server entrypoint.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { getAdapter } from "./src/lib/db/driver.js";
import { initDb } from "./src/lib/db/index.js";
import { flushRequestDetails } from "./src/lib/db/repos/requestDetailsRepo.js";

// Optional .env support without a dependency (Node >= 22). Silently skipped if absent.
try {
  if (typeof process.loadEnvFile === "function") process.loadEnvFile();
} catch {}

const PORT = parseInt(process.env.PORT || "20128", 10);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_BODY_MB = Number(process.env.MAX_BODY_MB || "128");

export function createServer() {
  return createApp({ host: HOST, port: PORT, maxBodyMb: MAX_BODY_MB }).server;
}

async function main() {
  await initDb();
  const db = await getAdapter();
  const { server, auth } = createApp({ host: HOST, port: PORT, maxBodyMb: MAX_BODY_MB });

  if (await auth.usingDefaultPassword()) {
    console.warn(
      "[auth] WARNING: ADMIN_PASSWORD is not set and no adminPasswordHash is stored in settings. " +
      'Using default password "ocrouter" — set ADMIN_PASSWORD in .env for production.'
    );
  }

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down…`);
    try { await flushRequestDetails(); } catch {}
    server.close(async () => {
      try { db.close?.(); } catch {}
      process.exit(0);
    });
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 5000).unref?.();
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  server.listen(PORT, HOST, () => {
    console.log(`[server] OCRouter listening on http://${HOST}:${PORT} (driver: ${db.driver}, maxBody: ${MAX_BODY_MB}MB)`);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error("[server] fatal:", e);
    process.exit(1);
  });
}
