# cc-status idle-duration timer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show an elapsed timer on each `idle` row in `cc-status` (`○ idle 6m 41s`), counting up from when the session went idle, the way `busy` rows already show one.

**Architecture:** The busy timer is free (Claude prints it; `classifyState` greps it). The idle timer is cross-tick state the monitor must track itself: witnessed busy/waiting→idle transitions start at the tick we see them; panes already idle at launch seed from the newest transcript `.jsonl` mtime, but only when the cwd has exactly one live Claude (else newest-mtime can't disambiguate). All new disk/transcript logic goes in the pure-friendly library (`src/claude-tmux.ts`); the cross-tick clock lives in the monitor's impure `refresh()`; the transition rule is extracted as a pure, unit-tested function.

**Tech Stack:** TypeScript run by Bun, no build step. tmux for discovery. `node:fs/promises`, `node:os`, `node:path` for transcript resolution. `bun:test` for unit tests.

**Spec:** `docs/superpowers/specs/2026-06-12-cc-status-idle-timer-design.md`

---

## File Structure

- **`src/claude-tmux.ts`** (modify) — add three pure-friendly helpers: `formatElapsed` (pure), `transcriptDir` (pure encoding), `newestJsonlMtime(dir)` + `newestTranscriptMtime(cwd)` (the only disk reads). This is where all tmux/TUI/filesystem knowledge lives per project convention.
- **`bin/cc-status.ts`** (modify) — add `IDLE_TIMER_THRESHOLD_MS`, the pure `trackIdle` transition function, extend `stateText` to render the idle timer, add `idleSince`/`prevState` to `state`, and wire it all into `refresh()`. Update the inline help text.
- **`tests/claude-tmux.test.ts`** (modify) — unit tests for `formatElapsed`, `transcriptDir`, `newestJsonlMtime`, and `trackIdle` (the last with an injected `mtimeOf`, no real disk).

No new files: the project keeps the library in one file and each tool in one file; this feature is small and follows those existing seams.

---

## Task 1: `formatElapsed` — pure elapsed-time formatter

**Files:**
- Modify: `src/claude-tmux.ts` (add exported function)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts`. First extend the existing import from `../src/claude-tmux.ts` to include `formatElapsed`, then add:

```ts
test("formatElapsed buckets: seconds, minutes+seconds, hours+minutes", () => {
  expect(formatElapsed(0)).toBe("0s");
  expect(formatElapsed(14_000)).toBe("14s");
  expect(formatElapsed(59_000)).toBe("59s");
  expect(formatElapsed(60_000)).toBe("1m 0s");
  expect(formatElapsed(401_000)).toBe("6m 41s");
  expect(formatElapsed(3_599_000)).toBe("59m 59s");
  expect(formatElapsed(3_600_000)).toBe("1h 0m");
  expect(formatElapsed(7_380_000)).toBe("2h 3m"); // 2h3m — seconds dropped at hour scale
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "formatElapsed buckets"`
Expected: FAIL — `formatElapsed` is not exported / not a function.

- [ ] **Step 3: Write minimal implementation**

Add to `src/claude-tmux.ts` (near the other pure helpers, e.g. after `classifyState`):

```ts
/**
 * Human elapsed time from milliseconds: "14s", "6m 41s", "2h 3m". Seconds are
 * dropped once past an hour (idle time at that scale doesn't need them). Pure.
 */
export function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "formatElapsed buckets"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add formatElapsed pure helper for idle timer"
```

---

## Task 2: `transcriptDir` — pure cwd→project-dir encoding

**Files:**
- Modify: `src/claude-tmux.ts` (add import + exported function)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Extend the import from `../src/claude-tmux.ts` to include `transcriptDir`, then add:

```ts
import { homedir } from "node:os";
import { join } from "node:path";

test("transcriptDir encodes cwd: both / and . become -", () => {
  const base = join(homedir(), ".claude", "projects");
  expect(transcriptDir("/Users/son/workspace/cc-tools")).toBe(
    join(base, "-Users-son-workspace-cc-tools"),
  );
  expect(transcriptDir("/Users/son/.worktrees/bp/712")).toBe(
    join(base, "-Users-son--worktrees-bp-712"),
  );
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "transcriptDir encodes"`
Expected: FAIL — `transcriptDir` is not exported.

- [ ] **Step 3: Write minimal implementation**

Add imports at the top of `src/claude-tmux.ts`:

```ts
import { homedir } from "node:os";
import { join } from "node:path";
```

Add the function (near `formatElapsed`):

```ts
/**
 * The Claude Code transcript directory for a working directory. Claude encodes
 * the cwd into the project-dir name by replacing every "/" AND "." with "-"
 * (e.g. /Users/son/.worktrees/bp/712 → -Users-son--worktrees-bp-712). Pure.
 */
export function transcriptDir(cwd: string): string {
  return join(homedir(), ".claude", "projects", cwd.replace(/[/.]/g, "-"));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "transcriptDir encodes"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add transcriptDir cwd-to-project-dir encoder"
```

---

## Task 3: `newestJsonlMtime` / `newestTranscriptMtime` — newest transcript mtime

**Files:**
- Modify: `src/claude-tmux.ts` (add import + two exported functions)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Extend the import from `../src/claude-tmux.ts` to include `newestJsonlMtime`. Add node:fs imports and the test:

```ts
import { mkdtempSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

test("newestJsonlMtime returns newest .jsonl mtime, ignores non-jsonl, null when absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccstat-"));
  try {
    writeFileSync(join(dir, "old.jsonl"), "");
    writeFileSync(join(dir, "new.jsonl"), "");
    writeFileSync(join(dir, "newer.txt"), ""); // not a transcript — must be ignored
    utimesSync(join(dir, "old.jsonl"), new Date(1_000_000), new Date(1_000_000));
    utimesSync(join(dir, "new.jsonl"), new Date(2_000_000), new Date(2_000_000));
    utimesSync(join(dir, "newer.txt"), new Date(9_000_000), new Date(9_000_000));
    expect(await newestJsonlMtime(dir)).toBe(2_000_000); // mtimeMs of new.jsonl
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(await newestJsonlMtime(join(dir, "does-not-exist"))).toBe(null);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "newestJsonlMtime returns newest"`
Expected: FAIL — `newestJsonlMtime` is not exported.

- [ ] **Step 3: Write minimal implementation**

Add the import at the top of `src/claude-tmux.ts`:

```ts
import { readdir, stat } from "node:fs/promises";
```

Add both functions (after `transcriptDir`):

```ts
/**
 * Newest *.jsonl mtime (epoch ms) in a directory, or null if the directory is
 * absent/empty or holds no transcripts. The live session's transcript is the one
 * currently being written, so it has the newest mtime. The only disk read this
 * feature introduces. Split from cwd encoding so the scan is unit-testable.
 */
export async function newestJsonlMtime(dir: string): Promise<number | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null; // dir absent (fresh session, never written)
  }
  let newest: number | null = null;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const { mtimeMs } = await stat(join(dir, name));
      if (newest === null || mtimeMs > newest) newest = mtimeMs;
    } catch {
      // file vanished between readdir and stat — skip it
    }
  }
  return newest;
}

/** Newest transcript mtime for a working directory; see newestJsonlMtime. */
export async function newestTranscriptMtime(cwd: string): Promise<number | null> {
  return newestJsonlMtime(transcriptDir(cwd));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "newestJsonlMtime returns newest"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add newest-transcript-mtime resolution for idle seeding"
```

---

## Task 4: `trackIdle` + `stateText` idle timer (pure, in cc-status.ts)

**Files:**
- Modify: `bin/cc-status.ts` (add `IDLE_TIMER_THRESHOLD_MS`, `trackIdle`, extend `stateText`)
- Test: `tests/claude-tmux.test.ts`

This task adds the pure transition logic and the rendering, fully unit-tested with an injected `mtimeOf` (no disk, no tmux).

- [ ] **Step 1: Write the failing test**

Extend the import from `../bin/cc-status.ts` to include `trackIdle` (and `IDLE_TIMER_THRESHOLD_MS` is internal — not needed in tests). Then add a small row factory and the tests:

```ts
function row(paneId: string, state: Row["state"]): Row {
  return {
    session: "s", paneId, windowIndex: "0", state, timer: null,
    ver: "2.1.170", title: "", isSelf: false, label: "s",
  };
}

test("trackIdle: witnessed busy→idle seeds now; idle→busy clears", () => {
  const prevState = new Map<string, Row["state"]>([["%1", "busy"]]);
  const idleSince = new Map<string, number>();
  const paneCwd = new Map([["%1", "/a"]]);
  const mtimeOf = () => 999; // must NOT be used for a witnessed transition

  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, 5_000, mtimeOf);
  expect(idleSince.get("%1")).toBe(5_000); // witnessed → now, not mtime
  expect(prevState.get("%1")).toBe("idle");

  trackIdle([row("%1", "busy")], paneCwd, prevState, idleSince, 6_000, mtimeOf);
  expect(idleSince.has("%1")).toBe(false); // left idle → cleared
});

test("trackIdle: already-idle on a unique cwd seeds from mtime; shared cwd does not", () => {
  const prevState = new Map<string, Row["state"]>(); // never observed working
  const idleSince = new Map<string, number>();
  // %1 alone in /solo ; %2 and %3 share /shared
  const paneCwd = new Map([["%1", "/solo"], ["%2", "/shared"], ["%3", "/shared"]]);
  const mtimeOf = (cwd: string) => (cwd === "/solo" ? 1_234 : 5_678);

  trackIdle(
    [row("%1", "idle"), row("%2", "idle"), row("%3", "idle")],
    paneCwd, prevState, idleSince, 9_000, mtimeOf,
  );
  expect(idleSince.get("%1")).toBe(1_234); // unique cwd → mtime seed
  expect(idleSince.has("%2")).toBe(false); // shared cwd → no seed
  expect(idleSince.has("%3")).toBe(false);
});

test("trackIdle: unique-cwd already-idle with no transcript stays unseeded", () => {
  const prevState = new Map<string, Row["state"]>();
  const idleSince = new Map<string, number>();
  const paneCwd = new Map([["%1", "/solo"]]);
  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, 9_000, () => null);
  expect(idleSince.has("%1")).toBe(false);
});

test("trackIdle: a seeded idle pane keeps its start across ticks", () => {
  const prevState = new Map<string, Row["state"]>([["%1", "idle"]]);
  const idleSince = new Map<string, number>([["%1", 100]]);
  const paneCwd = new Map([["%1", "/a"]]);
  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, 50_000, () => 777);
  expect(idleSince.get("%1")).toBe(100); // unchanged
});

test("trackIdle: panes that vanished are forgotten", () => {
  const prevState = new Map<string, Row["state"]>([["%1", "idle"], ["%gone", "busy"]]);
  const idleSince = new Map<string, number>([["%1", 100], ["%gone", 200]]);
  const paneCwd = new Map([["%1", "/a"]]);
  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, 50_000, () => null);
  expect(prevState.has("%gone")).toBe(false);
  expect(idleSince.has("%gone")).toBe(false);
});

