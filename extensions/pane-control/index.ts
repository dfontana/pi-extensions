/**
 * pane-control — operate the user's visible terminal panes on request.
 * Use tui-control for private interactive tests.
 *
 * Backend preference (probed at session start):
 *   1. kitty remote control (`kitten @`) when running under kitty — including
 *      over SSH/zmx, where control rides the controlling tty via
 *      KITTY_PUBLIC_KEY auth (children of pi inherit pi's tty).
 *   2. zellij (`zellij action`) when inside a zellij session.
 *   3. Neither responds → the tools are not registered and a warning
 *      notification explains which probes failed.
 */

import { Type, StringEnum } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { boundedExec, previewOutput, type Run } from "../shared/bounded-exec.ts";
import { compactRow, countLabel, oneLine, param, primary, resultText, summary } from "../shared/tool-row.ts";
import { detectBackend, type DetectResult, type PaneBackend } from "./backends.ts";

function ok<Details = undefined>(text: string, details?: Details) {
  return { content: [{ type: "text" as const, text }], details: details as Details };
}

// One-line rows: `pane_<op> <state> <params…> [→ summary]`; expanding shows
// the tool's text result (or the error).

const openRow = compactRow<{ direction?: string; name?: string; command?: string }, { paneId?: string }>({
  name: "pane_open",
  title: ({ args, details, status, theme }) => [
    param(theme, args.direction ?? "right"),
    args.name && primary(theme, args.name),
    args.command && param(theme, `$ ${oneLine(args.command)}`),
    status === "success" && details?.paneId && summary(theme, `pane ${details.paneId}`),
  ],
});

const sendRow = compactRow<{ pane_id?: string; text?: string; enter?: boolean; keys?: string[] }>({
  name: "pane_send",
  title: ({ args, theme }) => [
    args.pane_id && primary(theme, args.pane_id),
    args.text !== undefined && param(theme, JSON.stringify(args.text)),
    args.enter && param(theme, "⏎"),
    args.keys?.length && param(theme, `[${args.keys.join(" ")}]`),
  ],
});

const readRow = compactRow<{ pane_id?: string; scrollback?: boolean; ansi?: boolean }, { lines: number }>({
  name: "pane_read",
  details: (result) => {
    const text = resultText(result);
    return { lines: text ? text.split("\n").length : 0 };
  },
  title: ({ args, details, status, theme }) => [
    args.pane_id && primary(theme, args.pane_id),
    args.scrollback && param(theme, "scrollback"),
    args.ansi && param(theme, "ansi"),
    status === "success" && details && summary(theme, countLabel(details.lines, "line")),
  ],
});

const closeRow = compactRow<{ pane_id?: string }>({
  name: "pane_close",
  title: ({ args, theme }) => [args.pane_id && primary(theme, args.pane_id)],
});

const listRow = compactRow<object, { panes?: number }>({
  name: "pane_list",
  title: ({ details, status, theme }) => [
    status === "success" && details?.panes !== undefined && summary(theme, countLabel(details.panes, "pane")),
  ],
});

