import { describe, it, expect } from "vitest";
import {
  deriveModelHost,
  parseExtraEndpoints,
  buildSandboxConfig,
  isKnownModelHost,
  type Parsed,
} from "./sandbox.js";

const ok = <T>(value: T): Parsed<T> => ({ kind: "ok", value });

describe("deriveModelHost", () => {
  it("strips scheme, path, and port to a bare hostname", () => {
    expect(deriveModelHost("https://api.deepseek.com/anthropic")).toEqual(ok("api.deepseek.com"));
    expect(deriveModelHost(" \nhttps://api.anthropic.com")).toEqual(ok("api.anthropic.com"));
    expect(deriveModelHost("https://gw.example.com:8443/v1/messages")).toEqual(
      ok("gw.example.com"),
    );
    expect(deriveModelHost("http://localhost:8080")).toEqual(ok("localhost"));
  });

  it.each([
    "api.deepseek.com",
    "",
    "http://gateway:8080",
    "http://[::1]:8080",
    "https://*.deepseek.com",
    "htps://api.deepseek.com",
  ])("refuses %j, which names no host that the jail loads", (apiBaseUrl) => {
    expect(deriveModelHost(apiBaseUrl)).toEqual({
      kind: "refused",
      reason: expect.stringContaining(`api_base_url ${JSON.stringify(apiBaseUrl)}`) as string,
    });
  });
});

describe("isKnownModelHost (issue #129 — fail loud on a typo'd api_base_url)", () => {
  it("accepts subdomains of the well-known providers", () => {
    expect(isKnownModelHost("api.deepseek.com")).toBe(true);
    expect(isKnownModelHost("api.anthropic.com")).toBe(true);
  });

  it("rejects an unknown host, the bare provider domain (dropped-'api.' typo), and off-boundary variants", () => {
    expect(isKnownModelHost("evil.com")).toBe(false);
    expect(isKnownModelHost("notanthropic.com")).toBe(false);
    expect(isKnownModelHost("api.anthropic.com.evil.com")).toBe(false);
    // bare registrable domain is a typo — the model API is always on a subdomain
    expect(isKnownModelHost("anthropic.com")).toBe(false);
    expect(isKnownModelHost("deepseek.com")).toBe(false);
    expect(isKnownModelHost("")).toBe(false);
  });

  it("accepts a consumer-declared host by EXACT match — but a typo of it does not", () => {
    expect(isKnownModelHost("api.openai.com", ["api.openai.com"])).toBe(true);
    expect(isKnownModelHost("api.openai.cm", ["api.openai.com"])).toBe(false);
    // declared is exact, not a suffix — a subdomain of a declared host is not blessed
    expect(isKnownModelHost("evil.api.openai.com", ["api.openai.com"])).toBe(false);
  });

  it("normalizes case and a trailing FQDN dot on both sides (#137 review)", () => {
    expect(isKnownModelHost("api.openai.com", ["API.OpenAI.com"])).toBe(true);
    expect(isKnownModelHost("api.openai.com.", ["api.openai.com"])).toBe(true);
    expect(isKnownModelHost("API.DEEPSEEK.COM")).toBe(true);
  });
});

describe("parseExtraEndpoints", () => {
  it.each([
    ["pypi.org:443  files.pythonhosted.org:443", "pypi.org files.pythonhosted.org"],
    ["", ""],
    ["   ", ""],
    [
      "pypi.org:443 files.pythonhosted.org:443 release-assets.githubusercontent.com:443 *.actions.githubusercontent.com:443",
      "pypi.org files.pythonhosted.org release-assets.githubusercontent.com *.actions.githubusercontent.com",
    ],
    ["*.github.com\nPyPI.org\tregistry.internal", "*.github.com PyPI.org registry.internal"],
    ["localhost:8000 10.0.0.1:8080 my_host.example.org", "localhost 10.0.0.1 my_host.example.org"],
  ])("splits %j on any whitespace and drops each :port", (extra, hosts) => {
    expect(parseExtraEndpoints(extra)).toEqual(ok(hosts === "" ? [] : hosts.split(" ")));
  });

  it.each(
    `pypi.org, a.org,b.org pypi.org; "pypi.org" https://z.org z.org/simple pypi.org. .pypi.org a..org
     pypi.org:* registry [::1]:443 ::1 127.1 10.0.0.256 bücher.example * *.org *pypi.org *.*.org *.0.0.1 - -a.org ${"a.".repeat(127)}org`.split(
      /\s+/,
    ),
  )("refuses %s by name, beside a host it accepts", (host) => {
    const parsed = parseExtraEndpoints(`good.example.org ${host}`);
    expect(parsed).toEqual({
      kind: "refused",
      reason: expect.stringContaining(` ${JSON.stringify(host)} `) as string,
    });
    expect(parsed).not.toHaveProperty("reason", expect.stringContaining("good.example.org"));
  });
});

describe("buildSandboxConfig", () => {
  it("allows the model host and the consumer's extras, deduped", () => {
    const config = buildSandboxConfig({
      modelHost: "api.deepseek.com",
      extraHosts: ["pypi.org", "files.pythonhosted.org"],
    });
    expect(config.network.allowedDomains).toEqual([
      "api.deepseek.com",
      "pypi.org",
      "files.pythonhosted.org",
    ]);
    expect(config.network.deniedDomains).toEqual([]);
  });

  it("deduplicates a model host that repeats an extra", () => {
    const config = buildSandboxConfig({
      modelHost: "api.deepseek.com",
      extraHosts: ["api.deepseek.com", "pypi.org"],
    });
    expect(config.network.allowedDomains).toEqual(["api.deepseek.com", "pypi.org"]);
  });

  it("needs no extras — the model host is the whole default allowlist, with no GitHub host", () => {
    const config = buildSandboxConfig({ modelHost: "api.anthropic.com" });
    expect(config.network.allowedDomains).toEqual(["api.anthropic.com"]);
  });

  it("disables filesystem isolation except for the system logs (a network jail)", () => {
    const config = buildSandboxConfig({ modelHost: "api.deepseek.com" });
    expect(config.filesystem).toEqual({
      allowRead: [],
      denyRead: ["/var/log", "/run/log"],
      allowWrite: ["/"],
      denyWrite: [],
    });
  });
});

describe("buildSandboxConfig — Unix sockets for a Nix project's daemon", () => {
  it.each([
    ["by default", undefined],
    ["when not asked", false],
  ])(
    "keeps every Unix socket closed and masks only the system logs %s",
    (_case, allowUnixSockets) => {
      const config = buildSandboxConfig({
        modelHost: "api.deepseek.com",
        ...(allowUnixSockets !== undefined ? { allowUnixSockets } : {}),
      });
      expect(config.network).not.toHaveProperty("allowAllUnixSockets");
      expect(config.filesystem.denyRead).toEqual(["/var/log", "/run/log"]);
    },
  );

  it("opens Unix sockets only together with /run masked inside the jail, the logs still masked", () => {
    const config = buildSandboxConfig({
      modelHost: "api.deepseek.com",
      allowUnixSockets: true,
    });
    expect(config.network.allowAllUnixSockets).toBe(true);
    expect(config.filesystem.denyRead).toEqual(["/var/log", "/run/log", "/run"]);
    expect(config.network.allowedDomains).toEqual(["api.deepseek.com"]);
  });
});
