# Live Background-Task Counts in cc-status — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show, per Claude session row in `cc-status`, how many background shells and Monitors are running *right now*, as two small tokens beside the context-window readout.

**Architecture:** The session transcript (`@claude_transcript`) is parsed through the existing incremental fold (`parseTranscriptTail` → `foldTail` → `TailAcc`, byte-offset cached). Live count = started IDs − ended IDs, tracked as two `Set<string>` in `TailAcc` and projected as counts on `TailInfo`. A start is a tool_result string (`Command running in background with ID: <id>` / `Monitor started (task <id>…)`); an end is a `<task-notification>` carrying `<task-id><id></task-id>` — the same envelope for both kinds. `cc-status` renders the counts via a shared `formatBgCell` helper appended to the ctx slot in both row renderers (grouped child + flat).

**Tech Stack:** TypeScript run by Bun; `bun:test`; no build step. Library `src/claude-tmux.ts`, icons `src/glyphs.ts`, tool `bin/cc-status.ts`, tests `tests/claude-tmux.test.ts`.

**Spec:** `docs/superpowers/specs/2026-06-17-cc-status-bg-task-counts-design.md`

---

## File structure

- `src/glyphs.ts` — add a `GLYPHS.bg` group (shell + monitor icons). Pure data.
- `src/claude-tmux.ts` — add `toolResultText`, `bgTaskStart`, `bgTaskEnd` recognisers; extend `TailAcc` / `emptyTailAcc` / `foldTail` / `TailInfo` / `accInfo`; update the missing-file `TailInfo` literal.
- `bin/cc-status.ts` — add optional `bgShellCount` / `bgMonitorCount` to `Row`; add `formatBgCell`; wire counts in `refresh()`; render in both row paths.
- `tests/claude-tmux.test.ts` — unit tests for every new function and both render paths.

---

## Task 1: Background-task icons in GLYPHS

