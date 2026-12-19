// OpenCode-only `ocrouter connect`: helpers, config writer and end-to-end flow.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const connect = require("../../cli/src/cli/commands/connect.js");
const tools = require("../../cli/src/cli/commands/connectTools.js");
const { parseArgs, normalizeServerUrl, extractAuthCookie, maskKey } = connect.__test__;
const { stripTrailingCommas } = tools.__test__;

const CTX = {
  baseUrl: "http://gw.test:20128",
  apiKey: "sk-unit-test-key-0000",
  model: "oc/srv/default",
};
const tool = (id) => tools.TOOLS.find((t) => t.id === id);
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const opencodePath = (home) => path.join(home, ".config", "opencode", "opencode.json");

describe("OpenCode-only connect helpers", () => {
  it("registers only OpenCode and resolves its aliases", () => {
    expect(tools.TOOL_IDS).toEqual(["opencode"]);
    expect(tools.resolveTools(["all", "oc", "opencode-cli"]).map((t) => t.id)).toEqual(["opencode"]);
    expect(() => tools.resolveTools(["claude"])).toThrow(/Unknown tool/);
  });

  it("parseArgs reads the supported flags", () => {
    const o = parseArgs(["http://h:1", "--model", "m1", "--password", "p", "--save", "--key-name", "k"]);
    expect(o).toMatchObject({ url: "http://h:1", model: "m1", password: "p", save: true, keyName: "k" });
  });

  it("parseArgs rejects unknown options and missing values", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/Unknown option/);
    expect(() => parseArgs(["--model"])).toThrow(/Missing value/);
    expect(() => parseArgs(["http://h", "--tools", "opencode"])).toThrow(/Unknown option/);
  });

  it("normalizeServerUrl keeps only the origin and defaults to http", () => {
    expect(normalizeServerUrl("http://h:20128/dashboard/cli-tools")).toBe("http://h:20128");
    expect(normalizeServerUrl("h:20128")).toBe("http://h:20128");
    expect(normalizeServerUrl("https://h/v1/")).toBe("https://h");
  });

  it("extractAuthCookie picks auth_token from Set-Cookie", () => {
    const h = new Headers();
    h.append("set-cookie", "other=1; Path=/");
    h.append("set-cookie", "auth_token=abc.def.ghi; Path=/; HttpOnly");
    expect(extractAuthCookie(h)).toBe("auth_token=abc.def.ghi");
    expect(extractAuthCookie(new Headers())).toBeNull();
  });

  it("maskKey never reveals the middle of the key", () => {
    expect(maskKey("sk-1234567890abcdef")).toBe("sk-123…cdef");
    expect(maskKey("short")).toBe("****");
  });

  it("stripTrailingCommas leaves commas inside strings alone", () => {
    expect(JSON.parse(stripTrailingCommas('{"a":"x,}","b":[1,2,],}'))).toEqual({ a: "x,}", b: [1, 2] });
    expect(JSON.parse(stripTrailingCommas('{"a":"q\\",}",}'))).toEqual({ a: 'q",}' });
  });

  it("serverModel reads only OCrouter-owned model ids", () => {
    expect(tool("opencode").serverModel({ config: { model: "9router/b" } })).toBe("b");
    expect(tool("opencode").serverModel({ config: { model: "other/c" } })).toBeNull();
  });
});

describe("OpenCode config writer", () => {
  let home;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ocrouter-connect-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("applies then resets cleanly on an empty home", async () => {
    const written = await tool("opencode").apply(CTX);
    expect(written).toEqual([opencodePath(home)]);
    expect(fs.readFileSync(written[0], "utf8")).toContain(CTX.apiKey);
    if (process.platform !== "win32") expect(fs.statSync(written[0]).mode & 0o777).toBe(0o600);

    await tool("opencode").reset();
    const cfg = readJson(opencodePath(home));
    expect(cfg.provider?.["9router"]).toBeUndefined();
    expect(cfg.model).toBeUndefined();
  });

  it("keeps unrelated settings and creates a one-time backup", async () => {
    const file = opencodePath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ theme: "dark", provider: { other: { options: {} } } }));

    await tool("opencode").apply(CTX);
    let cfg = readJson(file);
    expect(cfg.theme).toBe("dark");
    expect(cfg.provider.other).toEqual({ options: {} });
    expect(cfg.model).toBe("9router/oc/srv/default");
    expect(fs.existsSync(`${file}.bak-ocrouter`)).toBe(true);

    await tool("opencode").reset();
    cfg = readJson(file);
    expect(cfg.theme).toBe("dark");
    expect(cfg.provider.other).toEqual({ options: {} });
    expect(cfg.provider["9router"]).toBeUndefined();
  });
});

