import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import marketplace from "./index.ts";
import { apply, panelBus, prepare } from "../shared/panel-harness.ts";

interface BoundExtension {
  probe: ReturnType<typeof panelBus>["probe"];
  handlers: Map<string, (...args: any[]) => unknown>;
  command: { handler: (...args: any[]) => Promise<void> };
  execCalls: number;
  customCalls: number;
  notifications: string[];
  statuses: string[];
}

function writeConfig(cwd: string, value: unknown): void {
  mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
  writeFileSync(join(cwd, CONFIG_DIR_NAME, "marketplace-config.json"), JSON.stringify(value));
}

function bind(exec: (...args: any[]) => Promise<unknown>): BoundExtension {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let command: BoundExtension["command"] | undefined;
  let execCalls = 0;
  let customCalls = 0;
  const notifications: string[] = [];
  const statuses: string[] = [];

  const bus = panelBus();
  const pi = {
    events: bus.events,
    getCommands: () => [{name:"marketplace",source:"extension",sourceInfo:{path:new URL("./index.ts",import.meta.url).pathname}}],
    on(event: string, handler: (...args: any[]) => unknown) {
      handlers.set(event, handler);
    },
    registerCommand(_name: string, options: BoundExtension["command"]) {
      command = options;
    },
    exec(...args: any[]) {
      execCalls += 1;
      return exec(...args);
    },
  } as unknown as ExtensionAPI;

  marketplace(pi);

  assert.ok(command);
  return {
    probe: bus.probe,
    handlers,
    command,
    get execCalls() {
      return execCalls;
    },
    get customCalls() {
      return customCalls;
    },
    set customCalls(value: number) {
      customCalls = value;
    },
    notifications,
    statuses,
  } as BoundExtension;
}

function context(cwd: string, mode: "tui" | "rpc", bound: BoundExtension) {
  return {
    cwd,
    mode,
    sessionManager: {getLeafId: () => null},
    ui: {
      notify: (message: string) => bound.notifications.push(message),
      setStatus: (_id: string, status: string) => bound.statuses.push(status),
      custom: async () => {
        bound.customCalls += 1;
        throw new Error("custom UI should not be called in this test");
      },
    },
  };
}

