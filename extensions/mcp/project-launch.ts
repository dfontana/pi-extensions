/** Demi's private planning-lead handoff. Not a CLI flag or a child snapshot. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  identity, loadProjectServers, PROJECT_SERVER_LIMIT, validProjectName,
  type LoadServersResult, type ProjectSources, type ServerDef,
} from "./config.ts";
import { MCP_ENABLED_SNAPSHOT_ENV, parseEnabledSnapshot } from "./handoff.ts";
import type { McpEnabledSnapshot } from "./manager.ts";

// Legacy clients restore mcp-enabled by name. Never let one reinterpret a
// repository selection as a same-name global after a downgrade or direct open.
export const PROJECT_ENABLED_ENTRY = "mcp-project-enabled-v1";
const ENV = "DEMI_PROJECT_MCP";
const STATUS = "demi.projectMcp.v1";
const BINDING = Symbol.for("pi-extensions.mcp.project-launch.v1");

interface Launch extends ProjectSources {
  version: 1;
  agentId: string;
  sessionFile: string;
  seed: string;
}

interface Binding {
  file?: string;
  sessionId: string;
  scope?: { cwd: string; sourcePath: string; agentDir: string; launch: Launch };
}

type Definitions = Map<string, ServerDef>;
export interface ProjectLaunch {
  /** Present only for the first snapshot, including an explicitly empty set. */
  initialNames?: string[];
  load(): LoadServersResult;
  record(snapshot: McpEnabledSnapshot, servers: Definitions, initial: boolean): McpEnabledSnapshot;
  matches(record: unknown, servers: Definitions): boolean;
  changeBlockReason(): string | undefined;
  confirm(): void;
}

export const PROJECT_ERROR = "Project MCP unavailable. Check the selected server definitions and reopen from Demi, or choose servers in a new project.";

function check(ok: unknown): asserts ok { if (!ok) throw Error("Invalid MCP project launch"); }
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const hash = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

function parse(raw: string): Launch {
  check(Buffer.byteLength(raw) <= 32 * 1024);
  const value = JSON.parse(raw) as Launch;
  check(value?.version === 1 && Object.keys(value).length === 8);
  check(typeof value.agentId === "string" && value.agentId && typeof value.seed === "string" && value.seed);
  check(typeof value.sessionFile === "string" && isAbsolute(value.sessionFile));
  check(value.globalSha256 === null || hash(value.globalSha256));
  check(Array.isArray(value.servers) && value.servers.length <= PROJECT_SERVER_LIMIT);
  const seen = new Set<string>();
  for (const server of value.servers) {
    check(server && Object.keys(server).length === 2 && (server.source === "global" || server.source === "repository"));
    const name = server.name;
    check(validProjectName(name) && !seen.has(name));
    seen.add(name);
  }
  if (value.servers.some(s => s.source === "repository")) {
    check(typeof value.repository === "string" && isAbsolute(value.repository) && hash(value.repositorySha256));
  } else {
    check(value.repository === null && value.repositorySha256 === null);
  }
  return value;
}

/**
 * Pi replaces the extension module on /reload. Keep authority in this process,
 * bound to the exact session and extension, never in branch data or child env.
 * On another process (resume/attach), Demi must supply the scope again.
 */
