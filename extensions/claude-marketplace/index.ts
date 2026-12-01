/**
 * claude-marketplace Pi Extension
 *
 * Pulls skills from Claude Code plugin marketplaces and surfaces them in Pi
 * via the `resources_discover` event.  Uses plain git for all clone/fetch
 * operations — no `gh` CLI dependency.
 *
 * Config files (both optional, project overrides global):
 *   ~/.pi/agent/marketplace-config.json
 *   <cwd>/<CONFIG_DIR_NAME>/marketplace-config.json
 *
 * On session start:
 *   1. Merge global + project configs.
 *   2. Start async clones for any marketplace repos not yet cached.
 *   3. Register a `resources_discover` handler that waits for clones then
 *      injects skill directories from every enabled plugin.
 *   4. Register a `session_start` handler that surfaces clone errors and
 *      triggers background stale pulls.
 *
 * Command:
 *   /marketplace   Open the marketplace manager TUI.
 *                  ↑↓ navigate · Space: toggle plugin on/off
 *                  Shift+R: pull selected marketplace · Esc: close
 */

import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { digest, offerPanel, plain, type Choice, type Row as PanelRow } from "../shared/management-panel.ts";
import { join } from "node:path";
import {
  type LoadConfigResult,
  type MarketplaceConfig,
  type MarketplaceEntry,
  isLocalSource,
  loadConfig,
  piAgentDir,
  updateDisabledPlugins, toCloneUrl,
} from "./config.ts";
import { ensureCloned, forcePull, marketplaceCacheDir, pullIfStale, resolvePluginPaths, type ExecRunner } from "./fetcher.ts";
import { lastUpdated } from "./state.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function resolveAllPaths(config: MarketplaceConfig): { skillPaths: string[]; warnings: string[] } {
  const skillPaths: string[] = [];
  const warnings: string[] = [];
  for (const entry of config.marketplaces) {
    const result = resolvePluginPaths(entry);
    skillPaths.push(...result.skillPaths);
    warnings.push(...result.warnings);
  }
  return { skillPaths, warnings };
}

