# cc-status Waiting-State Detection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `waiting` state (Claude blocked on a prompt and needs you) plus a first-frame `placeholder` to `cc-status`, surfaced distinctly and shared with `--if-idle` send-gating.

**Architecture:** One pure `isWaitingPrompt(capture)` detector in the shared library feeds both the monitor's per-frame `classifyState` and the send-gating `paneIsIdle`, so display and gating never disagree. `classifyState` returns a 3-way `state`; `cc-status` adds a 4th render-only `unknown` placeholder for a pane's first observation, and renders `waiting` in bold yellow.

**Tech Stack:** TypeScript run directly by Bun; tests in `bun:test` (`tests/claude-tmux.test.ts`); tmux for integration tests.

---

## Spec

`docs/superpowers/specs/2026-06-12-cc-status-waiting-state-design.md`

## File Structure

- `src/claude-tmux.ts` — shared library. Add `isWaitingPrompt`; change `classifyState` return shape + precedence; add the `paneIsIdle` waiting guard. (Detection knowledge lives here, per the repo's layer split.)
- `bin/cc-status.ts` — monitor. `Row.state` replaces `Row.busy`; `buildRows` first-frame placeholder; new `stateText` helper; `formatRow`/`formatHeader`/`buildDisplay`/footer/confirm/`preview`/`attemptSend`/`HELP` updated.
- `tests/claude-tmux.test.ts` — unit + tmux-integration tests for all of the above.

No new files. No build step (`bun test` runs sources directly).

---

## Task 1: `isWaitingPrompt` detector (library, pure)

**Files:**
- Modify: `src/claude-tmux.ts` (add function after `classifyState`, ~line 150)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Add `isWaitingPrompt` to the test import**

In `tests/claude-tmux.test.ts` line 5, add `isWaitingPrompt` to the existing import from `"../src/claude-tmux.ts"`:

```ts
import { capturePane, ccPaste, classifyState, isClaudeCmd, isWaitingPrompt, paneIsIdle, resolveTarget, tmux, claudePanes, selfPane, ambiguousSessionError, previewPopupArgs, type Pane } from "../src/claude-tmux.ts";
```

- [ ] **Step 2: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (after the `classifyState` tests, ~line 101):

```ts
test("isWaitingPrompt: numbered menu cursor is waiting", () => {
  expect(isWaitingPrompt("Some output\n❯ 1. Yes\n  2. No, tell Claude (esc)\n")).toBe(true);
});

test("isWaitingPrompt: known proceed phrase is waiting", () => {
  expect(isWaitingPrompt("Do you want to proceed?")).toBe(true);
  expect(isWaitingPrompt("Would you like to proceed?")).toBe(true);
});

test("isWaitingPrompt: a plain prompt is not waiting", () => {
  expect(isWaitingPrompt("> just an empty prompt\n")).toBe(false);
});

test("isWaitingPrompt: a generating screen is not waiting", () => {
  expect(isWaitingPrompt("✻ Thinking… (53s · esc to interrupt)")).toBe(false);
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `bun test -t "isWaitingPrompt"`
Expected: FAIL — `isWaitingPrompt is not a function` / not exported.

- [ ] **Step 4: Implement `isWaitingPrompt`**

In `src/claude-tmux.ts`, immediately after the `classifyState` function (after its closing `}` at ~line 150), add:

```ts
/**
 * Is the captured screen a blocking prompt awaiting a user choice (a permission
 * request, plan approval, tool confirmation, or AskUserQuestion menu)? Layered:
 * the structural numbered-menu cursor ("❯ 1. Yes") is primary; a couple of known
 * phrases are a backstop for prompts that don't use the menu shape. Pure.
 * Note: capture-pane -p captures only the visible screen, not scrollback, so a
 * menu scrolled out of view won't match. A false positive only skips a send /
 * mislabels a row — the same safe direction as the existing "busy" bias.
 */
export function isWaitingPrompt(capture: string): boolean {
  return /❯\s+\d+\.\s/.test(capture) || /Do you want to proceed|Would you like to proceed/.test(capture);
}
```

> **Regex validation (do when a live Claude is available):** capture a real permission prompt with `tmux capture-pane -p -t <pane>` and confirm the cursor glyph is `❯` (U+276F) with the `❯ 1. Yes` spacing. If Claude Code renders a different glyph/spacing, widen the structural regex to the real bytes. The fixtures above encode the expected shape; adjust both if reality differs.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test -t "isWaitingPrompt"`
Expected: PASS (4 tests).

