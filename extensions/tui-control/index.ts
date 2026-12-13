import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import type { ExecOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { boundedExec, errorDetail, execFailure, previewOutput } from "../shared/bounded-exec.ts";
import { compactRow, countLabel, oneLine, param, primary, summary } from "../shared/tool-row.ts";

const keys: Record<string, string> = {
  Enter: "\r", Esc: "\x1b", Tab: "\t", Space: " ", Backspace: "\x7f", Delete: "\x1b[3~",
  Up: "\x1b[A", Down: "\x1b[B", Right: "\x1b[C", Left: "\x1b[D", Home: "\x1b[H", End: "\x1b[F",
  PageUp: "\x1b[5~", PageDown: "\x1b[6~", "Ctrl+C": "\x03", "Ctrl+D": "\x04",
};
const id = Type.String({ description: "Private session ID from tui_open or tui_list." });

function ok(text: string, details?: string) {
  return { content: [{ type: "text" as const, text }], details };
}

function tool(name: string, label: string) {
  return {
    name, label, executionMode: "sequential" as const,
    ...compactRow<{
      id?: string; command?: string; text?: string; enter?: boolean; keys?: string[]; until?: string; ansi?: boolean;
    }, string>({
      name,
      title: ({ args, details, theme }) => [
        args.id && primary(theme, args.id),
        args.command && primary(theme, `$ ${oneLine(args.command)}`),
        args.text && param(theme, JSON.stringify(args.text)),
        args.enter && param(theme, "⏎"),
        args.keys?.length && param(theme, `[${args.keys.join(" ")}]`),
        args.until && param(theme, `until ${JSON.stringify(args.until)}`),
        args.ansi && param(theme, "ansi"),
        details && summary(theme, details),
      ],
    }),
  };
}

export default function (pi: ExtensionAPI) {
  const sessions = new Set<string>();
  let dir: string | undefined;

  function owned(id: string) {
    if (!sessions.has(id)) throw new Error("Unknown private TUI session. Use tui_list to find live IDs.");
    return id;
  }

  async function zmx(args: string[], { cwd, signal, timeout = 5_000 }: ExecOptions = {}) {
    if (!dir) throw new Error("No private TUI sessions.");
    const result = await boundedExec("zmx", args, {
      cwd, signal, timeout, tail: true,
      // ZMX_DIR also keeps ZMX's logs under the private directory.
      env: {
        ...process.env, ZMX_DIR: dir, ZMX_DIR_MODE: "0700", ZMX_LOG_MODE: "0600",
        ZMX_SESSION: undefined, ZMX_SESSION_PREFIX: undefined, TERM: "xterm-256color",
        KITTY_LISTEN_ON: undefined, KITTY_WINDOW_ID: undefined, KITTY_PUBLIC_KEY: undefined, ZELLIJ_SESSION_NAME: undefined,
      },
    });
    signal?.throwIfAborted();
    if (result.stderr.includes("spawn zmx ENOENT")) throw new Error("tui-control requires zmx on PATH.");
    const failure = execFailure(result);
    if (failure) throw new Error(`zmx ${args[0]} ${failure}${errorDetail(result)}`);
    return previewOutput(result.stdout, result.stdoutTruncated);
  }

  pi.registerTool({
    ...tool("tui_open", "Open TUI"),
    description: "Run a command via sh -c in a private ZMX virtual terminal in the current directory. Returns its ID. The session ends when the command exits.",
    promptSnippet: "Start a private interactive test without opening a visible pane",
    promptGuidelines: [
      "Use bash for noninteractive commands. For private TUI tests, use tui_open, wait with tui_read (until), send input with tui_send, then tui_close.",
    ],
    parameters: Type.Object({ command: Type.String({ minLength: 1 }) }),
    async execute(_call, { command }, signal, _update, ctx) {
      // Leave room for the session name in a Unix socket path, even with a long TMPDIR.
      const root = resolve(tmpdir());
      dir ??= mkdtempSync(join(Buffer.byteLength(root) <= 82 ? root : "/tmp", "tui-"));
      const id = randomBytes(4).toString("hex");
      try {
        await zmx(["attach", id, "sh", "-c", command], { cwd: ctx.cwd, signal });
      } catch (error) {
        // An interrupted attach may already have started the daemon.
        await zmx(["kill", id, "--force"]).catch(() => {});
        throw error;
      }
      sessions.add(id);
      return ok(id, id);
    },
  });

  pi.registerTool({
    ...tool("tui_send", "Send to TUI"),
    description: "Send literal text, optional Enter, then named keys in order to a private TUI. Use tui_read to check the result.",
    parameters: Type.Object({
      id, text: Type.Optional(Type.String()), enter: Type.Optional(Type.Boolean()),
      keys: Type.Optional(Type.Array(StringEnum(Object.keys(keys)))),
    }),
    async execute(_call, { id, text = "", enter, keys: presses = [] }, signal) {
      const input = text + (enter ? "\r" : "") + presses.map((key) => keys[key]).join("");
      if (!input) throw new Error("Provide text, enter, or keys.");
      await zmx(["send", owned(id), input], { signal });
      return ok(`Sent to ${id}.`);
    },
  });

  pi.registerTool({
    ...tool("tui_read", "Read TUI"),
    description: "Read the current private TUI screen (last 50 KB / 2000 lines). Optionally wait for literal text with until (default 5s). Set ansi for escaped styling codes.",
    parameters: Type.Object({
      id, until: Type.Optional(Type.String({ minLength: 1 })), ansi: Type.Optional(Type.Boolean()),
      timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 60_000 })),
    }),
    async execute(_call, { id, until, ansi, timeout_ms = 5_000 }, signal) {
      const deadline = Date.now() + timeout_ms;
      const read = (...flags: string[]) => zmx(["history", "--screen", owned(id), ...flags], {
        signal, timeout: Math.max(1, Math.min(5_000, deadline - Date.now())),
      });
      let screen = "";
      while (Date.now() < deadline) {
        // VT can encode spaces as cursor movement, so match only on plain text.
        if (until || !ansi) screen = await read();
        if (!until || screen.includes(until)) {
          if (ansi) screen = previewOutput((await read("--vt")).replaceAll("\x1b", "\\x1b"));
          return ok(screen || "(blank screen)", countLabel(screen ? screen.split("\n").length : 0, "line"));
        }
        await sleep(Math.min(100, deadline - Date.now()), undefined, { signal });
      }
      throw new Error(`Timed out waiting for text. Last screen:\n${screen}`);
    },
  });

  pi.registerTool({
    ...tool("tui_list", "List TUIs"),
    description: "List live private TUI session IDs opened by this agent.",
    parameters: Type.Object({}),
    async execute(_call, _params, signal) {
      if (sessions.size) {
        const live = new Set((await zmx(["list", "--short"], { signal })).split("\n"));
        for (const id of sessions) if (!live.has(id)) sessions.delete(id);
      }
      return ok([...sessions].join("\n") || "No live sessions.", countLabel(sessions.size, "session"));
    },
  });

  pi.registerTool({
    ...tool("tui_close", "Close TUI"),
    description: "Stop a private TUI session and its running command.",
    parameters: Type.Object({ id }),
    async execute(_call, { id }, signal) {
      await zmx(["kill", owned(id), "--force"], { signal });
      sessions.delete(id);
      return ok(`Closed ${id}.`);
    },
  });

  pi.on("session_shutdown", async () => {
    if (!dir) return;
    try {
      if (sessions.size) await zmx(["kill", ...sessions, "--force"]);
    } finally {
      sessions.clear();
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });
}
