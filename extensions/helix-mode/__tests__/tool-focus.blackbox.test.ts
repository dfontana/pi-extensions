import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import { initTheme, ToolExecutionComponent, type ExtensionAPI, type ExtensionUIContext, type ToolRendererResolver, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component, type TUI } from "@earendil-works/pi-tui";

import builtinRows from "../../builtin-rows/index.ts";
import { attachToolFocus, resetToolFocus } from "../../shared/tool-focus.ts";
import { resultText } from "../../shared/tool-row.ts";
import helix from "../index.ts";
import { createEditor, enterNormal, Keys, press, stripAnsiAndCursor, typeText } from "./test-harness.js";

let row: ToolRenderers;
builtinRows({
  registerToolRenderer(resolve: ToolRendererResolver) {
    row = resolve("read", () => ({
      renderCall: () => new Container(),
      renderResult: (result) => new Text(resultText(result), 0, 0),
    }))!;
  },
} as unknown as ExtensionAPI);

function startHelix(mode: "tui" | "print", getToolsExpanded: () => boolean) {
  const events = new Map<string, (event: { type: string; reason: string }, ctx: unknown) => void>();
  helix({ on: events.set.bind(events), registerCommand() {} } as unknown as ExtensionAPI);
  let factory: ReturnType<ExtensionUIContext["getEditorComponent"]>;
  const ctx = { mode, ui: {
    getToolsExpanded,
    getEditorComponent: () => factory,
    setEditorComponent: (value: typeof factory) => { if (mode === "tui") factory = value; },
  } };
  events.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
  return { factory, shutdown: () => events.get("session_shutdown")!({ type: "session_shutdown", reason: "resume" }, ctx) };
}

/** Real Pi rows: renderer state and result components persist across paints. */
function transcript(tui: TUI, ids: string[], outputLines = 1) {
  const document = new Container();
  const replace = (ids: string[]) => {
    document.clear();
    for (const id of ids) {
      const component = new ToolExecutionComponent("read", id, { path: id }, { outputPad: 0 }, row, tui, process.cwd());
      const text = Array.from({ length: outputLines }, (_, i) => `${id} output ${i + 1}`).join("\n");
      component.updateResult({ content: [{ type: "text", text }], isError: false });
      document.addChild(component);
    }
  };
  let globallyExpanded = false;
  const setExpanded = (expanded: boolean) => {
    globallyExpanded = expanded;
    for (const child of document.children) if (child instanceof ToolExecutionComponent) child.setExpanded(expanded);
  };
  const lines = () => document.render(80).map((line) => stripAnsiAndCursor(line).trimEnd());
  const click = (index: number) => {
    const row = document.children[index] as ToolExecutionComponent;
    const lines = row.render(80);
    const y = lines.findIndex((line) => stripAnsiAndCursor(line).includes("read ✓"));
    assert.ok(row.handleMouse({ type: "click", button: "left", x: 1, y, screenX: 1, screenY: y,
      width: 80, height: lines.length, shift: false, alt: false, ctrl: false })?.handled);
  };
  replace(ids);
  return { document, replace, setExpanded, click, getExpanded: () => globallyExpanded, lines, content: () => lines().filter(Boolean) };
}

