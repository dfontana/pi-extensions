/**
 * todo — a minimal session-backed task list for the agent.
 *
 * - One `todo` tool creates and updates tasks in a single call.
 * - Mutations append a `todo` custom entry, even for nested calls with no tool
 *   result in the session. State follows the active branch.
 * - In the TUI, a widget above the editor shows up to 10 tasks. A list whose
 *   tasks are all completed clears itself when the user sends the next prompt.
 * - While open tasks exist and the tool has gone unused for a few turns, one
 *   transient reminder is appended to the next model request.
 */

import { StringEnum, Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { compactRow, SPINNER_FRAMES, summary } from "../shared/tool-row.ts";

import { digest, offerPanel, plain, type Choice } from "../shared/management-panel.ts";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface Task {
  id: number;
  subject: string;
  description?: string;
  status: TaskStatus;
}

export interface TodoState {
  tasks: Task[];
  nextId: number;
}

interface TodoParams {
  create?: { subject: string; description?: string }[];
  update?: {
    id: number;
    status?: TaskStatus | "deleted";
    subject?: string;
    description?: string;
  }[];
  includeCompleted?: boolean;
}

const NAME = "todo";
export const MAX_VISIBLE = 10;
/** Turns without a `todo` call, while tasks are open, before the reminder fires. */
export const REMINDER_TURNS = 4;
const SPINNER_INTERVAL_MS = 80;

export const REMINDER = `<system-reminder>
The todo tool hasn't been used recently and there are open tasks. If you have made progress, update their status (in_progress when starting, completed when done, deleted if obsolete). Ignore this if it isn't relevant, and never mention this reminder to the user.
</system-reminder>`;

const empty = (): TodoState => ({ tasks: [], nextId: 1 });

function isState(value: unknown): value is TodoState {
  const v = value as TodoState | undefined;
  return !!v && Array.isArray(v.tasks) && typeof v.nextId === "number";
}

/** Latest snapshot on the active branch, including legacy tool results. */
export function stateFromBranch(entries: readonly SessionEntry[]): TodoState {
  let state = empty();
  for (const entry of entries) {
    let snapshot: unknown;
    if (entry.type === "custom" && entry.customType === NAME) {
      snapshot = entry.data;
    } else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === NAME) {
      snapshot = entry.message.details;
    }
    // New results are for rendering; they may be written after a newer mutation.
    if (isState(snapshot) && !("displayOnly" in snapshot)) {
      state = { tasks: snapshot.tasks, nextId: Math.max(state.nextId, snapshot.nextId) };
    }
  }
  return state;
}

/** A task changed by a write; deleted tasks are included with status `deleted`. */
export type ChangedTask = Omit<Task, "status"> & { status: TaskStatus | "deleted" };

interface AppliedOps {
  state: TodoState;
  changedTasks: ChangedTask[];
}

/** Apply a batch atomically: creates first, then updates. Throws without side effects on invalid input. */
function applyOpsWithChanges(state: TodoState, params: TodoParams): AppliedOps {
  const tasks = state.tasks.map((t) => ({ ...t }));
  const originalTasks = new Map(state.tasks.map((task) => [task.id, task]));
  let nextId = state.nextId;
  const deletedTasks = new Map<number, ChangedTask>();
  for (const c of params.create ?? []) {
    const subject = c.subject?.trim();
    if (!subject) throw new Error("create: subject must not be empty");
    tasks.push({ id: nextId++, subject, ...(c.description ? { description: c.description } : {}), status: "pending" });
  }
  for (const u of params.update ?? []) {
    const task = tasks.find((t) => t.id === u.id);
    if (!task || deletedTasks.has(u.id)) {
      if (u.status === "completed" && u.subject === undefined && u.description === undefined) continue;
      throw new Error(`update: task #${u.id} not found`);
    }
    if (u.subject !== undefined) {
      const subject = u.subject.trim();
      if (!subject) throw new Error(`update: subject for #${u.id} must not be empty`);
      task.subject = subject;
    }
    if (u.description !== undefined) {
      if (u.description) task.description = u.description;
      else delete task.description;
    }
    if (u.status === "deleted") deletedTasks.set(u.id, { ...task, status: "deleted" });
    else if (u.status) task.status = u.status;
  }

  const changedTasks: ChangedTask[] = tasks
    .filter((task) => {
      const original = originalTasks.get(task.id);
      return !deletedTasks.has(task.id) && (!original || original.subject !== task.subject || original.description !== task.description || original.status !== task.status);
    })
    .map((task) => ({ ...task }));
  changedTasks.push(...[...deletedTasks.values()].map((task) => ({ ...task })));
  changedTasks.sort((a, b) => a.id - b.id);
  if (changedTasks.length === 0 && nextId === state.nextId) return { state, changedTasks };
  const next = { tasks: tasks.filter((t) => !deletedTasks.has(t.id)), nextId };
  return { state: next, changedTasks };
}

