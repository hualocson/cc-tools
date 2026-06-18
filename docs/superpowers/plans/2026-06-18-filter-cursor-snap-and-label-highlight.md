# Filter Cursor Snap + Matched-Label Highlight Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In `cc-status`'s `/` filter, snap the cursor to the best match on each non-empty query change, and highlight the matched subsequence in the session label in Catppuccin Peach.

**Architecture:** Two independent changes to `bin/cc-status.ts`. (1) A `matchPositions` pure helper plus a `highlight` span passed into the existing positional-overpaint function `styleRow1`, threaded through `formatRow`/`renderFrame` from the live query — paints matched code points without disturbing the plain-text width math. (2) A `snapCursorTop()` navigation helper wired into the filter-mode key dispatch, replacing the sticky `reparkCursor()` on query mutation.

**Tech Stack:** TypeScript run by Bun; `bun:test`; truecolor ANSI; no build step, no deps.

**Spec:** `docs/superpowers/specs/2026-06-18-filter-cursor-snap-and-label-highlight-design.md`

---

## File Structure

- **Modify `bin/cc-status.ts`** — all production changes:
  - `matchPositions` (new export) beside `fuzzyScore` (~line 1010).
  - `HIGHLIGHT_FG` (new export) beside `SELECT_BG` (~line 101).
  - `styleRow1` (~line 449) gains an optional `highlight` span param.
  - `formatRow` (~line 498) gains a trailing optional `query` param; non-grouped path computes and paints the label highlight.
  - `renderFrame` (~line 788) gains a trailing optional `query` param, forwarded to `formatRow`; `render()` (~line 1239) passes `state.query`.
  - `snapTarget()` (new export, pure) + `snapCursorTop()` (new wrapper) beside `reparkCursor` (~line 1460); two call-site swaps in the filter dispatch (~lines 1774, 1777).
- **Modify `tests/cc-status.test.ts`** — unit tests for each unit above. Import `matchPositions`, `HIGHLIGHT_FG`, and `snapTarget` from `../bin/cc-status.ts` alongside the existing imports.

Note: `styleRow1` and `formatRow`/`renderFrame`'s new params are append-only and optional, so every existing call site keeps working unchanged.

---

## Task 1: `matchPositions` helper

