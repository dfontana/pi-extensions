// Producer side of Demi's synchronous in-process v1 probe. The bridge owns
// confirmation, jobs, plan expiry and wire validation. No Demi runtime import.
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PANEL_PROBE = "demi:panel:probe:v1";
export type Terminal = "succeeded" | "noChange" | "partial" | "failed" | "unknown" | "cancelled";
export type Progress = (phase: "working" | "waitingForBrowser") => void;
export interface Review { change: string; location: string }
export interface Choice {
  actionRef: string; label: string; disabledReason?: string; direct?: boolean; key?: string; review: Review;
  run(signal: AbortSignal, progress: Progress): Terminal | Promise<Terminal>;
}
export interface Row {id: string; label: string; state?: string; group?: string; actions?: Choice[]}
export interface Model {revision: string; title: string; summary?: string; rows: Row[]; actions?: Choice[]}
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function plain(text: string) {
  const line = text.replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi, "[link]").replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ").trim();
  let out = "";
  for (const char of line) { if (Buffer.byteLength(out + char) > 250) return out + "…"; out += char; }
  return out || "Unnamed";
}
function check(ok: unknown): asserts ok { if (!ok) throw new Error("Panel unavailable"); }
type Plan = {review: Review; material: {actionRef: string; stamp: string}};

/** Call ready after session restoration; dispose on shutdown. read must be pure. */
export function offerPanel(pi: ExtensionAPI, invocation: string, entryUrl: string,
  read: (ctx: ExtensionContext) => Model) {
  let release: (() => void) | undefined;
  function dispose() { release?.(); release = undefined; }
  function ready(ctx: ExtensionContext) {
    dispose();
    if (ctx.mode !== "rpc" || !pi.events?.on) return;
    const session = randomUUID(), sourcePath = fileURLToPath(entryUrl);
    let live = true, lastSnapshot: string | undefined;
    function inspect() {
      check(live);
      const {title, summary, revision, rows, actions} = read(ctx);
      check(rows.length <= 100);
      const choices = new Map<string, Choice>();
      const panelKeys = new Set<string>();
      function project(list: Choice[] = [], row = false) {
        const keys = row ? new Set(panelKeys) : panelKeys;
        check(list.length <= 16 && list.filter(a => a.direct).length <= (row ? 1 : 0));
        return list.map(a => {
          check(!choices.has(a.actionRef)); choices.set(a.actionRef,a);
          if (a.key !== undefined) {
            check(a.key.length === 1 && /^[A-Z]$/.test(a.key) && !keys.has(a.key));
            keys.add(a.key);
          }
          return {actionRef:a.actionRef, label:a.label, disabledReason:a.disabledReason ?? null, ...(a.direct ? {direct:true} : {}), ...(a.key ? {key:a.key} : {})};
        });
      }
      const view = {title, summary, revision, actions:project(actions), rows:rows.map(({id,label,group,state,actions}) =>
        ({id,label,group,state,details:[],actions:project(actions,true)}))};
      check(Buffer.byteLength(JSON.stringify(view)) < 63 * 1024);
      return {view, choices, stamp:digest([session,ctx.sessionManager.getLeafId(),view])};
    }
    function resolve(ref: string, preparing = false) {
      const {choices,stamp} = inspect(), choice = choices.get(ref);
      check(choice && !choice.disabledReason && (!preparing || stamp === lastSnapshot));
      const review = choice.review;
      return {choice,plan:{review, material:{actionRef:ref,stamp:digest([stamp,ref,review])}}};
    }
    function checked(plan: Plan) {
      const now = resolve(plan.material.actionRef); check(now.plan.material.stamp === plan.material.stamp); return now.choice;
    }
    const binding = {v:1, invocation, sourcePath,
      snapshot() {const {view,stamp} = inspect(); lastSnapshot = stamp; return view;},
      prepare: ({actionRef}: {rev:number;actionRef:string}) => resolve(actionRef,true).plan,
      validate(plan: Plan) {try { checked(plan); return true; } catch { return false; }},
      async apply(plan: Plan, signal: AbortSignal, progress: Progress): Promise<Terminal> {
        let choice; try { choice = checked(plan); } catch { return "noChange"; }
        if (signal.aborted) return "cancelled";
        try { return await choice.run(signal,progress); } catch { return "unknown"; }
      }};
    const off = pi.events.on(PANEL_PROBE, (data: unknown) => {
      const probe = data as {offer?: (b: typeof binding) => void} | null;
      if (!live || typeof probe?.offer !== "function") return;
      const exact = pi.getCommands?.().filter(c => c.name === invocation);
      if (exact?.length !== 1 || exact[0].source !== "extension" || exact[0].sourceInfo?.path !== sourcePath) return;
      probe.offer(binding);
    });
    release = () => { live = false; off(); };
  }
  return {ready,dispose};
}