/** Apply a batch atomically: creates first, then updates. */
export function applyOps(state: TodoState, params: TodoParams): TodoState {
  return applyOpsWithChanges(state, params).state;
}

function formatTask(task: ChangedTask | Task): string {
  return `#${task.id} [${task.status}] ${task.subject}${task.description ? `\n    ${task.description.replace(/\n/g, "\n    ")}` : ""}`;
}

/** List outstanding tasks by default, or all current tasks when explicitly requested. */
export function formatList(state: TodoState, includeCompleted = false): string {
  const { done, active, open } = counts(state.tasks);
  const outstanding = active + open;
  const tasks = includeCompleted ? state.tasks : state.tasks.filter((t) => t.status !== "completed");
  if (tasks.length === 0) return includeCompleted ? "No tasks." : "No outstanding tasks.";
  const heading = includeCompleted
    ? `Current tasks (${state.tasks.length} total; ${outstanding} outstanding: ${open} pending, ${active} in progress, ${done} completed):`
    : `Outstanding tasks (${outstanding}):`;
  return `${heading}\n${tasks.map(formatTask).join("\n")}`;
}

function formatChanges(changedTasks: readonly ChangedTask[], state: TodoState): string {
  const { active, open } = counts(state.tasks);
  const outstanding = active + open;
  return [
    changedTasks.length ? "Changed tasks:" : "No task changes.",
    ...changedTasks.map(formatTask),
    `Outstanding: ${outstanding} (${open} pending, ${active} in progress)`,
  ].join("\n");
}

function counts(tasks: readonly Task[]) {
  const n = (s: TaskStatus) => tasks.filter((t) => t.status === s).length;
  return { done: n("completed"), active: n("in_progress"), open: n("pending") };
}

const allDone = (state: TodoState) => state.tasks.length > 0 && state.tasks.every((t) => t.status === "completed");
const hasOpen = (state: TodoState) => state.tasks.some((t) => t.status !== "completed");

/** Up to MAX_VISIBLE tasks in id order, hiding the oldest completed tasks first. */
export function visibleTasks(tasks: readonly Task[]): Task[] {
  let excess = tasks.length - MAX_VISIBLE;
  if (excess <= 0) return [...tasks];
  const hidden = new Set<number>();
  for (const t of tasks) {
    if (excess === 0) break;
    if (t.status === "completed") {
      hidden.add(t.id);
      excess--;
    }
  }
  return tasks.filter((t) => !hidden.has(t.id)).slice(0, MAX_VISIBLE);
}

type WidgetTheme = Pick<Theme, "fg" | "strikethrough">;

export function renderWidget(state: TodoState, theme: WidgetTheme, width: number, frame = 0): string[] {
  const { tasks } = state;
  if (tasks.length === 0) return [];
  const { done, active, open } = counts(tasks);
  const parts = [done && `${done} done`, active && `${active} in progress`, open && `${open} open`].filter(Boolean);
  const lines = [theme.fg("accent", `● ${tasks.length} tasks (${parts.join(", ")})`)];
  const visible = visibleTasks(tasks);
  for (const t of visible) {
    const id = `#${t.id}`;
    if (t.status === "completed") {
      lines.push(`  ${theme.fg("success", "✔")} ${theme.fg("dim", theme.strikethrough(`${id} ${t.subject}`))}`);
    } else if (t.status === "in_progress") {
      const spin = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];
      lines.push(`  ${theme.fg("accent", spin)} ${theme.fg("dim", id)} ${theme.fg("accent", t.subject)}`);
    } else {
      lines.push(`  ◻ ${theme.fg("dim", id)} ${t.subject}`);
    }
  }
  const more = tasks.length - visible.length;
  if (more > 0) lines.push(theme.fg("dim", `    … and ${more} more`));
  return lines.map((line) => truncateToWidth(line, Math.max(1, width)));
}

