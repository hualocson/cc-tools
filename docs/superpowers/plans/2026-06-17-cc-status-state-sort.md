# cc-status State-Priority Session Ordering — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Order `cc-status` sessions by their most-urgent pane state (waiting > busy > idle > unknown), always-on, while keeping panes grouped under their session in window order.

**Architecture:** A new pure helper `stateRank` maps a state to an integer rank. `buildRows` gains a `sessionPriority` pre-pass (session → max rank over its panes) alongside the existing `counts` pre-pass, then sorts by `priority desc → session name asc → window index asc`. Same-session rows stay contiguous, so `buildDisplay`'s grouping is untouched.

**Tech Stack:** TypeScript run by Bun; `bun:test`. No new dependencies.

---

## File Structure

- **Modify** `bin/cc-status.ts` — add exported `stateRank`; change the `buildRows` pre-pass + comparator; update the `buildRows` doc comment.
- **Modify** `tests/cc-status.test.ts` — add `stateRank` unit tests and `buildRows` ordering tests.

No new files. `buildDisplay`, `formatHeader`, git/PR cluster — all unchanged.

---

## Task 1: `stateRank` helper

**Files:**
- Modify: `bin/cc-status.ts` (add helper near `buildRows`, ~line 788, before the `buildRows` doc comment)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/cc-status.test.ts`. Add `stateRank` to the existing import from `../bin/cc-status.ts` (the same import line that already brings in `buildRows`).

```ts
test("stateRank: waiting > busy > idle > unknown", () => {
  expect(stateRank("waiting")).toBeGreaterThan(stateRank("busy"));
  expect(stateRank("busy")).toBeGreaterThan(stateRank("idle"));
  expect(stateRank("idle")).toBeGreaterThan(stateRank("unknown"));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/cc-status.test.ts -t "stateRank"`
Expected: FAIL — `stateRank` is not exported / not defined.

- [ ] **Step 3: Write minimal implementation**

In `bin/cc-status.ts`, just above the `/** Panes + captured screens → sorted Row[]. ... */` comment for `buildRows`, add:

```ts
/**
 * Sort rank for a pane state — higher is more urgent. Drives the always-on
 * state-priority session ordering: waiting (blocking prompt) > busy > idle >
 * unknown (first-frame placeholder). Pure.
 */
export function stateRank(s: Row["state"]): number {
  switch (s) {
    case "waiting":
      return 3;
    case "busy":
      return 2;
    case "idle":
      return 1;
    case "unknown":
      return 0;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/cc-status.test.ts -t "stateRank"`
Expected: PASS (1 pass).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): add stateRank helper for state-priority ordering

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 2: Order sessions by state priority in `buildRows`

**Files:**
- Modify: `bin/cc-status.ts:790-833` (doc comment, pre-pass, comparator)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts`. These use the existing `pane()` helper (defined ~line 202) and drive state through the capture maps the same way the existing `buildRows` tests do: `"❯ 1. Yes"` → waiting, `"esc to interrupt"` → busy, a seen quiet `"> prompt"` → idle, and a pane absent from `prev` → unknown.

```ts
test("buildRows: a session with a waiting pane sorts above a busy-only session", () => {
  const panes = [
    pane({ session: "busy-sess", paneId: "%1", windowIndex: "1" }),
    pane({ session: "wait-sess", paneId: "%2", windowIndex: "1" }),
  ];
  const prev = new Map([["%1", "x"], ["%2", "❯ 1. Yes"]]);
  const cur = new Map([["%1", "esc to interrupt"], ["%2", "❯ 1. Yes"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.session)).toEqual(["wait-sess", "busy-sess"]);
});

test("buildRows: an idle-only session sorts below a busy-only session", () => {
  const panes = [
    pane({ session: "idle-sess", paneId: "%1", windowIndex: "1" }),
    pane({ session: "busy-sess", paneId: "%2", windowIndex: "1" }),
  ];
  const prev = new Map([["%1", "> prompt"], ["%2", "x"]]);
  const cur = new Map([["%1", "> prompt"], ["%2", "esc to interrupt"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.session)).toEqual(["busy-sess", "idle-sess"]);
});

test("buildRows: an unknown-only session sinks to the bottom", () => {
  const panes = [
    pane({ session: "new-sess", paneId: "%1", windowIndex: "1" }),
    pane({ session: "idle-sess", paneId: "%2", windowIndex: "1" }),
  ];
  // %1 absent from prev → unknown (first frame); %2 seen + quiet → idle.
  const prev = new Map([["%2", "> prompt"]]);
  const cur = new Map([["%1", "> prompt"], ["%2", "> prompt"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.session)).toEqual(["idle-sess", "new-sess"]);
});

test("buildRows: equal-rank sessions stay alphabetical (tie-break by name)", () => {
  const panes = [
    pane({ session: "zeta", paneId: "%1", windowIndex: "1" }),
    pane({ session: "alpha", paneId: "%2", windowIndex: "1" }),
  ];
  const prev = new Map([["%1", "> prompt"], ["%2", "> prompt"]]);
  const cur = new Map([["%1", "> prompt"], ["%2", "> prompt"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.session)).toEqual(["alpha", "zeta"]);
});

test("buildRows: within a group, window order is preserved regardless of state", () => {
  // Session has an idle w1 and a busy w2. The session rises (busy), but inside
  // the group panes stay in window order — w1 (idle) before w2 (busy).
  const panes = [
    pane({ session: "grp", paneId: "%2", windowIndex: "2" }),
    pane({ session: "grp", paneId: "%1", windowIndex: "1" }),
  ];
  const prev = new Map([["%1", "> prompt"], ["%2", "x"]]);
  const cur = new Map([["%1", "> prompt"], ["%2", "esc to interrupt"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.windowIndex)).toEqual(["1", "2"]);
  expect(rows.map((r) => r.state)).toEqual(["idle", "busy"]);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/cc-status.test.ts -t "buildRows"`
Expected: the four ordering tests FAIL (current sort is name-only, so e.g. `busy-sess` comes before `wait-sess`); the within-group test already passes. The existing "sorts by session name" and "duplicate sessions … sort by window" tests still PASS (both are equal-rank cases that fall through to the name/window tie-breaks).

- [ ] **Step 3: Add the `sessionPriority` pre-pass and new comparator**

In `bin/cc-status.ts`, inside `buildRows` (currently lines ~802-833), replace the body from the `counts` pre-pass through the `.sort(...)` call.

Find:

```ts
  const counts = new Map<string, number>();
  for (const p of panes) counts.set(p.session, (counts.get(p.session) ?? 0) + 1);
  return panes
    .map((p) => {
```

Insert the priority pre-pass right after the `counts` loop. Because priority is keyed by state, it must be computed from the reconciled state — so compute it in the same map step that already reconciles each pane, then sort afterward. Restructure to build the rows array first, tally priority while mapping, then sort:

```ts
  const counts = new Map<string, number>();
  for (const p of panes) counts.set(p.session, (counts.get(p.session) ?? 0) + 1);
  const sessionPriority = new Map<string, number>();
  const built = panes.map((p) => {
```

Then change the `.map((p) => { ... return {...}; })` so it (a) records the per-session max rank before returning, and (b) is assigned to `built` instead of chained into `.sort`. Inside the map callback, immediately after `const { state, timer } = reconcileState(...)`, add:

```ts
      sessionPriority.set(p.session, Math.max(sessionPriority.get(p.session) ?? 0, stateRank(state)));
```

Leave the rest of the returned row object unchanged. After the `.map(...)` (now assigned to `built`), replace the old `.sort(...)` tail with:

```ts
  return built.sort(
    (a, b) =>
      (sessionPriority.get(b.session) ?? 0) - (sessionPriority.get(a.session) ?? 0) ||
      a.session.localeCompare(b.session) ||
      a.windowIndex.localeCompare(b.windowIndex, undefined, { numeric: true }),
  );
```

So the full rewritten region reads:

```ts
  const counts = new Map<string, number>();
  for (const p of panes) counts.set(p.session, (counts.get(p.session) ?? 0) + 1);
  const sessionPriority = new Map<string, number>();
  const built = panes.map((p) => {
    const cur = curScreens.get(p.paneId) ?? "";
    const prev = prevScreens.get(p.paneId); // undefined on first observation
    const { state, timer } = reconcileState(p.hookState, prev, cur);
    sessionPriority.set(p.session, Math.max(sessionPriority.get(p.session) ?? 0, stateRank(state)));
    const label = (counts.get(p.session) ?? 0) > 1 ? `${p.session} ⟨w${p.windowIndex}⟩` : p.session;
    return {
      session: p.session,
      paneId: p.paneId,
      windowIndex: p.windowIndex,
      state,
      timer,
      fresh: false,
      ver: p.cmd,
      title: p.title,
      doing: "", // filled in refresh() from parseTranscriptTail; buildRows stays pure
      prompt: "", // ditto — the gap prompt, filled in refresh()
      isSelf: p.paneId === selfPaneId,
      label,
      ephemeral: !!p.ephemeral,
      path: p.path,
      ctxPct: null, // filled in refresh() from parseTranscriptTail; buildRows stays pure
      ctxBand: "dim" as CtxBand, // annotate so the map() literal doesn't widen to string
    };
  });
  return built.sort(
    (a, b) =>
      (sessionPriority.get(b.session) ?? 0) - (sessionPriority.get(a.session) ?? 0) ||
      a.session.localeCompare(b.session) ||
      a.windowIndex.localeCompare(b.windowIndex, undefined, { numeric: true }),
  );
```

- [ ] **Step 4: Update the `buildRows` doc comment**

Replace the sort sentence in the doc comment directly above `buildRows` (currently: "Sorted by session name then window (stable, so a pane-tracked cursor stays put across refreshes).") with:

```
 * Sorted so the most-urgent session rises first: by each session's highest
 * pane state rank (waiting > busy > idle > unknown), then session name, then
 * window index. Same-session rows stay contiguous (shared priority and name),
 * so buildDisplay's grouping is unaffected. The cursor is pane-tracked, so it
 * follows its pane as the order shifts. A never-before-seen pane is the
 * `unknown` placeholder for one tick, not a guessed state. Pure.
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "buildRows"`
Expected: all `buildRows` tests PASS (including the four new ordering tests and the within-group test).

- [ ] **Step 6: Run the full suite**

Run: `bun test`
Expected: all tests PASS — no regressions in `buildDisplay`, `formatHeader`, idle-tracking, or the existing name/window sort tests.

- [ ] **Step 7: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): order sessions by most-urgent pane state

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Self-Review Notes

- **Spec coverage:** state ranking table (Task 1); session-level ranking with panes grouped (Task 2 comparator + contiguity); window order within group (Task 2 test 5); name tie-break (Task 2 test 4); unknown lowest (Task 2 test 3); always-on, no toggle (no mode flag added anywhere); `fresh` ranks as idle (no special case — `stateRank` only sees `state`, and `fresh` is a separate boolean, so a fresh-idle pane returns rank 1).
- **No `buildDisplay` change:** confirmed — it scans contiguous same-session runs; the new sort keeps same-session rows adjacent because they share both priority and name.
- **Cursor/scroll:** no code change; cursor is pane-id-tracked and the viewport follows the cursor (per spec).
