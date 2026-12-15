import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { panelBus, prepare, apply } from '../shared/panel-harness.ts';
import todo, { MAX_VISIBLE, REMINDER, REMINDER_TURNS, type TodoState } from "./index.ts";

type Handler = (event: any, ctx: any) => unknown;

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  strikethrough: (text: string) => `~${text}~`,
};

function appendResult(session: SessionManager, details: TodoState) {
  return session.appendMessage({
    role: "toolResult", toolName: "todo", toolCallId: "call", content: [], isError: false, timestamp: Date.now(),
    details: { ...details, tasks: details.tasks.map((task) => ({ ...task })) },
  });
}

/** Nested calls don't append their own tool result message in Pi. */
function host(session = SessionManager.inMemory(), mode = 'tui') {
  const bus = panelBus();
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, any>();
  let tool: any;
  const notes: string[] = [];
  let widget: ((tui: any, theme: any) => any) | undefined;

  const pi = {
    events: bus.events,
    getCommands: () => [{name:"todo",source:"extension",sourceInfo:{path:new URL("./index.ts",import.meta.url).pathname}}],
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerTool: (def: any) => (tool = def),
    registerCommand: (name: string, def: any) => commands.set(name, def),
    appendEntry: (customType: string, data: unknown) => session.appendCustomEntry(customType, data),
  } as unknown as ExtensionAPI;
  todo(pi);

  const ctx = {
    mode,
    sessionManager: session,
    ui: {
      setWidget: (_key: string, factory: typeof widget) => {
        assert.equal(mode, "tui", "only the TUI may publish or clear a Todo widget");
        widget = factory;
      },
      notify: (msg: string) => notes.push(msg),
    },
  };

  const fire = (event: string, payload: any = {}) => handlers.get(event)?.({ type: event, ...payload }, ctx);

  return {
    session,
    probe: bus.probe,
    notes,
    fire,
    async call(params: any): Promise<{ content: { text: string }[]; details: TodoState }> {
      return tool.execute("id", params, undefined, undefined, ctx);
    },
    command: (args: string) => commands.get("todo").handler(args, ctx),
    completions: (prefix: string) => commands.get("todo").getArgumentCompletions(prefix),
    /** Rendered widget lines, or undefined when no widget is mounted. */
    widget(width = 200) {
      if (!widget) return undefined;
      const component = widget({ requestRender() {} }, theme);
      const lines = component.render(width);
      component.dispose?.();
      return lines as string[];
    },
  };
}

const statuses = (s: TodoState) => s.tasks.map((t) => `${t.id}:${t.status}`);

