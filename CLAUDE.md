# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

CLI tools for orchestrating **Claude Code instances running in tmux sessions** —
listing which panes are live, and messaging one Claude from another. TypeScript
run directly by [Bun](https://bun.sh); no build step, no dependencies, no
compiled artifacts.

## Commands

```sh
bun test                        # full suite (needs tmux; spins up throwaway cctest-* sessions)
bun test -t "resolveTarget"     # run tests matching a name
bun run setup                   # symlink bin/*.ts into ~/bin as cc, cc-msg
bun run setup ~/.local/bin      # ...or another PATH dir
bun bin/cc-msg.ts ls            # run a tool straight from source (no install needed)
```

There is no build or lint step.

## Architecture

Three layers, each in its own place. Understanding the split is the key to
working here:

- **`src/claude-tmux.ts`** — the shared library, and where all the tmux/TUI
  knowledge lives. Every tool imports it. Fix bugs and add reusable primitives
  here, not in individual tools. Exports: `tmux`, `requireTmux`, `isClaudeCmd`,
  `claudePanes`, `selfSession`, `resolveTarget`, `paneIsIdle`, `ccPaste`, and the
  `CcError` class.
- **`bin/cc-<name>.ts`** — thin per-tool CLIs (`#!/usr/bin/env bun`). A tool owns
  only argument parsing and command dispatch; all tmux interaction goes through
  the library. `cc-msg.ts` is the reference implementation.
- **`bin/cc.ts`** — a git-style dispatcher. `cc <name>` spawns `bin/cc-<name>.ts`;
  `cc help` lists tools by scanning `bin/` for `cc-*.ts`. There is **no
  registry** — adding a tool is dropping a file in `bin/`, never editing the
  dispatcher.

### Conventions that make the layers work

- **Symlinks + imports.** `scripts/install.ts` symlinks `bin/*.ts` into `~/bin`.
  Bun resolves a symlinked entrypoint to its real path *before* resolving
  imports, so `import "../src/claude-tmux.ts"` works when run via `~/bin/cc-msg`
  with no path gymnastics. (The bash predecessor needed an explicit symlink-walk;
  Bun removes that.) The installer uses `rmSync(link, { force: true })` so a
  dangling/old link is replaced cleanly.
- **`CcError` is the user-error channel.** Library functions `throw new CcError(msg)`
  for expected failures (no match, ambiguous target, no tmux). Each tool sets
  `PROG`, defines `die`, and ends with `requireTmux().then(main).catch(e => { if
  (e instanceof CcError) die(e.message); throw e; })`. Non-`CcError` throws
  surface as real stack traces.
- **`cc help` descriptions** come from each tool's first header comment line
  containing an em-dash: `// cc-<name> — <description>`. Preserve that shape.
- **tmux calls use `tmux(args[])`** — a `Bun.spawn` wrapper passing argv as an
  array, so session names with `#`/`%`/spaces need no shell quoting. Pass stdin
  via `{ input }` (used for `load-buffer -` in `ccPaste`). Prefer adding a call
  here over spawning tmux ad hoc.
- **Display icons live only in `src/glyphs.ts`** — the `GLYPHS` object is the one
  source of truth for every icon the cc-* tools render (STATE column, git cluster,
  selection marker, prompt glyph, spinner, scroll arrows). Never hard-code a glyph
  literal in a tool, the library, or a test; import `GLYPHS` and reference it
  (tests too, so an icon change is a one-line edit that the suite tracks). New or
  changed icons MUST be picked from the **Nerd Font** cheat sheet
  (<https://www.nerdfonts.com/cheat-sheet>) and written as a `\u{…}` escape with
  the codepoint noted in a trailing comment — they only render with a Nerd Font.
  Note: most Nerd Font glyphs are supplementary-plane (surrogate pairs), so column
  math must count **code points** (`[...str]`), never `String.indexOf` /
  `.length`, which count UTF-16 units and over-count the lead by one.

### tmux/TUI knowledge encoded in the library (don't relearn it)

- **Claude detection** is by `pane_current_command` matching `^\d+\.\d+\.\d+$`
  (e.g. `2.1.170`) — Claude renames its process to its version; shells report
  `zsh`/`bash`. All discovery is global to the **local** tmux server, via the
  single `claudePanes()` spine (`{session, paneId, cmd, title, path}` per pane).
- **Delivery** (`ccPaste`) is `load-buffer` → `paste-buffer` → a capture-pane
  settle loop → `send-keys Enter`. Plain `send-keys <text>` mangles multi-line
  input, and the settle loop exists because the TUI buffers paste asynchronously
  — an Enter in the same tick races ahead of the flush. `submit=false` skips the
  Enter (stages text without sending).
- **Idle detection** (`paneIsIdle`): a target is *busy* if its visible pane shows
  a live working line (a parenthesised elapsed timer like `(53s · ` or the `esc
  to interrupt` hint), or if the screen changes across a 0.6s diff. Biased toward
  "busy" — a false "busy" only skips a send, but a false "idle" injects into a
  generating agent. Also treats a **blocking prompt** (a numbered `❯ 1. Yes` menu
  or a "Do you want to proceed?" phrase, via `isWaitingPrompt`) as *not idle* — a
  paste can't answer a menu. The monitor surfaces this as a distinct `waiting`
  state; `classifyState` returns `busy`/`waiting`/`idle` and `cc-status` adds an
  `unknown` first-frame placeholder.
- **Hook-sourced state** is the source of truth for a pane's busy/waiting/idle
  edge. `cc-hook <state>` (wired into `~/.claude/settings.json` by `bun run setup`)
  stamps `@claude_state` + `@claude_state_at` on `$TMUX_PANE`; `claudePanes()`
  reads them back in its `list-panes -F` call (`hookState`/`hookAt` per pane).
  `reconcileState` treats the hook as base truth with two scraping corrections (a
  visible timer/`esc to interrupt` → busy; a hook `busy` over a settled screen →
  idle) and falls back to `classifyState` for un-hooked panes. The idle clock
  seeds from the exact `@claude_state_at`; transcript-mtime seeding is now the
  no-hook fallback only, and the green "just finished" glyph stays witnessed-only.
- **Target resolution** (`resolveTarget`) order: exact session name → lookup-key
  prefix (`bp#704`) → unique substring → worktree-path fallback, which maps an
  off-convention session (a bare `710` living in `~/.worktrees/bp/710`) back to
  its `bp#710` lookup key. Mirrors the session-naming model of the sibling
  `~/agent-workspace` orchestrator (`<alias>#<number>--<branch>`).

## Testing notes

`tests/claude-tmux.test.ts` (bun:test) creates `cctest-*` sessions running
`cat`/`sh` (never detected as Claude, so they don't pollute discovery), exercises
the library, and kills them in `afterAll`. **Never test `send`/`--if-idle`
against real Claude sessions** — a misjudged target injects a prompt into a live
agent. The unit tests already cover the idle-vs-busy and submit paths.
