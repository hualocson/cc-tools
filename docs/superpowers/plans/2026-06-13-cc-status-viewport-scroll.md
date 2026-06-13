# cc-status Viewport Scroll Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `cc-status` render only the slice of the session table that fits the terminal, with a window that follows the cursor (scrolloff margin), frozen column-header/footer chrome, sticky group headers, and a scroll-position indicator — so the monitor stays correct and navigable at any session count and terminal height.

**Architecture:** One new pure, exported, unit-tested function `viewport()` computes the visible `DisplayLine[]` slice and the new `scrollTop` from the cursor position. `renderFrame` is reduced to a thin renderer of an already-sliced `DisplayLine[]` (and stops emitting a trailing newline on its last line, which otherwise scrolls the terminal). `render()` becomes the orchestrator: it reads `OUT.rows`, computes the body height from the live footer length, calls `viewport()`, persists `scrollTop` in `state`, and appends a scroll indicator. The selectable `Row[]`, `moveCursor`, `cursorPane`, `jump`, `preview`, and `send` are untouched.

**Tech Stack:** TypeScript run directly by Bun (no build step, no deps). `bun:test` for the pure-function unit tests. ANSI escape sequences for the TUI.

**Design spec:** `docs/superpowers/specs/2026-06-13-cc-status-viewport-scroll-design.md`

**Before starting:** work on a feature branch.

```bash
git checkout -b feat/cc-status-viewport
```

---

## File structure

- `bin/cc-status.ts` — all changes live here:
  - **new** `viewport(display, cursorIdx, bodyHeight, prevScrollTop, margin)` pure fn (Task 1)
  - **new** `scrollIndicator(first, last, total)` pure fn (Task 4)
  - **new** constant `SCROLLOFF = 1`
  - **changed** `renderFrame` signature + body (Task 2)
  - **changed** `render()` orchestration + `state.scrollTop` (Task 3, 4)
- `tests/cc-status.test.ts` — new tests for `viewport`/`scrollIndicator`; migrate the 5 existing `renderFrame` tests to pass `DisplayLine[]` (Task 1, 2, 4).

`src/claude-tmux.ts` and the selection/navigation/delivery code are **not** touched.

---

## Task 1: Add the `viewport()` pure function

**Files:**
- Modify: `bin/cc-status.ts` (add `viewport` after `buildDisplay`, around line 212)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts`. First extend the import block to include `viewport` and the `DisplayLine` type:

```ts
import {
  buildDisplay,
  buildRows,
  formatHeader,
  formatRow,
  renderFrame,
  trackIdle,
  truncateMiddle,
  stripBranchPrefix,
  fitSessionLabel,
  viewport,
  type DisplayLine,
  type Row,
} from "../bin/cc-status.ts";
```

Then add these tests (the `row` helper already exists in this file):

```ts
// Build a flat (ungrouped) display of N rows with pane ids %0..%N-1.
const flatDisplay = (n: number): DisplayLine[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: "row" as const,
    row: row({ paneId: `%${i}`, label: `s${i}`, session: `s${i}` }),
    grouped: false,
  }));