- [ ] **Step 6: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add isWaitingPrompt blocking-prompt detector"
```

---

## Task 2: `classifyState` returns a 3-way state

**Files:**
- Modify: `src/claude-tmux.ts:145-150` (`classifyState`)
- Test: `tests/claude-tmux.test.ts:79-101`

- [ ] **Step 1: Update existing `classifyState` tests + add new ones**

Replace the existing `classifyState` test block in `tests/claude-tmux.test.ts` (lines 79-101) with:

```ts
test("classifyState: working-line keyword is busy", () => {
  expect(classifyState("x", "y\nesc to interrupt\n").state).toBe("busy");
});

test("classifyState: parses the elapsed timer", () => {
  expect(classifyState("a", "(53s · esc").timer).toBe("53s");
  expect(classifyState("a", "(6m 41s · esc").timer).toBe("6m 41s");
  expect(classifyState("a", "(1h 2m 3s · esc").timer).toBe("1h 2m 3s");
});

test("classifyState: a timer means busy", () => {
  expect(classifyState("(53s · esc", "(53s · esc").state).toBe("busy");
});

test("classifyState: identical quiet frames are idle", () => {
  const r = classifyState("> prompt", "> prompt");
  expect(r.state).toBe("idle");
  expect(r.timer).toBe(null);
});

test("classifyState: a changed frame is busy", () => {
  expect(classifyState("frame a", "frame b").state).toBe("busy");
});

test("classifyState: a static menu is waiting", () => {
  expect(classifyState("❯ 1. Yes", "❯ 1. Yes").state).toBe("waiting");
});

