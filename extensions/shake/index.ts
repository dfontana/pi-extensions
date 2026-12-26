import { estimateTokens, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { compactRow, primary, param } from "../shared/tool-row.ts";
import { defaults, workerDefaults, planShake, recall, snapshot } from "./policy.ts";

export default function shake(pi: ExtensionAPI) {
  const role = process.env.DEMI_ROLE;
  const flags = { director: "demi-shake", worker: "demi-shake-workers" };
  for (const [target, flag] of Object.entries(flags)) {
    pi.registerFlag(flag, {
      type: "boolean",
      description: `Archive stale tool output on Demi ${target}s and enable recall`,
      default: false,
    });
  }
  if (role !== "director" && role !== "worker") return;
  const scope = process.env.DEMI_SHAKE;
  // Pi resolves CLI flags after loading extensions. Install once per runtime.
  let installed = false;
  pi.on("session_start", () => {
    if (installed || (scope !== role && scope !== "all" && pi.getFlag(flags[role]) !== true)) return;
    installed = true;
    install(pi, role === "worker" ? workerDefaults : defaults);
  });
}

function install(pi: ExtensionAPI, policy: typeof defaults) {
  pi.registerTool({
    ...compactRow<{ id: string; offset?: number; limit?: number }, { id: string; next?: number }>({
      name: "recall",
      title: ({ args, theme }) => [
        primary(theme, args.id ?? ""),
        args.offset !== undefined && param(theme, `offset=${args.offset}`),
        args.limit !== undefined && param(theme, `limit=${args.limit}`),
      ],
    }),
    name: "recall",
    label: "Recall",
    description: "Read a page of an archived shake tool result by entry ID. Use the returned next offset for more.",
    parameters: Type.Object({
      id: Type.String(),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 8_000 })),
    }),
    async execute(_call, { id, offset, limit }, _signal, _update, ctx) {
      return recall(ctx.sessionManager.getBranch(), id, offset, limit);
    },
  });

  pi.on("turn_end", (event, ctx) => {
    if (
      event.outcome !== "completed" ||
      !ctx.model ||
      !event.context?.contextEntries ||
      !pi.getActiveTools().includes("recall") ||
      event.entries.some((e) => e.type === "compaction")
    )
      return;
    const settings = pi.getSettings().compaction;
    const model = ctx.model;
    const override = settings?.modelOverrides?.[`${model.provider}/${model.id}`];
    const budget = model.contextWindow - (override?.reserveTokens ?? settings?.reserveTokens ?? 16_384);
    const plan = planShake(snapshot(event.context.contextEntries, estimateTokens), budget, policy);
    if (!plan) return;
    return {
      entries: [
        ...event.entries,
        ...plan.edits.map(({ id, text }) => ({
          type: "context_edit" as const,
          targetId: id,
          replacement: { content: text },
        })),
      ],
    };
  });
}
