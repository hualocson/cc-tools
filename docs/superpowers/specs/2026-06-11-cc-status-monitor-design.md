# cc-status — live control-center monitor for Claude tmux sessions

Date: 2026-06-11
Status: Approved design (pre-implementation)

## Purpose

A `top`/`htop`-style live monitor for every Claude Code instance running in the
local tmux server. Shows each session's idle/busy state, refreshes in place, and
lets you act on a selected session — jump to it or message it — without leaving
the monitor. The interactive complement to `cc-msg ls` (one-shot list) and
`cc-msg send` (scripted delivery).

## Scope

A new thin tool `bin/cc-status.ts` plus a couple of small reusable primitives
added to `src/claude-tmux.ts`. No new dependencies; Bun runs the TypeScript
directly. The interactive render loop lives in the tool; all tmux/TUI knowledge
that other tools could reuse goes in the library, per the project's layering
rule.

### In scope
- Live full-screen alternate-screen monitor, ~2s refresh, runs until quit.
- Per-session state column: `○ idle` / `● busy 53s` (elapsed timer when present).
- Row selection with a cursor that tracks a session **by name** across refreshes.
- Actions: **Enter** = jump (switch tmux client to the session), **m** = message
  (multi-line composer → `ccPaste`), **q** / Ctrl-C = quit.

### Out of scope (explicitly cut)
- **No kill action.** Killing a live Claude loses its context irreversibly; use
  `tmux kill-session` deliberately if you mean it. Cut for safety.
- No one-shot mode / `--watch` flag. This tool *is* the live monitor; `cc-msg ls`
  remains the one-shot snapshot.
- No cell/line diffing (see render-loop verdict below).

## Decisions (resolved during brainstorming)

| Question | Decision |
|---|---|
| Run mode | Live full-screen, top-like, refresh loop until quit |
| Interactivity | Control center: select + jump + message (no kill) |
| Kill safety | No kill action at all |
| Message flow | Multi-line composer (Enter = newline, Ctrl-D = send, Esc = cancel) |
| Busy-send guard | If target is busy, Ctrl-D asks `send anyway? (y/n)` before injecting |
| Refresh interval | 2s default, overridable with `--interval <sec>` |
| Sort order | Stable by session name (not busy-first), so the cursor stays put |
| Jump outside tmux | No-op with a one-line hint when `$TMUX` is unset |
| Idle detection | Per-frame keyword check + previous-frame diff (no 0.6s sleep) |

## Architecture

Three concerns, cleanly separated so the testable logic is not trapped behind a
terminal:

1. **Data layer (library).** Reuse `claudePanes()`. Add to `src/claude-tmux.ts`:
   - `capturePane(target): Promise<string>` — a single `capture-pane -p` (thin
     wrapper; already the inner call of `paneIsIdle`, lifted so the monitor can
     capture once per frame without the diff sleep).
   - `classifyState(prev, cur): { busy: boolean; timer: string | null }` — **pure**
     function. Busy if `cur` contains a working-line keyword (`esc to interrupt`
     or a `(<elapsed> · ` timer) **or** `prev !== cur` (the frame-to-frame diff
     stands in for `paneIsIdle`'s movement backstop). `timer` is the parsed
     elapsed string (e.g. `53s`, `6m 41s`) when present, else `null`.

   `paneIsIdle` stays unchanged — `cc-msg` still needs its self-contained
   one-shot semantics. `classifyState` is the monitor's per-frame equivalent that
   reuses the captures the loop already holds.

2. **State / view layer (tool, pure where possible).**
   - `buildRows(panes, prevScreens, curScreens, self)` → sorted `Row[]`
     (`{ session, paneId, state, timer, ver, title, isSelf }`), sorted by session
     name. Pure given its inputs → unit-testable.
   - `renderFrame(rows, cursorSession, cols, height, mode)` → a single string
     frame (the full ANSI payload; `cols`/`height` are the terminal dimensions).
     Pure → unit-testable by asserting on the string.
   - View state: `cursorSession` (selected session name), `mode`
     (`list` | `compose` | `confirm`), composer buffer.

3. **Loop / IO layer (tool, thin and untested).** Sets up the terminal, owns the
   `setInterval` data tick and the `keypress` handler, calls the pure builders,
   does the single `stdout.write`, and guarantees cleanup. Kept deliberately
   small because it's the part `bun test` can't drive.

## Render-loop reference pattern

Researched best practice for a hand-rolled (no curses/ink/blessed) low-frequency
TUI in Bun/Node. **This is the canonical pattern the implementation follows.**

### Verdicts
- **Diffing/damage tracking: not worth it at 2s.** Damage tracking pays off at
  30–60fps; at 0.5Hz a full repaint is microseconds of string-building + one
  small write. Full in-place overwrite is flicker-free with a fraction of the
  code and none of the stale-cell bugs. **Full overwrite, no diff.**
- **Synchronized output (DEC mode 2026): emit unconditionally.** Terminals that
  lack it don't recognize the private-mode sequence and silently ignore it —
  guaranteed graceful degradation. tmux ≥3.4 forwards it to the outer terminal,
  so it still works through the multiplexer. No DECRQM (`?2026$p`) handshake
  needed for correctness.

### The recipe
- **Never `\x1b[2J` per frame.** Clearing blanks the screen → one tick of empty
  before refill → that's the flicker. Instead: cursor-home `\x1b[H` once, then
  for each row write its (truncated) text + `\x1b[K` (erase to end of line) to
  clear any leftover tail, overwriting in place. `\x1b[2J` is used only once at
  startup and once per resize.
- **Batch the whole frame into ONE `stdout.write()`.** Build home + all rows +
  trailing `\x1b[J` as a single string. Fewer syscalls, and crucially a single
  flush = a single tear window.
- **Wrap each frame in synchronized output:** `\x1b[?2026h` … `\x1b[?2026l` for
  an atomic, tear-free swap.
- **Truncate every row to `stdout.columns`** before writing (measuring *display*
  width — ANSI codes are zero-width). Over-wide rows wrap and shove the whole
  layout down, corrupting in-place overwrite. (`\x1b[?7l` autowrap-off is an
  optional backstop; explicit truncation is the load-bearing fix.)

### Terminal lifecycle (idempotent cleanup is mandatory)
- **Enter:** `\x1b[?1049h` (alt screen) → `\x1b[?25l` (hide cursor) →
  `setRawMode(true)` → one `\x1b[2J\x1b[H`.
- **Exit (reverse):** `setRawMode(false)` → `\x1b[?25h` → `\x1b[?1049l`.
- A single `cleanup()` guarded by a `restored` flag (idempotent) is registered on
  **every** exit path: normal quit, `SIGINT`/`SIGTERM`/`SIGHUP`, `process.on('exit')`,
  and `uncaughtException`. The bug we must not ship: a crash that strands the user
  in raw mode with a hidden cursor on the alt screen.

### Input / resize
- **Decouple input from the tick.** `setInterval(refresh, intervalMs)` paints
  current state; `readline.emitKeypressEvents(stdin)` + a `keypress` handler
  mutates view state and triggers an *immediate* `render()` (don't wait for the
  next tick). Never `await` long work inside a keypress handler.
- **Resize:** `process.stdout.on('resize', …)` → one `\x1b[2J` + re-read
  `columns`/`rows` + immediate `render()`.

### Skeleton (illustrative)
```ts
function render(state) {
  const cols = OUT.columns ?? 80;
  const lines = buildLines(state, cols);          // each line pre-truncated to cols
  let f = "\x1b[?2026h\x1b[H";                     // begin sync + home (no 2J)
  for (const l of lines) f += l + "\x1b[K\r\n";    // overwrite + clear tail
  f += "\x1b[J\x1b[?2026l";                         // clear below + end sync
  OUT.write(f);                                     // ONE write
}
```

### Key escape sequences
| Sequence | Meaning | Why |
|---|---|---|
| `\x1b[?1049h` / `\x1b[?1049l` | enter / leave alt screen | preserve shell + scrollback; clean restore |
| `\x1b[?25l` / `\x1b[?25h` | hide / show cursor | stop cursor flicker during repaint |
| `\x1b[?2026h` / `\x1b[?2026l` | begin / end synchronized update | tear-free atomic swap; no-op if unsupported |
| `\x1b[H` | cursor home | reposition each frame instead of clearing — anti-flicker core |
| `\x1b[K` | erase to end of line | clear a row's leftover tail without blanking first |
| `\x1b[J` | erase to end of screen | clean rows below the table when it shrinks |
| `\x1b[2J` | erase whole screen | startup + resize ONLY, never per frame |

Sources: christianparpart synchronized-output gist; Contour vt-extensions
synchronized-output spec; xterm ctlseqs; terminal-guide.com; Node `tty` /
`readline` docs; tmux PR #4744 (mode 2026 passthrough).

## UI layout

```
SESSION                          STATE      VER      TITLE
▸ bp#704--dev-chore-improve…     ● busy 53s 2.1.170  fixing tests
  bp#710                         ○ idle     2.1.170  —
  710 (~/.worktrees/bp/710)      ○ idle     2.1.170  review (you)

  3 sessions · 1 busy · ↑↓ select · Enter jump · m message · q quit
```

- `▸` marks the selected row; `(you)` marks the calling session.
- SESSION truncated to fit; STATE shows the parsed elapsed timer when busy.
- Footer is a single status/help line.

### Compose mode
```
  bp#710  ○ idle
  msg (Ctrl-D send · Esc cancel):
  > rebased onto main
  > please pull and re-run tests_
```

### Confirm mode (busy target)
```
  bp#704  ● busy 53s
  target is busy — send anyway? (y / n)
```

## Behavior details

- **Refresh:** every `intervalMs` (default 2000), `claudePanes()` → `capturePane`
  each → `classifyState(prevScreen, curScreen)` → `buildRows` → `render`. Per-pane
  captures run in parallel (`Promise.all`) so the tick stays snappy regardless of
  session count. Previous-frame captures are retained per pane to feed the diff.
- **Selection:** cursor is a session *name*. After each refresh, if the selected
  session still exists the highlight stays on it; if it vanished, clamp to the
  nearest row by prior index. ↑/↓ (and `k`/`j`) move it.
- **Enter (jump):** `tmux switch-client -t <session>`. If `$TMUX` is unset
  (not attached to tmux), show `not inside tmux — can't switch` in the footer for
  one beat instead.
- **m (message):** enter compose mode. Enter inserts a newline; Backspace edits;
  Esc cancels back to list. Ctrl-D sends: if the target is busy, switch to confirm
  mode (`y` sends, `n`/Esc cancels); otherwise `ccPaste(dest, buffer, true)`.
  Refuses (footer warning) if the selected session is the calling session, same
  as `cc-msg send`.
- **Empty state:** no Claude panes → render a single `no Claude sessions running`
  line; keep refreshing so it appears live when one starts.

## Error handling

- `requireTmux()` at startup; `CcError` → `cc-status: <message>` exit 1, same
  channel as every other tool. Startup errors print *before* entering the alt
  screen so the message survives.
- Any throw inside the loop runs `cleanup()` first (restores the terminal) then
  surfaces the stack — never strand the terminal.
- A failed `capture-pane` for one pane (race: session died mid-frame) degrades
  that row to `idle`/unknown rather than crashing the frame.

## Testing

TUI loops resist unit tests, so the design pushes logic into pure functions and
tests those — never against real Claude sessions (per the project's standing
rule; a misjudged send injects into a live agent).

- `classifyState` — synthetic screens: keyword present → busy; identical
  prev/cur with no keyword → idle; differing prev/cur → busy; timer parsing for
  `53s`, `6m 41s`, `1h 2m 3s`, and none.
- `buildRows` — sort by name; `(you)` flagging; cursor-session retention vs.
  clamp when a session disappears.
- `renderFrame` — asserts the frame string starts with `\x1b[?2026h`, contains
  `\x1b[H`, ends with `\x1b[?2026l`, marks the selected row, and truncates a row
  wider than `cols`.
- Manual TUI smoke test only against throwaway `cat`/`sh` tmux panes (never
  detected as Claude), exercising jump/compose/quit and clean restore.

## Library additions summary

Added to `src/claude-tmux.ts`:
- `capturePane(target): Promise<string>` — single `capture-pane -p` for a target.
- `classifyState(prev: string, cur: string): { busy: boolean; timer: string | null }`
  — pure per-frame idle/busy + elapsed-timer classification.

`cc help` description line: `// cc-status — live monitor + control center for Claude tmux sessions`.