/** Widget component; animates only while mounted and a task is in progress. */
class TodoWidget implements Component {
  private tick: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly getState: () => TodoState,
  ) {}

  render(width: number): string[] {
    const state = this.getState();
    if (state.tasks.some((t) => t.status === "in_progress") && !this.tick) {
      this.tick = setTimeout(() => {
        this.tick = undefined;
        this.tui.requestRender();
      }, SPINNER_INTERVAL_MS);
      this.tick.unref?.();
    }
    return renderWidget(state, this.theme, width, Math.floor(Date.now() / SPINNER_INTERVAL_MS));
  }

  invalidate(): void {}

  dispose(): void {
    clearTimeout(this.tick);
    this.tick = undefined;
  }
}

const row = compactRow<TodoParams, TodoState>({
  name: NAME,
  details: (result) => (isState(result.details) ? result.details : undefined),
  title: ({ args, details, status, theme }) => {
    const created = args.create?.length ?? 0;
    const updated = args.update?.length ?? 0;
    const c = details && counts(details.tasks);
    return [
      created > 0 && theme.fg("accent", `+${created}`),
      updated > 0 && theme.fg("dim", `~${updated}`),
      created === 0 && updated === 0 && theme.fg("dim", "list"),
      status === "success" && details && c && summary(theme, `${c.done}/${details.tasks.length} done`),
    ];
  },
});

