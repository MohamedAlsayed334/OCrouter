// OCRouter — Admin REST API aggregator.
// All handlers here are mounted behind auth.requireAdmin (session cookie) in app.js.
import { createKeyHandlers } from "./keys.js";
import { createOpencodeHandlers } from "./opencode.js";
import { createModelHandlers } from "./models.js";
import { createProxyHandlers } from "./proxies.js";
import { createUsageHandlers } from "./usage.js";

export function createAdminHandlers({ host, port }) {
  return {
    ...createKeyHandlers({ host, port }),
    ...createOpencodeHandlers(),
    ...createModelHandlers({ host, port }),
    ...createProxyHandlers(),
    ...createUsageHandlers(),
  };
}
