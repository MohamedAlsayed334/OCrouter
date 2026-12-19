import { NextResponse } from "next/server";
import { getProviderNodeById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, AI_PROVIDERS } from "@/shared/constants/providers";
import { normalizeProviderId } from "@/lib/providerNormalization";

// POST /api/providers/validate - Validate provider configuration
export async function POST(request) {
  try {
    const body = await request.json();
    const provider = normalizeProviderId(body.provider);
    const { apiKey } = body;

    const isNoAuth = AI_PROVIDERS[provider]?.noAuth === true;
    if (!provider || (!apiKey && !isNoAuth)) {
      return NextResponse.json({ error: "Provider and API key required" }, { status: 400 });
    }

    if (provider === "opencode" || isNoAuth) {
      return NextResponse.json({ valid: true, error: null });
    }

    if (isOpenAICompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "OpenAI Compatible node not found" }, { status: 404 });
      }
      const modelsUrl = `${node.baseUrl?.replace(/\/$/, "")}/models`;
      const res = await fetch(modelsUrl, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      return NextResponse.json({ valid: res.ok, error: res.ok ? null : `HTTP ${res.status}` });
    }

    if (isAnthropicCompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Anthropic Compatible node not found" }, { status: 404 });
      }
      const baseUrl = node.baseUrl?.replace(/\/$/, "");
      const res = await fetch(`${baseUrl}/models`, {
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        signal: AbortSignal.timeout(10000),
      });
      return NextResponse.json({ valid: res.ok, error: res.ok ? null : `HTTP ${res.status}` });
    }

    return NextResponse.json({ valid: false, error: `Unsupported provider: ${provider}. Only OpenCode is enabled.` }, { status: 400 });
  } catch (error) {
    console.error("Error validating provider:", error);
    return NextResponse.json({ valid: false, error: error.message || "Validation failed" }, { status: 500 });
  }
}
