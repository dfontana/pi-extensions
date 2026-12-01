# Optional native panels

Demi discovers panels offered by extensions already loaded in the selected RPC session. No owner configuration is required. Ordinary Pi handlers work as before, and discovery does not execute a command.

```ts
// In the producer's command entry module; use its URL, not the helper's.
const panel = offerPanel(pi, "inventory", import.meta.url, ctx => readInventory(ctx));
pi.on("session_start", async (_, ctx) => { await restore(ctx); panel.ready(ctx); });
pi.on("session_shutdown", () => panel.dispose());
```

`readInventory` returns a `Model` with title, rows, optional actions, and a revision digest covering private inputs (not just labels). Reuse the same rows and desired transitions as your interactive command. A choice has an `actionRef`, label, local `run`, and two display-safe fields in the private Prepare result: `change` says exactly what will happen, including how many items are affected; `location` says where. For example: `{change: "Remove 3 completed tasks", location: "Todo list on the current branch"}`. At most one reversible primary choice per row may bind Space with `direct: true`; omit it for destructive choices and all panel-level actions. A row or panel-level choice may advertise `key` as one uppercase ASCII letter (for example `R` or `A`). Pressing Space or the advertised shifted shortcut runs that action through private Prepare/Apply without a confirmation prompt. Do not use host-reserved keys or duplicate a shortcut available on the same selected row; panel-level shortcuts apply to every row. `plain` bounds public text; do not pass credentials, URLs, paths, or raw errors to it.

The synchronous `demi:panel:probe:v1` offer must match a unique Pi catalogue command by its exact invocation and defining entry path. The helper does not infer suffixes or match path aliases. Reads and prepares do no work. The host handles branch fences and plan lifetime; the helper rechecks private material before dispatch. Keep workflows that cannot honor those checks in interactive Pi. These bindings have been tested synthetically, not end to end.
