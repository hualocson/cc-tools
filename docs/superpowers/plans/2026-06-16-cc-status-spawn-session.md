# cc-status Spawn Session Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an `n` keybind to the cc-status monitor that opens a tmux popup for a name, launches `claude --dangerously-skip-permissions --name <name>` in a new window beside the selected pane's worktree, and jumps to it.

**Architecture:** Two pure argv builders (`spawnPopupArgs`, `spawnArgv`) keep the tmux command strings testable. A `spawn()` orchestrator opens the (blocking) `display-popup`, reads the typed name back from a temp file, launches the new window in the selected row's session+cwd, and reuses `jump()`'s client-switch logic — extracted into a shared `switchToSession()`. No library changes.

**Tech Stack:** Bun + TypeScript, tmux 3.6a (`display-popup -E`, multi-arg `new-window`), existing cc-status ANSI TUI.

---

### Task 1: Pure argv builders

Two pure functions that build the tmux command vectors. Passing the command as an
argv array (not a shell string) is what makes the name shell-safe — verified that
tmux execs a multi-arg command via `execvp`, not `sh -c`.

**Files:**
- Modify: `bin/cc-status.ts` (add two exported functions near the other pure helpers, e.g. just below `formatCtxSlot` around line 98)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/cc-status.test.ts` (and add `spawnArgv, spawnPopupArgs` to the existing import block from `"../bin/cc-status.ts"`):

```ts
describe("spawnArgv", () => {
  test("builds the new-window command with claude flags", () => {
    expect(spawnArgv("bp#712", "/home/x/wt/712", "auth")).toEqual([
      "new-window", "-t", "bp#712", "-c", "/home/x/wt/712",
      "claude", "--dangerously-skip-permissions", "--name", "auth",
    ]);
  });

  test("keeps a name with spaces as a single argv element", () => {
    const a = spawnArgv("s", "/p", "fix the bug");
    expect(a).toHaveLength(10);
    expect(a[a.length - 1]).toBe("fix the bug");
  });
});

