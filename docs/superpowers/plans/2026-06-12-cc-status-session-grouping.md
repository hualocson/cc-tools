# cc-status Session Grouping Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** In the `cc-status` monitor, display multiple Claudes that share one tmux session grouped under a bold session header with `w<n>` child rows; single-Claude sessions stay flat.

**Architecture:** Grouping is a pure display concern. A new `buildDisplay(rows)` interleaves header lines into the already-sorted `Row[]`; `renderFrame` iterates that instead of the rows directly. The selectable `Row[]` (keyed by `paneId`), `moveCursor`, the cursor, `jump`, `preview`, and `send` are untouched, so navigation naturally skips headers.

**Tech Stack:** Bun + TypeScript; pure string/array functions in `bin/cc-status.ts` (no library or tmux change).

**Reference:** Spec `docs/superpowers/specs/2026-06-12-cc-status-session-grouping-design.md`.

**Context for the implementer:** `bin/cc-status.ts` already exports the pure functions `formatRow(r, selected, cols)`, `renderFrame(rows, cursorPane, cols, footer)`, `buildRows(...)`, and the `Row` interface (`{ session, paneId, windowIndex, busy, timer, ver, title, isSelf, label }`). Existing helpers in that file: `truncate(s, n)`, `fit(s, n)` (truncate-then-pad), and constants `SESS_W = 30`, `STATE_W = 11`, `VER_W = 8`, `HEADER`. `buildRows` already sorts rows by session name then window index and sets `row.label` to `"<session> ⟨w<n>⟩"` for duplicate sessions / `"<session>"` for singletons. Tests live in `tests/cc-status.test.ts`, which has a `row(overrides)` factory. Run tests with `bun test` (or `bun test cc-status`).

---

## File structure

- **Modify** `bin/cc-status.ts` — add `DisplayLine` type, pure `buildDisplay()` and `formatHeader()`; add a `grouped` param to `formatRow()`; rewire `renderFrame()`.
- **Modify** `tests/cc-status.test.ts` — tests for all of the above.
- **Modify** `README.md` — adjust the multi-Claude wording to mention grouping.

---

## Task 1: `buildDisplay` + `DisplayLine`

**Files:** Modify `bin/cc-status.ts`; Test `tests/cc-status.test.ts`

- [ ] **Step 1: Write failing tests**

Add to `tests/cc-status.test.ts` (extend the import from `"../bin/cc-status.ts"` to include `buildDisplay`):

```ts
test("buildDisplay: singletons produce no headers", () => {
  const rows = [row({ session: "a", paneId: "%1", label: "a" }), row({ session: "b", paneId: "%2", label: "b" })];
  const d = buildDisplay(rows);
  expect(d.every((x) => x.kind === "row")).toBe(true);
  expect(d.length).toBe(2);
});

test("buildDisplay: a multi-pane session gets a header then grouped children", () => {
  const rows = [
    row({ session: "bp#710", paneId: "%1", windowIndex: "1", busy: false }),
    row({ session: "bp#710", paneId: "%2", windowIndex: "2", busy: true }),
  ];
  const d = buildDisplay(rows);
  expect(d[0]).toEqual({ kind: "header", session: "bp#710", count: 2, busy: 1 });
  expect(d[1]).toMatchObject({ kind: "row", grouped: true });
  expect(d[2]).toMatchObject({ kind: "row", grouped: true });
  expect((d[1] as { row: Row }).row.paneId).toBe("%1"); // window order preserved
});

test("buildDisplay: mixes a singleton and a group in order", () => {
  const rows = [
    row({ session: "alpha", paneId: "%9", label: "alpha" }),
    row({ session: "bp#710", paneId: "%1", windowIndex: "1" }),
    row({ session: "bp#710", paneId: "%2", windowIndex: "2" }),
  ];
  const d = buildDisplay(rows);
  expect(d.map((x) => x.kind)).toEqual(["row", "header", "row", "row"]);
  expect((d[0] as { grouped: boolean }).grouped).toBe(false);
});
```

- [ ] **Step 2: Run, verify fail**

Run: `bun test cc-status`
Expected: FAIL — `buildDisplay is not a function`.

- [ ] **Step 3: Implement**

In `bin/cc-status.ts`, add directly above `renderFrame` (and after `formatRow`):

```ts
export type DisplayLine =
  | { kind: "header"; session: string; count: number; busy: number }
  | { kind: "row"; row: Row; grouped: boolean };

/**
 * Interleave session-group headers into the (already session→window sorted) rows.
 * A session with one Claude stays a single flat row; a session with several gets
 * a header followed by its rows as grouped children. Pure — display only; the
 * selectable Row[] is unchanged, so headers never affect navigation.
 */
export function buildDisplay(rows: Row[]): DisplayLine[] {
  const out: DisplayLine[] = [];
  let i = 0;
  while (i < rows.length) {
    let j = i;
    while (j < rows.length && rows[j].session === rows[i].session) j++;
    const group = rows.slice(i, j);
    if (group.length === 1) {
      out.push({ kind: "row", row: group[0], grouped: false });
    } else {
      out.push({
        kind: "header",
        session: group[0].session,
        count: group.length,
        busy: group.filter((r) => r.busy).length,
      });
      for (const r of group) out.push({ kind: "row", row: r, grouped: true });
    }
    i = j;
  }
  return out;
}
```

