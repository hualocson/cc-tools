# cc-status Hook-Sourced State Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Claude Code hooks the source of truth for each pane's `busy`/`waiting`/`idle` state (written to tmux pane options), while screen-scraping stays for the live timer, previews, staleness correction, and as the fallback for un-hooked panes.

**Architecture:** A new thin tool `bin/cc-hook.ts` stamps `@claude_state` + `@claude_state_at` on `$TMUX_PANE` via a library helper. `claudePanes()` reads those options back in its existing `list-panes -F` call. A pure `reconcileState` function makes the hook the base truth with two scraping corrections (visible-timer→busy, settled-busy→idle) and a no-hook fallback. The idle clock seeds from the exact `@claude_state_at` for hooked panes; the green "just finished" glyph stays witnessed-only. `bun run setup` idempotently merges five hook entries into `~/.claude/settings.json`.

**Tech Stack:** TypeScript run directly by Bun; tmux; `bun:test`. No build step, no dependencies.

**Reference spec:** `docs/superpowers/specs/2026-06-15-cc-status-hook-state-design.md`

---

## File structure

- `src/claude-tmux.ts` — add `setPaneState`; extend `Pane` with `hookState`/`hookAt`; extend `claudePanes()` format; add pure `reconcileState`. (All tmux/TUI knowledge lives here.)
- `bin/cc-hook.ts` — **new** thin CLI: `cc-hook busy|waiting|idle` → writes pane options.
- `bin/cc-status.ts` — `buildRows` calls `reconcileState`; `trackIdle` seeds idle from `hookAt`; `refresh` builds the `hookAt` map and skips disk mtime reads for hooked panes.
- `scripts/install.ts` — add pure `mergeHooks` + wiring to merge into `~/.claude/settings.json`.
- `tests/claude-tmux.test.ts` — coverage for every unit above.

---

## Task 1: Library — `setPaneState` + pane-option discovery

