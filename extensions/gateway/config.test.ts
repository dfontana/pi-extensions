import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE, loadConfig } from "./config.ts";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gateway-agent-"));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(dir: string, content: unknown): void {
  writeFileSync(join(dir, CONFIG_FILE), typeof content === "string" ? content : JSON.stringify(content));
}

const sampleConfig = {
  headers: { "x-shared": "base", "x-overridden": "base" },
  gateways: {
    "acme": {
      url: "https://acme.example/",
      "key-command": "acme-helper token",
    },
    "acme-b": {
      url: "https://acme-b.example",
      "key-command": "acme-b-helper token",
      headers: { "x-gateway": "acme-b", "x-overridden": "gateway" },
    },
  },
  providers: [
    {
      provider: "anthropic",
      baseUrl: "$acme",
      authHeader: "true",
      headers: { provider: "anthropic", "x-overridden": "anthropic" },
    },
    {
      provider: "google",
      baseUrl: "$acme-b/v1beta",
      authHeader: false,
      headers: { provider: "google" },
    },
    {
      provider: "openai",
      baseUrl: "$acme-b/v1",
      headers: { provider: "openai", "x-overridden": "openai" },
    },
  ],
};

function withProvider(patch: Record<string, unknown>) {
  return { ...sampleConfig, providers: [{ ...sampleConfig.providers[0], ...patch }] };
}

describe("gateway config", () => {
  it("treats a missing global config as disabled without an error", () => {
    assert.deepEqual(loadConfig(agentDir()), { ok: true, config: undefined });
  });

  it("routes each provider to its named gateway and layers common < gateway < provider headers", () => {
    const dir = agentDir();
    writeConfig(dir, sampleConfig);

    const result = loadConfig(dir);
    assert.ok(result.ok && result.config);
    assert.deepEqual(result.config.providers, [
      {
        provider: "anthropic",
        gateway: "acme",
        baseUrl: "https://acme.example",
        keyCommand: "acme-helper token",
        authHeader: true,
        headers: { "x-shared": "base", "x-overridden": "anthropic", provider: "anthropic" },
      },
      {
        provider: "google",
        gateway: "acme-b",
        baseUrl: "https://acme-b.example/v1beta",
        keyCommand: "acme-b-helper token",
        authHeader: false,
        headers: { "x-shared": "base", "x-overridden": "gateway", "x-gateway": "acme-b", provider: "google" },
      },
      {
        provider: "openai",
        gateway: "acme-b",
        baseUrl: "https://acme-b.example/v1",
        keyCommand: "acme-b-helper token",
        authHeader: false,
        headers: { "x-shared": "base", "x-overridden": "openai", "x-gateway": "acme-b", provider: "openai" },
      },
    ]);
  });

  it("reports malformed JSON and invalid gateway or provider entries", () => {
    const acmeB = sampleConfig.gateways["acme-b"];
    const cases: Array<[string, unknown, RegExp]> = [
      ["malformed JSON", "{not-json", /failed to read .*gateway\.json/],
      ["missing gateways", { ...sampleConfig, gateways: {} }, /gateways must be a non-empty object/],
      ["missing gateway url", { ...sampleConfig, gateways: { "acme-b": { ...acmeB, url: "" } } }, /gateways\.acme-b\.url/],
      ["missing key command", { ...sampleConfig, gateways: { "acme-b": { ...acmeB, "key-command": " " } } }, /key-command.*non-empty string/],
      ["invalid common headers", { ...sampleConfig, headers: { bad: 42 } }, /headers\.bad must be a string/],
      ["invalid gateway headers", { ...sampleConfig, gateways: { "acme-b": { ...acmeB, headers: { bad: 1 } } } }, /acme-b\.headers\.bad must be a string/],
      ["baseUrl without gateway reference", withProvider({ baseUrl: "https://direct.example" }), /must start with \$GATEWAY-NAME/],
      ["unknown gateway reference", withProvider({ baseUrl: "$missing/v1" }), /unknown gateway "missing"/],
      ["invalid authHeader", withProvider({ authHeader: "yes" }), /authHeader must be true or false/],
      ["duplicate providers", { ...sampleConfig, providers: [sampleConfig.providers[0], sampleConfig.providers[0]] }, /duplicate provider/],
    ];

    for (const [label, raw, expectedError] of cases) {
      const dir = agentDir();
      writeConfig(dir, raw);
      const result = loadConfig(dir);
      assert.equal(result.ok, false, label);
      if (!result.ok) assert.match(result.error, expectedError, label);
    }
  });
});
