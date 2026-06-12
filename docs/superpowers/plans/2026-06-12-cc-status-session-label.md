# cc-status Session Label Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Render the cc-status SESSION column as a protected `bp#NNN` key plus a `dev-<type>-`-stripped, middle-truncated branch, so both the key and the distinguishing branch tail stay legible.

**Architecture:** Three new pure string helpers in `bin/cc-status.ts` — `truncateMiddle` (head…tail), `stripBranchPrefix` (drop `dev-<type>-`), and `fitSessionLabel` (split on `--`, protect the key, render `--` as a 2-cell gap, strip + middle-truncate the branch). `formatRow`'s flat path and `formatHeader`'s session name both route through `fitSessionLabel`. Display-only: `Row.label` / `Pane.session` stay literal, so navigation and `resolveTarget` are untouched.

**Tech Stack:** TypeScript run by Bun; `bun test` (bun:test). No build step, no new deps.

---

## File Structure

- **`bin/cc-status.ts`** — add `truncateMiddle`, `stripBranchPrefix`, `fitSessionLabel` near the existing `truncate`/`fit` helpers (around line 52-62). Modify `formatRow` (line ~125) and `formatHeader` (line ~86-88) to use `fitSessionLabel`. All three new helpers are `export function` so the test file can import them.
- **`tests/cc-status.test.ts`** — add unit tests for the three new helpers and an updated `formatRow` expectation. Imports extend the existing line-5 import.

Reference — current relevant source:

```ts
// line 52-62
/** Truncate to `n` display cells, marking the cut with an ellipsis. */
function truncate(s: string, n: number): string {
  const a = [...s];
  return a.length <= n ? s : a.slice(0, Math.max(0, n - 1)).join("") + "…";
}

/** Truncate-then-pad a field to a fixed column width. */
function fit(s: string, n: number): string {
  const a = [...s];
  return a.length > n ? a.slice(0, n - 1).join("") + "…" : s.padEnd(n);
}
```