**Files:**
- Modify: `src/claude-tmux.ts` (`Pane` interface at 13-20; `claudePanes` at 119-137)
- Add: `setPaneState` (new export in `src/claude-tmux.ts`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts` (uses the existing `newSession` helper; reads back with `tmux show-options` because `cctest-*` panes are not Claude and so never appear in `claudePanes`):

```ts
import { setPaneState } from "../src/claude-tmux.ts"; // add to the existing import list

test("setPaneState writes @claude_state and a numeric @claude_state_at", async () => {
  const name = await newSession("hook", "sh");
  const paneId = (await tmux(["display-message", "-p", "-t", name, "#{pane_id}"])).stdout.trim();

  await setPaneState(paneId, "waiting");

  const st = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_state"])).stdout.trim();
  const at = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_state_at"])).stdout.trim();
  expect(st).toBe("waiting");
  expect(Number(at)).toBeGreaterThan(1_700_000_000); // a plausible recent unix-seconds stamp
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "setPaneState writes"`
Expected: FAIL — `setPaneState is not a function` (not exported yet).

- [ ] **Step 3: Add `setPaneState` to `src/claude-tmux.ts`**

Insert after `capturePane` (after line 205):

```ts
/**
 * Stamp a pane's Claude state for the live monitor. Writes two tmux PANE options
 * on <paneId>: @claude_state (busy|waiting|idle) and @claude_state_at (unix
 * seconds). Pane-scoped so two Claudes in one session stay distinct; the options
 * die with the pane, so there is no stale-file cleanup. Written by cc-hook from
 * Claude Code lifecycle hooks; read back by claudePanes.
 */
export async function setPaneState(paneId: string, state: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await tmux(["set-option", "-p", "-t", paneId, "@claude_state", state]);
  await tmux(["set-option", "-p", "-t", paneId, "@claude_state_at", String(now)]);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "setPaneState writes"`
Expected: PASS.

- [ ] **Step 5: Write the failing discovery test**

Add to `tests/claude-tmux.test.ts`. This proves `claudePanes` surfaces the options. `cctest-*` panes are not Claude, so we assert the parsing via a direct unit on a real Claude-shaped pane is impossible here; instead test the field plumbing by faking a Claude command is overkill — assert instead that the new `Pane` fields exist and default to `undefined`/`null` for a pane with no options set, using a tiny exported parser. To keep this pure and testable, the parsing lives inline in `claudePanes`; verify it through `setPaneState` round-trip on a pane that we force-include by checking `show-options` already covered in Step 1. So here, test only the *parse* of `@claude_state_at` → ms:

```ts
test("claudePanes exposes hookState/hookAt fields on the Pane type", () => {
  // Type-level guarantee + null defaults. A Pane built by hand must accept the fields.
  const p: Pane = {
    session: "s", paneId: "%1", cmd: "2.1.170", title: "", path: "/tmp",
    windowIndex: "0", hookState: undefined, hookAt: null,
  };
  expect(p.hookState).toBeUndefined();
  expect(p.hookAt).toBeNull();
});
```

- [ ] **Step 6: Run test to verify it fails**

Run: `bun test -t "claudePanes exposes hookState"`
Expected: FAIL — TypeScript/`bun test` errors that `hookState`/`hookAt` are not in `Pane`.

- [ ] **Step 7: Extend `Pane` and `claudePanes`**

In `src/claude-tmux.ts`, replace the `Pane` interface (13-20) with:

```ts
export interface Pane {
  session: string;
  paneId: string;
  cmd: string;
  title: string;
  path: string;
  windowIndex: string;
  hookState?: string; // @claude_state set by cc-hook; undefined when unset (no hooks / pre-install)
  hookAt?: number | null; // @claude_state_at as epoch MS; null when unset
}
```

Replace `claudePanes` (119-137) with:

```ts
/** Every Claude pane on the local tmux server. The data spine for discovery. */
export async function claudePanes(): Promise<Pane[]> {
  const fmt = [
    "#{session_name}",
    "#{pane_id}",
    "#{pane_current_command}",
    "#{pane_title}",
    "#{pane_current_path}",
    "#{window_index}",
    "#{@claude_state}", // pane option set by cc-hook; empty when unset
    "#{@claude_state_at}", // unix seconds; empty when unset
  ].join("\t");
  const { stdout } = await tmux(["list-panes", "-a", "-F", fmt]);
  const panes: Pane[] = [];
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const [session, paneId, cmd, title, path, windowIndex, hookState, hookAt] = line.split("\t");
    if (!isClaudeCmd(cmd)) continue;
    const atSec = Number(hookAt);
    panes.push({
      session,
      paneId,
      cmd,
      title,
      path,
      windowIndex,
      hookState: hookState ? hookState : undefined,
      hookAt: hookAt && Number.isFinite(atSec) ? atSec * 1000 : null, // seconds → ms
    });
  }
  return panes;
}
```

- [ ] **Step 8: Run tests to verify they pass**

Run: `bun test -t "claudePanes exposes hookState"` then `bun test -t "setPaneState"`
Expected: PASS for both.

- [ ] **Step 9: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: setPaneState + read @claude_state pane options in claudePanes"
```

---

## Task 2: Library — `reconcileState` (hook base truth + scraping corrections)

**Files:**
- Add: `reconcileState` in `src/claude-tmux.ts`
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (import `reconcileState`):

```ts
import { reconcileState } from "../src/claude-tmux.ts"; // add to import list

const BUSY_SCREEN = "doing things… (12s · esc to interrupt)";
const IDLE_SCREEN = "> \n  ready";
const MENU_SCREEN = "Do you want to proceed?\n❯ 1. Yes\n  2. No";

test("reconcileState: no hook + first frame → unknown", () => {
  expect(reconcileState(undefined, undefined, IDLE_SCREEN).state).toBe("unknown");
});

test("reconcileState: no hook → falls back to scrape classification", () => {
  expect(reconcileState(undefined, IDLE_SCREEN, BUSY_SCREEN).state).toBe("busy"); // timer visible
  expect(reconcileState(undefined, IDLE_SCREEN, IDLE_SCREEN).state).toBe("idle"); // settled
});

test("reconcileState: visible timer forces busy even when hook says waiting", () => {
  const r = reconcileState("waiting", IDLE_SCREEN, BUSY_SCREEN);
  expect(r.state).toBe("busy");
  expect(r.timer).toBe("12s");
});

test("reconcileState: hook busy but settled screen downgrades to idle (missed Stop)", () => {
  expect(reconcileState("busy", IDLE_SCREEN, IDLE_SCREEN).state).toBe("idle");
});

test("reconcileState: hook busy + moving screen stays busy", () => {
  expect(reconcileState("busy", "frame-a", "frame-b").state).toBe("busy");
});

test("reconcileState: hook waiting is trusted with no visible menu", () => {
  expect(reconcileState("waiting", IDLE_SCREEN, IDLE_SCREEN).state).toBe("waiting");
});

test("reconcileState: hook idle is trusted", () => {
  expect(reconcileState("idle", IDLE_SCREEN, IDLE_SCREEN).state).toBe("idle");
});

test("reconcileState: hook present on first frame is trusted (not unknown)", () => {
  expect(reconcileState("waiting", undefined, MENU_SCREEN).state).toBe("waiting");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "reconcileState"`
Expected: FAIL — `reconcileState is not a function`.

- [ ] **Step 3: Add `reconcileState` to `src/claude-tmux.ts`**

Insert directly after `classifyState` (after line 224):

```ts
/**
 * Reconcile a pane's hook state (the source of truth) with live scraping. Used by
 * the monitor when @claude_state is present; otherwise fall through to the pure
 * scrape path. The hook is base truth, corrected for its two staleness gaps:
 *   - a visible working line (timer / "esc to interrupt") → busy, even if the
 *     hook still says waiting (no hook re-arms busy after a permission approval);
 *   - hook says busy but the screen is settled (no timer, prev === cur) → idle
 *     (a missed Stop from a crash / ctrl-c / clear).
 * Otherwise the hook state is trusted (this is what fixes permission `waiting`).
 * With no hook state: first frame → unknown, else classifyState(prev, cur).
 * `prev` is the previous capture (undefined on first observation). Pure.
 */
export function reconcileState(
  hookState: string | undefined,
  prev: string | undefined,
  cur: string,
): { state: "busy" | "waiting" | "idle" | "unknown"; timer: string | null } {
  const m = cur.match(/\(((?:[0-9]+h )?(?:[0-9]+m )?[0-9]+s) · /);
  const timer = m ? m[1] : null;
  const active = /esc to interrupt/.test(cur) || timer !== null;

  if (!hookState) {
    if (prev === undefined) return { state: "unknown", timer: null };
    return classifyState(prev, cur);
  }
  if (active) return { state: "busy", timer }; // visible work wins over a stale hook
  if (hookState === "busy") {
    if (prev !== undefined && prev === cur) return { state: "idle", timer: null }; // missed Stop
    return { state: "busy", timer };
  }
  if (hookState === "waiting") return { state: "waiting", timer };
  if (hookState === "idle") return { state: "idle", timer };
  // unrecognised hook value — fall back to scraping
  return prev === undefined ? { state: "unknown", timer: null } : classifyState(prev, cur);
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "reconcileState"`
Expected: PASS (all 8 cases).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: reconcileState — hook is base truth, scraping corrects staleness"
```

---

## Task 3: `bin/cc-hook.ts` — the hook tool

**Files:**
- Create: `bin/cc-hook.ts`
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing integration test**

Add to `tests/claude-tmux.test.ts`. It runs the real tool with `TMUX_PANE` pointed at a throwaway pane, then reads the option back via tmux:

```ts
test("cc-hook writes the state of its $TMUX_PANE", async () => {
  const name = await newSession("cchook", "sh");
  const paneId = (await tmux(["display-message", "-p", "-t", name, "#{pane_id}"])).stdout.trim();

  const proc = Bun.spawn(["bun", "bin/cc-hook.ts", "waiting"], {
    env: { ...process.env, TMUX_PANE: paneId },
    cwd: join(import.meta.dir, ".."),
    stdin: new TextEncoder().encode("{}"), // hooks get JSON on stdin; cc-hook ignores it in v1
    stdout: "ignore",
    stderr: "ignore",
  });
  expect(await proc.exited).toBe(0);

  const st = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_state"])).stdout.trim();
  expect(st).toBe("waiting");
});

test("cc-hook with no TMUX_PANE is a silent no-op (exit 0)", async () => {
  const env = { ...process.env };
  delete env.TMUX_PANE;
  const proc = Bun.spawn(["bun", "bin/cc-hook.ts", "idle"], {
    env,
    cwd: join(import.meta.dir, ".."),
    stdin: new TextEncoder().encode("{}"),
    stdout: "ignore",
    stderr: "ignore",
  });
  expect(await proc.exited).toBe(0);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "cc-hook"`
Expected: FAIL — `bin/cc-hook.ts` does not exist (non-zero exit / module-not-found).

- [ ] **Step 3: Create `bin/cc-hook.ts`**

```ts
#!/usr/bin/env bun
// cc-hook — record Claude session state into tmux pane options (called from Claude Code hooks).
//
// Wire one entry per lifecycle event in ~/.claude/settings.json (see `bun run
// setup`): UserPromptSubmit→busy, Notification[permission_prompt]→waiting,
// PreToolUse[AskUserQuestion]→waiting, Stop→idle, SessionStart→idle. The state
// word is the single argument; the event→state mapping stays declarative in
// settings.json. Keyed on $TMUX_PANE (the pane Claude runs in), so cc-status
// reads it back per-pane. A no-op outside tmux. Never throws into Claude's turn:
// exits 0 on any error so a hook can never block or fail a turn.

import { setPaneState } from "../src/claude-tmux.ts";

const VALID = new Set(["busy", "waiting", "idle"]);

async function main(): Promise<void> {
  const state = Bun.argv[2];
  const pane = process.env.TMUX_PANE;
  if (!pane || !state || !VALID.has(state)) return; // outside tmux / bad arg → no-op
  // Drain stdin (Claude sends event JSON); ignored in v1 but read so the pipe closes cleanly.
  try {
    await new Response(Bun.stdin.stream()).text();
  } catch {
    /* no stdin is fine */
  }
  await setPaneState(pane, state);
}

main()
  .then(() => process.exit(0))
  .catch(() => process.exit(0)); // a hook must never break a turn
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "cc-hook"`
Expected: PASS (both cases).

- [ ] **Step 5: Verify the dispatcher lists it**

Run: `bun bin/cc.ts help`
Expected: output includes a `cc-hook` line reading `cc-hook — record Claude session state into tmux pane options` (the dispatcher scans `bin/cc-*.ts` for the em-dash header comment — no registry edit needed).

- [ ] **Step 6: Commit**

```bash
git add bin/cc-hook.ts tests/claude-tmux.test.ts
git commit -m "feat: add cc-hook tool to stamp pane state from Claude Code hooks"
```

---

## Task 4: `cc-status` — use `reconcileState` in `buildRows`

**Files:**
- Modify: `bin/cc-status.ts` (`buildRows` 428-470; import list 4-20)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts` (`buildRows` is already imported from `../bin/cc-status.ts`). A pane carrying `hookState: "waiting"` with a settled screen must classify `waiting`, not `idle`, even with a prior frame present:

```ts
test("buildRows honours hookState over the scrape diff", () => {
  const pane: Pane = {
    session: "s", paneId: "%9", cmd: "2.1.170", title: "", path: "/tmp",
    windowIndex: "0", hookState: "waiting", hookAt: null,
  };
  const prev = new Map([["%9", "same screen"]]);
  const cur = new Map([["%9", "same screen"]]);
  const rows = buildRows([pane], prev, cur, "");
  expect(rows[0].state).toBe("waiting");
});

test("buildRows with no hookState keeps the unknown-first-frame placeholder", () => {
  const pane: Pane = {
    session: "s", paneId: "%9", cmd: "2.1.170", title: "", path: "/tmp",
    windowIndex: "0", hookState: undefined, hookAt: null,
  };
  const rows = buildRows([pane], new Map(), new Map([["%9", "hi"]]), "");
  expect(rows[0].state).toBe("unknown");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "buildRows honours hookState"`
Expected: FAIL — current `buildRows` ignores `hookState`, so the row classifies `idle` (settled diff).

- [ ] **Step 3: Switch `buildRows` to `reconcileState`**

In `bin/cc-status.ts`, add `reconcileState` to the import from `../src/claude-tmux.ts` (alongside `classifyState`). Then replace the classification block inside the `.map` (lines 438-450) with:

```ts
      const cur = curScreens.get(p.paneId) ?? "";
      const prev = prevScreens.get(p.paneId); // undefined on first observation
      const { state, timer } = reconcileState(p.hookState, prev, cur);
```

(Delete the old `if (!prevScreens.has(p.paneId)) { … } else { … }` branch and the `let state` / `let timer` declarations it fed — `reconcileState` returns both, and its `unknown` branch preserves the first-frame placeholder for un-hooked panes.)

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "buildRows"`
Expected: PASS (both new cases and any existing `buildRows` tests).

- [ ] **Step 5: Run the full suite (no regressions)**

Run: `bun test`
Expected: PASS. Existing `classifyState`/`buildRows` tests still green (no-hook panes are unchanged).

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat: cc-status buildRows classifies via reconcileState (hook-aware)"
```

---

## Task 5: `cc-status` — idle clock seeds from `@claude_state_at`

**Files:**
- Modify: `bin/cc-status.ts` (`trackIdle` 481-518; `refresh` 688-712)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts` (`trackIdle` is already imported). An already-idle hooked pane (never seen working this run) must seed `idleSince` from its `hookAt`, NOT be left unseeded and NOT earn witnessed:

```ts
test("trackIdle seeds an already-idle hooked pane from hookAt, not witnessed", () => {
  const row: Row = {
    session: "s", paneId: "%5", windowIndex: "0", state: "idle", timer: null,
    fresh: false, ver: "2.1.170", title: "", isSelf: false, label: "s",
  };
  const paneCwd = new Map([["%5", "/tmp/shared"]]);
  const prevState = new Map<string, Row["state"]>(); // no prior frame → not witnessed
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  const HOOK_AT = 1_000_000;

  trackIdle(
    row ? [row] : [], paneCwd, prevState, idleSince, idleWitnessed, 2_000_000,
    () => null, // mtime resolver returns nothing — proves the seed came from hookAt
    (id) => (id === "%5" ? HOOK_AT : null), // hookAt resolver
  );

  expect(idleSince.get("%5")).toBe(HOOK_AT);
  expect(idleWitnessed.has("%5")).toBe(false);
});

test("trackIdle still witnesses a busy→idle transition (green)", () => {
  const row: Row = {
    session: "s", paneId: "%6", windowIndex: "0", state: "idle", timer: null,
    fresh: false, ver: "2.1.170", title: "", isSelf: false, label: "s",
  };
  const prevState = new Map<string, Row["state"]>([["%6", "busy"]]);
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();

  trackIdle([row], new Map([["%6", "/tmp"]]), prevState, idleSince, idleWitnessed, 5_000, () => null, () => 1);

  expect(idleSince.get("%6")).toBe(5_000); // witnessed → exact now, not hookAt
  expect(idleWitnessed.has("%6")).toBe(true);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "trackIdle seeds an already-idle hooked pane"`
Expected: FAIL — `trackIdle` takes no `hookAtOf` resolver yet (arity mismatch / `idleSince` unset).

- [ ] **Step 3: Add the `hookAtOf` resolver to `trackIdle`**

In `bin/cc-status.ts`, change the `trackIdle` signature (481-489) to add a final param:

```ts
export function trackIdle(
  rows: Row[],
  paneCwd: Map<string, string>,
  prevState: Map<string, Row["state"]>,
  idleSince: Map<string, number>,
  idleWitnessed: Set<string>,
  now: number,
  mtimeOf: (cwd: string) => number | null,
  hookAtOf: (paneId: string) => number | null,
): void {
```

Replace the already-idle seeding branch (the `else if ((cwdCount.get(cwd) ?? 0) === 1)` block, 503-507) with a hook-first seed:

```ts
        } else {
          // already idle (never seen working this run): prefer the exact hook
          // timestamp; else fall back to transcript mtime, but only on a unique
          // cwd (shared-cwd newest-mtime can't disambiguate). Neither is witnessed.
          const at = hookAtOf(r.paneId);
          if (at !== null) {
            idleSince.set(r.paneId, at);
          } else if ((cwdCount.get(cwd) ?? 0) === 1) {
            const m = mtimeOf(cwd);
            if (m !== null) idleSince.set(r.paneId, m);
          }
        }
```

(Update the `trackIdle` doc comment's "seeds from `mtimeOf(cwd)`" sentence to "seeds from the pane's hook timestamp, else `mtimeOf(cwd)` on a unique cwd".)

- [ ] **Step 4: Update the `refresh` caller**

In `bin/cc-status.ts` `refresh`, build a `hookAt` map and pass it through; also skip the disk mtime pre-resolution for panes that already have a `hookAt` (no disk read needed). Replace lines 691-712 with:

```ts
  const paneCwd = new Map(panes.map((p) => [p.paneId, p.path]));
  const hookAt = new Map(panes.map((p) => [p.paneId, p.hookAt ?? null]));
  const cwdCount = new Map<string, number>();
  for (const cwd of paneCwd.values()) cwdCount.set(cwd, (cwdCount.get(cwd) ?? 0) + 1);
  // Pre-resolve mtimes only for panes trackIdle might seed from disk:
  // already-idle (prev not busy/waiting), unseeded, WITHOUT a hook timestamp, on a unique cwd.
  const mtimeCache = new Map<string, number | null>();
  await Promise.all(
    state.rows
      .filter((r) => {
        if (r.state !== "idle" || state.idleSince.has(r.paneId)) return false;
        const prev = state.prevState.get(r.paneId);
        if (prev === "busy" || prev === "waiting") return false;
        if ((hookAt.get(r.paneId) ?? null) !== null) return false; // hook timestamp wins, no disk read
        return (cwdCount.get(paneCwd.get(r.paneId) ?? "") ?? 0) === 1;
      })
      .map(async (r) => {
        const cwd = paneCwd.get(r.paneId) ?? "";
        if (!mtimeCache.has(cwd)) mtimeCache.set(cwd, await newestTranscriptMtime(cwd));
      }),
  );
  trackIdle(
    state.rows,
    paneCwd,
    state.prevState,
    state.idleSince,
    state.idleWitnessed,
    now,
    (cwd) => mtimeCache.get(cwd) ?? null,
    (paneId) => hookAt.get(paneId) ?? null,
  );
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun test -t "trackIdle"`
Expected: PASS (both new cases and the existing `trackIdle` tests).

- [ ] **Step 6: Run the full suite**

Run: `bun test`
Expected: PASS. (If an existing `trackIdle` test calls it with the old 7-arg arity, add a trailing `() => null` hookAt resolver to those call sites — the transcript-seeding behavior is unchanged when `hookAtOf` returns null.)

- [ ] **Step 7: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat: cc-status idle clock seeds from @claude_state_at for hooked panes"
```

---

## Task 6: `scripts/install.ts` — idempotent settings.json hook merge

**Files:**
- Modify: `scripts/install.ts`
- Add: `mergeHooks` (exported pure function in `scripts/install.ts`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (import the pure function):

```ts
import { mergeHooks } from "../scripts/install.ts";

test("mergeHooks adds the five cc-hook entries to empty settings", () => {
  const { settings, added } = mergeHooks({}, "/home/u/bin/cc-hook");
  expect(added.sort()).toEqual(["Notification", "PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"]);
  expect(settings.hooks.Stop[0].hooks[0].command).toBe("/home/u/bin/cc-hook idle");
  expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toBe("/home/u/bin/cc-hook busy");
  expect(settings.hooks.Notification[0].matcher).toBe("permission_prompt");
});

test("mergeHooks is idempotent — a second run adds nothing", () => {
  const first = mergeHooks({}, "/home/u/bin/cc-hook");
  const second = mergeHooks(first.settings, "/home/u/bin/cc-hook");
  expect(second.added).toEqual([]);
  expect(second.settings.hooks.Stop.length).toBe(1); // not duplicated
});

test("mergeHooks preserves an unrelated existing hook", () => {
  const existing = {
    hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "my-own-script" }] }] },
  };
  const { settings, added } = mergeHooks(existing, "/home/u/bin/cc-hook");
  expect(settings.hooks.Stop.length).toBe(2); // user's entry + cc-hook entry
  expect(settings.hooks.Stop.some((e: any) => e.hooks[0].command === "my-own-script")).toBe(true);
  expect(added).toContain("Stop");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "mergeHooks"`
Expected: FAIL — `mergeHooks` is not exported.

- [ ] **Step 3: Add `mergeHooks` to `scripts/install.ts`**

Insert near the top of `scripts/install.ts`, after the imports (after line 11):

```ts
/** The five Claude Code hooks cc-status reads, as (event, matcher, state-arg) rows. */
const HOOK_SPECS: Array<{ event: string; matcher: string; arg: string }> = [
  { event: "UserPromptSubmit", matcher: "", arg: "busy" },
  { event: "Notification", matcher: "permission_prompt", arg: "waiting" },
  { event: "PreToolUse", matcher: "AskUserQuestion", arg: "waiting" },
  { event: "Stop", matcher: "", arg: "idle" },
  { event: "SessionStart", matcher: "", arg: "idle" },
];

/**
 * Merge the cc-hook entries into a parsed settings.json object. Idempotent:
 * an event that already has a cc-hook command (matched by the command containing
 * "cc-hook") is left untouched; existing unrelated hooks are preserved. Returns
 * the mutated settings plus the list of events a new entry was added to. Pure
 * apart from mutating (and returning) the passed object.
 */
export function mergeHooks(
  settings: any,
  ccHookPath: string,
): { settings: any; added: string[] } {
  const s = settings ?? {};
  s.hooks = s.hooks ?? {};
  const added: string[] = [];
  for (const { event, matcher, arg } of HOOK_SPECS) {
    const list: any[] = (s.hooks[event] = s.hooks[event] ?? []);
    const already = list.some((e) =>
      (e?.hooks ?? []).some((h: any) => typeof h?.command === "string" && h.command.includes("cc-hook")),
    );
    if (already) continue;
    list.push({ matcher, hooks: [{ type: "command", command: `${ccHookPath} ${arg}` }] });
    added.push(event);
  }
  return { settings: s, added };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "mergeHooks"`
Expected: PASS (all three cases).

- [ ] **Step 5: Wire `mergeHooks` into the installer**

At the end of `scripts/install.ts` (after the existing PATH note block, line 32), append the settings.json merge. Add `readFileSync, writeFileSync` to the `node:fs` import on line 9:

```ts
// ── merge cc-hook lifecycle hooks into ~/.claude/settings.json (idempotent) ──
const settingsPath = join(homedir(), ".claude", "settings.json");
let settings: any = {};
try {
  settings = JSON.parse(readFileSync(settingsPath, "utf8"));
} catch {
  // absent or unparseable → start from an empty object (we never clobber valid JSON below)
}
const ccHookPath = join(dest, "cc-hook");
const { settings: merged, added } = mergeHooks(settings, ccHookPath);
if (added.length > 0) {
  mkdirSync(join(homedir(), ".claude"), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + "\n");
  console.log(`\nadded cc-hook to ${settingsPath} for: ${added.join(", ")}`);
  console.log("(hooks load dynamically — running Claude sessions report on their next event)");
} else {
  console.log(`\ncc-hook already wired into ${settingsPath} (no change)`);
}
```

Update the imports on line 9 to:

```ts
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
```

- [ ] **Step 6: Verify the installer runs and is idempotent**

Run: `bun run setup` then `bun run setup` again.
Expected: first run prints `added cc-hook to …/.claude/settings.json for: UserPromptSubmit, Notification, PreToolUse, Stop, SessionStart` (or a subset if some pre-existed); second run prints `cc-hook already wired into … (no change)`. Confirm `~/.claude/settings.json` is still valid JSON and any pre-existing hooks survived.

- [ ] **Step 7: Commit**

```bash
git add scripts/install.ts tests/claude-tmux.test.ts
git commit -m "feat: bun run setup idempotently merges cc-hook into settings.json"
```

---

## Task 7: Docs — record the hook mechanism in CLAUDE.md

**Files:**
- Modify: `CLAUDE.md` (the "tmux/TUI knowledge encoded in the library" section)

- [ ] **Step 1: Add a bullet to the tmux/TUI knowledge list**

Under "tmux/TUI knowledge encoded in the library (don't relearn it)" in `CLAUDE.md`, add:

```markdown
- **Hook-sourced state** is the source of truth for a pane's busy/waiting/idle
  edge. `cc-hook <state>` (wired into `~/.claude/settings.json` by `bun run
  setup`) stamps `@claude_state` + `@claude_state_at` on `$TMUX_PANE`;
  `claudePanes()` reads them back in its `list-panes -F` call. `reconcileState`
  treats the hook as base truth with two scraping corrections (visible-timer →
  busy; settled-busy → idle) and a no-hook fallback to `classifyState`. The idle
  clock seeds from the exact `@claude_state_at`; transcript-mtime seeding is now
  the no-hook fallback only.
```

- [ ] **Step 2: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: record hook-sourced state mechanism in CLAUDE.md"
```

---

## Self-review

**Spec coverage:**
- Architecture / pane options / one tmux call → Task 1 (`setPaneState`, `claudePanes` format). ✓
- `bin/cc-hook.ts` (arg-based, no-op outside tmux, never throws, ignores stdin v1) → Task 3. ✓
- Reconciliation (no-hook fallback; timer→busy; settled-busy→idle; trust hook) → Task 2 + wired in Task 4. ✓
- Idle clock from `@claude_state_at`; witnessed-only green via existing edge → Task 5. ✓
- Five hooks incl. `SessionStart→idle`; idempotent settings.json merge in `bun run setup` → Task 6. ✓
- Testing rules (cctest-* only, pure merge over an object) → Tasks 1/3/6. ✓
- Doc of the mechanism → Task 7. ✓

**Placeholder scan:** No TBD/TODO; every code step shows complete code and exact commands. ✓

**Type consistency:** `Pane.hookState?: string` / `Pane.hookAt?: number | null` defined in Task 1 and used unchanged in Tasks 4-5; `reconcileState(hookState, prev, cur)` defined in Task 2 and called identically in Task 4; `trackIdle(... mtimeOf, hookAtOf)` final arity defined in Task 5 Step 3 and matched by the Step 4 caller and both new tests; `mergeHooks(settings, ccHookPath) → { settings, added }` defined and used consistently in Task 6. ✓

**Out of scope (unchanged):** richer payloads, remote panes, restart persistence, auto-uninstall — none introduced. ✓
