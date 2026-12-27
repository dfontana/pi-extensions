import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defaults, workerDefaults, marker, planShake, recall, snapshot } from "./policy.ts";
import { branch, replay, replayAll } from "./replay.ts";

import * as pi from "@earendil-works/pi-coding-agent";
import shake from "./index.ts";
import type { Row } from "./policy.ts";

describe("shake", () => {
  for (const [role, flag, scope, expected] of [
    ["", "", "", false],
    ["", "demi-shake", "all", false],
    ["worker", "demi-shake", "", false],
    ["worker", "demi-shake-workers", "", true],
    ["director", "demi-shake-workers", "", false],
    ["director", "", "", false],
    ["director", "demi-shake", "", true],
    ["director", "", "director", true],
    ["worker", "", "director", false],
    ["worker", "", "all", true],
  ] as const) {
    test(`role ${role || "standalone"}, flag ${flag || "none"}, scope ${scope || "none"}`, () => {
      const old = process.env.DEMI_ROLE;
      const oldScope = process.env.DEMI_SHAKE;
      const tools: string[] = [];
      let start: (() => void) | undefined;
      let turn: ((event: unknown, ctx: unknown) => { entries: pi.ContextEditEntryDraft[] } | undefined) | undefined;
      try {
        process.env.DEMI_ROLE = role;
        process.env.DEMI_SHAKE = scope;
        shake({
          registerFlag(name: string, options: { default: boolean }) {
            assert.ok(["demi-shake", "demi-shake-workers"].includes(name));
            assert.equal(options.default, false);
          },
          getFlag: (name: string) => name === flag,
          registerTool(tool: { name: string }) {
            tools.push(tool.name);
          },
          getActiveTools: () => tools,
          getSettings: () => ({}),
          on(name: string, fn: unknown) {
            if (name === "session_start") start = fn as typeof start;
            if (name === "turn_end") turn = fn as typeof turn;
          },
        } as unknown as pi.ExtensionAPI);
        start?.();
        start?.();
        assert.deepEqual(tools, expected ? ["recall"] : []);
        assert.equal(Boolean(turn), expected);
        if (!turn) return;
        const { sm } = fixture();
        const event = {
          outcome: "completed",
          entries: [],
          context: { contextEntries: sm.buildSessionProjection().entries },
        };
        const ctx = { model: { contextWindow: 90000 } };
        assert.equal(turn({ ...event, outcome: "aborted" }, ctx), undefined);
        assert.equal(turn(event, ctx)?.entries[0].type, "context_edit");
        tools.length = 0;
        assert.equal(turn(event, ctx), undefined);
      } finally {
        if (oldScope === undefined) delete process.env.DEMI_SHAKE;
        else process.env.DEMI_SHAKE = oldScope;
        if (old === undefined) delete process.env.DEMI_ROLE;
        else process.env.DEMI_ROLE = old;
      }
    });
  }

  const row = (id: string, size: number, options: Partial<Row> = {}) => ({
    id,
    size,
    assistant: false,
    toolTurn: false,
    shake: false,
    ...options,
  });
  const turn = { assistant: true, toolTurn: true };
  const history = [
    row("system", 15_000),
    row("B", 9_000, { archive: "B" }),
    row("owner", 55_000),
    row("D", 42_000, { archive: "D" }),
    row("recent1", 12_000, turn),
    row("recent2", 12_000, turn),
  ];

  test("adaptive prefers a cheaper suffix and relaxes constraints at high pressure", () => {
    assert.equal(planShake(history, 300_000), undefined);
    const plan = planShake(history, 210_000);
    assert.ok(plan);
    assert.deepEqual(
      plan.edits.map((e) => e.id),
      ["D"],
    );
    assert.equal(planShake(history, 210_000, workerDefaults), undefined);
    assert.equal(planShake(history, 210_000, { ...defaults, weight: 0 }), undefined);
    assert.equal(planShake(history, 150_000)?.edits.length, 2);
    assert.equal(planShake([...history, row("edit", 0, { shake: true })], 210_000), undefined);
  });

  test("protects two complete tool turns and the whole recent window even during emergencies", () => {
    assert.equal(planShake(history.slice(0, -1), 50_000), undefined);
    assert.equal(planShake(history, 50_000, { ...defaults, protectedTokens: 150_000 }), undefined);
  });

  function fixture(names = ["bash", "read", "agents", "result"]) {
    const sm = pi.SessionManager.inMemory();
    const ids = [];
    for (const [i, name] of names.entries()) {
      sm.appendMessage({
        role: "assistant",
        provider: "mock",
        api: "openai-responses",
        usage: {
          input: 0,
          output: 0,
          totalTokens: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        model: "test",
        stopReason: "toolUse",
        timestamp: i,
        content: [{ type: "toolCall", name, id: String(i), arguments: {} }],
      });
      ids.push(
        sm.appendMessage({
          role: "toolResult",
          toolName: name,
          toolCallId: String(i),
          timestamp: i,
          isError: false,
          content: [{ type: "text", text: "x".repeat(80_000) }],
        }),
      );
    }
    return { sm, ids };
  }

  test("Pi projection keeps originals, recall is paged and scoped to the latest edit on this branch", () => {
    const { sm, ids } = fixture();
    const rows = snapshot(sm.buildSessionProjection().entries, pi.estimateTokens);
    const [edit] = planShake(rows, 70_000)!.edits;
    assert.throws(() => recall(sm.getBranch(), edit.id));
    sm.appendContextEdit(edit.id, { content: edit.text });
    const restored = pi.buildSessionProjection(sm.getBranch());
    const visible = restored.entries.find((e) => e.sourceEntry.id === edit.id)?.messages[0];
    const source = sm.getEntry(edit.id);
    assert.ok(source?.type === "message" && source.message.role === "toolResult");
    assert.ok(visible?.role === "toolResult" && visible.content[0].type === "text");
    assert.equal(visible.content[0].text, edit.text);
    assert.equal(visible.toolCallId, source.message.toolCallId);
    assert.ok(source.message.content[0].type === "text");
    assert.equal(source.message.content[0].text.length, 80_000);
    assert.equal(snapshot(restored.entries, pi.estimateTokens).find((r) => r.id === edit.id)?.archive, undefined);
    assert.equal(recall(sm.getBranch(), edit.id, 12, 5).details.next, 17);
    assert.equal(recall(sm.getBranch(), edit.id, 79_999).details.next, undefined);
    assert.throws(() => recall(sm.getBranch(), edit.id, -1));
    assert.throws(() => recall(sm.getBranch(), edit.id, 1, 8_001));
    assert.throws(() => recall(sm.getBranch(), ids[3]));
    assert.throws(() => recall(sm.getBranch(edit.id), edit.id));
    sm.appendContextEdit(edit.id, null);
    assert.throws(() => recall(sm.getBranch(), edit.id));
  });

  test("never archives reports, recall, skill reads, errors, mixed content or existing edits", () => {
    const { sm, ids } = fixture(["result", "recall", "read", "bash", "bash", "bash"]);
    const entries = structuredClone(sm.getBranch());
    const call = entries[4],
      failed = entries[7],
      mixed = entries[9];
    assert.ok(
      call.type === "message" && call.message.role === "assistant" && call.message.content[0].type === "toolCall",
    );
    call.message.content[0].arguments.path = "/skills/foo/SKILL.md";
    assert.ok(failed.type === "message" && failed.message.role === "toolResult");
    failed.message.isError = true;
    assert.ok(mixed.type === "message" && mixed.message.role === "toolResult");
    mixed.message.content.push({ type: "image", data: "AA==", mimeType: "image/png" });
    entries.push({
      id: "other",
      timestamp: new Date().toISOString(),
      parentId: ids[5],
      type: "context_edit",
      targetId: ids[5],
      replacement: { content: "other" },
    });
    assert.ok(snapshot(pi.buildSessionProjection(entries).entries, pi.estimateTokens).every((r) => !r.archive));
  });

  test("replay measures the next request, follows parents, and honors historical compactions", () => {
    const { sm, ids } = fixture();
    const original = sm.getBranch();
    const reports = replay(original, 60_000);
    const adaptive = reports.at(-1)!;
    assert.equal(adaptive.requests, 4);
    assert.equal(adaptive.shakes, 2);
    assert.equal(adaptive.peak, reports[0].peak - 20_000 + Math.ceil(marker(ids[0], "bash", 20000).length / 4));
    assert.ok(adaptive.cached > 0 && adaptive.cached < reports[0].cached);
    assert.ok(reports[0].cached > 0);
    const fork = { ...original[2], id: "sibling", parentId: original[1].id };
    const file = [...original, fork].map((e) => JSON.stringify(e)).join("\n");
    assert.equal(branch(file).length, 3);
    assert.deepEqual(branch(file, ids[3]), original);
    assert.throws(() => branch(file, "missing"));
    assert.throws(() => branch(file + "\n{"));
    const checkpoint = {
      type: "compaction" as const,
      tokensBefore: 80_000,
      id: "compact",
      parentId: ids[3],
      firstKeptEntryId: "compact",
      summary: "checkpoint",
      timestamp: new Date().toISOString(),
    };
    const after = replay([...original, checkpoint, { ...fork, parentId: "compact" }], 60_000);
    assert.equal(after[0].fresh - reports[0].fresh, 3);
  });
  test("no-file CLI replays fresh conversations separately, including removed workers, and reports gaps", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "shake-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sessions = join(root, "data/demi/pi-sessions");
    const state = join(root, "state/demi");
    mkdirSync(state, { recursive: true });
    const db = new DatabaseSync(join(state, "demi.db"));
    db.exec("CREATE TABLE agents (id TEXT, role TEXT)");
    const add = db.prepare("INSERT INTO agents VALUES (?, ?)");
    add.run("a", JSON.stringify("director"));
    add.run("b", JSON.stringify("worker"));
    db.close();

    const entries = fixture().sm.getBranch();
    const transcript = entries.map((e) => JSON.stringify(e)).join("\n");
    const removed = entries.map((e, i) => (i === 0 ? { ...e, parentId: "sys" } : e));
    const system = {
      type: "message",
      id: "sys",
      parentId: null,
      message: { role: "system", content: "", sections: { demi_worker: "role" } },
    };
    const worker = [system, ...removed].map((e) => JSON.stringify(e)).join("\n");
    function put(agent: string, file: string, data: string) {
      mkdirSync(join(sessions, agent), { recursive: true });
      writeFileSync(join(sessions, agent, file), data);
    }
    put("a", "a.jsonl", transcript);
    put("a", "a.fresh-1.jsonl", transcript);
    put("a", "bad.jsonl", transcript + '\n{"type":');
    put("a", "wrong.jsonl", worker);
    put("b", "b.jsonl", transcript);
    put("gone", "gone.jsonl", worker);
    put("unknown", "unknown.jsonl", transcript);
    put("a", "empty.jsonl", '{"type":"session"}');
    put("a", "other.txt", transcript);
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "extensions/shake/replay.ts", "--budget", "60000", "--json"],
      {
        encoding: "utf8",
        env: { ...process.env, XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state") },
      },
    );
    const result = JSON.parse(output);
    assert.equal(result.discovered, 8);
    assert.equal(result.director.sessions, 2);
    assert.equal(result.worker.sessions, 2);
    assert.equal(result.director.policy.horizon, defaults.horizon);
    assert.equal(result.worker.policy.horizon, workerDefaults.horizon);
    assert.deepEqual(result.skipped.map((s: { reason: string }) => s.reason).sort(), [
      "conflict",
      "empty",
      "invalid or unreadable",
      "unknown role",
    ]);
    const single = replay(entries, 60000);
    for (const [i, report] of single.entries()) {
      const combined = result.director.reports[i];
      assert.equal(combined.requests, 2 * report.requests);
      assert.equal(combined.weighted, 2 * report.weighted);
      assert.equal(combined.peak, report.peak);
      assert.equal(combined.overBudget, report.firstOver ? 2 : 0);
      assert.equal(combined.shakes, 2 * report.shakes);
    }
    const withoutDb = await replayAll(sessions, join(root, "absent.db"), 60000);
    assert.equal(withoutDb.registry, "missing");
    assert.equal(withoutDb.worker.sessions, 2);
    assert.equal(withoutDb.director.sessions, 0);
  });
});