function registerPaneTools(pi: ExtensionAPI, backend: PaneBackend) {
  // Pane operations are stateful and order-dependent (type, then read), so
  // every tool runs sequentially.

  pi.registerTool({
    name: "pane_open",
    label: "Open Pane",
    description:
      `Open a visible ${backend.name} split next to the user's current pane and return its pane_id. ` +
      "Only open a split when the user asks for one. Use tui_open for private TUI tests instead. " +
      "The pane starts in the invoking pane's current working directory and starts a fresh shell " +
      "(or runs `command` via sh -c). If you need a different directory, `cd` after opening. It does NOT " +
      "inherit this session's environment variables — source env files inside the pane if the program needs them. " +
      "Wait for the shell prompt before sending input.",
    promptSnippet: "Open a visible terminal split at the user's request",
    promptGuidelines: [
      "Use pane_* only when the user asks to interact with their real terminal. Use tui_* for private TUI testing, never pane_* as a fallback.",
    ],
    parameters: Type.Object({
      direction: Type.Optional(
        StringEnum(["right", "down"] as const, {
          description: "Where to split relative to the current pane (default right).",
        }),
      ),
      name: Type.Optional(Type.String({ description: "Title for the pane." })),
      command: Type.Optional(
        Type.String({
          description:
            "Command to run in the pane (via sh -c; the pane stays open after it exits). " +
            "Omit to get an interactive shell you can type into with pane_send.",
        }),
      ),
    }),
    executionMode: "sequential",
    ...openRow,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const paneId = await backend.open(
        {
          direction: params.direction ?? "right",
          name: params.name,
          command: params.command,
        },
        signal ?? ctx.signal,
      );
      return ok(`Opened ${backend.name} pane ${paneId}. Target it via pane_id "${paneId}".`, { paneId });
    },
  });

  pi.registerTool({
    name: "pane_send",
    label: "Send to Pane",
    description:
      "Send input to a user-requested visible pane. `text` is typed literally (raw control/escape bytes in it pass through, " +
      "so exotic sequences can be sent as e.g. \\u001b[1;2A); it is NOT submitted unless enter=true. " +
      "`keys` are named keys sent after the text: Enter, Esc, Tab, Space, Backspace, Delete, Insert, " +
      "Up/Down/Left/Right, Home, End, PageUp, PageDown, F1-F12, or single characters, with optional " +
      "Ctrl+/Alt+/Shift+ modifiers (e.g. \"Ctrl+C\", \"Shift+Up\").",
    promptSnippet: "Send input to a requested visible terminal pane",
    parameters: Type.Object({
      pane_id: Type.String({ description: "Pane id from pane_open or pane_list." }),
      text: Type.Optional(Type.String({ description: "Text to type literally into the pane." })),
      enter: Type.Optional(
        Type.Boolean({ description: "Press Enter after typing text (default false)." }),
      ),
      keys: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Named keys to send after the text, in order (e.g. ["Down", "Enter"]).',
        }),
      ),
    }),
    executionMode: "sequential",
    ...sendRow,
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (params.text === undefined && !params.enter && !params.keys?.length) {
        throw new Error("Nothing to send: provide text, enter, and/or keys.");
      }
      await backend.send(
        params.pane_id,
        { text: params.text, enter: params.enter, keys: params.keys },
        signal ?? ctx.signal,
      );
      const sent = [
        params.text !== undefined ? `text (${params.text.length} chars)` : undefined,
        params.enter ? "Enter" : undefined,
        params.keys?.length ? `keys: ${params.keys.join(", ")}` : undefined,
      ]
        .filter(Boolean)
        .join(" + ");
      return ok(`Sent ${sent} to pane ${params.pane_id}.`);
    },
  });

  pi.registerTool({
    name: "pane_read",
    label: "Read Pane",
    description:
      "Read a visible terminal pane the user asked you to inspect. " +
      "Focus/selection highlighting is usually color-only, so it is invisible in a plain dump; " +
      "set ansi=true to see styling escapes, or verify focus functionally instead. " +
      "scrollback=true includes history beyond the visible viewport.",
    promptSnippet: "Read a requested visible terminal pane",
    parameters: Type.Object({
      pane_id: Type.String({ description: "Pane id from pane_open or pane_list." }),
      scrollback: Type.Optional(
        Type.Boolean({ description: "Include scrollback history, not just the visible screen." }),
      ),
      ansi: Type.Optional(
        Type.Boolean({ description: "Preserve ANSI color/style escape codes in the output." }),
      ),
    }),
    executionMode: "sequential",
    ...readRow,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const screen = await backend.read(
        params.pane_id,
        { scrollback: params.scrollback, ansi: params.ansi },
        signal ?? ctx.signal,
      );
      return ok(screen);
    },
  });

  pi.registerTool({
    name: "pane_close",
    label: "Close Pane",
    description:
      "Close a visible pane, killing whatever is running in it. Only close panes you opened or the user asked you to close.",
    promptSnippet: "Close a visible terminal pane",
    parameters: Type.Object({
      pane_id: Type.String({ description: "Pane id from pane_open or pane_list." }),
    }),
    executionMode: "sequential",
    ...closeRow,
    async execute(_id, params, signal, _onUpdate, ctx) {
      await backend.close(params.pane_id, signal ?? ctx.signal);
      return ok(`Closed pane ${params.pane_id}.`);
    },
  });

  pi.registerTool({
    name: "pane_list",
    label: "List Panes",
    description:
      "List the user's visible terminal panes (ids, titles, running commands) for a requested terminal interaction.",
    promptSnippet: "List the user's real terminal panes on request",
    parameters: Type.Object({}),
    executionMode: "sequential",
    ...listRow,
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const panes = await backend.list(signal ?? ctx.signal);
      // A tab title may be repeated across all its panes. Stop formatting
      // before flattened metadata expands beyond the visible output budget.
      const entries: string[] = [];
      let bytes = 2;
      for (const pane of panes) {
        const entry = JSON.stringify(pane, null, 2).replace(/^/gm, "  ");
        bytes += Buffer.byteLength(entry) + 2;
        if (bytes > DEFAULT_MAX_BYTES) break;
        entries.push(entry);
      }
      // When metadata doesn't fit, keep the discoverable pane IDs instead.
      const idsOnly = entries.length < panes.length;
      const listing = idsOnly ? JSON.stringify(panes.map(({ pane_id }) => pane_id), null, 2)
        : entries.length ? `[\n${entries.join(",\n")}\n]` : "[]";
      return ok(previewOutput(listing, idsOnly), { panes: panes.length });
    },
  });
}

export default function (pi: ExtensionAPI, run: Run = boundedExec) {
  // Pane tools are terminal/TUI-only. In-process subagent sessions inherit
  // extensions but run headlessly, so skip them before detection to avoid
  // competing with the active TUI for Kitty's controlling-TTY response stream.
  //
  // Probe once per process — the terminal environment can't change under us —
  // and never block session startup on the probes (up to 3s each): pi awaits
  // every session_start handler serially, so detection runs detached and
  // registers the tools (pi refreshes the tool list) or warns when it resolves.
  //
  // A detached probe can outlive print mode or a session reload. Discard its
  // result when the owning extension runtime shuts down; otherwise its captured
  // pi would try to register tools on a stale runtime. The probes already have
  // a three-second timeout, so let an in-flight probe finish on its own.
  let detection: Promise<DetectResult> | undefined;
  let handled = false;
  let active = true;

  pi.on("session_shutdown", () => {
    active = false;
  });

  pi.on("session_start", (_event, ctx) => {
    if (!active || ctx.mode !== "tui") return;
    detection ??= detectBackend(process.env, (cmd, args, options) => run(cmd, args, { cwd: ctx.cwd, ...options }));
    void detection
      .then((result) => {
        if (!active || handled) return;
        handled = true;
        if (result.backend) {
          registerPaneTools(pi, result.backend);
        } else {
          ctx.ui.notify(`pane-control disabled: ${result.reason}`, "warning");
        }
      })
      .catch((error: unknown) => {
        if (!active || handled) return;
        handled = true;
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pane-control disabled: backend detection failed: ${detail}`, "warning");
      });
  });
}
