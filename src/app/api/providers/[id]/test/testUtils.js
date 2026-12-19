import { getProviderConnectionById, updateProviderConnection } from "@/models";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";

export function classifyOAuthProbeResult(res) {
  return { valid: Boolean(res?.ok), error: res?.ok ? null : `HTTP ${res?.status ?? "unknown"}` };
}

async function testConnectionWithProxy(connection, effectiveProxy) {
  const provider = connection.provider;

  const runFetch = (url, init = {}) =>
    proxyAwareFetch(url, { ...init, signal: init.signal || AbortSignal.timeout(10000) }, effectiveProxy);

  if (provider === "opencode") {
    try {
      const res = await runFetch("https://opencode.ai/zen/v1/models", {
        headers: { Authorization: "Bearer public", "User-Agent": "opencode/latest/2.0.26/cli" },
      });
      return { valid: res.ok, error: res.ok ? null : "OpenCode free tier unavailable" };
    } catch (err) {
      return { valid: false, error: err?.message || "OpenCode free tier unavailable" };
    }
  }

  if (isOpenAICompatibleProvider(provider)) {
    const baseUrl = connection.providerSpecificData?.baseUrl?.replace(/\/$/, "");
    if (!baseUrl) return { valid: false, error: "Missing baseUrl" };
    try {
      const res = await runFetch(`${baseUrl}/models`, {
        headers: { Authorization: `Bearer ${connection.apiKey || ""}` },
      });
      return { valid: res.ok, error: res.ok ? null : `HTTP ${res.status}` };
    } catch (err) {
      return { valid: false, error: err?.message || "Request failed" };
    }
  }

  if (isAnthropicCompatibleProvider(provider)) {
    const baseUrl = connection.providerSpecificData?.baseUrl?.replace(/\/$/, "");
    if (!baseUrl) return { valid: false, error: "Missing baseUrl" };
    try {
      const res = await runFetch(`${baseUrl}/models`, {
        headers: { "x-api-key": connection.apiKey || "", "anthropic-version": "2023-06-01" },
      });
      return { valid: res.ok, error: res.ok ? null : `HTTP ${res.status}` };
    } catch (err) {
      return { valid: false, error: err?.message || "Request failed" };
    }
  }

  return { valid: false, error: `Unsupported provider: ${provider}. Only OpenCode is enabled.` };
}

/**
 * Test a single connection by ID, update DB, and return result.
 */
export async function testSingleConnection(id) {
  const connection = await getProviderConnectionById(id);
  if (!connection) {
    return { valid: false, error: "Connection not found", latencyMs: 0, testedAt: new Date().toISOString() };
  }

  const effectiveProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

  if (effectiveProxy.connectionProxyEnabled && effectiveProxy.connectionProxyUrl && !effectiveProxy.vercelRelayUrl) {
    const proxyResult = await testProxyUrl({ proxyUrl: effectiveProxy.connectionProxyUrl });
    if (!proxyResult.ok) {
      const proxyError = proxyResult.error || `Proxy test failed with status ${proxyResult.status}`;
      await updateProviderConnection(id, {
        testStatus: "error",
        lastError: proxyError,
        lastErrorAt: new Date().toISOString(),
      });
      return { valid: false, error: proxyError, latencyMs: 0, testedAt: new Date().toISOString() };
    }
  }

  const start = Date.now();
  const result = await testConnectionWithProxy(connection, effectiveProxy);
  const latencyMs = Date.now() - start;

  await updateProviderConnection(id, {
    testStatus: result.valid ? "active" : "error",
    lastError: result.valid ? null : result.error,
    lastErrorAt: result.valid ? null : new Date().toISOString(),
  });

  return {
    valid: result.valid,
    error: result.error,
    refreshed: false,
    latencyMs,
    testedAt: new Date().toISOString(),
  };
}