function setup(ids: string[], options: { fullscreen?: boolean; rows?: number; outputLines?: number } = {}) {
  const fullscreenMode = options.fullscreen ?? true;
  let doc: ReturnType<typeof transcript> | undefined;
  const session = startHelix("tui", () => doc?.getExpanded() ?? false);
  const { editor, tui } = createEditor({
    factory: session.factory,
    rows: options.rows ?? 24,
    keybindings: { "app.interrupt": { defaultKeys: "escape" } },
  });
  const mounted = doc = transcript(tui as unknown as TUI, ids, options.outputLines);
  const dock: Component = { render: () => ["", "", ""], invalidate() {} };
  const scrolls: number[] = [];
  const viewport = (options.rows ?? 24) - 3;
  // Clamps like pi's ScrollView: never past the start or the last full page.
  const fullscreen = {
    viewportTop: 0,
    scrollBy(lines: number) {
      scrolls.push(lines);
      const max = Math.max(0, mounted.lines().length - viewport);
      fullscreen.viewportTop = Math.max(0, Math.min(max, fullscreen.viewportTop + lines));
    },
  };
  Object.assign(tui, {
    children: [doc.document, dock],
    terminal: { columns: 80, rows: options.rows ?? 24 },
  });
  // pi swaps renderers behind one stable TUI reference; only fullscreen can scroll.
  const setMode = (mode: "fullscreen" | "regular") => {
    const target = tui as unknown as Record<string, unknown>;
    target.mode = mode;
    if (mode === "fullscreen") {
      Object.defineProperty(tui, "viewportTop", { get: () => fullscreen.viewportTop, configurable: true });
      target.scrollBy = fullscreen.scrollBy;
    } else {
      delete target.viewportTop;
      delete target.scrollBy;
    }
  };
  setMode(fullscreenMode ? "fullscreen" : "regular");
  let submitted: string | undefined;
  editor.onSubmit = (text) => {
    submitted = text;
  };
  return { editor, tui: tui as unknown as TUI, doc, scrolls, fullscreen, setMode, submitted: () => submitted, shutdown: session.shutdown };
}

const selected = (lines: string[]) => lines.filter((line) => line.startsWith("▶ ")).map((line) => line.slice(2));

