import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { FILTERS } from "../../suggested-models/filters.js";

const withModelCapabilities = (provider, models) => {
  if (!Array.isArray(models)) return [];
  return models.map((model) => {
    const id = model?.id || model?.slug || model?.model;
    if (!id) return model;
    const caps = getCapabilitiesForModel(provider, id);
    const thinkingLevels = getThinkingLevels(provider, id);
    return {
      ...model,
      id,
      ...(model.name ? {} : { name: id }),
      ...(caps ? { capabilities: caps } : {}),
      ...(thinkingLevels?.length ? { thinkingLevels } : {}),
    };
  });
};

export async function GET(_request, { params }) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);
    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    const provider = connection.provider;
    const effectiveProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    const fetchWithProxy = (url, init = {}) =>
      proxyAwareFetch(url, { ...init, signal: init.signal || AbortSignal.timeout(15000) }, effectiveProxy);

    if (provider === "opencode") {
      const res = await fetchWithProxy("https://opencode.ai/zen/v1/models", {
        headers: {
          Authorization: "Bearer public",
          "User-Agent": "opencode/latest/2.0.26/cli",
        },
      });
      if (!res.ok) {
        return NextResponse.json({ error: `Failed to fetch OpenCode models (HTTP ${res.status})` }, { status: 502 });
      }
      const data = await res.json();
      const rawModels = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      const filtered = FILTERS["opencode-free"](rawModels);
      return NextResponse.json({ models: withModelCapabilities("opencode", filtered) });
    }

    if (isOpenAICompatibleProvider(provider) || isAnthropicCompatibleProvider(provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl?.replace(/\/$/, "");
      if (!baseUrl) {
        return NextResponse.json({ models: [] });
      }
      const headers = isAnthropicCompatibleProvider(provider)
        ? { "x-api-key": connection.apiKey || "", "anthropic-version": "2023-06-01" }
        : { Authorization: `Bearer ${connection.apiKey || ""}` };
      const res = await fetchWithProxy(`${baseUrl}/models`, { headers });
      if (!res.ok) {
        return NextResponse.json({ error: `Failed to fetch models (HTTP ${res.status})` }, { status: 502 });
      }
      const data = await res.json();
      const rawModels = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      return NextResponse.json({ models: withModelCapabilities(provider, rawModels) });
    }

    return NextResponse.json({ models: [] });
  } catch (error) {
    console.error("Error fetching provider models:", error);
    return NextResponse.json({ error: error.message || "Failed to fetch models" }, { status: 500 });
  }
}
