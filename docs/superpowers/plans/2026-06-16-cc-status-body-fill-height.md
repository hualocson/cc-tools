# cc-status Body Fills Viewport Height Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the cc-status body region pad to its full height budget so the footer is pinned to the bottom edge of the viewport instead of floating up under the last row.

**Architecture:** Add a `bodyHeight` parameter to the pure `renderFrame` function. After it emits the body lines (rows or the empty-list placeholder), it pushes blank padding lines until the body fills `bodyHeight`, then the existing single blank separator and footer. The frame becomes exactly `termRows` physical lines, so the footer always lands on the bottom row. `render()` passes through the `bodyHeight` it already computes. A `bodyHeight` of `0` (the default) means no padding, preserving today's behavior for every existing call site.

**Tech Stack:** TypeScript run by Bun; `bun:test`. No build step. Single file `bin/cc-status.ts` plus its test `tests/cc-status.test.ts`.

---

### Task 1: Pad the body region in `renderFrame` so the footer pins to the bottom

**Files:**
- Modify: `bin/cc-status.ts` — `renderFrame` (line 468) signature + body; `render()` call site (line 838)
- Test: `tests/cc-status.test.ts` — new tests near the existing `renderFrame` block (after line 157)

**Context for the implementer:**
- `renderFrame` today: `export function renderFrame(visible: DisplayLine[], cursorPane: string, cols: number, footer: string[], spinner = ""): string`. It builds a `lines: string[]` array starting with `headerLine(cols)` (the dim `STATE / SESSION` column header, index 0), then the body (either a `"  no Claude sessions running"` placeholder when `visible.length === 0`, or the `formatHeader`/`formatRow` lines), then `lines.push("")` (the separator), then the footer lines. It joins them with `\r\n`, prefixes `\x1b[?2026h\x1b[H`, suffixes `\x1b[J\x1b[?2026l`, and gives every line a trailing `\x1b[K`.
- `render()` (line 816) already computes `const bodyHeight = Math.max(1, termRows - 2 - f.length);` and currently calls `OUT.write(renderFrame(visible, state.cursorPane, cols, f, spinner));` (line 838).
- The body proper must occupy exactly `bodyHeight` physical lines (the `-2` in render's formula already reserves one line for the column header and one for the separator). So pad the lines emitted *after* the column header up to `bodyHeight`.

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts` immediately after the existing `renderFrame` tests (after line 157). These use the already-imported `renderFrame`, `buildDisplay`, and `row` helpers:

```ts
test("renderFrame: pads the body so the footer pins to the bottom (bodyHeight given)", () => {
  // One 2-line row, bodyHeight 10, one footer line.
  // Frame = colHeader(1) + body(bodyHeight=10) + separator(1) + footer(1) = 13 physical lines.
  const frame = renderFrame(buildDisplay([row()]), "%1", 80, ["footer"], 10);
  const segments = frame.split("\r\n");
  expect(segments.length).toBe(1 + 10 + 1 + 1);
  expect(frame).toContain("footer");
});

test("renderFrame: full body adds no padding (output unchanged from bodyHeight 0)", () => {
  // Five 2-line rows = 10 body lines; bodyHeight 10 is already full → no padding.
  const rows = Array.from({ length: 5 }, (_, i) =>
    row({ session: `s${i}`, paneId: `%${i}`, label: `s${i}` }),
  );
  const padded = renderFrame(buildDisplay(rows), "%0", 80, ["f"], 10);
  const unpadded = renderFrame(buildDisplay(rows), "%0", 80, ["f"], 0);
  expect(padded).toBe(unpadded);
});

test("renderFrame: empty list still pins the footer to the bottom", () => {
  // Placeholder is 1 body line; bodyHeight 6 pads 5 blanks below it.
  // Frame = colHeader(1) + body(6) + separator(1) + footer(1) = 9 physical lines.
  const frame = renderFrame([], "", 80, ["0 sessions"], 6);
  expect(frame.split("\r\n").length).toBe(1 + 6 + 1 + 1);
  expect(frame).toContain("no Claude sessions running");
});

test("renderFrame: bodyHeight defaults to 0 (no padding) for legacy callers", () => {
  const frame = renderFrame(buildDisplay([row()]), "%1", 80, ["footer"]);
  // colHeader(1) + body(2) + separator(1) + footer(1) = 5 physical lines, no padding.
  expect(frame.split("\r\n").length).toBe(5);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "renderFrame: pads the body"`
Expected: FAIL — the frame has 5 `\r\n`-separated segments, not 13 (no padding exists yet). The other new tests in the file run too; the padding ones fail on the segment count.

- [ ] **Step 3: Add the `bodyHeight` parameter and padding logic**

In `bin/cc-status.ts`, change the `renderFrame` signature (line 468) to insert `bodyHeight` before `spinner`:

```ts
export function renderFrame(visible: DisplayLine[], cursorPane: string, cols: number, footer: string[], bodyHeight = 0, spinner = ""): string {
```

Then, between the body-building block and the `lines.push("")` separator line (currently line 482), insert the padding. The block becomes:

```ts
  const lines: string[] = [headerLine(cols)];
  if (visible.length === 0) {
    lines.push(truncate("  no Claude sessions running", cols));
  } else {
    for (const d of visible) {
      if (d.kind === "header") {
        lines.push(formatHeader(d, cols));
      } else {
        // formatRow returns 2–3 lines (3 when busy-with-a-prompt); push them all.
        for (const l of formatRow(d.row, d.row.paneId === cursorPane, cols, d.grouped, spinner)) lines.push(l);
      }
    }
  }
  // Pad the body (everything after the column-header line at index 0) up to
  // bodyHeight physical lines so the footer pins to the bottom edge. bodyHeight
  // 0 (the default) means no padding — preserves the legacy frame exactly.
  for (let body = lines.length - 1; body < bodyHeight; body++) lines.push("");
  lines.push("");
  for (const f of footer) lines.push(truncate(f, cols));
```

Also update the doc-comment above `renderFrame` (line 458–467) — append a sentence: `\`bodyHeight\` pads the body with blank lines so the footer pins to the bottom (0 = no padding).`

- [ ] **Step 4: Update the `render()` call site**

In `render()` (line 838), pass the already-computed `bodyHeight` through, before `spinner`:

```ts
  OUT.write(renderFrame(visible, state.cursorPane, cols, f, bodyHeight, spinner));
```

- [ ] **Step 5: Run the full test suite to verify pass**

Run: `bun test`
Expected: PASS — all prior tests still green (legacy `renderFrame` callers default `bodyHeight` to 0, so their frames are byte-identical), and the 4 new tests pass.

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): pad body to viewport height, pin footer to bottom"
```

---

## Self-Review

**Spec coverage:**
- "Add a `bodyHeight` parameter to `renderFrame`; `render()` passes its existing value through" → Task 1 Steps 3 & 4. ✅
- "Pad the body with `bodyHeight - usedBodyLines` blank lines, each `\x1b[K`-terminated" → Step 3 padding loop (every pushed line gets `\x1b[K` in the existing `forEach`). ✅
- "Keep the single blank separator, then footer" → Step 3 keeps `lines.push("")` after padding. ✅
- "Full/overflowing list → zero padding → byte-identical to today" → tested by the "full body adds no padding" test (Step 1). ✅
- "Empty list → placeholder + padding, footer still pinned" → tested by the "empty list still pins" test. ✅
- "Sticky group header counted as a normal body line" → padding uses `lines.length - 1`, the actual emitted count, so a prepended sticky header is included automatically. ✅
- Out-of-scope items (height detection, resize, viewport, footer contents) → untouched. ✅

**Placeholder scan:** No TBD/TODO/"handle edge cases" — every step has concrete code and exact commands. ✅

**Type consistency:** `bodyHeight: number` (default `0`) is used identically in the signature (Step 3) and the call site (Step 4). The padding loop reads `lines.length` (already in scope). `render()`'s local `bodyHeight` (line 820) matches the new parameter name. ✅
