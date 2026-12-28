// Single source: build PROVIDERS from registry/{id}.js (transport metadata).
import REGISTRY from "./registry/index.js";
import { PROVIDER_DEFAULTS } from "./schema.js";

function buildTransport(transport) {
  const t = { ...transport };
  if (!t.format) t.format = PROVIDER_DEFAULTS.format;
  return t;
}

export const PROVIDERS = {};
for (const entry of REGISTRY) {
  if (entry.transport) {
    PROVIDERS[entry.id] = buildTransport(entry.transport);
    if (entry.transports) PROVIDERS[entry.id].transports = entry.transports;
  }
}