describe("connect run()", () => {
  let home;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ocrouter-connect-run-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("DATA_DIR", "");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const SERVER_KEY = "sk-server-side-key-9999";
  const MY_KEY = "sk-mine-0000000000000";

  function mockServer({ serverModel = "9router/srv/default" } = {}) {
    const json = (body, headers = {}) => Promise.resolve(new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", ...headers },
    }));
    return vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
      const u = String(url);
      if (u.endsWith("/api/auth/login")) return json({ success: true }, { "set-cookie": "auth_token=t; Path=/" });
      if (u.endsWith("/api/keys")) return json({ keys: [{ name: `cli-${os.hostname()}`, key: MY_KEY, isActive: true }] });
      if (u.endsWith("/api/cli-tools/opencode-settings")) {
        return json({
          installed: true,
          config: {
            model: serverModel,
            provider: { "9router": { options: { apiKey: SERVER_KEY } } },
          },
        });
      }
      if (u.endsWith("/v1/models")) return json({ data: [{ id: "srv/default" }, { id: "mine/all" }] });
      return json({});
    });
  }

  it("takes the model from the server and never copies its key or URL", async () => {
    mockServer();
    expect(await connect.run(["http://gw.test", "--password", "x"])).toBe(0);

    const text = fs.readFileSync(opencodePath(home), "utf8");
    const cfg = readJson(opencodePath(home));
    expect(cfg.model).toBe("9router/srv/default");
    expect(cfg.provider["9router"].options).toMatchObject({ baseURL: "http://gw.test/v1", apiKey: MY_KEY });
    expect(text).toContain(MY_KEY);
    expect(text).not.toContain(SERVER_KEY);
    expect(text).not.toContain("127.0.0.1");
  });

  it("--model overrides the server's value", async () => {
    mockServer();
    expect(await connect.run(["http://gw.test", "--password", "x", "--model", "mine/all"])).toBe(0);
    expect(readJson(opencodePath(home)).model).toBe("9router/mine/all");
  });

  it("a tool with no server model is skipped and exits 1", async () => {
    mockServer({ serverModel: "other/model" });
    expect(await connect.run(["http://gw.test", "--password", "x"])).toBe(1);
    expect(fs.existsSync(opencodePath(home))).toBe(false);

    expect(await connect.run(["http://gw.test", "--password", "x", "--model", "mine/all"])).toBe(0);
    expect(readJson(opencodePath(home)).model).toBe("9router/mine/all");
  });

  it("--api-key requires an explicit model", async () => {
    const fetchSpy = mockServer();
    expect(await connect.run(["http://gw.test", "--api-key", MY_KEY])).toBe(1);
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("/api/auth/login"))).toBe(false);

    expect(await connect.run(["http://gw.test", "--api-key", MY_KEY, "--model", "mine/all"])).toBe(0);
    expect(readJson(opencodePath(home)).provider["9router"].options.apiKey).toBe(MY_KEY);
  });

  it("--reset removes only OCrouter settings", async () => {
    const file = opencodePath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ theme: "dark", model: "9router/old", provider: { mine: {} } }));

    expect(await connect.run(["--reset"])).toBe(0);
    expect(readJson(file)).toEqual({ theme: "dark", provider: { mine: {} } });
  });

  it("--save stores the password bound to the server and later runs reuse it", async () => {
    vi.stubEnv("APPDATA", path.join(home, "AppData", "Roaming"));
    vi.stubEnv("NINE_ROUTER_PASSWORD", "");
    const fetchSpy = mockServer();
    expect(await connect.run(["http://gw.test", "--password", "s3cr\"et", "--save"])).toBe(0);

    const file = connect.__test__.savedEnvPath();
    expect(file.startsWith(home)).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(connect.__test__.loadSavedPassword("http://gw.test")).toBe("s3cr\"et");
    expect(connect.__test__.loadSavedPassword("http://evil.test")).toBeNull();

    fetchSpy.mockClear();
    expect(await connect.run(["http://gw.test", "--model", "mine/all"])).toBe(0);
    const loginCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith("/api/auth/login"));
    expect(JSON.parse(loginCall[1].body).password).toBe("s3cr\"et");
  });

  it("a hand-edited saved file with a bare value doesn't crash", () => {
    const file = expectedEnvPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "NINE_ROUTER_SERVER=http://gw.test\nNINE_ROUTER_PASSWORD=bare-value\n");
    expect(connect.__test__.loadSavedPassword("http://gw.test")).toBe("bare-value");
  });

  function expectedEnvPath() {
    return process.platform === "win32"
      ? path.join(home, "AppData", "Roaming", "9router", "connect.env")
      : path.join(home, ".9router", "connect.env");
  }
});
