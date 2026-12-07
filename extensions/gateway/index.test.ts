import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import gateway from "./index.ts";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("gateway", () => {
  it("registers each provider against its named gateway with that gateway's key command and layered headers", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "gateway-plugin-agent-"));
    tempDirs.push(agentDir);
    writeFileSync(
      join(agentDir, "gateway.json"),
      JSON.stringify({
        headers: { "x-common": "shared", "x-overridden": "base" },
        gateways: {
          acme: { url: "https://acme.example", "key-command": "acme-helper token" },
          "acme-b": {
            url: "https://acme-b.example",
            "key-command": "acme-b-helper token",
            headers: { "x-gateway": "acme-b" },
          },
        },
        providers: [
          {
            provider: "anthropic",
            baseUrl: "$acme",
            authHeader: "true",
            headers: { provider: "anthropic", "x-overridden": "provider" },
          },
          {
            provider: "google",
            baseUrl: "$acme-b/v1beta",
            authHeader: "false",
            headers: { provider: "google" },
          },
        ],
      }),
    );

    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const registrations: Array<{ provider: string; config: Record<string, unknown> }> = [];
      const api = {
        registerProvider(provider: string, config: Record<string, unknown>) {
          registrations.push({ provider, config });
        },
      } as unknown as ExtensionAPI;

      gateway(api);

      assert.deepEqual(registrations, [
        {
          provider: "anthropic",
          config: {
            baseUrl: "https://acme.example",
            apiKey: "!acme-helper token",
            authHeader: true,
            headers: { "x-common": "shared", "x-overridden": "provider", provider: "anthropic" },
          },
        },
        {
          provider: "google",
          config: {
            baseUrl: "https://acme-b.example/v1beta",
            apiKey: "!acme-b-helper token",
            authHeader: false,
            headers: { "x-common": "shared", "x-overridden": "base", "x-gateway": "acme-b", provider: "google" },
          },
        },
      ]);
      assert.ok(registrations.every(({ config }) => !Object.hasOwn(config, "models")));
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  it("warns and skips registration when the config is invalid", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "gateway-invalid-agent-"));
    tempDirs.push(agentDir);
    writeFileSync(join(agentDir, "gateway.json"), JSON.stringify({ gateways: {} }));

    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const registrations: string[] = [];
      const warnings: string[] = [];
      let sessionStart: ((...args: unknown[]) => unknown) | undefined;
      const api = {
        registerProvider(provider: string) {
          registrations.push(provider);
        },
        on(_event: string, handler: (...args: unknown[]) => unknown) {
          sessionStart = handler;
        },
      } as unknown as ExtensionAPI;

      gateway(api);
      sessionStart?.(undefined, { ui: { notify: (message: string) => warnings.push(message) } });

      assert.deepEqual(registrations, []);
      assert.deepEqual(warnings, ["gateway disabled: config: gateways must be a non-empty object"]);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });
});
