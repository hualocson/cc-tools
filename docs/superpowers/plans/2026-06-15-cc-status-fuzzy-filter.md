# cc-status `/` Fuzzy Filter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an inline `/` search to the cc-status monitor that fuzzy-filters the
session list in place, ranked best-first, with `Ctrl-J/K` to move, `Enter` to jump,
and `Esc` to clear (transient).

**Architecture:** Two pure, unit-tested functions (`fuzzyScore`, `filterRows`) do
the matching; a new `"filter"` `Mode` and a small set of edits to the untested
interactive loop (`onKey`, `render`, `footer`, `refresh`, `moveCursor`) wire it in.
Filtering is applied at render time over `state.rows`, so the 1s refresh keeps the
results live. Session grouping is dropped while filtering (ranking reorders rows).

**Tech Stack:** TypeScript run by Bun; `bun:test`. No new dependencies. Spec:
`docs/superpowers/specs/2026-06-15-cc-status-fuzzy-filter-design.md`.

---

## File structure

- `bin/cc-status.ts` — add `path` to `Row`; add `fuzzyScore` + `filterRows` (pure,
  in the tested upper region); add `"filter"` to `Mode`, `query` to `state`, and
  the interactive wiring (`visibleRows`, `reparkCursor`, `onKey` branch, `footer`
  branch, `render`/`refresh`/`moveCursor`/`spinTimer` edits); update `HELP` + footer.
- `tests/cc-status.test.ts` — tests for `path` on `buildRows`, `fuzzyScore`,
  `filterRows`. (The interactive loop stays untested, per repo convention.)

---

## Task 1: Add a searchable `path` field to `Row`

The matcher searches a row's cwd, but `Row` has no `path` today (cwd lives only in
refresh's `paneCwd` map). `buildRows` already receives `Pane[]`, and `Pane.path`
exists — so the field is populated purely, no refresh change.

**Files:**
- Modify: `bin/cc-status.ts` (`Row` interface ~line 34-48; `buildRows` literal ~line 514-527)
- Modify: `tests/cc-status.test.ts` (`row()` helper ~line 32-45)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Add after the existing `buildRows: identity…` test (around line 178):

```ts
test("buildRows: carries the pane cwd as path", () => {
  const panes = [pane({ session: "a", paneId: "%1", path: "/home/me/work/bp" })];
  const cur = new Map([["%1", "q"]]);
  const rows = buildRows(panes, cur, cur, "");
  expect(rows[0].path).toBe("/home/me/work/bp");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "carries the pane cwd"`
Expected: FAIL — `expect(received).toBe(expected)` with `received: undefined`.

- [ ] **Step 3: Implement — add the field and populate it**

In the `Row` interface, add after `label` (line 46):

```ts
  label: string; // SESSION column text; gets a ⟨w<n>⟩ suffix when the session repeats
  path: string; // pane cwd; searched by the / filter, otherwise display-agnostic
  git?: GitState | null; // worktree git status, set in refresh() from the cache; undefined/null = none
```

In the `buildRows` return literal, add after `label,` (line 526):

```ts
        isSelf: p.paneId === selfPaneId,
        label,
        path: p.path,
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "carries the pane cwd"`
Expected: PASS.

- [ ] **Step 5: Keep the test `row()` helper honest**

In `tests/cc-status.test.ts`, add `path` to the `row()` default (after `label: "bp#710",`, line 43):

```ts
  label: "bp#710",
  path: "/work/bp",
```

Run: `bun test tests/cc-status.test.ts`
Expected: PASS (full file still green).

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): add searchable path field to Row"
```

---

## Task 2: `fuzzyScore` — pure subsequence match scorer

**Files:**
- Modify: `bin/cc-status.ts` (add near the other pure helpers, e.g. just after `isFresh`, ~line 612)
- Modify: `tests/cc-status.test.ts` (import + tests)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to the import block in `tests/cc-status.test.ts` (inside the `{ … }` from `../bin/cc-status.ts`):

```ts
  fuzzyScore,
```

Add these tests at the end of the file:

```ts
test("fuzzyScore: a subsequence match returns a number", () => {
  expect(typeof fuzzyScore("bp", "bp#704")).toBe("number");
  expect(typeof fuzzyScore("b74", "bp#704")).toBe("number");
});

test("fuzzyScore: a non-subsequence returns null", () => {
  expect(fuzzyScore("zz", "bp#704")).toBeNull();
  expect(fuzzyScore("704x", "bp#704")).toBeNull();
});

