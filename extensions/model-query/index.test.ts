import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderRow, textResult } from "../shared/render-harness.ts";
import extension from "./index.ts";

interface RegisteredTool {
  name: string;
  parameters: { properties: Record<string, unknown> };
  execute: (...args: any[]) => Promise<any>;
}

describe("model-query index", () => {
  function model(provider: string, id: string): Model<Api> {
    return {
      id,
      name: id,
      api: "openai-responses",
      provider,
      baseUrl: "https://example.test",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 16_384,
    } as Model<Api>;
  }

  test("derives runtime state privately and refreshes once per call", async () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);
    assert.equal(tool.name, "model_query");
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
      "excludeCurrentVendor",
      "intelligence",
      "minimumContextWindow",
      "model",
      "thinking",
    ]);
    assert.deepEqual((tool.parameters.properties.intelligence as { enum: string[] }).enum, ["higher", "same", "lower"]);

    const current = model("openai-codex", "gpt-5.6-sol");
    const peer = model("anthropic", "claude-sonnet-4-6");
    let refreshes = 0;
    let refreshSignal: AbortSignal | undefined;
    const controller = new AbortController();
    const result = await tool.execute(
      "call",
      { intelligence: "same", thinking: "high" },
      controller.signal,
      undefined,
      {
        model: current,
        modelRegistry: {
          refresh: async (options: { signal?: AbortSignal }) => {
            refreshes += 1;
            refreshSignal = options.signal;
            return { aborted: false, errors: new Map() };
          },
          getAvailable: () => [current, peer],
        },
      },
    );

    assert.equal(refreshes, 1);
    assert.equal(refreshSignal, controller.signal);
    assert.deepEqual(result.details, { model: "openai-codex/gpt-5.6-sol", thinking: "high" });
    assert.equal(result.content[0].text, JSON.stringify(result.details, null, 2));
  });

  test("accepts lower intelligence through the registered tool", async () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);

    const current = model("openai-codex", "gpt-5.6-sol");
    const lower = model("openrouter", "google/gemini-3-luna");
    const result = await tool.execute(
      "call",
      { model: "luna", intelligence: "lower" },
      undefined,
      undefined,
      {
        model: current,
        modelRegistry: {
          refresh: async () => ({ aborted: false, errors: new Map() }),
          getAvailable: () => [current, lower],
        },
      },
    );

    assert.deepEqual(result.details, { model: "openrouter/google/gemini-3-luna" });
  });

  test("compares context across family representatives independent of registry order", async () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);

    // The newer Opus wins its family despite having less context, then loses to Sol on context.
    const older = { ...model("anthropic", "claude-opus-4-7"), contextWindow: 1_000_000 };
    const newer = model("anthropic", "claude-opus-4-8");
    const sol = { ...model("openai-codex", "gpt-5.6-sol"), contextWindow: 400_000 };
    const current = model("anthropic", "claude-sonnet-4-6");
    for (const available of [
      [older, newer, sol], [newer, sol, older], [sol, older, newer],
      [newer, older, sol], [older, sol, newer], [sol, newer, older],
    ]) {
      const result = await tool.execute("call", { intelligence: "higher" }, undefined, undefined, {
        model: current,
        modelRegistry: {
          refresh: async () => ({ aborted: false, errors: new Map() }),
          getAvailable: () => available,
        },
      });
      assert.equal(result.details.model, "openai-codex/gpt-5.6-sol", available.map(({ id }) => id).join(", "));
    }
  });

  describe("restricts candidates to session-scoped models when scoping is configured", () => {
    const current = model("openai-codex", "gpt-5.6-sol");
    const sonnet = model("anthropic", "claude-sonnet-4-6");
    const cases: { name: string; available: Model<Api>[]; scoped: Model<Api>[]; expected: string | RegExp }[] = [
      { name: "no scoping uses every available model", available: [current, sonnet], scoped: [], expected: "anthropic/claude-sonnet-4-6" },
      { name: "scoped model resolves", available: [current, sonnet], scoped: [current, sonnet], expected: "anthropic/claude-sonnet-4-6" },
      { name: "available but unscoped model is rejected", available: [current, sonnet], scoped: [current], expected: /not available/ },
      { name: "scoped model without auth is rejected", available: [current], scoped: [current, sonnet], expected: /not available/ },
    ];
    for (const { name, available, scoped, expected } of cases) {
      test(name, async () => {
        let tool: RegisteredTool | undefined;
        extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
        assert.ok(tool);
        const run = tool.execute("call", { model: "anthropic/claude-sonnet-4-6" }, undefined, undefined, {
          model: current,
          scopedModels: scoped.map((scopedModel) => ({ model: scopedModel })),
          modelRegistry: {
            refresh: async () => ({ aborted: false, errors: new Map() }),
            getAvailable: () => available,
          },
        });
        if (typeof expected === "string") assert.equal((await run).details.model, expected);
        else await assert.rejects(run, expected);
      });
    }
  });

  test("stops before selecting a model when refresh is aborted", async () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);

    const controller = new AbortController();
    controller.abort();
    let reads = 0;
    await assert.rejects(
      tool.execute(
        "call",
        { intelligence: "same" },
        controller.signal,
        undefined,
        {
          model: model("openai-codex", "gpt-5.6-sol"),
          modelRegistry: {
            refresh: async () => ({ aborted: true, errors: new Map() }),
            getAvailable: () => {
              reads += 1;
              return [];
            },
          },
        },
      ),
    );
    assert.equal(reads, 0);
  });

  test("does not accept caller-supplied registry or active-model parameters", () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);
    assert.equal("current" in tool.parameters.properties, false);
    assert.equal("available" in tool.parameters.properties, false);
    assert.equal("vendor" in tool.parameters.properties, false);
  });


  test("renders params and the resolved model on one line, keeping params on failure", () => {
    let tool: any;
    extension({ registerTool: (registered: unknown) => (tool = registered) } as unknown as ExtensionAPI);
    const args = { model: "luna", thinking: "max", intelligence: "higher", excludeCurrentVendor: true, minimumContextWindow: 200_000 };
    const params = "luna max ▲tier ¬vendor ⧉≥200k";
    const resolved = { model: "anthropic/claude-luna-5", thinking: "max" };
    assert.deepEqual(renderRow(tool, args, textResult(JSON.stringify(resolved), resolved)), {
      title: `model_query ✓ ${params} → anthropic/claude-luna-5 max`,
      body: [],
    });
    const error = 'Model "luna" is not available in the authenticated model registry.';
    assert.deepEqual(renderRow(tool, args, textResult(error, {}), { isError: true }), { title: `model_query ✗ ${params}`, body: [] });
    assert.deepEqual(renderRow(tool, args, textResult(error, {}), { isError: true, expanded: true }).body, [error]);
  });
});
