# cc-status fresh-idle color Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Color only the STATE column green for a freshly-idle ("just finished") row, so the three idle sub-states — measured (`○ idle 2m`), just-finished (`○ idle`, green), and unknown-duration (`○ idle`, plain) — are visually distinct.

**Architecture:** Add a transient `fresh` flag to `Row`, set in the monitor's `refresh()` loop (idle, known start, still under the 10s timer threshold). `formatRow` colors just the STATE column for fresh rows via a position-based codepoint splice (the column starts at a fixed index because the layout widths are fixed), applied after the line is built and truncated so truncation can't desync the span.

**Tech Stack:** TypeScript run by Bun, no build step. `bun:test` for unit tests. ANSI SGR escapes for color.

**Spec:** `docs/superpowers/specs/2026-06-12-cc-status-idle-fresh-color-design.md`

---

## File Structure

- **`bin/cc-status.ts`** (modify only) — add `STATE_COL` and `FRESH_COLOR` constants, the pure `colorStateColumn` helper, a `fresh: boolean` field on `Row` (defaulted in `buildRows`), one new branch in `formatRow`, and the `fresh` assignment in `refresh()`. All changes are local to this one tool file; nothing reusable moves to the library.
- **`tests/claude-tmux.test.ts`** (modify only) — unit tests for `colorStateColumn` and the `formatRow` color branches; update the `row()` factory and the one inline `Row` literal to carry `fresh: false`.

No new files. The feature is small and lives entirely in the monitor's existing rendering path.

---

## Task 1: `colorStateColumn` pure helper + layout/color constants

**Files:**
- Modify: `bin/cc-status.ts` (add two constants + exported function)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

In `tests/claude-tmux.test.ts`, extend the EXISTING import line from `../bin/cc-status.ts` (currently `import { buildRows, formatRow, idleTimerText, stateText, trackIdle, type Row } from "../bin/cc-status.ts";`) to also include `colorStateColumn`. Then add:

```ts
test("colorStateColumn wraps the STATE column span, no-ops on short lines", () => {
  // Layout: STATE_COL = 2 (marker) + 30 (SESS_W) + 1 (separator) = 33; STATE_W = 24 → span [33, 57)
  const line = "x".repeat(60);
  expect(colorStateColumn(line, "\x1b[32m")).toBe(
    "x".repeat(33) + "\x1b[32m" + "x".repeat(24) + "\x1b[0m" + "x".repeat(3),
  );
  expect(colorStateColumn("short", "\x1b[32m")).toBe("short"); // shorter than STATE_COL → unchanged
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "colorStateColumn wraps"`
Expected: FAIL — `colorStateColumn` is not exported.

- [ ] **Step 3: Write minimal implementation**

In `bin/cc-status.ts`, the existing width constants are:

```ts
const SESS_W = 30;
const STATE_W = 24;
const VER_W = 8;
```

Add these two constants right after `const VER_W = 8;`:

```ts
const STATE_COL = 2 + SESS_W + 1; // codepoint index where the STATE column starts (marker + name + separator)
const FRESH_COLOR = "\x1b[32m"; // green — a freshly-idle ("just finished") row's STATE column
```

Add the helper near the other pure row formatters (e.g. right before `formatRow`):

```ts
/**
 * Wrap just the STATE column of an already-built, already-truncated row line in
 * `color` … reset, by codepoint position. The column starts at a fixed index
 * (the name/marker widths are constant), so this is splice-safe even after
 * truncation; if a narrow terminal truncated the column away, the line is
 * returned unchanged. The reset lands mid-line so the color never bleeds. Pure.
 */
export function colorStateColumn(line: string, color: string): string {
  const chars = [...line];
  if (chars.length <= STATE_COL) return line;
  const end = Math.min(STATE_COL + STATE_W, chars.length);
  return (
    chars.slice(0, STATE_COL).join("") +
    color +
    chars.slice(STATE_COL, end).join("") +
    "\x1b[0m" +
    chars.slice(end).join("")
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "colorStateColumn wraps"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat: add colorStateColumn helper for per-column row coloring"
```

---

## Task 2: `Row.fresh` field + `formatRow` fresh-idle branch