- [ ] **Step 4: Run, verify pass**

Run: `bun test cc-status` then `bun test`
Expected: all green.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add buildDisplay session-grouping display model"
```
End commit body with: `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`

---

## Task 2: `formatHeader` + `formatRow` grouped child rendering

**Files:** Modify `bin/cc-status.ts`; Test `tests/cc-status.test.ts`

- [ ] **Step 1: Write failing tests**

Add to `tests/cc-status.test.ts` (extend the import to include `formatHeader`):

```ts
test("formatHeader: bold session summary", () => {
  const h = formatHeader({ session: "bp#710", count: 2, busy: 1 }, 80);
  expect(h.startsWith("\x1b[1m")).toBe(true);
  expect(h).toContain("bp#710  (2 · 1 busy)");
  expect(h.endsWith("\x1b[0m")).toBe(true);
});

test("formatRow grouped: child shows window index, indented, no session name", () => {
  const line = formatRow(row({ windowIndex: "2", busy: true, timer: "53s" }), false, 80, true);
  expect(line.startsWith("    ")).toBe(true); // 2-space indent + 2-space (unselected) marker
  expect(line).toContain("w2");
  expect(line).toContain("● busy 53s");
  expect(line).not.toContain("bp#710"); // the session name lives in the header
});

test("formatRow grouped + selected: bold-cyan with the marker on the child", () => {
  const line = formatRow(row({ windowIndex: "1" }), true, 80, true);
  expect(line).toContain("\x1b[1;36m");
  expect(line).toContain("▸ w1");
  expect(line.endsWith("\x1b[0m")).toBe(true);
});
```

- [ ] **Step 2: Run, verify fail**

Run: `bun test cc-status`
Expected: FAIL — `formatHeader is not a function`, and the grouped-`formatRow` assertions fail (the current `formatRow` ignores a 4th arg).

- [ ] **Step 3: Implement**

In `bin/cc-status.ts`, add `formatHeader` next to `formatRow`:

```ts
/** A bold session-group header line, e.g. "bp#710  (2 · 1 busy)". Pure. */
export function formatHeader(h: { session: string; count: number; busy: number }, cols: number): string {
  return `\x1b[1m${truncate(`${h.session}  (${h.count} · ${h.busy} busy)`, cols)}\x1b[0m`;
}
```

Replace the existing `formatRow` with the grouped-aware version (adds the optional `grouped` param; flat behavior unchanged):

```ts
/**
 * Render one table row, truncated to the terminal width. Pure. A grouped child
 * (grouped=true) shows "w<n>" indented 2 spaces under its session header; a flat
 * row shows the full session label. Widths line up: flat = 2(marker)+SESS_W,
 * child = 2(indent)+2(marker)+(SESS_W-2), so STATE/VER/TITLE stay column-aligned.
 * The selected row is wrapped in bold-cyan; the reset lands before renderFrame's
 * per-line clear-to-EOL, so the colour never bleeds into the next line.
 */
export function formatRow(r: Row, selected: boolean, cols: number, grouped = false): string {
  const marker = selected ? "▸ " : "  ";
  const state = r.busy ? `● busy${r.timer ? " " + r.timer : ""}` : "○ idle";
  const you = r.isSelf ? " (you)" : "";
  const name = grouped
    ? `  ${marker}${fit("w" + r.windowIndex, SESS_W - 2)}`
    : `${marker}${fit(r.label, SESS_W)}`;
  const line = truncate(`${name} ${fit(state, STATE_W)} ${fit(r.ver, VER_W)} ${r.title}${you}`, cols);
  return selected ? `\x1b[1;36m${line}\x1b[0m` : line;
}
```

- [ ] **Step 4: Run, verify pass**

Run: `bun test cc-status` then `bun test`
Expected: all green — the existing `formatRow` tests (which call it with three args → `grouped` defaults to `false`) still pass unchanged.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add formatHeader and grouped-child formatRow rendering"
```
End commit body with the Co-Authored-By trailer.

---

## Task 3: Wire `renderFrame` + docs

**Files:** Modify `bin/cc-status.ts`; Test `tests/cc-status.test.ts`; Modify `README.md`

- [ ] **Step 1: Write the failing test**

Add to `tests/cc-status.test.ts`:

