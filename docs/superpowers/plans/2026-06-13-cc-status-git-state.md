# cc-status Two-Line Rows + Git State Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Render each `cc-status` session as two lines (line 1: marker + SESSION + STATE flush-right; line 2 dim: TITLE + VER flush-right) and show per-worktree git status (`✎N` dirty count, `↑/↓` vs `main`) in line 1's right cluster.

**Architecture:** Built in two phases. **Phase 1** converts rows to two lines and makes the shipped `viewport()` height-aware (a row is a 2-line atomic item; headers are 1 line; never split a row). **Phase 2** adds a `gitState(path)` primitive + a pure `formatGitState`, a throttled async cache in the `refresh()` loop, and folds git into line 1. STATE coloring moves off the fixed-index `colorStateColumn` (removed) onto a `colorTail` that colors the rightmost STATE segment.

**Tech Stack:** TypeScript on Bun (no build/deps). `bun:test` for pure-function unit tests. `git` CLI via `Bun.spawn`. ANSI escapes.

**Design spec:** `docs/superpowers/specs/2026-06-13-cc-status-git-state-design.md`

**Before starting:**
```bash
git checkout -b feat/cc-status-git-state
```

---

## File structure

- `bin/cc-status.ts` — layout + viewport + git wiring:
  - **remove** `STATE_COL`, `STATE_W`, `VER_W`, the `HEADER` const, and `colorStateColumn`.
  - **add** `colorTail`, `headerLine`, height-aware `viewport` helpers, a `GIT_REFRESH_MS` const, `Row.git`.
  - **change** `formatRow` → returns `[string, string]`; `renderFrame` emits per-item lines; `viewport` becomes height-aware; `refresh()` gains the git cache + sweep; `render()` overflow check becomes line-aware.
- `src/claude-tmux.ts` — **add** `GitState` type, `gitState(path)` (thin subprocess), `formatGitState(g)` (pure), and a small `run(cmd)` spawn helper.
- `tests/cc-status.test.ts`, `tests/claude-tmux.test.ts` — migrate the `formatRow`/`colorStateColumn`/`viewport` tests to the new shapes; add git tests.

Run pure tests without tmux: `bun test ./tests/cc-status.test.ts`. Full suite (needs tmux): `bun test`.

---

# Phase 1 — two-line layout + height-aware viewport

## Task 1: Two-line `formatRow`, `renderFrame`, `headerLine`, `colorTail`

**Files:**
- Modify: `bin/cc-status.ts` (constants ~39-42, `colorStateColumn` ~146-157, `formatRow` ~167-179, `HEADER` ~257, `renderFrame` ~269-289)
- Test: `tests/cc-status.test.ts`, `tests/claude-tmux.test.ts`

- [ ] **Step 1: Migrate the `formatRow` tests in `tests/cc-status.test.ts`**

Replace the five existing `formatRow` tests (currently lines 32-60) with these (note `formatRow` now returns `[line1, line2]`):

```ts
test("formatRow: selected row is bold-cyan on both lines, marked", () => {
  const [l1, l2] = formatRow(row(), true, 80);
  expect(l1).toContain("\x1b[1;36m"); // bold + cyan
  expect(l1).toContain("▸ ");
  expect(l1).toContain("○ idle");
  expect(l1).toContain("bp#710");
  expect(l2).toContain("\x1b[1;36m"); // line 2 also cyan when selected
  expect(l1.endsWith("\x1b[0m")).toBe(true);
});

test("formatRow: an unselected row's line 1 carries no color codes", () => {
  const [l1] = formatRow(row(), false, 80);
  expect(l1.startsWith("  ")).toBe(true);
  expect(l1).not.toContain("\x1b[");
});

test("formatRow: line 2 is dim and holds the title and version", () => {
  const [, l2] = formatRow(row({ title: "review", ver: "2.1.170" }), false, 80);
  expect(l2).toContain("\x1b[2m"); // dim
  expect(l2).toContain("review");
  expect(l2).toContain("2.1.170");
});

test("formatRow: a busy row shows the timer on line 1", () => {
  const [l1] = formatRow(row({ state: "busy", timer: "53s" }), false, 80);
  expect(l1).toContain("● busy 53s");
});

test("formatRow: the calling session is tagged (you) on line 2", () => {
  const [, l2] = formatRow(row({ isSelf: true }), false, 80);
  expect(l2).toContain("(you)");
});

test("formatRow: neither line exceeds the column width", () => {
  const [l1, l2] = formatRow(row({ title: "x".repeat(200), label: "y".repeat(200) }), false, 40);
  expect([...l1.replace(/\x1b\[[0-9;]*m/g, "")].length).toBeLessThanOrEqual(40);
  expect([...l2.replace(/\x1b\[[0-9;]*m/g, "")].length).toBeLessThanOrEqual(40);
});
```

