import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import promptStash from "./index.ts";

describe("prompt-stash", () => {
  test("keeps both drafts until the editor is empty", async () => {
    let text = " First draft\n";
    let status: string | undefined;
    const notices: string[] = [];
    const shortcuts = new Map<string, Parameters<ExtensionAPI["registerShortcut"]>[1]>();
    const pi: Pick<ExtensionAPI, "on" | "registerShortcut"> = {
      on: () => () => {},
      registerShortcut: (key, options) => { shortcuts.set(key, options); },
    };
    promptStash(pi as ExtensionAPI);
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        getEditorText: () => text,
        setEditorText: (value: string) => { text = value; },
        setStatus: (_key: string, value: string | undefined) => { status = value; },
        notify: (message: string) => { notices.push(message); },
      },
    } as ExtensionContext;
    const press = () => shortcuts.get("alt+shift+s")!.handler(ctx);

    await press();
    assert.equal(text, "");
    const stashed = status;
    assert.ok(stashed);

    for (const draft of ["Second draft", " \n"]) {
      text = draft;
      await press();
      assert.equal(text, draft);
      assert.equal(status, stashed);
    }
    assert.match(notices.at(-1) ?? "", /empty.*editor/i);

    text = "";
    await press();
    assert.equal(text, " First draft\n");
    assert.equal(status, undefined);
  });
});