describe("spawnPopupArgs", () => {
  test("starts with display-popup, is -E, titled, and ends with the temp path", () => {
    const a = spawnPopupArgs("/tmp/cc-spawn-1-2");
    expect(a[0]).toBe("display-popup");
    expect(a).toContain("-E");
    expect(a[a.indexOf("-T") + 1]).toBe(" New Claude session ");
    expect(a[a.length - 1]).toBe("/tmp/cc-spawn-1-2");
  });

  test("passes the temp path as a positional arg, not interpolated into the script", () => {
    const a = spawnPopupArgs("/tmp/x");
    const script = a[a.indexOf("-c") + 1];
    expect(script).not.toContain("/tmp/x"); // path is $1, never spliced into the script
    expect(script).toContain('"$1"');
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test -t "spawnArgv"` and `bun test -t "spawnPopupArgs"`
Expected: FAIL — `spawnArgv` / `spawnPopupArgs` is not exported / not a function.

- [ ] **Step 3: Write the implementation**

Add to `bin/cc-status.ts` (near the other pure helpers, after `formatCtxSlot`):

```ts
/**
 * Build the `tmux new-window` argv that launches a named Claude in `session`,
 * started in `path`. The command is passed as an argv vector (not a shell
 * string), so `name` is shell-safe — spaces and metacharacters survive intact.
 * `new-window` selects the new window as the session's active window (no -d). Pure.
 */
export function spawnArgv(session: string, path: string, name: string): string[] {
  return [
    "new-window", "-t", session, "-c", path,
    "claude", "--dangerously-skip-permissions", "--name", name,
  ];
}

/**
 * Build the `tmux display-popup` argv that prompts for a session name and writes
 * it to `tmpPath`. The path is passed as a positional arg ($1) — never spliced
 * into the script string — so it stays shell-safe. `-E` closes the popup when the
 * inner shell command exits; an Esc-dismiss exits `read` without writing. Pure.
 */
export function spawnPopupArgs(tmpPath: string): string[] {
  return [
    "display-popup", "-E", "-w", "54", "-h", "5", "-T", " New Claude session ",
    "sh", "-c",
    'printf "Name: "; read -r n; [ -n "$n" ] && printf "%s" "$n" > "$1"',
    "sh", tmpPath,
  ];
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bun test -t "spawnArgv"` and `bun test -t "spawnPopupArgs"`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): pure argv builders for spawn popup + new-window"
```

---

### Task 2: Extract `switchToSession()` from `jump()`

Pull the client-switch tail out of `jump()` so `spawn()` can reuse the exact
popup-vs-inline logic. Pure refactor — behavior must not change.

**Files:**
- Modify: `bin/cc-status.ts:1101-1124` (`jump`)

- [ ] **Step 1: Add `switchToSession()` above `jump()`**

Insert before `async function jump()`:

```ts
/**
 * Switch the controlling client to `session`'s current window. In --popup mode we
 * run as a nested client inside a display-popup, so move the PARENT client to the
 * session and detach ourselves (closing the popup, leaving the monitor alive for
 * `prefix + u`). Inline, just switch this client.
 */
async function switchToSession(session: string): Promise<void> {
  if (POPUP_MODE) {
    const parent = await parentClient();
    if (parent) {
      await tmux(["switch-client", "-c", parent, "-t", session]);
      await tmux(["detach-client"]);
      return;
    }
    // No parent client found (unexpected) — fall through to the default below.
  }
  await tmux(["switch-client", "-t", session]);
}
```

- [ ] **Step 2: Replace the tail of `jump()` with a call**

Change `jump()` so everything after `select-pane` delegates to the new helper:

```ts
async function jump(): Promise<void> {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (!row) return;
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't switch";
    render();
    return;
  }
  await tmux(["select-window", "-t", row.paneId]);
  await tmux(["select-pane", "-t", row.paneId]);
  await switchToSession(row.session);
}
```

- [ ] **Step 3: Run the full suite to verify no regression**

Run: `bun test`
Expected: PASS — same count as before this task (the refactor is behavior-preserving; `jump`/`switchToSession` have no unit tests, so this just confirms nothing else broke).

- [ ] **Step 4: Commit**

```bash
git add bin/cc-status.ts
git commit -m "refactor(cc-status): extract switchToSession from jump"
```

---

### Task 3: Implement `spawn()` and wire the `n` key

The orchestrator plus the keybind, footer hint, and help text.

**Files:**
- Modify: `bin/cc-status.ts` — import header (~line 26-29), `HELP` (~854-865), `footer()` (~917), `onKey` list-mode switch (~1184), and add `spawn()` near `jump()`

- [ ] **Step 1: Add the Node imports**

In `bin/cc-status.ts`, after `import { join } from "node:path";`:

```ts
import { tmpdir } from "node:os";
import { readFile, rm } from "node:fs/promises";
```

- [ ] **Step 2: Add `spawn()` below `jump()`**

```ts
/**
 * Spawn a new named Claude in a new window in the selected row's session + cwd,
 * then jump to it. Opens a tmux popup (which BLOCKS this call until closed) to
 * capture the name, reads it back from a temp file, launches via an argv vector
 * (shell-safe name), and reuses switchToSession for the popup/inline jump.
 */
async function spawn(): Promise<void> {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (!row) {
    state.flash = "no session to spawn from";
    render();
    return;
  }
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't spawn";
    render();
    return;
  }
  const { session, path } = row; // pin target now; a refresh can't retarget it
  const tmp = join(tmpdir(), `cc-spawn-${process.pid}-${Date.now()}`);
  await tmux(spawnPopupArgs(tmp)); // display-popup -E blocks until the popup closes
  let name = "";
  try {
    name = (await readFile(tmp, "utf8")).trim();
  } catch {
    name = ""; // dismissed without writing
  }
  await rm(tmp, { force: true }).catch(() => {});
  if (!name) {
    render(); // cancelled — repaint over the popup's residue
    return;
  }
  try {
    await tmux(spawnArgv(session, path, name));
  } catch {
    state.flash = `couldn't spawn in ${session} — gone?`;
    render();
    return;
  }
  await switchToSession(session);
}
```

- [ ] **Step 3: Wire the `n` key in `onKey` list mode**

In the `state.mode === "list"` `switch (name)`, add a case beside `case "m"`:

```ts
      case "n":
        return void spawn();
```

(Place it after the `case "m": … break;` block. Like `case "return"`, it returns
instead of falling through to the trailing `render()`.)

- [ ] **Step 4: Update the footer hint and HELP text**

In `footer()`, change the list-mode `help` line (~917) from `… · m msg · q quit`
to include spawn:

```ts
  const help = `${state.rows.length} sessions · ${busy} ${GLYPHS.state.busy} busy · ${waiting} ${GLYPHS.state.waiting} waiting · / filter · ↑↓ move · ↵ go · m msg · n spawn · q quit`;
```

In `HELP` (the `In the monitor:` block), add a line after the `m` line:

```
  n            spawn a new named Claude session in the selected pane's worktree
```

- [ ] **Step 5: Verify it compiles and the suite still passes**

Run: `bun test`
Expected: PASS — all prior tests plus Task 1's 4 new tests; no type errors.

- [ ] **Step 6: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat(cc-status): n spawns a named Claude session via tmux popup"
```

---

### Task 4: Human verification of the interactive popup

The interactive popup and client-switch cannot be driven by an automated test
(they need a real terminal). Verify by hand, with fallbacks. **Per the project
rule, never spawn/send against a real working Claude — spawn into a throwaway
spot.**

- [ ] **Step 1: Inline mode — basic spawn + jump**

Run `bun bin/cc-status.ts` inside a tmux session with at least one Claude pane.
Select a row, press `n`. Expected: a centered popup titled ` New Claude session `
with a `Name: ` prompt. Type `scratch`, press Enter. Expected: a new window opens
running Claude (named "scratch") in the selected row's cwd, and your client
switches to it.

- [ ] **Step 2: Esc / empty-name cancels cleanly**

Press `n`, then Esc (and separately: press `n`, Enter with no text). Expected:
popup closes, no new window, monitor intact, no error flash.

- [ ] **Step 3: Popup-mode (`prefix + u`) — the nested-popup risk**

Open cc-status via the `prefix + u` popup (kill the persistent `_ccstatus`
session first so it picks up new code — see the popup-stale-process gotcha).
Press `n`. **Verify the nested popup accepts keyboard input** (the documented
risk: a display-popup opened while cc-status is itself in a display-popup). Type
a name, Enter. Expected: parent client switches to the new Claude window and the
cc-status popup detaches.

  - **Fallback if the nested popup can't capture input** (or `display-popup -E`
    does not block): add a footer-input mode (a `"spawn"` `Mode`, modeled on
    compose) used in `--popup` mode only — same `spawnArgv` launch + jump, name
    typed in the footer instead of the popup. Keep the popup path for inline mode.

- [ ] **Step 4: Confirm the new pane appears in the monitor**

After spawning (without jumping away, or on `prefix + u` reopen), confirm the new
Claude shows up as its own row (`unknown` → `idle`/`busy`) on the next refresh.

- [ ] **Step 5: Commit any fallback changes**

If Step 3's fallback was needed:

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): footer-input fallback for spawn in popup mode"
```

---

## Notes for the implementer

- **Glyphs:** this feature adds no new icons. If you ever render one, it MUST come
  from `src/glyphs.ts` (never a literal) per the project convention.
- **`claude` on PATH:** `new-window` execs the command vector directly, so `claude`
  must resolve in that environment. Accepted for v1; a login-shell wrapper is the
  fix if it ever fails to launch.
- **Window lifecycle:** running `claude` as the window command means `/quit`
  closes the window — intended.