```ts
test("renderFrame: a duplicate session renders a header and w<n> children", () => {
  const rows = [
    row({ session: "bp#710", paneId: "%1", windowIndex: "1", label: "bp#710 ⟨w1⟩" }),
    row({ session: "bp#710", paneId: "%2", windowIndex: "2", label: "bp#710 ⟨w2⟩" }),
  ];
  const frame = renderFrame(rows, "%1", 80, []);
  expect(frame).toContain("bp#710  (2 · 0 busy)"); // the group header
  expect(frame).toContain("w1");
  expect(frame).toContain("w2");
});

test("renderFrame: a single-Claude session shows no header", () => {
  const frame = renderFrame([row({ session: "solo", paneId: "%1", label: "solo" })], "%1", 80, []);
  expect(frame).not.toContain("(1 · "); // no "(count · busy)" header for a singleton
  expect(frame).toContain("solo");
});
```

- [ ] **Step 2: Run, verify fail**

Run: `bun test cc-status`
Expected: FAIL — the current `renderFrame` iterates `rows` directly and emits no header, so `toContain("bp#710  (2 · 0 busy)")` fails.

- [ ] **Step 3: Implement**

In `bin/cc-status.ts`, replace the body of `renderFrame` so it iterates `buildDisplay(rows)`:

```ts
export function renderFrame(rows: Row[], cursorPane: string, cols: number, footer: string[]): string {
  const lines: string[] = [truncate(HEADER, cols)];
  if (rows.length === 0) {
    lines.push(truncate("  no Claude sessions running", cols));
  } else {
    for (const d of buildDisplay(rows)) {
      if (d.kind === "header") lines.push(formatHeader(d, cols));
      else lines.push(formatRow(d.row, d.row.paneId === cursorPane, cols, d.grouped));
    }
  }
  lines.push("");
  for (const f of footer) lines.push(truncate(f, cols));

  let frame = "\x1b[?2026h\x1b[H";
  for (const l of lines) frame += l + "\x1b[K\r\n";
  frame += "\x1b[J\x1b[?2026l";
  return frame;
}
```

- [ ] **Step 4: Run, verify pass**

Run: `bun test cc-status` then `bun test`
Expected: all green, including the existing `renderFrame` tests (their rows are distinct-session singletons → still flat) and the two new ones.

- [ ] **Step 5: Non-interactive startup check**

The loop is unchanged, but confirm nothing regressed (macOS has no `timeout`; background-kill):
```bash
tmux new-session -d -s cctest-grp sh
bun bin/cc-status.ts </dev/null >/tmp/ccgrp-out.txt 2>/tmp/ccgrp-err.txt &
PID=$!; sleep 3; kill -TERM $PID 2>/dev/null; wait $PID 2>/dev/null; echo "exit=$?"
echo "--- stderr (must be empty) ---"; cat /tmp/ccgrp-err.txt
tmux kill-session -t cctest-grp
```
Expected: empty stderr, clean shutdown.

- [ ] **Step 6: Update README**

In `README.md`, find the multi-Claude paragraph that currently reads:
```
session (split panes or several windows) are handled individually: `cc-status`
lists them as separate rows — disambiguated with a `⟨w<n>⟩` suffix — and
selects, jumps to, and messages the chosen pane.
```
Replace that portion with:
```
session (split panes or several windows) are handled individually: `cc-status`
groups them under a bold session header (`bp#710  (2 · 1 busy)`) with each pane
as an indented `w<n>` child row, and selects, jumps to, and messages the chosen
pane.
```
(Leave the rest of the paragraph — the `cc-msg send` ambiguity sentence — as is.)

- [ ] **Step 7: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts README.md
git commit -m "feat: cc-status groups multi-Claude sessions under a header"
```
End commit body with the Co-Authored-By trailer.

---

## Self-review notes

- **Spec coverage:** group only multi-Claude sessions → `buildDisplay` group-size branch (Task 1); header `name (N · M busy)` + bold → `formatHeader` (Task 2); child `w<n>` + indent + alignment → `formatRow` grouped branch (Task 2); render integration + empty-state preserved → `renderFrame` (Task 3); headers non-selectable / navigation unchanged → guaranteed by keeping `Row[]`/`moveCursor`/`cursorPane` untouched (no task needed — explicitly verified by the unchanged loop and the startup check); docs → Task 3.
- **Type consistency:** `DisplayLine` (Task 1) is consumed by `renderFrame` (Task 3) via `d.kind`/`d.row`/`d.grouped`/`d.session`/`d.count`/`d.busy`; `formatHeader`'s param shape `{session,count,busy}` matches the `header` variant; `formatRow`'s new 4th param `grouped` defaults `false`, so the three-arg calls in the existing loop and tests are unaffected.
- **No library/tmux change**; `buildRows`, `moveCursor`, `jump`, `preview`, `send` untouched.
- **Risk:** display-only; the only behavioral surface is rendering, fully covered by pure tests; the live look is a manual glance.
```
