/**
 * prompt-stash — Pi extension
 *
 * Stashes and un-stashes the current prompt editor content with Alt+Shift+S or Alt+Ctrl+S.
 * Shows a footer indicator when stashed. Persists the stashed prompt as a session custom
 * entry so it survives /reload, /tree navigation, and session resume.
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "prompt-stash";
const STATUS_KEY = "prompt-stash";
const STATUS_TEXT = "● stashed";

interface StashEntry {
  text: string | null;
}

function restoreStash(entries: readonly SessionEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
    const data = entry.data as Partial<StashEntry> | undefined;
    if (!data || typeof data !== "object") continue;
    if (typeof data.text === "string") return data.text.trim() ? data.text : null;
    if (data.text === null) return null;
  }
  return null;
}

export default function (pi: ExtensionAPI): void {
  // Per-session stash. null = nothing stashed.
  let stash: string | null = null;

  function syncStatus(ctx: ExtensionContext): void {
    ctx.ui.setStatus(STATUS_KEY, stash !== null ? STATUS_TEXT : undefined);
  }

  // Restore stash from session entries on startup, /reload, /resume, /new, or /fork.
  // Uses getEntries() rather than getBranch() so a stashed prompt survives /tree navigation.
  pi.on("session_start", (_event, ctx) => {
    stash = restoreStash(ctx.sessionManager.getEntries());
    syncStatus(ctx);
  });

  const shortcut = {
    description: "Stash / un-stash the current prompt (Alt+Shift+S or Alt+Ctrl+S)",
    handler: (ctx: ExtensionContext) => {
      const text = ctx.ui.getEditorText();
      if (stash === null) {
        if (!text.trim()) {
          ctx.ui.notify("Nothing to stash", "info");
          return;
        }
        stash = text;
        pi.appendEntry<StashEntry>(ENTRY_TYPE, { text });
        ctx.ui.setEditorText("");
        syncStatus(ctx);
      } else {
        if (text !== "") {
          ctx.ui.notify("Empty the editor before restoring the stash", "warning");
          return;
        }
        ctx.ui.setEditorText(stash);
        stash = null;
        pi.appendEntry<StashEntry>(ENTRY_TYPE, { text: null });
        syncStatus(ctx);
      }
    },
  };

  pi.registerShortcut("alt+shift+s", shortcut);
  pi.registerShortcut("alt+ctrl+s", shortcut);
}
