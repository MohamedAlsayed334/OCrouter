import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { FILTERS } from "../../src/app/api/providers/suggested-models/filters.js";
import { CLI_TOOLS } from "../../src/shared/constants/cliTools.js";

describe("OpenCode-only build", () => {
  it("registers OpenCode Free as the only upstream provider", () => {
    expect(REGISTRY.map((p) => p.id)).toEqual(["opencode"]);
    const [provider] = REGISTRY;
    expect(provider.alias).toBe("oc");
    expect(provider.noAuth).toBe(true);
    expect(provider.models).toEqual([]);
    expect(provider.passthroughModels).toBe(true);
    expect(provider.modelsFetcher).toMatchObject({
      url: "https://opencode.ai/zen/v1/models",
      type: "opencode-free",
    });
  });

  it("only exposes the OpenCode CLI tool", () => {
    expect(Object.keys(CLI_TOOLS)).toEqual(["opencode"]);
  });

  it("filters the live OpenCode catalog to free models", () => {
    const filter = FILTERS["opencode-free"];
    expect(filter([
      { id: "mimo-v2.6-flash-free" },
      { id: "paid-model" },
      { id: "deepseek-v4-flash-free" },
      { id: "big-pickle" },
    ]).map((m) => m.id)).toEqual(["mimo-v2.6-flash-free", "big-pickle"]);
  });
});
