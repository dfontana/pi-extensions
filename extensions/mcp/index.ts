/**
 * mcp — a lean MCP client for pi.
 *
 * Reads standard `.mcp.json` (read-only), connects stdio + HTTP servers
 * lazily, caches tool metadata, and exposes every server through a single
 * `mcp` proxy tool. Connection and OAuth authentication are fully implicit:
 * the agent never needs to connect or authenticate manually. Required user
 * recovery is through the /mcp panel (Shift+R to restart, Shift+A to force
 * re-authentication).
 *
 * Child agents inherit a validated point-in-time copy of the parent's enabled
 * server set through a child-only environment handoff. Connections and later
 * enable/disable changes remain isolated between processes.
 *
 * The enabled set is also recorded as a session entry on the active branch,
 * so reloading, resuming, or navigating the session tree restores it.
 *
 * See README.md for config details.
 */

import { StringEnum, Type } from "@earendil-works/pi-ai";
import {
  BorderedLoader,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionUIContext,
  formatSize,
  type ThemeColor,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { AuthError, authInteractive, clearOAuthCredentials } from "./auth.ts";
import { GLOBAL_CONFIG_FILE, identity, loadServers, transportKind, type ServerDef } from "./config.ts";
import {
  consumeEnabledSnapshot,
  MCP_ENABLED_SNAPSHOT_ENV,
  parseEnabledSnapshot,
  serializeEnabledSnapshot,
} from "./handoff.ts";
import { Manager, type McpEnabledSnapshot, type ServerState } from "./manager.ts";
import { consumeProjectLaunch, PROJECT_ENABLED_ENTRY, PROJECT_ERROR, type ProjectLaunch } from "./project-launch.ts";
import { digest, offerPanel, plain, type Row as PanelRow, type Terminal } from "../shared/management-panel.ts";
import { registerSubagentEnvironmentProvider } from "../subagent/environment.ts";
import {
  compactRow,
  countLabel,
  oneLine,
  param,
  primary,
  resultText,
  summary,
  type RowTheme,
  type Segment,
} from "../shared/tool-row.ts";

interface Runtime {
  manager: Manager;
  authorize: typeof authInteractive;
  ui?: ExtensionUIContext;
  /** Record the enabled set as a session entry when it changed since the last record. */
  persist(initial?: boolean): void;
}

/** Custom session entry type holding an McpEnabledSnapshot. */
export const MCP_ENABLED_ENTRY = "mcp-enabled";

const enabledKey = (names: Iterable<string>) => [...names].sort().join("\0");

/** Newest valid enabled-set entry. Never skip a stale scoped record to restore an older choice. */
function snapshotFromBranch(entries: readonly any[], valid?: (data: unknown) => boolean): McpEnabledSnapshot | undefined | null {
  const type = valid ? PROJECT_ENABLED_ENTRY : MCP_ENABLED_ENTRY;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "custom" || entry.customType !== type) continue;
    if (valid && !valid(entry.data)) return null;
    const snapshot = parseEnabledSnapshot(entry.data);
    if (snapshot) return snapshot;
  }
  return undefined;
}

/** Where to tell users to add servers; mirrors the paths loadServers() reads. */
const configHint = `./.mcp.json or ~/.pi/agent/${GLOBAL_CONFIG_FILE}`;

// ---- action definitions ---------------------------------------------------

export const MCP_ACTIONS = [
  "status",
  "list-tools",
  "search-tools",
  "describe-tool",
  "invoke-tool",
] as const;

type McpArgs =
  | { action: "status" }
  | { action: "list-tools"; server: string }
  | { action: "search-tools"; search: string; regex?: boolean }
  | { action: "describe-tool"; tool: string }
  | { action: "invoke-tool"; tool: string; args?: string };

function assertNever(x: never): never {
  throw new Error(`Unhandled MCP action: ${JSON.stringify((x as { action?: string }).action)}`);
}

// ---- hybrid provider-compatible schema ------------------------------------
//
// modelFacingRoot: a root Type.Object that Anthropic (and any adapter that
// only forwards root properties/required) can present as a meaningful object
// schema with required "action" and all argument descriptions.
//
// exactVariants: five exact Type.Object branches (each additionalProperties:
// false) representing the precise valid call shapes.
//
// mcpParameters: Type.Unsafe combines the root object fields with the
// anyOf union. Providers that forward the full schema get exact union
// enforcement; Anthropic gets the root object projection; TypeBox's local
// validator enforces anyOf for all providers.