test("stateText renders idle timer like busy, hidden when null", () => {
  expect(stateText("idle", null)).toBe("○ idle");
  expect(stateText("idle", "6m 41s")).toBe("○ idle 6m 41s");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "trackIdle"`
Expected: FAIL — `trackIdle` is not exported.

- [ ] **Step 3: Write minimal implementation**

In `bin/cc-status.ts`, add the threshold constant near the other widths (after `VER_W`):

```ts
const IDLE_TIMER_THRESHOLD_MS = 10_000; // below this, an idle row shows no number
```

Extend `stateText`'s default case so idle renders its timer exactly like busy:

```ts
    default:
      return `○ idle${timer ? " " + timer : ""}`;
```

Add the pure tracker (near `buildRows`):

```ts
/**
 * Update the cross-tick idle clock in place. For each idle pane with no recorded
 * start: a witnessed transition (prev was busy/waiting) starts at `now`; an
 * already-idle pane (never seen working) seeds from `mtimeOf(cwd)` ONLY when its
 * cwd holds exactly one live Claude (else newest-mtime can't disambiguate, so we
 * wait for a witnessed transition). Leaving idle clears the entry; vanished panes
 * are forgotten. Pure given the injected `mtimeOf` resolver — no disk here.
 */
export function trackIdle(
  rows: Row[],
  paneCwd: Map<string, string>,
  prevState: Map<string, Row["state"]>,
  idleSince: Map<string, number>,
  now: number,
  mtimeOf: (cwd: string) => number | null,
): void {
  const cwdCount = new Map<string, number>();
  for (const cwd of paneCwd.values()) cwdCount.set(cwd, (cwdCount.get(cwd) ?? 0) + 1);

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
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "trackIdle"` then `bun test -t "stateText renders idle"`
Expected: PASS for both.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat: add trackIdle transition logic and idle-timer rendering"
```

---

## Task 5: Wire idle tracking into `refresh()` + help text

**Files:**
- Modify: `bin/cc-status.ts` (import helpers, extend `state`, wire `refresh()`, update help text)

This task is the impure glue (tmux + disk + `Date.now()`); it has no unit test — the logic it calls is already covered by Task 4, and the project never tests the live loop against real Claude. Verify by running the monitor.

- [ ] **Step 1: Import the new library helpers**

In `bin/cc-status.ts`, extend the existing import from `../src/claude-tmux.ts` to add `newestTranscriptMtime`:

```ts
import {
  CcError,
  capturePane,
  ccPaste,
  claudePanes,
  classifyState,
  livePreview,
  newestTranscriptMtime,
  type Pane,
  requireTmux,
  selfPane,
  tmux,
} from "../src/claude-tmux.ts";
```

- [ ] **Step 2: Add cross-tick maps to `state`**

In the `state` object (after `prevScreens: new Map<string, string>(),`):

```ts
  prevState: new Map<string, Row["state"]>(),
  idleSince: new Map<string, number>(),
```

- [ ] **Step 3: Wire tracking into `refresh()`**

In `refresh()`, replace the line `state.rows = buildRows(panes, state.prevScreens, cur, state.selfPane);` and the following `state.prevScreens = cur;` with:

```ts
  state.rows = buildRows(panes, state.prevScreens, cur, state.selfPane);
  state.prevScreens = cur;

  // Idle clock: seed already-idle/unique-cwd panes from their transcript mtime,
  // then format each idle row's elapsed once it passes the threshold.
  const now = Date.now();
  const paneCwd = new Map(panes.map((p) => [p.paneId, p.path]));
  const cwdCount = new Map<string, number>();
  for (const cwd of paneCwd.values()) cwdCount.set(cwd, (cwdCount.get(cwd) ?? 0) + 1);
  // Pre-resolve mtimes only for the panes trackIdle might seed from disk:
  // already-idle (prev not busy/waiting), unseeded, on a unique cwd.
  const mtimeCache = new Map<string, number | null>();
  await Promise.all(
    state.rows
      .filter((r) => {
        if (r.state !== "idle" || state.idleSince.has(r.paneId)) return false;
        const prev = state.prevState.get(r.paneId);
        if (prev === "busy" || prev === "waiting") return false;
        return (cwdCount.get(paneCwd.get(r.paneId) ?? "") ?? 0) === 1;
      })
      .map(async (r) => {
        const cwd = paneCwd.get(r.paneId) ?? "";
        if (!mtimeCache.has(cwd)) mtimeCache.set(cwd, await newestTranscriptMtime(cwd));
      }),
  );
  trackIdle(state.rows, paneCwd, state.prevState, state.idleSince, now, (cwd) =>
    mtimeCache.get(cwd) ?? null,
  );
  for (const r of state.rows) {
    if (r.state === "idle") {
      const since = state.idleSince.get(r.paneId);
      if (since !== undefined && now - since >= IDLE_TIMER_THRESHOLD_MS) {
        r.timer = formatElapsed(now - since);
      }
    }
  }
```

Note: `formatElapsed` must be imported too — add it to the `../src/claude-tmux.ts` import list alongside `newestTranscriptMtime`.

- [ ] **Step 4: Update the inline help text**

In the `HELP` string, change the states sentence so idle mentions its timer. Find:

```
a version (e.g. 2.1.170). States: "● busy <elapsed>", "◆ waiting" (blocked on a
prompt — needs you), "○ idle", and "· …" (just appeared, still classifying).
```

Replace `"○ idle"` with `"○ idle <elapsed>"`:

```
a version (e.g. 2.1.170). States: "● busy <elapsed>", "◆ waiting" (blocked on a
prompt — needs you), "○ idle <elapsed>", and "· …" (just appeared, still classifying).
```

- [ ] **Step 5: Run the full suite (nothing regressed)**

Run: `bun test`
Expected: PASS — all existing tests plus the new ones from Tasks 1–4.

- [ ] **Step 6: Manually verify in a live monitor**

Run: `bun bin/cc-status.ts`
Expected:
- An idle session that just finished shows plain `○ idle`, then `○ idle 11s`, `12s`, … once past 10s.
- A session that was already idle when you launched (and is the only Claude in its cwd) shows a non-zero elapsed on the first frame (seeded from its transcript).
- Two Claudes in one cwd that are already idle at launch show plain `○ idle` until one of them next finishes work.
- A busy session still shows `● busy <elapsed>`; sending/`g`/`m`/preview all behave as before.
Press `q` to quit.

- [ ] **Step 7: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat: cc-status shows an elapsed timer on idle rows"
```

---

## Self-Review

**Spec coverage:**
- Count-up-from-idle semantics → Task 4 `trackIdle` (witnessed = `now`).
- Seed already-idle from newest mtime → Tasks 2+3 (resolution) + Task 4 (unique-cwd branch) + Task 5 (pre-resolution).
- Shared-cwd gate → Task 4 (`cwdCount === 1`) + tests.
- 10s threshold, hide-then-precise → Task 4 constant + Task 5 timer application; `stateText` test covers null vs set.
- `14s` / `6m 41s` / `2h 3m` format → Task 1 `formatElapsed` + tests.
- Unresolvable seed stays plain `○ idle` → Task 4 "no transcript stays unseeded" test.
- Leaving idle clears; vanished panes forgotten → Task 4 tests.
- Disk isolated to one helper, witnessed transitions never touch disk → Task 5 pre-resolution filter excludes `busy`/`waiting` prev.
- Encoding (`/` and `.` → `-`) → Task 2 + test.

**Placeholder scan:** No TBD/TODO/"handle edge cases"/"similar to" — every step shows full code or exact commands.

**Type consistency:** `trackIdle(rows, paneCwd, prevState, idleSince, now, mtimeOf)` signature is identical in Task 4's implementation, Task 4's tests, and Task 5's call site. `newestTranscriptMtime(cwd)` / `newestJsonlMtime(dir)` / `transcriptDir(cwd)` / `formatElapsed(ms)` signatures match across definition, tests, and call sites. `state.idleSince` / `state.prevState` names match between Task 5 step 2 and step 3. `IDLE_TIMER_THRESHOLD_MS` defined in Task 4, used in Task 5.
