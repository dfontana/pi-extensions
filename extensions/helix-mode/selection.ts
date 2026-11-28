/**
 * selection.ts — SelectionState type and pure helper functions for helix-mode.
 *
 * No Pi or TUI dependencies — only imports from buffer.ts.
 * All functions are purely functional and unit-testable in isolation.
 *
 * A selection is the pair (anchor, head) where:
 *   - anchor is the fixed end established when selection begins
 *   - head   is the moving end (tracks the current cursor position)
 *
 * Either end can be the textually earlier position. All normalisation helpers
 * compute start ≤ end from the pair regardless of direction.
 */

import { selectionRange, linesInRange } from "./buffer.js";

// ─── Type ────────────────────────────────────────────────────────────────────

/**
 * A selection has a fixed anchor and a moving head.
 * The textually earlier position may be either anchor or head.
 */
export interface SelectionState {
  anchor: { line: number; col: number };
  head:   { line: number; col: number };
}

// ─── Factory helpers ─────────────────────────────────────────────────────────

/**
 * Create a zero-width (collapsed) selection at a single cursor position.
 * anchor === head. Used when entering select mode.
 */
export function selectionFromCursor(
  cursor: { line: number; col: number },
): SelectionState {
  return { anchor: cursor, head: cursor };
}

/**
 * Create a selection from an explicit anchor and head.
 * Either end may be textually earlier.
 */
export function makeSelection(
  anchor: { line: number; col: number },
  head:   { line: number; col: number },
): SelectionState {
  return { anchor, head };
}

// ─── Normalisation helpers ────────────────────────────────────────────────────

/**
 * Return {start, end} as inclusive linear offsets with start <= end.
 * Equivalent to: selectionRange(lines, sel.anchor, sel.head)
 */
export function normalizeRange(
  lines: string[],
  sel: SelectionState,
): { start: number; end: number } {
  return selectionRange(lines, sel.anchor, sel.head);
}

// ─── Query helpers ────────────────────────────────────────────────────────────

/**
 * True when anchor and head map to different offsets (non-zero-width selection).
 * Distinguishes "user made a selection" from "entered select mode but hasn't moved."
 */
export function isNonEmpty(
  lines: string[],
  sel: SelectionState,
): boolean {
  const { start, end } = normalizeRange(lines, sel);
  return start !== end;
}

/**
 * Number of characters covered by the selection (inclusive, minimum 1).
 * Replaces the inline `end - start + 1` pattern.
 */
export function selectionCharCount(
  lines: string[],
  sel: SelectionState,
): number {
  const { start, end } = normalizeRange(lines, sel);
  return end - start + 1;
}

/**
 * Line range (inclusive) covered by the selection.
 * Replaces the pattern: linesInRange(text, range.start, range.end)
 * where range came from normalizeRange / selectionRange.
 */
export function selectionLineRange(
  text: string,
  lines: string[],
  sel: SelectionState,
): { firstLine: number; lastLine: number };
export function selectionLineRange(
  text: string,
  range: { start: number; end: number },
): { firstLine: number; lastLine: number };
export function selectionLineRange(
  text: string,
  linesOrRange: string[] | { start: number; end: number },
  sel?: SelectionState,
): { firstLine: number; lastLine: number } {
  let start: number, end: number;
  if (Array.isArray(linesOrRange)) {
    ({ start, end } = normalizeRange(linesOrRange, sel!));
  } else {
    ({ start, end } = linesOrRange);
  }
  return linesInRange(text, start, end);
}