describe("claude-marketplace index", () => {
  let agentDir: string;
  let previousAgentDir: string | undefined;

  beforeEach(() => {
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    agentDir = mkdtempSync(join(tmpdir(), "claude-marketplace-index-agent-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterEach(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  });

  test("native visibility changes only the reviewed definition, never a shadowed global fallback", async () => {
    const cwd = join(agentDir,"project"), global = join(agentDir,"marketplace-config.json");
    const local = join(cwd,CONFIG_DIR_NAME,"marketplace-config.json");
    const cfg = {marketplaces:[{name:"local",source:"/private/fixture",plugins:["one"]}], unrelated:"preserved"};
    writeConfig(cwd,cfg); writeFileSync(global,JSON.stringify(cfg));
    const bound = bind(async () => { throw Error("Unexpected process"); });
    await bound.handlers.get("session_start")!({},context(cwd,"rpc",bound));
    const [b] = bound.probe();
    assert.deepEqual(b.snapshot().rows.map(r => r.label),["local","one"]);
    assert.doesNotMatch(JSON.stringify(b.snapshot()),/private\/fixture/);
    const action = () => {
      const choices = b.snapshot().rows[1].actions;
      assert.deepEqual(choices.map(a => a.direct),[true]);
      return prepare(b,choices[0].actionRef);
    };
    const hide = action(); assert.deepEqual(hide.review,{change:"Disable one plugin: one",location:"Project marketplace config (reload manually): local"});
    assert.equal(await apply(b,hide),"succeeded");
    assert.deepEqual(JSON.parse(readFileSync(local,"utf8")),{...cfg,marketplaces:[{...cfg.marketplaces[0],disabledPlugins:["one"]}]});
    assert.equal(await apply(b,action()),"succeeded");
    assert.deepEqual(JSON.parse(readFileSync(local,"utf8")),cfg);
    const stale = action(); rmSync(local); assert.equal(await apply(b,stale),"noChange");
    assert.equal(readFileSync(global,"utf8"),JSON.stringify(cfg)); assert.equal(action().review.location,"Global marketplace config (reload manually): local");
    assert.equal(bound.execCalls,0);
  });

  test('remote R on either row runs the reviewed updater; a config change after fetch prevents reset', async () => {
    const cwd = join(agentDir,'project'), dest = join(agentDir,'marketplace-cache','catalog'), source = 'https://PRIVATE.invalid/repo';
    const config = {marketplaces:[{name:'catalog',source,plugins:['one']}],updateIntervalHours:0}; writeConfig(cwd,config);
    mkdirSync(join(dest,'.git'),{recursive:true}); writeFileSync(join(dest,'.git/config'),'fixture'); writeFileSync(join(dest,'.git/HEAD'),'ref: refs/heads/main');
    const calls:string[] = []; let drift = false;
    const bound = bind(async (_,args:string[]) => {
      calls.push(args[0]); if (args[0] === 'fetch') writeFileSync(join(dest,'.git/FETCH_HEAD'),'fixture');
      if (args[0] === 'fetch' && drift) writeConfig(cwd,{...config,marketplaces:[{...config.marketplaces[0],branch:'changed'}]});
      return {code:0,killed:false,stdout:args[1] === '--absolute-git-dir' ? join(dest,'.git') : args[0] === 'rev-parse' ? dest : args[0] === 'remote' ? source : '',stderr:''};
    });
    await bound.handlers.get('session_start')!({},context(cwd,'rpc',bound)); await new Promise(r => setImmediate(r));
    const [b] = bound.probe(); const plan = (i:number) => {
      const a = b.snapshot().rows[i].actions.find(a => a.key === 'R')!; assert.ok(!a.direct && !a.disabledReason);
      return prepare(b,a.actionRef);
    };
    const p = plan(0); assert.equal(calls.length,0); assert.match(p.review.change,/hard-reset/); assert.doesNotMatch(JSON.stringify(p),/PRIVATE/);
    assert.equal(await apply(b,p),'succeeded'); assert.deepEqual(calls.filter(x => x==='fetch'||x==='reset'),['fetch','reset']);
    calls.length=0; drift = true; assert.equal(await apply(b,plan(1)),'partial'); assert.ok(!calls.includes('reset'));
  });

  test('attached plugin row uses Space for membership and shifted R for its marketplace',async () => {
    const cwd=join(agentDir,'project'), dest = join(agentDir,'marketplace-cache','catalog'); mkdirSync(dest,{recursive:true});
    writeConfig(cwd,{marketplaces:[{name:'catalog',source:'https://example.invalid/repo',plugins:['one']}],updateIntervalHours:0});
    const calls:string[]=[]; const bound=bind(async (_,args:string[]) => {calls.push(args[0]); return {code:0,killed:false,stderr:'',stdout:''};});
    const ctx = context(cwd,'tui',bound); await bound.handlers.get('session_start')!({},ctx); await new Promise(r => setImmediate(r));
    const saved = () => JSON.parse(readFileSync(join(cwd,CONFIG_DIR_NAME,'marketplace-config.json'),'utf8')).marketplaces[0].disabledPlugins;
    await bound.command.handler('',{...ctx,ui:{...ctx.ui,custom:async (factory:any) => {
      const view=factory({requestRender(){}},{},{},()=>{});
      try { view.handleInput('\u001b[B'); view.handleInput('\r'); view.handleInput('U'); view.handleInput('r');
        assert.equal(saved(),undefined); assert.deepEqual(calls,[]); view.handleInput(' '); assert.deepEqual(saved(),['one']);
        view.handleInput('R'); await new Promise(r => setImmediate(r)); assert.deepEqual(calls,['fetch','reset']);
      } finally {view.dispose();} return true;
    }}});
  });

  test("defers config and clone startup until session_start and uses its cwd", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "claude-marketplace-index-cwd-"));
    let releaseClone!: () => void;
    const cloneStarted = new Promise<void>((resolve) => {
      releaseClone = resolve;
    });
    const bound = bind(async (_command: string, args: string[]) => {
      assert.equal(args[0], "clone");
      await cloneStarted;
      const root = join(agentDir, "marketplace-cache", "remote");
      mkdirSync(join(root, ".claude-plugin"), { recursive: true });
      mkdirSync(join(root, "plugin", "skills"), { recursive: true });
      writeFileSync(
        join(root, ".claude-plugin", "marketplace.json"),
        JSON.stringify({ plugins: [{ name: "plugin", source: "./plugin" }] }),
      );
      return { stdout: "", stderr: "", code: 0, killed: false };
    });
    writeConfig(cwd, {
      marketplaces: [{ name: "remote", source: "https://example.test/marketplace.git", plugins: ["plugin"] }],
      updateIntervalHours: 0,
    });

    assert.equal(bound.execCalls, 0, "factory must not start a clone");
    const sessionStart = bound.handlers.get("session_start");
    const resourcesDiscover = bound.handlers.get("resources_discover") as
      | ((event: unknown, ctx: unknown) => Promise<{ skillPaths?: string[] }>)
      | undefined;
    assert.ok(sessionStart);
    assert.ok(resourcesDiscover);

    await sessionStart({}, context(cwd, "rpc", bound));
    assert.equal(bound.execCalls, 1, "session_start should start the configured clone");

    let discovered = false;
    const discovery = resourcesDiscover({}, context(cwd, "rpc", bound)).then((result) => {
      discovered = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(discovered, false, "resource discovery waits for the initial clone");

    releaseClone();
    const result = await discovery;
    assert.deepEqual(result, {
      skillPaths: [join(agentDir, "marketplace-cache", "remote", "plugin", "skills")],
    });

    rmSync(cwd, { recursive: true, force: true });
  });

  test("does not open the marketplace UI outside TUI mode", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "claude-marketplace-index-cwd-"));
    writeConfig(cwd, {
      marketplaces: [{ name: "local", source: join(cwd, "marketplace"), plugins: ["plugin"] }],
    });
    const bound = bind(async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    const sessionStart = bound.handlers.get("session_start");
    assert.ok(sessionStart);

    await sessionStart({}, context(cwd, "rpc", bound));
    await bound.command.handler("", context(cwd, "rpc", bound));

    assert.equal(bound.customCalls, 0);
    assert.deepEqual(bound.notifications, ["The marketplace manager is only available in TUI mode."]);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("uses CONFIG_DIR_NAME in the setup message", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "claude-marketplace-index-cwd-"));
    const bound = bind(async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    const sessionStart = bound.handlers.get("session_start");
    assert.ok(sessionStart);

    await sessionStart({}, context(cwd, "tui", bound));
    await bound.command.handler("", context(cwd, "tui", bound));

    assert.match(bound.notifications[0] ?? "", new RegExp(`${CONFIG_DIR_NAME}/marketplace-config\\.json`));
    assert.equal(bound.customCalls, 0);
    rmSync(cwd, { recursive: true, force: true });
  });
});
