import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export const defaults = {
  protectedTokens: 24_000,
  minResult: 1_000,
  minSavings: 8_000,
  cooldown: 8,
  weight: 0.1,
  horizon: 12,
  pressureHorizon: 32,
};

// Workers may finish before a long amortization horizon pays off.
export const workerDefaults = { ...defaults, horizon: 4, pressureHorizon: 12 };

export type Strategy = "none" | "fixed" | "percentage" | "economic" | "adaptive";
export type Row = {
  id: string;
  size: number;
  assistant: boolean;
  toolTurn: boolean;
  shake: boolean;
  archive?: string;
};

const eligible = new Set(["bash", "read", "grep", "find", "ls", "agents"]);
const prefix = "[shake:v1 ";

export function marker(id: string, name: string, size: number) {
  return `${prefix}${name} ~${size} tokens. Recover with recall({ "id": "${id}" })]`;
}

export function isShake(entry: SessionEntry) {
  if (entry.type !== "context_edit") return false;
  const content = entry.replacement?.content;
  const text = typeof content === "string" ? content : content?.[0]?.type === "text" ? content[0].text : undefined;
  return text?.startsWith(prefix) === true && text.endsWith(`Recover with recall({ "id": "${entry.targetId}" })]`);
}

export function original(entry: SessionEntry) {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return;
  const result = entry.message;
  if (
    !eligible.has(result.toolName) ||
    result.isError ||
    !result.content?.length ||
    result.content.some((block) => block.type !== "text")
  )
    return;
  return result;
}

// Only archive a completed call with its matching result still visible.
// A later context edit belongs to its author, even if it looks like a normal result.
export function snapshot(
  entries: ProjectedSessionEntry[],
  estimate: typeof import("@earendil-works/pi-coding-agent").estimateTokens,
): Row[] {
  const edited = new Set<string>();
  for (const { sourceEntry: entry } of entries) {
    if (entry.type === "context_edit") edited.add(entry.targetId);
  }
  const calls = new Map<string, string>();
  return entries.map(({ sourceEntry: entry, messages }) => {
    const size = messages.reduce((n, m) => n + estimate(m), 0);
    const row: Row = { id: entry.id, size, assistant: false, toolTurn: false, shake: isShake(entry) };
    for (const message of messages) {
      if (message.role === "assistant") {
        row.assistant = true;
        calls.clear();
        if (message.stopReason === "aborted" || message.stopReason === "error") continue;
        for (const block of message.content) {
          if (block.type !== "toolCall") continue;
          row.toolTurn = true;
          if (block.name === "read" && /(^|\/)SKILL\.md$/i.test(String(block.arguments?.path))) continue;
          calls.set(block.id, block.name);
        }
      } else if (message.role === "toolResult") {
        const name = calls.get(message.toolCallId);
        calls.delete(message.toolCallId);
        if (name === message.toolName && !edited.has(entry.id) && original(entry)) {
          row.archive = marker(entry.id, name, size);
        }
      }
    }
    return row;
  });
}

export function planShake(rows: Row[], budget: number, policy = defaults, strategy: Strategy = "adaptive") {
  const total = rows.reduce((n, r) => n + r.size, 0);
  if (strategy === "none" || !(budget > 0) || !Number.isFinite(total)) return;
  const pressure = total / budget;
  if (strategy !== "fixed" && pressure < (strategy === "percentage" ? 0.75 : 0.5)) return;
  const emergency = strategy === "adaptive" && pressure >= 0.9;
  const horizon = strategy === "adaptive" && pressure >= 0.75 ? policy.pressureHorizon : policy.horizon;
  const economic = !emergency && (strategy === "adaptive" || strategy === "economic");
  const minimum = emergency ? 1 : strategy === "fixed" ? policy.minSavings : Math.max(policy.minSavings, budget * 0.05);

  // Everything after the first change loses prefix reuse. Evaluate each
  // possible cut in one pass, retaining only the length of the best suffix.
  let suffix = 0,
    saved = 0,
    turns = 0,
    requests = 0,
    best = 0,
    count = 0,
    rebuild = 0;
  const edits: { id: string; text: string }[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.shake && !emergency && requests < policy.cooldown) return;
    if (row.assistant) requests++;
    if (row.toolTurn) turns++;
    const protectedTail = suffix < policy.protectedTokens || turns < 2;
    suffix += row.size;
    if (protectedTail || !row.archive || row.size < policy.minResult) continue;
    const delta = row.size - Math.ceil(row.archive.length / 4);
    if (delta <= 0) continue;
    saved += delta;
    edits.push({ id: row.id, text: row.archive });
    if (saved < minimum) continue;
    const retained = suffix - saved;
    const score = economic ? horizon * saved * policy.weight - retained * (1 - policy.weight) : saved;
    if (score > best) {
      best = score;
      count = edits.length;
      rebuild = retained;
    }
  }
  if (!count) return;
  return { edits: edits.slice(0, count), rebuild, emergency };
}

export function recall(branch: SessionEntry[], id: string, offset = 0, limit = 4_000) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 8_000) {
    throw new Error("Expected nonnegative offset and limit 1–8000.");
  }
  const edit = [...branch].reverse().find((e) => e.type === "context_edit" && e.targetId === id);
  const entry = branch.find((e) => e.id === id);
  const result = entry && original(entry);
  if (!edit || !isShake(edit) || !result) throw new Error("No such archived result on this branch.");
  const text = result.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  if (offset >= text.length) throw new Error("Offset beyond archived output.");
  let end = Math.min(offset + limit, text.length);
  // Keep the next cursor on a Unicode character boundary.
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end++;
  const next = end < text.length ? end : undefined;
  return {
    content: [
      {
        type: "text" as const,
        text: `[${result.toolName} ${id}, ${offset}–${end} of ${text.length}${next ? ", next offset " + next : ""}]\n${text.slice(offset, end)}`,
      },
    ],
    details: { id, next },
  };
}
