# cc-status Context-Window Usage % Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show each Claude pane's context-window usage as a color-graded percentage immediately after the session name in the `cc-status` monitor.

**Architecture:** The current context size is the input side of the latest `assistant` message's `message.usage` (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`), folded out of the transcript by the existing `foldTail` pass — no new disk reads. Pure helpers in `src/claude-tmux.ts` turn tokens + model id into a 0–100 percentage and a color band; `bin/cc-status.ts` renders a fixed-width 4-cell slot between the session label and the right-aligned git cluster and paints it without disturbing `styleRow1`'s code-point coloring.

**Tech Stack:** TypeScript run by Bun. Tests are `bun:test`. No build step, no dependencies.

**Spec:** `docs/superpowers/specs/2026-06-16-cc-status-context-usage-design.md`

---

## File Structure

- `src/claude-tmux.ts` — add `CtxBand` type, `modelWindow`/`ctxPct`/`ctxBand` pure helpers; extend `TailAcc`/`TailInfo`/`emptyTailAcc`/`accInfo`/`foldTail` with `ctxTokens` + `model`.
- `bin/cc-status.ts` — extend `Row` with `ctxPct`/`ctxBand`; populate in `buildRows` (defaults) and `refresh`; add `formatCtxSlot`/`ctxColor`; teach `styleRow1` an optional ctx segment; render the slot in `formatRow` (flat + grouped).
- `tests/claude-tmux.test.ts` — unit tests for the pure helpers and the `foldTail` extraction.
- `tests/cc-status.test.ts` — unit tests for `formatCtxSlot` and `formatRow` slot rendering.

---

## Task 1: Library pure helpers — window, percentage, color band