/** Human-readable relative time, e.g. "3h ago". */
function relativeTime(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function noConfigMessage(): string {
  const globalPath = join(piAgentDir(), "marketplace-config.json");
  return (
    "No marketplaces configured.\n\n" +
    `Create ${globalPath} (global) or ${CONFIG_DIR_NAME}/marketplace-config.json (project) with:\n\n` +
    '{\n' +
    '  "marketplaces": [\n' +
    '    {\n' +
    '      "name": "my-marketplace",\n' +
    '      "source": "github.com/org/repo",\n' +
    '      "plugins": ["plugin-a", "plugin-b"]\n' +
    '    }\n' +
    '  ]\n' +
    '}'
  );
}

// ─── Extension factory ────────────────────────────────────────────────────────

type UpdateStatus = "idle" | "running" | "ok" | "fail";
interface MarketplaceRow {
  kind: "marketplace";
  entry: MarketplaceEntry;
  updateStatus: UpdateStatus;
}
interface PluginRow {
  kind: "plugin";
  entry: MarketplaceEntry;
  name: string;
  enabled: boolean;
}
type Row = MarketplaceRow | PluginRow;

function marketplaceRows(config: MarketplaceConfig): Row[] {
  const rows: Row[] = [];
  for (const entry of config.marketplaces) {
    rows.push({ kind: "marketplace", entry, updateStatus: "idle" });
    const disabled = new Set(entry.disabledPlugins ?? []);
    for (const name of entry.plugins) rows.push({ kind: "plugin", entry, name, enabled: !disabled.has(name) });
  }
  return rows;
}

export default function (pi: ExtensionAPI) {
  // The factory runs before the session context is available. Keep all
  // session-sensitive state lazy so project config is resolved from ctx.cwd,
  // not from the process that happened to load the extension.
  let config: MarketplaceConfig | null = null;
  let configError: string | null = null;
  let configPaths: Pick<LoadConfigResult, "projectPath" | "globalPath"> = {
    projectPath: null,
    globalPath: null,
  };
  let clonePromises = new Map<string, Promise<void>>();

  const cacheWork = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>) {
    cacheWork.add(work); void work.then(() => cacheWork.delete(work), () => cacheWork.delete(work)); return work;
  }
  const pull = (entry: MarketplaceEntry, runner: ExecRunner = pi.exec) => track(forcePull(entry, runner));
  let generation = 0;
  pi.on("session_tree", () => { generation++; });
  const panel = offerPanel(pi, "marketplace", import.meta.url, ctx => {
    const {config, definitions, projectPath, globalPath} = loadConfig(ctx.cwd);
    const files = new Map([...new Set(definitions.values())].map(path => {
      const stat = lstatSync(path);
      const exact = stat.isFile() && stat.nlink === 1 && realpathSync(path) === path && projectPath !== globalPath;
      return [path, {exact, stamp: digest([path, stat.dev, stat.ino, readFileSync(path, "utf8")])}] as const;
    }));
    const caches = new Map<string,string>();
    // Re-pull existing plain checkouts, not absent caches or linked worktrees.
    function checkout(entry: MarketplaceEntry) {
      if (!/^[\w][\w.-]*$/.test(entry.name) || !/^[\w][\w./-]*$/.test(entry.branch ?? 'main') ||
          Buffer.byteLength(`${entry.name}/${entry.branch ?? 'main'}`) > 192) return undefined;
      try {
        const dir = marketplaceCacheDir(entry.name), git = join(dir,'.git');
        const dirs = [dir,git].map(p => {
          const st = lstatSync(p); if (!st.isDirectory() || realpathSync(p) !== p) throw Error();
          return [p,st.dev,st.ino];
        });
        return digest([dirs,...['config','HEAD'].map(name => {
          const p = join(git,name), st = lstatSync(p);
          if (!st.isFile() || st.size > 1024 * 1024) throw Error();
          return readFileSync(p,'utf8');
        })]);
      } catch { return undefined; }
    }
    const epoch = generation, leaf = ctx.sessionManager.getLeafId();
    const rows = marketplaceRows(config).map((row): PanelRow => {
      const market = row.entry.name, group = plain(market);
      const path = definitions.get(market)!;
      const scope = path === projectPath ? "project" : "global";
      const id = digest(row.kind === 'marketplace' ? market : [market,row.name]).slice(0,32);
      const refresh: Choice[] = [];
      if (!isLocalSource(row.entry.source)) {
        const stamp = caches.get(market) ?? checkout(row.entry);
        if (stamp) caches.set(market,stamp);
        refresh.push({actionRef:'refresh.' + id, label:'Re-pull marketplace', key:'R',
          disabledReason:!stamp ? 'Existing checkout required' : cacheWork.size ? 'Cache update in progress' : undefined,
          review:{change:'Fetch from origin and hard-reset one marketplace checkout, discarding local edits.',
            location:plain(`Shared marketplace cache: ${market} (${row.entry.branch ?? 'main'})`)},
          async run(signal) {
            let started = false, fetched = false, fetchedRef: string | undefined;
            const fetchTarget = () => {
              const p = join(marketplaceCacheDir(market),'.git','FETCH_HEAD'), st = lstatSync(p);
              if (!st.isFile() || st.size > 1024 * 1024) throw Error();
              return digest(readFileSync(p,'utf8'));
            };
            const current = () => {
              const fresh = loadConfig(ctx.cwd);
              return !signal.aborted && epoch === generation && ctx.sessionManager.getLeafId() === leaf && fresh.definitions.get(market) === path &&
                digest(fresh.config.marketplaces.find(e => e.name === market) ?? null) === digest(row.entry) && checkout(row.entry) === stamp;
            };
            if (!stamp || cacheWork.size || !current()) return 'noChange';
            try {
              await pull(row.entry, async (cmd,args,opts) => {
                if (!current() || args[0] === 'clone') throw Error();
                // Check effective Git target, including ambient config, before each write.
                const top = await pi.exec(cmd,['rev-parse','--show-toplevel'],opts);
                const git = await pi.exec(cmd,['rev-parse','--absolute-git-dir'],opts);
                const origin = await pi.exec(cmd,['remote','get-url','origin'],opts);
                if (top.code || top.killed || top.stdout.trim() !== marketplaceCacheDir(market) ||
                    git.code || git.killed || git.stdout.trim() !== join(marketplaceCacheDir(market),'.git') ||
                    origin.code || origin.killed || origin.stdout.trim() !== toCloneUrl(row.entry.source) || !current()) throw Error();
                if (args[0] === 'reset' && fetchTarget() !== fetchedRef) throw Error();
                started = true;
                const result = await pi.exec(cmd,args,opts);
                if (!result.code && !result.killed && args[0] === 'fetch') {
                  fetched = true; fetchedRef = fetchTarget();
                }
                if (signal.aborted || generation !== epoch) throw Error();
                return result;
              });
              return 'succeeded';
            } catch { return fetched ? 'partial' : started ? 'unknown' : 'noChange'; }
          }});
      }
      if (row.kind === "marketplace") return {id, label:group, state:scope, actions:refresh};
      const desired = row.enabled ? "disable" : "enable";
      return {id, label:plain(row.name), group, state:row.enabled ? "Enabled" : "Disabled", actions:[{
        direct:true, actionRef:desired + "." + id, label:row.enabled ? "Disable" : "Enable",
        disabledReason:files.get(path)?.exact ? undefined : "Use interactive Pi for this config path",
        review:{change:plain(`${row.enabled ? "Disable" : "Enable"} one plugin: ${row.name}`),
          location:plain(`${scope === "project" ? "Project" : "Global"} marketplace config (reload manually): ${market}`)},
        run() {
          // Use the same updater as Space. Exactly one reviewed path means no fallback to a different file.
          updateDisabledPlugins(market,row.name,desired,{projectPath:path,globalPath:null});
          const saved = loadConfig(ctx.cwd);
          const entry = saved.config.marketplaces.find(m => m.name === market);
          return saved.definitions.get(market) === path && entry?.plugins.includes(row.name) &&
            !!entry.disabledPlugins?.includes(row.name) === row.enabled ? "succeeded" : "partial";
        }
      }, ...refresh]};
    });
    return {title:"Claude Marketplace", summary:"Configured visibility; reload manually to apply.",
      revision:digest([config,[...definitions],[...files],[...caches],generation]), rows};
  });
  pi.on("session_shutdown", () => { generation++; panel.dispose(); });

  function initializeSession(cwd: string): void {
    config = null;
    configError = null;
    configPaths = { projectPath: null, globalPath: null };
    clonePromises = new Map();

    // A config error is non-fatal: we still register the command so the user
    // can see the error via /marketplace rather than a silent failure.
    try {
      const result = loadConfig(cwd);
      config = result.config;
      configPaths = { projectPath: result.projectPath, globalPath: result.globalPath };
    } catch (err: unknown) {
      configError = err instanceof Error ? err.message : String(err);
      return;
    }

    // Start clones only after the session context is available. Each remote
    // marketplace gets one shared Promise that resources_discover and the
    // session-start status/error reporting can await without re-running work.
    for (const entry of config.marketplaces) {
      if (isLocalSource(entry.source)) continue;
      clonePromises.set(entry.name, track(ensureCloned(entry, pi.exec)));
    }
  }

  // ── resources_discover: inject skill paths ───────────────────────────────

  pi.on("resources_discover", async (_event, _ctx) => {
    const sessionConfig = config;
    const sessionClonePromises = clonePromises;
    if (!sessionConfig || sessionConfig.marketplaces.length === 0) return { skillPaths: [] };

    // Wait for all in-flight clones before resolving paths.  allSettled so
    // that a single failed clone doesn't prevent other repos from loading.
    if (sessionClonePromises.size > 0) {
      await Promise.allSettled(sessionClonePromises.values());
    }

    const { skillPaths, warnings } = resolveAllPaths(sessionConfig);
    for (const w of warnings) {
      console.warn(`[claude-marketplace] ${w}`);
    }
    return { skillPaths };
  });

  // ── session_start: surface errors + trigger stale pulls ──────────────────

  pi.on("session_start", async (_event, ctx) => {
    generation++;
    initializeSession(ctx.cwd);
    panel.ready(ctx);

    const sessionConfig = config;
    const sessionConfigError = configError;
    const sessionClonePromises = clonePromises;

    if (sessionConfigError) {
      ctx.ui.notify(`claude-marketplace: config error — ${sessionConfigError}`, "error");
    }

    // ── Await any in-progress initial clones and surface errors ──────────
    if (sessionClonePromises.size > 0) {
      (async () => {
        ctx.ui.setStatus("claude-marketplace", "↓ cloning marketplaces…");
        const results = await Promise.allSettled(sessionClonePromises.values());
        ctx.ui.setStatus("claude-marketplace", "");

        for (const result of results) {
          if (result.status === "rejected") {
            const msg = result.reason instanceof Error
              ? result.reason.message
              : String(result.reason);
            ctx.ui.notify(`claude-marketplace: ${msg}`, "error");
          }
        }
      })();
    }

    // ── Background stale-pull check ──────────────────────────────────────
    if (!sessionConfig || sessionConfig.marketplaces.length === 0 || sessionConfig.updateIntervalHours === 0) return;

    const remoteEntries = sessionConfig.marketplaces.filter((e) => !isLocalSource(e.source));
    if (remoteEntries.length === 0) return;
    const updateIntervalHours = sessionConfig.updateIntervalHours;

    track((async () => {
      // Let the clone phase finish first so we don't race against a fresh checkout.
      if (sessionClonePromises.size > 0) {
        await Promise.allSettled(sessionClonePromises.values());
      }

      ctx.ui.setStatus("claude-marketplace", "↻ checking for marketplace updates…");

      const updated: string[] = [];
      const errors: string[] = [];

      for (const entry of remoteEntries) {
        try {
          const pulled = await pullIfStale(entry, updateIntervalHours, pi.exec);
          if (pulled) updated.push(entry.name);
        } catch (err: unknown) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }

      ctx.ui.setStatus("claude-marketplace", "");

      for (const e of errors) {
        ctx.ui.notify(`claude-marketplace: ${e}`, "error");
      }
      if (updated.length > 0) {
        ctx.ui.notify(
          `claude-marketplace: updated ${updated.join(", ")}. Run /reload to pick up new skills.`,
          "info",
        );
      }
    })());
  });

  // ── /marketplace command ──────────────────────────────────────────────────

  pi.registerCommand("marketplace", {
    description: "Open the marketplace manager (toggle plugins, pull updates)",
    handler: async (_args, ctx) => {
      if (configError) {
        ctx.ui.notify(`Config error: ${configError}`, "error");
        return;
      }
      if (!config || config.marketplaces.length === 0) {
        ctx.ui.notify(noConfigMessage(), "info");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify("The marketplace manager is only available in TUI mode.", "warning");
        return;
      }

      // ── Build the row model ────────────────────────────────────────────
      const rows = marketplaceRows(config);

      // ── Open the TUI ──────────────────────────────────────────────────
      const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

      const changed = await ctx.ui.custom<boolean>((tui, theme, _keybindings, done) => {
        let cursor = 0;
        let dirty = false;
        let spinnerFrame = 0;
        let spinnerTimer: ReturnType<typeof setInterval> | null = null;
        const errors: string[] = [];

        function startSpinner() {
          if (spinnerTimer !== null) return;
          spinnerTimer = setInterval(() => {
            spinnerFrame = (spinnerFrame + 1) % SPINNER.length;
            tui.requestRender();
          }, 80);
        }

        function stopSpinnerIfIdle() {
          if (rows.some((r) => r.kind === "marketplace" && r.updateStatus === "running")) return;
          if (spinnerTimer !== null) {
            clearInterval(spinnerTimer);
            spinnerTimer = null;
          }
        }

        return {
          invalidate() {},

          dispose() {
            if (spinnerTimer !== null) {
              clearInterval(spinnerTimer);
              spinnerTimer = null;
            }
          },

          render(width: number): string[] {
            const lines: string[] = [];

            // ── Hint ──────────────────────────────────────────────────
            const currentRow = rows[cursor];
            const hint = currentRow?.kind === "marketplace"
              ? "↑↓ navigate  ·  Shift+R: pull marketplace  ·  Esc: close"
              : "↑↓ navigate  ·  Space: toggle plugin  ·  Shift+R: pull marketplace  ·  Esc: close";
            lines.push(theme.fg("dim", hint));
            lines.push(theme.fg("borderMuted", "─".repeat(width)));

            // ── Errors ────────────────────────────────────────────────
            for (const err of errors) {
              // Word-wrap long errors to width
              const prefix = "  ✗ ";
              const maxLen = width - prefix.length;
              const chunks: string[] = [];
              for (let i = 0; i < err.length; i += maxLen) {
                chunks.push(err.slice(i, i + maxLen));
              }
              for (const chunk of chunks) {
                lines.push(theme.fg("error", prefix + chunk));
              }
            }

            // ── Rows ──────────────────────────────────────────────────
            for (let i = 0; i < rows.length; i++) {
              const row = rows[i];
              const selected = i === cursor;
              const cursorGlyph = selected ? theme.fg("accent", "›") : " ";

              if (row.kind === "marketplace") {
                // Status badge on the right
                let badge = "";
                if (row.updateStatus === "running") {
                  badge = " " + theme.fg("accent", SPINNER[spinnerFrame]);
                } else if (row.updateStatus === "ok") {
                  badge = " " + theme.fg("success", "✓");
                } else if (row.updateStatus === "fail") {
                  badge = " " + theme.fg("error", "✗");
                }

                const lu = lastUpdated(row.entry.name);
                const age = lu && !isLocalSource(row.entry.source)
                  ? theme.fg("dim", ` (${relativeTime(lu)})`)
                  : "";

                const label = selected
                  ? theme.fg("accent", row.entry.name)
                  : theme.bold(row.entry.name);

                // Compose: "› label (age)   badge"
                const rawLabel = row.entry.name;
                const rawAge = lu && !isLocalSource(row.entry.source) ? ` (${relativeTime(lu)})` : "";
                const badgeW = badge ? 2 : 0; // space + glyph
                const pad = Math.max(1, width - 2 - rawLabel.length - rawAge.length - badgeW);
                lines.push(`${cursorGlyph} ${label}${age}${" ".repeat(pad)}${badge}`);
              } else {
                // Plugin row
                const valueRaw = row.enabled ? "enabled" : "disabled";
                const valueStr = row.enabled
                  ? theme.fg("success", valueRaw)
                  : theme.fg("dim", valueRaw);

                const rawLabel = `    ${row.name}`;
                const label = selected
                  ? theme.fg("accent", rawLabel)
                  : theme.fg(row.enabled ? "text" : "dim", rawLabel);

                const pad = Math.max(1, width - 2 - rawLabel.length - valueRaw.length);
                lines.push(`${cursorGlyph} ${label}${" ".repeat(pad)}${valueStr}`);
              }
            }

            return lines;
          },

          handleInput(data: string) {
            // ── Navigation ──────────────────────────────────────────
            if (matchesKey(data, Key.up)) {
              cursor = Math.max(0, cursor - 1);
              tui.requestRender();
              return;
            }
            if (matchesKey(data, Key.down)) {
              cursor = Math.min(rows.length - 1, cursor + 1);
              tui.requestRender();
              return;
            }

            // ── Esc: close ──────────────────────────────────────────
            if (matchesKey(data, Key.escape)) {
              done(dirty);
              return;
            }

            // ── Space: toggle plugin ─────────────────────────────────
            if (matchesKey(data, Key.space)) {
              const row = rows[cursor];
              if (row?.kind !== "plugin") return;

              const next = !row.enabled;
              row.enabled = next;
              try {
                updateDisabledPlugins(
                  row.entry.name,
                  row.name,
                  next ? "enable" : "disable",
                  configPaths,
                );
                dirty = true;
              } catch (err: unknown) {
                // Revert the in-memory toggle on write failure
                row.enabled = !next;
                errors.push(err instanceof Error ? err.message : String(err));
              }
              tui.requestRender();
              return;
            }

            // ── Shift+R: pull the selected marketplace or plugin's marketplace ──
            if (matchesKey(data, Key.shift('r'))) {
              const selected = rows[cursor];
              const row = selected && rows.find((r): r is MarketplaceRow => r.kind === 'marketplace' && r.entry === selected.entry);
              if (!row || cacheWork.size) return;
              if (row.updateStatus === "running") return;
              if (isLocalSource(row.entry.source)) return;

              row.updateStatus = "running";
              startSpinner();
              tui.requestRender();

              pull(row.entry)
                .then(() => {
                  row.updateStatus = "ok";
                  stopSpinnerIfIdle();
                  tui.requestRender();
                })
                .catch((err: unknown) => {
                  row.updateStatus = "fail";
                  errors.push(err instanceof Error ? err.message : String(err));
                  stopSpinnerIfIdle();
                  tui.requestRender();
                });
              return;
            }
          },
        };
      });

      if (changed) {
        ctx.ui.notify(
          "Plugin visibility updated. Run /reload to apply changes.",
          "info",
        );
      }
    },
  });
}
