import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { apply, panelBus, prepare } from "../shared/panel-harness.ts";
import { plainTheme, renderRow, textResult, type RowFlags } from "../shared/render-harness.ts";

const testAgentDir = mkdtempSync(join(tmpdir(), "mcp-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
process.on("exit", () => rmSync(testAgentDir, { recursive: true, force: true }));

const { MCP_ENABLED_SNAPSHOT_ENV } = await import("./handoff.ts");
const { collectSubagentEnvironment } = await import("../subagent/environment.ts");
const { default: mcpExtension, MCP_ACTIONS, MCP_ENABLED_ENTRY } = await import("./index.ts");

interface Binding {
  probe: ReturnType<typeof panelBus>["probe"];
  tool: {
    name: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: Record<string, unknown>;
    execute: (...args: any[]) => Promise<{ content: Array<{ text: string }> }>;
    renderCall?: (args: any, theme: any, context: any) => { render(width: number): string[] };
    renderResult?: (result: any, options: any, theme: any, context: any) => { render(width: number): string[] };
  };
  commands: Map<string, { handler: (argStr: string, ctx: any) => Promise<void> }>;
  events: Map<string, (...args: any[]) => Promise<void>>;
  flags: Map<string, { description?: string; type: "boolean" | "string" }>;
  /** Session entries appended by the extension. */
  entries: SessionEntry[];
}

interface SessionEntry {
  type: string;
  customType?: string;
  data?: unknown;
}

const bindings: Binding[] = [];
const sessionDirs: string[] = [];
afterEach(async () => {
  try {
    for (const binding of bindings.splice(0).reverse()) {
      await binding.events.get("session_shutdown")?.({}, {});
    }
  } finally {
    for (const cwd of sessionDirs.splice(0)) rmSync(cwd, { recursive: true, force: true });
  }
});

type Authorize = Parameters<typeof mcpExtension>[1];
function bind(entries: SessionEntry[] = [], flagValues: Record<string, string | boolean> = {}, authorize?: Authorize): Binding {
  const bus = panelBus();
  const binding: Partial<Binding> = {
    probe: bus.probe,
    commands: new Map(),
    events: new Map(),
    flags: new Map(),
    entries,
  };
  const api = {
    events: bus.events,
    getCommands: () => [{name:"mcp",source:"extension",sourceInfo:{path:new URL("./index.ts",import.meta.url).pathname}}],
    registerTool(value: Binding["tool"]) {
      binding.tool = value;
    },
    registerCommand(name: string, command: { handler: (argStr: string, ctx: any) => Promise<void> }) {
      binding.commands!.set(name, command);
    },
    registerFlag(name: string, options: { description?: string; type: "boolean" | "string" }) {
      binding.flags!.set(name, options);
    },
    getFlag(name: string) {
      return flagValues[name];
    },
    on(event: string, handler: (...args: any[]) => Promise<void>) {
      binding.events!.set(event, handler);
    },
    appendEntry(customType: string, data?: unknown) {
      entries.push({ type: "custom", customType, data });
    },
  } as unknown as ExtensionAPI;
  mcpExtension(api, authorize);
  assert.ok(binding.tool, "the extension registers its MCP tool");
  bindings.push(binding as Binding);
  return binding as Binding;
}

const ui = {
  theme: plainTheme,
  setStatus() {},
};

function context(cwd: string, contextUi: object = ui, branch: () => readonly SessionEntry[] = () => []) {
  return {
    cwd,
    ui: contextUi,
    signal: undefined,
    sessionManager: { getBranch: branch },
  } as any;
}

interface PanelComponent {
  render(width: number): string[];
  handleInput(data: string): void;
}

function panelHarness() {
  let panel: PanelComponent | undefined;
  const notifications: Array<{ message: string; level: string }> = [];
  const panelUi = {
    ...ui,
    notify(message: string, level: string) {
      notifications.push({ message, level });
    },
    custom<T>(factory: (tui: { requestRender(): void }, theme: typeof plainTheme, keybindings: unknown, done: (value: T) => void) => PanelComponent) {
      return new Promise<T>((resolve) => {
        panel = factory({ requestRender() {} }, plainTheme, {}, resolve);
      });
    },
  };
  return {
    ui: panelUi,
    notifications,
    get panel() {
      assert.ok(panel, "the /mcp command opens a custom panel");
      return panel;
    },
  };
}

function writeServerConfig(cwd: string, names: string[]) {
  writeFileSync(
    join(cwd, ".mcp.json"),
    JSON.stringify({ mcpServers: Object.fromEntries(names.map((name) => [name, {}])) }),
  );
}

async function openPanel(binding: Binding, cwd: string) {
  const command = binding.commands.get("mcp");
  assert.ok(command, "the extension registers the /mcp command");
  const harness = panelHarness();
  const result = command.handler("", context(cwd, harness.ui));
  return { harness, result };
}

async function enableFirstServer(binding: Binding, cwd: string): Promise<void> {
  const panel = await openPanel(binding, cwd);
  panel.harness.panel.handleInput(" ");
  panel.harness.panel.handleInput("\x1b");
  await panel.result;
}

async function assertEnabledCount(binding: Binding, cwd: string, count: number, message?: string): Promise<void> {
  const status = await binding.tool.execute("id", { action: "status" }, undefined, undefined, context(cwd));
  assert.match(status.content[0].text, new RegExp(`MCP servers \\(${count}/\\d+ enabled\\)`), message);
}

// ---- schema validation helper ---------------------------------------------

function validate(binding: Binding, args: Record<string, unknown>) {
  return validateToolArguments(
    { name: "mcp", description: binding.tool.description, parameters: binding.tool.parameters } as any,
    { type: "toolCall" as const, id: "1", name: "mcp", arguments: args as any },
  );
}

function expectInvalid(binding: Binding, args: Record<string, unknown>, label: string) {
  assert.throws(() => validate(binding, args), (e) => e instanceof Error, `should reject: ${label}`);
}

describe("mcp index", () => {
  it("registers --mcp as a string-valued extension flag", () => {
    const binding = bind();
    const flag = binding.flags.get("mcp");
    assert.equal(flag?.type, "string");
    assert.match(flag?.description ?? "", /comma-separated/i);
  });

  it("uses explicit --mcp names over saved and inherited selections", async () => {
    const { cwd: parentCwd, binding: parent } = await session(["alpha", "bravo", "charlie"]);
    await enableFirstServer(parent, parentCwd);
    const inheritedEnvironment = collectSubagentEnvironment();
    assert.ok(inheritedEnvironment[MCP_ENABLED_SNAPSHOT_ENV], "parent provides a real enabled snapshot");
    const previous = process.env[MCP_ENABLED_SNAPSHOT_ENV];
    const entries: SessionEntry[] = [{
      type: "custom",
      customType: MCP_ENABLED_ENTRY,
      data: { version: 1, servers: [{ name: "alpha", identity: "saved" }] },
    }];
    const capture = panelHarness();
    try {
      process.env[MCP_ENABLED_SNAPSHOT_ENV] = inheritedEnvironment[MCP_ENABLED_SNAPSHOT_ENV];
      const { cwd, binding } = await session(
        ["alpha", "bravo", "charlie"],
        capture.ui,
        entries,
        { mcp: " bravo, missing,bravo " },
      );
      const status = (await binding.tool.execute("id", { action: "status" }, undefined, undefined, context(cwd))).content[0].text;

      assert.match(status, /MCP servers \(1\/3 enabled\)/);
      assert.match(status, /○ bravo\s+idle/);
      assert.match(status, /· alpha\s+off/);
      assert.match(status, /· charlie\s+off/);
      assert.deepEqual(capture.notifications, [
        { message: "mcp: --mcp skipped unknown server: missing", level: "warning" },
      ]);
      assert.equal(process.env[MCP_ENABLED_SNAPSHOT_ENV], undefined, "the overridden snapshot is still consumed");
    } finally {
      if (previous === undefined) delete process.env[MCP_ENABLED_SNAPSHOT_ENV];
      else process.env[MCP_ENABLED_SNAPSHOT_ENV] = previous;
    }
  });

  it("treats an explicit empty --mcp value as none, overriding a child snapshot", async () => {
    const { cwd: parentCwd, binding: parent } = await session(["saved", "inherited"]);
    await enableFirstServer(parent, parentCwd);
    const inheritedEnvironment = collectSubagentEnvironment();
    assert.ok(inheritedEnvironment[MCP_ENABLED_SNAPSHOT_ENV], "parent provides a real enabled snapshot");
    const previous = process.env[MCP_ENABLED_SNAPSHOT_ENV];
    try {
      process.env[MCP_ENABLED_SNAPSHOT_ENV] = inheritedEnvironment[MCP_ENABLED_SNAPSHOT_ENV];
      const savedEntries: SessionEntry[] = [{
        type: "custom",
        customType: MCP_ENABLED_ENTRY,
        data: { version: 1, servers: [{ name: "saved", identity: "saved" }] },
      }];
      const { cwd, binding } = await session(["saved", "inherited"], ui, savedEntries, { mcp: "" });
      const status = (await binding.tool.execute("id", { action: "status" }, undefined, undefined, context(cwd))).content[0].text;

      assert.match(status, /MCP servers \(0\/2 enabled\)/);
      assert.match(status, /· inherited\s+off/);
      assert.match(status, /· saved\s+off/);
      assert.equal(process.env[MCP_ENABLED_SNAPSHOT_ENV], undefined);
    } finally {
      if (previous === undefined) delete process.env[MCP_ENABLED_SNAPSHOT_ENV];
      else process.env[MCP_ENABLED_SNAPSHOT_ENV] = previous;
    }
  });

  it("native membership persists and updates the footer without opening a connection", async () => {
    const raw = JSON.stringify({mcpServers:{work:{url:"https://PRIVATE.invalid",bearerToken:"SECRET"}}});
    const counts: string[] = [];
    const {binding,ctx,entries,cwd} = await session(raw,{...ui,setStatus:(_:string,s:string) => counts.push(s)});
    ctx.mode = "rpc"; ctx.sessionManager.getLeafId = () => String(entries.length);
    await binding.events.get("session_start")!({},ctx);
    const [b] = binding.probe(); const row = () => b.snapshot().rows[0];
    assert.deepEqual(row().actions.map(a => a.key),[undefined,'R']);
    assert.deepEqual(row().actions.filter(a => a.direct).map(a => a.label),["Enable"]);
    const enable = prepare(b,row().actions[0].actionRef);
    assert.deepEqual(enable.review,{change:"Enable access to one MCP server: work",location:"Current session branch; connects only on demand"});
    assert.doesNotMatch(JSON.stringify([b.snapshot(),enable]),/SECRET|PRIVATE/);
    assert.equal(await apply(b,enable),"succeeded"); assert.equal(entries.length,1); assert.match(counts.at(-1)!,/1\/1/);
    const disable = prepare(b,row().actions[0].actionRef);
    writeFileSync(join(cwd,".mcp.json"),raw.replace("SECRET","CHANGED"));
    assert.equal(await apply(b,disable),"noChange"); assert.equal(entries.length,1);
  });

  for (const scenario of ['stdio restart','http restart','reauthorize','clear failed','auth failed','config changed during auth','reconnect failed'] as const) {
    it(`native recovery with private fakes: ${scenario}`,async t => {
      const {Manager} = await import('./manager.ts'); const {defaultAuthStorage} = await import('./auth-storage.ts');
      const restart = scenario.endsWith('restart'), trace:string[] = [];
      const def = scenario === 'stdio restart' ? {command:'NEVER_EXECUTED'} : {url:'https://PRIVATE.invalid',auth:'oauth',oauth:{clientSecret:'SECRET'}};
      let cwd = '';
      const host = await session(JSON.stringify({mcpServers:{work:def}}),ui,[],{},async () => {
        trace.push('private auth'); if (scenario === 'auth failed') throw Error('SECRET');
        if (scenario === 'config changed during auth') writeFileSync(join(cwd,'.mcp.json'),'{}');
      });
      cwd = host.cwd; host.ctx.mode='rpc'; host.ctx.sessionManager.getLeafId = () => String(host.entries.length);
      await host.binding.events.get('session_start')!({},host.ctx);
      t.mock.method(Manager.prototype,'disconnect',async () => { trace.push('disconnect'); });
      t.mock.method(Manager.prototype,'connect',async () => { trace.push('connect'); if (scenario === 'reconnect failed') throw Error('SECRET'); return []; });
      t.mock.method(defaultAuthStorage,'update',async () => {trace.push('clear'); if (scenario === 'clear failed') throw Error('SECRET');});
      const [b] = host.binding.probe(); const a = b.snapshot().rows[0].actions.find(a => a.key === (restart ? 'R' : 'A'))!;
      assert.ok(a && !a.direct && !a.disabledReason); const plan = prepare(b,a.actionRef);
      assert.deepEqual(trace,[]); assert.doesNotMatch(JSON.stringify([b.snapshot(),plan]),/SECRET|PRIVATE|NEVER_EXECUTED/);
      const result = await apply(b,plan);
      assert.deepEqual(trace,restart ? ['connect'] : scenario === 'clear failed' ? ['disconnect','clear'] :
        scenario === 'auth failed' || scenario === 'config changed during auth' ? ['disconnect','clear','private auth'] : ['disconnect','clear','private auth','connect']);
      assert.equal(result,restart || scenario === 'reauthorize' ? 'succeeded' : scenario === 'clear failed' ? 'unknown' : 'partial');
    });
  }

  it("notifies credential clearing failures on Shift+A without opening an auth loader", async () => {
    const { defaultAuthStorage } = await import("./auth-storage.ts");
    const originalUpdate = defaultAuthStorage.update;
    defaultAuthStorage.update = async () => { throw new Error("Keychain is locked"); };
    try {
      const { cwd, binding } = await session(JSON.stringify({ mcpServers: { secured: { url: "https://example.test/mcp", auth: "oauth" } } }));
      const panel = await openPanel(binding, cwd);
      const component = panel.harness.panel;
      component.handleInput("A");
      await panel.result;
      assert.deepEqual(panel.harness.notifications, [{ message: '"secured" credential clearing failed: Keychain is locked', level: "error" }]);
      assert.equal(panel.harness.panel, component, "no OAuth loader or network is started after clearing fails");
    } finally {
      defaultAuthStorage.update = originalUpdate;
    }
  });

  // ---- schema contract tests -----------------------------------------------

  describe("mcp schema", () => {
    it("exposes the hybrid schema and compatible root projection", () => {
      const binding = bind();
      const schema = binding.tool.parameters as Record<string, unknown>;
      const projection = {
        type: schema.type,
        properties: schema.properties,
        required: schema.required,
      };
      const props = projection.properties as Record<string, unknown>;

      assert.equal(projection.type, "object");
      assert.deepEqual(projection.required, ["action"]);
      assert.equal(schema.additionalProperties, false);
      for (const key of ["action", "server", "search", "regex", "tool", "args"]) {
        assert.ok(key in props, `root projection must contain "${key}"`);
      }
      assert.ok(!("connect" in props), "schema must not have 'connect' field");

      const actionSchema = props.action as Record<string, unknown>;
      assert.equal(actionSchema.type, "string");
      assert.deepEqual(
        [...(actionSchema.enum as string[])].sort(),
        [...MCP_ACTIONS].sort(),
        "action enum must match MCP_ACTIONS",
      );

      const anyOf = schema.anyOf as unknown[];
      assert.ok(Array.isArray(anyOf));
      assert.equal(anyOf.length, 5, "anyOf must have exactly 5 branches");
    });

    const validCases: Array<{ label: string; args: Record<string, unknown> }> = [
      { label: "status", args: { action: "status" } },
      { label: "list-tools", args: { action: "list-tools", server: "datadog" } },
      { label: "search-tools without regex", args: { action: "search-tools", search: "monitor" } },
      { label: "search-tools with regex:false", args: { action: "search-tools", search: "monitor", regex: false } },
      { label: "search-tools with regex:true", args: { action: "search-tools", search: "^mon", regex: true } },
      { label: "describe-tool", args: { action: "describe-tool", tool: "datadog_get_monitor" } },
      { label: "invoke-tool without args", args: { action: "invoke-tool", tool: "datadog_get_monitor" } },
      { label: "invoke-tool with args", args: { action: "invoke-tool", tool: "datadog_get_monitor", args: '{"id":123}' } },
    ];

    it("accepts valid canonical shapes", () => {
      const binding = bind();
      for (const { label, args } of validCases) {
        assert.doesNotThrow(() => validate(binding, args), `should accept: ${label}`);
      }
    });

    const invalidCases: Array<{ label: string; args: Record<string, unknown> }> = [
      { label: "legacy mcp({})", args: {} },
      { label: 'legacy mcp({server:"datadog"})', args: { server: "datadog" } },
      { label: 'legacy mcp({tool:"…"})', args: { tool: "datadog_get_monitor" } },
      { label: "unknown action: connect", args: { action: "connect" } },
      { label: "unknown action: auth-start", args: { action: "auth-start" } },
      { label: "unknown action: unknown", args: { action: "unknown" } },
      { label: "extra property on status", args: { action: "status", unknownField: "xyz" } },
      { label: "status + server", args: { action: "status", server: "datadog" } },
      { label: "status + search", args: { action: "status", search: "monitor" } },
      { label: "list-tools + search", args: { action: "list-tools", server: "datadog", search: "monitor" } },
      { label: "search-tools + server", args: { action: "search-tools", search: "monitor", server: "datadog" } },
      { label: "regex on invoke-tool", args: { action: "invoke-tool", tool: "datadog_get_monitor", regex: true } },
      { label: "args on describe-tool", args: { action: "describe-tool", tool: "datadog_get_monitor", args: '{"x":1}' } },
      { label: "args on search-tools", args: { action: "search-tools", search: "monitor", args: "{}" } },
      { label: "list-tools without server", args: { action: "list-tools" } },
      { label: "search-tools without search", args: { action: "search-tools" } },
      { label: "describe-tool without tool", args: { action: "describe-tool" } },
      { label: "invoke-tool without tool", args: { action: "invoke-tool" } },
      { label: "args as object instead of string", args: { action: "invoke-tool", tool: "datadog_get_monitor", args: { id: 123 } as any } },
    ];

    it("rejects invalid, legacy, and cross-action shapes", () => {
      const binding = bind();
      for (const { label, args } of invalidCases) expectInvalid(binding, args, label);
    });
  });

  // ---- prompt contract tests -----------------------------------------------

  describe("mcp prompt", () => {
    it("exposes canonical actions, configured servers, and recovery guidance", async () => {
      const server = "prompt server (raw)";
      const { binding } = await session([server]);

      const description = binding.tool.description;
      const guidelines = (binding.tool.promptGuidelines ?? []).join("\n");
      const snippet = binding.tool.promptSnippet ?? "";
      const prompt = [description, guidelines, snippet].join("\n");

      for (const action of MCP_ACTIONS) {
        assert.ok(prompt.includes(action), `action "${action}" must appear in prompt surfaces`);
      }
      for (const form of [/action:\s*"status"/, /action:\s*"search-tools"/, /action:\s*"invoke-tool"/]) {
        assert.match(prompt, form, "prompt must show canonical action calls");
      }
      for (const form of [/mcp\(\{connect/, /auth-start/, /auth-complete/]) {
        assert.doesNotMatch(prompt, form, "prompt must not advertise lifecycle actions");
      }

      assert.match(guidelines, /automatic|implicit/i);
      assert.match(guidelines, /\/mcp|Shift\+[AR]/i);
      assert.match(snippet, /Configured MCP servers:/);
      assert.ok(snippet.includes(server));
      assert.doesNotMatch(snippet, /connect|auth-start|auth-complete/);
    });
  });

  // ---- config load failure tests ---------------------------------------------

  describe("mcp config", () => {
    const globalConfigPath = join(testAgentDir, "mcp.json");

    function capturingUi() {
      const notifications: Array<{ message: string; level: string }> = [];
      return {
        ui: { ...ui, notify: (message: string, level: string) => notifications.push({ message, level }) },
        notifications,
      };
    }

    const configCases: Array<{
      label: string;
      global?: string;
      project: string;
      expectWarning: RegExp;
      expectServers: string[];
    }> = [
      {
        label: "corrupt global config warns and still loads project servers",
        global: '{ "mcpServers": { "global-srv": {} }',
        project: JSON.stringify({ mcpServers: { "project-srv": {} } }),
        expectWarning: /failed to read .*mcp\.json/,
        expectServers: ["project-srv"],
      },
      {
        label: "corrupt project config warns and still loads global servers",
        global: JSON.stringify({ mcpServers: { "global-srv": {} } }),
        project: "{ not json",
        expectWarning: /failed to read .*\.mcp\.json/,
        expectServers: ["global-srv"],
      },
      {
        label: "non-object server entry warns, remaining entries still load",
        project: JSON.stringify({ mcpServers: { "bad": null, "good": {} } }),
        expectWarning: /invalid server entry "bad" in .*\.mcp\.json: expected an object/,
        expectServers: ["good"],
      },
    ];

    for (const { label, global, project, expectWarning, expectServers } of configCases) {
      it(label, async () => {
        try {
          if (global !== undefined) writeFileSync(globalConfigPath, global);
          const capture = capturingUi();
          const { execute } = await session(project, capture.ui);

          assert.equal(capture.notifications.length, 1, "exactly one warning is surfaced");
          assert.equal(capture.notifications[0].level, "warning");
          assert.match(capture.notifications[0].message, /^mcp: /);
          assert.match(capture.notifications[0].message, expectWarning);

          const status = await execute({ action: "status" });
          for (const name of expectServers) {
            assert.match(status.content[0].text, new RegExp(`\\b${name}\\b`), `server "${name}" must still load`);
          }
        } finally {
          rmSync(globalConfigPath, { force: true });
        }
      });
    }

    it("surfaces no warning when config files are valid or absent", async () => {
      const capture = capturingUi();
      const { execute } = await session(["clean-srv"], capture.ui);

      assert.deepEqual(capture.notifications, []);
      const status = await execute({ action: "status" });
      assert.match(status.content[0].text, /clean-srv/);
    });
  });

  // ---- dispatch / render tests ---------------------------------------------

  describe("mcp dispatch", () => {
    const dispatchCases: Array<{
      label: string;
      args: Record<string, unknown>;
      expected: RegExp[];
      rejects?: boolean;
    }> = [
      { label: "status returns server list", args: { action: "status" }, expected: [/MCP servers/] },
      {
        label: "search-tools reports no matches for disabled servers",
        args: { action: "search-tools", search: "anything" },
        expected: [/No enabled servers|No tools match/],
      },
      {
        label: "list-tools reports an unknown server",
        args: { action: "list-tools", server: "nonexistent" },
        expected: [/Unknown server "nonexistent"/],
      },
      {
        label: "describe-tool reports an unknown tool and search hint",
        args: { action: "describe-tool", tool: "nonexistent_tool" },
        expected: [/not found/, /action:\s*"search-tools"/],
      },
      {
        label: "invoke-tool throws for an unknown tool with search hint",
        args: { action: "invoke-tool", tool: "nonexistent_tool" },
        expected: [/not found/, /search-tools/],
        rejects: true,
      },
    ];

    for (const { label, args, expected, rejects } of dispatchCases) {
      it(label, async () => {
        const { execute } = await session(["some-server"]);

        if (rejects) {
          await assert.rejects(() => execute(args), (e: Error) => {
            for (const matcher of expected) assert.match(e.message, matcher);
            return true;
          });
        } else {
          const text = (await execute(args)).content[0].text;
          for (const matcher of expected) assert.match(text, matcher);
        }
      });
    }
  });

  // ---- render contract tests -----------------------------------------------
  describe("mcp render", () => {
    function render(args: Record<string, unknown>, result: { text: string; details?: unknown } | undefined, flags: RowFlags = {}) {
      return renderRow(bind().tool, args, result && textResult(result.text, result.details), flags);
    }

    const cases: Array<[string, Record<string, unknown>, { text: string; details?: unknown }, string]> = [
      ["status", { action: "status" }, { text: "a\nb" }, "mcp ✓ status → 2 lines"],
      ["list-tools", { action: "list-tools", server: "myserver" }, { text: "tool_a" }, "mcp ✓ list myserver → 1 line"],
      ["search-tools", { action: "search-tools", search: "monitor", regex: true }, { text: "" }, 'mcp ✓ search "monitor" regex → 0 lines'],
      ["describe-tool", { action: "describe-tool", tool: "svc_get_x" }, { text: "schema" }, "mcp ✓ describe svc_get_x → 1 line"],
      [
        "invoke-tool with args",
        { action: "invoke-tool", tool: "svc_get_x", args: '{\n  "n": 1\n}' },
        { text: "done", details: { server: "svc", tool: "get_x" } },
        'mcp ✓ call svc_get_x { "n": 1 } → svc · 1 line',
      ],
      ["invoke-tool without args", { action: "invoke-tool", tool: "svc_get_x", args: "{}" }, { text: "done" }, "mcp ✓ call svc_get_x → 1 line"],
    ];

    for (const [label, args, result, title] of cases) {
      it(`collapsed rows are one title line: ${label}`, () => {
        assert.deepEqual(render(args, result), { title, body: [] });
      });
    }

    it("keeps params on failure and reveals the error only when expanded", () => {
      const args = { action: "invoke-tool", tool: "svc_get_x", args: '{"n":1}' };
      const failure = { text: 'Tool "svc_get_x" not found.' };
      assert.deepEqual(render(args, failure, { isError: true }), { title: 'mcp ✗ call svc_get_x {"n":1}', body: [] });
      assert.deepEqual(render(args, failure, { isError: true, expanded: true }).body, ['Tool "svc_get_x" not found.']);
    });

    it("reveals only the result text when expanded, since the title already carries params", () => {
      const { title, body } = render({ action: "list-tools", server: "myserver" }, { text: "tool_a\ntool_b" }, { expanded: true });
      assert.equal(title, "mcp ✓ list myserver → 2 lines");
      assert.deepEqual(body, ["tool_a", "tool_b"]);
    });

    it("renders rows whose arguments are still streaming", () => {
      for (const [args, want] of [
        [{}, /^mcp [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] …$/],
        [{ action: "list-tools" }, /^mcp [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] list$/],
        [{ action: "invoke-tool" }, /^mcp [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] call$/],
      ] as const) {
        assert.match(render(args, undefined, { isPartial: true }).title, want);
      }
    });

    it("shows a running spinner with no body until the call settles", () => {
      const { title, body } = render({ action: "status" }, undefined, { isPartial: true });
      assert.match(title, /^mcp [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] status$/);
      assert.deepEqual(body, []);
    });
  });

  // ---- lifecycle/broker tests (preserved from prior plan) -------------------

  it("keeps enabled servers isolated between extension factory bindings", async () => {
    const { cwd, binding: parent, ctx } = await session(["session-isolation-test"]);
    const child = bind();
    const childStart = child.events.get("session_start");
    assert.ok(childStart);
    await childStart({}, ctx);

    await enableFirstServer(parent, cwd);
    await assertEnabledCount(parent, cwd, 1);
    await assertEnabledCount(child, cwd, 0);
  });

  it("filters servers from immediate printable input and toggles the selected match", async () => {
    const { cwd, binding, execute } = await session(["alpha", "bravo", "charlie"]);

    const { harness, result } = await openPanel(binding, cwd);
    assert.match(harness.panel.render(78).join("\n"), /filter: █/);

    harness.panel.handleInput("r");
    harness.panel.handleInput("\x1b[B");
    assert.match(harness.panel.render(78).join("\n"), /▸ · charlie/);
    harness.panel.handleInput("\x1b[A");
    assert.match(harness.panel.render(78).join("\n"), /▸ · bravo/);
    harness.panel.handleInput("\x1b[B");
    harness.panel.handleInput(" ");
    assert.match(harness.panel.render(78).join("\n"), /▸ ○ charlie/);

    let rendered = harness.panel.render(78).join("\n");
    assert.match(rendered, /filter: r█/);
    assert.match(rendered, /bravo/);
    assert.match(rendered, /charlie/);
    assert.doesNotMatch(rendered, /alpha/);

    harness.panel.handleInput("\x7f");
    harness.panel.handleInput("\x1b[114u"); // Kitty CSI-u plain "r"
    harness.panel.handleInput("a");
    rendered = harness.panel.render(78).join("\n");
    assert.match(rendered, /filter: ra█/);
    assert.match(rendered, /bravo/);
    assert.doesNotMatch(rendered, /charlie/);

    harness.panel.handleInput("z");
    rendered = harness.panel.render(78).join("\n");
    assert.match(rendered, /No matching MCP servers\./);
    harness.panel.handleInput(" ");
    harness.panel.handleInput("R");
    harness.panel.handleInput("A");
    assert.match(harness.panel.render(78).join("\n"), /No matching MCP servers\./);

    harness.panel.handleInput("\x1b");
    await result;
    const status = await execute({ action: "status" });
    assert.match(status.content[0].text, /MCP servers \(1\/\d+ enabled\)/);
  });

  it("uses shifted R and A for restart and reauthentication", async () => {
    const { cwd: restartCwd, binding: restartBinding, execute } = await session(["restartable"]);

    const restartPanel = await openPanel(restartBinding, restartCwd);
    restartPanel.harness.panel.handleInput("r");
    assert.match(restartPanel.harness.panel.render(78).join("\n"), /filter: r█/);
    restartPanel.harness.panel.handleInput("R");
    assert.match(restartPanel.harness.panel.render(78).join("\n"), /connecting…/);
    restartPanel.harness.panel.handleInput("\x1b");
    await restartPanel.result;
    const restartStatus = await execute({ action: "status" });
    assert.match(restartStatus.content[0].text, /MCP servers \(1\/\d+ enabled\)/);

    const { cwd: authCwd, binding: authBinding } = await session(["authable"]);

    const authPanel = await openPanel(authBinding, authCwd);
    for (const key of "authable") authPanel.harness.panel.handleInput(key);
    assert.match(authPanel.harness.panel.render(78).join("\n"), /filter: authable█/);
    authPanel.harness.panel.handleInput("A");
    await authPanel.result;
    assert.deepEqual(authPanel.harness.notifications, [
      { message: '"authable" is not an HTTP/OAuth server.', level: "warning" },
    ]);
  });

  it("adds a fresh enabled-server snapshot to every child launch environment", async () => {
    const { cwd, binding: parent } = await session(["handoff-server"]);
    await enableFirstServer(parent, cwd);

    const launchEnvironments = [collectSubagentEnvironment(), collectSubagentEnvironment()];

    const snapshots = launchEnvironments.map((environment) =>
      JSON.parse(environment[MCP_ENABLED_SNAPSHOT_ENV]) as { version: number; servers: Array<{ name: string }> },
    );
    assert.deepEqual(snapshots.map((snapshot) => snapshot.servers.map((server) => server.name)), [
      ["handoff-server"],
      ["handoff-server"],
    ]);
  });

  it("consumes a real child snapshot and rejects a same-name config hash mismatch", async () => {
    const { cwd: parentCwd, binding: parent } = await session(["matching-server"]);
    await enableFirstServer(parent, parentCwd);
    const environment = collectSubagentEnvironment();
    const serialized = environment[MCP_ENABLED_SNAPSHOT_ENV];
    assert.ok(serialized, "enabled parent emits its real config identity");

    const previous = process.env[MCP_ENABLED_SNAPSHOT_ENV];
    try {
      process.env[MCP_ENABLED_SNAPSHOT_ENV] = serialized;
      const matching = await session(["matching-server"]);
      await assertEnabledCount(matching.binding, matching.cwd, 1, "same config in a different directory inherits");
      assert.equal(process.env[MCP_ENABLED_SNAPSHOT_ENV], undefined, "handoff is removed after consumption");

      const savedEntries: SessionEntry[] = [{
        type: "custom",
        customType: MCP_ENABLED_ENTRY,
        data: { version: 1, servers: [{ name: "matching-server", identity: "saved" }] },
      }];
      process.env[MCP_ENABLED_SNAPSHOT_ENV] = serialized;
      const changed = await session(
        JSON.stringify({ mcpServers: { "matching-server": { command: "changed" } } }),
        ui,
        savedEntries,
      );
      await assertEnabledCount(changed.binding, changed.cwd, 0, "same-name hash mismatch rejects snapshot without saved-state fallback");
      assert.equal(process.env[MCP_ENABLED_SNAPSHOT_ENV], undefined, "mismatched handoff is consumed");
    } finally {
      if (previous === undefined) delete process.env[MCP_ENABLED_SNAPSHOT_ENV];
      else process.env[MCP_ENABLED_SNAPSHOT_ENV] = previous;
    }
  });

  describe("mcp session persistence", () => {
    /** Start a fresh extension binding on an existing session, as /reload or a resume does. */
    async function resume(cwd: string, entries: SessionEntry[]) {
      const harness = panelHarness();
      const binding = bind(entries);
      await binding.events.get("session_start")!({}, context(cwd, harness.ui, () => entries));
      return { binding, notifications: harness.notifications };
    }

    it("records changes once and restores the enabled set on reload", async () => {
      const { cwd, binding, entries } = await session(["alpha", "bravo"]);
      await enableFirstServer(binding, cwd);
      await enableFirstServer(binding, cwd); // disable again
      await enableFirstServer(binding, cwd); // re-enable
      const unchanged = await openPanel(binding, cwd);
      unchanged.harness.panel.handleInput("\x1b");
      await unchanged.result;
      assert.equal(entries.length, 3, "each change is recorded once; closing without changes records nothing");

      const reloaded = await resume(cwd, entries);
      await assertEnabledCount(reloaded.binding, cwd, 1);
      assert.deepEqual(reloaded.notifications, []);
    });

    const configChanges: Array<{ label: string; config: Record<string, unknown>; enabled: number; warning?: RegExp }> = [
      { label: "keeps a server whose configuration changed", config: { alpha: { command: "changed" } }, enabled: 1 },
      { label: "warns about a server that is no longer configured", config: { bravo: {} }, enabled: 0, warning: /no longer configured: alpha/ },
    ];
    for (const { label, config, enabled, warning } of configChanges) {
      it(label, async () => {
        const { cwd, binding, entries } = await session(["alpha"]);
        await enableFirstServer(binding, cwd);
        writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: config }));

        const reloaded = await resume(cwd, entries);
        await assertEnabledCount(reloaded.binding, cwd, enabled);
        const warnings = reloaded.notifications.filter((n) => n.level === "warning").map((n) => n.message);
        if (warning) assert.ok(warnings.some((m) => warning.test(m)), `expected warning, got ${JSON.stringify(warnings)}`);
        else assert.deepEqual(warnings, []);
      });
    }

    it("follows the active branch when navigating the session tree", async () => {
      const entries: SessionEntry[] = [];
      let branch: SessionEntry[] = entries;
      const { cwd, binding } = await session(["alpha"], ui, entries);
      await enableFirstServer(binding, cwd);
      const tree = binding.events.get("session_tree")!;

      branch = [];
      await tree({}, context(cwd, ui, () => branch));
      await assertEnabledCount(binding, cwd, 0, "a branch without a record has everything off");

      await tree({}, context(cwd, ui, () => entries));
      await assertEnabledCount(binding, cwd, 1, "returning to the branch restores its record");
    });

    it("prefers a parent agent handoff over the session record", async () => {
      const { cwd, binding: parent, entries } = await session(["alpha", "bravo"]);
      await enableFirstServer(parent, cwd); // records alpha
      const handoff = { version: 1, servers: [] };
      const previous = process.env[MCP_ENABLED_SNAPSHOT_ENV];
      try {
        process.env[MCP_ENABLED_SNAPSHOT_ENV] = JSON.stringify(handoff);
        const child = await resume(cwd, entries);
        await assertEnabledCount(child.binding, cwd, 0);
      } finally {
        if (previous === undefined) delete process.env[MCP_ENABLED_SNAPSHOT_ENV];
        else process.env[MCP_ENABLED_SNAPSHOT_ENV] = previous;
      }
    });
  });

  it("rejected Shift+R restart renders the error until the display timeout", async () => {
    // This test exercises the R1 bug: 'finally' previously called busy.delete(name)
    // immediately, erasing the catch-block error before it could render.
    const { mock } = await import("node:test");
    // Server with no command or url — connect rejects immediately (no I/O).
    const { cwd, binding } = await session(["fail-server"]);

    // Mock setTimeout so the 4-second display cleanup timer never fires for real.
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { harness, result } = await openPanel(binding, cwd);

      // Filter to "fail" so that only "fail-server" is visible and focused.
      // Without the filter, any globally-configured server (e.g. atlassian)
      // would be focused first, and Shift+R would attempt to connect that one.
      for (const ch of "fail") harness.panel.handleInput(ch);
      assert.match(harness.panel.render(78).join("\n"), /fail-server/);

      // Shift+R triggers restart; status shows "connecting…" synchronously.
      harness.panel.handleInput("R");
      assert.match(harness.panel.render(78).join("\n"), /connecting…/);

      // Flush microtasks: the invalid-server rejection propagates through the
      // async chain (no real I/O), so a handful of Promise yields is enough.
      for (let i = 0; i < 12; i++) await Promise.resolve();

      // After the failure the error must be visible (not cleared by finally).
      assert.match(
        harness.panel.render(78).join("\n"),
        /✗/,
        "failed restart must show error in panel",
      );

      // Advance the mock clock past the 4-second display window.
      mock.timers.tick(4001);

      // Error should now be cleared by the scheduled cleanup.
      assert.doesNotMatch(
        harness.panel.render(78).join("\n"),
        /✗/,
        "error clears after the display timeout",
      );

      harness.panel.handleInput("\x1b");
      await result;
    } finally {
      mock.timers.reset();
    }
  });

});

async function session(
  config: string[] | string,
  contextUi: object = ui,
  entries: SessionEntry[] = [],
  flagValues: Record<string, string | boolean> = {},
  authorize?: Authorize,
) {
  const cwd = mkdtempSync(join(tmpdir(), "mcp-session-"));
  sessionDirs.push(cwd);
  if (typeof config === "string") writeFileSync(join(cwd, ".mcp.json"), config);
  else writeServerConfig(cwd, config);
  const binding = bind(entries, flagValues, authorize);
  const ctx = context(cwd, contextUi, () => entries);
  const start = binding.events.get("session_start");
  assert.ok(start, "the extension registers session_start");
  await start({}, ctx);
  const execute = (args: Record<string, unknown>) => binding.tool.execute("id", args, undefined, undefined, ctx);
  return { cwd, binding, ctx, execute, entries };
}