export function consumeProjectLaunch(pi: ExtensionAPI, ctx: ExtensionContext, entryUrl: string): ProjectLaunch | undefined {
  const raw = process.env[ENV];
  delete process.env[ENV];
  const file = ctx.sessionManager.getSessionFile?.(), sessionId = ctx.sessionManager.getSessionId?.();
  const root = globalThis as { [BINDING]?: Binding };
  const prior = root[BINDING];
  const previous = prior?.file === file && prior?.sessionId === sessionId ? prior : undefined;
  // Install a deny-only binding *before* decoding. A rejected handoff has
  // already been consumed; /reload must not reinterpret it as an ordinary
  // session and start reading the private working directory's config.
  if (raw) root[BINDING] = { file, sessionId };
  // Look at *all* entries for the seed, but restore membership only from the
  // active branch. Going back before the seed must not replay the selection.
  const entries = ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch();
  const marker = entries.find(e => e.type === "custom" && e.customType === PROJECT_ENABLED_ENTRY);
  if (!raw && !previous && !marker) return undefined;

  const launch = raw ? parse(raw) : previous?.scope?.launch;
  check(launch && sessionId && file === launch.sessionFile && process.env.DEMI_AGENT_ID === launch.agentId);
  check(pi.getFlag("mcp") === undefined && !process.env[MCP_ENABLED_SNAPSHOT_ENV]);
  const sourcePath = fileURLToPath(entryUrl);
  const commands = pi.getCommands().filter(c => c.name === "mcp");
  check(commands.length === 1 && commands[0].source === "extension" && commands[0].sourceInfo.path === sourcePath);
  const agentDir = getAgentDir();
  if (previous?.scope) {
    check(previous.scope.cwd === ctx.cwd && previous.scope.sourcePath === sourcePath && previous.scope.agentDir === agentDir);
  }
  check(ctx.mode === "rpc" || ctx.mode === "tui");
  const writer = process.env.DEMI_PANEL_LAUNCH;
  const number = Number(writer);
  if (ctx.mode === "rpc") check(writer && /^[1-9]\d*$/.test(writer) && number <= 0xffffffff);
  else check(!writer);

  // Bind the one-shot record to the seed and original sources without writing
  // paths, raw configuration, or the wire envelope into the session.
  const stamp = sha256(JSON.stringify([launch.agentId, launch.seed, file, sessionId, agentDir,
    launch.globalSha256, launch.repository, launch.repositorySha256,
    launch.servers.map(s => [s.name, s.source]).sort()]));
  let original = marker?.type === "custom" ? marker.data : undefined;
  const names = launch.servers.map(s => s.name);
  if (marker) {
    check(original && (original as { projectSeed: unknown }).projectSeed === stamp);
    const snapshot = parseEnabledSnapshot(original);
    check(snapshot && names.length === snapshot.servers.length && names.every(name => snapshot.servers.some(s => s.name === name)));
  }

  // The worker/cache identity deliberately omits some auth fields. Bind the
  // private branch record to the entire normalized definition as well. stamp
  // binds the approved sources; everything else in this scope must be global.
  const material = (snapshot: McpEnabledSnapshot, servers: Definitions) =>
    sha256(JSON.stringify([stamp, snapshot.servers.map(({ name }) => [name, servers.get(name)])]));
  function matches(record: unknown, servers: Definitions) {
    const snapshot = parseEnabledSnapshot(record);
    return !!snapshot && snapshot.servers.every(s => {
      const def = servers.get(s.name);
      return def && identity(def) === s.identity;
    }) && (record as { projectIdentity: unknown }).projectIdentity === material(snapshot, servers);
  }

  root[BINDING] = { file, sessionId, scope: { cwd: ctx.cwd, sourcePath, agentDir, launch } };
  return {
    initialNames: original ? undefined : names,
    load() {
      const result = loadProjectServers(launch, !original);
      if (!result.errors.length && original && !matches(original, result.servers)) {
        return { servers: new Map(), errors: [PROJECT_ERROR] };
      }
      return result;
    },
    record(snapshot, servers, initial) {
      const record = { ...snapshot, projectIdentity: material(snapshot, servers), ...(initial && { projectSeed: stamp }) };
      if (initial) original = record;
      return record;
    },
    matches,
    // Pi keeps setup entries in memory until a conversation creates the file.
    // Never report a live edit as saved if parking could silently discard it.
    changeBlockReason() {
      return existsSync(file) ? undefined : "Send a first message to save MCP changes.";
    },
    confirm() {
      if (raw && ctx.mode === "rpc") ctx.ui.setStatus(STATUS, JSON.stringify({ launch: number, digest: sha256(raw) }));
    },
  };
}
