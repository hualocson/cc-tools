# Witnessed-Only Fresh Idle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reserve the green "just finished" treatment for idle rows whose clock came from a witnessed busy/waiting→idle transition; rows seeded from transcript mtime render as normal idle.

**Architecture:** Track the clock source with a parallel `Set<string>` of pane ids (`idleWitnessed`), threaded through `trackIdle` in lockstep with `idleSince` (added on a witnessed transition, never on a mtime seed, pruned on leaving idle and on pane vanish). Gate `r.fresh = isFresh(since, now) && idleWitnessed.has(paneId)` in the refresh loop. `isFresh`, `stateText`, `formatRow` are untouched — they already key off `r.fresh`.

**Tech Stack:** TypeScript on Bun; `bun test` (bun:test). No build step, no new deps.

---

## File Structure

- **`bin/cc-status.ts`** — `trackIdle` (line 301) gains an `idleWitnessed: Set<string>` parameter and maintains it alongside `idleSince`. The `state` object (line 360-372) gains an `idleWitnessed` field. The `trackIdle` call site (line ~488) passes it. The fresh-flag assignment (line ~496) gates on it.
- **`tests/cc-status.test.ts`** — new direct unit tests for `trackIdle` (currently untested). Extends the line-5 import to include `trackIdle`.

Reference — current source:

```ts
// line 301-308 (trackIdle signature)
export function trackIdle(
  rows: Row[],
  paneCwd: Map<string, string>,
  prevState: Map<string, Row["state"]>,
  idleSince: Map<string, number>,
  now: number,
  mtimeOf: (cwd: string) => number | null,
): void {
```

```ts
// line 312-334 (trackIdle body)
  const live = new Set<string>();
  for (const r of rows) {
    live.add(r.paneId);
    if (r.state === "idle") {
      if (!idleSince.has(r.paneId)) {
        const prev = prevState.get(r.paneId);
        const cwd = paneCwd.get(r.paneId) ?? "";
        if (prev === "busy" || prev === "waiting") {
          idleSince.set(r.paneId, now); // witnessed transition — exact
        } else if ((cwdCount.get(cwd) ?? 0) === 1) {
          const m = mtimeOf(cwd); // already idle, unique cwd → seed from transcript
          if (m !== null) idleSince.set(r.paneId, m);
        }
        // shared-cwd already-idle: leave unseeded until a witnessed transition
      }
    } else {
      idleSince.delete(r.paneId);
    }
    prevState.set(r.paneId, r.state);
  }
  for (const id of [...prevState.keys()]) if (!live.has(id)) prevState.delete(id);
  for (const id of [...idleSince.keys()]) if (!live.has(id)) idleSince.delete(id);
```

```ts
// line 360-372 (state object)
const state = {
  rows: [] as Row[],
  cursorPane: "",
  mode: "list" as Mode,
  targetPane: "",
  buffer: "",
  flash: "",
  selfPane: "",
  prevScreens: new Map<string, string>(),
  prevState: new Map<string, Row["state"]>(),
  idleSince: new Map<string, number>(),
  intervalMs: 1000,
};
```

```ts
// line 488-490 (call site)
  trackIdle(state.rows, paneCwd, state.prevState, state.idleSince, now, (cwd) =>
    mtimeCache.get(cwd) ?? null,
  );
```

```ts
// line 491-498 (fresh assignment)
  for (const r of state.rows) {
    if (r.state === "idle") {
      const since = state.idleSince.get(r.paneId);
      if (since !== undefined) {
        r.timer = idleTimerText(since, now);
        r.fresh = isFresh(since, now); // green "just finished" window (own threshold, ≠ timer)
      }
    }
  }
```

---

## Task 1: `trackIdle` maintains an `idleWitnessed` set

**Files:**
- Modify: `bin/cc-status.ts:301-334`
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Extend the import block at the top of `tests/cc-status.test.ts` (line 5) to add `trackIdle`:

```ts
import {
  buildDisplay,
  buildRows,
  formatHeader,
  formatRow,
  renderFrame,
  trackIdle,
  truncateMiddle,
  stripBranchPrefix,
  fitSessionLabel,
  type Row,
} from "../bin/cc-status.ts";
```

Append these tests to `tests/cc-status.test.ts`. They call `trackIdle` directly (it is a pure function given the injected `mtimeOf`). `row()` is the existing factory at the top of the file.