```ts
// line 86-89 (formatHeader)
export function formatHeader(h: { session: string; count: number; busy: number; waiting: number }, cols: number): string {
  const tally = `${h.count} · ${h.busy} busy${h.waiting ? `, ${h.waiting} waiting` : ""}`;
  return `\x1b[1m  ${truncate(`${h.session}  (${tally})`, cols - 2)}\x1b[0m`;
}
```

```ts
// line 123-125 (formatRow name field, flat path)
  const name = grouped
    ? `  ${marker}${fit("w" + r.windowIndex, SESS_W - 2)}`
    : `${marker}${fit(r.label, SESS_W)}`;
```

---

## Task 1: `truncateMiddle` helper

**Files:**
- Modify: `bin/cc-status.ts` (add after `fit`, ~line 62)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to the import on line 5 of `tests/cc-status.test.ts` (extend the named imports):

```ts
import {
  buildDisplay,
  buildRows,
  formatHeader,
  formatRow,
  renderFrame,
  truncateMiddle,
  stripBranchPrefix,
  fitSessionLabel,
  type Row,
} from "../bin/cc-status.ts";
```

Append these tests to `tests/cc-status.test.ts`:

```ts
test("truncateMiddle: returns the string whole when it fits", () => {
  expect(truncateMiddle("short", 10)).toBe("short");
  expect(truncateMiddle("exactfit12", 10)).toBe("exactfit12");
});

test("truncateMiddle: cuts the middle, keeping head and tail, exact width", () => {
  const out = truncateMiddle("enhance-spec-721", 12);
  expect([...out].length).toBe(12);
  expect(out).toContain("…");
  expect(out.startsWith("enha")).toBe(true); // head preserved
  expect(out.endsWith("-721")).toBe(true); // distinguishing tail preserved
});

test("truncateMiddle: odd leftover budget biases the extra cell to the tail", () => {
  // width 8 → 7 visible chars + "…"; tail gets ceil(7/2)=4, head gets 3
  const out = truncateMiddle("abcdefghij", 8);
  expect([...out].length).toBe(8);
  expect(out).toBe("abc…ghij");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/cc-status.test.ts -t "truncateMiddle"`
Expected: FAIL — `truncateMiddle` is not exported / not a function.

- [ ] **Step 3: Write the implementation**

Add to `bin/cc-status.ts` immediately after the `fit` function (after line 62):

```ts
/**
 * Truncate to `n` display cells by cutting the MIDDLE, keeping the head and
 * the tail with a single `…` between them. Returns `s` unchanged when it fits.
 * The odd leftover cell biases to the tail (the more distinguishing end of a
 * branch name). Pure; operates on display codepoints like `truncate`.
 */
export function truncateMiddle(s: string, n: number): string {
  const a = [...s];
  if (a.length <= n) return s;
  const budget = Math.max(0, n - 1); // room for head+tail once the … is placed
  const tail = Math.ceil(budget / 2);
  const head = budget - tail;
  return a.slice(0, head).join("") + "…" + a.slice(a.length - tail).join("");
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "truncateMiddle"`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add truncateMiddle helper for cc-status labels"
```

---

## Task 2: `stripBranchPrefix` helper

**Files:**
- Modify: `bin/cc-status.ts` (add after `truncateMiddle`)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `tests/cc-status.test.ts`:

```ts
test("stripBranchPrefix: drops a leading dev-<type>- prefix", () => {
  expect(stripBranchPrefix("dev-chore-enhance-spec-721")).toBe("enhance-spec-721");
  expect(stripBranchPrefix("dev-feat-x")).toBe("x");
});

test("stripBranchPrefix: leaves non-matching branches untouched", () => {
  expect(stripBranchPrefix("enhance-spec-721")).toBe("enhance-spec-721"); // no dev- head
  expect(stripBranchPrefix("dev-chore")).toBe("dev-chore"); // nothing after the type
  expect(stripBranchPrefix("dev-chore-")).toBe("dev-chore-"); // empty rest
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/cc-status.test.ts -t "stripBranchPrefix"`
Expected: FAIL — `stripBranchPrefix` is not a function.

- [ ] **Step 3: Write the implementation**

Add to `bin/cc-status.ts` immediately after `truncateMiddle`:

```ts
// Orchestrator branches follow `dev-<type>-<description>`. Strip the boilerplate
// `dev-<type>-` head (e.g. `dev-chore-`) only when a non-empty description follows.
const BRANCH_PREFIX_RE = /^dev-[^-]+-(?=.)/;

/** Drop a leading `dev-<type>-` prefix from a branch; pass anything else through. Pure. */
export function stripBranchPrefix(branch: string): string {
  return branch.replace(BRANCH_PREFIX_RE, "");
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "stripBranchPrefix"`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add stripBranchPrefix helper for cc-status labels"
```

---

## Task 3: `fitSessionLabel` helper

**Files:**
- Modify: `bin/cc-status.ts` (add after `stripBranchPrefix`)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `tests/cc-status.test.ts`:

```ts
test("fitSessionLabel: protects the key, gaps the --, strips dev-<type>-", () => {
  const out = fitSessionLabel("bp#712--dev-chore-enhance-spec-721", 30);
  expect([...out].length).toBe(30); // padded to exact width
  expect(out.startsWith("bp#712  ")).toBe(true); // key intact + 2-cell gap (no literal --)
  expect(out).toContain("enhance-spec-721"); // stripped branch fits whole here
  expect(out).not.toContain("dev-chore");
  expect(out).not.toContain("--");
});

test("fitSessionLabel: middle-truncates a branch that is still too long", () => {
  const out = fitSessionLabel("bp#712--dev-chore-enhance-the-spec-number-721", 30);
  expect([...out].length).toBe(30);
  expect(out.startsWith("bp#712  ")).toBe(true);
  expect(out).toContain("…");
  expect(out.trimEnd().endsWith("721")).toBe(true); // distinguishing tail survives
});

test("fitSessionLabel: off-convention name (no --) is whole-string middle-truncated", () => {
  expect(fitSessionLabel("betterprompt-next", 30).trimEnd()).toBe("betterprompt-next"); // fits, untouched
  const longOut = fitSessionLabel("betterprompt-next-taskmaster-ui-app", 30);
  expect([...longOut].length).toBe(30);
  expect(longOut).toContain("…");
  expect(longOut).not.toContain("  "); // no key/gap treatment on the fallback path
});

test("fitSessionLabel: a key longer than the field is end-truncated, no overflow", () => {
  const out = fitSessionLabel("verylongaliasname#999999--feat-x", 12);
  expect([...out].length).toBe(12);
  expect(out).toContain("…"); // key itself had to be cut
});

test("fitSessionLabel: splits on the first -- only", () => {
  const out = fitSessionLabel("bp#5--dev-chore-a--b", 30);
  expect(out.startsWith("bp#5  ")).toBe(true);
  expect(out).toContain("a--b"); // everything after the first -- is the branch
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/cc-status.test.ts -t "fitSessionLabel"`
Expected: FAIL — `fitSessionLabel` is not a function.

- [ ] **Step 3: Write the implementation**

Add to `bin/cc-status.ts` immediately after `stripBranchPrefix`:

```ts
/**
 * Fit a session label into exactly `width` display cells for the SESSION column.
 * Convention is `<key>--<branch>` (e.g. `bp#712--dev-chore-enhance-spec-721`).
 * Splits on the FIRST `--`: the key is a protected anchor (never middle-cut), the
 * `--` renders as a 2-cell gap so the key pops, and the branch is stripped of its
 * `dev-<type>-` prefix then middle-truncated to the remaining budget. A label with
 * no `--` falls back to plain whole-string middle-truncation (no key/gap, no
 * prefix strip). If the key alone overflows the field it is end-truncated so the
 * line never exceeds `width`. Always right-pads to exactly `width`. Pure; render
 * only — the underlying label string is unchanged.
 */
export function fitSessionLabel(label: string, width: number): string {
  const sep = label.indexOf("--");
  if (sep === -1) return fit(truncateMiddle(label, width), width);
  const key = label.slice(0, sep);
  const branch = stripBranchPrefix(label.slice(sep + 2));
  const gap = "  ";
  const budget = width - [...key].length - gap.length;
  if (budget < 1) return fit(key, width); // key (+overflow) eats the whole field
  return (key + gap + truncateMiddle(branch, budget)).padEnd(width);
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "fitSessionLabel"`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add fitSessionLabel helper for cc-status labels"
```

---

## Task 4: Route `formatRow` flat path through `fitSessionLabel`

**Files:**
- Modify: `bin/cc-status.ts:123-125`
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `tests/cc-status.test.ts`:

```ts
test("formatRow: a flat convention label shows the gapped key and stripped branch", () => {
  const line = formatRow(row({ session: "bp#712--dev-chore-enhance-spec-721", label: "bp#712--dev-chore-enhance-spec-721" }), false, 80);
  expect(line).toContain("bp#712  enhance-spec-721");
  expect(line).not.toContain("dev-chore");
  expect(line).not.toContain("--");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/cc-status.test.ts -t "flat convention label"`
Expected: FAIL — the line still contains `bp#712--dev-chore-…` (end-truncated via `fit`).

- [ ] **Step 3: Make the change**

In `bin/cc-status.ts`, change the flat branch of the `name` assignment (line 123-125) from:

```ts
  const name = grouped
    ? `  ${marker}${fit("w" + r.windowIndex, SESS_W - 2)}`
    : `${marker}${fit(r.label, SESS_W)}`;
```

to:

```ts
  const name = grouped
    ? `  ${marker}${fit("w" + r.windowIndex, SESS_W - 2)}`
    : `${marker}${fitSessionLabel(r.label, SESS_W)}`;
```

- [ ] **Step 4: Run the full file's tests to verify pass + no regressions**

Run: `bun test tests/cc-status.test.ts`
Expected: PASS — new test green; existing `formatRow` tests (`bp#710` short label, width cap, selected/busy/you) still green. Note `formatRow: a row never exceeds the column width` still holds because `fitSessionLabel` returns exactly `SESS_W` cells and the outer `truncate(..., cols)` clamps the whole line.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: use fitSessionLabel for cc-status flat rows"
```

---

## Task 5: Route `formatHeader` session name through `fitSessionLabel`

**Files:**
- Modify: `bin/cc-status.ts:86-89`
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `tests/cc-status.test.ts`:

```ts
test("formatHeader: the session name is key-protected and branch-stripped", () => {
  const line = formatHeader({ session: "bp#712--dev-chore-enhance-spec-721", count: 2, busy: 1, waiting: 0 }, 80);
  expect(line).toContain("bp#712  enhance-spec-721");
  expect(line).toContain("(2 · 1 busy)"); // tally still appended
  expect(line).not.toContain("dev-chore");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/cc-status.test.ts -t "key-protected and branch-stripped"`
Expected: FAIL — header still shows the literal `bp#712--dev-chore-…`.

- [ ] **Step 3: Make the change**

In `bin/cc-status.ts`, change `formatHeader` (line 86-89). Apply `fitSessionLabel` to the session name (then trim its right-pad so the `(tally)` sits flush), keeping the existing outer `truncate(..., cols - 2)` clamp:

```ts
export function formatHeader(h: { session: string; count: number; busy: number; waiting: number }, cols: number): string {
  const tally = `${h.count} · ${h.busy} busy${h.waiting ? `, ${h.waiting} waiting` : ""}`;
  const name = fitSessionLabel(h.session, SESS_W).trimEnd();
  return `\x1b[1m  ${truncate(`${name}  (${tally})`, cols - 2)}\x1b[0m`;
}
```

- [ ] **Step 4: Run the full file's tests to verify pass + no regressions**

Run: `bun test tests/cc-status.test.ts`
Expected: PASS — new header test green; existing header tests still green.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: use fitSessionLabel for cc-status group headers"
```

---

## Task 6: Full-suite verification

**Files:** none (verification only)

- [ ] **Step 1: Run the whole test suite**

Run: `bun test`
Expected: PASS — all `tests/cc-status.test.ts` and `tests/claude-tmux.test.ts` green. (The tmux suite spins up throwaway `cctest-*` sessions; it needs a local tmux server.)

- [ ] **Step 2: Smoke-check the live render (optional, manual)**

If tmux sessions are running locally:
Run: `bun bin/cc-status.ts` (press `q` to quit)
Expected: SESSION column shows `bp#NNN  <stripped-branch>` with the key visually separated and long branches middle-truncated (`…`). Off-convention names render whole.

- [ ] **Step 3: Confirm — no commit (read-only task)**

No code changed in this task; nothing to commit.
```

---

## Self-Review notes

- **Spec coverage:** split-on-`--` (T3), key anchor + `--`→gap (T3), `dev-<type>-` strip (T2/T3), branch middle-truncate (T1/T3), off-convention fallback (T3), long-key degradation (T3), render-only/exact-width (T3 `padEnd`), flat row (T4), header (T5). All spec rules map to a task.
- **Placeholder scan:** none — every code/step shows actual content.
- **Type consistency:** `truncateMiddle(s, n)`, `stripBranchPrefix(branch)`, `fitSessionLabel(label, width)` names/signatures match across tasks and the spec's Components section. All are `export function` so the test import on line 5 resolves.