test("classifyState: generation outranks a menu", () => {
  expect(classifyState("x", "❯ 1. Yes\n(53s · esc to interrupt)").state).toBe("busy");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "classifyState"`
Expected: FAIL — `.state` is undefined (function still returns `{ busy }`).

- [ ] **Step 3: Rewrite `classifyState`**

In `src/claude-tmux.ts`, replace the function (and update its doc comment) at lines 138-150:

```ts
/**
 * Per-frame state classification for the live monitor. Precedence:
 *   1. "esc to interrupt" or an elapsed "(<n>s · " timer → busy (active
 *      generation never coexists with a menu).
 *   2. a blocking prompt (isWaitingPrompt) → waiting.
 *   3. the screen moved between frames (prev !== cur) → busy (diff backstop).
 *   4. otherwise → idle.
 * Successive frames are the movement diff, so this needs no sleep. `timer` is the
 * parsed elapsed string (e.g. "53s", "6m 41s") when present, else null.
 */
export function classifyState(prev: string, cur: string): { state: "busy" | "waiting" | "idle"; timer: string | null } {
  const m = cur.match(/\(((?:[0-9]+h )?(?:[0-9]+m )?[0-9]+s) · /);
  const timer = m ? m[1] : null;
  if (/esc to interrupt/.test(cur) || timer !== null) return { state: "busy", timer };
  if (isWaitingPrompt(cur)) return { state: "waiting", timer };
  if (prev !== cur) return { state: "busy", timer };
  return { state: "idle", timer };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test -t "classifyState"`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: classifyState returns busy/waiting/idle"
```

---

## Task 3: `paneIsIdle` gates on waiting prompts

**Files:**
- Modify: `src/claude-tmux.ts:159-165` (`paneIsIdle`)
- Test: `tests/claude-tmux.test.ts` (with the other `paneIsIdle` tests, ~line 65)

- [ ] **Step 1: Write the failing tmux-integration test**

Add to `tests/claude-tmux.test.ts` after the existing `paneIsIdle: a moving screen is busy` test (~line 65):

```ts
test("paneIsIdle: a waiting menu is not idle", async () => {
  const name = await newSession("w", "cat");
  await tmux(["send-keys", "-t", name, "❯ 1. Yes", "Enter"]);
  await Bun.sleep(300);
  expect(await paneIsIdle(name)).toBe(false);
});
```

(`cat` echoes the typed line, so `capture-pane` shows `❯ 1. Yes` — the structural pattern — without needing a real Claude. Matches the existing `esc to interrupt` test's technique.)

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test -t "waiting menu is not idle"`
Expected: FAIL — returns `true` (a static echoed line is currently classified idle).

- [ ] **Step 3: Add the waiting guard to `paneIsIdle`**

In `src/claude-tmux.ts`, in `paneIsIdle`, add one line after the existing working-line early-return (after line 162):

```ts
export async function paneIsIdle(target: string): Promise<boolean> {
  const capture = async () => (await tmux(["capture-pane", "-p", "-t", target])).stdout;
  const a = await capture();
  if (/esc to interrupt|\(([0-9]+h )?([0-9]+m )?[0-9]+s · /.test(a)) return false;
  if (isWaitingPrompt(a)) return false;
  await Bun.sleep(600);
  return a === (await capture());
}
```

Also update its doc comment to mention the waiting guard:

```ts
/**
 * Is the Claude in <target> idle (at its prompt), not mid-response AND not blocked
 * on a prompt? Working-line signal (timer / "esc to interrupt") → not idle; a
 * blocking prompt (isWaitingPrompt) → not idle (a menu answer isn't a paste);
 * else a 0.6s screen diff. Biased toward "not idle" (a false "idle" injects).
 */
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test -t "paneIsIdle"`
Expected: PASS (4 tests — still, working-line, moving, waiting).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "fix: paneIsIdle treats a blocking prompt as not-idle"
```

---

## Task 4: `cc-status` 4-state model, placeholder, and rendering

**Files:**
- Modify: `bin/cc-status.ts` (`Row` interface :24-34; add `stateText`; `formatHeader` :57-59; `formatRow` :69-78; `DisplayLine` :80-82; `buildDisplay` header push :100-105; `buildRows` :157-179; `HELP` :216-217; confirm footer :257-259; footer counts :261-262; `preview` stateLabel :323; `attemptSend` :355-363)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Add cc-status imports to the test file**

In `tests/claude-tmux.test.ts`, add a new import line after the existing import (after line 5):

```ts
import { buildRows, formatRow, stateText, type Row } from "../bin/cc-status.ts";
```

(`bin/cc-status.ts` guards its entrypoint with `if (import.meta.main)`, so importing it runs no TUI.)

- [ ] **Step 2: Write the failing tests**

Add at the end of `tests/claude-tmux.test.ts` (after the `previewPopupArgs` test):

```ts
test("stateText: each state maps to its marker", () => {
  expect(stateText("busy", "53s")).toBe("● busy 53s");
  expect(stateText("busy", null)).toBe("● busy");
  expect(stateText("waiting", null)).toBe("◆ waiting");
  expect(stateText("idle", null)).toBe("○ idle");
  expect(stateText("unknown", null)).toBe("· …");
});

test("buildRows: a first-seen pane is the unknown placeholder", () => {
  const rows = buildRows([fakePane({ paneId: "%9" })], new Map(), new Map([["%9", "> prompt"]]), "%self");
  expect(rows[0].state).toBe("unknown");
});

test("buildRows: a previously-seen quiet pane is idle", () => {
  const prev = new Map([["%9", "> prompt"]]);
  const cur = new Map([["%9", "> prompt"]]);
  const rows = buildRows([fakePane({ paneId: "%9" })], prev, cur, "%self");
  expect(rows[0].state).toBe("idle");
});

test("buildRows: a previously-seen menu pane is waiting", () => {
  const prev = new Map([["%9", "❯ 1. Yes"]]);
  const cur = new Map([["%9", "❯ 1. Yes"]]);
  const rows = buildRows([fakePane({ paneId: "%9" })], prev, cur, "%self");
  expect(rows[0].state).toBe("waiting");
});

test("formatRow: a waiting row shows the ◆ marker in bold yellow", () => {
  const row: Row = {
    session: "s", paneId: "%1", windowIndex: "1", state: "waiting", timer: null,
    ver: "2.1.170", title: "t", isSelf: false, label: "s",
  };
  const out = formatRow(row, false, 80);
  expect(out).toContain("◆ waiting");
  expect(out).toContain("\x1b[1;33m"); // bold yellow
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `bun test -t "buildRows"`
Expected: FAIL — `stateText` not exported / `Row.state` missing / `buildRows` still emits `busy`.

- [ ] **Step 4: Change the `Row` interface**

In `bin/cc-status.ts`, replace the `busy: boolean;` field (line 28) so the interface reads:

```ts
export interface Row {
  session: string;
  paneId: string;
  windowIndex: string;
  state: "busy" | "waiting" | "idle" | "unknown";
  timer: string | null;
  ver: string;
  title: string;
  isSelf: boolean;
  label: string; // SESSION column text; gets a ⟨w<n>⟩ suffix when the session repeats
}
```

- [ ] **Step 5: Add the `stateText` helper**

In `bin/cc-status.ts`, add immediately above `formatHeader` (before line 53's doc comment):

```ts
/**
 * The STATE-column text for a row's state. Pure. `unknown` is the first-frame
 * placeholder — only one frame seen, not enough to classify yet.
 */
export function stateText(s: Row["state"], timer: string | null): string {
  switch (s) {
    case "busy":
      return `● busy${timer ? " " + timer : ""}`;
    case "waiting":
      return "◆ waiting";
    case "unknown":
      return "· …";
    default:
      return "○ idle";
  }
}
```

- [ ] **Step 6: Update `formatHeader` to count waiting**

Replace `formatHeader` (lines 57-59):

```ts
export function formatHeader(h: { session: string; count: number; busy: number; waiting: number }, cols: number): string {
  const tally = `${h.count} · ${h.busy} busy${h.waiting ? `, ${h.waiting} waiting` : ""}`;
  return `\x1b[1m  ${truncate(`${h.session}  (${tally})`, cols - 2)}\x1b[0m`;
}
```

- [ ] **Step 7: Update `formatRow` to use `stateText` + waiting/placeholder colors**

Replace `formatRow`'s body (lines 70-77):

```ts
  const marker = selected ? "▸ " : "  ";
  const state = stateText(r.state, r.timer);
  const you = r.isSelf ? " (you)" : "";
  const name = grouped
    ? `  ${marker}${fit("w" + r.windowIndex, SESS_W - 2)}`
    : `${marker}${fit(r.label, SESS_W)}`;
  const line = truncate(`${name} ${fit(state, STATE_W)} ${fit(r.ver, VER_W)} ${r.title}${you}`, cols);
  if (selected) return `\x1b[1;36m${line}\x1b[0m`;
  if (r.state === "waiting") return `\x1b[1;33m${line}\x1b[0m`; // bold yellow — needs you
  if (r.state === "unknown") return `\x1b[2m${line}\x1b[0m`; // dim — first-frame placeholder
  return line;
```

(Color wraps the already-truncated line, exactly like the existing selected-row case, so the fixed-width `fit`/`truncate` math is unaffected by the escape codes.)

- [ ] **Step 8: Update the `DisplayLine` header variant**

Replace the `DisplayLine` type (lines 80-82):

```ts
export type DisplayLine =
  | { kind: "header"; session: string; count: number; busy: number; waiting: number }
  | { kind: "row"; row: Row; grouped: boolean };
```

- [ ] **Step 9: Update the `buildDisplay` header push**

In `buildDisplay`, replace the header `out.push` (lines 100-105):

```ts
      out.push({
        kind: "header",
        session: group[0].session,
        count: group.length,
        busy: group.filter((r) => r.state === "busy").length,
        waiting: group.filter((r) => r.state === "waiting").length,
      });
```

- [ ] **Step 10: Update `buildRows` for the placeholder + new state field**

Replace the `.map((p) => { ... })` body in `buildRows` (lines 158-174) with:

```ts
    .map((p) => {
      const cur = curScreens.get(p.paneId) ?? "";
      let state: Row["state"];
      let timer: string | null;
      if (!prevScreens.has(p.paneId)) {
        // First observation: one frame isn't enough to classify — show a
        // placeholder rather than committing to a guess that flips next frame.
        state = "unknown";
        timer = null;
      } else {
        const r = classifyState(prevScreens.get(p.paneId) ?? cur, cur);
        state = r.state;
        timer = r.timer;
      }
      const label = (counts.get(p.session) ?? 0) > 1 ? `${p.session} ⟨w${p.windowIndex}⟩` : p.session;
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
    })
```

Also update the `buildRows` doc comment line 146-147 — replace "so it is never falsely busy on frame 1" with: "so a never-before-seen pane is the `unknown` placeholder for one tick, not a guessed state."

- [ ] **Step 11: Update the footer counts + confirm message**

In `footer()`, replace the confirm-mode return (lines 257-259):

```ts
  if (state.mode === "confirm") {
    const t = state.rows.find((r) => r.paneId === state.targetPane);
    const why = t?.state === "waiting" ? "waiting on a prompt" : "busy";
    return [`${t?.label ?? state.targetPane} is ${why} — send anyway? (y / n)`];
  }
```

and replace the list-mode help (lines 261-262):

```ts
  const busy = state.rows.filter((r) => r.state === "busy").length;
  const waiting = state.rows.filter((r) => r.state === "waiting").length;
  const help = `${state.rows.length} sessions · ${busy} busy · ${waiting} waiting · ↑↓ select · Enter preview · g go · m message · q quit`;
```

- [ ] **Step 12: Update `preview` and `attemptSend` to use the new state**

In `preview()`, replace line 323:

```ts
  const stateLabel = stateText(row.state, row.timer);
```

In `attemptSend()`, replace the body (lines 356-362):

```ts
  const row = state.rows.find((r) => r.paneId === state.targetPane);
  if (row && row.state !== "idle") {
    // busy, waiting, or still-classifying → confirm before injecting text
    state.mode = "confirm";
    render();
    return;
  }
  void send();
```

- [ ] **Step 13: Update the `HELP` text**

In `bin/cc-status.ts`, replace the last two lines of the `HELP` template (lines 216-217):

```ts
Detection matches cc-msg: a pane is "Claude" when pane_current_command looks like
a version (e.g. 2.1.170). States: "● busy <elapsed>", "◆ waiting" (blocked on a
prompt — needs you), "○ idle", and "· …" (just appeared, still classifying).`;
```

- [ ] **Step 14: Run the full test suite**

Run: `bun test`
Expected: PASS — all prior tests plus the 5 new cc-status tests (stateText, 3× buildRows, formatRow). No `r.busy` references remain.

- [ ] **Step 15: Smoke-test the CLI loads**

Run: `bun bin/cc-status.ts help`
Expected: prints the help text including the `◆ waiting` and `· …` state descriptions, exits 0.

- [ ] **Step 16: Grep for stragglers**

Run: `rg -n "\.busy|h\.busy|r\.busy" bin/cc-status.ts`
Expected: no matches (every `busy` reference now goes through `.state`).

- [ ] **Step 17: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat: cc-status surfaces waiting + first-frame placeholder states"
```

---

## Task 5: Update CLAUDE.md idle-detection note

**Files:**
- Modify: `CLAUDE.md` (the `paneIsIdle` bullet under "tmux/TUI knowledge encoded in the library")

- [ ] **Step 1: Update the idle-detection description**

In `CLAUDE.md`, find the `**Idle detection** (`paneIsIdle`)` bullet and append a sentence so it reflects the new behavior:

> Also treats a **blocking prompt** (a numbered `❯ 1. Yes` menu or a "Do you want to proceed?" phrase, via `isWaitingPrompt`) as *not idle* — a paste can't answer a menu. The monitor surfaces this as a distinct `waiting` state; `classifyState` returns `busy`/`waiting`/`idle` and `cc-status` adds an `unknown` first-frame placeholder.

- [ ] **Step 2: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: note waiting-state detection in CLAUDE.md"
```

---

## Self-Review Notes

- **Spec coverage:** `isWaitingPrompt` layered detector (Task 1) ✓; 3-way `classifyState` + precedence (Task 2) ✓; `paneIsIdle` gating (Task 3) ✓; `Row.state` + placeholder + rendering + footer/header tally + no reorder (Task 4) ✓; tests incl. generating-outranks-menu and first-observation-placeholder (Tasks 1-4) ✓; regex-validation TDD flag (Task 1 callout) ✓. CLAUDE.md is a bonus consistency fix (Task 5).
- **Type consistency:** `Row.state` union `"busy" | "waiting" | "idle" | "unknown"` is used identically in the interface, `stateText`, `formatRow`, `buildRows`, `buildDisplay`, footer, and tests. `classifyState` returns the narrower `"busy" | "waiting" | "idle"` (no `unknown` — it always has two frames); `unknown` is introduced only in `buildRows`. `stateText` accepts the full 4-member `Row["state"]`.
- **No placeholders:** every code step shows complete code and exact commands with expected output.