describe("helix-mode tool-focus", () => {
  before(() => initTheme("dark"));
  afterEach(() => resetToolFocus());

  it("moves the selection with , and . starting from the most recent row and clamping at the ends", () => {
    const { editor, doc } = setup(["a", "b", "c"]);
    enterNormal(editor);

    const steps: Array<[string, string]> = [
      [".", "read ✓ c"],
      [",", "read ✓ b"],
      [",", "read ✓ a"],
      [",", "read ✓ a"],
      [".", "read ✓ b"],
    ];
    for (const [key, expected] of steps) {
      press(editor, key);
      assert.deepEqual(selected(doc.lines()), [expected], `after ${key}`);
    }
    assert.equal(editor.getText(), "", "navigation keys never insert text");
  });

  it("toggles only the selected row with Enter and submits normally without a selection", () => {
    const { editor, doc, submitted } = setup(["a", "b"]);
    typeText(editor, "hello");
    enterNormal(editor);

    press(editor, ",", "\r");
    assert.deepEqual(doc.content(), ["read ✓ a", "▶ read ✓ b", "b output 1"]);
    assert.equal(submitted(), undefined, "Enter toggles instead of submitting while a row is selected");

    press(editor, "\r");
    assert.deepEqual(doc.content(), ["read ✓ a", "▶ read ✓ b"]);

    press(editor, Keys.escape, "\r");
    assert.equal(submitted(), "hello");
  });

  it("keeps each override independent of other rows and Ctrl+O", () => {
    const { editor, doc } = setup(["a", "b", "c"]);
    enterNormal(editor);
    press(editor, ".", ",", "\r", Keys.escape); // Expand b only.
    assert.deepEqual(doc.content(), ["read ✓ a", "read ✓ b", "b output 1", "read ✓ c"]);

    doc.setExpanded(true); // Pi's Ctrl+O updates each mounted component.
    press(editor, ".", "\r", Keys.escape); // Collapse c only.
    assert.deepEqual(doc.content(), ["read ✓ a", "a output 1", "read ✓ b", "b output 1", "read ✓ c"]);
    doc.setExpanded(false);
    assert.deepEqual(doc.content(), ["read ✓ a", "read ✓ b", "b output 1", "read ✓ c"]);
    doc.setExpanded(true);
    doc.click(1);
    assert.deepEqual(doc.content(), ["read ✓ a", "a output 1", "read ✓ b", "read ✓ c"]);
    doc.click(1);
    assert.deepEqual(doc.content(), ["read ✓ a", "a output 1", "read ✓ b", "b output 1", "read ✓ c"]);
  });

  it("drops the old selection on transcript replacement and owning session shutdown", () => {
    const { editor, doc, tui, submitted, shutdown } = setup(["a"]);
    typeText(editor, "draft");
    enterNormal(editor);
    press(editor, ".", "\r");
    assert.deepEqual(doc.content(), ["▶ read ✓ a", "a output 1"]);

    doc.replace(["a"]); // A shared branch call ID is rendered into a new component.
    press(editor, "\r");
    assert.equal(submitted(), "draft");
    assert.deepEqual(doc.content(), ["read ✓ a"]);
    press(editor, ".", "\r");
    assert.deepEqual(doc.content(), ["▶ read ✓ a", "a output 1"]);

    startHelix("print", () => false).shutdown();
    assert.deepEqual(selected(doc.lines()), ["read ✓ a"]);
    shutdown();
    press(editor, ".");
    assert.deepEqual(selected(doc.lines()), []);
    attachToolFocus(tui, doc.getExpanded);
    press(editor, ".");
    assert.deepEqual(selected(doc.lines()), ["read ✓ a"]);
  });

  it("clears the selection with Escape and only then lets Escape reach the app", () => {
    const { editor, doc } = setup(["a"]);
    let interrupts = 0;
    editor.onEscape = () => {
      interrupts++;
    };
    enterNormal(editor);
    press(editor, ".", Keys.escape);
    assert.deepEqual(selected(doc.lines()), []);
    assert.equal(interrupts, 0);

    press(editor, Keys.escape);
    assert.equal(interrupts, 1);
  });

  it("leaves , . and Enter alone in Insert mode and when there are no tool rows", () => {
    const { editor, doc } = setup(["a"]);
    typeText(editor, "x,.");
    assert.equal(editor.getText(), "x,.");
    assert.deepEqual(selected(doc.lines()), []);

    const empty = setup([]);
    typeText(empty.editor, "hi");
    enterNormal(empty.editor);
    press(empty.editor, ".", "\r");
    assert.equal(empty.submitted(), "hi");
  });

  it("scrolls the selected row's title to the top of the fullscreen transcript", () => {
    const ids = Array.from({ length: 30 }, (_, i) => `r${i}`);
    // 24 rows minus a 3-line dock leaves a 21-line viewport.
    const { editor, doc, fullscreen } = setup(ids, { rows: 24, outputLines: 3 });
    enterNormal(editor);
    const titleLine = (id: string) => doc.lines().findIndex((line) => line === `▶ read ✓ ${id}`);

    press(editor, ".");
    assert.deepEqual(selected(doc.lines()), ["read ✓ r29"]);
    assert.equal(fullscreen.viewportTop, doc.lines().length - 21, "the last rows cannot scroll past the end");

    for (let i = 0; i < 23; i++) press(editor, ",");
    assert.equal(fullscreen.viewportTop, titleLine("r6"));

    press(editor, "\r");
    assert.equal(fullscreen.viewportTop, titleLine("r6"), "a toggled row stays at the top");
    assert.equal(doc.lines()[fullscreen.viewportTop + 1], "r6 output 1");

    press(editor, ",");
    assert.equal(fullscreen.viewportTop, titleLine("r5"));
    press(editor, ".");
    assert.equal(fullscreen.viewportTop, titleLine("r6"));
  });

  it("is inactive outside fullscreen and resumes with the same selection when fullscreen returns", () => {
    const { editor, doc, setMode, scrolls, submitted } = setup(["a", "b"]);
    let interrupts = 0;
    editor.onEscape = () => {
      interrupts++;
    };
    typeText(editor, "hi");
    enterNormal(editor);
    press(editor, ".");
    assert.deepEqual(selected(doc.lines()), ["read ✓ b"]);

    setMode("regular");
    const scrollsBefore = scrolls.length;
    assert.deepEqual(selected(doc.lines()), [], "no marker outside fullscreen");
    press(editor, ",", Keys.escape);
    assert.equal(interrupts, 1, "Escape reaches the app");
    assert.equal(scrolls.length, scrollsBefore, "nothing scrolls outside fullscreen");
    assert.equal(editor.getText(), "hi", ", is swallowed like any unbound Normal key");

    setMode("fullscreen");
    assert.deepEqual(selected(doc.lines()), ["read ✓ b"], "the selection survives the round trip");
    press(editor, ",");
    assert.deepEqual(selected(doc.lines()), ["read ✓ a"]);

    setMode("regular");
    press(editor, "\r");
    assert.equal(submitted(), "hi", "Enter submits outside fullscreen");
  });
});
