const api = require("../api/client");
const { pause } = require("../utils/input");
const { showStatus } = require("../utils/display");
const { showMenuWithBack, showListMenu } = require("../utils/menuHelper");

const COLORS = {
  reset: "\x1b[0m",
  cyan: "\x1b[36m",
  dim: "\x1b[2m"
};

const PROVIDER = { id: "opencode", alias: "oc", name: "OpenCode Free" };

function getModelIds(data) {
  return (data?.data || [])
    .map((m) => m.id)
    .filter((id) => typeof id === "string" && !id.startsWith("combo:"));
}

function buildProviderHeader(data) {
  const lines = [
    `Provider: ${COLORS.cyan}${PROVIDER.name}${COLORS.reset}`,
    `Alias:    ${COLORS.cyan}${PROVIDER.alias}${COLORS.reset}`,
    `Status:   ${COLORS.cyan}Always available (no auth required)${COLORS.reset}`,
  ];

  if (data?.error) {
    lines.push(`${COLORS.dim}Models: unavailable (${data.error})${COLORS.reset}`);
  } else if (data?.models?.length) {
    const preview = data.models.slice(0, 8).join(", ");
    const more = data.models.length > 8 ? ` (+${data.models.length - 8} more)` : "";
    lines.push(`Models:   ${COLORS.dim}${preview}${more}${COLORS.reset}`);
  } else {
    lines.push(`Models:   ${COLORS.dim}none discovered yet${COLORS.reset}`);
  }

  return lines.join("\n");
}

async function showModelsMenu(breadcrumb = []) {
  await showListMenu({
    title: `🔌 ${PROVIDER.name} Models`,
    breadcrumb,
    backLabel: "← Back to Providers",
    headerContent: `Alias: ${COLORS.cyan}${PROVIDER.alias}${COLORS.reset}\nModels are fetched live from OpenCode.\n`,
    fetchItems: async () => {
      const result = await api.getAvailableModels();
      if (!result.success) {
        showStatus(`Failed to fetch models: ${result.error}`, "error");
        await pause();
        return null;
      }
      const items = (result.data?.data || [])
        .filter((m) => typeof m.id === "string")
        .map((m) => ({ id: m.id, ownedBy: m.owned_by }));
      return { items };
    },
    formatItem: (m) => `${m.id}${m.ownedBy ? ` ${COLORS.dim}(${m.ownedBy})${COLORS.reset}` : ""}`,
    onSelect: async () => {},
  });
}

/**
 * OpenCode-only provider menu. OpenCode Free needs no credentials or connections,
 * so this menu is informational rather than a connection manager.
 * @param {Array<string>} breadcrumb
 */
async function showProvidersMenu(breadcrumb = []) {
  await showMenuWithBack({
    title: "🔌 Providers",
    breadcrumb,
    refresh: async () => {
      const result = await api.getAvailableModels();
      if (!result.success) return { models: [], error: result.error };
      return { models: getModelIds(result.data) };
    },
    headerContent: buildProviderHeader,
    items: [
      {
        label: (data) => `${PROVIDER.name} (${PROVIDER.alias}) — ${data?.models?.length ?? 0} live models`,
        action: async () => {
          await showModelsMenu([...breadcrumb, PROVIDER.name]);
          return true;
        },
      }
    ]
  });
}

module.exports = { showProvidersMenu };