test("fuzzyScore: empty query is permissive (score 0)", () => {
  expect(fuzzyScore("", "anything")).toBe(0);
});

test("fuzzyScore: case-insensitive", () => {
  expect(fuzzyScore("BP", "bp#704")).not.toBeNull();
});

test("fuzzyScore: contiguous/boundary match outscores a scattered one", () => {
  const tight = fuzzyScore("bp", "bp#704")!; // b@0 boundary, p@1 contiguous
  const loose = fuzzyScore("bp", "backup-please")!; // b@0, p far away
  expect(tight).toBeGreaterThan(loose);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "fuzzyScore"`
Expected: FAIL — `fuzzyScore is not a function` / `not defined`.

- [ ] **Step 3: Implement `fuzzyScore` (+ a private `isBoundary`)**

Add after `isFresh` (around line 612):

```ts
/** True when position `i` in lowercased `t` starts a "word": index 0, after a
 * separator (#-/_ space or dot), or across a digit↔letter transition. */
function isBoundary(t: string, i: number): boolean {
  if (i === 0) return true;
  const prev = t[i - 1];
  const cur = t[i];
  if ("#-/_. ".includes(prev)) return true;
  const prevDigit = prev >= "0" && prev <= "9";
  const curDigit = cur >= "0" && cur <= "9";
  return prevDigit !== curDigit;
}

/**
 * Case-insensitive fuzzy (subsequence) match score. Returns null when `query` is
 * not a subsequence of `text`; otherwise a number where higher = a better match.
 * Greedy left-to-right; rewards contiguous runs, word-boundary hits, and earlier
 * positions. An empty query scores 0 (matches everything). Pure.
 */
export function fuzzyScore(query: string, text: string): number | null {
  if (query === "") return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let qi = 0;
  let score = 0;
  let prev = -2; // index in t of the previously matched char
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    let bonus = 1;
    if (ti === prev + 1) bonus += 3; // contiguous run
    if (isBoundary(t, ti)) bonus += 2; // start of a word
    bonus += Math.max(0, 3 - ti * 0.1); // earlier is slightly better
    score += bonus;
    prev = ti;
    qi++;
  }
  return qi === q.length ? score : null;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "fuzzyScore"`
Expected: PASS (all 5).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): fuzzyScore pure subsequence match scorer"
```

---

## Task 3: `filterRows` — rank rows by best field match

**Files:**
- Modify: `bin/cc-status.ts` (add right after `fuzzyScore`)
- Modify: `tests/cc-status.test.ts` (import + tests)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to the same import block:

```ts
  filterRows,
```

Add these tests at the end of the file (they rely on the `row()` helper):

```ts
test("filterRows: empty query returns rows unchanged, original order", () => {
  const rows = [row({ paneId: "%1" }), row({ paneId: "%2" })];
  expect(filterRows(rows, "").map((r) => r.paneId)).toEqual(["%1", "%2"]);
  expect(filterRows(rows, "   ").map((r) => r.paneId)).toEqual(["%1", "%2"]);
});

test("filterRows: matches across label, session, branch, path", () => {
  const byBranch = row({ paneId: "%b", label: "x", session: "x", path: "/x",
    git: { branch: "feature-login", dirty: 0, ahead: 0, behind: 0 } });
  const byPath = row({ paneId: "%p", label: "y", session: "y", path: "/home/me/payments" });
  const rows = [byBranch, byPath];
  expect(filterRows(rows, "login").map((r) => r.paneId)).toEqual(["%b"]);
  expect(filterRows(rows, "paym").map((r) => r.paneId)).toEqual(["%p"]);
});

test("filterRows: a non-matching query returns []", () => {
  expect(filterRows([row({ label: "bp", session: "bp", path: "/bp" })], "zzz")).toEqual([]);
});

test("filterRows: ranks the better match first", () => {
  const tight = row({ paneId: "%t", label: "bp#704", session: "bp#704", path: "/bp" });
  const loose = row({ paneId: "%l", label: "backup-please", session: "backup-please", path: "/x" });
  expect(filterRows([loose, tight], "bp").map((r) => r.paneId)).toEqual(["%t", "%l"]);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "filterRows"`
Expected: FAIL — `filterRows is not a function`.

- [ ] **Step 3: Implement `filterRows`**

Add directly after `fuzzyScore`:

```ts
/**
 * Filter + rank rows for the `/` search. An empty/whitespace query returns the
 * input unchanged (preserves grouping order). Otherwise each row is scored by the
 * BEST fuzzyScore across its label, session, branch, and path; non-matches drop;
 * survivors sort by score descending (stable — ties keep input order). Pure.
 */
export function filterRows(rows: Row[], query: string): Row[] {
  if (query.trim() === "") return rows;
  const scored: { row: Row; score: number }[] = [];
  for (const r of rows) {
    const fields = [r.label, r.session, r.git?.branch ?? "", r.path];
    let best: number | null = null;
    for (const f of fields) {
      const s = fuzzyScore(query, f);
      if (s !== null && (best === null || s > best)) best = s;
    }
    if (best !== null) scored.push({ row: r, score: best });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.row);
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "filterRows"`
Expected: PASS (all 4).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): filterRows ranks rows by best field match"
```

---

## Task 4: Wire `"filter"` mode into the interactive loop

This task edits the untested interactive section (`// interactive loop (untested)`).
No automated test — verify by running the monitor (Step 7). Make all edits, then
run the full suite to confirm nothing pure regressed, then verify by hand.

**Files:**
- Modify: `bin/cc-status.ts` — `Mode` (~616), `state` (~618-636), `footer` (~698),
  `render` (~722), `refresh` cursor-fallback (~840-842), `moveCursor` (~846-850),
  new helpers near `moveCursor`, `onKey` (~933-984), `spinTimer` (~1028).

- [ ] **Step 1: Extend the Mode union and state**

Line 616:

```ts
type Mode = "list" | "compose" | "confirm" | "filter";
```

In `state` (after `flash: "",`, line 624):

```ts
  flash: "", // transient footer message, cleared on the next refresh tick
  query: "", // filter-mode search text; "" when not filtering
```

- [ ] **Step 2: Add `visibleRows` + `reparkCursor` helpers**

Insert immediately before `moveCursor` (line 846):

```ts
/** Rows currently shown: filtered + ranked in filter mode, else all of them. */
function visibleRows(): Row[] {
  return state.mode === "filter" ? filterRows(state.rows, state.query) : state.rows;
}

/** Keep the cursor on a visible row; park it on the top match when it falls out. */
function reparkCursor(): void {
  const vis = visibleRows();
  if (!vis.some((r) => r.paneId === state.cursorPane)) state.cursorPane = vis[0]?.paneId ?? "";
}
```

- [ ] **Step 3: Make `moveCursor` operate over the visible list**

Replace `moveCursor` (lines 846-850):

```ts
function moveCursor(delta: number): void {
  const vis = visibleRows();
  const i = vis.findIndex((r) => r.paneId === state.cursorPane);
  const ni = Math.max(0, Math.min(vis.length - 1, (i < 0 ? 0 : i) + delta));
  state.cursorPane = vis[ni]?.paneId ?? state.cursorPane;
}
```

- [ ] **Step 4: Render the filtered list**

In `render` (line 722), replace:

```ts
  const display = buildDisplay(state.rows);
```

with:

```ts
  const display = buildDisplay(visibleRows());
```

- [ ] **Step 5: Add the filter footer**

In `footer` (after the `compose` block, before the `confirm` block, ~line 706), add:

```ts
  if (state.mode === "filter") {
    const n = visibleRows().length;
    return [`/ ${state.query}  ${n} match${n === 1 ? "" : "es"}`];
  }
```

Also extend the list-mode help string (line 713) to mention the key — insert `/ filter · ` before `↑↓ move`:

```ts
  const help = `${state.rows.length} sessions · ${busy} ${GLYPHS.state.busy} busy · ${waiting} ${GLYPHS.state.waiting} waiting · / filter · ↑↓ move · ↵ go · m msg · q quit`;
```

- [ ] **Step 6: Wire the keys**

(a) Enter filter from list mode. In `onKey`, inside the `if (state.mode === "list")`
block, BEFORE the `switch (key.name)` (right after the `key.ctrl && key.name === "c"`
guard, line 935), add:

```ts
    if (str === "/" && !key.ctrl && !key.meta) {
      state.mode = "filter";
      state.query = "";
      render();
      return;
    }
```

(b) Add the filter-mode branch. After the `else if (state.mode === "confirm")`
block closes (line 983, before the final `}` of `onKey`), add:

```ts
  } else if (state.mode === "filter") {
    if (key.ctrl && key.name === "c") return shutdown(0);
    if (key.name === "escape") {
      state.mode = "list";
      state.query = "";
    } else if (key.name === "return") {
      // Enter (\r) = jump to the selected match, then drop the transient filter.
      state.mode = "list";
      state.query = "";
      void jump();
      render();
      return;
    } else if ((key.ctrl && key.name === "j") || key.name === "enter" || key.name === "down") {
      // Ctrl-J arrives as a linefeed (\n) — matched here as ctrl+j OR name "enter",
      // distinct from Enter's "return" (\r), so it never triggers the jump above.
      moveCursor(1);
    } else if ((key.ctrl && key.name === "k") || key.name === "up") {
      moveCursor(-1);
    } else if (key.name === "backspace") {
      state.query = state.query.slice(0, -1);
      reparkCursor();
    } else if (str && !key.ctrl && !key.meta) {
      state.query += str;
      reparkCursor();
    } else {
      return;
    }
    render();
  }
```

- [ ] **Step 7: Extend the refresh cursor-fallback to filter mode**

Replace the block at lines 840-842:

```ts
  if (state.mode === "list" && !state.rows.some((r) => r.paneId === state.cursorPane)) {
    state.cursorPane = state.rows[0]?.paneId ?? "";
  }
```

with:

```ts
  if (state.mode === "list" || state.mode === "filter") reparkCursor();
```

- [ ] **Step 8: Let the spinner keep animating during filter mode**

In `spinTimer` (line 1028), replace:

```ts
    if (state.mode !== "list") return; // don't repaint over the composer/confirm prompt
```

with:

```ts
    if (state.mode === "compose" || state.mode === "confirm") return; // don't repaint over a prompt
```

- [ ] **Step 9: Run the full suite (no pure regressions)**

Run: `bun test`
Expected: PASS — all tests green (same count as before plus Tasks 1-3's additions).

- [ ] **Step 10: Manual verification (the interactive loop has no automated test)**

Run in a tmux session with at least two Claude panes: `bun bin/cc-status.ts`

Verify each:
- Press `/` → footer becomes `/   N matches`; list narrows as you type.
- Type a fragment of a session/branch/path → only matches show, best first.
- `Ctrl-J` / `Ctrl-K` move the cursor among matches; `↑`/`↓` also work. **Confirm
  `Ctrl-J` moves down and does NOT jump** (the \n-vs-\r distinction). If `Ctrl-J`
  jumps instead, log the keypress (`console.error(JSON.stringify({str,key}))` at the
  top of `onKey`, observe, adjust the matched `key.name`) — the defensive
  `name === "enter"` clause should already cover it.
- `Enter` jumps to the selected pane and the filter is gone on return.
- `Esc` clears the filter back to the full grouped list.
- Let it sit ~2s while filtered → the list stays filtered and refreshes live; a
  finished pane's cursor re-parks rather than vanishing.

- [ ] **Step 11: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat(cc-status): / fuzzy-filter mode (Ctrl-J/K move, Enter jump, Esc clear)"
```

---

## Task 5: Document the `/` filter in `HELP`

**Files:**
- Modify: `bin/cc-status.ts` (`HELP` string, ~line 655-659)

- [ ] **Step 1: Add the key to the in-app HELP**

In the `In the monitor:` block of `HELP` (after the `↑/↓ or k/j` line, line 656):

```ts
In the monitor:
  ↑/↓ or k/j   move the selection
  /            fuzzy-filter the list (Ctrl-J/K move · ↵ jump · Esc clear)
  Enter        switch the tmux client to the selected pane
```

- [ ] **Step 2: Verify the help renders**

Run: `bun bin/cc-status.ts help`
Expected: output includes the `/   fuzzy-filter the list …` line.

- [ ] **Step 3: Commit**

```bash
git add bin/cc-status.ts
git commit -m "docs(cc-status): document the / fuzzy filter in HELP"
```

---

## Self-review notes

- **Spec coverage:** identity-field matching (label/session/branch/path) → Tasks 1+3;
  fuzzy ranked subsequence → Task 2; flat list during filter (grouping dropped via
  `buildDisplay(visibleRows())` + ranked order) → Task 4 Step 4; Ctrl-J/K + arrows →
  Task 4 Step 6; transient clear on Enter/Esc → Task 4 Step 6; live refresh + cursor
  re-park → Task 4 Steps 5/7; docs → Task 5. Edge cases (no matches → `0 matches`,
  Enter no-op via `jump()` finding no row; literal `/` appended in-mode) fall out of
  the implemented branches.
- **Type consistency:** `Row.path` (Task 1) is read by `filterRows` (Task 3) and
  defaulted in the test `row()` helper; `visibleRows`/`reparkCursor`/`filterRows`
  names are used consistently across Task 4.
- **Out of scope (unchanged):** external `fzf` binary, searching live doing/prompt
  text, sticky filters, state-based filtering.
