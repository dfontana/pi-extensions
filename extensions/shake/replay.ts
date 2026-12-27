import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import * as pi from "@earendil-works/pi-coding-agent";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { defaults, workerDefaults, planShake, snapshot, type Row, type Strategy } from "./policy.ts";

export function branch(file: string, leaf?: string) {
  const index = new Map<string, SessionEntry>();
  let last: string | undefined;
  for (const [i, line] of file.split("\n").entries()) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON at line ${i + 1}`);
    }
    if (entry?.type === "session") continue;
    if (
      !entry?.id ||
      typeof entry.id !== "string" ||
      (entry.type === "message" && !entry.message?.role) ||
      index.has(entry.id) ||
      (entry.parentId !== null && !index.has(entry.parentId))
    ) {
      throw new Error(`Expected Pi session tree with unique IDs and earlier parents at line ${i + 1}`);
    }
    index.set(entry.id, entry);
    last = entry.id;
  }
  const path: SessionEntry[] = [];
  for (let id = leaf ?? last; id;) {
    const entry = index.get(id);
    if (!entry) throw new Error("Unknown leaf");
    path.push(entry);
    id = entry.parentId ?? undefined;
  }
  if (!path.length) throw new Error("Empty session");
  return path.reverse();
}

function simulation(strategy: Strategy, budget: number, policy: typeof defaults) {
  const archived = new Map<string, number>();
  let lastShake = -Infinity;
  let prior: Row[] = [],
    priorModel = "";
  const report = {
    strategy,
    requests: 0,
    shakes: 0,
    saved: 0,
    peak: 0,
    firstOver: 0,
    cached: 0,
    fresh: 0,
    weighted: 0,
  };

  function view(rows: Row[]) {
    if (!archived.size) return rows;
    return rows.map((row) => {
      const size = archived.get(row.id);
      return size === undefined ? row : { ...row, size, archive: undefined };
    });
  }
  return {
    report,
    request(rows: Row[], model: string) {
      const current = view(rows).filter((r) => r.size > 0);
      let shared = 0;
      if (priorModel === model) {
        for (let i = 0; i < current.length; i++) {
          if (current[i].id !== prior[i]?.id || current[i].size !== prior[i].size) break;
          shared += current[i].size;
        }
      }
      const total = current.reduce((n, r) => n + r.size, 0);
      report.requests++;
      report.cached += shared;
      report.fresh += total - shared;
      report.weighted = Math.round(report.fresh + policy.weight * report.cached);
      report.peak = Math.max(report.peak, total);
      if (total >= budget && !report.firstOver) report.firstOver = report.requests;
      prior = current;
      priorModel = model;
    },
    edited(id: string) {
      archived.delete(id);
      // Even a same-length historical replacement may change the suffix.
      const i = prior.findIndex((r) => r.id === id);
      if (i >= 0) prior = prior.slice(0, i);
    },
    turn(rows: Row[]) {
      if (strategy === "none") return;
      const current = view(rows);
      const plan = planShake(current, budget, policy, strategy);
      if (!plan || (!plan.emergency && report.requests - lastShake < policy.cooldown)) return;
      lastShake = report.requests;
      report.shakes++;
      const sizes = new Map(current.map((r) => [r.id, r.size]));
      for (const { id, text } of plan.edits) {
        const size = Math.ceil(text.length / 4);
        archived.set(id, size);
        report.saved += sizes.get(id)! - size;
      }
    },
  };
}

export function replay(path: SessionEntry[], budget: number, policy = defaults) {
  const strategies: Strategy[] = ["none", "fixed", "percentage", "economic", "adaptive"];
  const sims = strategies.map((s) => simulation(s, budget, policy));
  const history: SessionEntry[] = [];
  const pending = new Set<string>();
  let rows: Row[] = [];
  let start = 0;
  // Project one new turn at a time. Only structural edits require rebuilding history.
  function flush() {
    if (start === history.length) return;
    const tail = history.slice(start);
    rows.push(
      ...snapshot(
        tail.map((sourceEntry) => ({
          sourceEntry,
          messages: pi.sessionEntryToContextMessages(sourceEntry),
        })),
        pi.estimateTokens,
      ),
    );
    start = history.length;
  }
  for (const entry of path) {
    const m = entry.type === "message" ? entry.message : undefined;
    if (m?.role === "assistant") {
      flush();
      for (const sim of sims) sim.request(rows, `${m.provider}/${m.model}`);
      pending.clear();
      for (const b of m.content) if (b.type === "toolCall") pending.add(b.id);
    }
    history.push(entry);
    if (entry.type === "context_edit" || entry.type === "compaction") {
      if (entry.type === "context_edit") for (const sim of sims) sim.edited(entry.targetId);
      rows = snapshot(pi.buildSessionProjection(history).entries, pi.estimateTokens);
      start = history.length;
      pending.clear();
      continue;
    }
    const complete =
      m?.role === "assistant"
        ? m.stopReason !== "error" && m.stopReason !== "aborted"
        : m?.role === "toolResult" && pending.delete(m.toolCallId);
    if (complete && pending.size === 0) {
      flush();
      for (const sim of sims) sim.turn(rows);
    }
  }
  return sims.map((s) => s.report);
}

type Role = "director" | "worker";
type Policy = typeof defaults;

function recordedRole(path: SessionEntry[], registered?: Role) {
  const roles = new Set<Role>();
  if (registered) roles.add(registered);
  for (const entry of path) {
    const message =
      entry.type === "message" ? entry.message : entry.type === "compaction" ? entry.systemMessage : undefined;
    if (message?.role !== "system") continue;
    if (message.sections?.demi_director) roles.add("director");
    if (message.sections?.demi_worker) roles.add("worker");
  }
  return roles.size > 1 ? "conflict" : roles.values().next().value;
}

// A removed agent can still have transcripts. Enumerate files independently
// and use only the registry's id and JSON-encoded role columns.
async function registryRoles(file: string) {
  const roles = new Map<string, Role>();
  if (!existsSync(file)) return { roles, status: "missing" };
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      for (const { id, role } of db.prepare("SELECT id, role FROM agents").all()) {
        if (typeof id !== "string") continue;
        if (role === '"director"' || role === "director") roles.set(id, "director");
        if (role === '"worker"' || role === "worker") roles.set(id, "worker");
      }
    } finally {
      db.close();
    }
    return { roles, status: "read" };
  } catch {
    return { roles, status: "unavailable" };
  }
}

function group(policy: Policy, budget: number) {
  const totals = replay([], budget, policy).map(({ strategy }) => ({
    strategy,
    requests: 0,
    shakenSessions: 0,
    shakes: 0,
    saved: 0,
    peak: 0,
    overBudget: 0,
    cached: 0,
    fresh: 0,
    weighted: 0,
    cheaper: 0,
    costlier: 0,
    savingsPct: 0,
  }));
  let sessions = 0;
  return {
    add(path: SessionEntry[]) {
      const reports = replay(path, budget, policy);
      const baseline = reports[0].weighted;
      sessions++;
      for (const [i, r] of reports.entries()) {
        const t = totals[i];
        t.requests += r.requests;
        t.shakenSessions += Number(r.shakes > 0);
        t.shakes += r.shakes;
        t.saved += r.saved;
        t.peak = Math.max(t.peak, r.peak);
        t.overBudget += Number(r.firstOver > 0);
        t.cached += r.cached;
        t.fresh += r.fresh;
        t.weighted += r.weighted;
        t.cheaper += Number(r.weighted < baseline);
        t.costlier += Number(r.weighted > baseline);
      }
    },
    finish() {
      const baseline = totals[0].weighted;
      for (const t of totals) {
        if (baseline) t.savingsPct = Number(((100 * (baseline - t.weighted)) / baseline).toFixed(2));
      }
      return { sessions, policy, reports: totals };
    },
  };
}

export async function replayAll(
  root: string,
  registry: string,
  budget: number,
  director = defaults,
  worker = workerDefaults,
) {
  const { roles, status } = await registryRoles(registry);
  const groups = { director: group(director, budget), worker: group(worker, budget) };
  const skipped: { file: string; reason: string }[] = [];
  const unreadableDirs: string[] = [];
  let discovered = 0;
  function visit(dir: string) {
    let files;
    try {
      files = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (dir === root) throw error;
      unreadableDirs.push(relative(root, dir));
      return;
    }
    for (const item of files) {
      const name = join(dir, item.name);
      if (item.isDirectory()) {
        visit(name);
        continue;
      }
      if (!item.isFile() || !item.name.endsWith(".jsonl")) continue;
      discovered++;
      const file = relative(root, name);
      let path;
      try {
        path = branch(readFileSync(name, "utf8"));
      } catch (error) {
        skipped.push({
          file,
          reason: error instanceof Error && error.message === "Empty session" ? "empty" : "invalid or unreadable",
        });
        continue;
      }
      const role = recordedRole(path, dir === root ? undefined : roles.get(basename(dir)));
      if (!role || role === "conflict") {
        skipped.push({ file, reason: role ?? "unknown role" });
        continue;
      }
      if (!path.some((e) => e.type === "message" && e.message.role === "assistant")) {
        skipped.push({ file, reason: "no requests" });
        continue;
      }
      try {
        groups[role].add(path);
      } catch {
        skipped.push({ file, reason: "replay failed" });
      }
    }
  }
  visit(root);
  return {
    budget,
    discovered,
    registry: status,
    unreadableDirs,
    skipped,
    director: groups.director.finish(),
    worker: groups.worker.finish(),
  };
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "sessions-dir": { type: "string" },
      registry: { type: "string" },
      worker: { type: "boolean" },
      budget: { type: "string" },
      weight: { type: "string" },
      horizon: { type: "string" },
      "pressure-horizon": { type: "string" },
      leaf: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const budget = Number(values.budget);
  const configure = (preset: Policy) => ({
    ...preset,
    weight: Number(values.weight ?? preset.weight),
    horizon: Number(values.horizon ?? preset.horizon),
    pressureHorizon: Number(values["pressure-horizon"] ?? preset.pressureHorizon),
  });
  const policy = configure(values.worker ? workerDefaults : defaults);
  if (
    (!positionals.length && (values.worker || values.leaf !== undefined)) ||
    (positionals.length && (values["sessions-dir"] || values.registry)) ||
    ![budget, policy.horizon, policy.pressureHorizon].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !(policy.weight >= 0 && policy.weight <= 1)
  ) {
    throw new Error(
      "Usage: node --import tsx extensions/shake/replay.ts --budget TOKENS [--weight 0..1] [--json] [--sessions-dir DIR --registry DB | [--worker] [--leaf ID] FILE.jsonl ...]",
    );
  }
  if (!positionals.length) {
    const root =
      values["sessions-dir"] ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "demi/pi-sessions");
    const registry =
      values.registry ?? join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "demi/demi.db");
    const result = await replayAll(root, registry, budget, policy, configure(workerDefaults));
    if (values.json) console.log(JSON.stringify(result));
    else {
      console.log({
        root,
        budget,
        registry: result.registry,
        discovered: result.discovered,
        skipped: result.skipped.length,
      });
      for (const role of ["director", "worker"] as const) {
        const { sessions, policy, reports } = result[role];
        console.log(role, {
          sessions,
          weight: policy.weight,
          horizon: policy.horizon,
          pressureHorizon: policy.pressureHorizon,
        });
        console.table(reports);
      }
      for (const dir of result.unreadableDirs) console.error("Unreadable directory", dir);
      for (const { file, reason } of result.skipped) console.error("Skipped", file, reason);
    }
    if (!result.director.sessions && !result.worker.sessions) process.exitCode = 1;
  }
  for (const file of positionals) {
    const path = branch(readFileSync(file, "utf8"), values.leaf);
    const reports = replay(path, budget, policy);
    if (values.json) console.log(JSON.stringify({ file, budget, policy, reports }));
    else {
      console.log(file, {
        budget,
        weight: policy.weight,
        horizon: policy.horizon,
        pressureHorizon: policy.pressureHorizon,
      });
      console.table(reports);
    }
  }
}
