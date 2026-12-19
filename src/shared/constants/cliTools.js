export const CLAUDE_COMPACT_HEADER = "x-9router-compact-model";
export const CLAUDE_COMPACT_TRIGGERS = ["auto", "manual", "reactive"];
const MAX_COMPACT_MODEL_LENGTH = 512;

export function isValidClaudeCompactModel(model) {
  return typeof model === "string" && model.length <= MAX_COMPACT_MODEL_LENGTH &&
    /^[\x20-\x7E]+$/.test(model) && !model.includes(",") &&
    model.trim().replace(/\[1m\]$/i, "").trim().length > 0;
}

export function readCompactHeaders(env) {
  const headers = env?.ANTHROPIC_CUSTOM_HEADERS;
  const other = [];
  let model = "";
  for (const line of typeof headers === "string" ? headers.split(/\r?\n/) : []) {
    const colon = line.indexOf(":");
    if (colon < 0 || line.slice(0, colon).trim().toLowerCase() !== CLAUDE_COMPACT_HEADER) {
      other.push(line);
      continue;
    }
    model = line.slice(colon + 1).trim();
  }
  return { model, other: other.join("\n") };
}

// Return only the compact-related fields for both Apply and Manual Config.
export function claudeCompactConfig(model, settings = {}) {
  const { other } = readCompactHeaders(settings.env);
  const previous = settings._9routerCompactRestore;
  return {
    _9routerCompactRestore: {
      hints: previous ? previous.hints : settings.env?.CLAUDE_CODE_GATEWAY_HINT_HEADERS,
      precompute: previous ? previous.precompute : settings.precomputeCompactionEnabled,
    },
    precomputeCompactionEnabled: false,
    env: {
      CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1",
      ANTHROPIC_CUSTOM_HEADERS: [other, `${CLAUDE_COMPACT_HEADER}: ${model}`].filter(Boolean).join("\n"),
    },
  };
}

// CLI Tools configuration

export const MITM_TOOLS = {};

export const CLI_TOOLS = {
  opencode: {
    id: "opencode",
    name: "OpenCode",
    image: "/providers/opencode.png",
    color: "#E87040",
    description: "OpenCode AI Terminal Assistant",
    configType: "custom",
  },
};

// Get all provider models for mapping dropdown
export const getProviderModelsForMapping = (providers) => {
  const result = [];
  providers.forEach(conn => {
    if (conn.isActive && (conn.testStatus === "active" || conn.testStatus === "success")) {
      result.push({
        connectionId: conn.id,
        provider: conn.provider,
        name: conn.name,
        models: conn.models || [],
      });
    }
  });
  return result;
};