```ts
test("trackIdle: a witnessed busy→idle transition is recorded as witnessed", () => {
  const rows = [row({ paneId: "%1", state: "idle" })];
  const prevState = new Map<string, Row["state"]>([["%1", "busy"]]);
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  trackIdle(rows, new Map([["%1", "/work"]]), prevState, idleSince, idleWitnessed, 1000, () => null);
  expect(idleSince.get("%1")).toBe(1000); // exact start
  expect(idleWitnessed.has("%1")).toBe(true);
});

test("trackIdle: a pane seeded from mtime is NOT marked witnessed", () => {
  const rows = [row({ paneId: "%1", state: "idle" })];
  const prevState = new Map<string, Row["state"]>(); // never seen working
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  // unique cwd "/work", recent mtime 900
  trackIdle(rows, new Map([["%1", "/work"]]), prevState, idleSince, idleWitnessed, 1000, (cwd) =>
    cwd === "/work" ? 900 : null,
  );
  expect(idleSince.get("%1")).toBe(900); // seeded from transcript
  expect(idleWitnessed.has("%1")).toBe(false); // never witnessed → not green
});

test("trackIdle: leaving idle prunes the pane from both maps", () => {
  const rows = [row({ paneId: "%1", state: "busy" })];
  const idleSince = new Map<string, number>([["%1", 900]]);
  const idleWitnessed = new Set<string>(["%1"]);
  trackIdle(rows, new Map([["%1", "/work"]]), new Map(), idleSince, idleWitnessed, 1000, () => null);
  expect(idleSince.has("%1")).toBe(false);
  expect(idleWitnessed.has("%1")).toBe(false);
});

test("trackIdle: a vanished pane is pruned from both maps", () => {
  const rows: Row[] = []; // pane %1 is gone
  const idleSince = new Map<string, number>([["%1", 900]]);
  const idleWitnessed = new Set<string>(["%1"]);
  trackIdle(rows, new Map(), new Map([["%1", "idle"]]), idleSince, idleWitnessed, 1000, () => null);
  expect(idleSince.has("%1")).toBe(false);
  expect(idleWitnessed.has("%1")).toBe(false);
});

test("trackIdle: a previously-seeded pane that goes busy then idle becomes witnessed", () => {
  const paneCwd = new Map([["%1", "/work"]]);
  const prevState = new Map<string, Row["state"]>([["%1", "idle"]]);
  const idleSince = new Map<string, number>([["%1", 900]]); // seeded earlier
  const idleWitnessed = new Set<string>(); // was never witnessed
  // Tick A: pane goes busy → idleSince cleared, prevState becomes busy
  trackIdle([row({ paneId: "%1", state: "busy" })], paneCwd, prevState, idleSince, idleWitnessed, 1000, () => null);
  expect(idleSince.has("%1")).toBe(false);
  // Tick B: pane idle again, prev was busy → witnessed
  trackIdle([row({ paneId: "%1", state: "idle" })], paneCwd, prevState, idleSince, idleWitnessed, 2000, () => null);
  expect(idleSince.get("%1")).toBe(2000);
  expect(idleWitnessed.has("%1")).toBe(true);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/cc-status.test.ts -t "trackIdle"`
Expected: FAIL — `trackIdle` is called with 7 args but currently takes 6; `idleWitnessed` is never populated, so the witnessed/prune assertions fail.

- [ ] **Step 3: Add the `idleWitnessed` parameter and maintain it**

In `bin/cc-status.ts`, change the `trackIdle` signature (line 301-308) to insert the new parameter right after `idleSince`:

```ts
export function trackIdle(
  rows: Row[],
  paneCwd: Map<string, string>,
  prevState: Map<string, Row["state"]>,
  idleSince: Map<string, number>,
  idleWitnessed: Set<string>,
  now: number,
  mtimeOf: (cwd: string) => number | null,
): void {
```

In the body (line 312-334), add the witnessed-set maintenance in lockstep with `idleSince`. Change the witnessed branch, the leave-idle branch, and the vanish-prune loop:

