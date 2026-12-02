import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import promptStash from "./index.ts";

type Handler = (event: any, ctx: any) => unknown;

interface FakeHost {
  entries: any[];
  branch: any[];
  editorText: string;
  status: string | undefined;
  notifications: Array<{ message: string; level?: string }>;
  press(key: "alt+shift+s" | "alt+ctrl+s"): void;
  startSession(reason?: string): void;
  reload(): FakeHost;
}

function createHost(shared?: { entries: any[]; branch: any[] }): FakeHost {
  const entries = shared?.entries ?? [];
  const branch = shared?.branch ?? entries;
  const handlers = new Map<string, Handler>();
  const shortcuts = new Map<string, { handler: (ctx: any) => unknown }>();

  const host: FakeHost = {
    entries,
    branch,
    editorText: "",
    status: undefined,
    notifications: [],
    press(key) {
      const shortcut = shortcuts.get(key);
      assert.ok(shortcut, `expected shortcut ${key} to be registered`);
      shortcut.handler(ctx);
    },
    startSession(reason = "startup") {
      handlers.get("session_start")?.({ type: "session_start", reason }, ctx);
    },
    reload() {
      const next = createHost({ entries, branch });
      next.startSession("reload");
      return next;
    },
  };

  const ctx = {
    mode: "tui",
    hasUI: true,
    sessionManager: {
      getEntries: () => host.entries as SessionEntry[],
      getBranch: () => host.branch as SessionEntry[],
    },
    ui: {
      getEditorText: () => host.editorText,
      setEditorText: (text: string) => {
        host.editorText = text;
      },
      setStatus: (_key: string, text: string | undefined) => {
        host.status = text;
      },
      notify: (message: string, level?: string) => {
        host.notifications.push({ message, level });
      },
    },
  };

  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    registerShortcut(key: string, def: { handler: (ctx: any) => unknown }) {
      shortcuts.set(key, def);
    },
    appendEntry(customType: string, data: unknown) {
      const entry = { type: "custom", customType, data };
      host.entries.push(entry);
      if (host.branch !== host.entries) {
        host.branch.push(entry);
      }
    },
  } as unknown as ExtensionAPI;

  promptStash(pi);
  return host;
}

describe("prompt-stash", () => {
  for (const key of ["alt+shift+s", "alt+ctrl+s"] as const) {
    test(`stashes and unstashes editor content with ${key}`, () => {
      const h = createHost();
      h.startSession();
      h.editorText = "Draft prompt\nwith multiple lines";

      h.press(key);
      assert.equal(h.editorText, "");
      assert.equal(h.status, "● stashed");

      h.press(key);
      assert.equal(h.editorText, "Draft prompt\nwith multiple lines");
      assert.equal(h.status, undefined);
    });
  }

  test("keeps both drafts until the editor is empty", () => {
    const h = createHost();
    h.startSession();
    h.editorText = " First draft\n";

    h.press("alt+shift+s");
    assert.equal(h.editorText, "");
    const stashed = h.status;
    assert.ok(stashed);
    const entryCount = h.entries.length;

    for (const draft of ["Second draft", " \n"]) {
      h.editorText = draft;
      h.press("alt+shift+s");
      assert.equal(h.editorText, draft);
      assert.equal(h.status, stashed);
      assert.equal(h.entries.length, entryCount);
    }
    assert.match(h.notifications.at(-1)?.message ?? "", /empty.*editor/i);

    h.editorText = "";
    h.press("alt+shift+s");
    assert.equal(h.editorText, " First draft\n");
    assert.equal(h.status, undefined);
  });

  for (const emptyText of ["", "   \n\t  "]) {
    test(`notifies and does not stash empty editor (${JSON.stringify(emptyText)})`, () => {
      const h = createHost();
      h.startSession();
      h.editorText = emptyText;

      h.press("alt+shift+s");
      assert.equal(h.editorText, emptyText);
      assert.equal(h.status, undefined);
      assert.equal(h.entries.length, 0);
      assert.deepEqual(h.notifications, [{ message: "Nothing to stash", level: "info" }]);
    });
  }

  test("survives /reload and stays cleared after unstashing", () => {
    const h = createHost();
    h.startSession();
    h.editorText = "Important prompt";
    h.press("alt+shift+s");

    const reloaded = h.reload();
    assert.equal(reloaded.status, "● stashed");
    assert.equal(reloaded.editorText, "");

    reloaded.press("alt+shift+s");
    assert.equal(reloaded.editorText, "Important prompt");
    assert.equal(reloaded.status, undefined);

    const afterUnstashReload = reloaded.reload();
    assert.equal(afterUnstashReload.status, undefined);
    afterUnstashReload.press("alt+shift+s");
    assert.deepEqual(afterUnstashReload.notifications, [{ message: "Nothing to stash", level: "info" }]);
  });

  test("survives /tree navigation when stash is not on the active branch", () => {
    const entries: any[] = [];
    const activeBranch: any[] = [];
    const h = createHost({ entries, branch: activeBranch });
    h.startSession();
    h.editorText = "Cross-branch prompt";
    h.press("alt+shift+s");

    // Simulate navigating /tree back to an earlier node (branch no longer includes the stash entry).
    activeBranch.length = 0;

    const reloaded = h.reload();
    assert.equal(reloaded.status, "● stashed");
    reloaded.press("alt+shift+s");
    assert.equal(reloaded.editorText, "Cross-branch prompt");
    assert.equal(reloaded.status, undefined);

    // Subsequent reload sees the tombstone appended after navigation.
    const reloadedAgain = reloaded.reload();
    assert.equal(reloadedAgain.status, undefined);
  });

  test("clears stash when starting a new empty session", () => {
    const h = createHost();
    h.startSession();
    h.editorText = "Old session prompt";
    h.press("alt+shift+s");
    assert.equal(h.status, "● stashed");

    h.entries = [];
    h.branch = [];
    h.startSession("new");
    assert.equal(h.status, undefined);

    h.press("alt+shift+s");
    assert.deepEqual(h.notifications, [{ message: "Nothing to stash", level: "info" }]);
  });

  test("ignores unrelated and malformed custom entries when restoring", () => {
    const entries = [
      { type: "custom", customType: "prompt-stash", data: { text: "Recovered prompt" } },
      { type: "custom", customType: "other-extension", data: { text: null } },
      { type: "custom", customType: "prompt-stash", data: "corrupt" },
      { type: "custom", customType: "prompt-stash", data: { unexpected: true } },
    ];
    const h = createHost({ entries, branch: entries });
    h.startSession("resume");

    assert.equal(h.status, "● stashed");
    h.press("alt+shift+s");
    assert.equal(h.editorText, "Recovered prompt");
  });
});