describe("todo", () => {
  test('RPC offers a bounded native panel with reviewed removal and never calls setWidget', async () => {
    const h = host(SessionManager.inMemory(), 'rpc');
    assert.deepEqual(h.probe(), []); await h.fire('session_start');
    const [b] = h.probe(); assert.equal(h.probe()[0],b);
    assert.equal(b.sourcePath,new URL('./index.ts',import.meta.url).pathname);
    await h.call({create:Array.from({length:12},(_,i) => ({subject:`Task ${i}`,description:'PRIVATE'}))});
    await h.fire('session_tree');
    const old = prepare(b,'clear');
    await h.call({update:[{id:1,status:'completed'}]});
    assert.equal(b.validate(old),false); assert.equal(await apply(b,old),'noChange');
    const leaf = h.session.getLeafId();
    const snapshot = b.snapshot();
    assert.equal(snapshot.rows.length, MAX_VISIBLE);
    assert.match(snapshot.summary!, /2 more/);
    assert.doesNotMatch(JSON.stringify([snapshot,old]),/PRIVATE/);
    assert.match((await h.call({ includeCompleted: true })).content[0].text, /#1 \[completed\] Task 0/);
    const shortcuts = b.snapshot().actions;
    assert.deepEqual(Object.fromEntries(shortcuts.map(a => [a.key,a.actionRef])), {D:'completed', C:'clear'});
    assert.ok(shortcuts.every(a => !("direct" in a)));
    const done = prepare(b,'completed'); assert.deepEqual(done.review,{change:'Remove 1 completed task',location:'Todo list on the current branch'});
    assert.equal(h.session.getLeafId(),leaf);
    assert.equal(await apply(b,done),'succeeded'); assert.equal(await apply(b,done),'noChange');
    assert.deepEqual((await h.call({})).details.tasks.map(t => t.id), Array.from({length:11},(_,i) => i + 2));
    const clear = prepare(b,'clear'); assert.deepEqual(clear.review,{change:'Remove 11 tasks (entire list)',location:'Todo list on the current branch'});
    assert.equal(await apply(b,clear),'succeeded');
    assert.deepEqual(b.snapshot().rows, []);
    assert.equal((await h.call({create:[{subject:'Next'}]})).details.tasks[0].id,13);
    await h.fire('session_shutdown'); assert.deepEqual(h.probe(),[]); assert.throws(() => b.snapshot());
  });

  test("writes return changed tasks and outstanding counts; list reads show outstanding tasks by default", async () => {
    const h = host();
    const r1 = await h.call({ create: [{ subject: "Write tests", description: "cover edge cases" }, { subject: "Ship" }] });
    assert.deepEqual(statuses(r1.details), ["1:pending", "2:pending"]);
    assert.match(r1.content[0].text, /Changed tasks:\n#1 \[pending\] Write tests\n {4}cover edge cases\n#2 \[pending\] Ship\nOutstanding: 2 \(2 pending, 0 in progress\)/);

    const r2 = await h.call({
      create: [{ subject: "Docs" }],
      update: [
        { id: 1, status: "completed" },
        { id: 2, status: "in_progress", subject: "Ship it", description: "tag release" },
        { id: 3, status: "deleted" },
      ],
    });
    assert.deepEqual(statuses(r2.details), ["1:completed", "2:in_progress"]);
    assert.equal(r2.details.tasks[1].subject, "Ship it");
    assert.equal(r2.details.nextId, 4, "ids are not reused after delete");
    assert.match(r2.content[0].text, /Changed tasks:\n#1 \[completed\] Write tests\n {4}cover edge cases\n#2 \[in_progress\] Ship it\n {4}tag release\n#3 \[deleted\] Docs\nOutstanding: 1 \(0 pending, 1 in progress\)/);

    const r3 = await h.call({});
    assert.match(r3.content[0].text, /^Outstanding tasks \(1\):\n#2 \[in_progress\] Ship it\n {4}tag release$/);
    assert.doesNotMatch(r3.content[0].text, /#1|#3|completed/);

    const full = await h.call({ includeCompleted: true });
    assert.match(full.content[0].text, /Current tasks \(2 total; 1 outstanding: 0 pending, 1 in progress, 1 completed\):\n#1 \[completed\] Write tests/);
    assert.match(full.content[0].text, /#2 \[in_progress\] Ship it/);
    assert.doesNotMatch(full.content[0].text, /#3 \[deleted\]/);
  });

  test("completed tasks are omitted from the default list but available with includeCompleted", async () => {
    const h = host();
    await h.call({ create: [{ subject: "Done" }] });
    await h.call({ update: [{ id: 1, status: "completed" }] });
    assert.equal((await h.call({})).content[0].text, "No outstanding tasks.");
    assert.match((await h.call({ includeCompleted: true })).content[0].text, /#1 \[completed\] Done/);
  });

  test("no-op writes return counts without echoing tasks or appending a snapshot", async () => {
    const h = host();
    await h.call({ create: [{ subject: "Still pending" }] });
    const leaf = h.session.getLeafId();

    for (const update of [
      [{ id: 99, status: "completed" }],
      [{ id: 1, status: "pending" }],
    ]) {
      const result = await h.call({ update });
      assert.equal(result.content[0].text, "No task changes.\nOutstanding: 1 (1 pending, 0 in progress)");
      assert.doesNotMatch(result.content[0].text, /Still pending|#1/);
      assert.equal(h.session.getLeafId(), leaf);
    }
  });

  for (const removal of ["auto-clear", "clear", "completed"] as const) {
    test(`does not reuse an ID or complete its replacement after ${removal}`, async () => {
      const h = host();
      await h.call({ create: [{ subject: "A" }] });
      await h.call({ update: [{ id: 1, status: "completed" }] });
      if (removal === "auto-clear") await h.fire("before_agent_start");
      else await h.command(removal);

      await h.fire("session_start", { reason: "resume" });
      assert.equal((await h.call({ includeCompleted: true })).content[0].text, "No tasks.");
      await h.call({ create: [{ subject: "Replacement" }] });
      const leaf = h.session.getLeafId();
      const after = await h.call({ update: [{ id: 1, status: "completed" }, { id: 1, status: "completed" }] });
      assert.equal(after.content[0].text, "No task changes.\nOutstanding: 1 (1 pending, 0 in progress)");
      await h.call({});
      assert.equal(h.session.getLeafId(), leaf, "ignored completions and reads do not persist a snapshot");
    });
  }

  test("ignores missing completions alongside creates, updates, and deletes", async () => {
    const h = host();
    await h.call({ create: [{ subject: "A" }] });
    const result = await h.call({
      create: [{ subject: "B" }],
      update: [
        { id: 99, status: "completed" },
        { id: 1, status: "deleted" },
        { id: 1, status: "completed" },
        { id: 2, status: "in_progress", subject: "Ship B" },
        { id: 99, status: "completed" },
      ],
    });
    assert.match(result.content[0].text, /Changed tasks:\n#1 \[deleted\] A\n#2 \[in_progress\] Ship B\nOutstanding: 1 \(0 pending, 1 in progress\)/);
  });

  for (const [name, params] of [
    ["unknown id without changes", { update: [{ id: 99 }] }],
    ["unknown id pending", { update: [{ id: 99, status: "pending" }] }],
    ["unknown id in progress", { update: [{ id: 99, status: "in_progress" }] }],
    ["unknown id deleted", { update: [{ id: 99, status: "deleted" }] }],
    ["unknown id subject", { update: [{ id: 99, subject: "Renamed" }] }],
    ["unknown id description", { update: [{ id: 99, description: "Revised" }] }],
    ["unknown id completion with subject", { update: [{ id: 99, status: "completed", subject: "Renamed" }] }],
    ["unknown id completion with empty subject", { update: [{ id: 99, status: "completed", subject: "" }] }],
    ["unknown id completion with description", { update: [{ id: 99, status: "completed", description: "Revised" }] }],
    ["unknown id completion with empty description", { update: [{ id: 99, status: "completed", description: "" }] }],
    ["empty subject on create", { create: [{ subject: "  " }] }],
    ["empty subject on update", { update: [{ id: 1, subject: "" }] }],
    ["update after delete in same batch", { update: [{ id: 1, status: "deleted" }, { id: 1, status: "in_progress" }] }],
    ["content change after delete in same batch", { update: [{ id: 1, status: "deleted" }, { id: 1, status: "completed", description: "Revised" }] }],
    ["missing completion followed by invalid update", { update: [{ id: 1, status: "completed" }, { id: 99, status: "completed" }, { id: 99, status: "pending" }] }],
  ] as const) {
    test(`rejects ${name} atomically`, async () => {
      const h = host();
      await h.call({ create: [{ subject: "A" }] });
      await assert.rejects(h.call({ create: [{ subject: "B" }], ...params }));
      assert.deepEqual(statuses((await h.call({})).details), ["1:pending"]);
      await h.fire("session_start", { reason: "resume" });
      assert.deepEqual(statuses((await h.call({})).details), ["1:pending"]);
    });
  }

  test("restores nested mutations and legacy results on the active branch", async () => {
    const h = host();
    const legacy = appendResult(h.session, { tasks: [{ id: 1, subject: "A", status: "pending" }], nextId: 2 });
    await h.fire("session_start", { reason: "resume" });
    await h.call({ create: [{ subject: "B" }] });
    await h.call({ update: [{ id: 1, status: "completed" }] });

    const fresh = host(h.session);
    await fresh.fire("session_start", { reason: "resume" });
    assert.deepEqual(statuses((await fresh.call({})).details), ["1:completed", "2:pending"]);

    h.session.branch(legacy);
    await fresh.fire("session_tree");
    assert.deepEqual(statuses((await fresh.call({})).details), ["1:pending"]);
  });

  test("restores a legacy clear without reusing IDs", async () => {
    const h = host();
    appendResult(h.session, { tasks: [{ id: 1, subject: "A", status: "completed" }], nextId: 2 });
    h.session.appendCustomEntry("todo", { tasks: [], nextId: 1 });
    await h.fire("session_start", { reason: "resume" });
    assert.equal((await h.call({ includeCompleted: true })).content[0].text, "No tasks.");
    assert.match((await h.call({ create: [{ subject: "B" }] })).content[0].text, /Changed tasks:\n#2 \[pending\] B\nOutstanding: 1 \(1 pending, 0 in progress\)/);
  });

  test("/todo clear and /todo completed persist entries and report counts", async () => {
    const h = host();
    await h.call({ create: [{ subject: "A" }, { subject: "B" }, { subject: "C" }] });
    const result = await h.call({ update: [{ id: 1, status: "completed" }, { id: 2, status: "completed" }] });

    await h.command("completed");
    appendResult(h.session, result.details); // A delayed top-level result must not undo the command.
    await h.fire("session_start", { reason: "resume" });
    assert.deepEqual(statuses((await h.call({})).details), ["3:pending"]);
    await h.command("clear");
    await h.fire("session_start", { reason: "resume" });
    assert.equal((await h.call({ includeCompleted: true })).content[0].text, "No tasks.");
    assert.deepEqual(h.notes.slice(0, 2), ["Removed 2 completed tasks", "Removed 1 task"]);
    assert.equal(h.widget(), undefined);

    await h.command("bogus");
    assert.match(h.notes.at(-1)!, /Usage/);
    assert.deepEqual(h.completions("c").map((c: any) => c.value), ["clear", "completed"]);
  });

  test("an all-completed list stays visible until the next prompt, then clears", async () => {
    const h = host();
    await h.call({ create: [{ subject: "A" }] });
    await h.fire("before_agent_start");
    assert.ok(h.widget(), "open tasks are not cleared");

    await h.call({ update: [{ id: 1, status: "completed" }] });
    assert.match(h.widget()!.join("\n"), /~#1 A~/);
    await h.fire("before_agent_start");
    assert.equal(h.widget(), undefined);
  });

  test("widget shows status markers and caps at 10, hiding completed tasks first", async () => {
    const h = host();
    const subjects = Array.from({ length: 13 }, (_, i) => ({ subject: `T${i + 1}` }));
    await h.call({ create: subjects });
    await h.call({ update: [1, 2, 3, 4].map((id) => ({ id, status: "completed" })).concat([{ id: 5, status: "in_progress" }]) });

    const lines = h.widget()!;
    assert.equal(lines[0], "● 13 tasks (4 done, 1 in progress, 8 open)");
    assert.equal(lines.length, 1 + MAX_VISIBLE + 1);
    assert.equal(lines[1], "  ✔ ~#4 T4~", "the three oldest completed tasks are hidden");
    assert.match(lines[2], /^ {2}\S #5 T5$/);
    assert.doesNotMatch(lines[2], /◻/);
    assert.equal(lines[3], "  ◻ #6 T6");
    assert.equal(lines.at(-1), "    … and 3 more");
  });

  test("reminds once after idle turns while tasks are open, never when all are done", async () => {
    const h = host();
    const ask = async () => (await h.fire("context", { messages: [] })) as { messages: any[] } | undefined;
    const idle = async (n: number) => {
      for (let i = 0; i < n; i++) await h.fire("turn_start");
    };

    await h.call({ create: [{ subject: "A" }] });
    await idle(REMINDER_TURNS - 1);
    assert.equal(await ask(), undefined);
    await idle(1);
    assert.equal((await ask())?.messages.at(-1).content[0].text, REMINDER);
    await idle(REMINDER_TURNS);
    assert.equal(await ask(), undefined, "only once per idle stretch");

    await h.call({ update: [{ id: 1, status: "completed" }] });
    await idle(REMINDER_TURNS);
    assert.equal(await ask(), undefined, "no open tasks");
  });
});
