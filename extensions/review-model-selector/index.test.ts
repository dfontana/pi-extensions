import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderRow, textResult } from "../shared/render-harness.ts";
import extension from "./index.ts";

interface RegisteredTool {
  execute: (...args: any[]) => Promise<any>;
}

describe("review-model-selector index", () => {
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

  test("passes the tool cancellation signal to registry refresh", async () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);

    const current = model("openai-codex", "gpt-5.6-sol");
    const peer = model("anthropic", "claude-sonnet-4-6");
    const controller = new AbortController();
    let refreshSignal: AbortSignal | undefined;

    const result = await tool.execute(
      "call",
      { intelligence: "same", thinking: "high" },
      controller.signal,
      undefined,
      {
        model: current,
        modelRegistry: {
          refresh: async (options: { signal?: AbortSignal }) => {
            refreshSignal = options.signal;
            return { aborted: false, errors: new Map() };
          },
          getAvailable: () => [current, peer],
        },
      },
    );

    assert.equal(refreshSignal, controller.signal);
    assert.equal(result.details.model, "openai-codex/gpt-5.6-sol");
    assert.equal(result.details.thinking, "high");
  });

  test("caps reviewer selection at the sol tier and preserves the exact winning ID", async () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);

    const astra = model("openai", "gpt-5.6-astra");
    const sol = model("anthropic", "Claude-opus-4-8");
    const solVariant = model("anthropic", "claude-opus-4-8");
    const result = await tool.execute(
      "call",
      { intelligence: "higher", thinking: "high" },
      new AbortController().signal,
      undefined,
      {
        model: model("openai", "gpt-5.6-terra"),
        modelRegistry: {
          refresh: async () => ({ aborted: false, errors: new Map() }),
          getAvailable: () => [astra, solVariant, sol],
        },
      },
    );

    assert.equal(result.details.model, "anthropic/Claude-opus-4-8");
    assert.equal(result.details.thinking, "high");
  });

  test("selects only from session-scoped models when scoping is configured", async () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);

    const current = model("openai", "gpt-5.6-terra");
    const unscopedSol = model("anthropic", "claude-opus-4-8");
    const scopedPeer = model("anthropic", "claude-sonnet-4-6");
    const result = await tool.execute(
      "call",
      { intelligence: "higher", thinking: "high" },
      new AbortController().signal,
      undefined,
      {
        model: current,
        scopedModels: [{ model: current }, { model: scopedPeer }],
        modelRegistry: {
          refresh: async () => ({ aborted: false, errors: new Map() }),
          getAvailable: () => [current, unscopedSol, scopedPeer],
        },
      },
    );

    assert.equal(result.details.model, "anthropic/claude-sonnet-4-6");
  });

  test("stops before selecting a reviewer when refresh is aborted", async () => {
    let tool: RegisteredTool | undefined;
    extension({ registerTool: (registered: RegisteredTool) => (tool = registered) } as unknown as ExtensionAPI);
    assert.ok(tool);

    const controller = new AbortController();
    controller.abort();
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
            getAvailable: () => [],
          },
        },
      ),
    );
  });


  test("renders params and the selected reviewer on one line", () => {
    let tool: any;
    extension({ registerTool: (registered: unknown) => (tool = registered) } as unknown as ExtensionAPI);
    const selection = { model: "openai-codex/gpt-5.6-sol", thinking: "high", reason: "peer" };
    assert.deepEqual(renderRow(tool, { intelligence: "same", minimumContextWindow: 400_000 }, textResult("{}", selection)), {
      title: "select_review_model ✓ =tier ⧉≥400k → openai-codex/gpt-5.6-sol high",
      body: [],
    });
  });
});
