/**
 * Config + persistent state for the mcp extension.
 *
 * Servers are read (never written) from standard `.mcp.json` files, merged in
 * precedence order (project wins over global). Read/parse failures of config
 * files are reported by loadServers (surfaced as session warnings), never
 * silently discarded. We honor the standard
 * `mcpServers.{name}.{command,args,env}` shape and add a small, clearly-marked
 * set of non-standard fields for HTTP/OAuth (`url`, `headers`, `auth`, `oauth`,
 * `bearerToken*`). The extension's own mutable state (OAuth creds, metadata
 * cache) lives under `~/.pi/agent/mcp/` and is read/written there.
 */

import { createHash } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type AuthMode = "none" | "bearer" | "oauth";

export interface ServerDef {
  name: string;
  // stdio
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  // http
  url?: string;
  headers?: Record<string, string>;
  // auth (non-standard; resolved here, never written back to .mcp.json)
  auth: AuthMode;
  bearerToken?: string;
  oauth?: {
    redirectUri?: string;
    grantType?: "authorization_code" | "client_credentials";
    scope?: string;
    clientId?: string;
    clientSecret?: string;
  };
}

const HOME = homedir();
// Honors the PI_CODING_AGENT_DIR override (same resolution as pi itself).
export const STATE_DIR = join(getAgentDir(), "mcp");
/** Global server config file inside the agent dir (~/.pi/agent/mcp.json). */
export const GLOBAL_CONFIG_FILE = "mcp.json";
let stateWriteSequence = 0;

// ---- env / path interpolation ----------------------------------------------

/**
 * Expand `${VAR}` and `$env:VAR` against process.env (unknown → ""). Bare `$VAR`
 * is intentionally not expanded so literal `$` in tokens/passwords is preserved.
 */
function expand(value: string): string {
  return value
    .replace(/\$env:([A-Za-z_]\w*)/g, (_, n) => process.env[n] ?? "")
    .replace(/\$\{([A-Za-z_]\w*)\}/g, (_, n) => process.env[n] ?? "");
}

function expandMap(m: unknown): Record<string, string> | undefined {
  if (!m || typeof m !== "object") return undefined;
  return Object.fromEntries(Object.entries(m as Record<string, unknown>).map(([k, v]) => [k, expand(String(v))]));
}

function expandPath(p: string): string {
  return expand(p.startsWith("~") ? HOME + p.slice(1) : p);
}

// ---- config loading (read-only) --------------------------------------------

/** Read JSON from disk. A missing file is `{ ok: true, value: undefined }`;
 *  any read or parse failure of an existing file is `{ ok: false, error }`. */
