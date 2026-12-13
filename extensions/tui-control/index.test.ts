import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { resultText } from "../shared/tool-row.ts";
import tuiControl from "./index.ts";

const realZmx = { skip: spawnSync("sh", ["-c", "command -v zmx"]).status !== 0 && "zmx not installed" };

function plugin(t: TestContext, cwd = process.cwd()) {
  const tools = new Map<string, ToolDefinition>();
  let shutdown!: () => Promise<void>;
  tuiControl({
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    on(event: string, handler: typeof shutdown) { if (event === "session_shutdown") shutdown = handler; },
  } as unknown as ExtensionAPI);
  t.after(shutdown);
  const ctx = { mode: "rpc", cwd } as ExtensionToolContext;
  async function call(name: string, args = {}, signal?: AbortSignal) {
    return resultText(await tools.get(name)!.execute("call", args, signal, undefined, ctx));
  }
  return { call, shutdown };
}

function environment(t: TestContext, overrides: NodeJS.ProcessEnv) {
  const previous = process.env;
  process.env = { ...previous, ...overrides };
  t.after(() => { process.env = previous; });
}

describe("tui-control", () => {
  test("needs zmx only on open and rejects unowned IDs", async (t) => {
    environment(t, { PATH: "/no-binaries" });
    const { call } = plugin(t);
    assert.match(await call("tui_list"), /no live sessions/i);
    for (const name of ["tui_read", "tui_send", "tui_close"]) {
      await assert.rejects(call(name, { id: "../outside", text: "hello" }), /unknown.*session/i);
    }
    await assert.rejects(call("tui_open", { command: "sh" }), /zmx on PATH/);
    assert.match(await call("tui_list"), /no live sessions/i);
  });

  test("drives a full-screen prompt over RPC with literal waits, text, Enter and named keys", realZmx, async (t) => {
    const { call } = plugin(t);
    const id = await call("tui_open", { command: String.raw`
      printf '\033[?1049hName\033[Cplease? '
      IFS= read -r name
      IFS= read -r key
      sleep 0.1
      [ "$key" = "$(printf '\033[B')" ] && printf 'Down: %s\n' "$name"
      read -r done
    ` });
    assert.equal(await call("tui_list"), id);
    assert.match(await call("tui_read", { id, until: "Name please?", ansi: true }), /\\x1b/);
    await assert.rejects(call("tui_read", { id, until: "Name.*", timeout_ms: 100 }), /timed out/i);
    await assert.rejects(call("tui_read", { id, until: "never" }, AbortSignal.abort()), { name: "AbortError" });
    await call("tui_send", { id, text: "$HOME\\test", enter: true, keys: ["Down", "Enter"] });
    assert.ok((await call("tui_read", { id, until: "Down:" })).includes("Down: $HOME\\test"));
    await call("tui_close", { id });
    await assert.rejects(call("tui_read", { id }), /unknown.*session/i);
  });

  test("isolates sessions from inherited ZMX settings and other agents, then cleans up on shutdown", realZmx, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "test-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const outside = join(cwd, "outside");
    environment(t, { ZMX_DIR: outside, ZMX_SESSION: "user", ZMX_SESSION_PREFIX: "user-", TMPDIR: "x".repeat(150) });
    const a = plugin(t, cwd), b = plugin(t, cwd);
    const first = await a.call("tui_open", { command: 'echo "$ZMX_DIR" > dir; echo "ready:$ZMX_SESSION"; read -r x' });
    const second = await b.call("tui_open", { command: "echo ready; read -r x" });
    await a.call("tui_read", { id: first, until: `ready:${first}` });
    const dir = readFileSync(join(cwd, "dir"), "utf8").trim();
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(existsSync(outside), false);
    assert.equal(await a.call("tui_list"), first);
    await assert.rejects(a.call("tui_close", { id: second }), /unknown.*session/i);
    await a.shutdown();
    assert.equal(existsSync(dir), false);
    assert.match(await b.call("tui_read", { id: second }), /ready/);
    await b.call("tui_send", { id: second, enter: true });
    await t.waitFor(async () => assert.match(await b.call("tui_list"), /no live sessions/i));
  });
});
