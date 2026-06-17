# cc-status Context-Compact via Handoff Sequence — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an offer-only, idle-gated keystroke to cc-status that resets a context-pressured Claude pane by driving its `/session-handoff` → `/clear` → `/resume-handoff` skills in sequence.

**Architecture:** A self-contained `src/compact-driver.ts` state machine (pure `decide()` core + an in-memory `Map` orchestrator with injected `paste`/`mtimeOf` deps) advances one step per refresh tick, gated on the pane being idle. cc-status arms a `c` key when `ctxPct > 30%`, confirms via a `display-popup` (mirroring spawn-session), and renders per-step status in the row. The flow is one declarative `COMPACT_FLOW` list so a skill rename is a one-line edit.

**Tech Stack:** TypeScript on Bun, tmux via the `tmux(args[])` wrapper, `bun:test`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-06-17-cc-status-compact-handoff-design.md`

---

## File Structure

- **`src/glyphs.ts`** (modify) — add a `compact` glyph group (arm + error marks).
- **`src/claude-tmux.ts`** (modify) — add `armCompact(pct)` predicate and `handoffPathFor()` (pure) + `handoffPath()` (impure, git-reading).
- **`src/compact-driver.ts`** (create) — `CompactStep`/`DoneSignal`/`CompactStepDef` types, `COMPACT_FLOW`, `decide()` pure core, and the `CompactDriver` class (begin/tick/renderStep/abort/active).
- **`bin/cc-status.ts`** (modify) — `Row` gets `compact`/`armed`; `formatCompactCell()` pure formatter wired into `formatRow`; `compactPopupArgs()` builder; `compactKey()`/`abortCompact()` handlers; `c`/`x` keymap; quit guard; `refresh()` drives `driver.tick`; HELP text.
- **`tests/claude-tmux.test.ts`** (modify) — `armCompact`, `handoffPathFor`.
- **`tests/compact-driver.test.ts`** (create) — `decide()` transitions + orchestration with injected deps.
- **`tests/cc-status.test.ts`** (modify) — `formatCompactCell`, `compactPopupArgs`.

---

## Task 1: `armCompact` predicate (library)

**Files:**
- Modify: `src/claude-tmux.ts` (after `ctxBand`, ~line 169)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts` (inside the existing top-level `describe` block region; place near the existing `ctxPct`/`ctxBand` tests). Add `armCompact` to the import list from `../src/claude-tmux.ts`.

```ts
describe("armCompact", () => {
  test("null usage is never armed", () => {
    expect(armCompact(null)).toBe(false);
  });
  test("exactly 30% is not armed (strict >)", () => {
    expect(armCompact(30)).toBe(false);
  });
  test("31% arms", () => {
    expect(armCompact(31)).toBe(true);
  });
  test("100% arms", () => {
    expect(armCompact(100)).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/claude-tmux.test.ts -t "armCompact"`
Expected: FAIL — `armCompact is not a function` / not exported.

- [ ] **Step 3: Write minimal implementation**

In `src/claude-tmux.ts`, immediately after the `ctxBand` function:

```ts
/**
 * Whether a pane's context usage is high enough to offer a compact reset. Operates
 * on the already-computed ctxPct (null = no usage seen yet → never armed). Strict
 * `> 30` so a pane sitting at exactly 30% stays unarmed. Pure.
 */
export function armCompact(pct: number | null): boolean {
  return (pct ?? 0) > 30;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/claude-tmux.test.ts -t "armCompact"`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): add armCompact context-pressure predicate"