function readJson(
  path: string,
): { ok: true; value: Record<string, unknown> | undefined } | { ok: false; error: string } {
  try {
    if (!existsSync(path)) return { ok: true, value: undefined };
    return { ok: true, value: JSON.parse(readFileSync(path, "utf8")) };
  } catch (e) {
    return { ok: false, error: `failed to read ${path}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

function normalize(name: string, raw: Record<string, unknown>): ServerDef {
  const def: ServerDef = { name, auth: "none" };
  if (typeof raw.command === "string") def.command = raw.command;
  if (Array.isArray(raw.args)) def.args = raw.args.map(String);
  def.env = expandMap(raw.env);
  if (typeof raw.cwd === "string") def.cwd = expandPath(raw.cwd);
  if (typeof raw.url === "string") def.url = raw.url;
  def.headers = expandMap(raw.headers);
  if (typeof raw.bearerToken === "string") def.bearerToken = expand(raw.bearerToken);
  if (typeof raw.bearerTokenEnv === "string") def.bearerToken = process.env[raw.bearerTokenEnv] ?? "";
  if (raw.oauth && typeof raw.oauth === "object") def.oauth = { ...(raw.oauth as object) };

  // Resolve auth mode: explicit wins, else infer (bearer token → bearer,
  // bare http url → oauth so a 401 can trigger the flow, otherwise none).
  const explicit = raw.auth;
  def.auth =
    explicit === "bearer" || explicit === "oauth" || explicit === "none"
      ? explicit
      : def.bearerToken
        ? "bearer"
        : def.url
          ? "oauth"
          : "none";
  return def;
}

export interface LoadServersResult {
  servers: Map<string, ServerDef>;
  /** Read/parse failures for config files that exist (surfaced as warnings). */
  errors: string[];
}

/** Merge `~/.pi/agent/mcp.json` (global) then `./.mcp.json` (project overrides global).
 *  A corrupt file never hides the other layer's servers; its error is reported instead. */
export function loadServers(cwd: string): LoadServersResult {
  const merged = new Map<string, ServerDef>();
  const errors: string[] = [];
  for (const path of [join(getAgentDir(), GLOBAL_CONFIG_FILE), resolve(cwd, ".mcp.json")]) {
    const res = readJson(path);
    if (!res.ok) {
      errors.push(res.error);
      continue;
    }
    const servers = res.value?.mcpServers;
    if (!servers || typeof servers !== "object") continue;
    for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        errors.push(`invalid server entry "${name}" in ${path}: expected an object`);
        continue;
      }
      merged.set(name, normalize(name, raw as Record<string, unknown>));
    }
  }
  return { servers: merged, errors };
}

// Match the native panel's row limit. With these bounded labels even 100
// all-enabled OAuth rows fit its 63 KiB wire budget (including JSON escapes).
export const PROJECT_SERVER_LIMIT = 100;
export function validProjectName(name: unknown): name is string {
  return typeof name === "string" && /^[ -~]{1,96}$/.test(name) && name.trim() === name;
}

export interface ProjectSources {
  globalSha256: string | null;
  repository: string | null;
  repositorySha256: string | null;
  servers: Array<{ name: string; source: "global" | "repository" }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Read, verify and parse the same bounded bytes. null pins absence; undefined
// means a recorded selection is being rechecked by material identity instead.
function projectEntries(path: string, sha256: string | null | undefined): Record<string, unknown> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (sha256 == null && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (sha256 === null || !stat.isFile() || stat.size > 1024 * 1024) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes) !== stat.size) throw Error();
    const content = bytes.subarray(0, stat.size);
    if (sha256 && createHash("sha256").update(content).digest("hex") !== sha256) throw Error();
    const root: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content));
    if (!isRecord(root)) throw Error();
    if (root.mcpServers === undefined) return {};
    if (!isRecord(root.mcpServers)) throw Error();
    return root.mcpServers;
  } finally {
    closeSync(fd);
  }
}

/** Private planning sessions never search cwd or import an entire repository. */
export function loadProjectServers(sources: ProjectSources, pinFiles: boolean): LoadServersResult {
  try {
    const globals = projectEntries(join(getAgentDir(), GLOBAL_CONFIG_FILE), pinFiles ? sources.globalSha256 : undefined);
    const { repository, repositorySha256 } = sources;
    if (repository && realpathSync(repository) !== repository) throw Error();
    const project = repository ? projectEntries(join(repository, ".mcp.json"), pinFiles ? repositorySha256 : undefined) : {};
    const servers = new Map<string, ServerDef>();
    // Even a malformed or unselected project entry shadows a same-name global.
    // Unrelated invalid definitions must not prevent a different valid choice.
    for (const [name, raw] of Object.entries(globals)) {
      if (Object.hasOwn(project, name) || !validProjectName(name) || !isRecord(raw)) continue;
      try {
        const def = normalize(name, raw);
        if (transportKind(def) !== "invalid") servers.set(name, def);
      } catch { /* invalid; rejected below if selected */ }
    }
    for (const { name, source } of sources.servers) {
      if (source === "repository") {
        const raw = project[name];
        if (!Object.hasOwn(project, name) || !isRecord(raw)) throw Error();
        servers.set(name, normalize(name, raw));
      }
      const def = servers.get(name);
      if (!def || transportKind(def) === "invalid") throw Error();
    }
    if (servers.size > PROJECT_SERVER_LIMIT) {
      return { servers: new Map(), errors: [
        `Project MCP exceeds the native panel limit of ${PROJECT_SERVER_LIMIT} servers. Reduce the configured servers and reopen from Demi.`,
      ] };
    }
    return { servers, errors: [] };
  } catch {
    // Neither JSON errors nor transport details belong on the launch wire.
    return { servers: new Map(), errors: ["Project MCP sources changed or invalid. Restore the original files and reopen from Demi."] };
  }
}

export function transportKind(def: ServerDef): "stdio" | "http" | "invalid" {
  return def.command ? "stdio" : def.url ? "http" : "invalid";
}

/** Stable identity over the fields that define a server's tool surface. */
export function identity(def: ServerDef): string {
  const id = JSON.stringify([def.command, def.args, def.env, def.cwd, def.url, def.headers, def.auth]);
  return createHash("sha256").update(id).digest("hex").slice(0, 16);
}

// ---- mutable state under ~/.pi/agent/mcp/ ----------------------------------

export function readState<T>(file: string, fallback: T): T {
  const res = readJson(join(STATE_DIR, file));
  return ((res.ok ? res.value : undefined) as T) ?? fallback;
}

export function writeState(file: string, data: unknown): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const path = join(STATE_DIR, file);
  const temporary = join(STATE_DIR, `.${file}.${process.pid}.${Date.now()}.${stateWriteSequence++}.tmp`);
  writeFileSync(temporary, JSON.stringify(data, null, 2));
  renameSync(temporary, path);
}