**Files:**
- Modify: `src/claude-tmux.ts` (add near the other pure render helpers, e.g. after `formatGitState`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts`. First make sure the import line at the top of the file pulls in the new symbols (add `modelWindow, ctxPct, ctxBand` and `type CtxBand` to the existing `import { … } from "../src/claude-tmux.ts"`).

```ts
import { describe, test, expect } from "bun:test";
// ... existing imports, with modelWindow, ctxPct, ctxBand added ...

describe("modelWindow", () => {
  test("defaults unknown / null model to 200k", () => {
    expect(modelWindow(null)).toBe(200_000);
    expect(modelWindow("claude-opus-4-8")).toBe(200_000);
  });
  test("a model id carrying the [1m] suffix is a 1M window", () => {
    expect(modelWindow("claude-sonnet-4-6[1m]")).toBe(1_000_000);
  });
});

describe("ctxPct", () => {
  test("null until any tokens are seen", () => {
    expect(ctxPct(0, "claude-opus-4-8")).toBeNull();
    expect(ctxPct(-5, "claude-opus-4-8")).toBeNull();
  });
  test("rounds the share of a 200k window", () => {
    expect(ctxPct(100_000, "claude-opus-4-8")).toBe(50);
    expect(ctxPct(96_500, "claude-opus-4-8")).toBe(48); // 48.25 → 48
  });
  test("uses the 1M denominator for a [1m] model", () => {
    expect(ctxPct(100_000, "claude-sonnet-4-6[1m]")).toBe(10);
  });
  test("clamps over-full to 100", () => {
    expect(ctxPct(500_000, "claude-opus-4-8")).toBe(100);
  });
});

describe("ctxBand", () => {
  test("boundaries", () => {
    expect(ctxBand(24)).toBe("dim");
    expect(ctxBand(25)).toBe("yellow");
    expect(ctxBand(59)).toBe("yellow");
    expect(ctxBand(60)).toBe("red");
    expect(ctxBand(84)).toBe("red");
    expect(ctxBand(85)).toBe("redBold");
    expect(ctxBand(100)).toBe("redBold");
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "modelWindow"` and `bun test -t "ctxPct"` and `bun test -t "ctxBand"`
Expected: FAIL — `modelWindow`/`ctxPct`/`ctxBand` are not exported (import error / undefined).

- [ ] **Step 3: Implement the helpers**

Add to `src/claude-tmux.ts` (place after `formatGitState`, alongside the other pure display helpers):

```ts
/** Display color band for a context-usage %, by the design's graduated thresholds. */
export type CtxBand = "dim" | "yellow" | "red" | "redBold";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const BIG_CONTEXT_WINDOW = 1_000_000;

/**
 * Raw context-window size for a model id. Claude Code tags the 1M-context beta
 * by suffixing the model id with `[1m]` in the transcript's usage; everything
 * else (and an unknown/null id) uses the standard 200k window. Pure.
 */
export function modelWindow(model: string | null): number {
  return model && model.includes("[1m]") ? BIG_CONTEXT_WINDOW : DEFAULT_CONTEXT_WINDOW;
}

/**
 * Share of the model's context window currently in use, rounded to 0–100.
 * `null` when no usage has been seen yet (so the column renders blank).
 * Clamped to 100 if usage somehow exceeds the assumed window. Pure.
 */
export function ctxPct(ctxTokens: number, model: string | null): number | null {
  if (!(ctxTokens > 0)) return null;
  return Math.min(100, Math.round((100 * ctxTokens) / modelWindow(model)));
}

/** Map a context-usage % to its display band. 25% is the first trigger. Pure. */
export function ctxBand(pct: number): CtxBand {
  if (pct < 25) return "dim";
  if (pct < 60) return "yellow";
  if (pct < 85) return "red";
  return "redBold";
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test -t "modelWindow"` and `bun test -t "ctxPct"` and `bun test -t "ctxBand"`
Expected: PASS (all three groups green).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(claude-tmux): ctxPct/ctxBand/modelWindow context-usage helpers"
```

---

## Task 2: Fold context tokens + model out of the transcript

**Files:**
- Modify: `src/claude-tmux.ts` — `TailInfo` (line ~458), `TailAcc` (line ~467), `emptyTailAcc` (line ~475), `foldTail` (line ~553), `accInfo` (line ~599)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts` (import `foldTail`, `emptyTailAcc`, `accInfo` if not already imported):

```ts
describe("foldTail context usage", () => {
  const asst = (usage: any, model = "claude-opus-4-8") => ({
    type: "assistant",
    message: { model, usage, content: [{ type: "text", text: "ok" }] },
  });

  test("sums the three input-side usage fields of the latest assistant message", () => {
    const acc = emptyTailAcc();
    foldTail(acc, asst({ input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 50 }));
    const info = accInfo(acc);
    expect(info.ctxTokens).toBe(1210); // output_tokens excluded
    expect(info.model).toBe("claude-opus-4-8");
  });

  test("a later assistant message overrides an earlier one", () => {
    const acc = emptyTailAcc();
    foldTail(acc, asst({ input_tokens: 100 }));
    foldTail(acc, asst({ input_tokens: 5000 }, "claude-sonnet-4-6[1m]"));
    const info = accInfo(acc);
    expect(info.ctxTokens).toBe(5000);
    expect(info.model).toBe("claude-sonnet-4-6[1m]");
  });

  test("missing usage fields count as zero; a usage-less assistant message zeroes the running total", () => {
    const acc = emptyTailAcc();
    foldTail(acc, asst({ input_tokens: 300 }));
    foldTail(acc, { type: "assistant", message: { model: "claude-opus-4-8", content: [{ type: "text", text: "hi" }] } });
    expect(accInfo(acc).ctxTokens).toBe(0);
  });

  test("non-assistant entries leave ctxTokens/model untouched", () => {
    const acc = emptyTailAcc();
    foldTail(acc, asst({ input_tokens: 700 }));
    foldTail(acc, { type: "user", message: { content: "hello" }, promptSource: "typed" });
    const info = accInfo(acc);
    expect(info.ctxTokens).toBe(700);
    expect(info.model).toBe("claude-opus-4-8");
  });

  test("fresh accumulator reports zero tokens and null model", () => {
    const info = accInfo(emptyTailAcc());
    expect(info.ctxTokens).toBe(0);
    expect(info.model).toBeNull();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test -t "foldTail context usage"`
Expected: FAIL — `info.ctxTokens` is `undefined` (field not on `TailInfo` yet).

- [ ] **Step 3: Extend the interfaces and fold logic**

In `src/claude-tmux.ts`, add the two fields to `TailInfo` (after `errors`):

```ts
export interface TailInfo {
  doing: string; // rendered action line; "" when nothing extractable
  prompt: string; // pending user prompt for the idle→busy gap; "" when none
  mode: string | null; // last `mode` entry value (normal | plan | acceptEdits | …)
  turns: number; // assistant-message count
  errors: number; // trailing consecutive tool_result.is_error===true count
  ctxTokens: number; // input-side tokens of the latest assistant message (0 until first seen)
  model: string | null; // model id of the latest assistant message (drives the window size)
}
```

Add the same two fields to `TailAcc` (after `errors`):

```ts
export interface TailAcc {
  doing: string;
  pendingPrompt: string;
  mode: string | null;
  turns: number;
  errors: number;
  ctxTokens: number; // recomputed from each assistant message's usage (latest wins)
  model: string | null;
}
```

Seed them in `emptyTailAcc`:

```ts
export function emptyTailAcc(): TailAcc {
  return { doing: "", pendingPrompt: "", mode: null, turns: 0, errors: 0, ctxTokens: 0, model: null };
}
```

In `foldTail`, inside the `if (e.type === "assistant" && Array.isArray(content)) {` block, right after `acc.turns++;`, add:

```ts
    // Context size = input side of THIS (latest) assistant message's usage.
    // Output tokens are excluded — they re-enter as input next turn. A message
    // without a usage block zeroes the total (latest assistant message wins).
    const usage = e?.message?.usage;
    acc.ctxTokens =
      usage && typeof usage === "object"
        ? (Number(usage.input_tokens) || 0) +
          (Number(usage.cache_read_input_tokens) || 0) +
          (Number(usage.cache_creation_input_tokens) || 0)
        : 0;
    if (typeof e?.message?.model === "string") acc.model = e.message.model;
```

Project them in `accInfo`:

```ts
export function accInfo(acc: TailAcc): TailInfo {
  return {
    doing: acc.doing,
    prompt: acc.pendingPrompt,
    mode: acc.mode,
    turns: acc.turns,
    errors: acc.errors,
    ctxTokens: acc.ctxTokens,
    model: acc.model,
  };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test -t "foldTail context usage"`
Expected: PASS (all five cases).

- [ ] **Step 5: Run the full library suite to confirm no regressions**

Run: `bun test tests/claude-tmux.test.ts`
Expected: PASS (existing `foldTail`/`accInfo` tests still green — the new fields are additive).

- [ ] **Step 6: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(claude-tmux): fold context tokens + model out of transcript"
```

---

## Task 3: Carry ctxPct/ctxBand on Row and populate it

**Files:**
- Modify: `bin/cc-status.ts` — imports (line ~15), `Row` interface (line ~34), `buildRows` return (line ~521), `refresh` population (line ~901)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

This task adds two fields with safe defaults; the behavioral test that consumes them lands in Task 4. Add a minimal default-shape test now to `tests/cc-status.test.ts` (it imports `buildRows`; check the existing import block and add it if missing):

```ts
describe("buildRows context defaults", () => {
  test("rows start with a null context % and dim band (filled in by refresh)", () => {
    const panes = [
      { session: "s1", paneId: "%1", windowIndex: "0", cmd: "2.1.170", title: "t", path: "/tmp",
        hookState: null, hookAt: null },
    ] as any;
    const rows = buildRows(panes, new Map(), new Map([["%1", "screen"]]), "%self");
    expect(rows[0].ctxPct).toBeNull();
    expect(rows[0].ctxBand).toBe("dim");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test -t "buildRows context defaults"`
Expected: FAIL — `rows[0].ctxPct` is `undefined` (field not on `Row`).

- [ ] **Step 3: Add the fields and populate them**

In `bin/cc-status.ts`, extend the import from the library (line ~15 area) to add `ctxPct`, `ctxBand`, and the `CtxBand` type:

```ts
import {
  // ... existing imports ...
  parseTranscriptTail,
  ctxPct,
  ctxBand,
  type CtxBand,
} from "../src/claude-tmux.ts";
```

Add the fields to the `Row` interface (after `git?`):

```ts
  git?: GitState | null; // worktree git status, set in refresh() from the cache; undefined/null = none
  ctxPct: number | null; // context-window usage %, set in refresh() from the transcript; null = blank
  ctxBand: CtxBand; // color band for ctxPct (dim when null)
```

Add defaults to the object returned by `buildRows` (after `path: p.path,`):

```ts
        path: p.path,
        ctxPct: null, // filled in refresh() from parseTranscriptTail; buildRows stays pure
        ctxBand: "dim",
```

In `refresh`, where `r.doing`/`r.prompt` are set from `info` (line ~901), add the ctx population:

```ts
      const info = tpath ? await parseTranscriptTail(tpath) : null;
      r.doing = info ? info.doing : "";
      r.prompt = info ? info.prompt : "";
      r.ctxPct = info ? ctxPct(info.ctxTokens, info.model) : null;
      r.ctxBand = r.ctxPct == null ? "dim" : ctxBand(r.ctxPct);
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test -t "buildRows context defaults"`
Expected: PASS.

- [ ] **Step 5: Run the full cc-status suite to confirm no regressions**

Run: `bun test tests/cc-status.test.ts`
Expected: PASS (formatRow tests unaffected — rendering changes land in Task 4/5).

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): carry ctxPct/ctxBand on Row, populate in refresh"
```

---

## Task 4: Render the % slot on a flat row

**Files:**
- Modify: `bin/cc-status.ts` — `styleRow1` (lines 216–228), add `formatCtxSlot`/`ctxColor` (near the color constants, ~line 62), flat-row block of `formatRow` (lines 288–302)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts`. Import `formatRow` and `formatCtxSlot` from `../bin/cc-status.ts` (extend the existing import). Build a minimal flat `Row` and assert the slot text, color, selection behavior, and label-budget interaction. Use a wide `cols` so nothing truncates.

```ts
import { formatRow, formatCtxSlot } from "../bin/cc-status.ts";

const flatRow = (over: any = {}) => ({
  session: "demo", paneId: "%1", windowIndex: "0", state: "idle", timer: null, fresh: false,
  ver: "2.1.170", title: "t", doing: "", prompt: "", isSelf: false, label: "demo",
  path: "/tmp", git: null, ctxPct: null, ctxBand: "dim", ...over,
});

describe("formatCtxSlot", () => {
  test("null → 4 blanks; values right-justified to 4 cells", () => {
    expect(formatCtxSlot(null)).toBe("    ");
    expect(formatCtxSlot(8)).toBe("  8%");
    expect(formatCtxSlot(48)).toBe(" 48%");
    expect(formatCtxSlot(100)).toBe("100%");
  });
});

describe("formatRow context slot", () => {
  test("a flat row shows the % after the label and colors it by band", () => {
    const [l1] = formatRow(flatRow({ ctxPct: 48, ctxBand: "yellow" }), false, 80);
    expect(l1).toContain("48%");
    expect(l1).toContain("\x1b[33m"); // yellow band escape present
  });

  test("null ctxPct renders the blank slot (no stray %), no band color", () => {
    const [l1] = formatRow(flatRow({ ctxPct: null, ctxBand: "dim" }), false, 80);
    expect(l1).not.toContain("%");
  });

  test("a selected row omits the band color (selection wins)", () => {
    const [l1] = formatRow(flatRow({ ctxPct: 90, ctxBand: "redBold" }), true, 80);
    expect(l1).toContain("90%");
    expect(l1).not.toContain("\x1b[1;31m"); // redBold band NOT applied under selection
    expect(l1).toContain("\x1b[1;36m"); // selection cyan
  });

  test("the slot reduces the label budget (long label truncates earlier)", () => {
    const long = "x".repeat(200);
    const [withSlot] = formatRow(flatRow({ label: long, ctxPct: 50, ctxBand: "yellow" }), false, 40);
    // line still fits the viewport width (40 cells, ignoring escapes)
    const visible = withSlot.replace(/\x1b\[[0-9;]*m/g, "");
    expect([...visible].length).toBeLessThanOrEqual(40);
    expect(withSlot).toContain("50%");
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "formatCtxSlot"` and `bun test -t "formatRow context slot"`
Expected: FAIL — `formatCtxSlot` is not exported; `formatRow` output has no `%`.

- [ ] **Step 3: Add `formatCtxSlot` and `ctxColor`**

In `bin/cc-status.ts`, near the color constants (after `BUSY_COLOR`, ~line 62), add:

```ts
// Context-usage column: a fixed 4-cell slot ("100%" is the widest) rendered just
// after the session label. Color is graded by band (see ctxBand in the library).
const CTX_SLOT_W = 4;
const CTX_GAP = "  "; // 2-space gap separating the label from the slot
export function formatCtxSlot(pct: number | null): string {
  if (pct == null) return " ".repeat(CTX_SLOT_W);
  const s = `${pct}%`;
  return s.length >= CTX_SLOT_W ? s : " ".repeat(CTX_SLOT_W - s.length) + s;
}
function ctxColor(band: CtxBand): string {
  switch (band) {
    case "dim": return "\x1b[2m";
    case "yellow": return "\x1b[33m";
    case "red": return "\x1b[31m";
    case "redBold": return "\x1b[1;31m";
  }
}
```

- [ ] **Step 4: Teach `styleRow1` an optional ctx segment**

Replace the whole `styleRow1` function (lines 216–228) with a single-pass painter that colors the STATE head, an optional mid ctx slot, and the dimmed metrics tail in one code-point walk (so escapes never corrupt the slice math). Output is byte-identical to the old function when `ctx` is omitted.

```ts
function styleRow1(
  line: string,
  stateClr: string,
  stateW: number,
  metricsW: number,
  ctx?: { start: number; width: number; ansi: string },
): string {
  const a = [...line];
  if (a.length === 0) return line;
  const n = a.length;
  const hasTail = metricsW > 0 && metricsW < n;
  const tailStart = hasTail ? n - metricsW : n;
  const headW = stateClr ? Math.min(stateW, tailStart) : 0; // STATE-colored prefix
  const paintCtx = !!(ctx && ctx.ansi && ctx.width > 0 && ctx.start >= 0 && ctx.start + ctx.width <= n);
  let out = "";
  for (let i = 0; i < n; i++) {
    if (headW > 0 && i === 0) out += stateClr;
    if (paintCtx && i === ctx!.start) out += ctx!.ansi;
    if (hasTail && i === tailStart) out += "\x1b[2m";
    out += a[i];
    if (headW > 0 && i === headW - 1) out += "\x1b[0m";
    if (paintCtx && i === ctx!.start + ctx!.width - 1) out += "\x1b[0m";
  }
  if (hasTail) out += "\x1b[0m";
  return out;
}
```

- [ ] **Step 5: Render the slot in the flat-row block**

Replace the flat-row block (lines 288–302) with the version that reserves the slot, shrinks the label budget, and paints the slot via the new `styleRow1` ctx param:

```ts
  const lead = stateCell(r.state, r.fresh); // fixed-width STATE column at col 0
  const marker = selected ? `${GLYPHS.marker} ` : "  ";
  const branch = formatBranch(r.git?.branch);
  const git = r.git ? formatGitState(r.git) : "";
  // Variant C: elapsed moves OFF line 1 (only branch + git stay) and pairs with the
  // first doing-line so "doing X · for 1m12s" reads together.
  const metrics = [branch, git].filter(Boolean).join("  ");
  const metricsCell = metrics ? "  " + metrics : ""; // 2-space min gap from the label
  const metricsW = [...metricsCell].length;
  // Context-usage slot sits between the label and the metrics cluster, always
  // reserved (blank when unknown) so the column stays aligned down the list.
  const ctxCell = CTX_GAP + formatCtxSlot(r.ctxPct);
  const ctxCellW = [...ctxCell].length; // CTX_GAP + CTX_SLOT_W
  const markerW = [...marker].length;
  const lblBudget = Math.max(1, cols - STATE_W - markerW - ctxCellW - metricsW);
  const ident = fitSessionLabel(r.label, lblBudget);
  const l1plain = truncate(lead + marker + ident + ctxCell + metricsCell, cols);
  const ctxStart = STATE_W + markerW + [...ident].length + CTX_GAP.length; // start of the 4-cell slot
  const ctxAnsi = r.ctxPct == null ? "" : ctxColor(r.ctxBand);
  const l1 = selected
    ? `\x1b[1;36m${l1plain}\x1b[0m`
    : styleRow1(l1plain, stateColor(r.state, r.fresh), STATE_W, metricsW, {
        start: ctxStart,
        width: CTX_SLOT_W,
        ansi: ctxAnsi,
      });
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `bun test -t "formatCtxSlot"` and `bun test -t "formatRow context slot"`
Expected: PASS (all cases).

- [ ] **Step 7: Run the full cc-status suite to confirm `styleRow1` output is unchanged for existing rows**

Run: `bun test tests/cc-status.test.ts`
Expected: PASS — existing `formatRow`/`styleRow1` snapshot/segment tests stay green (ctx omitted → identical output; the reserved 6-cell slot shifts the metrics tail but the existing tests assert on content/colors, not absolute columns — if any test pins an exact column for the metrics cluster, update its expectation to account for the +6-cell slot and note it in the commit).

- [ ] **Step 8: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): render context-usage % slot on flat rows"
```

---

## Task 5: Render the % slot on grouped child rows

**Files:**
- Modify: `bin/cc-status.ts` — grouped block of `formatRow` (lines 265–286)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/cc-status.test.ts` (reuse the `flatRow` helper; grouped is the 4th positional arg to `formatRow`):

```ts
describe("formatRow context slot (grouped child)", () => {
  test("a grouped child shows its own % after the w<n> tag, colored by band", () => {
    const [l1] = formatRow(flatRow({ windowIndex: "2", ctxPct: 72, ctxBand: "red" }), false, 80, true);
    expect(l1).toContain("w2");
    expect(l1).toContain("72%");
    expect(l1).toContain("\x1b[31m"); // red band
  });

  test("a selected grouped child omits the band color", () => {
    const [l1] = formatRow(flatRow({ windowIndex: "2", ctxPct: 72, ctxBand: "red" }), true, 80, true);
    expect(l1).toContain("72%");
    expect(l1).not.toContain("\x1b[31m");
    expect(l1).toContain("\x1b[1;36m"); // selection cyan
  });

  test("null ctxPct on a grouped child renders the blank slot", () => {
    const [l1] = formatRow(flatRow({ windowIndex: "2", ctxPct: null, ctxBand: "dim" }), false, 80, true);
    expect(l1).not.toContain("%");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test -t "formatRow context slot (grouped child)"`
Expected: FAIL — grouped output has no `%`.

- [ ] **Step 3: Render the slot in the grouped block**

Replace the grouped block (lines 265–286) with the version that inserts the reserved ctx slot after the `w<n>` tag and paints it via `styleRow1`'s ctx param. The slot lands only on the first physical line; the wrapped action line (`lineB`) keeps indenting under `win` via the unchanged `leadW`.

```ts
  if (grouped) {
    const lead = stateCell(r.state, r.fresh); // fixed-width STATE column at col 0
    const marker = selected ? `${GLYPHS.marker} ` : "  ";
    const nest = "  "; // 1 tab: nest the child under its session-group header
    const win = "w" + r.windowIndex + "  ";
    const ctxCell = CTX_GAP + formatCtxSlot(r.ctxPct); // reserved 6-cell slot after the w<n> tag
    const ctxCellW = [...ctxCell].length;
    const elapsedCell = r.timer ? "  " + r.timer : "";
    const elapsedW = [...elapsedCell].length;
    const leadW = STATE_W + [...marker].length + nest.length + [...win].length;
    const ctxStart = leadW + CTX_GAP.length; // slot starts after the 2-space gap
    const ctxAnsi = r.ctxPct == null ? "" : ctxColor(r.ctxBand);
    const styleLead = (s: string) =>
      selected
        ? `\x1b[1;36m${s}\x1b[0m`
        : styleRow1(s, stateColor(r.state, r.fresh), STATE_W, elapsedW, {
            start: ctxStart,
            width: CTX_SLOT_W,
            ansi: ctxAnsi,
          });
    if (showPrompt) {
      const budget = Math.max(1, cols - leadW - ctxCellW - elapsedW);
      const lineA = truncate(lead + marker + nest + win + ctxCell + fit(promptText, budget) + elapsedCell, cols);
      // (spin || "  ") keeps a 2-cell gutter so the action aligns under the prompt
      // text even on a frame where the spinner is momentarily empty.
      const lineB = truncate(" ".repeat(leadW) + (spin || "  ") + liveAction, cols);
      return [styleLead(lineA), dimOrCyan(lineB)];
    }
    const budget = Math.max(1, cols - leadW - ctxCellW - spinW - elapsedW);
    const plain = truncate(lead + marker + nest + win + ctxCell + spin + fit(actionText, budget) + elapsedCell, cols);
    return [styleLead(plain)];
  }
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test -t "formatRow context slot (grouped child)"`
Expected: PASS (all three cases).

- [ ] **Step 5: Run the entire suite**

Run: `bun test`
Expected: PASS — full suite green (library + cc-status, including the throwaway tmux sessions).

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): render context-usage % slot on grouped child rows"
```

---

## Self-Review

**Spec coverage:**
- Data source (input+cache_read+cache_creation of latest assistant message, output excluded) → Task 2.
- `ctxTokens`/`model` on `TailAcc`/`TailInfo` → Task 2.
- `modelWindow` (200k default, 1M via `[1m]`), `ctxPct` (round, clamp, null), `ctxBand` (25/60/85) → Task 1.
- Blank when no assistant message yet → `ctxPct` returns null (Task 1) → blank slot (Task 4 `formatCtxSlot`).
- Placement after session label, before git cluster; 4-cell right-justified slot → Task 4.
- Color ramp dim/yellow/red/redBold → `ctxColor` (Task 4).
- `styleRow1` not corrupted by mid-string escape (single-pass painter) → Task 4 Step 4.
- Selection yields the ctx color → Tasks 4 & 5 (selected path bypasses the ctx paint).
- Grouped children show their own % → Task 5.
- Label budget shrinks by the slot → Task 4 Step 5 (`lblBudget` includes `ctxCellW`), tested in Task 4 Step 1.
- `>100%` clamp → Task 1 (`ctxPct`), `redBold` band covers 100 → Task 1.
- Tests, no live panes → all test steps use synthetic data / `cctest`-style panes.

**Placeholder scan:** No TBD/TODO; every code step shows full code; commands have expected output.

**Type consistency:** `CtxBand` is `"dim" | "yellow" | "red" | "redBold"` everywhere; `ctxPct(ctxTokens, model)` and `ctxBand(pct)` signatures match between definition (Task 1) and call sites (Task 3); `Row.ctxPct: number | null` / `Row.ctxBand: CtxBand` match their `buildRows` defaults (Task 3) and `formatRow` reads (Tasks 4/5); `formatCtxSlot(pct: number | null)` returns a 4-char string used consistently; `styleRow1`'s optional `ctx` param shape `{ start, width, ansi }` matches all call sites.

**Note on the `[1m]` denominator:** the spec described a "model→window map seeded from confirmed ids"; this plan realizes it as a `[1m]`-suffix check inside `modelWindow`, which is more robust (no id enumeration) and the agreed fallback (200k) is preserved. Extending to an explicit id map later is a one-function change with no call-site impact.