**Files:**
- Modify: `bin/cc-status.ts` (add export beside `fuzzyScore`, ~line 1010)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/cc-status.test.ts` (and add `matchPositions` to the import block from `../bin/cc-status.ts`):

```ts
describe("matchPositions", () => {
  test("returns ascending code-point indices of a greedy subsequence match", () => {
    expect(matchPositions("bp7", "bp#710")).toEqual([0, 1, 3]);
  });
  test("returns null when the query is not a subsequence", () => {
    expect(matchPositions("zz", "bp#710")).toBeNull();
  });
  test("an empty query matches nothing to highlight", () => {
    expect(matchPositions("", "bp#710")).toEqual([]);
  });
  test("is case-insensitive", () => {
    expect(matchPositions("BP", "bp#710")).toEqual([0, 1]);
  });
  test("indexes by code point, not UTF-16 unit, past a surrogate pair", () => {
    // U+1F600 is a surrogate pair (2 UTF-16 units, 1 code point).
    expect(matchPositions("x", "\u{1F600}x")).toEqual([1]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "matchPositions"`
Expected: FAIL — `matchPositions is not a function` (or import error).

- [ ] **Step 3: Write minimal implementation**

Add beside `fuzzyScore` in `bin/cc-status.ts`:

```ts
/**
 * Code-point indices of a greedy left-to-right subsequence match of `query` in
 * `text` (same walk as `fuzzyScore`), case-insensitive. Returns `null` when
 * `query` is not a subsequence, `[]` for an empty query (nothing to highlight).
 * Indices count CODE POINTS, not UTF-16 units, so they line up with the
 * code-point column math the renderer uses. Pure.
 */
export function matchPositions(query: string, text: string): number[] | null {
  if (query === "") return [];
  const q = query.toLowerCase();
  const t = [...text.toLowerCase()]; // code-point array
  const pos: number[] = [];
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    pos.push(ti);
    qi++;
  }
  return qi === q.length ? pos : null;
}
```

Note: `q` is iterated as UTF-16 (`q[qi]`); queries are typed ASCII-ish filter text, and the per-char compare is against the code-point array `t`, so a multi-unit query char simply never matches and yields `null` — acceptable for this filter.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "matchPositions"`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "$(printf 'feat(cc-status): add matchPositions subsequence-index helper\n\nReturns the code-point indices of a greedy match, the basis for\nhighlighting the matched chars in the filtered session label.\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 2: `HIGHLIGHT_FG` constant + `styleRow1` highlight span

**Files:**
- Modify: `bin/cc-status.ts` (add `HIGHLIGHT_FG` ~line 101; extend `styleRow1` ~line 449)
- Test: `tests/cc-status.test.ts`

`styleRow1` is not exported; test it through `formatRow` in Task 3. This task adds the constant and the painting mechanism, covered directly by a small unit test on the exported constant plus the integration test in Task 3. To keep this task independently testable, assert the constant exists and is distinct.

- [ ] **Step 1: Write the failing test**

Add `HIGHLIGHT_FG` to the import block, then:

```ts
test("HIGHLIGHT_FG is a non-empty truecolor escape distinct from SELECT_BG", () => {
  expect(HIGHLIGHT_FG).toContain("\x1b[");
  expect(HIGHLIGHT_FG).not.toBe(SELECT_BG);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "HIGHLIGHT_FG is a non-empty"`
Expected: FAIL — `HIGHLIGHT_FG` undefined / import error.

- [ ] **Step 3: Write minimal implementation**

Add beside `SELECT_BG` in `bin/cc-status.ts`:

```ts
// Matched-character highlight for the `/` filter: bold Catppuccin Peach (#fab387)
// foreground on the subsequence chars in the session label. A run closes with the
// universal `\x1b[0m` reset (like styleRow1's other ranges), which highlightRow
// re-asserts SELECT_BG after — so a cursored, highlighted row keeps its stripe.
// Needs a truecolor terminal. Exported so tests assert the constant.
export const HIGHLIGHT_FG = "\x1b[1;38;2;250;179;135m";
```

Then extend `styleRow1` to accept and paint a `highlight` span. Change its signature and body:

```ts
function styleRow1(
  line: string,
  stateClr: string,
  stateW: number,
  metricsW: number,
  ctx?: { start: number; width: number; ansi: string },
  pr?: { start: number; width: number; ansi: string },
  highlight?: { positions: number[]; ansi: string },
): string {
  const a = [...line];
  if (a.length === 0) return line;
  const n = a.length;
  const hasTail = metricsW > 0 && metricsW < n;
  const tailStart = hasTail ? n - metricsW : n;
  const headW = stateClr ? Math.min(stateW, tailStart) : 0; // STATE-colored prefix
  const paintCtx = !!(ctx && ctx.ansi && ctx.width > 0 && ctx.start >= 0 && ctx.start + ctx.width <= n);
  const paintPr = !!(pr && pr.ansi && pr.width > 0 && pr.start >= 0 && pr.start + pr.width <= n);
  // Matched-char highlight: a set of in-range code-point columns, coalesced into
  // runs as the walk crosses them. Disjoint from the STATE/ctx/PR ranges (those
  // sit in the gutter, the ctx slot, and the tail; the highlight is in the label).
  const hl = highlight && highlight.ansi ? new Set(highlight.positions.filter((p) => p >= 0 && p < n)) : null;
  let out = "";
  for (let i = 0; i < n; i++) {
    if (headW > 0 && i === 0) out += stateClr;
    if (paintCtx && i === ctx!.start) out += ctx!.ansi;
    if (hasTail && i === tailStart) out += "\x1b[2m";
    if (paintPr && i === pr!.start) out += pr!.ansi;
    if (hl && hl.has(i) && !hl.has(i - 1)) out += highlight!.ansi; // run open
    out += a[i];
    if (hl && hl.has(i) && !hl.has(i + 1)) out += "\x1b[0m"; // run close
    if (headW > 0 && i === headW - 1) out += "\x1b[0m";
    if (paintCtx && i === ctx!.start + ctx!.width - 1) out += "\x1b[0m";
    if (paintPr && i === pr!.start + pr!.width - 1) out += "\x1b[0m";
  }
  if (hasTail) out += "\x1b[0m";
  return out;
}
```

Also update `styleRow1`'s doc comment to mention the optional `highlight` span (one line): "the optional `highlight` param paints a set of disjoint label code points (filter matches) as coalesced runs."

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "HIGHLIGHT_FG is a non-empty"`
Expected: PASS. Also run `bun test -t "formatRow"` to confirm the `styleRow1` signature change broke no existing row test.
Expected: PASS (unchanged set).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "$(printf 'feat(cc-status): teach styleRow1 to paint a highlight span\n\nAdds the HIGHLIGHT_FG (Peach) constant and an optional highlight set of\nlabel code points, coalesced into runs inside the existing single-pass\noverpaint. Disjoint from the STATE/ctx/PR ranges, so they nest safely.\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 3: Thread the query into `formatRow` / `renderFrame` and paint the label

**Files:**
- Modify: `bin/cc-status.ts` (`formatRow` ~line 498 non-grouped path; `renderFrame` ~line 788; `render()` call ~line 1239)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
test("formatRow: filter query highlights the matched label chars in Peach", () => {
  const [l1] = formatRow(row({ label: "bp#710" }), false, 80, false, "", "", "bp7");
  expect(l1).toContain(HIGHLIGHT_FG); // matched chars are painted
});

test("formatRow: no query leaves the label unhighlighted", () => {
  const [l1] = formatRow(row({ label: "bp#710" }), false, 80);
  expect(l1).not.toContain(HIGHLIGHT_FG);
});

test("formatRow: a non-matching query paints no highlight", () => {
  const [l1] = formatRow(row({ label: "bp#710" }), false, 80, false, "", "", "zzz");
  expect(l1).not.toContain(HIGHLIGHT_FG);
});

test("formatRow: a selected, highlighted row keeps both stripe and Peach", () => {
  const [l1] = formatRow(row({ label: "bp#710" }), true, 80, false, "", "", "bp7");
  expect(l1).toContain(SELECT_BG);   // cursor stripe survives
  expect(l1).toContain(HIGHLIGHT_FG); // and the match is still painted
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "highlights the matched label"`
Expected: FAIL — `formatRow` ignores the 7th arg, so no `HIGHLIGHT_FG` in output.

- [ ] **Step 3: Write minimal implementation**

In `bin/cc-status.ts`, change the `formatRow` signature to append `query`:

```ts
export function formatRow(r: Row, selected: boolean, cols: number, grouped = false, spinner = "", compactSpinner = "", query = ""): string[] {
```

In the **non-grouped** path, just before the existing `const l1styled = styleRow1(...)` call, compute the highlight span against the displayed `name`. (`name` is already the post-`fitSessionLabel`/`trimEnd` displayed label; `STATE_W + markerW` is its start column.)

```ts
  // Filter-match highlight: paint the matched subsequence of the DISPLAYED label
  // (post-truncation) in Peach. Recomputed against `name` itself, not the field
  // that won the filter score, so it only ever colors chars actually on screen.
  const hlPositions = query ? matchPositions(query, name) : null;
  const highlight = hlPositions && hlPositions.length
    ? { positions: hlPositions.map((p) => STATE_W + markerW + p), ansi: HIGHLIGHT_FG }
    : undefined;
```

Then pass `highlight` as the 7th argument to the existing `styleRow1` call (after `prPaint`):

```ts
  const l1styled = styleRow1(l1plain, stateColor(r.state, r.fresh), STATE_W, metricsW + compactRawLen, {
    start: ctxStart,
    width: CTX_SLOT_W,
    ansi: ctxAnsi,
  }, prPaint, highlight);
```

Then thread `query` through `renderFrame`. Change its signature:

```ts
export function renderFrame(visible: DisplayLine[], cursorPane: string, cols: number, footer: string[], bodyHeight = 0, spinner = "", compactSpinner = "", query = ""): string {
```

and forward it in the row-formatting call inside `renderFrame` (the `formatRow(d.row, ...)` line, ~798):

```ts
        for (const l of formatRow(d.row, d.row.paneId === cursorPane, cols, d.grouped, spinner, compactSpinner, query)) lines.push(l);
```

Finally, in `render()` pass the live query (~line 1239):

```ts
  OUT.write(renderFrame(visible, state.cursorPane, cols, f, bodyHeight, spinner, compactSpinner, state.query));
```

(`state.query` is `""` outside filter mode, so list/grouped rendering is unaffected — and grouped rows take the other `formatRow` branch, which ignores `query`.)

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "formatRow"`
Expected: PASS — the four new highlight tests plus all existing `formatRow` tests.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "$(printf 'feat(cc-status): highlight matched chars in the filtered label\n\nThreads the live filter query through renderFrame into formatRow; the\nnon-grouped path re-matches it against the displayed label and paints the\nsubsequence Peach. Honest about truncation — only on-screen chars color.\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 4: Cursor snap-to-top on query change

**Files:**
- Modify: `bin/cc-status.ts` (`snapTarget` + `snapCursorTop` beside `reparkCursor` ~line 1460; filter dispatch ~lines 1774, 1777)
- Test: `tests/cc-status.test.ts`

The module-level `state` is private and the existing tests only exercise **pure
functions** — none drive `state`. To stay in that grain, extract the snap
decision into a pure, exported `snapTarget(rows, query, currentPane)` and make
`snapCursorTop()` a thin wrapper that applies it to `state`. Test the pure
function directly; leave `state` private.

- [ ] **Step 1: Write the failing test**

Add `snapTarget` to the import block from `../bin/cc-status.ts`, then:

```ts
describe("snapTarget", () => {
  const rows = [row({ paneId: "%1", label: "alpha" }), row({ paneId: "%2", label: "bravo" })];

  test("non-empty query returns the top-ranked match's pane", () => {
    expect(snapTarget(rows, "bravo", "%1")).toBe("%2"); // bravo ranks first
  });

  test("empty query keeps a still-visible current pane (repark, no snap)", () => {
    expect(snapTarget(rows, "", "%2")).toBe("%2");
  });

  test("empty query parks on the top row when the current pane is gone", () => {
    expect(snapTarget(rows, "", "%9")).toBe("%1");
  });

  test("a non-matching non-empty query yields no pane", () => {
    expect(snapTarget(rows, "zzz", "%1")).toBe("");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "snapTarget"`
Expected: FAIL — `snapTarget` undefined / import error.

- [ ] **Step 3: Write minimal implementation**

Add beside `reparkCursor` in `bin/cc-status.ts`:

```ts
/** The pane the cursor should land on after a filter-query edit. A non-empty
 * query snaps to the top-ranked match (the ranking just re-sorted, so the best
 * match is the natural landing spot). An empty query keeps the current pane if
 * it is still visible, else parks on the top row — the existing repark semantics.
 * Pure. */
export function snapTarget(rows: Row[], query: string, currentPane: string): string {
  const vis = filterRows(rows, query);
  if (query.trim() !== "") return vis[0]?.paneId ?? "";
  if (vis.some((r) => r.paneId === currentPane)) return currentPane;
  return vis[0]?.paneId ?? "";
}

/** Apply snapTarget to live state after a query change (filter mode only, where
 * visibleRows() === filterRows(state.rows, state.query)). */
function snapCursorTop(): void {
  state.cursorPane = snapTarget(state.rows, state.query, state.cursorPane);
}
```

Then in the filter-mode key dispatch, replace the two `reparkCursor()` calls (backspace branch ~line 1774, printable-append branch ~line 1777) with `snapCursorTop()`:

```ts
    } else if (name === "backspace") {
      state.query = state.query.slice(0, -1);
      snapCursorTop();
    } else if (str && !ctrl && !meta) {
      state.query += str;
      snapCursorTop();
    } else {
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "snapTarget"`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "$(printf 'feat(cc-status): snap the filter cursor to the top match on edit\n\nReplaces the sticky reparkCursor on query mutation: each non-empty edit\nre-ranks, so the cursor lands on the best match. An empty query (or\nentering filter mode) still leaves the cursor where it was.\n\nCo-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>')"
```

---

## Task 5: Full suite + manual smoke

**Files:** none (verification only)

- [ ] **Step 1: Run the whole suite**

Run: `bun test`
Expected: PASS — all tests green, including the new `matchPositions`, `HIGHLIGHT_FG`, `formatRow` highlight, and `snapTarget` tests.

- [ ] **Step 2: Manual smoke (optional, requires a live tmux + Claude pane)**

Run `bun bin/cc-status.ts`, press `/`, type a few chars of a session name. Confirm: the cursor jumps to the best match as you type; matched chars in the session labels render Peach; backspacing to empty restores normal grouping and leaves the cursor; Ctrl-J/K still move and the next keystroke re-snaps. Do **not** press Enter/`m`/`c` against a real busy agent during the smoke.

- [ ] **Step 3: Commit (only if Step 2 surfaced a fix)**

No commit if the suite and smoke pass clean — Tasks 1–4 already committed the work.

---

## Self-Review

**Spec coverage:**
- Cursor snap-to-top on non-empty query change → Task 4 (`snapTarget` non-empty branch). Empty-query/entry leaves cursor → Task 4 (`snapTarget` repark branch) + untouched `/` and Ctrl-J/K paths.
- Highlight matched subsequence in session label only → Task 3 (non-grouped path, against displayed `name`).
- Peach, bold, `\x1b[0m` close, composes with `SELECT_BG` → Task 2 (`HIGHLIGHT_FG` + `styleRow1`), asserted in Task 3's selected-row test.
- Truncation punt (only on-screen chars color) → Task 3 matches against the already-truncated `name`.
- Filter mode = flat non-grouped path only → Task 3 leaves the grouped branch and list mode (`query === ""`) untouched.
- Tests for `matchPositions`, `formatRow` highlight, `snapTarget` → Tasks 1, 3, 4.

**Placeholder scan:** No TBD/TODO; every code step shows complete code. The only conditional is "export `state`/`snapCursorTop` if the existing test harness needs it" — resolved at Step 1 by reading the current test file's accessor pattern, not left vague.

**Type consistency:** `matchPositions` returns `number[] | null` (Task 1), consumed in Task 3 with a `&& .length` guard before mapping. `styleRow1`'s `highlight` param shape `{ positions: number[]; ansi: string }` (Task 2) matches the object Task 3 constructs. `formatRow`'s appended `query = ""` param (Task 3) matches the 7th arg in every new test call and the `renderFrame` forward. `HIGHLIGHT_FG` name consistent across Tasks 2/3.
