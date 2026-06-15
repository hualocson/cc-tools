# cc-status hook-sourced state — design

**Date:** 2026-06-15
**Status:** approved, pre-implementation

## Problem

cc-tools detects each Claude pane's state (`busy`/`waiting`/`idle`) by
screen-scraping `tmux capture-pane` every second and frame-diffing in
`classifyState`. This works without any Claude integration, but it has two
structural weaknesses:

- **`waiting` is a fragile regex.** `isWaitingPrompt` only catches a numbered
  menu (`❯ 1. Yes`) or a couple of known phrases. Permission prompts and
  `AskUserQuestion` that render differently are missed, so a blocked agent reads
  as `busy` or `idle`.
- **Transitions lag and guess.** State changes are only seen on the next poll,
  the busy-vs-idle edge leans on a 600ms frame diff, and the idle clock seeds
  "already idle" panes from transcript file mtime rather than a real timestamp.

The sibling project `~/workspace/personal/tmux-claude-session-manager` solves
the same problem with **Claude Code hooks**: tiny hook commands stamp the
session state into tmux options on each lifecycle event (`UserPromptSubmit`,
`Notification[permission_prompt]`, `PreToolUse[AskUserQuestion]`, `Stop`). That
gives precise, instant, zero-CPU edges — but no live timer, no doing-content,
and it is keyed per *session* (one Claude per session assumed).

## Goal

Adopt hooks as the **source of truth for state edges** in cc-tools, while
keeping screen-scraping for what only it provides: the live elapsed timer, the
preview/doing-content, staleness correction, and a full fallback for panes where
hooks are not installed. This is an **augment, not a replace** — nothing
regresses for un-hooked panes.

Non-goals (YAGNI): richer hook payloads (doing-line/prompt preview),
cross-machine/remote panes, persistence across tmux restart, auto-uninstall.

## Architecture & data flow

```
Claude Code event ──fires──▶ bin/cc-hook.ts <state>
                                   │ writes pane options on $TMUX_PANE
                                   ▼
                         @claude_state    = busy | waiting | idle
                         @claude_state_at = <unix seconds>
                                   │
   claudePanes() reads them in the SAME `list-panes -F` call ◀── one tmux call, hot path
                                   │
                         buildRows() reconciles:
                           hook = base truth, scraping corrects staleness gaps
                                   ▼
                              cc-status TUI
```

State is stored in **tmux pane options** keyed on `$TMUX_PANE`. Pane options
disambiguate cc-tools' multi-pane sessions (the reference's session options
would clobber), die with the pane (no stale-file cleanup), and read back through
the existing `claudePanes()` spine with no extra tmux call. The hook needs no
session resolution — `set-option -p` defaults to the calling pane.

## Components

### `bin/cc-hook.ts` (new)

- Thin per-tool CLI following the `cc-<name>` convention. Header comment:
  `// cc-hook — record Claude session state into tmux pane options`.
- Usage: `cc-hook busy|waiting|idle`.
- Reads `$TMUX_PANE`. If unset (not running under tmux), exits 0 silently — the
  hook is a no-op outside tmux.
- Writes `@claude_state = <arg>` and `@claude_state_at = <now in seconds>` on the
  calling pane via the library helper.
- Reads the hook's stdin JSON but **ignores it in v1**. This is the seam for a
  future doing-line (`cwd`, `session_id`, `transcript_path` are available there);
  v1 writes only state + timestamp.
- Never throws into Claude's turn: all work is wrapped and the process exits 0 on
  any error. The state word stays declarative in `settings.json`, so the tool
  itself carries no event→state mapping.

### `src/claude-tmux.ts` (library additions)

All tmux knowledge stays in the library. Add:

- `setPaneState(paneId: string, state: string): Promise<void>` — writes
  `@claude_state` and `@claude_state_at` via `set-option -p -t <paneId>`. Used by
  `cc-hook`.
- Pane discovery reads the options back. `claudePanes()` adds `#{@claude_state}`
  and `#{@claude_state_at}` to its existing `list-panes -F` format string — **no
  new tmux call**. The `Pane` type gains optional `hookState?: string` and
  `hookAt?: number` (empty option → `undefined`).