```

---

## Task 2: `handoffPath` derivation (library)

Mirrors the `session-handoff` skill's canonical path: `~/.claude/docs/handoffs/<project>/context-<slug>.md`, where `project = basename(git toplevel)` and `slug = branch (/→-) | project`.

**Files:**
- Modify: `src/claude-tmux.ts` (add near the git helpers, after `gitState`, ~line 192; and add `basename` import)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add `handoffPathFor` to the import list. Add to `tests/claude-tmux.test.ts`:

```ts
describe("handoffPathFor", () => {
  const home = "/Users/x";
  test("branch slug replaces slashes", () => {
    expect(handoffPathFor(home, "cc-tools", "feat/compact-flow")).toBe(
      "/Users/x/.claude/docs/handoffs/cc-tools/context-feat-compact-flow.md",
    );
  });
  test("null branch (detached HEAD) falls back to project", () => {
    expect(handoffPathFor(home, "cc-tools", null)).toBe(
      "/Users/x/.claude/docs/handoffs/cc-tools/context-cc-tools.md",
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/claude-tmux.test.ts -t "handoffPathFor"`
Expected: FAIL — `handoffPathFor is not a function`.

- [ ] **Step 3: Write minimal implementation**

First ensure `basename` is imported. Find the existing `node:path` import in `src/claude-tmux.ts` (it already imports `join`) and add `basename`:

```ts
import { basename, join } from "node:path";
```

(If the existing import is `import { join } from "node:path";`, replace it with the line above. `homedir` is already imported from `node:os`.)

Then add, after `gitState`:

```ts
/**
 * Canonical handoff-file path for a project + branch, mirroring the session-handoff
 * skill's derivation: ~/.claude/docs/handoffs/<project>/context-<slug>.md, where the
 * slug is the branch with "/"→"-", or the project name on a detached HEAD. Pure.
 */
export function handoffPathFor(home: string, project: string, branch: string | null): string {
  const slug = branch ? branch.replace(/\//g, "-") : project;
  return join(home, ".claude", "docs", "handoffs", project, `context-${slug}.md`);
}

/**
 * Resolve the handoff-file path for a pane's working directory by reading its git
 * toplevel (→ project name) and current branch. Falls back to the path's basename
 * when not a git work tree. Impure (shells out to git); handoffPathFor is the pure core.
 */
export async function handoffPath(panePath: string): Promise<string> {
  const top = (await run(["git", "-C", panePath, "rev-parse", "--show-toplevel"])).stdout.trim();
  const project = basename(top || panePath);
  const branch = (await run(["git", "-C", panePath, "branch", "--show-current"])).stdout.trim() || null;
  return handoffPathFor(homedir(), project, branch);
}
```

Note: `run` is the existing internal spawn-wrapper used by `gitState` in this file. Confirm its name with `rg -n "function run\\(|const run =" src/claude-tmux.ts` and use it; if `gitState` calls it as `run([...])`, the code above is correct as written.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/claude-tmux.test.ts -t "handoffPathFor"`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): add handoffPath derivation for the compact flow"
```

---

## Task 3: Compact glyphs

**Files:**
- Modify: `src/glyphs.ts`

- [ ] **Step 1: Add the glyph group**

In `src/glyphs.ts`, add a `compact` group inside the `GLYPHS` object, after the `ci` group:

```ts
  // Context-compact (handoff → clear → resume) affordance. `arm` marks a row whose
  // context is past the offer threshold (color graded by ctxBand at render time);
  // `error` marks a stalled/paused sequence. In-flight steps reuse GLYPHS.spinner.
  compact: {
    arm: "\u{F00E2}", // nf-md-broom — "ready to compact" (verify against the cheat sheet)
    error: "\u{F0026}", // nf-md-alert — sequence paused/failed (verify against the cheat sheet)
  },
```

- [ ] **Step 2: Visually verify the codepoints render (not tofu)**

The two codepoints above are candidates. Render them in a Nerd Font terminal:

Run: `bun -e 'import {GLYPHS} from "./src/glyphs.ts"; console.log("arm:", GLYPHS.compact.arm, " error:", GLYPHS.compact.error)'`
Expected: two distinct icons, NOT a `□`/tofu box. If either is tofu, pick the nearest fitting icon from <https://www.nerdfonts.com/cheat-sheet> (search "broom", "alert", "package-down", "arrow-collapse") and update the `\u{…}` escape + the trailing comment. Because every renderer references `GLYPHS.compact`, this stays a one-line change.

- [ ] **Step 3: Commit**

```bash
git add src/glyphs.ts
git commit -m "feat(glyphs): add compact arm/error icons"
```

---

## Task 4: compact-driver types + `decide()` pure core

**Files:**
- Create: `src/compact-driver.ts`
- Create: `tests/compact-driver.test.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/compact-driver.test.ts`:

```ts
// Unit tests for src/compact-driver.ts. Pure decide() core + injected-dep orchestration.
import { describe, expect, test } from "bun:test";
import {
  decide,
  COMPACT_FLOW,
  STEP_DEADLINE_MS,
  SETTLE_MS,
  type DecideInput,
} from "../src/compact-driver.ts";

const base: DecideInput = {
  index: 0,
  sent: false,
  beganAt: 1_000,
  sentAt: 0,
  state: "idle",
  handoffMtime: null,
  now: 2_000,
};

describe("decide", () => {
  test("waiting at any step pauses (hand back to user)", () => {
    expect(decide({ ...base, state: "waiting" })).toEqual({ kind: "pause" });
  });

  test("unsent step waits while the pane is busy", () => {
    expect(decide({ ...base, sent: false, state: "busy" })).toEqual({ kind: "wait" });
  });

  test("unsent step sends its command once the pane is idle", () => {
    expect(decide({ ...base, sent: false, state: "idle" })).toEqual({
      kind: "send",
      command: "/session-handoff",
    });
  });

  test("fileFresh step waits until the handoff file is newer than beganAt", () => {
    // sent, idle, but file not yet written (mtime null) → wait
    expect(decide({ ...base, sent: true, sentAt: 1_500, state: "idle", handoffMtime: null }))
      .toEqual({ kind: "wait" });
    // file written after beganAt + idle → advance
    expect(decide({ ...base, sent: true, sentAt: 1_500, state: "idle", handoffMtime: 1_900 }))
      .toEqual({ kind: "advance" });
    // stale file (older than beganAt) → wait
    expect(decide({ ...base, sent: true, sentAt: 1_500, state: "idle", handoffMtime: 500 }))
      .toEqual({ kind: "wait" });
  });

  test("idle step advances only after the settle window", () => {
    const clearStep = { ...base, index: 1, sent: true };
    // idle but too soon after send → wait
    expect(decide({ ...clearStep, sentAt: 2_000 - SETTLE_MS + 1, now: 2_000 }))
      .toEqual({ kind: "wait" });
    // idle and settle elapsed → advance
    expect(decide({ ...clearStep, sentAt: 2_000 - SETTLE_MS, now: 2_000 }))
      .toEqual({ kind: "advance" });
    // still busy → wait
    expect(decide({ ...clearStep, sentAt: 0, state: "busy", now: 2_000 }))
      .toEqual({ kind: "wait" });
  });

  test("a sent step that overruns the deadline errors", () => {
    expect(decide({ ...base, sent: true, sentAt: 1_000, now: 1_000 + STEP_DEADLINE_MS + 1 }))
      .toEqual({ kind: "error" });
  });

  test("an unsent step never times out (waits for idle indefinitely)", () => {
    expect(decide({ ...base, sent: false, state: "busy", now: 9_999_999 }))
      .toEqual({ kind: "wait" });
  });

  test("COMPACT_FLOW is the three-step handoff sequence", () => {
    expect(COMPACT_FLOW.map((s) => s.name)).toEqual(["handoff", "clear", "resume"]);
    expect(COMPACT_FLOW.map((s) => s.command)).toEqual([
      "/session-handoff",
      "/clear",
      "/resume-handoff",
    ]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/compact-driver.test.ts`
Expected: FAIL — cannot resolve `../src/compact-driver.ts`.

- [ ] **Step 3: Write the implementation**

Create `src/compact-driver.ts`:

```ts
// compact-driver — drives a context-pressured Claude pane through the
// /session-handoff → /clear → /resume-handoff reset, one step per tick, gated on
// the pane being idle. The flow is one declarative list (COMPACT_FLOW) so a skill
// rename is a one-line edit. decide() is the pure transition core; CompactDriver
// (Task 5) is the in-memory orchestrator that performs the sends.

/** Render/status label for a pane's compact sequence. */
export type CompactStep = "handoff" | "clear" | "resume" | "paused" | "error";

/** How a step's completion is detected. */
export type DoneSignal = "fileFresh" | "idle";

export interface CompactStepDef {
  name: "handoff" | "clear" | "resume"; // drives the render label
  command: string; // exact slash text pasted into the pane
  done: DoneSignal; // completion detector for this step
}

// EDIT HERE if a skill is renamed — the only place command strings live.
export const COMPACT_FLOW: CompactStepDef[] = [
  { name: "handoff", command: "/session-handoff", done: "fileFresh" },
  { name: "clear", command: "/clear", done: "idle" },
  { name: "resume", command: "/resume-handoff", done: "idle" },
];

/** A sent step that does not complete within this window errors out. */
export const STEP_DEADLINE_MS = 120_000;
/** Idle-signal steps must hold idle this long after the send before completing. */
export const SETTLE_MS = 800;

export type PaneLifecycle = "busy" | "waiting" | "idle" | "unknown";

export interface DecideInput {
  index: number; // current step index into COMPACT_FLOW
  sent: boolean; // has the current step's command been pasted yet
  beganAt: number; // epoch ms the sequence started (baseline for fileFresh)
  sentAt: number; // epoch ms the current step's command was pasted (0 if unsent)
  state: PaneLifecycle; // the pane's reconciled lifecycle state this tick
  handoffMtime: number | null; // mtime of the handoff file (null = absent)
  now: number; // epoch ms
}

export type CompactAction =
  | { kind: "send"; command: string }
  | { kind: "advance" }
  | { kind: "wait" }
  | { kind: "pause" }
  | { kind: "error" };

/**
 * Pure transition for one in-flight pane this tick. A `waiting` pane always pauses
 * (a paste can't answer a blocking prompt). An unsent step waits for idle, then
 * sends — and never times out before sending, so a busy pane at confirm time is
 * tolerated. Once sent, the step completes on its done-signal (handoff-file freshness
 * or a settled idle) or errors past the deadline.
 */
export function decide(i: DecideInput): CompactAction {
  const step = COMPACT_FLOW[i.index];
  if (i.state === "waiting") return { kind: "pause" };
  if (!i.sent) {
    return i.state === "idle" ? { kind: "send", command: step.command } : { kind: "wait" };
  }
  if (i.now - i.sentAt > STEP_DEADLINE_MS) return { kind: "error" };
  const done =
    step.done === "fileFresh"
      ? i.handoffMtime != null && i.handoffMtime > i.beganAt && i.state === "idle"
      : i.state === "idle" && i.now - i.sentAt >= SETTLE_MS;
  return done ? { kind: "advance" } : { kind: "wait" };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/compact-driver.test.ts`
Expected: PASS (all `decide` tests).

- [ ] **Step 5: Commit**

```bash
git add src/compact-driver.ts tests/compact-driver.test.ts
git commit -m "feat(cc-status): add compact-driver flow + pure decide() core"
```

---

## Task 5: compact-driver orchestration (`CompactDriver`)

The in-memory `Map` that holds in-flight sequences, performs sends through an injected `paste`, and reads handoff-file mtimes through an injected `mtimeOf` — so tests never touch tmux or `/clear`.

**Files:**
- Modify: `src/compact-driver.ts`
- Modify: `tests/compact-driver.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `tests/compact-driver.test.ts` (add `CompactDriver`, `type PaneLifecycle` to the import):

```ts
describe("CompactDriver orchestration", () => {
  type Sent = { paneId: string; command: string };

  function harness(mtimes: Record<string, number | null> = {}) {
    const sends: Sent[] = [];
    const driver = new CompactDriver({
      paste: async (paneId, command) => void sends.push({ paneId, command }),
      mtimeOf: async (path) => mtimes[path] ?? null,
    });
    const rows = (state: PaneLifecycle) => [{ paneId: "%1", state }];
    return { sends, driver, rows };
  }

  test("drives handoff → clear → resume to completion", async () => {
    const h = harness({ "/hand.md": 0 }); // file starts stale/absent
    h.driver.begin("%1", "/hand.md", 1_000);

    // tick 1: pane idle → send /session-handoff
    await h.driver.tick(h.rows("idle"), 1_100, mt(h, { "/hand.md": null }));
    expect(h.sends.at(-1)).toEqual({ paneId: "%1", command: "/session-handoff" });
    expect(h.driver.renderStep("%1")).toBe("handoff");

    // tick 2: agent busy writing → no new send
    await h.driver.tick(h.rows("busy"), 2_000, mt(h, { "/hand.md": null }));
    expect(h.sends).toHaveLength(1);

    // tick 3: idle + fresh file (> beganAt) → send /clear
    await h.driver.tick(h.rows("idle"), 3_000, mt(h, { "/hand.md": 2_500 }));
    expect(h.sends.at(-1)).toEqual({ paneId: "%1", command: "/clear" });
    expect(h.driver.renderStep("%1")).toBe("clear");

    // tick 4: idle + settle elapsed → send /resume-handoff
    await h.driver.tick(h.rows("idle"), 3_000 + SETTLE_MS + 1, mt(h, { "/hand.md": 2_500 }));
    expect(h.sends.at(-1)).toEqual({ paneId: "%1", command: "/resume-handoff" });
    expect(h.driver.renderStep("%1")).toBe("resume");

    // tick 5: resume reconcile turn finishes (idle + settle) → sequence cleared
    const t5 = 3_000 + SETTLE_MS + 1;
    await h.driver.tick(h.rows("idle"), t5 + SETTLE_MS + 1, mt(h, { "/hand.md": 2_500 }));
    expect(h.driver.renderStep("%1")).toBeNull();
    expect(h.driver.active()).toBe(0);
  });

  test("a waiting pane mid-sequence pauses, no further sends", async () => {
    const h = harness();
    h.driver.begin("%1", "/hand.md", 1_000);
    await h.driver.tick(h.rows("idle"), 1_100, mt(h, { "/hand.md": null }));
    expect(h.sends).toHaveLength(1); // /session-handoff sent
    await h.driver.tick(h.rows("waiting"), 2_000, mt(h, { "/hand.md": null }));
    expect(h.driver.renderStep("%1")).toBe("paused");
    await h.driver.tick(h.rows("idle"), 3_000, mt(h, { "/hand.md": null }));
    expect(h.sends).toHaveLength(1); // paused is terminal — nothing more sent
  });

  test("a step overrunning the deadline errors", async () => {
    const h = harness();
    h.driver.begin("%1", "/hand.md", 1_000);
    await h.driver.tick(h.rows("idle"), 1_100, mt(h, { "/hand.md": null })); // send handoff
    await h.driver.tick(h.rows("idle"), 1_100 + STEP_DEADLINE_MS + 1, mt(h, { "/hand.md": null }));
    expect(h.driver.renderStep("%1")).toBe("error");
  });

  test("abort clears an in-flight sequence", async () => {
    const h = harness();
    h.driver.begin("%1", "/hand.md", 1_000);
    h.driver.abort("%1");
    expect(h.driver.renderStep("%1")).toBeNull();
    expect(h.driver.active()).toBe(0);
  });

  test("a vanished pane drops its sequence", async () => {
    const h = harness();
    h.driver.begin("%1", "/hand.md", 1_000);
    await h.driver.tick([], 1_100, mt(h, {})); // pane no longer in the row list
    expect(h.driver.active()).toBe(0);
  });
});

// helper: build a fresh deps object whose mtimeOf reflects the given map this tick
function mt(
  h: { driver: CompactDriver },
  mtimes: Record<string, number | null>,
): { paste: any; mtimeOf: any } {
  return {
    paste: (h.driver as any).deps.paste,
    mtimeOf: async (path: string) => mtimes[path] ?? null,
  };
}
```

Note: `tick` takes its deps each call here only to let each tick supply a different mtime map. If you prefer deps fixed at construction, adjust the implementation in Step 3 and drop the per-tick deps argument — keep the test and impl in sync.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/compact-driver.test.ts -t "orchestration"`
Expected: FAIL — `CompactDriver is not a constructor`.

- [ ] **Step 3: Write the implementation**

Append to `src/compact-driver.ts`:

```ts
export interface CompactDeps {
  paste: (paneId: string, command: string) => Promise<void>;
  mtimeOf: (path: string) => Promise<number | null>;
}

interface Entry {
  paneId: string;
  handoffPath: string;
  beganAt: number;
  index: number;
  sent: boolean;
  sentAt: number;
  status: "active" | "paused" | "error";
}

/** A minimal view of a row the driver needs — cc-status's Row is structurally compatible. */
export interface PaneStateView {
  paneId: string;
  state: PaneLifecycle;
}

/**
 * In-memory orchestrator for compact sequences. One Entry per in-flight pane,
 * advanced by tick() each refresh. State is transient (decision 5): if cc-status
 * restarts mid-sequence the pane is left at a safe resting point (see the spec's
 * recovery contract). Sends and mtime reads go through injected deps so the suite
 * never touches tmux or runs a real /clear.
 */
export class CompactDriver {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly deps: CompactDeps) {}

  /** Seed a sequence for a pane (called on confirm). No-op if one is already in flight. */
  begin(paneId: string, handoffPath: string, now: number): void {
    if (this.entries.has(paneId)) return;
    this.entries.set(paneId, {
      paneId,
      handoffPath,
      beganAt: now,
      index: 0,
      sent: false,
      sentAt: 0,
      status: "active",
    });
  }

  /** Drop a sequence (x key, or pane vanished). */
  abort(paneId: string): void {
    this.entries.delete(paneId);
  }

  /** Count of in-flight (active OR paused/error not yet acknowledged) sequences — for the quit guard. */
  active(): number {
    return this.entries.size;
  }

  /** Render label for a pane's sequence, or null when none. */
  renderStep(paneId: string): CompactStep | null {
    const e = this.entries.get(paneId);
    if (!e) return null;
    if (e.status === "paused") return "paused";
    if (e.status === "error") return "error";
    return COMPACT_FLOW[e.index].name;
  }

  /**
   * Advance every active sequence by one decision. `rows` carries each pane's
   * reconciled state; a missing pane drops its sequence. Reads the handoff mtime
   * only for the active fileFresh step. `deps` may be passed per-call (tests vary
   * the mtime map); defaults to the constructor deps.
   */
  async tick(rows: PaneStateView[], now: number, deps: CompactDeps = this.deps): Promise<void> {
    const byId = new Map(rows.map((r) => [r.paneId, r.state]));
    for (const e of [...this.entries.values()]) {
      if (e.status !== "active") continue; // paused/error are terminal until aborted
      const state = byId.get(e.paneId);
      if (state === undefined) {
        this.entries.delete(e.paneId); // pane closed
        continue;
      }
      const step = COMPACT_FLOW[e.index];
      const handoffMtime =
        step.done === "fileFresh" && e.sent ? await deps.mtimeOf(e.handoffPath) : null;
      const action = decide({
        index: e.index,
        sent: e.sent,
        beganAt: e.beganAt,
        sentAt: e.sentAt,
        state,
        handoffMtime,
        now,
      });
      switch (action.kind) {
        case "send":
          await deps.paste(e.paneId, action.command);
          e.sent = true;
          e.sentAt = now;
          break;
        case "advance":
          e.index += 1;
          if (e.index >= COMPACT_FLOW.length) {
            this.entries.delete(e.paneId); // sequence complete
          } else {
            e.sent = false;
            e.sentAt = 0;
          }
          break;
        case "pause":
          e.status = "paused";
          break;
        case "error":
          e.status = "error";
          break;
        case "wait":
          break;
      }
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/compact-driver.test.ts`
Expected: PASS (decide + orchestration).

- [ ] **Step 5: Commit**

```bash
git add src/compact-driver.ts tests/compact-driver.test.ts
git commit -m "feat(cc-status): add CompactDriver in-memory orchestrator"
```

---

## Task 6: Row fields + `formatCompactCell` + wire into `formatRow`

Render an in-flight step (spinner + label) or an armed/paused/error mark in the row, just after the context-usage slot.

**Files:**
- Modify: `bin/cc-status.ts` (`Row` interface ~line 44; new formatter near `formatCtxSlot` ~line 103; call site in `formatRow`)
- Modify: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Add `formatCompactCell` to the `../bin/cc-status.ts` import in `tests/cc-status.test.ts`, and add:

```ts
import type { CompactStep } from "../src/compact-driver.ts";

describe("formatCompactCell", () => {
  const spin = GLYPHS.spinner[0];
  test("no sequence and not armed → empty", () => {
    expect(formatCompactCell(null, false, spin)).toBe("");
  });
  test("armed (no sequence) → arm glyph", () => {
    expect(formatCompactCell(null, true, spin)).toContain(GLYPHS.compact.arm);
  });
  test("in-flight handoff → spinner + label", () => {
    const out = formatCompactCell("handoff", true, spin);
    expect(out).toContain(spin);
    expect(out).toContain("handoff");
  });
  test("clear and resume show their labels", () => {
    expect(formatCompactCell("clear", true, spin)).toContain("clear");
    expect(formatCompactCell("resume", true, spin)).toContain("resume");
  });
  test("paused and error show the error glyph", () => {
    expect(formatCompactCell("paused", true, spin)).toContain(GLYPHS.compact.error);
    expect(formatCompactCell("error", true, spin)).toContain(GLYPHS.compact.error);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/cc-status.test.ts -t "formatCompactCell"`
Expected: FAIL — `formatCompactCell is not a function`.

- [ ] **Step 3: Implement the formatter and the Row fields**

In `bin/cc-status.ts`, extend the `Row` interface (after `ctxBand`, line 62):

```ts
  compact?: CompactStep | null; // in-flight compact step, set in refresh() from the driver; null = none
  armed?: boolean; // context past the compact threshold, set in refresh() from armCompact
```

Add the import for the type at the top of the file (in the `src/compact-driver.ts` import added in Task 8 — for now add it alongside the existing imports):

```ts
import type { CompactStep } from "../src/compact-driver.ts";
```

Add the formatter just after `formatCtxSlot` (~line 106):

```ts
/**
 * Compact-sequence cell, rendered right after the context slot. An in-flight step
 * shows the spinner + step name; a paused/errored sequence shows the error glyph;
 * an armed-but-idle row shows the arm glyph (color is applied by the row painter via
 * the ctx band, so this stays a plain token). Empty when neither armed nor in flight.
 * Pure.
 */
export function formatCompactCell(
  step: CompactStep | null | undefined,
  armed: boolean,
  spinFrame: string,
): string {
  if (step === "paused" || step === "error") return ` ${GLYPHS.compact.error}`;
  if (step === "handoff" || step === "clear" || step === "resume") {
    return ` ${spinFrame} ${step}`;
  }
  return armed ? ` ${GLYPHS.compact.arm}` : "";
}
```

- [ ] **Step 4: Wire it into `formatRow`**

`formatRow` builds row-1; it already renders `formatCtxSlot(r.ctxPct)` (lines ~450 and ~504, the grouped and ungrouped branches). After each `formatCtxSlot(r.ctxPct)` usage, append the compact cell. The current spinner frame is `GLYPHS.spinner[spin % GLYPHS.spinner.length]`; `formatRow` already receives a spinner argument (used for the busy doing-line) — reuse it. Locate the two spots and change:

```ts
const ctxCell = CTX_GAP + formatCtxSlot(r.ctxPct) + CTX_GAP;
```

to also include the compact cell (use the same `spinner` value `formatRow` already has in scope — confirm the parameter name with `rg -n "function formatRow" bin/cc-status.ts`):

```ts
const ctxCell =
  CTX_GAP + formatCtxSlot(r.ctxPct) + formatCompactCell(r.compact, r.armed ?? false, spinner) + CTX_GAP;
```

and likewise update the ungrouped branch's `formatCtxSlot(r.ctxPct)` (line ~504) to append `+ formatCompactCell(r.compact, r.armed ?? false, spinner)`.

If `formatRow` does not currently take a spinner frame, pass `GLYPHS.spinner[0]` as a static fallback there and animate via the existing spin repaint — but first check: the busy doing-line is already animated, so the frame is in scope. Match what is there.

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "formatCompactCell"`
Expected: PASS (5 tests).
Run: `bun test tests/cc-status.test.ts -t "formatRow"`
Expected: PASS — existing row tests still green (compact cell is empty for rows without `compact`/`armed`).

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): render the compact arm/in-flight cell in the row"
```

---

## Task 7: `compactPopupArgs` confirm popup builder

A yes/no `display-popup` that shows the target + the three-step sequence and writes `y` to a temp file on confirm. Mirrors `spawnPopupArgs`.

**Files:**
- Modify: `bin/cc-status.ts` (near `spawnPopupArgs`, ~line 175)
- Modify: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

Add `compactPopupArgs` to the import; add:

```ts
describe("compactPopupArgs", () => {
  const args = compactPopupArgs("/tmp/cc-compact-x", "bp#704", "~/w/cc-tools");
  test("is a rounded display-popup titled for compaction", () => {
    expect(args[0]).toBe("display-popup");
    expect(args).toContain("rounded");
    expect(args.join(" ")).toContain("compact");
  });
  test("passes tmp/session/cwd positionally, never spliced into the script", () => {
    // the last three argv entries are the positional $1/$2/$3
    expect(args.slice(-3)).toEqual(["/tmp/cc-compact-x", "bp#704", "~/w/cc-tools"]);
  });
  test("mentions the three-step sequence so the user knows what fires", () => {
    const script = args.join(" ");
    expect(script).toContain("session-handoff");
    expect(script).toContain("clear");
    expect(script).toContain("resume");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/cc-status.test.ts -t "compactPopupArgs"`
Expected: FAIL — `compactPopupArgs is not a function`.

- [ ] **Step 3: Implement the builder**

In `bin/cc-status.ts`, after `spawnPopupArgs`:

```ts
/**
 * Build the `tmux display-popup` argv for the compact confirmation. Shows the
 * target session + fish-abbreviated cwd and the three-step sequence that will fire,
 * then reads ONE key: `y` writes "y" to `tmpPath` (confirm); anything else (Esc,
 * Ctrl-C, any other key) leaves the file absent (cancel). tmp/session/cwd are
 * positional args ($1/$2/$3), never spliced into the script, so they stay
 * shell-safe. Rounded blue border; `-E` closes the popup when the shell exits. Pure.
 */
export function compactPopupArgs(tmpPath: string, session: string, cwd: string): string[] {
  const header =
    'printf "\\n  \\033[1m%s\\033[0m  \\033[2m%s\\033[0m\\n' +
    '  \\033[2m/session-handoff → /clear → /resume-handoff\\033[0m\\n' +
    '  \\033[2my compact · ^C cancel\\033[0m\\n\\n  Compact? " "$2" "$3"; ';
  const read =
    'y=$(printf "y"); ' +
    'IFS= read -rsn1 c; ' +
    '[ "$c" = "$y" ] && printf "y" > "$1"';
  return [
    "display-popup", "-E", "-w", "60", "-h", "9", "-b", "rounded", "-S", "fg=colour39",
    "-T", " compact session ",
    "sh", "-c", header + read, "sh", tmpPath, session, cwd,
  ];
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/cc-status.test.ts -t "compactPopupArgs"`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): add compact confirm-popup builder"
```

---

## Task 8: Wire the driver into cc-status (keys, confirm, refresh)

**Files:**
- Modify: `bin/cc-status.ts` (imports, `state`, `onKey`, `refresh`, spin timer, new `compactKey`/`abortCompact`)

- [ ] **Step 1: Add imports and the driver instance**

At the top of `bin/cc-status.ts`, add to the `../src/claude-tmux.ts` import list: `armCompact`, `handoffPath`. Add a new import:

```ts
import { CompactDriver, type CompactStep } from "../src/compact-driver.ts";
```

(If Task 6 already added `import type { CompactStep }`, merge it into this line to avoid a duplicate import.)

After the `state` object (~line 962), add the driver, wired to the real send/stat:

```ts
import { stat } from "node:fs/promises";

const compactDriver = new CompactDriver({
  paste: (paneId, command) => ccPaste(paneId, command, true),
  mtimeOf: async (path) => {
    try {
      return (await stat(path)).mtimeMs;
    } catch {
      return null;
    }
  },
});
```

(Place the `node:fs/promises` import with the other top-of-file imports, not inline — shown inline here only for locality. If `stat` is already imported, reuse it.)

- [ ] **Step 2: Set `armed`/`compact` on each row in `refresh()`**

In `refresh()`, inside the per-row block that already sets `r.ctxPct`/`r.ctxBand` (the `state.rows.map` at ~line 1168-1169), append:

```ts
      r.armed = armCompact(r.ctxPct);
```

After the git/pr attach lines (~line 1216), and before the final `render()`, add the driver advance and per-row step:

```ts
  await compactDriver.tick(state.rows, now);
  for (const r of state.rows) r.compact = compactDriver.renderStep(r.paneId);
```

(`now` is already defined earlier in `refresh()` as `Date.now()`.)

- [ ] **Step 3: Add the `compactKey` and `abortCompact` handlers**

Near `spawn()` (~line 1293), add:

```ts
/**
 * Offer the compact reset for the cursor row. Refuses unless the row is armed
 * (context past the threshold). Opens a confirm popup (which BLOCKS until closed),
 * and on "y" hands the pane to compactDriver, which drives the rest hands-off.
 */
async function compactKey(): Promise<void> {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (!row) {
    state.flash = "no session selected";
    render();
    return;
  }
  if (!row.armed) {
    state.flash = "context below 30% — nothing to compact yet";
    render();
    return;
  }
  if (row.paneId === state.selfPane) {
    state.flash = "refusing to compact your own pane";
    render();
    return;
  }
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't compact";
    render();
    return;
  }
  const { paneId, session, path } = row; // pin now; a refresh can't retarget
  const tmp = join(tmpdir(), `cc-compact-${process.pid}-${Date.now()}`);
  await tmux(compactPopupArgs(tmp, session, fishPath(path, homedir())));
  let ok = "";
  try {
    ok = (await readFile(tmp, "utf8")).trim();
  } catch {
    ok = "";
  }
  await rm(tmp, { force: true }).catch(() => {});
  if (ok !== "y") {
    render(); // cancelled — repaint over the popup residue
    return;
  }
  const hp = await handoffPath(path);
  compactDriver.begin(paneId, hp, Date.now());
  state.flash = `compacting ${row.label} — handoff → clear → resume`;
  render();
}

/** Abort an in-flight compact sequence on the cursor row. */
function abortCompact(): void {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (row && compactDriver.renderStep(row.paneId)) {
    compactDriver.abort(row.paneId);
    state.flash = `compact aborted on ${row.label}`;
  }
  render();
}
```

Confirm `readFile`, `rm`, `tmpdir`, `join`, `homedir` are already imported (spawn uses them — they are). 

- [ ] **Step 4: Add the `c` and `x` keys to list mode**

In `onKey`, the `state.mode === "list"` switch (~line 1398), add two cases alongside `case "n":`:

```ts
      case "c":
        return void compactKey();
      case "x":
        return abortCompact();
```

- [ ] **Step 5: Keep the spin loop alive during a sequence**

In the spin timer (`main()`, ~line 1521-1526), the guard currently bails when no row is busy. Update it so an in-flight sequence keeps the animation (and thus the perceived progress) alive:

```ts
  spinTimer = setInterval(() => {
    if (state.mode === "compose" || state.mode === "confirm") return; // don't repaint over a prompt
    if (!state.rows.some((r) => r.state === "busy") && compactDriver.active() === 0) return;
    state.spin++;
    render();
  }, SPIN_MS);
```

- [ ] **Step 6: Run the suite + typecheck**

Run: `bun test`
Expected: PASS — full suite green.
Run: `bunx tsc --noEmit` (if the repo typechecks this way; otherwise `bun build bin/cc-status.ts --target=bun > /dev/null` to surface type/import errors)
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat(cc-status): wire compact driver to the c/x keys and refresh"
```

---

## Task 9: Quit guard + footer + HELP

Pressing `q` while a sequence is in flight must confirm first.

**Files:**
- Modify: `bin/cc-status.ts` (`state`, `onKey` quit + confirm branches, footer builder, HELP)

- [ ] **Step 1: Add a confirm-kind discriminator to state**

In the `state` object (~line 962), add:

```ts
  confirmKind: "send" as "send" | "quit", // what the confirm prompt is asking about
```

- [ ] **Step 2: Guard `q` and route the confirm**

In `onKey`, list mode, replace `case "q": return shutdown(0);` with:

```ts
      case "q":
        if (compactDriver.active() > 0) {
          state.confirmKind = "quit";
          state.mode = "confirm";
          render();
          return;
        }
        return shutdown(0);
```

Set `state.confirmKind = "send"` where the send-confirm is raised. In `attemptSend()` (~line 1375), before `state.mode = "confirm"`, add `state.confirmKind = "send";`.

Update the confirm-mode handler (~line 1441) to honor the kind:

```ts
  } else if (state.mode === "confirm") {
    if (name === "y") {
      if (state.confirmKind === "quit") return shutdown(0);
      return void send();
    }
    if (name === "n" || name === "escape") {
      state.mode = state.confirmKind === "quit" ? "list" : "compose";
      render();
    }
  }
```

- [ ] **Step 3: Footer for the quit confirm**

The real footer builder is in `footer()` (~line 1037); its confirm branch is:

```ts
  if (state.mode === "confirm") {
    const t = state.rows.find((r) => r.paneId === state.targetPane);
    const why = t?.state === "waiting" ? "waiting on a prompt" : "busy";
    return [`${t?.label ?? state.targetPane} is ${why} — send anyway? (y / n)`];
  }
```

Add the quit branch at the top, preserving the existing send wording verbatim:

```ts
  if (state.mode === "confirm") {
    if (state.confirmKind === "quit") {
      return [`compact in progress on ${compactDriver.active()} pane(s) — quit anyway? (y / n)`];
    }
    const t = state.rows.find((r) => r.paneId === state.targetPane);
    const why = t?.state === "waiting" ? "waiting on a prompt" : "busy";
    return [`${t?.label ?? state.targetPane} is ${why} — send anyway? (y / n)`];
  }
```

- [ ] **Step 4: HELP text + in-TUI footer hint**

Two places list keys. First, the `HELP` constant (the `--help` output, ~line 981-987), add after the `n` line:

```ts
  c            compact a context-heavy pane (handoff → clear → resume; armed > 30%)
  x            abort an in-flight compact on the selected pane
```

Second, the in-TUI footer hint — the `help` string at the end of `footer()` (~line 1045, the line beginning `${state.rows.length} sessions · …`). Add `· c compact · x abort` after `n spawn`:

```ts
  const help = `${state.rows.length} sessions · ${busy} ${GLYPHS.state.busy} busy · ${waiting} ${GLYPHS.state.waiting} waiting · / filter · ↑↓ move · ↵ go · m msg · n spawn · c compact · x abort · q quit`;
```

- [ ] **Step 5: Run the suite**

Run: `bun test`
Expected: PASS — full suite green (existing confirm/send tests unaffected; `confirmKind` defaults to "send").

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat(cc-status): guard quit while a compact sequence runs"
```

---

## Task 10: Self-review, full verification, manual smoke

**Files:** none (verification only)

- [ ] **Step 1: Full suite**

Run: `bun test`
Expected: PASS — every test, no skips beyond the suite's existing ones.

- [ ] **Step 2: Lint the glyph rule**

Confirm no glyph literal was hard-coded outside `src/glyphs.ts`:
Run: `rg -n "\\\\u\\{F" bin/cc-status.ts src/compact-driver.ts`
Expected: no matches in `bin/cc-status.ts`/`src/compact-driver.ts` (all icons come through `GLYPHS`).

- [ ] **Step 3: Manual smoke (offer path only — never test live /clear blindly)**

Per the test rule, do NOT drive a real sequence against a live agent you care about. To smoke the *offer* surface safely:
1. `bun bin/cc-status.ts` in a tmux session with at least one Claude pane past 30% context.
2. Confirm the arm glyph shows on that row and `c` opens the " compact session " popup.
3. Press Ctrl-C in the popup → it cancels, row unchanged, no sends.
4. (Optional, on a throwaway Claude pane you don't mind clearing) press `c`, confirm `y`, and watch the row walk `handoff → clear → resume`; verify the handoff file appears at the path `handoffPath` derives, then the pane clears and resume runs.
5. While a sequence runs, press `q` → confirm the quit guard prompt appears.

Document the smoke result in the PR/commit description.

- [ ] **Step 4: Final commit if any fixups were needed**

```bash
git add -A
git commit -m "test(cc-status): verify compact-handoff flow end to end"
```

---

## Self-Review Notes (filled during writing)

- **Spec coverage:** offer-only arm (Task 1/6/8) ✓; up-front confirm popup (Task 7/8) ✓; hands-off handoff→clear→resume (Task 4/5) ✓; arm at >30% (Task 1) ✓; glyph intensity by band — handled by the existing ctx-band coloring on the same row; the arm glyph is a plain token colored by the row painter ✓; idle-gated state machine robust to busy (Task 4 `decide` unsent→wait) ✓; `waiting` pauses (Task 4/5) ✓; per-step deadline → error (Task 4/5) ✓; declarative `COMPACT_FLOW` one-list config (Task 4) ✓; `handoffPath` derivation (Task 2) ✓; quit guard + recovery (Task 9; recovery is inherent — no persistence) ✓; abort `x` (Task 5/8) ✓; in-memory driver, no persistence (Task 5) ✓.
- **Type consistency:** `CompactStep` (incl. `paused`/`error`) used uniformly across driver, `formatCompactCell`, and `Row.compact`. `decide`/`DecideInput`/`CompactAction` match between Task 4 impl and Task 5 usage. `armCompact(pct)` takes the already-computed `ctxPct` everywhere.
- **Out of scope (spec):** no auto-fire, no `@cc_compact_step` persistence, no `?` help overlay (only the two HELP lines), `/compact` not used.
