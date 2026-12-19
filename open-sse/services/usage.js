/**
 * Usage Fetcher - OpenCode-only build
 * OpenCode Free has no upstream quota/usage endpoint.
 */

export async function getCodexUsage() {
  return { message: "Provider removed in OpenCode-only build" };
}

export async function consumeCodexRateLimitResetCredit() {
  return { ok: false, error: "Provider removed in OpenCode-only build" };
}

export async function getCodexRateLimitResetCredits() {
  return { credits: [] };
}

export async function consumeClaudeResetGrant() {
  return { ok: false, error: "Provider removed in OpenCode-only build" };
}

export async function getUsageForProvider(connection) {
  return { message: `Usage API not implemented for ${connection?.provider || "unknown"}` };
}
