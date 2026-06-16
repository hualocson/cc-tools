# cc-status Monitor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `cc-status`, a live `top`-style monitor + control center for Claude Code tmux sessions (idle/busy column, refresh in place, jump to or message a selected session).

**Architecture:** Two new pure primitives go in the shared library (`capturePane`, `classifyState`). The tool `bin/cc-status.ts` keeps its testable logic (`formatRow`, `renderFrame`, `buildRows`) as exported pure functions and runs the interactive loop only under `import.meta.main`, so `bun test` can import and exercise the pure functions without launching a TUI. The render loop follows the researched reference pattern: alternate screen, hidden cursor, per-frame cursor-home + clear-to-EOL overwrite (no full clear), the whole frame built as one string wrapped in synchronized-output (mode 2026) and written once, with idempotent terminal restore on every exit path.

**Tech Stack:** Bun + TypeScript (no build step, no deps), tmux, Node `tty`/`readline` for raw-mode keypress input, ANSI escape sequences.

**Reference:** Spec at `docs/superpowers/specs/2026-06-11-cc-status-monitor-design.md`.

---

## File structure

- **Modify** `src/claude-tmux.ts` — add `capturePane(target)` and the pure `classifyState(prev, cur)`. `paneIsIdle` stays untouched (still used by `cc-msg`).
- **Create** `bin/cc-status.ts` — the tool: `Row` type, pure `formatRow`/`renderFrame`/`buildRows`, then the loop/IO layer guarded by `import.meta.main`.
- **Modify** `tests/claude-tmux.test.ts` — tests for `capturePane`, `classifyState`.
- **Create** `tests/cc-status.test.ts` — tests for `formatRow`, `renderFrame`, `buildRows`.
- **Modify** `README.md` — document the new tool.

Conventions to honor (from `CLAUDE.md`): `#!/usr/bin/env bun` header; first header comment line `// cc-status — <description>` (so `cc help` lists it); `PROG`/`die` per tool; `CcError` is the user-error channel; all tmux interaction through the library.

---

## Task 1: Library — `capturePane`

