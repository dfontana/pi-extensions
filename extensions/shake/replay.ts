import { readFileSync, realpathSync } from "node:fs";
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
    if (!entry?.id || index.has(entry.id) || (entry.parentId !== null && !index.has(entry.parentId))) {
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

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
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
  const preset = values.worker ? workerDefaults : defaults;
  const policy = {
    ...preset,
    weight: Number(values.weight ?? preset.weight),
    horizon: Number(values.horizon ?? preset.horizon),
    pressureHorizon: Number(values["pressure-horizon"] ?? preset.pressureHorizon),
  };
  if (
    !positionals.length ||
    ![budget, policy.horizon, policy.pressureHorizon].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !(policy.weight >= 0 && policy.weight <= 1)
  ) {
    throw new Error(
      "Usage: node replay.ts --budget TOKENS [--worker] [--weight 0..1] [--leaf ID] [--json] FILE.jsonl ...",
    );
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