test("viewport: short list fits entirely, no scroll", () => {
  const d = flatDisplay(3);
  const { scrollTop, visible } = viewport(d, 0, 5, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(3);
});

test("viewport: list exactly the body height does not scroll", () => {
  const d = flatDisplay(5);
  const { scrollTop, visible } = viewport(d, 4, 5, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(5);
});

test("viewport: cursor at the top keeps scrollTop at 0", () => {
  const { scrollTop } = viewport(flatDisplay(20), 0, 5, 0, 1);
  expect(scrollTop).toBe(0);
});

test("viewport: scrolloff scrolls one row early", () => {
  // bodyHeight 5, margin 1: moving the cursor to index 4 scrolls before the edge.
  const { scrollTop } = viewport(flatDisplay(20), 4, 5, 0, 1);
  expect(scrollTop).toBe(1);
});

test("viewport: cursor at the bottom pins the window to the end", () => {
  const d = flatDisplay(10);
  const { scrollTop, visible } = viewport(d, 9, 5, 0, 1);
  expect(scrollTop).toBe(5); // clamped to max top (10 - 5)
  expect(visible).toHaveLength(5);
  expect((visible[4] as { row: Row }).row.paneId).toBe("%9");
});

test("viewport: tiny window degrades the margin and still shows the cursor", () => {
  const d = flatDisplay(8);
  const { scrollTop, visible } = viewport(d, 5, 2, 0, 1);
  // effective margin = min(1, floor((2-1)/2)) = 0
  expect(scrollTop).toBe(4);
  const ids = visible.map((v) => (v as { row: Row }).row.paneId);
  expect(ids).toContain("%5"); // cursor row is on screen
});

test("viewport: scrollTop is re-clamped down when the list shrinks", () => {
  const { scrollTop } = viewport(flatDisplay(4), 0, 5, 5, 1);
  expect(scrollTop).toBe(0);
});

// A grouped display: header + 3 children (w1..w3), then 2 flat rows.
const groupedDisplay = (): DisplayLine[] => [
  { kind: "header", session: "bp#710", count: 3, busy: 0, waiting: 0 },
  { kind: "row", row: row({ paneId: "%1", windowIndex: "1" }), grouped: true },
  { kind: "row", row: row({ paneId: "%2", windowIndex: "2" }), grouped: true },
  { kind: "row", row: row({ paneId: "%3", windowIndex: "3" }), grouped: true },
  { kind: "row", row: row({ paneId: "%4", session: "solo", label: "solo" }), grouped: false },
  { kind: "row", row: row({ paneId: "%5", session: "zeta", label: "zeta" }), grouped: false },
];

test("viewport: orphaned grouped child gets a sticky header", () => {
  // scrollTop lands on index 2 (a grouped child); its header at index 0 is off-screen.
  const { scrollTop, visible } = viewport(groupedDisplay(), 3, 3, 2, 1);
  expect(scrollTop).toBe(2);
  expect(visible[0].kind).toBe("header");
  expect((visible[0] as { session: string }).session).toBe("bp#710");
  expect(visible).toHaveLength(3); // sticky header + (bodyHeight - 1) sliced lines
});

test("viewport: a visible header is not duplicated by a sticky header", () => {
  const { scrollTop, visible } = viewport(groupedDisplay(), 0, 3, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible[0].kind).toBe("header");
  expect(visible[1].kind).toBe("row"); // real header at index 0, no injected duplicate
  expect(visible).toHaveLength(3);
});

test("viewport: a flat row at the top needs no sticky header", () => {
  const { visible } = viewport(groupedDisplay(), 4, 2, 4, 1);
  expect(visible[0].kind).toBe("row");
  expect((visible[0] as { row: Row }).row.paneId).toBe("%4");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test ./tests/cc-status.test.ts -t "viewport"`
Expected: FAIL — `viewport` is not exported / not a function.

- [ ] **Step 3: Implement `viewport()`**

In `bin/cc-status.ts`, add immediately after the `buildDisplay` function (after line 212):

```ts
/**
 * Slice `display` to the `bodyHeight` lines that fit, following the cursor with a
 * `margin`-row scrolloff (the view scrolls before the cursor reaches the edge).
 * `scrollTop` is carried across frames so the window only moves when the cursor
 * moves or the list changes. If the top visible line is a grouped child whose
 * session header has scrolled above the window, the nearest preceding header is
 * prepended as a sticky header (consuming one body line) so children never lose
 * their session context. Pure; the caller persists the returned `scrollTop`.
 */
export function viewport(
  display: DisplayLine[],
  cursorIdx: number,
  bodyHeight: number,
  prevScrollTop: number,
  margin: number,
): { scrollTop: number; visible: DisplayLine[] } {
  const h = Math.max(1, bodyHeight);
  const maxTop = Math.max(0, display.length - h);
  const m = Math.min(margin, Math.floor((h - 1) / 2)); // degrade margin on tiny windows
  const cur = cursorIdx < 0 ? 0 : cursorIdx;

  let scrollTop = prevScrollTop;
  if (cur < scrollTop + m) scrollTop = cur - m;
  if (cur > scrollTop + h - 1 - m) scrollTop = cur - h + 1 + m;
  scrollTop = Math.max(0, Math.min(scrollTop, maxTop));

  const top = display[scrollTop];
  if (top && top.kind === "row" && top.grouped) {
    let hi = scrollTop - 1;
    while (hi >= 0 && display[hi].kind !== "header") hi--;
    if (hi >= 0) {
      return { scrollTop, visible: [display[hi], ...display.slice(scrollTop, scrollTop + h - 1)] };
    }
  }
  return { scrollTop, visible: display.slice(scrollTop, scrollTop + h) };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test ./tests/cc-status.test.ts -t "viewport"`
Expected: PASS (10 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add viewport slice fn for cc-status scrolling"
```

---

## Task 2: Reduce `renderFrame` to a renderer of a pre-sliced slice

**Files:**
- Modify: `bin/cc-status.ts:223-240` (`renderFrame`), and its one call site in `render()` at `bin/cc-status.ts:453`
- Test: `tests/cc-status.test.ts` (migrate 5 existing `renderFrame` tests + add the trailing-newline test)

- [ ] **Step 1: Migrate the existing `renderFrame` tests and add a trailing-newline test**

In `tests/cc-status.test.ts`, replace the five existing `renderFrame` tests (currently lines 62-98) with versions that pass a `DisplayLine[]` via `buildDisplay`, plus a new trailing-newline test:

```ts
test("renderFrame: wraps the frame in synchronized output and homes the cursor", () => {
  const frame = renderFrame(buildDisplay([row()]), "%1", 80, ["footer"]);
  expect(frame.startsWith("\x1b[?2026h")).toBe(true);
  expect(frame).toContain("\x1b[H");
  expect(frame.endsWith("\x1b[?2026l")).toBe(true);
  expect(frame).toContain("\x1b[K");
  expect(frame).toContain("footer");
});

test("renderFrame: marks the selected row and includes the others", () => {
  const rows = [
    row({ session: "alpha", paneId: "%1", label: "alpha" }),
    row({ session: "bp#710", paneId: "%2", label: "bp#710" }),
  ];
  const frame = renderFrame(buildDisplay(rows), "%2", 80, []);
  expect(frame).toContain("▸ bp#710");
  expect(frame).toContain("  alpha");
});

test("renderFrame: a duplicate session renders a header and w<n> children", () => {
  const rows = [
    row({ session: "bp#710", paneId: "%1", windowIndex: "1", label: "bp#710 ⟨w1⟩" }),
    row({ session: "bp#710", paneId: "%2", windowIndex: "2", label: "bp#710 ⟨w2⟩" }),
  ];
  const frame = renderFrame(buildDisplay(rows), "%1", 80, []);
  expect(frame).toContain("bp#710  (2 · 0 busy)");
  expect(frame).toContain("w1");
  expect(frame).toContain("w2");
});

test("renderFrame: a single-Claude session shows no header", () => {
  const frame = renderFrame(buildDisplay([row({ session: "solo", paneId: "%1", label: "solo" })]), "%1", 80, []);
  expect(frame).not.toContain("(1 · ");
  expect(frame).toContain("solo");
});

test("renderFrame: empty slice shows a placeholder", () => {
  const frame = renderFrame([], "", 80, ["0 sessions"]);
  expect(frame).toContain("no Claude sessions running");
});

test("renderFrame: the last line has no trailing newline before the clear-to-end", () => {
  const frame = renderFrame([], "", 80, ["only"]);
  expect(frame).toContain("only\x1b[K\x1b[J"); // no \r\n between the last line and \x1b[J
  expect(frame).not.toContain("only\x1b[K\r\n");
  expect(frame).toContain("\r\n"); // earlier lines are still newline-separated
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test ./tests/cc-status.test.ts -t "renderFrame"`
Expected: FAIL — `renderFrame` still expects `Row[]` and still appends a trailing `\r\n`.

- [ ] **Step 3: Rewrite `renderFrame`**

In `bin/cc-status.ts`, replace the whole `renderFrame` function and its doc comment (lines 216-240) with:

```ts
/**
 * Render a pre-sliced viewport `visible` (already trimmed to fit, with any sticky
 * header prepended by `viewport`) as one frame string. Synchronized-output (mode
 * 2026) brackets an atomic swap; cursor-home + per-line clear-to-EOL overwrite in
 * place (no full clear → no flicker); a trailing clear-to-end-of-screen drops
 * stale rows when the table shrinks. The final line carries NO trailing newline —
 * a newline in the bottom-right cell scrolls the terminal even when the frame
 * exactly fits. `footer` is the dynamic status/help/composer lines. Pure: returns
 * the string, writing is the caller's job.
 */
export function renderFrame(visible: DisplayLine[], cursorPane: string, cols: number, footer: string[]): string {
  const lines: string[] = [truncate(HEADER, cols)];
  if (visible.length === 0) {
    lines.push(truncate("  no Claude sessions running", cols));
  } else {
    for (const d of visible) {
      if (d.kind === "header") lines.push(formatHeader(d, cols));
      else lines.push(formatRow(d.row, d.row.paneId === cursorPane, cols, d.grouped));
    }
  }
  lines.push("");
  for (const f of footer) lines.push(truncate(f, cols));

  let frame = "\x1b[?2026h\x1b[H";
  lines.forEach((l, i) => {
    frame += l + "\x1b[K";
    if (i < lines.length - 1) frame += "\r\n";
  });
  frame += "\x1b[J\x1b[?2026l";
  return frame;
}
```

- [ ] **Step 4: Update the `render()` call site so the tool still compiles**

In `bin/cc-status.ts`, the `render()` function currently (line 452-454) is:

```ts
function render(): void {
  OUT.write(renderFrame(state.rows, state.cursorPane, OUT.columns ?? 80, footer()));
}
```

Replace it with this interim version (full viewport wiring lands in Task 3):

```ts
function render(): void {
  OUT.write(renderFrame(buildDisplay(state.rows), state.cursorPane, OUT.columns ?? 80, footer()));
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test ./tests/cc-status.test.ts`
Expected: PASS (all cc-status tests, including the migrated `renderFrame` set and the Task 1 `viewport` set).

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "refactor: renderFrame takes a pre-sliced DisplayLine slice"
```

---

## Task 3: Wire `render()` to the viewport + persist `scrollTop`

**Files:**
- Modify: `bin/cc-status.ts` — add `SCROLLOFF` constant, add `scrollTop` to `state` (lines 365-378), rewrite `render()` (the version from Task 2 Step 4)

This task touches the interactive loop, which is intentionally untested by unit tests; verify via the full `bun test` staying green plus a manual smoke check.

- [ ] **Step 1: Add the `SCROLLOFF` constant**

In `bin/cc-status.ts`, add next to the other tunables (after line 50, near `FRESH_GLYPH`):

```ts
const SCROLLOFF = 1; // viewport: keep this many context rows past the cursor before scrolling
```

- [ ] **Step 2: Add `scrollTop` to `state`**

In the `state` object (lines 365-378), add the field (e.g. after `intervalMs: 1000,`):

```ts
  scrollTop: 0, // viewport: index of the first visible display line, persisted across frames
```

- [ ] **Step 3: Rewrite `render()` to compute geometry and call `viewport`**

In `bin/cc-status.ts`, replace the interim `render()` from Task 2 with:

```ts
function render(): void {
  const cols = OUT.columns ?? 80;
  const termRows = OUT.rows ?? 24;
  const f = footer();
  const bodyHeight = Math.max(1, termRows - 2 - f.length); // column header + blank + footer
  const display = buildDisplay(state.rows);
  const cursorIdx = display.findIndex((d) => d.kind === "row" && d.row.paneId === state.cursorPane);
  const { scrollTop, visible } = viewport(display, cursorIdx, bodyHeight, state.scrollTop, SCROLLOFF);
  state.scrollTop = scrollTop;
  OUT.write(renderFrame(visible, state.cursorPane, cols, f));
}
```

- [ ] **Step 4: Verify the suite stays green**

Run: `bun test ./tests/cc-status.test.ts`
Expected: PASS (no unit test exercises `render()`; this confirms nothing else broke).

- [ ] **Step 5: Manual smoke check**

Run (inside tmux, with at least one Claude pane): `bun bin/cc-status.ts`
Expected: the table renders; the column header and footer stay fixed; `j`/`k` move the selection and the list scrolls to keep the cursor visible (with one row of context past it) once there are more sessions than fit; shrinking the terminal height keeps the cursor and footer on screen. Press `q` to quit.

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat: cc-status renders a cursor-following viewport"
```

---

## Task 4: Add the scroll-position indicator

**Files:**
- Modify: `bin/cc-status.ts` — add `scrollIndicator()` pure fn, append it in `render()`
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/cc-status.test.ts` (and add `scrollIndicator` to the import block from Task 1):

```ts
test("scrollIndicator: formats the 1-based window position", () => {
  expect(scrollIndicator(12, 28, 40)).toBe("12–28/40");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test ./tests/cc-status.test.ts -t "scrollIndicator"`
Expected: FAIL — `scrollIndicator` is not exported.

- [ ] **Step 3: Implement `scrollIndicator()`**

In `bin/cc-status.ts`, add after `viewport` (the separator `–` is an en-dash, U+2013):

```ts
/** A compact "first–last/total" window-position read-out for the footer. Pure. */
export function scrollIndicator(first: number, last: number, total: number): string {
  return `${first}–${last}/${total}`;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test ./tests/cc-status.test.ts -t "scrollIndicator"`
Expected: PASS.

- [ ] **Step 5: Append the indicator in `render()`**

In `bin/cc-status.ts`, update `render()` (from Task 3) to append the indicator to the list-mode footer line when the list overflows the body. Replace the body of `render()` with:

```ts
function render(): void {
  const cols = OUT.columns ?? 80;
  const termRows = OUT.rows ?? 24;
  const f = footer();
  const bodyHeight = Math.max(1, termRows - 2 - f.length); // column header + blank + footer
  const display = buildDisplay(state.rows);
  const cursorIdx = display.findIndex((d) => d.kind === "row" && d.row.paneId === state.cursorPane);
  const { scrollTop, visible } = viewport(display, cursorIdx, bodyHeight, state.scrollTop, SCROLLOFF);
  state.scrollTop = scrollTop;
  if (state.mode === "list" && display.length > bodyHeight && f.length) {
    const last = Math.min(display.length, scrollTop + bodyHeight);
    f[0] += ` · ${scrollIndicator(scrollTop + 1, last, display.length)} ▲▼`;
  }
  OUT.write(renderFrame(visible, state.cursorPane, cols, f));
}
```

(Appending to `f[0]` changes the line's text, not the line count, so the `bodyHeight` computed above stays valid. It is gated to `list` mode so it never lands on a composer/confirm line.)

- [ ] **Step 6: Verify the suite stays green and smoke-check**

Run: `bun test ./tests/cc-status.test.ts`
Expected: PASS (all tests).

Run (inside tmux, with more Claude panes than fit a short terminal): `bun bin/cc-status.ts`
Expected: the footer shows e.g. `… · 1–18/40 ▲▼`, and the numbers update as you scroll with `j`/`k`; the indicator disappears when the whole list fits.

- [ ] **Step 7: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: show scroll position indicator in cc-status footer"
```

---

## Final verification

- [ ] **Run the full suite** (needs tmux; spins up throwaway `cctest-*` sessions):

Run: `bun test`
Expected: PASS — the pure cc-status tests plus the existing `claude-tmux` suite.

- [ ] **Confirm the spec is satisfied:** scrollable cursor-following window (Task 1, 3), frozen chrome + bottom-newline fix (Task 2), persisted `scrollTop` (Task 3), sticky group headers (Task 1), scroll indicator (Task 4), no changes to selection/delivery (verified: `moveCursor`, `jump`, `preview`, `send` untouched).