- `classifyState` grows a hook-aware path (see Reconciliation). The existing
  pure-scrape signature stays for the no-hook branch and for existing tests.

### Reconciliation (in `buildRows` / `classifyState`)

Per pane, per tick:

1. **No `hookState`** (hooks not installed, or pane predates install) → today's
   pure-scrape `classifyState`. Unchanged behavior.
2. **`hookState` present → it is the base truth**, with two scraping corrections
   for the known hook staleness gaps:
   - Screen shows a **live timer / `esc to interrupt`** → force `busy` (corrects
     a stuck `waiting` after a permission was approved, since no hook re-arms
     `busy`).
   - `hookState === "busy"` but screen is **settled** (no timer, no frame diff
     across the tick) → downgrade to `idle` (corrects a missed `Stop` from a
     crash, `ctrl-c`, or `/clear`).
   - Otherwise trust `hookState`. This is the case that fixes permission-`waiting`
     that scraping gets wrong today.

### Idle timer & "fresh" glyph

- For hooked panes, `idleSince` comes straight from `@claude_state_at` (exact) —
  no transcript-mtime seeding. Un-hooked panes keep today's transcript-seeding
  path. Result: an already-idle hooked pane shows the correct elapsed immediately
  on TUI startup, better than today's mtime guess.
- `fresh`/green stays **witnessed-only**, derived from the existing cross-tick
  edge in `trackIdle`: prev `busy`/`waiting` → now `idle` ⇒ green "just finished".
  A `SessionStart`-idle appears with no prior busy ⇒ not green. No extra option is
  needed to tag the source — `trackIdle`'s existing prevState machinery already
  distinguishes a witnessed transition from an appears-already-idle pane. The
  transcript-mtime seeding shrinks to the no-hook branch.

## Hook installation

Five hooks, mapped in cc-tools vocabulary:

| Hook | Matcher | `cc-hook` arg | State |
|---|---|---|---|
| `UserPromptSubmit` | — | `busy` | busy |
| `Notification` | `permission_prompt` | `waiting` | waiting |
| `PreToolUse` | `AskUserQuestion` | `waiting` | waiting |
| `Stop` | — | `idle` | idle |
| `SessionStart` | — | `idle` | idle |

`SessionStart → idle` is the one addition over the reference's four: it clears
any stale `@claude_state` left by a prior Claude in a reused pane (stable
`pane_id`) and gives the TUI an authoritative starting point instead of relying
on the Q3 staleness correction. It does not earn the green glyph (not a witnessed
busy→idle edge).

Installation extends `bun run setup` (`scripts/install.ts`): after symlinking
`bin/*.ts`, it **idempotently merges** only cc-tools' entries into
`~/.claude/settings.json` — entries are identified by their command containing
`cc-hook`; existing user hooks are never clobbered; re-running is a no-op; it
prints what changed. The hook command points at the symlinked `cc-hook`. Hooks
load dynamically, so no Claude restart is needed; running sessions begin
reporting on their next event.

## Testing

Per the project's testing rules — never exercise send/idle paths against real
Claude sessions; use throwaway `cctest-*` panes running `cat`/`sh`.

- **`setPaneState` / option read-back**: set `@claude_state` on a `cctest-*` pane,
  assert `claudePanes()` surfaces `hookState`/`hookAt`.
- **Reconciliation precedence**: drive `classifyState`/`buildRows` as pure
  functions over synthetic `(hookState, capture)` pairs — assert the no-hook
  fallback, the timer→busy correction, the settled-busy→idle downgrade, and the
  trust-hook `waiting` case.
- **settings.json merge**: test as a pure function over a parsed JSON object
  (existing hooks preserved, cc-tools entries added once, second run a no-op). No
  global file writes in tests.

## Affected files

- `bin/cc-hook.ts` — new tool.
- `src/claude-tmux.ts` — `setPaneState`, `claudePanes` format + `Pane` fields,
  hook-aware `classifyState`.
- `bin/cc-status.ts` — `buildRows` reconciliation, `trackIdle`/idle-clock using
  `@claude_state_at` for hooked panes.
- `scripts/install.ts` — idempotent settings.json hook merge.
- `tests/claude-tmux.test.ts` — coverage above.
