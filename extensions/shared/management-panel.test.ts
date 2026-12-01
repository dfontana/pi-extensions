import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerPanel, type Model } from "./management-panel.ts";
import { apply, panelBus, prepare } from "./panel-harness.ts";

describe("shared management-panel", () => {
  it("scopes typed plans to a live producer and offers only its exact resolved extension entry", async () => {
    const bus = panelBus(),
      entry = "/reviewed/entry.ts";
    const cmd = (name: string, path: string) => ({ name, source: "extension", sourceInfo: { path } });
    let commands = [cmd("stock:1", "/elsewhere.ts"), cmd("stock:2", entry)],
      total = 0,
      reads = 0,
      privateRevision = "1";
    const pi = { events: bus.events, getCommands: () => commands } as unknown as ExtensionAPI;
    const session = () =>
      offerPanel(pi, "stock", "file://" + entry, (): Model => {
        reads++;
        return {
          title: "Fixture",
          revision: privateRevision,
          rows: [],
          actions: [
            {
              actionRef: "one",
              label: "Apply",
              review: {change:"Enable the fixture", location:"Current session"},
              run() {
                total++;
                return "succeeded";
              },
            },
          ],
        };
      });
    const first = session(),
      second = session();
    const ctx = (mode: string) => ({ mode, sessionManager: {getLeafId: () => null} }) as ExtensionContext;
    first.ready(ctx("tui"));
    assert.deepEqual(bus.probe(), []);
    first.ready(ctx("rpc"));
    assert.deepEqual(bus.probe(), [], "never infer a suffixed invocation");
    commands = [cmd("stock", entry)];
    const [b] = bus.probe();
    assert.equal(b, bus.probe()[0]);
    assert.equal(b.invocation, "stock");
    assert.equal(reads, 0);
    assert.throws(() => prepare(b, "__proto__"));
    const plan = prepare(b, "one");
    second.ready(ctx("rpc"));
    const other = bus.probe()[1];
    assert.equal(other.validate(plan), false);
    commands = [cmd("stock", entry), cmd("stock", "/other.ts")];
    assert.deepEqual(bus.probe(), []);
    commands = [cmd("stock", entry)];
    b.snapshot(); privateRevision = "2";
    assert.throws(() => b.prepare({rev:1,actionRef:'one'}));
    assert.equal(await apply(b, plan), "noChange");
    const livePlan = prepare(other, "one");
    first.dispose();
    assert.deepEqual(bus.probe(), [other]);
    assert.equal(await apply(other, livePlan), "succeeded");
    assert.equal(total, 1);
    second.dispose();
    assert.equal(other.validate(livePlan), false);
  });
});