const modelFacingRoot = Type.Object(
  {
    action: StringEnum(MCP_ACTIONS, {
      description: `MCP operation to perform. Choose exactly one action: ${MCP_ACTIONS.join(", ")}.`,
    }),
    server: Type.Optional(
      Type.String({ description: "Required only for list-tools: the server name to list tools from." }),
    ),
    search: Type.Optional(
      Type.String({ description: "Required only for search-tools: query string; space-separated terms are OR'd." }),
    ),
    regex: Type.Optional(
      Type.Boolean({
        description: "Optional only for search-tools: treat the query as a case-insensitive regex (default false).",
      }),
    ),
    tool: Type.Optional(
      Type.String({ description: "Required for describe-tool and invoke-tool: bare or server-prefixed tool name." }),
    ),
    args: Type.Optional(
      Type.String({ description: "Optional only for invoke-tool: JSON object string of arguments for the tool." }),
    ),
  },
  { additionalProperties: false },
);

const exactVariants = Type.Union([
  Type.Object(
    { action: StringEnum(["status"] as const) },
    { additionalProperties: false },
  ),
  Type.Object(
    { action: StringEnum(["list-tools"] as const), server: Type.String() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: StringEnum(["search-tools"] as const),
      search: Type.String(),
      regex: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { action: StringEnum(["describe-tool"] as const), tool: Type.String() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: StringEnum(["invoke-tool"] as const),
      tool: Type.String(),
      args: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
]);

const mcpParameters = Type.Unsafe<McpArgs>({
  ...modelFacingRoot,
  anyOf: exactVariants.anyOf,
});

// ---- compact single-line rendering for the mcp tool -----------------------

interface McpRowDetails {
  server?: string;
  lines: number;
}

function mcpSubject(a: McpArgs, theme: RowTheme): Segment[] {
  switch (a.action) {
    case "status":
      return [param(theme, "status")];
    case "list-tools":
      return [param(theme, "list"), a.server && primary(theme, a.server)];
    case "search-tools":
      return [param(theme, "search"), a.search !== undefined && primary(theme, `"${a.search}"`), a.regex && param(theme, "regex")];
    case "describe-tool":
      return [param(theme, "describe"), a.tool && primary(theme, a.tool)];
    case "invoke-tool":
      return [param(theme, "call"), a.tool && primary(theme, a.tool), a.args && a.args !== "{}" && param(theme, oneLine(a.args))];
    default:
      // Arguments are still streaming (or invalid): show whatever action is known.
      return [param(theme, String((a as { action?: unknown }).action ?? "…"))];
  }
}

// `mcp ✓ call svc_get_x {"n":1} → datadog · 12 lines`; expanding shows the
// raw result text (or the error).
const mcpRenderers = compactRow<McpArgs, McpRowDetails>({
  name: "mcp",
  details: (result) => {
    const text = resultText(result);
    const server = (result.details as { server?: unknown } | undefined)?.server;
    return { server: typeof server === "string" ? server : undefined, lines: text ? text.split("\n").length : 0 };
  },
  title: ({ args, details, status, theme }) => [
    ...mcpSubject(args, theme),
    status === "success" && details && summary(
      theme,
      [details.server, countLabel(details.lines, "line")].filter(Boolean).join(" · "),
    ),
  ],
});

const ICON: Record<ServerState, string> = {
  off: "·",
  idle: "○",
  cached: "○",
  connected: "●",
  "needs-auth": "⚠",
  failed: "✗",
};
const STATE_COLOR: Record<ServerState, ThemeColor> = {
  off: "dim",
  idle: "muted",
  cached: "muted",
  connected: "success",
  "needs-auth": "warning",
  failed: "error",
};

const asText = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

function parseArgs(s?: string): Record<string, unknown> {
  if (!s) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(s);
  } catch (e) {
    throw new Error(`"args" must be a JSON object string: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object") throw new Error('"args" must be a JSON object string.');
  return parsed as Record<string, unknown>;
}

function qualify(server: string, tool: string): string {
  return `${server}_${tool}`;
}

function updateFooter(runtime: Runtime): void {
  if (!runtime.ui) return;
  const total = runtime.manager.servers.size;
  runtime.ui.setStatus(
    "mcp",
    total ? runtime.ui.theme.fg("muted", `mcp ${runtime.manager.enabled.size}/${total}`) : undefined,
  );
}

function setMembership(runtime: Runtime, name: string, enabled: boolean) {
  if (enabled) runtime.manager.enabled.add(name); else runtime.manager.enabled.delete(name);
  updateFooter(runtime);
}

/** Resolve a bare or qualified tool reference across enabled servers. */
async function resolve(
  runtime: Runtime,
  arg: string,
): Promise<{ server: string; tool: string } | "none" | { ambiguous: string[] }> {
  const { meta } = await runtime.manager.enabledMetadata();
  const matches = new Map<string, { server: string; tool: string }>();
  for (const [server, tools] of meta) {
    for (const t of tools) {
      if (t.name === arg || arg === `${server}_${t.name}`) {
        matches.set(`${server}\0${t.name}`, { server, tool: t.name });
      }
    }
  }
  const found = [...matches.values()];
  if (found.length === 1) return found[0];
  if (found.length === 0) return "none";
  return { ambiguous: found.map((m) => `${m.server}_${m.tool}`) };
}

// ---- proxy tool modes (return plain text) ----------------------------------

function statusText(runtime: Runtime): string {
  const { manager } = runtime;
  const names = manager.list();
  if (!names.length) {
    return `No MCP servers configured. Add them to ${configHint}.`;
  }
  const pad = Math.max(...names.map((n) => n.length));
  const rows = names.map((n) => {
    const st = manager.state(n);
    const count = manager.toolCount(n);
    const tools = count != null ? `${count} tool${count === 1 ? "" : "s"}` : "";
    let row = `${ICON[st]} ${n.padEnd(pad)}  ${st.padEnd(11)}  ${tools}`.trimEnd();
    if (st === "needs-auth") {
      row += "  → authentication failed; use /mcp (Shift+A) to re-authenticate";
    }
    return row;
  });
  const hint =
    manager.enabled.size === 0
      ? `All servers are off — enable them from the /mcp panel, then discover tools with mcp({ action: "search-tools", search: "…" }).`
      : `Discover tools with mcp({ action: "search-tools", search: "…" }) or mcp({ action: "list-tools", server: "…" }); call with mcp({ action: "invoke-tool", tool: "…", args: "{…}" }).`;
  return `MCP servers (${manager.enabled.size}/${names.length} enabled):\n${rows.join("\n")}\n\n${hint}`;
}

async function listServerText(runtime: Runtime, server: string): Promise<string> {
  const { manager } = runtime;
  const def = manager.servers.get(server);
  if (!def) return `Unknown server "${server}". Configured: ${manager.list().join(", ") || "none"}.`;
  if (!manager.enabled.has(server)) return `Server "${server}" is off — enable it from the /mcp panel.`;

  // Check auth latch before attempting metadata fetch.
  const authFailures = manager.getAuthFailures();
  const authMsg = authFailures.get(server);
  if (authMsg) return authMsg;

  try {
    const tools = await manager.metadata(server);
    if (!tools.length) return `"${server}" exposes no tools.`;
    return (
      `"${server}" — ${tools.length} tools:\n` +
      tools.map((t) => `  ${qualify(server, t.name)}${t.description ? ` — ${oneLine(t.description)}` : ""}`).join("\n")
    );
  } catch (e) {
    if (e instanceof AuthError) return e.message;
    throw e;
  }
}

async function searchText(runtime: Runtime, query: string, regex?: boolean): Promise<string> {
  const { meta, authFailed } = await runtime.manager.enabledMetadata();
  if (!meta.size && !authFailed.size) {
    return "No enabled servers to search. Enable servers from the /mcp panel.";
  }

  let test: (s: string) => boolean;
  if (regex) {
    if (query.length > 200) return "Regex too long (max 200 chars).";
    let re: RegExp;
    try {
      re = new RegExp(query, "i");
    } catch (e) {
      return `Invalid regex: ${(e as Error).message}`;
    }
    test = (s) => re.test(s);
  } else {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return "Empty search query.";
    test = (s) => {
      const l = s.toLowerCase();
      return terms.some((t) => l.includes(t));
    };
  }

  const hits: string[] = [];
  for (const [server, tools] of meta) {
    for (const t of tools) {
      if (test(`${t.name} ${t.description ?? ""}`)) {
        hits.push(`  ${qualify(server, t.name)}${t.description ? ` — ${oneLine(t.description)}` : ""}`);
      }
    }
  }

  const skipped = [...authFailed.keys()];
  const skipLine =
    skipped.length > 0
      ? `\n\nNote: ${skipped.length} enabled server${skipped.length === 1 ? " was" : "s were"} skipped due to authentication failure: ${skipped.join(", ")}. Use /mcp (Shift+A) to re-authenticate.`
      : "";

  if (!hits.length) {
    return `No tools match "${query}".${skipLine}`;
  }
  const shown = hits.slice(0, 50);
  return (
    `${hits.length} match${hits.length === 1 ? "" : "es"} for "${query}":\n${shown.join("\n")}` +
    (hits.length > shown.length ? `\n  … ${hits.length - shown.length} more` : "") +
    skipLine
  );
}

async function describeText(runtime: Runtime, arg: string): Promise<string> {
  const { manager } = runtime;
  const r = await resolve(runtime, arg);
  if (r === "none") {
    // Surface any relevant auth failures rather than claiming absence.
    const authFailures = manager.getAuthFailures();
    if (authFailures.size > 0) {
      const lines = [...authFailures.entries()].map(([s, m]) => `  "${s}": ${m}`);
      return (
        `Tool "${arg}" not found in accessible servers. Try mcp({ action: "search-tools", search: "${arg}" }).\n\n` +
        `Enabled servers unavailable due to authentication failure:\n${lines.join("\n")}`
      );
    }
    return `Tool "${arg}" not found. Try mcp({ action: "search-tools", search: "${arg}" }).`;
  }
  if ("ambiguous" in r) return `"${arg}" is ambiguous: ${r.ambiguous.join(", ")}. Use a qualified name.`;
  const t = (await manager.metadata(r.server)).find((x) => x.name === r.tool)!;
  return [
    qualify(r.server, t.name),
    `server: ${r.server}`,
    "",
    t.description ?? "(no description)",
    "",
    "input schema:",
    JSON.stringify(t.inputSchema, null, 2),
  ].join("\n");
}

async function callToolResult(
  runtime: Runtime,
  p: Extract<McpArgs, { action: "invoke-tool" }>,
  signal?: AbortSignal,
) {
  const { manager } = runtime;
  const args = parseArgs(p.args);
  const r = await resolve(runtime, p.tool);
  if (r === "none") {
    const authFailures = manager.getAuthFailures();
    if (authFailures.size > 0) {
      const names = [...authFailures.keys()].join(", ");
      throw new Error(
        `Tool "${p.tool}" not found in accessible servers. Enabled servers unavailable due to authentication failure: ${names}. Use /mcp (Shift+A) to re-authenticate.`,
      );
    }
    throw new Error(
      `Tool "${p.tool}" not found. Use mcp({ action: "search-tools", search: "…" }) to discover tools, or enable its server from /mcp.`,
    );
  }
  if ("ambiguous" in r) throw new Error(`Tool "${p.tool}" is ambiguous: ${r.ambiguous.join(", ")}.`);
  try {
    const out = await manager.callTool(r.server, r.tool, args, signal);
    updateFooter(runtime);
    if (out.isError) throw new Error(out.text);
    const t = truncateHead(out.text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
    const body = t.truncated
      ? `${t.content}\n\n[truncated: ${t.outputLines}/${t.totalLines} lines, ${formatSize(t.outputBytes)}/${formatSize(t.totalBytes)}]`
      : t.content;
    return { content: [{ type: "text" as const, text: body }], details: { server: r.server, tool: r.tool } };
  } catch (e) {
    if (e instanceof AuthError) throw new Error(e.message);
    throw e;
  }
}

// ---- /mcp management panel -------------------------------------------------

const HELP = "type filter · ↑↓ · space toggle · R restart · A re-auth · esc";

function printableInput(data: string): string | undefined {
  const decoded = decodeKittyPrintable(data);
  if (decoded) return decoded;
  return [...data].length === 1 && !/[\u0000-\u001F\u007F-\u009F]/u.test(data) ? data : undefined;
}

async function openPanel(runtime: Runtime, ctx: ExtensionCommandContext): Promise<void> {
  const { manager } = runtime;
  const names = manager.list();
  if (!names.length) {
    ctx.ui.notify(`No MCP servers configured (${configHint}).`, "warning");
    return;
  }

  const result = await ctx.ui.custom<{ auth: string } | undefined>((tui, theme, _kb, done) => {
    let filter = "";
    let focusedName: string | undefined = names[0];
    const busy = new Map<string, string>();

    const border = (s: string) => theme.fg("dim", s);
    const visibleNames = () => {
      const query = filter.toLowerCase();
      return names.filter((name) => name.toLowerCase().includes(query));
    };
    const selectedName = () => {
      const visible = visibleNames();
      return focusedName && visible.includes(focusedName) ? focusedName : visible[0];
    };
    const moveFocus = (offset: number) => {
      const visible = visibleNames();
      if (!visible.length) return;
      const current = selectedName();
      const index = current ? visible.indexOf(current) : 0;
      focusedName = visible[Math.max(0, Math.min(index + offset, visible.length - 1))];
    };

    const contentRow = (inner: number, left: string, right: string): string => {
      const rw = visibleWidth(right);
      const leftFit = visibleWidth(left) > inner - rw - 1 ? truncateToWidth(left, inner - rw - 1, "…") : left;
      const gap = Math.max(1, inner - visibleWidth(leftFit) - rw);
      return border("│ ") + leftFit + " ".repeat(gap) + right + border(" │");
    };

    const serverRow = (name: string, inner: number, focused: boolean): string => {
      const st = manager.state(name);
      const transient = busy.get(name);
      const count = manager.toolCount(name);
      const detail = count != null && st !== "off" ? `${st} · ${count} tool${count === 1 ? "" : "s"}` : st;
      const right = transient
        ? theme.fg(transient.startsWith("✗") ? "error" : "warning", transient)
        : theme.fg(STATE_COLOR[st], detail);
      const cursor = focused ? theme.fg("accent", "▸") : " ";
      const icon = theme.fg(STATE_COLOR[st], ICON[st]);
      const label = focused ? theme.fg("accent", theme.bold(name)) : name;
      return contentRow(inner, `${cursor} ${icon} ${label}`, right);
    };

    const render = (width: number): string[] => {
      const w = Math.min(Math.max(width, 44), 78);
      const inner = w - 4;
      const visible = visibleNames();
      const selected = selectedName();
      const title = theme.fg("accent", theme.bold("MCP servers"));
      const used = visibleWidth("╭─ MCP servers ");
      const lines = [border("╭─ ") + title + " " + border("─".repeat(Math.max(0, w - used - 1)) + "╮")];
      lines.push(contentRow(inner, theme.fg("muted", `filter: ${filter}█`), theme.fg("dim", `${visible.length}/${names.length}`)));
      if (visible.length) {
        for (const name of visible) lines.push(serverRow(name, inner, name === selected));
      } else {
        lines.push(contentRow(inner, theme.fg("dim", "No matching MCP servers."), ""));
      }
      lines.push(border("├" + "─".repeat(w - 2) + "┤"));
      lines.push(contentRow(inner, theme.fg("dim", HELP), ""));
      lines.push(border("╰" + "─".repeat(w - 2) + "╯"));
      return lines;
    };

    const restart = async (name: string) => {
      busy.set(name, "connecting…");
      tui.requestRender();
      try {
        await restartServer(runtime,name);
        busy.delete(name); // success: clear status immediately
      } catch (e) {
        busy.set(name, `✗ ${oneLine(String((e as Error)?.message ?? e)).slice(0, 40)}`);
        // Leave the error visible; schedule cleanup after a short display window.
        setTimeout(() => (busy.delete(name), tui.requestRender()), 4000);
      } finally {
        // Always refresh footer and re-render regardless of outcome.
        updateFooter(runtime);
        tui.requestRender();
      }
    };

    return {
      render,
      invalidate() {},
      handleInput(data: string) {
        if (matchesKey(data, Key.escape)) return done(undefined);
        if (matchesKey(data, Key.down)) moveFocus(1);
        else if (matchesKey(data, Key.up)) moveFocus(-1);
        else if (matchesKey(data, Key.backspace)) filter = [...filter].slice(0, -1).join("");
        else if (matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
          const name = selectedName();
          if (name) {
            setMembership(runtime, name, !manager.enabled.has(name));
          }
        } else if (matchesKey(data, Key.shift("r"))) {
          const name = selectedName();
          if (name) void restart(name);
        } else if (matchesKey(data, Key.shift("a"))) {
          const name = selectedName();
          if (name) return done({ auth: name });
        } else {
          const text = printableInput(data);
          if (text) filter += text;
        }
        tui.requestRender();
      },
    };
  });

  runtime.persist();
  if (result?.auth) await runAuth(runtime, ctx, result.auth);
}

async function restartServer(runtime: Runtime, name: string, enabled?: () => void, signal?: AbortSignal) {
  runtime.manager.clearAuthLatch(name);
  runtime.manager.enabled.add(name);
  enabled?.();
  await runtime.manager.connect(name,signal);
}

async function reauthorize(runtime: Runtime, def: ServerDef, flow: {
  authenticate(): Promise<boolean>;
  current?(): boolean;
  enabled?(): void;
  clearFailed?(error: unknown): void;
  signal?: AbortSignal;
}): Promise<Terminal> {
  const {manager} = runtime;
  const current = () => !flow.signal?.aborted && (flow.current?.() ?? true);
  if (!current()) return 'noChange';
  await manager.disconnect(def.name);
  if (!current()) return 'partial';
  manager.clearAuthLatch(def.name);
  try { await clearOAuthCredentials(def, manager.authStorage); }
  catch (e) { flow.clearFailed?.(e); return 'unknown'; }
  try {
    if (!current() || !await flow.authenticate() || !current()) return 'partial';
    setMembership(runtime,def.name,true);
    runtime.persist();
    flow.enabled?.();
    if (!current()) return 'partial';
    await manager.connect(def.name,flow.signal);
    return current() ? 'succeeded' : 'partial';
  } catch { return 'partial'; } // credentials may already have been deleted
}

async function runAuth(runtime: Runtime, ctx: ExtensionCommandContext, name: string): Promise<void> {
  const def = runtime.manager.servers.get(name);
  if (!def?.url) {
    ctx.ui.notify(`"${name}" is not an HTTP/OAuth server.`, "warning"); return;
  }
  let authenticated = false;
  const outcome = await reauthorize(runtime,def,{
    enabled: () => { authenticated = true; },
    clearFailed: error => ctx.ui.notify(`"${name}" credential clearing failed: ${error instanceof Error ? error.message : String(error)}`, "error"),
    authenticate: () => ctx.ui.custom<boolean>((tui, theme, _kb, done) => {
      const loader = new BorderedLoader(tui, theme, `Re-authorizing "${name}" — a browser window should open…`);
      loader.onAbort = () => done(false);
      runtime.authorize(def, {signal:loader.signal,storage:runtime.manager.authStorage})
        .then(() => done(true))
        .catch(e => (ctx.ui.notify(`"${name}" auth failed: ${(e as Error).message}`, "error"), done(false)));
      return loader;
    }),
  });
  if (outcome === 'succeeded') ctx.ui.notify(`"${name}" authenticated ✓`,"info");
  else if (authenticated) ctx.ui.notify(`"${name}" authenticated but reconnect failed.`,"warning");
}

// ---- registration ----------------------------------------------------------

function registerMcpTool(pi: ExtensionAPI, runtime: Runtime, configuredServers: string[] = []): void {
  const actionList = MCP_ACTIONS.join(", ");
  pi.registerTool({
    name: "mcp",
    label: "MCP",
    description:
      "Proxy for configured MCP servers. " +
      `Choose exactly one action: ${actionList}. ` +
      'mcp({ action: "status" }) → server status; ' +
      'mcp({ action: "list-tools", server: "…" }) → list a server\'s tools; ' +
      'mcp({ action: "search-tools", search: "…" }) → find tools across enabled servers; ' +
      'mcp({ action: "describe-tool", tool: "…" }) → a tool\'s schema; ' +
      'mcp({ action: "invoke-tool", tool: "…", args: "{…}" }) → call a tool (args is a JSON object string). ' +
      "Connection and authentication are implicit — do not attempt to connect or authenticate manually. " +
      "If a server is unavailable due to authentication failure, escalate to the user to recover via " +
      "the /mcp panel (Shift+R to restart, Shift+A to force re-authentication). " +
      "Only enabled servers are reachable — the user controls enablement through /mcp.",
    promptSnippet:
      `Reach MCP servers via the mcp tool with action: ${actionList}. ` +
      'Status: mcp({ action: "status" }); ' +
      'search: mcp({ action: "search-tools", search: "…" }); ' +
      'describe: mcp({ action: "describe-tool", tool: "…" }); ' +
      'call: mcp({ action: "invoke-tool", tool: "…", args: "{…}" })' +
      (configuredServers.length ? `. Configured MCP servers: ${configuredServers.join(", ")}.` : ""),
    promptGuidelines: [
      `Use mcp to reach MCP servers. Choose exactly one action: ${actionList}. ` +
        'mcp({ action: "status" }) for server status; ' +
        'mcp({ action: "list-tools", server: "…" }) to list a server\'s tools (cache or lazy connect); ' +
        'mcp({ action: "search-tools", search: "…" }) to find tools across enabled servers (space-separated terms are OR\'d; regex: true for regex mode); ' +
        'mcp({ action: "describe-tool", tool: "…" }) for one tool\'s server, description, and input schema; ' +
        'mcp({ action: "invoke-tool", tool: "…", args: "{…}" }) to call a tool (args is a JSON object string; tool may be bare or server_tool). ' +
        "Only enabled servers are reachable — if a needed server is off, ask the user to enable it from the /mcp panel.",
      "Connection and OAuth authentication are fully automatic — do not attempt to trigger a connection or authenticate manually. If authentication fails, tell the user and ask them to recover via /mcp (Shift+R to restart, Shift+A to re-authenticate). Do not retry authentication automatically.",
    ],
    parameters: mcpParameters,

    ...mcpRenderers,

    async execute(_id, p: McpArgs, signal, _onUpdate, ctx) {
      runtime.ui = ctx.ui;
      switch (p.action) {
        case "status":
          return asText(statusText(runtime));
        case "list-tools":
          return asText(await listServerText(runtime, p.server));
        case "search-tools":
          return asText(await searchText(runtime, p.search, p.regex));
        case "describe-tool":
          return asText(await describeText(runtime, p.tool));
        case "invoke-tool":
          return callToolResult(runtime, p, signal ?? ctx.signal);
        default:
          return assertNever(p);
      }
    },
  });
}

export default function (pi: ExtensionAPI, authorize = authInteractive) {
  pi.registerFlag("mcp", {
    description: "Comma-separated MCP server names to enable (an empty value selects none)",
    type: "string",
  });

  /** Enabled set most recently recorded on (or restored from) the active branch. */
  let recordedKey = "";
  let project: ProjectLaunch | undefined;
  const configuredServers = (ctx: ExtensionContext) => project ? project.load() : loadServers(ctx.cwd);
  const runtime: Runtime = {
    manager: new Manager(), authorize,
    persist(initial = false) {
      const key = enabledKey(runtime.manager.enabled);
      if (!initial && key === recordedKey) return;
      const snapshot = runtime.manager.snapshot();
      if (project) pi.appendEntry(PROJECT_ENABLED_ENTRY, project.record(snapshot, runtime.manager.servers, initial));
      else pi.appendEntry<McpEnabledSnapshot>(MCP_ENABLED_ENTRY, snapshot);
      recordedKey = key;
    },
  };

  /**
   * Adopt the branch's recorded enabled set (all off when none) without
   * touching connections; servers reconnect lazily. Ordinary Pi sessions
   * retain name-only matching; scoped projects must match exact definitions.
   */
  function restoreFromBranch(ctx: ExtensionContext, apply: boolean): boolean {
    const snapshot = snapshotFromBranch(ctx.sessionManager.getBranch(), project && apply
      ? data => project!.matches(data, runtime.manager.servers) : undefined);
    recordedKey = enabledKey(snapshot?.servers.map((s) => s.name) ?? []);
    if (!apply) return true;
    const missing = runtime.manager.restoreEnabled(snapshot ?? { version: 1, servers: [] }, { matchIdentity: !!project });
    if (missing.length) {
      ctx.ui.notify(
        `mcp: previously enabled server${missing.length === 1 ? " is" : "s are"} no longer configured: ${missing.join(", ")}`,
        "warning",
      );
    }
    updateFooter(runtime);
    return snapshot !== null;
  }

  registerMcpTool(pi, runtime);

  // Capture the enabled set immediately before each child process starts.
  // Parallel launches receive independent values and nothing is written to disk.
  const unregisterEnvironmentProvider = registerSubagentEnvironmentProvider("mcp", (): Record<string, string> => {
    const serialized = serializeEnabledSnapshot(runtime.manager.snapshot());
    if (!serialized) return {};
    return { [MCP_ENABLED_SNAPSHOT_ENV]: serialized };
  });

  // ---- Session lifecycle ---------------------------------------------------

  pi.registerCommand("mcp", {
    description: "Open the searchable MCP server panel (enable/disable · restart · authenticate)",
    handler: async (_argStr, ctx) => {
      runtime.ui = ctx.ui;
      const blocked = project?.changeBlockReason();
      if (blocked) return ctx.ui.notify(blocked, "warning");
      await openPanel(runtime, ctx);
    },
  });

  let generation = 0, scope = new AbortController();
  function advanceScope() { generation++; scope.abort(); scope = new AbortController(); }
  const panel = offerPanel(pi, "mcp", import.meta.url, ctx => {
    const manager = runtime.manager, configured = configuredServers(ctx);
    const blocked = project?.changeBlockReason();
    // Do not call state/toolCount: even their cache fallback memoizes metadata.
    const rows = manager.list().map((name): PanelRow => {
      const enabled = manager.enabled.has(name), target = configured.servers.get(name), def = manager.servers.get(name)!;
      const valid = !configured.errors.length && target && digest(target) === digest(def);
      const epoch = generation, scopeSignal = scope.signal, originalLeaf = ctx.sessionManager.getLeafId(), kind = transportKind(def);
      let leaf = originalLeaf, membership = enabled;
      const current = () => {
        const now = configuredServers(ctx), selected = now.servers.get(name);
        return generation === epoch && leaf === ctx.sessionManager.getLeafId() && manager.enabled.has(name) === membership &&
          manager.servers.get(name) === def && !now.errors.length && !!selected && digest(selected) === digest(def);
      };
      const recordEnabled = () => { membership = true; leaf = ctx.sessionManager.getLeafId(); };
      const id = digest(name).slice(0,32), label = plain(name), state = enabled ? "Enabled" : "Off";
      const row: PanelRow = {id, label, state, actions:[{direct:true, actionRef:(enabled ? "off." : "on.") + id, label:enabled ? "Disable" : "Enable",
        disabledReason:blocked ?? (valid ? undefined : "Configuration changed; reload in Pi"),
        review:{change:plain(`${enabled ? "Disable" : "Enable"} access to one MCP server: ${name}`),
          location:enabled ? "Current session branch; does not disconnect" : "Current session branch; connects only on demand"},
        run() { setMembership(runtime,name,!enabled); runtime.persist(); return "succeeded"; }
      }]};
      // One disabled action explains the lock without multiplying error text
      // across every restart/auth choice in a maximum-size scoped panel.
      if (project && (blocked || !valid)) return row;
      const disabledReason = valid ? undefined : 'Configuration changed; reload in Pi';
      if (kind !== 'invalid') row.actions!.push({actionRef:'restart.' + id, key:'R', label:'Restart', disabledReason,
        review:{change:kind === 'stdio' ? 'Enable one server, retry its configured process and refresh tool metadata; the process may use the network.' :
          'Enable one server, retry its network connection and refresh tool metadata; authentication may open a browser and write credentials.',
          location:plain(`Current session and shared tool cache: ${name}`)},
        async run(signal,progress) {
          if (!current()) return 'noChange'; progress('working');
          const lifetime = AbortSignal.any([signal,scopeSignal]);
          try { await restartServer(runtime,name,() => { updateFooter(runtime); runtime.persist(); recordEnabled(); },lifetime); }
          catch { return 'partial'; } // latch, membership or previous connection may already have changed
          return !lifetime.aborted && current() ? 'succeeded' : 'partial';
        }});
      if (kind === 'http' && def.auth === 'oauth') row.actions!.push({actionRef:'auth.' + id, key:'A', label:'Re-authenticate', disabledReason,
        review:{change:'Disconnect one server, delete its saved credentials, authenticate, enable and reconnect. This may open a browser.',
          location:plain(`Current session and shared credentials for this endpoint: ${name}`)},
        async run(signal,progress) {
          progress('working');
          const lifetime = AbortSignal.any([signal,scopeSignal]);
          return reauthorize(runtime,def,{signal:lifetime,current,enabled:recordEnabled,authenticate:async () => {
            await runtime.authorize(def,{storage:manager.authStorage,signal:lifetime}); return true;
          }});
        }});
      return row;
    });
    return {title:"MCP servers", summary:`${manager.enabled.size}/${rows.length} enabled · Use interactive Pi for detailed connection status.`,
      rows, revision:digest([generation,[...manager.servers],[...configured.servers],configured.errors.length,blocked])};
  });
  pi.on("session_start", async (_event, ctx) => {
    advanceScope();
    runtime.ui = ctx.ui;
    async function unavailable(reason = PROJECT_ERROR) {
      panel.dispose();
      await runtime.manager.initialize(new Map());
      updateFooter(runtime);
      ctx.ui.notify(`mcp: ${reason}`, "error");
    }
    project = undefined;
    try {
      project = consumeProjectLaunch(pi, ctx, import.meta.url);
    } catch {
      consumeEnabledSnapshot();
      return unavailable();
    }
    const { servers, errors } = configuredServers(ctx);
    if (project && errors.length) return unavailable(errors[0]);
    for (const error of errors) ctx.ui.notify(`mcp: ${error}`, "warning");

    const mcpFlag = pi.getFlag("mcp");
    const explicitNames = project?.initialNames ?? (typeof mcpFlag === "string"
      ? [...new Set(mcpFlag.split(",").map((name) => name.trim()).filter(Boolean))]
      : undefined);

    // Ordinary --mcp overrides the child snapshot and saved state. Neither
    // may supply a competing launch selection for a scoped project.
    const inheritedSnapshot = consumeEnabledSnapshot();
    await runtime.manager.initialize(servers, explicitNames === undefined ? inheritedSnapshot : undefined);
    if (explicitNames !== undefined) {
      const unknown = explicitNames.filter((name) => !servers.has(name));
      if (unknown.length) {
        ctx.ui.notify(
          `mcp: --mcp skipped unknown server${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`,
          "warning",
        );
      }
      runtime.manager.restoreEnabled(
        {
          version: 1,
          servers: explicitNames
            .filter((name) => servers.has(name))
            .map((name) => ({ name, identity: identity(servers.get(name)!) })),
        },
        { matchIdentity: true },
      );
    }
    if (!restoreFromBranch(ctx, explicitNames === undefined && !inheritedSnapshot)) return unavailable();
    if (project?.initialNames) {
      try { runtime.persist(true); } catch { return unavailable(); }
    }
    registerMcpTool(pi, runtime, runtime.manager.list());
    updateFooter(runtime);
    panel.ready(ctx);
    project?.confirm();
  });

  pi.on("session_tree", async (_event, ctx) => {
    advanceScope();
    runtime.ui = ctx.ui;
    if (!restoreFromBranch(ctx, true)) ctx.ui.notify(`mcp: ${PROJECT_ERROR}`, "error");
  });

  pi.on("session_shutdown", async () => {
    advanceScope();
    panel.dispose();
    unregisterEnvironmentProvider();
    runtime.ui?.setStatus("mcp", undefined);
    runtime.ui = undefined;
    await runtime.manager.shutdown();
  });
}