- [ ] **Step 2: Migrate the `formatRow`/`colorStateColumn` tests in `tests/claude-tmux.test.ts`**

(a) Remove `colorStateColumn` from the import on line 9 (leave the other names).

(b) Delete the two `colorStateColumn` tests (currently lines 373-387: "colorStateColumn wraps the STATE column span…" and "colorStateColumn clamps the reset…").

(c) Replace the waiting test (lines 237-245) and the fresh/unknown/measured/selected/grouped tests (lines 428-461) with these:

```ts
test("formatRow: a waiting row is bold yellow on line 1", () => {
  const r: Row = {
    session: "s", paneId: "%1", windowIndex: "1", state: "waiting", timer: null, fresh: false,
    ver: "2.1.170", title: "t", isSelf: false, label: "s",
  };
  const [l1] = formatRow(r, false, 80);
  expect(l1).toContain("◆ waiting");
  expect(l1).toContain("\x1b[1;33m"); // bold yellow
});

test("formatRow: a fresh idle row colors only the STATE segment green, uses the fresh glyph", () => {
  const r: Row = { ...row("%1", "idle"), fresh: true, timer: null };
  const [l1] = formatRow(r, false, 80);
  expect(l1).toContain("\x1b[32m\u{F04B2} idle"); // green inserted right before the STATE text
  expect(l1).not.toContain("○ idle");
  expect(l1).toContain("\x1b[0m");
  expect(l1).not.toContain("\x1b[1;36m"); // not selected
});

test("formatRow: an unknown idle row (not fresh) has no color on line 1", () => {
  const r: Row = { ...row("%1", "idle"), fresh: false, timer: null };
  const [l1] = formatRow(r, false, 80);
  expect(l1).not.toContain("\x1b[");
});

test("formatRow: a measured idle row (timer set) has no color on line 1", () => {
  const r: Row = { ...row("%1", "idle"), fresh: false, timer: "2m" };
  const [l1] = formatRow(r, false, 80);
  expect(l1).toContain("○ idle 2m");
  expect(l1).not.toContain("\x1b[");
});

test("formatRow: a selected fresh idle row is whole-line cyan, no green", () => {
  const r: Row = { ...row("%1", "idle"), fresh: true, timer: null };
  const [l1] = formatRow(r, true, 80);
  expect(l1).toContain("\x1b[1;36m"); // bold cyan
  expect(l1).not.toContain("\x1b[32m"); // green never applied when selected
});

test("formatRow: a grouped fresh idle row colors the STATE segment green", () => {
  const r: Row = { ...row("%1", "idle"), fresh: true, timer: null };
  const [l1] = formatRow(r, false, 80, true); // grouped child row
  expect(l1).toContain("\x1b[32m\u{F04B2} idle");
});
```

- [ ] **Step 3: Run the migrated tests to verify they fail**

Run: `bun test ./tests/cc-status.test.ts -t "formatRow" && bun test ./tests/claude-tmux.test.ts -t "formatRow"`
Expected: FAIL — `formatRow` still returns a string (destructuring/`.toContain` mismatch), `colorStateColumn` still imported elsewhere.

- [ ] **Step 4: Remove dead constants and `colorStateColumn`; add `colorTail`**

In `bin/cc-status.ts`, delete these lines (constants block ~39-42):

```ts
const STATE_W = 16;
const VER_W = 8;
const STATE_COL = 2 + SESS_W + 1; // codepoint index where the STATE column starts (marker + name + separator)
```

(Keep `const SESS_W = 38;` — `formatHeader` still uses it.) Then delete the entire `colorStateColumn` function and its doc comment (~139-157) and replace it with:

```ts
/**
 * Wrap the trailing `n` display cells of `line` in `color` … reset. STATE is the
 * rightmost text on a row's line 1, so this colors exactly the STATE segment.
 * No-op when `n` is out of range (a narrow terminal truncated STATE away). Pure.
 */
export function colorTail(line: string, n: number, color: string): string {
  const a = [...line];
  if (n <= 0 || n > a.length) return line;
  return a.slice(0, a.length - n).join("") + color + a.slice(a.length - n).join("") + "\x1b[0m";
}
```

- [ ] **Step 5: Rewrite `formatRow` to return two lines**

Replace `formatRow` (~159-179) and its doc comment with:

```ts
/**
 * Render one session as TWO lines, each truncated to `cols`. Line 1: marker +
 * SESSION label (left) + a right-aligned cluster ending in STATE. Line 2 (dim,
 * indented 4): TITLE + " (you)" (left) + VER flush-right. A grouped child shows
 * "w<n>" in place of the label. STATE is the rightmost text on line 1, so
 * `colorTail` colors exactly the STATE segment. Selection wins (both lines
 * bold-cyan); else waiting is bold-yellow on line 1 and a witnessed-fresh idle
 * gets a green STATE; line 2 is dim unless selected. Pure.
 */
export function formatRow(r: Row, selected: boolean, cols: number, grouped = false): [string, string] {
  const marker = selected ? "▸ " : "  ";
  const prefix = (grouped ? "  " : "") + marker;
  const stateLab = stateText(r.state, r.timer, r.fresh);
  const cluster = stateLab; // Phase 2 prepends git here
  const clusterW = [...cluster].length;
  const stateW = [...stateLab].length;
  const budget = Math.max(1, cols - [...prefix].length - clusterW);
  const ident = grouped ? fit("w" + r.windowIndex, budget) : fitSessionLabel(r.label, budget);
  const l1 = truncate(prefix + ident + cluster, cols);

  const you = r.isSelf ? " (you)" : "";
  const titleBudget = Math.max(0, cols - 4 - [...r.ver].length);
  const l2plain = truncate("    " + fit(r.title + you, titleBudget) + r.ver, cols);

  if (selected) return [`\x1b[1;36m${l1}\x1b[0m`, `\x1b[1;36m${l2plain}\x1b[0m`];
  const l2 = `\x1b[2m${l2plain}\x1b[0m`;
  if (r.state === "waiting") return [`\x1b[1;33m${l1}\x1b[0m`, l2];
  if (r.state === "idle" && r.fresh) return [colorTail(l1, stateW, FRESH_COLOR), l2];
  return [l1, l2];
}
```

- [ ] **Step 6: Replace the `HEADER` const with `headerLine`, and update `renderFrame`**

In `bin/cc-status.ts`, delete the `HEADER` const (~257) and add:

```ts
/** The frozen column-header line: "SESSION" left, "STATE" flush-right. Pure. */
function headerLine(cols: number): string {
  const right = "STATE";
  const budget = Math.max(1, cols - [...right].length);
  return truncate(fit("  SESSION", budget) + right, cols);
}
```

Then change `renderFrame`'s header line and its row loop. Replace the first line and the `else` row branch:

```ts
export function renderFrame(visible: DisplayLine[], cursorPane: string, cols: number, footer: string[]): string {
  const lines: string[] = [headerLine(cols)];
  if (visible.length === 0) {
    lines.push(truncate("  no Claude sessions running", cols));
  } else {
    for (const d of visible) {
      if (d.kind === "header") lines.push(formatHeader(d, cols));
      else lines.push(...formatRow(d.row, d.row.paneId === cursorPane, cols, d.grouped));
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

- [ ] **Step 7: Update the existing `renderFrame` tests for two-line rows**

In `tests/cc-status.test.ts`, the `renderFrame` tests already pass `buildDisplay(...)`. They still pass because the asserted substrings (`▸ bp#710`, `w1`, `w2`, the group header, `solo`, the placeholder, `footer`, the trailing-newline sequence) all still appear. **Verify** they pass after this task; if the "single-Claude session shows no header" test now matches `(1 · ` anywhere, it will not — `formatHeader` is unchanged and singletons still produce no header. No edit expected; confirm in Step 8.

- [ ] **Step 8: Run the suite to verify it passes**

Run: `bun test ./tests/cc-status.test.ts && bun test ./tests/claude-tmux.test.ts`
Expected: PASS for everything **except** the 10 `viewport` tests in `cc-status.test.ts`, which still assume one line per item and now mis-predict — those are rewritten in Task 2. If only the viewport tests fail, that is expected at this step; all `formatRow`/`renderFrame`/`colorTail`/`stateText` tests must pass.

(Interim note: after this task the runtime overflows at scale because `viewport` still packs one line per row while rows now render two lines. Task 2 fixes the packing. This is a transient in-phase state.)

- [ ] **Step 9: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts tests/claude-tmux.test.ts
git commit -m "feat: render cc-status rows as two lines

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 2: Height-aware `viewport`

**Files:**
- Modify: `bin/cc-status.ts` (`viewport` ~224-250; `render()` overflow check ~511-518)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Replace the 10 viewport tests in `tests/cc-status.test.ts`**

The existing viewport tests assume one physical line per item. Replace all 10 (and keep the `flatDisplay`/`groupedDisplay` helpers — they already build rows and a grouped fixture) with these height-aware versions (a row is 2 lines, a header is 1 line):

```ts
test("viewport: short list fits entirely (3 rows in 6 lines)", () => {
  const { scrollTop, visible } = viewport(flatDisplay(3), 0, 6, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(3);
});

test("viewport: packs whole rows only, never a half row", () => {
  // bodyHeight 5 fits two 2-line rows (4 lines); the 5th line stays empty.
  const { scrollTop, visible } = viewport(flatDisplay(10), 0, 5, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(2);
});

test("viewport: cursor at the top keeps scrollTop at 0", () => {
  const { scrollTop } = viewport(flatDisplay(20), 0, 8, 0, 1);
  expect(scrollTop).toBe(0);
});

test("viewport: scrolloff scrolls one row early", () => {
  // bodyHeight 8 fits four 2-line rows; margin 1 scrolls as the cursor reaches row 3.
  const { scrollTop } = viewport(flatDisplay(20), 3, 8, 0, 1);
  expect(scrollTop).toBe(1);
});

test("viewport: cursor at the bottom pins the window to the end", () => {
  const { scrollTop, visible } = viewport(flatDisplay(10), 9, 5, 0, 1);
  expect(scrollTop).toBe(8);
  expect(visible).toHaveLength(2);
  expect((visible[1] as { row: Row }).row.paneId).toBe("%9");
});

test("viewport: scrollTop re-clamped down when the list shrinks", () => {
  const { scrollTop, visible } = viewport(flatDisplay(4), 0, 8, 5, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(4);
});

test("viewport: orphaned grouped child gets a sticky header (1 line)", () => {
  // groupedDisplay: [header, w1, w2, w3, flat4, flat5]; land scrollTop on w2 (index 2).
  const { scrollTop, visible } = viewport(groupedDisplay(), 2, 5, 2, 1);
  expect(scrollTop).toBe(2);
  expect(visible[0].kind).toBe("header");
  expect((visible[0] as { session: string }).session).toBe("bp#710");
  expect(visible).toHaveLength(3); // header(1) + w2(2) = 5 lines, w3 trimmed
  expect((visible[1] as { row: Row }).row.paneId).toBe("%2");
});

test("viewport: a visible header is not duplicated", () => {
  const { scrollTop, visible } = viewport(groupedDisplay(), 0, 5, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible[0].kind).toBe("header");
  expect(visible[1].kind).toBe("row");
});

test("viewport: a flat row at the top needs no sticky header", () => {
  const { scrollTop, visible } = viewport(groupedDisplay(), 5, 4, 4, 1);
  expect(scrollTop).toBe(4);
  expect(visible[0].kind).toBe("row");
  expect((visible[0] as { row: Row }).row.paneId).toBe("%4");
});

test("viewport: empty list yields no visible items", () => {
  const { scrollTop, visible } = viewport([], -1, 8, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(0);
});
```

Confirm `groupedDisplay()` builds exactly `[header(bp#710), {row %1 grouped}, {row %2 grouped}, {row %3 grouped}, {row %4 flat}, {row %5 flat}]` (it does, from the Task-that-added-viewport). If its child paneIds differ, adjust the `%2`/`%4` assertions to match the fixture.

- [ ] **Step 2: Run the viewport tests to verify they fail**

Run: `bun test ./tests/cc-status.test.ts -t "viewport"`
Expected: FAIL — the current line-based `viewport` mis-predicts heights.

- [ ] **Step 3: Rewrite `viewport` to be height-aware**

Replace `viewport` (~215-250) and its doc comment with the helpers + function:

```ts
/** Physical line height of a display item: a header is 1 line, a row is 2. */
const itemHeight = (d: DisplayLine): number => (d.kind === "header" ? 1 : 2);

/** Count of whole items from `top` whose cumulative height fits in `H` (≥1 item). */
function fitCount(display: DisplayLine[], top: number, H: number): number {
  let used = 0, n = 0;
  for (let i = top; i < display.length; i++) {
    const h = itemHeight(display[i]);
    if (n > 0 && used + h > H) break; // always keep at least the first item
    used += h;
    n++;
  }
  return n;
}

/** Do items `top..target` (inclusive) fit in `H` physical lines? */
function rangeFits(display: DisplayLine[], top: number, target: number, H: number): boolean {
  let used = 0;
  for (let i = top; i <= target; i++) used += itemHeight(display[i]);
  return used <= H;
}

/** Smallest scrollTop such that the tail (that index..end) fills, not overflows, `H`. */
function maxScrollTop(display: DisplayLine[], H: number): number {
  let used = 0;
  for (let t = display.length - 1; t >= 0; t--) {
    used += itemHeight(display[t]);
    if (used > H) return t + 1;
  }
  return 0;
}

/**
 * Slice `display` to the items that fit in `bodyHeight` PHYSICAL lines, following
 * the cursor with a `margin`-item scrolloff. A row is a 2-line atomic item and is
 * never split across an edge; a header is 1 line. `scrollTop` (an item index) is
 * carried across frames. When the top visible item is a grouped child whose header
 * scrolled above the window, the nearest preceding header is prepended (1 line) and
 * trailing items are dropped to stay within `bodyHeight`. Pure.
 */
export function viewport(
  display: DisplayLine[],
  cursorIdx: number,
  bodyHeight: number,
  prevScrollTop: number,
  margin: number,
): { scrollTop: number; visible: DisplayLine[] } {
  const H = Math.max(1, bodyHeight);
  if (display.length === 0) return { scrollTop: 0, visible: [] };
  const cur = Math.max(0, Math.min(cursorIdx < 0 ? 0 : cursorIdx, display.length - 1));
  let scrollTop = Math.max(0, Math.min(prevScrollTop, display.length - 1));

  // Top scrolloff: keep `margin` items above the cursor.
  if (cur - margin < scrollTop) scrollTop = Math.max(0, cur - margin);

  // Bottom scrolloff: scroll down until the cursor (+ up to `margin` trailing
  // items) is fully visible, never scrolling the cursor itself off the top.
  const target = Math.min(display.length - 1, cur + margin);
  while (scrollTop < cur && !rangeFits(display, scrollTop, target, H)) scrollTop++;

  // Don't over-scroll past where the tail fills the window.
  scrollTop = Math.max(0, Math.min(scrollTop, maxScrollTop(display, H)));

  let visible = display.slice(scrollTop, scrollTop + fitCount(display, scrollTop, H));

  const top = display[scrollTop];
  if (top && top.kind === "row" && top.grouped) {
    let hi = scrollTop - 1;
    while (hi >= 0 && display[hi].kind !== "header") hi--;
    if (hi >= 0) {
      visible = [display[hi], ...visible];
      let used = visible.reduce((s, d) => s + itemHeight(d), 0);
      while (visible.length > 1 && used > H) used -= itemHeight(visible.pop()!);
    }
  }
  return { scrollTop, visible };
}
```

- [ ] **Step 4: Make the `render()` overflow indicator line-aware**

In `bin/cc-status.ts`, replace the indicator block in `render()` (~511-518):

```ts
  if (state.mode === "list" && display.length > bodyHeight && f.length) {
    const stickied = visible.length > 0 && visible[0] !== display[scrollTop];
    const last = scrollTop + visible.length - (stickied ? 1 : 0);
    f[0] += ` · ${scrollIndicator(scrollTop + 1, last, display.length)} ▲▼`;
  }
```

with (overflow is now "not all items shown", since item count no longer equals line count):

```ts
  const stickied = visible.length > 0 && visible[0] !== display[scrollTop];
  const shown = visible.length - (stickied ? 1 : 0);
  const last = scrollTop + shown;
  if (state.mode === "list" && f.length && (scrollTop > 0 || last < display.length)) {
    f[0] += ` · ${scrollIndicator(scrollTop + 1, last, display.length)} ▲▼`;
  }
```

- [ ] **Step 5: Run the suite to verify it passes**

Run: `bun test ./tests/cc-status.test.ts`
Expected: PASS (all, including the rewritten viewport set).

- [ ] **Step 6: Launch sanity check**

You likely cannot drive the live TUI. Run it briefly and confirm no type/runtime error:
`( bun bin/cc-status.ts < /dev/null > /dev/null 2>/tmp/cc.err & P=$!; sleep 2; kill $P 2>/dev/null; wait $P 2>/dev/null; echo "done"; cat /tmp/cc.err )`
Expected: stderr empty (or only an expected `CcError` like "no tmux server running"); NO TypeError/SyntaxError. Do not mark DONE on a real error.

- [ ] **Step 7: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: make cc-status viewport height-aware for two-line rows

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

# Phase 2 — git working-tree status

## Task 3: `formatGitState` (pure) + `GitState` type

**Files:**
- Modify: `src/claude-tmux.ts` (add type + pure formatter)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (and add `formatGitState` and `type GitState` to the import from `../src/claude-tmux.ts` on line 5):

```ts
test("formatGitState: clean tree level with base renders empty", () => {
  expect(formatGitState({ dirty: 0, ahead: 0, behind: 0 })).toBe("");
});

test("formatGitState: dirty only", () => {
  expect(formatGitState({ dirty: 3, ahead: 0, behind: 0 })).toBe("✎3");
});

test("formatGitState: ahead only / behind only", () => {
  expect(formatGitState({ dirty: 0, ahead: 2, behind: 0 })).toBe("↑2");
  expect(formatGitState({ dirty: 0, ahead: 0, behind: 1 })).toBe("↓1");
});

test("formatGitState: dirty + ahead + behind, in that order", () => {
  expect(formatGitState({ dirty: 3, ahead: 2, behind: 1 })).toBe("✎3 ↑2 ↓1");
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `bun test ./tests/claude-tmux.test.ts -t "formatGitState"`
Expected: FAIL — `formatGitState` not exported.

- [ ] **Step 3: Implement the type and formatter**

In `src/claude-tmux.ts`, add near the other exported types (after the `Pane` interface):

```ts
/** A worktree's git working-tree status: changed-file count and ahead/behind base. */
export interface GitState {
  dirty: number; // count of `git status --porcelain` entries (staged + unstaged + untracked)
  ahead: number; // commits on HEAD not in the base branch (main/master)
  behind: number; // commits on the base branch not in HEAD
}

/**
 * Compact "✎N ↑A ↓B" read-out, each field shown only when non-zero, "" when clean
 * and level with the base. The ✎ is U+270E, ↑ U+2191, ↓ U+2193. Pure.
 */
export function formatGitState(g: GitState): string {
  const parts: string[] = [];
  if (g.dirty > 0) parts.push(`✎${g.dirty}`);
  if (g.ahead > 0) parts.push(`↑${g.ahead}`);
  if (g.behind > 0) parts.push(`↓${g.behind}`);
  return parts.join(" ");
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `bun test ./tests/claude-tmux.test.ts -t "formatGitState"`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add GitState type and formatGitState formatter

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 4: `gitState(path)` subprocess primitive

**Files:**
- Modify: `src/claude-tmux.ts` (add `run` helper + `gitState`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (add `gitState` to the import; `mkdtempSync`, `writeFileSync`, `rmSync`, `tmpdir`, `join` are already imported). These create a throwaway git repo so the test is hermetic:

```ts
test("gitState: returns null for a non-git directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccgit-nongit-"));
  try {
    expect(await gitState(dir)).toBe(null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitState: counts dirty entries in a git work tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccgit-repo-"));
  const git = (args: string[]) => Bun.spawn(["git", "-C", dir, ...args], { stdout: "ignore", stderr: "ignore" }).exited;
  try {
    await git(["init", "-q"]);
    await git(["config", "user.email", "t@t"]);
    await git(["config", "user.name", "t"]);
    writeFileSync(join(dir, "a.txt"), "x"); // one untracked file
    const g = await gitState(dir);
    expect(g).not.toBe(null);
    expect(g!.dirty).toBe(1);
    expect(typeof g!.ahead).toBe("number");
    expect(typeof g!.behind).toBe("number");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `bun test ./tests/claude-tmux.test.ts -t "gitState"`
Expected: FAIL — `gitState` not exported.

- [ ] **Step 3: Implement `run` + `gitState`**

In `src/claude-tmux.ts`, add (place `run` near the `tmux` helper, `gitState` near `formatGitState`):

```ts
/** Run a command, returning stdout on exit 0, else null (also null if it can't spawn). */
async function run(cmd: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Git working-tree status for a worktree `path`, or null when `path` is not a git
 * work tree / git is unavailable. `dirty` = porcelain entry count; ahead/behind are
 * measured against the base branch (`main`, else `master`) via
 * `rev-list --left-right --count <base>...HEAD` and are 0 when no base exists.
 */
export async function gitState(path: string): Promise<GitState | null> {
  const status = await run(["git", "-C", path, "status", "--porcelain"]);
  if (status === null) return null; // not a git work tree (or git missing)
  const dirty = status.split("\n").filter((l) => l.length > 0).length;

  let base: string | null = null;
  for (const b of ["main", "master"]) {
    if ((await run(["git", "-C", path, "rev-parse", "--verify", "--quiet", b])) !== null) {
      base = b;
      break;
    }
  }
  let ahead = 0;
  let behind = 0;
  if (base) {
    const counts = await run(["git", "-C", path, "rev-list", "--left-right", "--count", `${base}...HEAD`]);
    if (counts) {
      const [b, a] = counts.trim().split(/\s+/).map(Number);
      behind = Number.isFinite(b) ? b : 0;
      ahead = Number.isFinite(a) ? a : 0;
    }
  }
  return { dirty, ahead, behind };
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `bun test ./tests/claude-tmux.test.ts -t "gitState"`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add gitState worktree-status primitive

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 5: Show git on line 1 (`Row.git` + `formatRow`)

**Files:**
- Modify: `bin/cc-status.ts` (`Row` interface ~26-37, imports, `formatRow` cluster)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts`. The local `row()` helper does not set `git`, so it's `undefined` (no git) by default — existing tests stay valid.

```ts
test("formatRow: git status sits just left of STATE on line 1", () => {
  const [l1] = formatRow(row({ state: "busy", timer: "5s", git: { dirty: 3, ahead: 2, behind: 0 } }), false, 80);
  expect(l1).toContain("✎3 ↑2");
  expect(l1.indexOf("✎3")).toBeLessThan(l1.indexOf("● busy")); // git precedes STATE
});

test("formatRow: a clean git state shows no git glyphs", () => {
  const [l1] = formatRow(row({ git: { dirty: 0, ahead: 0, behind: 0 } }), false, 80);
  expect(l1).not.toContain("✎");
  expect(l1).not.toContain("↑");
});

test("formatRow: a fresh idle row with git still greens only the STATE segment", () => {
  const r = row({ state: "idle", fresh: true, timer: null, git: { dirty: 1, ahead: 0, behind: 0 } });
  const [l1] = formatRow(r, false, 80);
  expect(l1).toContain("\x1b[32m\u{F04B2} idle"); // green still lands on STATE, not git
  expect(l1).toContain("✎1");
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `bun test ./tests/cc-status.test.ts -t "git"`
Expected: FAIL — `Row` has no `git` field (type error) / git not rendered.

- [ ] **Step 3: Add `Row.git` and the import**

In `bin/cc-status.ts`, extend the import from `../src/claude-tmux.ts` to include `formatGitState` and `type GitState` (alongside the existing imports). Add the field to the `Row` interface (after `label`):

```ts
  git?: GitState | null; // worktree git status, set in refresh() from the cache; undefined/null = none
```

- [ ] **Step 4: Fold git into `formatRow`'s cluster**

In `formatRow`, replace the cluster line:

```ts
  const cluster = stateLab; // Phase 2 prepends git here
```

with:

```ts
  const git = r.git ? formatGitState(r.git) : "";
  const cluster = git ? `${git}  ${stateLab}` : stateLab;
```

(`stateW` and the `colorTail(l1, stateW, …)` call are unchanged — STATE remains the rightmost text, so the green still lands only on STATE.)

- [ ] **Step 5: Run to verify they pass**

Run: `bun test ./tests/cc-status.test.ts`
Expected: PASS (all, including the new git tests and the unchanged formatRow tests).

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: show worktree git status on cc-status line 1

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 6: Throttled git cache + sweep in `refresh()`

**Files:**
- Modify: `bin/cc-status.ts` (imports, constants, `state`, `refresh()`)

This is the impure interactive layer (intentionally not unit-tested); verify by the suite staying green plus a launch smoke.

- [ ] **Step 1: Add `gitState` to the import and a `GIT_REFRESH_MS` constant**

In `bin/cc-status.ts`, add `gitState` to the import from `../src/claude-tmux.ts`. Add next to `SCROLLOFF` (~51):

```ts
const GIT_REFRESH_MS = 10_000; // git status is swept at most this often, off the render path
```

- [ ] **Step 2: Add git cache fields to `state`**

In the `state` object (after `scrollTop: 0,`):

```ts
  gitCache: new Map<string, GitState | null>(), // GitState is imported in Task 5
  gitSweepAt: 0, // epoch ms of the last git sweep
  gitSweeping: false, // a sweep is in flight (prevents overlap)
```

- [ ] **Step 3: Add the sweep function**

In `bin/cc-status.ts`, add above `refresh()`:

```ts
/**
 * Refresh the git cache for the given worktree paths, at most once per
 * GIT_REFRESH_MS and never overlapping. Runs off the render path; repaints when
 * done so freshly-read git state appears. Prunes cache entries for vanished paths.
 */
async function sweepGit(now: number, paths: string[]): Promise<void> {
  if (state.gitSweeping || now - state.gitSweepAt < GIT_REFRESH_MS) return;
  state.gitSweeping = true;
  state.gitSweepAt = now;
  try {
    await Promise.all(paths.map(async (p) => state.gitCache.set(p, await gitState(p))));
    const live = new Set(paths);
    for (const k of [...state.gitCache.keys()]) if (!live.has(k)) state.gitCache.delete(k);
  } finally {
    state.gitSweeping = false;
  }
  render();
}
```

- [ ] **Step 4: Attach git to rows and trigger the sweep in `refresh()`**

In `refresh()`, after the idle-clock block sets `r.timer`/`r.fresh` (after the `for (const r of state.rows)` loop, ~571) and before the cursor-reassignment check, add:

```ts
  for (const r of state.rows) r.git = state.gitCache.get(paneCwd.get(r.paneId) ?? "") ?? null;
  void sweepGit(now, [...new Set(panes.map((p) => p.path))]);
```

(`paneCwd` and `now` are already in scope earlier in `refresh()`.)

- [ ] **Step 5: Verify the suite stays green**

Run: `bun test ./tests/cc-status.test.ts && bun test ./tests/claude-tmux.test.ts`
Expected: PASS (no unit test drives `refresh()`; this confirms nothing else broke).

- [ ] **Step 6: Launch sanity check**

Run: `( bun bin/cc-status.ts < /dev/null > /dev/null 2>/tmp/cc.err & P=$!; sleep 3; kill $P 2>/dev/null; wait $P 2>/dev/null; echo done; cat /tmp/cc.err )`
Expected: stderr empty (or only an expected `CcError`); NO TypeError/SyntaxError. (If run inside tmux with a Claude pane in a git worktree, line 1 should show `✎`/`↑`/`↓` within ~10s.)

- [ ] **Step 7: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat: throttled git status sweep feeding cc-status rows

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Final verification

- [ ] **Full suite** (needs tmux):

Run: `bun test`
Expected: PASS — pure cc-status + claude-tmux suites.

- [ ] **Spec coverage:** two-line rows (Task 1), height-aware viewport / no split / sticky header (Task 2), `formatGitState` (Task 3), `gitState` vs `main`/`master` + non-git→null (Task 4), git on line 1 left of STATE (Task 5), throttled async cache off the hot path (Task 6), STATE coloring off the fixed index (Task 1 `colorTail`), VER on line 2 / no branch duplication (Task 1 layout). No change to `moveCursor`, `jump`, `preview`, `send`, `onKey`.