```ts
  const live = new Set<string>();
  for (const r of rows) {
    live.add(r.paneId);
    if (r.state === "idle") {
      if (!idleSince.has(r.paneId)) {
        const prev = prevState.get(r.paneId);
        const cwd = paneCwd.get(r.paneId) ?? "";
        if (prev === "busy" || prev === "waiting") {
          idleSince.set(r.paneId, now); // witnessed transition — exact
          idleWitnessed.add(r.paneId); // we saw it finish → earns the green "just finished"
        } else if ((cwdCount.get(cwd) ?? 0) === 1) {
          const m = mtimeOf(cwd); // already idle, unique cwd → seed from transcript
          if (m !== null) idleSince.set(r.paneId, m); // seeded, NOT witnessed
        }
        // shared-cwd already-idle: leave unseeded until a witnessed transition
      }
    } else {
      idleSince.delete(r.paneId);
      idleWitnessed.delete(r.paneId);
    }
    prevState.set(r.paneId, r.state);
  }
  for (const id of [...prevState.keys()]) if (!live.has(id)) prevState.delete(id);
  for (const id of [...idleSince.keys()]) if (!live.has(id)) idleSince.delete(id);
  for (const id of [...idleWitnessed]) if (!live.has(id)) idleWitnessed.delete(id);
```

Also update the doc comment above `trackIdle` (line 293-300) to mention the new set. Change the line:

```
 * a witnessed transition (prev was busy/waiting) starts at `now`; an
```

to:

```
 * a witnessed transition (prev was busy/waiting) starts at `now` and is recorded
 * in `idleWitnessed` (only these earn the green "just finished"); an
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "trackIdle"`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: track witnessed idle transitions in cc-status"
```

(Append the trailer `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>` to the commit message.)

---

## Task 2: Gate the green "just finished" on witnessed transitions

**Files:**
- Modify: `bin/cc-status.ts:360-372` (state), `:488-490` (call site), `:491-498` (fresh gate)

This task wires the new set into the interactive loop. That loop is the file's untested section (`// ───── interactive loop (untested) ─────`), so there is no new unit test here — the change is three mechanical edits, verified by the full suite staying green plus a manual smoke check.

- [ ] **Step 1: Add the `idleWitnessed` state field**

In `bin/cc-status.ts`, add the field to the `state` object (after `idleSince`, line 370):

```ts
  idleSince: new Map<string, number>(),
  idleWitnessed: new Set<string>(),
  intervalMs: 1000,
```

- [ ] **Step 2: Pass the set into the `trackIdle` call**

Change the call site (line 488-490) to pass `state.idleWitnessed` in its new position (after `state.idleSince`):

```ts
  trackIdle(state.rows, paneCwd, state.prevState, state.idleSince, state.idleWitnessed, now, (cwd) =>
    mtimeCache.get(cwd) ?? null,
  );
```

- [ ] **Step 3: Gate the fresh flag on membership**

Change the fresh assignment (line 496) from:

```ts
        r.fresh = isFresh(since, now); // green "just finished" window (own threshold, ≠ timer)
```

to:

```ts
        r.fresh = isFresh(since, now) && state.idleWitnessed.has(r.paneId); // green only for witnessed finishes
```

- [ ] **Step 4: Run the full suite to verify no regressions**

Run: `bun test`
Expected: PASS — all tests green, including the Task 1 `trackIdle` tests and the existing `formatRow` fresh-glyph/color tests (those pass `Row.fresh` directly, so they are unaffected).

- [ ] **Step 5: Smoke-check the live render (optional, manual)**

If tmux Claude sessions are running locally:
Run: `bun bin/cc-status.ts` (press `q` to quit)
Expected: a session you just watched finish (busy→idle) shows the green `\u{F04B2} idle` treatment; a session that was already idle when the monitor started shows a plain `○ idle <elapsed>` even if recently active.

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat: show green just-finished only for witnessed idle in cc-status"
```

(Append the trailer `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>` to the commit message.)

---

## Self-Review notes

- **Spec coverage:** parallel `idleWitnessed` set (T1 state + signature), add on witnessed (T1 Step 3), never on seed (T1 Step 3 + test), prune on leave-idle (T1) and on vanish (T1), re-classification via re-entry (T1 test), gate `r.fresh` (T2 Step 3), `isFresh`/`stateText`/`formatRow` untouched (no task changes them), no new tunables (none added). All spec components map to a task.
- **Placeholder scan:** none — every code/step shows actual content.
- **Type consistency:** `idleWitnessed: Set<string>` used identically in the signature (T1), the body (T1), the state field (T2), the call site (T2), and the gate (T2). Parameter order — `idleWitnessed` immediately after `idleSince` — is consistent between the signature and the call site.