**Files:**
- Modify: `src/glyphs.ts:54-55` (insert a new group before `} as const;`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add near the other GLYPHS-referencing tests in `tests/claude-tmux.test.ts`:

```ts
test("GLYPHS.bg: background shell + monitor icons are the chosen codepoints", () => {
  expect(GLYPHS.bg.shell).toBe("\u{F0BC2}");
  expect(GLYPHS.bg.monitor).toBe("\u{F0379}");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "background shell + monitor icons"`
Expected: FAIL — `GLYPHS.bg` is undefined (`Cannot read properties of undefined`).

- [ ] **Step 3: Add the glyph group**

In `src/glyphs.ts`, insert before the closing `} as const;` (after the `compactSpinner` line):

```ts
  // Live background-task counts (rendered beside the ctx slot by cc-status). One
  // icon per in-session background primitive: a run_in_background shell, and a
  // Monitor watch. Nerd Font PUA — render only with a Nerd Font installed.
  bg: {
    shell: "\u{F0BC2}", // Nerd Font (nf-md-console_line) — background shell count
    monitor: "\u{F0379}", // Nerd Font (nf-md-monitor_eye) — active Monitor count
  },
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "background shell + monitor icons"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/glyphs.ts tests/claude-tmux.test.ts
git commit -m "feat(glyphs): add background shell + monitor task icons"
```

---

## Task 2: Transcript marker recognisers

Three small pure functions in the library: `toolResultText` (extract a tool_result block's text), `bgTaskStart` (start line → id + kind), `bgTaskEnd` (`<task-notification>` → id).

**Files:**
- Modify: `src/claude-tmux.ts` (add after `toolArg`, around line 652)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
import { toolResultText, bgTaskStart, bgTaskEnd } from "../src/claude-tmux.ts";

test("toolResultText: string content and array-of-text content", () => {
  expect(toolResultText({ type: "tool_result", content: "hello" })).toBe("hello");
  expect(toolResultText({ type: "tool_result", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toBe("ab");
  expect(toolResultText({ type: "tool_result" })).toBe("");
});

test("bgTaskStart: shell + monitor start lines, else null", () => {
  expect(bgTaskStart("Command running in background with ID: bewrtj35e. Output is being written to: /tmp/x.output")).toEqual({ kind: "shell", id: "bewrtj35e" });
  expect(bgTaskStart("Monitor started (task b568xkgbe, timeout 1200000ms). You will be notified")).toEqual({ kind: "monitor", id: "b568xkgbe" });
  expect(bgTaskStart("just some tool output")).toBeNull();
});

test("bgTaskEnd: task-notification → task-id, else null", () => {
  expect(bgTaskEnd("<task-notification>\n<task-id>bewrtj35e</task-id>\n<summary>completed (exit code 0)</summary>\n</task-notification>")).toBe("bewrtj35e");
  expect(bgTaskEnd("plain text with no notification")).toBeNull();
});
```

(Add `toolResultText, bgTaskStart, bgTaskEnd` to the existing import from `../src/claude-tmux.ts` at the top of the test file.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "bgTaskStart"`
Expected: FAIL — import has no matching export (`bgTaskStart is not a function`).

- [ ] **Step 3: Implement the recognisers**

In `src/claude-tmux.ts`, after the `toolArg` function (around line 652), add:

```ts
/** A tool_result block's text — its string content, or its text blocks joined. Pure. */
export function toolResultText(block: any): string {
  const c = block?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x.text === "string" ? x.text : "")).join("");
  return "";
}

/**
 * A background task starting, from the tool_result text Claude Code emits: a
 * run_in_background shell (`Command running in background with ID: <id>`) or a
 * Monitor (`Monitor started (task <id>…)`). Returns the task id + kind, or null.
 * Anchored at start so a quotation of the phrase elsewhere can't false-match. Pure.
 */
export function bgTaskStart(text: string): { kind: "shell" | "monitor"; id: string } | null {
  let m = text.match(/^Command running in background with ID: (\w+)/);
  if (m) return { kind: "shell", id: m[1] };
  m = text.match(/^Monitor started \(task (\w+)/);
  if (m) return { kind: "monitor", id: m[1] };
  return null;
}

/**
 * A background task reporting in: Claude Code wraps every shell completion and
 * Monitor event in a <task-notification> carrying <task-id>. Returns that id, or
 * null. The fold treats the first notification for a tracked id as terminal —
 * correct for the common one-shot shell + non-persistent Monitor; a persistent
 * Monitor that keeps eventing is undercounted after its first event (documented
 * v1 limit). This is the single fragile recogniser — tune the grammar here. Pure.
 */
export function bgTaskEnd(text: string): string | null {
  const m = text.match(/<task-notification>[\s\S]*?<task-id>(\w+)<\/task-id>/);
  return m ? m[1] : null;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "bgTask"` and `bun test -t "toolResultText"`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(claude-tmux): recognise background shell/monitor task markers"
```

---

## Task 3: Track live counts in the transcript fold

Extend the fold state and projection so each refresh maintains the live ID sets and exposes their sizes.

**Files:**
- Modify: `src/claude-tmux.ts:607-615` (`TailInfo`), `:617-630` (`TailAcc` + `emptyTailAcc`), `:754-760` (`foldTail` user branch), `:763-765` (`accInfo`), `:794` (missing-file literal)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
test("foldTail: background shell start adds, task-notification removes", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t1", content: "Command running in background with ID: bshell1. Output is being written to: /tmp/x.output" },
  ] } });
  expect(accInfo(acc).bgShellCount).toBe(1);
  expect(accInfo(acc).bgMonitorCount).toBe(0);
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t2", content: "<task-notification>\n<task-id>bshell1</task-id>\n<summary>completed (exit code 0)</summary>\n</task-notification>" },
  ] } });
  expect(accInfo(acc).bgShellCount).toBe(0);
});

test("foldTail: Monitor start adds to bgMonitorCount, notification removes", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t1", content: "Monitor started (task bmon1, timeout 1200000ms). You will be notified" },
  ] } });
  expect(accInfo(acc).bgMonitorCount).toBe(1);
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t2", content: "<task-notification>\n<task-id>bmon1</task-id>\n<summary>Monitor event</summary>\n</task-notification>" },
  ] } });
  expect(accInfo(acc).bgMonitorCount).toBe(0);
});

test("foldTail: repeated completion notification is idempotent (no negative count)", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", content: "Command running in background with ID: bshell1. /tmp" },
  ] } });
  const end = { type: "user", message: { role: "user", content: [
    { type: "tool_result", content: "<task-notification>\n<task-id>bshell1</task-id>\n</task-notification>" },
  ] } };
  foldTail(acc, end);
  foldTail(acc, end); // BashOutput re-poll re-reports completion
  expect(accInfo(acc).bgShellCount).toBe(0);
});

test("accInfo: empty acc reports zero background counts", () => {
  expect(accInfo(emptyTailAcc()).bgShellCount).toBe(0);
  expect(accInfo(emptyTailAcc()).bgMonitorCount).toBe(0);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "background shell start adds"`
Expected: FAIL — `accInfo(...).bgShellCount` is `undefined`, not `1`/`0`.

- [ ] **Step 3a: Extend `TailInfo`**

In `src/claude-tmux.ts`, in the `TailInfo` interface (around line 607-615), add after `model`:

```ts
  bgShellCount: number; // live background shells (started − ended) for this session
  bgMonitorCount: number; // live Monitors (started − ended) for this session
```

- [ ] **Step 3b: Extend `TailAcc` + `emptyTailAcc`**

In the `TailAcc` interface (around line 617-626), add after `model`:

```ts
  bgShells: Set<string>; // live background-shell task ids
  bgMonitors: Set<string>; // live Monitor task ids
```

In `emptyTailAcc` (around line 628-630), add the two sets:

```ts
export function emptyTailAcc(): TailAcc {
  return { doing: "", pendingPrompt: "", mode: null, turns: 0, errors: 0, ctxTokens: 0, model: null, bgShells: new Set(), bgMonitors: new Set() };
}
```

- [ ] **Step 3c: Extend the `foldTail` user/tool_result loop**

In `foldTail`, replace the existing tool_result loop (around line 754-760):

```ts
    // tool_result error counting only applies to the array (agent-loop) shape.
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c?.type === "tool_result") acc.errors = c.is_error === true ? acc.errors + 1 : 0;
      }
    }
```

with:

```ts
    // tool_result blocks (agent-loop shape): trailing-error counting, plus live
    // background-task tracking (a start adds its id; a <task-notification> for a
    // tracked id removes it).
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c?.type !== "tool_result") continue;
        acc.errors = c.is_error === true ? acc.errors + 1 : 0;
        const text = toolResultText(c);
        const start = bgTaskStart(text);
        if (start) {
          (start.kind === "shell" ? acc.bgShells : acc.bgMonitors).add(start.id);
          continue;
        }
        const endId = bgTaskEnd(text);
        if (endId) {
          acc.bgShells.delete(endId);
          acc.bgMonitors.delete(endId);
        }
      }
    }
```

- [ ] **Step 3d: Extend `accInfo`**

Replace `accInfo` (around line 763-765):

```ts
export function accInfo(acc: TailAcc): TailInfo {
  return { doing: acc.doing, prompt: acc.pendingPrompt, mode: acc.mode, turns: acc.turns, errors: acc.errors, ctxTokens: acc.ctxTokens, model: acc.model, bgShellCount: acc.bgShells.size, bgMonitorCount: acc.bgMonitors.size };
}
```

- [ ] **Step 3e: Update the missing-file `TailInfo` literal**

In `readTranscriptTail` (line 794), update the early-return literal so the type still satisfies `TailInfo`:

```ts
    return { doing: "", prompt: "", mode: null, turns: 0, errors: 0, ctxTokens: 0, model: null, bgShellCount: 0, bgMonitorCount: 0 };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "foldTail"` and `bun test -t "accInfo"`
Expected: PASS (all foldTail + accInfo tests, including the four new ones).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(claude-tmux): track live background-task counts in the transcript fold"
```

---

## Task 4: `formatBgCell` render helper

A pure helper that builds the token string shown beside the ctx slot.

**Files:**
- Modify: `bin/cc-status.ts` (add near `formatCtxSlot`, around line 108-111)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { formatBgCell } from "../bin/cc-status.ts"; // add to the existing bin import

test("formatBgCell: empty at 0/0; shell, monitor, and both tokens otherwise", () => {
  expect(formatBgCell(0, 0)).toBe("");
  expect(formatBgCell(2, 0)).toBe(` ${GLYPHS.bg.shell}2`);
  expect(formatBgCell(0, 1)).toBe(` ${GLYPHS.bg.monitor}1`);
  expect(formatBgCell(2, 1)).toBe(` ${GLYPHS.bg.shell}2 ${GLYPHS.bg.monitor}1`);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "formatBgCell"`
Expected: FAIL — `formatBgCell is not a function`.

- [ ] **Step 3: Implement `formatBgCell`**

In `bin/cc-status.ts`, after `formatCtxSlot` (around line 111), add:

```ts
// Live background-task tokens shown immediately after the ctx slot: shell count
// then monitor count, each only when > 0. Each token is led by a space so it
// separates from the % (and from each other); "" when nothing is live. Plain
// text — the row renderer paints it with the ctx band. Glyphs: GLYPHS.bg.
export function formatBgCell(shells: number, monitors: number): string {
  let s = "";
  if (shells > 0) s += ` ${GLYPHS.bg.shell}${shells}`;
  if (monitors > 0) s += ` ${GLYPHS.bg.monitor}${monitors}`;
  return s;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "formatBgCell"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): add formatBgCell for the live background-task tokens"
```

---

## Task 5: Wire counts into Row + both renderers

Add the optional Row fields, populate them in `refresh()`, and render the cell next to the ctx slot in both the grouped-child and flat row paths (extending the ctx colour paint to cover the contiguous tokens).

**Files:**
- Modify: `bin/cc-status.ts:64` (Row interface), `:851/857` (buildRows defaults — none needed, fields optional), `:506-522` (grouped renderer), `:564-589` (flat renderer), `:1301-1305` (refresh wiring)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
test("formatRow: background-task tokens render beside ctx (flat row)", () => {
  const r: Row = { ...row("%1", "idle"), bgShellCount: 2, bgMonitorCount: 1 };
  const [l1] = formatRow(r, false, 120);
  expect(l1).toContain(`${GLYPHS.bg.shell}2`);
  expect(l1).toContain(`${GLYPHS.bg.monitor}1`);
});

test("formatRow: background-task tokens render in a grouped child row", () => {
  const r: Row = { ...row("%1", "idle"), bgShellCount: 1, bgMonitorCount: 0 };
  const [l1] = formatRow(r, false, 120, true); // grouped = true
  expect(l1).toContain(`${GLYPHS.bg.shell}1`);
  expect(l1).not.toContain(GLYPHS.bg.monitor); // monitor count 0 → no token
});

test("formatRow: no background tokens when both counts are zero/absent", () => {
  const [l1] = formatRow(row("%1", "idle"), false, 120);
  expect(l1).not.toContain(GLYPHS.bg.shell);
  expect(l1).not.toContain(GLYPHS.bg.monitor);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "background-task tokens render"`
Expected: FAIL — `Row` literal type error on `bgShellCount` (field not yet on the interface) / tokens absent from output.

- [ ] **Step 3a: Add optional Row fields**

In `bin/cc-status.ts`, in the `Row` interface after `ctxBand` (line 65), add:

```ts
  bgShellCount?: number; // live background shells in this session; set in refresh() from the transcript
  bgMonitorCount?: number; // live Monitors in this session; set in refresh() from the transcript
```

- [ ] **Step 3b: Render in the grouped-child path**

In `bin/cc-status.ts`, replace the `ctxCell` line in the grouped branch (line 506) and extend the ctx paint. Change:

```ts
    const ctxCell = CTX_GAP + formatCtxSlot(r.ctxPct) + CTX_GAP; // compact moved right
    const ctxCellW = [...ctxCell.replace(/\x1b\[[0-9;]*m/g, "")].length;
```

to:

```ts
    const bgCell = formatBgCell(r.bgShellCount ?? 0, r.bgMonitorCount ?? 0);
    const bgW = [...bgCell].length;
    const ctxCell = CTX_GAP + formatCtxSlot(r.ctxPct) + bgCell + CTX_GAP; // bg tokens hug the %
    const ctxCellW = [...ctxCell.replace(/\x1b\[[0-9;]*m/g, "")].length;
```

Then in `styleLead` (line 519-523), widen the ctx paint to cover the contiguous bg tokens — change `width: CTX_SLOT_W,` to:

```ts
        width: CTX_SLOT_W + bgW,
```

- [ ] **Step 3c: Render in the flat path**

In the flat branch, change the `left` assembly (line 568):

```ts
  const left = lead + marker + name + CTX_GAP + formatCtxSlot(r.ctxPct); // compact no longer inline
```

to:

```ts
  const bgCell = formatBgCell(r.bgShellCount ?? 0, r.bgMonitorCount ?? 0);
  const bgW = [...bgCell].length;
  const left = lead + marker + name + CTX_GAP + formatCtxSlot(r.ctxPct) + bgCell; // bg tokens hug the %
```

Subtract the bg width from the name budget (line 564) — change:

```ts
  const nameBudget = Math.max(1, cols - STATE_W - markerW - ctxW - rightW);
```

to:

```ts
  const nameBudget = Math.max(1, cols - STATE_W - markerW - ctxW - rightW - bgW);
```

(Move the `bgCell`/`bgW` declarations above line 564 so they're in scope for `nameBudget`.)

Then widen the ctx paint in `styleRow1` (line 585-589) — change `width: CTX_SLOT_W,` to:

```ts
    width: CTX_SLOT_W + bgW,
```

- [ ] **Step 3d: Wire counts in `refresh()`**

In `bin/cc-status.ts`, after the existing TailInfo wiring (line 1304-1305), add:

```ts
      r.bgShellCount = info ? info.bgShellCount : 0;
      r.bgMonitorCount = info ? info.bgMonitorCount : 0;
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "background-task tokens"` and `bun test -t "formatRow"`
Expected: PASS — new tests pass and the existing `formatRow` tests (no bg counts → no tokens) still pass.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): show live background-task counts beside the ctx slot"
```

---

## Task 6: Full-suite verification

**Files:** none (verification only)

- [ ] **Step 1: Run the whole suite**

Run: `bun test`
Expected: PASS — all tests, including pre-existing ones (no regressions). The suite needs tmux; throwaway `cctest-*` sessions are created and torn down.

- [ ] **Step 2: Smoke-check the type-checker via a dry run of the tool**

Run: `bun bin/cc-status.ts --help 2>&1 | head -5` (or launch and quit interactively)
Expected: no TypeScript/runtime errors loading `bin/cc-status.ts` (which imports the modified library).

- [ ] **Step 3: Confirm clean tree**

Run: `git status`
Expected: clean — every change committed across Tasks 1-5.

---

## Self-review notes

- **Spec coverage:** data source + incremental fold (Tasks 2-3); started−ended by id with set dedupe (Task 3); separate shell/monitor counts with the chosen glyphs (Tasks 1, 4); render in *both* row layouts via a shared helper (Tasks 4-5); `/clear` reset is handled for free by the existing `tailCache` offset-reset (no code needed — covered by the missing-file/shrink path already in `readTranscriptTail`); end-marker grammar confined to `bgTaskEnd` with tests (Task 2).
- **Edge — idle overcount / persistent Monitor:** accepted v1 behavior, documented in `bgTaskEnd`'s comment; no extra code.
- **Type consistency:** `TailInfo.bgShellCount`/`bgMonitorCount` (required) match `accInfo` and the missing-file literal; `Row.bgShellCount?`/`bgMonitorCount?` (optional) are read with `?? 0` in both renderers; `formatBgCell(shells, monitors)` argument order is shell-then-monitor everywhere.
- **No live-Claude tests:** every test drives synthetic transcript entries / constructed `Row`s; no `send` / `--if-idle` paths are exercised.