**Files:**
- Modify: `bin/cc-status.ts` (`Row` interface, `buildRows` default, `formatRow` branch)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

In `tests/claude-tmux.test.ts`, add these tests (the `row()` factory will be updated in Step 3 to include `fresh: false`, so these spread it and override `fresh`):

```ts
test("formatRow: a fresh idle row colors only the STATE column green", () => {
  const r: Row = { ...row("%1", "idle"), fresh: true, timer: null };
  const out = formatRow(r, false, 80);
  expect(out).toContain("○ idle");
  expect(out).toContain("\x1b[32m"); // green
  expect(out).toContain("\x1b[0m"); // reset
  expect(out).not.toContain("\x1b[1;36m"); // not selected
});

test("formatRow: an unknown idle row (not fresh) has no color", () => {
  const r: Row = { ...row("%1", "idle"), fresh: false, timer: null };
  expect(formatRow(r, false, 80)).not.toContain("\x1b["); // plain line, no escapes
});

test("formatRow: a measured idle row (timer set) has no color", () => {
  const r: Row = { ...row("%1", "idle"), fresh: false, timer: "2m" };
  const out = formatRow(r, false, 80);
  expect(out).toContain("○ idle 2m");
  expect(out).not.toContain("\x1b[");
});

test("formatRow: a selected fresh idle row is whole-row cyan, no green", () => {
  const r: Row = { ...row("%1", "idle"), fresh: true, timer: null };
  const out = formatRow(r, true, 80);
  expect(out).toContain("\x1b[1;36m"); // bold cyan whole row
  expect(out).not.toContain("\x1b[32m"); // green never applied when selected
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "formatRow: a fresh idle"`
Expected: FAIL — `fresh` is not a property the `row()` factory returns and `formatRow` has no fresh branch (the type/spread won't color the column, so the assertion `toContain("\x1b[32m")` fails).

- [ ] **Step 3: Implement**

(a) Add `fresh` to the `Row` interface in `bin/cc-status.ts`. The current interface ends:

```ts
  isSelf: boolean;
  label: string; // SESSION column text; gets a ⟨w<n>⟩ suffix when the session repeats
}
```

Add the field before `label` (any position is fine; keep it grouped with the other state-ish fields):

```ts
  state: "busy" | "waiting" | "idle" | "unknown";
  timer: string | null;
  fresh: boolean; // idle, known start, still under the timer threshold — "just finished"
```

(i.e. insert `fresh: boolean;` right after the `timer: string | null;` line.)

(b) Default it `false` in `buildRows`. The returned object currently is:

```ts
      return {
        session: p.session,
        paneId: p.paneId,
        windowIndex: p.windowIndex,
        state,
        timer,
        ver: p.cmd,
        title: p.title,
        isSelf: p.paneId === selfPaneId,
        label,
      };
```

Add `fresh: false,` after `timer,`:

```ts
        state,
        timer,
        fresh: false,
        ver: p.cmd,
```

(c) Add the fresh branch to `formatRow`. It currently ends:

```ts
  if (selected) return `\x1b[1;36m${line}\x1b[0m`;
  if (r.state === "waiting") return `\x1b[1;33m${line}\x1b[0m`; // bold yellow — needs you
  return line; // idle and the `· …` placeholder render in the normal row color
```

Insert the fresh branch between the waiting branch and the final return:

```ts
  if (selected) return `\x1b[1;36m${line}\x1b[0m`;
  if (r.state === "waiting") return `\x1b[1;33m${line}\x1b[0m`; // bold yellow — needs you
  if (r.state === "idle" && r.fresh) return colorStateColumn(line, FRESH_COLOR); // just finished
  return line; // measured idle, unknown idle, and the `· …` placeholder render normal
```

(d) Update the `row()` test factory in `tests/claude-tmux.test.ts` to include `fresh: false`:

```ts
function row(paneId: string, state: Row["state"]): Row {
  return {
    session: "s", paneId, windowIndex: "0", state, timer: null, fresh: false,
    ver: "2.1.170", title: "", isSelf: false, label: "s",
  };
}
```

(e) Update the one inline `Row` literal in the existing waiting-row test (so the file stays type-clean). It currently reads:

```ts
  const row: Row = {
    session: "s", paneId: "%1", windowIndex: "1", state: "waiting", timer: null,
    ver: "2.1.170", title: "t", isSelf: false, label: "s",
  };
```

Add `fresh: false`:

```ts
  const row: Row = {
    session: "s", paneId: "%1", windowIndex: "1", state: "waiting", timer: null, fresh: false,
    ver: "2.1.170", title: "t", isSelf: false, label: "s",
  };
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "formatRow"`
Expected: PASS — all four new tests plus the existing waiting-row test.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat: color the STATE column green for a freshly-idle row"
```

---

## Task 3: Set `fresh` in `refresh()`

**Files:**
- Modify: `bin/cc-status.ts` (the idle-timer loop in `refresh()`)

This task is the impure glue; it has no unit test (the rendering and the flag semantics are covered by Task 2). Verify by running the full suite and a build, then optionally the live monitor.

- [ ] **Step 1: Set the flag where idle timers are computed**

In `refresh()`, the current loop is:

```ts
  for (const r of state.rows) {
    if (r.state === "idle") {
      const since = state.idleSince.get(r.paneId);
      if (since !== undefined) r.timer = idleTimerText(since, now);
    }
  }
```

Replace it with:

```ts
  for (const r of state.rows) {
    if (r.state === "idle") {
      const since = state.idleSince.get(r.paneId);
      if (since !== undefined) {
        r.timer = idleTimerText(since, now);
        // fresh = known start, still under the threshold (timer hidden), not in the future
        r.fresh = r.timer === null && now >= since;
      }
    }
  }
```

Rows with no `idleSince` entry (unknown duration) keep the `fresh: false` default from `buildRows`, so they render plain — exactly the "unknown" case.

- [ ] **Step 2: Run the full suite (nothing regressed)**

Run: `bun test`
Expected: PASS — all existing tests plus Tasks 1–2.

- [ ] **Step 3: Build sanity check**

Run: `bun build bin/cc-status.ts --target=bun > /dev/null && echo "build OK"`
Expected: `build OK`.

- [ ] **Step 4: Optional live verification**

Run: `bun bin/cc-status.ts`
Expected:
- A session you watch finish (busy → idle) shows `○ idle` with the STATE column green for ~10s, then turns normal and starts showing `○ idle 11s`, `12s`, …
- A session that was already idle on a shared cwd at launch shows a plain (non-green) `○ idle` — unknown duration.
- Selected row is still whole-row cyan; waiting is still whole-row yellow.
Press `q` to quit.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat: mark freshly-idle rows in cc-status refresh loop"
```

---

## Self-Review

**Spec coverage:**
- Three idle sub-states distinguished → Task 2 `formatRow` branch (fresh → green) + Task 3 (`fresh` set only for known-start-under-threshold); measured (timer) and unknown (no entry) stay plain.
- Color only the STATE column, not the row → Task 1 `colorStateColumn` (position-based splice) + Task 2 branch uses it.
- Fresh = known start && timer null && now ≥ since → Task 3 assignment.
- Selected/waiting precedence preserved → Task 2 branch ordered after both whole-row branches; Task 2 test "selected fresh idle is cyan, no green".
- Truncation-safe / no-op when column truncated → Task 1 `colorStateColumn` length guard + test.
- `FRESH_COLOR` single tunable → Task 1 constant.
- Reset lands mid-line, no bleed → Task 1 helper appends `\x1b[0m`.

**Placeholder scan:** No TBD/TODO/"handle edge cases"/"similar to" — every code step shows full code or exact commands.

**Type consistency:** `colorStateColumn(line, color)` signature identical in Task 1 definition, Task 1 test, and Task 2 `formatRow` call. `Row.fresh: boolean` added in Task 2, defaulted in `buildRows` (Task 2) and the `row()` factory (Task 2), set in Task 3. `STATE_COL` / `STATE_W` / `FRESH_COLOR` defined in Task 1, used in Task 1 helper and Task 2 branch. The `r.fresh` / `r.timer` / `state.idleSince` names match the existing `refresh()` code.
