/**
 * Token refresh module - OpenCode-only build.
 * OpenCode Free uses noAuth (`Bearer public`), so OAuth token refresh is a no-op.
 */

export const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

const noopAsync = async () => null;

export const refreshAccessToken = noopAsync;
export const refreshKimiToken = noopAsync;
export const refreshClineToken = noopAsync;
export const refreshClaudeOAuthToken = noopAsync;
export const refreshGoogleToken = noopAsync;
export const refreshCodexToken = noopAsync;
export const refreshKiroToken = noopAsync;
export const refreshIflowToken = noopAsync;
export const refreshGitHubToken = noopAsync;
export const refreshCopilotToken = noopAsync;
export const refreshCodebuddyToken = noopAsync;
export const refreshCodebuddyIntlToken = noopAsync;
export const refreshTraeToken = noopAsync;
export const refreshZedToken = noopAsync;
export const refreshWindsurfToken = noopAsync;
export const refreshMiniMaxCodeToken = noopAsync;
export const refreshNousToken = noopAsync;
export const refreshChatgptToken = noopAsync;
export const refreshVertexToken = noopAsync;
export const refreshTokenByProvider = noopAsync;
export const getAccessToken = noopAsync;

export function classifyOAuthRefreshError() {
  return null;
}

export function isUnrecoverableRefreshError() {
  return false;
}

export function getRefreshLeadMs() {
  return TOKEN_EXPIRY_BUFFER_MS;
}

export function parseVertexSaJson() {
  return null;
}

export function formatProviderCredentials(_provider, credentials = {}) {
  return {
    apiKey: credentials.apiKey,
    accessToken: credentials.accessToken,
    refreshToken: credentials.refreshToken,
  };
}

export async function getAllAccessTokens() {
  return {};
}

export async function refreshWithRetry(refreshFn, maxRetries = 3, log = null) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
    try {
      const result = await refreshFn();
      if (result) return result;
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `Attempt ${attempt + 1}/${maxRetries} failed: ${error.message}`);
    }
  }
  return null;
}
