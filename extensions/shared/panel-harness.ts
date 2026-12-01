// Synthetic synchronous probe. Never loads Demi or calls a real transport.
import { PANEL_PROBE, type Progress, type Review, type Terminal } from "./management-panel.ts";
type Action = { actionRef:string; label:string; direct?:boolean; key?:string; disabledReason?:string | null };
type Plan = {review:Review; material:{actionRef:string; stamp:string}};
interface Offer {
  invocation:string; sourcePath:string;
  snapshot(): {summary?:string; rows:{label:string; actions:Action[]}[]; actions:Action[]};
  prepare(req:{rev:number;actionRef:string}):Plan;
  validate(plan:Plan):boolean;
  apply(plan:Plan, signal:AbortSignal, progress:Progress):Promise<Terminal>;
}
export function panelBus() {
  const listeners = new Set<(probe:unknown) => void>();
  return {events:{on(channel:string, cb:(probe:unknown) => void) {
    if (channel !== PANEL_PROBE) throw Error("Unexpected subscription");
    listeners.add(cb); return () => listeners.delete(cb);
  }}, probe() {
    const offers:Offer[] = [];
    for (const cb of listeners) cb({offer:(b:Offer) => offers.push(b)});
    return offers;
  }};
}
export function prepare(b:Offer, ref:string) {
  b.snapshot(); // the bridge snapshots immediately before prepare
  return structuredClone(b.prepare({rev:1,actionRef:ref}));
}
export const apply = (b:Offer, plan:Plan) => b.apply(plan,new AbortController().signal,() => {});
