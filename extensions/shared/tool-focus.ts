/**
 * Keyboard focus for compact tool rows: select one row, toggle it on its own,
 * and scroll it to the top of the transcript. Fullscreen only: regular mode
 * cannot scroll the terminal, and pi's redraw of an off-screen change jumps it
 * to the bottom, so there the keys fall through and no marker is drawn.
 *
 * pi loads every extension with its own module cache, so each extension that
 * imports this file gets a separate copy. Only the editor's selection and
 * transient probe state live on globalThis under a versioned symbol; expansion
 * overrides and widths belong to the host's per-row renderer state.
 *
 * pi gives extensions no handle to the transcript's rows or their positions, so
 * the editor locates rows with a probe: it renders the transcript document once
 * with probing enabled, each tool-row title prefixes its line with an invisible
 * marker carrying its toolCallId, and the marker line indexes give both the
 * rows' order and their line offsets. Probe output never reaches the terminal.
 *
 * Toggling a row stores an explicit expanded or collapsed state for that row.
 * Ctrl+O still changes the default for rows without an override.
 */

import type { Component, TUI } from "@earendil-works/pi-tui";

const STATE = Symbol.for("pi-extensions.tool-focus.v2");
const PROBE_PREFIX = "\x1b]7777;pi-tool-focus=";
const PROBE_SUFFIX = "\x07";
/** Delay before re-scrolling once pi has laid out a frame with the new content. */
const RETRY_SCROLL_MS = 50;

/** Row-local identity and settings; holding this record never retains a component. */
export interface ToolRowFocus {
  override?: boolean;
  width?: number;
  hostExpanded?: boolean;
  defaultExpanded?: boolean;
}

interface ProbedRow {
  row: ToolRowFocus;
  width: number;
  invalidate: () => void;
}

interface FocusState {
  selected?: ToolRowFocus;
  tui?: TUI;
  getToolsExpanded?: () => boolean;
  probe?: Map<string, ProbedRow>;
}

const root = globalThis as Record<symbol, unknown>;

function focus(): FocusState {
  return (root[STATE] ??= {}) as FocusState;
}

/** Drop the editor's TUI and selection when the editor is uninstalled. */
export function resetToolFocus(tui?: TUI): void {
  if (!tui || focus().tui === tui) delete root[STATE];
}

// ---- row side ---------------------------------------------------------------

export function toolRowFocus(state: { toolRowFocus?: ToolRowFocus }): ToolRowFocus {
  return (state.toolRowFocus ??= {});
}

/** The row's effective expansion, with pi's own expansion state as a fallback. */
export function toolRowExpanded(state: { toolRowFocus?: ToolRowFocus }, expanded: boolean): boolean {
  const row = toolRowFocus(state);
  const defaultExpanded = focus().getToolsExpanded?.();
  // Pi updates this row's flag for both a click and Ctrl+O. Only a click
  // should toggle an existing override.
  if (row.override !== undefined && row.hostExpanded !== expanded &&
      (defaultExpanded === undefined || row.defaultExpanded === defaultExpanded)) {
    row.override = !row.override;
  }
  row.hostExpanded = expanded;
  row.defaultExpanded = defaultExpanded;
  return row.override ?? expanded;
}

/** Selected rows show a marker only while the editor's TUI is fullscreen. */
export function isToolRowSelected(row: ToolRowFocus): boolean {
  const state = focus();
  return state.selected === row && state.tui !== undefined && isFullscreen(state.tui);
}

/** Only borrow redraw callbacks from titles in the current transcript probe. */
export function toolRowRendered(
  id: string | undefined,
  row: ToolRowFocus,
  width: number,
  invalidate: () => void,
): string {
  if (id === undefined) return "";
  const probe = focus().probe;
  if (!probe) {
    row.width = width;
    return "";
  }
  probe.set(id, { row, width, invalidate });
  return `${PROBE_PREFIX}${id}${PROBE_SUFFIX}`;
}

// ---- editor side ------------------------------------------------------------

/**
 * Register the editor's TUI. pi hands editors a stable reference that follows
 * regular/fullscreen switches, so the feature turns itself off in regular mode
 * and back on in fullscreen, keeping the selection in between.
 */
export function attachToolFocus(tui: TUI, getToolsExpanded: () => boolean): void {
  root[STATE] = { tui, getToolsExpanded } satisfies FocusState;
}

/** Only fullscreen can scroll to a row, so tool focus is inactive otherwise. */
function isFullscreen(tui: TUI): boolean {
  const scrollable = tui as unknown as ScrollableTui;
  return scrollable.mode === "fullscreen" && typeof scrollable.scrollBy === "function";
}