export default function (pi: ExtensionAPI) {
  let state = empty();
  let turnsSinceUse = 0;
  let reminded = false;

  function summaryView() {
    const { done, active, open } = counts(state.tasks);
    const rows = visibleTasks(state.tasks).map(t => ({ id: String(t.id), label: plain(t.subject), state: t.status }));
    const more = state.tasks.length - rows.length;
    return { rows, summary: `${open} pending · ${active} in progress · ${done} completed${more ? ` · ${more} more not shown` : ''}` };
  }

  function show(ctx: ExtensionContext) {
    if (ctx.mode !== "tui") return;
    if (state.tasks.length === 0) {
      ctx.ui.setWidget(NAME, undefined);
      return;
    }
    ctx.ui.setWidget(NAME, (tui, theme) => new TodoWidget(tui, theme, () => state), { placement: "aboveEditor" });
  }

  function commit(next: TodoState, ctx: ExtensionContext) {
    pi.appendEntry<TodoState>(NAME, next);
    state = next;
    show(ctx);
  }

  function restore(ctx: ExtensionContext) {
    state = stateFromBranch(ctx.sessionManager.getBranch());
    turnsSinceUse = 0;
    reminded = false;
    show(ctx);
  }

  function remove(kind: 'completed' | 'clear', ctx: ExtensionContext) {
    const tasks = kind === 'clear' ? [] : state.tasks.filter(t => t.status !== 'completed');
    const count = state.tasks.length - tasks.length;
    commit({ ...state, tasks }, ctx);
    return count;
  }
  const panel = offerPanel(pi, NAME, import.meta.url, ctx => {
    const actions = (['completed', 'clear'] as const).map((kind): Choice => {
      const count = kind === 'clear' ? state.tasks.length : counts(state.tasks).done;
      const label = kind === 'clear' ? 'Clear all tasks' : 'Remove completed tasks';
      return { actionRef: kind, label, key: kind === 'clear' ? 'C' : 'D', disabledReason: count ? undefined : 'No matching tasks',
        review: { change: `Remove ${count} ${kind === 'completed' ? 'completed ' : ''}task${count === 1 ? '' : 's'}${kind === 'clear' ? ' (entire list)' : ''}`, location: 'Todo list on the current branch' },
        run() { remove(kind, ctx); return 'succeeded'; } };
    });
    return { title: 'Todo', ...summaryView(), actions, revision: digest(state) };
  });
  pi.on("session_start", async (_event, ctx) => { restore(ctx); panel.ready(ctx); });
  pi.on("session_tree", async (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", async (_event, ctx) => {
    panel.dispose();
    if (ctx.mode === "tui") ctx.ui.setWidget(NAME, undefined);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (allDone(state)) commit({ ...state, tasks: [] }, ctx);
  });

  pi.on("turn_start", async () => {
    turnsSinceUse++;
  });

  pi.on("context", async (event) => {
    if (reminded || turnsSinceUse < REMINDER_TURNS || !hasOpen(state)) return;
    reminded = true;
    return {
      messages: [
        ...event.messages,
        { role: "user" as const, content: [{ type: "text" as const, text: REMINDER }], timestamp: Date.now() },
      ],
    };
  });

  pi.registerTool({
    name: NAME,
    label: "Todo",
    description: `Track a task list for the current session, shown in a widget in Pi's TUI. Writes return only the tasks changed by that call plus outstanding counts. A list call returns outstanding tasks by default; set includeCompleted to true to see the full current list.

Use it for work with 3+ distinct steps, when the user gives several tasks, or when they ask for a todo list. Skip it for single, trivial, or purely conversational requests.

- create: new tasks (status pending). subject is a short imperative title; description holds detail and acceptance criteria.
- update: change status, subject, or description of a task by id. Status: pending → in_progress → completed; "deleted" removes an obsolete task.
- Call with no arguments to read outstanding tasks. Use includeCompleted: true to include completed tasks.

Creates apply before updates. A completion-only update to a missing id is ignored. Other unknown ids and empty subjects fail the whole call without changes.`,
    promptSnippet: "Track multi-step work as a task list shown to the user",
    promptGuidelines: [
      "For multi-step work, use the todo tool to create tasks, mark one in_progress before starting it, and mark it completed as soon as it is done.",
      "Only mark a todo task completed when it is fully done; keep it in_progress if blocked, tests fail, or work is partial.",
    ],
    parameters: Type.Object({
      create: Type.Optional(
        Type.Array(
          Type.Object({
            subject: Type.String({ description: "Short imperative title, e.g. 'Fix login redirect'" }),
            description: Type.Optional(Type.String({ description: "Details and acceptance criteria" })),
          }),
          { description: "Tasks to add, in order" },
        ),
      ),
      update: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Number({ description: "Task id" }),
            status: Type.Optional(StringEnum(["pending", "in_progress", "completed", "deleted"] as const)),
            subject: Type.Optional(Type.String()),
            description: Type.Optional(Type.String({ description: "Replacement description; empty string removes it" })),
          }),
          { description: "Changes to existing tasks" },
        ),
      ),
      includeCompleted: Type.Optional(
        Type.Boolean({ description: "For a list call, include completed tasks and show the full current list" }),
      ),
    }),
    executionMode: "sequential",
    ...row,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      turnsSinceUse = 0;
      reminded = false;
      const todoParams = params as TodoParams;
      const requestedWrite = (todoParams.create?.length ?? 0) > 0 || (todoParams.update?.length ?? 0) > 0;
      const applied = applyOpsWithChanges(state, todoParams);
      const changed = applied.state !== state;
      if (changed) commit(applied.state, ctx);
      const text = changed || requestedWrite
        ? formatChanges(applied.changedTasks, state)
        : formatList(state, todoParams.includeCompleted === true);
      return { content: [{ type: "text", text }], details: { ...state, displayOnly: true } };
    },
  });

  const subcommands = {
    clear: "Remove all tasks",
    completed: "Remove completed tasks",
  } as const;

  pi.registerCommand(NAME, {
    description: "Manage the todo list: clear | completed",
    getArgumentCompletions: (prefix) =>
      Object.entries(subcommands)
        .filter(([value]) => value.startsWith(prefix.trim()))
        .map(([value, description]) => ({ value, label: value, description })),
    handler: async (args, ctx) => {
      const sub = args.trim();
      if (sub === "clear") {
        const n = remove('clear', ctx);
        ctx.ui.notify(`Removed ${n} task${n === 1 ? "" : "s"}`, "info");
      } else if (sub === "completed") {
        const n = remove('completed', ctx);
        ctx.ui.notify(`Removed ${n} completed task${n === 1 ? "" : "s"}`, "info");
      } else {
        ctx.ui.notify("Usage: /todo clear | /todo completed", "warning");
      }
    },
  });
}
