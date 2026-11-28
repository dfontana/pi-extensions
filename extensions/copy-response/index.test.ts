import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import copyResponse from "./index.ts";

describe("copy-response", () => {
  for (const mode of ["tui", "rpc"] as const) {
    test(mode === "tui" ? "copies from the active branch, not a later sibling" : "does not write to the host clipboard in RPC", async () => {
      const sessionManager = SessionManager.inMemory();
      const root = sessionManager.appendMessage({ role: "user", content: "Question", timestamp: 0 });
      const answer = (text: string) => sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-completions",
        provider: "openai",
        model: "fixture",
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1,
      });
      const active = answer("Active answer");
      sessionManager.branch(root);
      answer("Later sibling");
      sessionManager.branch(active);

      const writes: string[] = [];
      const notices: string[] = [];
      const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
      copyResponse({
        registerCommand: (name, options) => { commands.set(name, options); },
      } as ExtensionAPI, async (text) => { writes.push(text); });
      const ui: Pick<ExtensionCommandContext["ui"], "notify"> = {
        notify: (message) => { notices.push(message); },
      };
      const ctx: Pick<ExtensionCommandContext, "mode" | "hasUI" | "sessionManager" | "ui"> = {
        mode,
        hasUI: true, // RPC also supplies an extension UI context.
        sessionManager,
        ui: ui as ExtensionCommandContext["ui"],
      };
      await commands.get("cp")!.handler("", ctx as ExtensionCommandContext);

      assert.deepEqual(writes, mode === "tui" ? ["Active answer"] : []);
      if (mode === "rpc") assert.match(notices.at(-1) ?? "", /terminal UI/i);
    });
  }
});