/** The subset of pi's fullscreen TUI used for scrolling. */
interface ScrollableTui {
  mode?: string;
  viewportTop?: number;
  scrollBy?: (lines: number) => void;
}

interface LocatedRow extends ProbedRow {
  line: number;
}

const PROBE_PATTERN = new RegExp(`${escapeRegExp(PROBE_PREFIX)}([^\\x07]*)${escapeRegExp(PROBE_SUFFIX)}`);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * pi mounts the transcript document as the TUI's first child in both regular
 * and fullscreen mode. Missing or unrenderable children locate nothing.
 */
function transcript(tui: TUI): Component | undefined {
  const children = (tui as { children?: Component[] }).children;
  return Array.isArray(children) ? children[0] : undefined;
}

function terminalColumns(tui: TUI): number {
  return Math.max(1, (tui as { terminal?: { columns?: number } }).terminal?.columns ?? 80);
}

function locateRows(tui: TUI): LocatedRow[] {
  let located: LocatedRow[] = [];
  const document = transcript(tui);
  if (!document) return located;

  const state = focus();
  const columns = terminalColumns(tui);
  // Match the last painted width: fullscreen may reserve a scrollbar column.
  for (const width of columns > 1 ? [columns, columns - 1] : [columns]) {
    located = [];
    const probe = (state.probe = new Map<string, ProbedRow>());
    try {
      document.render(width).forEach((line, index) => {
        const id = PROBE_PATTERN.exec(line)?.[1];
        if (id === undefined) return;
        const row = probe.get(id);
        if (!row) return;
        probe.delete(id);
        located.push({ ...row, line: index });
      });
    } catch {
      // A component that cannot render outside a frame leaves nothing to select.
    } finally {
      state.probe = undefined;
    }
    const sample = located.find(({ row }) => row.width !== undefined);
    if (sample === undefined || sample.row.width === sample.width) break;
  }
  return located;
}

/** Scroll the fullscreen transcript so the row's title line is the top line. */
function scrollToTop(tui: TUI, row: ToolRowFocus, retry = true): void {
  const scrollable = tui as unknown as ScrollableTui;
  const top = scrollable.viewportTop;
  if (typeof top !== "number" || typeof scrollable.scrollBy !== "function") return;
  // Re-probe: the selection marker and expansion change line offsets.
  const line = locateRows(tui).find((located) => located.row === row)?.line;
  if (line === undefined || line === top) return;
  scrollable.scrollBy(line - top);
  // pi clamps to the last frame's content height, so a row that just expanded
  // near the end may only reach the top once the next frame lays it out.
  if (retry && scrollable.viewportTop !== line) {
    setTimeout(() => {
      const current = focus();
      if (current.selected === row && current.tui && isFullscreen(current.tui)) scrollToTop(current.tui, row, false);
    }, RETRY_SCROLL_MS).unref?.();
  }
}

/**
 * Move the selection to the previous (-1) or next (+1) tool row. With no live
 * selection, both directions start at the most recent row. Returns whether a
 * row is selected afterwards.
 */
export function moveToolSelection(tui: TUI, direction: -1 | 1): boolean {
  const state = focus();
  if (state.tui !== tui || !isFullscreen(tui)) return false;
  const order = locateRows(tui);
  if (order.length === 0) return false;

  const current = order.findIndex(({ row }) => row === state.selected);
  const index = current < 0 ? order.length - 1 : Math.max(0, Math.min(order.length - 1, current + direction));
  const next = order[index];
  state.selected = next.row;
  if (current >= 0 && current !== index) order[current].invalidate();
  next.invalidate();
  scrollToTop(tui, next.row);
  return true;
}

/** Toggle the selected row's expansion. Returns false when nothing is selected. */
export function toggleSelectedTool(tui: TUI): boolean {
  const state = focus();
  if (state.tui !== tui || !isFullscreen(tui) || !state.selected) return false;
  const selected = locateRows(tui).find(({ row }) => row === state.selected);
  if (!selected) return false;
  selected.row.override = !(selected.row.override ?? selected.row.hostExpanded);
  selected.invalidate();
  scrollToTop(tui, selected.row);
  return true;
}

/**
 * Clear the selection. Returns false when no row is selected, or the selected
 * row is no longer in the transcript, so the key can fall through.
 */
export function clearToolSelection(tui: TUI): boolean {
  const state = focus();
  if (state.tui !== tui || !isFullscreen(tui) || !state.selected) return false;
  const selected = locateRows(tui).find(({ row }) => row === state.selected);
  state.selected = undefined;
  if (!selected) return false;
  selected.invalidate();
  return true;
}