**Files:**
- Modify: `src/claude-tmux.ts`
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts`. Update the import line at the top to include `capturePane`:

```ts
import { capturePane, ccPaste, classifyState, isClaudeCmd, paneIsIdle, resolveTarget, tmux } from "../src/claude-tmux.ts";
```

(`classifyState` is added in Task 2; importing it now is harmless — its tests come next.)

Add this test:

```ts
test("capturePane returns the pane's visible text", async () => {
  const name = await newSession("cap", "cat");
  await tmux(["send-keys", "-t", name, "MARKER123"]);
  await Bun.sleep(200);
  const screen = await capturePane(name);
  expect(screen).toContain("MARKER123");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test -t "capturePane"`
Expected: FAIL — `capturePane is not a function` (or an import/type error), because it isn't exported yet.

- [ ] **Step 3: Add the implementation**

In `src/claude-tmux.ts`, add this above `paneIsIdle` (it is the inner capture that `paneIsIdle` already does inline, lifted so the monitor can capture once per frame):

```ts
/** The visible text of a target pane (single capture-pane -p, no diff sleep). */
export async function capturePane(target: string): Promise<string> {
  return (await tmux(["capture-pane", "-p", "-t", target])).stdout;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test -t "capturePane"`
Expected: PASS (1 pass).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add capturePane library primitive"
```

---

## Task 2: Library — `classifyState`

**Files:**
- Modify: `src/claude-tmux.ts`
- Test: `tests/claude-tmux.test.ts`

This is the monitor's per-frame idle/busy classifier: busy if the capture shows a working-line keyword (`esc to interrupt` or a `(<elapsed> · ` timer) **or** the capture differs from the previous frame (frame-to-frame movement replaces `paneIsIdle`'s 0.6s diff sleep). Pure, so it is fully unit-testable.

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts` (`classifyState` is already imported from Task 1):

```ts
test("classifyState: working-line keyword is busy", () => {
  expect(classifyState("x", "y\nesc to interrupt\n").busy).toBe(true);
});

test("classifyState: parses the elapsed timer", () => {
  expect(classifyState("a", "(53s · esc").timer).toBe("53s");
  expect(classifyState("a", "(6m 41s · esc").timer).toBe("6m 41s");
  expect(classifyState("a", "(1h 2m 3s · esc").timer).toBe("1h 2m 3s");
});

test("classifyState: a timer means busy", () => {
  expect(classifyState("(53s · esc", "(53s · esc").busy).toBe(true);
});

test("classifyState: identical quiet frames are idle", () => {
  const r = classifyState("> prompt", "> prompt");
  expect(r.busy).toBe(false);
  expect(r.timer).toBe(null);
});

test("classifyState: a changed frame is busy", () => {
  expect(classifyState("frame a", "frame b").busy).toBe(true);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "classifyState"`
Expected: FAIL — `classifyState is not a function`.

- [ ] **Step 3: Add the implementation**

In `src/claude-tmux.ts`, add directly below `capturePane`:

```ts
/**
 * Per-frame idle/busy classification for the live monitor. Busy when the
 * current capture shows a working line (the "esc to interrupt" hint or a
 * "(<elapsed> · " timer) or differs from the previous frame — successive frames
 * are the movement diff, so this needs no 0.6s sleep. `timer` is the parsed
 * elapsed string (e.g. "53s", "6m 41s") when present, else null.
 */
export function classifyState(prev: string, cur: string): { busy: boolean; timer: string | null } {
  const m = cur.match(/\(((?:[0-9]+h )?(?:[0-9]+m )?[0-9]+s) · /);
  const timer = m ? m[1] : null;
  const busy = /esc to interrupt/.test(cur) || timer !== null || prev !== cur;
  return { busy, timer };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test -t "classifyState"`
Expected: PASS (5 pass).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add classifyState per-frame idle/busy classifier"
```

---

## Task 3: Tool scaffold + `formatRow`

**Files:**
- Create: `bin/cc-status.ts`
- Create: `tests/cc-status.test.ts`

Create the tool file with its header, imports, the `Row` type, the column-fit helpers, and the first pure function `formatRow`. Nothing executes on import yet — the loop comes in Task 6 under an `import.meta.main` guard, so the test file can import these functions safely.

- [ ] **Step 1: Write the failing test**

Create `tests/cc-status.test.ts`:

```ts
// Unit tests for the pure helpers in bin/cc-status.ts. Run: bun test
// These never touch tmux or real Claude sessions — they exercise string logic.

import { expect, test } from "bun:test";
import { buildRows, formatRow, renderFrame, type Row } from "../bin/cc-status.ts";

const row = (over: Partial<Row> = {}): Row => ({
  session: "bp#710",
  paneId: "%1",
  busy: false,
  timer: null,
  ver: "2.1.170",
  title: "review",
  isSelf: false,
  ...over,
});

test("formatRow: selected row is marked, idle shows the idle glyph", () => {
  const line = formatRow(row(), true, 80);
  expect(line.startsWith("▸ ")).toBe(true);
  expect(line).toContain("○ idle");
  expect(line).toContain("bp#710");
});

test("formatRow: a busy row shows the timer", () => {
  const line = formatRow(row({ busy: true, timer: "53s" }), false, 80);
  expect(line.startsWith("  ")).toBe(true);
  expect(line).toContain("● busy 53s");
});

test("formatRow: the calling session is tagged (you)", () => {
  expect(formatRow(row({ isSelf: true }), false, 80)).toContain("(you)");
});

test("formatRow: a row never exceeds the column width", () => {
  const line = formatRow(row({ title: "x".repeat(200) }), false, 40);
  expect([...line].length).toBeLessThanOrEqual(40);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test cc-status`
Expected: FAIL — cannot resolve `../bin/cc-status.ts` / `formatRow` not exported (file does not exist yet).

- [ ] **Step 3: Create the file with the scaffold and `formatRow`**

Create `bin/cc-status.ts`:

```ts
#!/usr/bin/env bun
// cc-status — live monitor + control center for Claude tmux sessions.

import {
  CcError,
  capturePane,
  ccPaste,
  claudePanes,
  classifyState,
  type Pane,
  requireTmux,
  selfSession,
  tmux,
} from "../src/claude-tmux.ts";

const PROG = "cc-status";
const die = (msg: string): never => {
  console.error(`${PROG}: ${msg}`);
  process.exit(1);
};

export interface Row {
  session: string;
  paneId: string;
  busy: boolean;
  timer: string | null;
  ver: string;
  title: string;
  isSelf: boolean;
}

const SESS_W = 30;
const STATE_W = 11;
const VER_W = 8;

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

/** Render one table row, truncated to the terminal width. Pure. */
export function formatRow(r: Row, selected: boolean, cols: number): string {
  const marker = selected ? "▸ " : "  ";
  const state = r.busy ? `● busy${r.timer ? " " + r.timer : ""}` : "○ idle";
  const you = r.isSelf ? " (you)" : "";
  const line = `${marker}${fit(r.session, SESS_W)} ${fit(state, STATE_W)} ${fit(r.ver, VER_W)} ${r.title}${you}`;
  return truncate(line, cols);
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test cc-status`
Expected: PASS for the four `formatRow` tests (the `buildRows`/`renderFrame` imports resolve because the file exists; their tests are added in later tasks).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: scaffold cc-status with formatRow"
```

---

## Task 4: `renderFrame`

**Files:**
- Modify: `bin/cc-status.ts`
- Test: `tests/cc-status.test.ts`

Assembles the full frame string: synchronized-output wrap, cursor-home, header, rows (or an empty-state line), a blank line, footer lines, and a clear-to-end-of-screen. Each line is overwritten in place with clear-to-EOL (`\x1b[K`) — no per-frame screen clear.

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts`:

```ts
test("renderFrame: wraps the frame in synchronized output and homes the cursor", () => {
  const frame = renderFrame([row()], "bp#710", 80, ["footer"]);
  expect(frame.startsWith("\x1b[?2026h")).toBe(true);
  expect(frame).toContain("\x1b[H");
  expect(frame.endsWith("\x1b[?2026l")).toBe(true);
  expect(frame).toContain("\x1b[K"); // per-line clear-to-EOL
  expect(frame).toContain("footer");
});

test("renderFrame: marks the selected row and includes the others", () => {
  const rows = [row({ session: "alpha" }), row({ session: "bp#710" })];
  const frame = renderFrame(rows, "bp#710", 80, []);
  expect(frame).toContain("▸ bp#710");
  expect(frame).toContain("  alpha");
});

test("renderFrame: empty session list shows a placeholder", () => {
  const frame = renderFrame([], "", 80, ["0 sessions"]);
  expect(frame).toContain("no Claude sessions running");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test cc-status`
Expected: FAIL — `renderFrame is not a function` / not exported.

- [ ] **Step 3: Add the implementation**

In `bin/cc-status.ts`, add below `formatRow`:

```ts
const HEADER = `  ${"SESSION".padEnd(SESS_W)} ${"STATE".padEnd(STATE_W)} ${"VER".padEnd(VER_W)} TITLE`;

/**
 * Build the whole frame as one string. Synchronized-output (mode 2026) brackets
 * an atomic swap; cursor-home + per-line clear-to-EOL overwrite in place (no
 * full clear → no flicker); a trailing clear-to-end-of-screen drops stale rows
 * when the table shrinks. `footer` is the dynamic status/help/composer lines.
 * Pure: returns the string, writing is the caller's job.
 */
export function renderFrame(rows: Row[], cursorSession: string, cols: number, footer: string[]): string {
  const lines: string[] = [truncate(HEADER, cols)];
  if (rows.length === 0) {
    lines.push(truncate("  no Claude sessions running", cols));
  } else {
    for (const r of rows) lines.push(formatRow(r, r.session === cursorSession, cols));
  }
  lines.push("");
  for (const f of footer) lines.push(truncate(f, cols));

  let frame = "\x1b[?2026h\x1b[H";
  for (const l of lines) frame += l + "\x1b[K\r\n";
  frame += "\x1b[J\x1b[?2026l";
  return frame;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test cc-status`
Expected: PASS (formatRow + renderFrame tests; `buildRows` tests still pending).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add renderFrame frame builder"
```

---

## Task 5: `buildRows`

**Files:**
- Modify: `bin/cc-status.ts`
- Test: `tests/cc-status.test.ts`

Turns the panes + captured screens into sorted `Row[]`. Sorted stably by session name so the cursor (tracked by name) never jumps. A pane with no previous capture (first-seen) compares against itself, so it is not falsely flagged busy on the first frame.

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts`:

```ts
import type { Pane } from "../src/claude-tmux.ts";

const pane = (over: Partial<Pane> = {}): Pane => ({
  session: "bp#710",
  paneId: "%1",
  cmd: "2.1.170",
  title: "t",
  path: "",
  ...over,
});

test("buildRows: sorts by session name and flags self", () => {
  const panes = [pane({ session: "bp#710", paneId: "%1" }), pane({ session: "alpha", paneId: "%2" })];
  const cur = new Map([["%1", "quiet"], ["%2", "quiet"]]);
  const rows = buildRows(panes, cur, cur, "alpha");
  expect(rows.map((r) => r.session)).toEqual(["alpha", "bp#710"]);
  expect(rows[0].isSelf).toBe(true);
});

test("buildRows: keyword in the capture marks the row busy", () => {
  const panes = [pane({ paneId: "%1" })];
  const cur = new Map([["%1", "esc to interrupt"]]);
  const rows = buildRows(panes, cur, cur, "");
  expect(rows[0].busy).toBe(true);
});

test("buildRows: a first-seen pane is not falsely busy", () => {
  const panes = [pane({ paneId: "%1" })];
  const cur = new Map([["%1", "just a quiet prompt"]]);
  const rows = buildRows(panes, new Map(), cur, ""); // empty prev = first frame
  expect(rows[0].busy).toBe(false);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test cc-status`
Expected: FAIL — `buildRows is not a function`.

- [ ] **Step 3: Add the implementation**

In `bin/cc-status.ts`, add below `renderFrame`:

```ts
/**
 * Panes + captured screens → sorted Row[]. Sorted by session name (stable, so a
 * name-tracked cursor stays put across refreshes). A pane absent from prevScreens
 * compares against its own current frame, so it is never falsely busy on frame 1.
 * Pure.
 */
export function buildRows(
  panes: Pane[],
  prevScreens: Map<string, string>,
  curScreens: Map<string, string>,
  self: string,
): Row[] {
  return panes
    .map((p) => {
      const cur = curScreens.get(p.paneId) ?? "";
      const prev = prevScreens.get(p.paneId) ?? cur;
      const { busy, timer } = classifyState(prev, cur);
      return {
        session: p.session,
        paneId: p.paneId,
        busy,
        timer,
        ver: p.cmd,
        title: p.title,
        isSelf: p.session === self,
      };
    })
    .sort((a, b) => a.session.localeCompare(b.session));
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test cc-status`
Expected: PASS (all formatRow + renderFrame + buildRows tests).

- [ ] **Step 5: Run the full suite to confirm nothing regressed**

Run: `bun test`
Expected: PASS — the original library tests, the Task 1–2 additions, and the new `cc-status` tests all green.

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: add buildRows panes-to-rows builder"
```

---

## Task 6: Interactive loop / IO layer

**Files:**
- Modify: `bin/cc-status.ts`

This is the terminal lifecycle, the data tick, the keypress state machine, the actions (jump / message / quit), arg parsing, and the `import.meta.main` entrypoint. It is deliberately thin — the testable logic already lives in the pure functions above. There is no automated test for the loop (a TUI can't be driven by `bun test`, and the standing rule forbids `send` against real Claude sessions); it is verified by a manual smoke test against throwaway `cat`/`sh` panes.

- [ ] **Step 1: Append the loop/IO layer**

Add to the end of `bin/cc-status.ts` (after `buildRows`):

```ts
// ───────────────────────── interactive loop (untested) ─────────────────────────

import { emitKeypressEvents } from "node:readline";

type Mode = "list" | "compose" | "confirm";

const state = {
  rows: [] as Row[],
  cursorSession: "",
  mode: "list" as Mode,
  buffer: "", // compose-mode message text
  flash: "", // transient one-tick footer message
  self: "",
  prevScreens: new Map<string, string>(),
  intervalMs: 2000,
};

const OUT = process.stdout;
const IN = process.stdin;
let timer: ReturnType<typeof setInterval> | null = null;
let restored = false;

const HELP = `cc-status — live monitor + control center for Claude tmux sessions.

  cc-status                 open the live monitor (refreshes every 2s)
  cc-status --interval <s>  refresh every <s> seconds instead

In the monitor:
  ↑/↓ or k/j   move the selection
  Enter        switch the tmux client to the selected session
  m            compose a message to it (Enter = newline, Ctrl-D = send, Esc = cancel)
  q / Ctrl-C   quit

Detection matches cc-msg: a pane is "Claude" when pane_current_command looks like
a version (e.g. 2.1.170). A busy session shows "● busy <elapsed>", idle shows "○ idle".`;

function setup(): void {
  OUT.write("\x1b[?1049h"); // alternate screen
  OUT.write("\x1b[?25l"); // hide cursor
  if (IN.isTTY) IN.setRawMode(true);
  emitKeypressEvents(IN);
  IN.on("keypress", onKey);
  OUT.write("\x1b[2J\x1b[H"); // one-time clear
  OUT.on("resize", () => {
    OUT.write("\x1b[2J");
    render();
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => shutdown(0));
  process.on("exit", cleanup);
}

/** Restore the terminal. Idempotent — safe to call from any exit path. */
function cleanup(): void {
  if (restored) return;
  restored = true;
  if (IN.isTTY) IN.setRawMode(false);
  OUT.write("\x1b[?25h"); // show cursor
  OUT.write("\x1b[?1049l"); // leave alternate screen
}

function shutdown(code: number): void {
  if (timer) clearInterval(timer);
  cleanup();
  process.exit(code);
}

function footer(): string[] {
  if (state.mode === "compose") {
    return [
      `msg → ${state.cursorSession}  (Ctrl-D send · Esc cancel)`,
      ...state.buffer.split("\n").map((l) => "> " + l),
    ];
  }
  if (state.mode === "confirm") {
    return [`${state.cursorSession} is busy — send anyway? (y / n)`];
  }
  const busy = state.rows.filter((r) => r.busy).length;
  const help = `${state.rows.length} sessions · ${busy} busy · ↑↓ select · Enter jump · m message · q quit`;
  return [state.flash || help];
}

function render(): void {
  OUT.write(renderFrame(state.rows, state.cursorSession, OUT.columns ?? 80, footer()));
}

async function refresh(): Promise<void> {
  state.flash = ""; // a flash lives exactly one tick
  const panes = await claudePanes();
  const cur = new Map<string, string>();
  await Promise.all(
    panes.map(async (p) => {
      try {
        cur.set(p.paneId, await capturePane(p.paneId));
      } catch {
        cur.set(p.paneId, ""); // pane died mid-frame → treat as quiet
      }
    }),
  );
  state.rows = buildRows(panes, state.prevScreens, cur, state.self);
  state.prevScreens = cur;
  if (!state.rows.some((r) => r.session === state.cursorSession)) {
    state.cursorSession = state.rows[0]?.session ?? "";
  }
  render();
}

function moveCursor(delta: number): void {
  const i = state.rows.findIndex((r) => r.session === state.cursorSession);
  const ni = Math.max(0, Math.min(state.rows.length - 1, (i < 0 ? 0 : i) + delta));
  state.cursorSession = state.rows[ni]?.session ?? state.cursorSession;
}

function jump(): void {
  if (!state.cursorSession) return;
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't switch";
    render();
    return;
  }
  tmux(["switch-client", "-t", state.cursorSession]);
}

async function send(): Promise<void> {
  const dest = state.cursorSession;
  state.mode = "list";
  if (dest === state.self) {
    state.flash = "refusing to message your own session";
  } else if (state.buffer.trim()) {
    await ccPaste(dest, state.buffer, true);
    state.flash = `delivered to ${dest}`;
  }
  state.buffer = "";
  render();
}

function attemptSend(): void {
  const row = state.rows.find((r) => r.session === state.cursorSession);
  if (row?.busy) {
    state.mode = "confirm";
    render();
    return;
  }
  void send();
}

function onKey(str: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean }): void {
  if (state.mode === "list") {
    if (key.ctrl && key.name === "c") return shutdown(0);
    switch (key.name) {
      case "q":
        return shutdown(0);
      case "up":
      case "k":
        moveCursor(-1);
        break;
      case "down":
      case "j":
        moveCursor(1);
        break;
      case "return":
        return jump();
      case "m":
        if (state.rows.length) {
          state.mode = "compose";
          state.buffer = "";
          state.flash = "";
        }
        break;
      default:
        return;
    }
    render();
  } else if (state.mode === "compose") {
    if (key.name === "escape") {
      state.mode = "list";
      state.buffer = "";
    } else if (key.ctrl && key.name === "d") {
      return attemptSend();
    } else if (key.name === "return") {
      state.buffer += "\n";
    } else if (key.name === "backspace") {
      state.buffer = state.buffer.slice(0, -1);
    } else if (str && !key.ctrl && !key.meta) {
      state.buffer += str;
    } else {
      return;
    }
    render();
  } else if (state.mode === "confirm") {
    if (key.name === "y") return void send();
    if (key.name === "n" || key.name === "escape") {
      state.mode = "compose"; // back to the composer, text preserved
      render();
    }
  }
}

function parseArgs(): void {
  const a = Bun.argv.slice(2);
  if (a[0] === "help" || a[0] === "-h" || a[0] === "--help") {
    console.log(HELP);
    process.exit(0);
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--interval") {
      const v = a[++i];
      if (!v || !/^[0-9]+$/.test(v)) die("--interval needs a whole number of seconds");
      state.intervalMs = Number(v) * 1000;
    } else {
      die(`unknown argument "${a[i]}" (try: cc-status help)`);
    }
  }
}

async function main(): Promise<void> {
  parseArgs();
  state.self = await selfSession();
  setup();
  await refresh();
  timer = setInterval(() => void refresh().catch(() => {}), state.intervalMs);
}

if (import.meta.main) {
  requireTmux()
    .then(main)
    .catch((e) => {
      cleanup(); // restore the terminal if we got as far as setup()
      if (e instanceof CcError) die(e.message);
      throw e;
    });
}
```

- [ ] **Step 2: Type-check the file compiles and the pure tests still pass**

Run: `bun test cc-status`
Expected: PASS — importing the file (now with the loop appended) still works because everything executes only under `import.meta.main`; the pure-function tests are unaffected.

- [ ] **Step 3: Manual smoke test against THROWAWAY panes (never real Claude)**

Create two fake panes, run the monitor in another pane, and verify behavior. Fake panes run `cat`/`sh` so they are never detected as Claude — `send` cannot reach a live agent.

```bash
# In one terminal/pane, create throwaway sessions:
tmux new-session -d -s cctest-mon-a cat
tmux new-session -d -s cctest-mon-b sh

# Run the monitor (it will show your own session + others; the cctest-* panes
# are NOT Claude so they won't appear in the table — that's expected. To see a
# populated table you need real Claude panes, which you only OBSERVE, never send to).
bun bin/cc-status.ts
```

Verify, then quit with `q`:
- The alternate screen opens, the table renders, and it refreshes (watch a busy session's timer tick).
- `↑/↓`/`k`/`j` move the `▸` selection and it stays on the same session across refreshes.
- Pressing `m` opens the composer; typing + Enter adds lines; `Esc` cancels back to the list.
- `q` and `Ctrl-C` both restore the terminal cleanly (cursor visible, your shell back, no raw-mode breakage). Test a crash path too: while running, it must never leave you in raw mode.

```bash
# Clean up the throwaway sessions:
tmux kill-session -t cctest-mon-a
tmux kill-session -t cctest-mon-b
```

> Do NOT exercise the `m` send action against a real Claude session. To verify delivery mechanics, point the composer at a throwaway pane only if you temporarily rename one to look like Claude — otherwise rely on `cc-msg`'s existing `ccPaste` tests, which already cover delivery.

- [ ] **Step 4: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat: add cc-status interactive monitor loop"
```

---

## Task 7: Install, dispatcher, and docs

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Link the new tool and verify the dispatcher lists it**

The dispatcher (`cc help`) and installer discover tools by scanning `bin/cc-*.ts`; no registry edit is needed. Create the symlink for the new tool:

Run: `bun run setup`
Expected: output mentions linking `cc-status` (alongside `cc`, `cc-msg`).

Run: `cc help`
Expected: the list now includes `cc-status   live monitor + control center for Claude tmux sessions` (description pulled from the header comment's em-dash line).

- [ ] **Step 2: Update the README**

In `README.md`, under the `## Layout` code block, add the new tool line after the `cc-msg.ts` line:

```
  cc-status.ts   live monitor + control center (idle/busy, jump, message)
```

And under `## Usage`, add after the `cc-msg` examples:

```sh
cc-status                                    # live monitor of all Claude panes
cc-status --interval 5                       # refresh every 5s
# in the monitor: ↑/↓ select · Enter jump · m message · q quit
```

- [ ] **Step 3: Run the full suite one last time**

Run: `bun test`
Expected: all tests pass (original library tests + `capturePane` + `classifyState` + the three `cc-status` pure-function groups).

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: document cc-status tool"
```

---

## Self-review notes

- **Spec coverage:** run mode (live full-screen) → Task 6 loop; idle/busy + timer column → Tasks 2/3/5; selection tracked by name → Task 5 sort + Task 6 `moveCursor`/cursor retention; Enter jump w/ `$TMUX` guard → Task 6 `jump`; `m` multi-line composer → Task 6 compose mode; busy-confirm on send → Task 6 `attemptSend`/confirm; refresh 2s + `--interval` → Task 6 `parseArgs`; render-loop reference pattern (alt screen, hide cursor, home + clear-EOL, single write, mode 2026, idempotent cleanup, resize) → Task 4 `renderFrame` + Task 6 `setup`/`cleanup`; library additions `capturePane`/`classifyState` → Tasks 1/2; testing of pure functions → Tasks 1–5; manual smoke test → Task 6.
- **Type consistency:** `Row` defined in Task 3 and used unchanged in Tasks 4–6; `classifyState`/`capturePane` signatures defined in Tasks 1–2 match their use in `buildRows`/`refresh`; `buildRows(panes, prevScreens, curScreens, self)` signature consistent between Task 5 definition and Task 6 caller.
- **No kill action** anywhere (cut for safety, per spec).
```
