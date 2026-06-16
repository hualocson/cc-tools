# cc-status: spawn a named Claude session via tmux popup (`n`)

Date: 2026-06-16
Status: Approved design (pre-implementation)

## Purpose

Give the `cc-status` monitor the ability to *create* a Claude agent, not just
observe and message existing ones. Pressing `n` opens a tmux `display-popup`
asking for a display name, then launches a fresh Claude in a new window —
beside the worktree you were pointing at — and jumps you to it. Turns the
control center into something that can grow the fleet, in one keystroke.

This is backlog item #1 ("spawn a new Claude session from cc-status"). Worktree
creation is explicitly out of scope — this reuses an existing session and cwd.

## Decisions (resolved during brainstorming)

| Question | Decision |
|---|---|
| Working directory of the new agent | The **selected row's cwd** (`row.path`) |
| Window vs. split | A new **window** (`new-window`), not a split |
| Which session hosts it | The **selected row's session** (`row.session`) — cwd and session derive from the same row |
| After spawn | **Jump** to the new window immediately (reuse `jump()`'s switch/detach path) |
| Keybind | `n` (list mode) |
| Input UI | A real **`tmux display-popup`** name prompt — not an in-app footer field |
| Launch command | `claude --dangerously-skip-permissions --name <name>` |
| Mechanism | Popup **captures the name only**; cc-status does the launch + jump |

## Launch command

```
claude --dangerously-skip-permissions --name <name>
```

Both flags are confirmed real (`claude --help`: `--dangerously-skip-permissions`
and `-n, --name <name>` "Set a display name for this session").

## Flow

Pressing `n` in list mode (when at least one row exists):

1. **Pin the target.** `state.targetPane = state.cursorPane` so a background
   refresh during the popup can't retarget the spawn (mirrors compose mode).
2. **Open the popup (blocking).** Generate a temp path
   `tmp = <tmpdir>/cc-spawn-<pid>-<now>` and
   `await tmux(spawnPopupArgs(tmp))`. `display-popup -E` **blocks** the invoking
   `tmux()` call until the popup closes (validated assumption, see Risks), so the
   rest of the flow runs sequentially with no in-app input mode.

   The popup command is a **literal argv vector** — the temp path is passed as a
   positional argument, never interpolated into a shell string:

   ```
   display-popup -E -w 54 -h 5 -T " New Claude session "
     sh -c 'printf "Name: "; read -r n; [ -n "$n" ] && printf "%s" "$n" > "$1"' sh <tmp>
   ```

   The popup's `read` captures the name. `Esc` dismisses the popup, which exits
   the `read` without writing — handled as cancel.
3. **Read the name back.** After the await, read `tmp` and trim. If missing or
   empty → cancel quietly (no launch), clean up, return.
4. **Launch.** Guard `process.env.TMUX` (flash `not inside tmux — can't spawn`
   otherwise). Then:

   ```
   tmux(["new-window", "-t", row.session, "-c", row.path,
         "claude", "--dangerously-skip-permissions", "--name", name])
   ```

   The command is an **argv vector**, so the name is shell-safe — spaces and
   metacharacters survive intact (verified: tmux runs a multi-arg command via
   `execvp`, not `sh -c`). `new-window` selects the new window as the session's
   active window by default (no `-d`).
5. **Jump.** `switchToSession(row.session)` — the switch tail factored out of
   `jump()`:
   - **Popup mode:** `switch-client -c <parentClient> -t session`, then
     `detach-client` (closes the cc-status popup, leaving the monitor alive for
     `prefix + u`).
   - **Inline mode:** `switch-client -t session`.
6. **Clean up.** Remove the temp file.

The launch and jump live in cc-status (not the popup shell command) so the
popup-mode parent-client detach reuses `jump()`'s proven logic, and the
command-building stays pure and unit-testable.

## Edge cases

- **Empty list.** `n` with no rows → flash `no session to spawn from`, no popup.
- **Empty / dismissed name.** Popup closed via `Esc` or an empty `read` → no
  launch, no flash beyond the cleared footer.
- **Target vanished.** Between popup open and launch the pinned row may die. The
  spawn targets `row.session`/`row.path` captured at `n`-press time; if the
  session is gone, `new-window -t <session>` fails — surface as a flash rather
  than crashing.
- **Outside tmux.** Guarded like `jump()` — flash `not inside tmux — can't spawn`.
- **Window lifecycle.** Running `claude` *as* the window command means `/quit`
  closes the window — the desired lifecycle for a spawned agent.
- **`claude` on PATH.** `new-window` execs the command vector directly; `claude`
  must resolve in that environment. Acceptable for v1; if it bites, the fix is a
  login-shell wrapper (out of scope now).

## Code shape (`bin/cc-status.ts`)

- **`spawnPopupArgs(tmpPath): string[]`** — pure. Returns the `display-popup …`
  argv. Unit-tested (asserts `display-popup`, `-E`, `-T` title, and the temp
  path as a trailing positional arg).
- **`spawnArgv(session, path, name): string[]`** — pure. Returns
  `["new-window","-t",session,"-c",path,"claude","--dangerously-skip-permissions","--name",name]`.
  Unit-tested, including a name containing a space (asserts it stays one element).
- **`switchToSession(session): Promise<void>`** — the popup/parent switch tail
  extracted from `jump()`; `jump()` and `spawn()` both call it.
- **`spawn(): Promise<void>`** — orchestrates pin → popup → read → launch → jump
  → cleanup.
- **`onKey` list mode:** add `case "n": return void spawn();`.
- **`HELP` text + list-mode footer hint:** add `n spawn`.
- No new `Mode` value (the popup owns the input; cc-status never enters a
  text-entry mode for this).
- No changes to `src/claude-tmux.ts`.

## Risks & verification

Two tmux behaviors cannot be driven by an automated/subagent test (they need an
interactive client); both are verified by the human during implementation, each
with a documented fallback:

1. **`display-popup -E` blocks** the invoking `tmux()` call until the popup
   closes. Documented-validated by the live-preview spec; re-confirm at build.
   Fallback if it does *not* block: switch the name capture to an in-app footer
   input mode.
2. **Nested popup** — opening this popup while cc-status is itself running in the
   `prefix + u` popup (a nested display-popup). Confirm `read` can capture input
   in the nested popup. Fallback if nesting fails: use a footer-input mode in
   `--popup` mode only, keeping the popup for inline mode.

## Testing

- Unit tests for `spawnPopupArgs` and `spawnArgv` (pure argv builders); glyphs
  and literals referenced from their source of truth, never hard-coded.
- Per the project rule, the interactive popup + switch/detach path is
  human-verified — never exercised against a real Claude session in the suite.
