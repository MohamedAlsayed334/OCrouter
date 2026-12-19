// OpenCode-only `ocrouter show`: offline, key always masked.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const show = require("../../cli/src/cli/commands/show.js");
const tools = require("../../cli/src/cli/commands/connectTools.js");

const KEY = "sk-show-test-key-123456789";
const CTX = { baseUrl: "http://gw.test:20128", apiKey: KEY, model: "oc/srv/main" };
const opencodePath = (home) => path.join(home, ".config", "opencode", "opencode.json");

describe("ocrouter show", () => {
  let home;
  let out;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ocrouter-show-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a) => out.push(a.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("reports OpenCode as not configured on an empty home", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await show.run([])).toBe(0);
    expect(out.join("\n")).toContain("OpenCode: not configured for OCrouter");
    expect(fetchSpy).not.toHaveBeenCalled(); // offline
  });

  it("shows what connect wrote, with the key masked", async () => {
    await tools.TOOLS[0].apply(CTX);
    const [record] = await Promise.all([show.__test__.inspect(tools.TOOLS[0])]);

    expect(record.configured).toBe(true);
    expect(record.apiKey).toBe("sk-sho…6789");
    expect(Object.values(record.models).join(" ")).toContain("9router/oc/srv/main");

    expect(await show.run([])).toBe(0);
    const text = out.join("\n");
    expect(text).not.toContain(KEY);
    expect(text).toContain("sk-sho…6789");
    expect(text).toContain("http://gw.test:20128/v1");
  });

  it("flags OpenCode when OCrouter is present but not the active provider", async () => {
    const file = opencodePath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      model: "other/model",
      provider: { "9router": { options: { baseURL: "http://gw.test/v1", apiKey: KEY } } },
    }));

    await show.run([]);
    expect(out.join("\n")).toContain("not the active provider");
  });

  it("--json is machine-readable and still masks the key", async () => {
    await tools.TOOLS[0].apply(CTX);
    expect(await show.run(["--json"])).toBe(0);

    const text = out.join("\n");
    const parsed = JSON.parse(text);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ id: "opencode", configured: true, apiKey: "sk-sho…6789" });
    expect(text).not.toContain(KEY);
  });

  it("accepts only --json/--help and rejects stale tool arguments", () => {
    expect(show.__test__.parseArgs(["--json", "--help"])).toEqual({ json: true, help: true });
    expect(() => show.__test__.parseArgs(["claude"])).toThrow(/Unknown option/);
  });

  it("a broken config is reported and exits 1", async () => {
    const file = opencodePath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    expect(await show.run([])).toBe(1);
    expect(out.some((l) => l.startsWith("❌ OpenCode"))).toBe(true);
  });
});
