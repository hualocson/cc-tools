# cc-tools

Small CLI tools for orchestrating **Claude Code instances running in tmux
sessions** — discovering which panes are live, and messaging one Claude from
another (e.g. a worktree session telling a peer "your dependency just merged").

Written in TypeScript, run with [Bun](https://bun.sh) — no build step, no
dependencies. Built to grow: tools share one library and a git-style
dispatcher, so adding a new tool is *just dropping a file in `bin/`*.

## Layout

```
bin/
  cc.ts          git-style dispatcher: `cc <name>` runs cc-<name>; `cc help` lists all
  cc-msg.ts      discover + message Claude Code sessions (ls / send / resolve)
  cc-status.ts   live monitor + control center (idle/busy, jump, message)
src/
  claude-tmux.ts shared library: detection, resolution, idle-check, delivery
tests/
  claude-tmux.test.ts  bun test suite (creates throwaway tmux sessions)
scripts/
  install.ts     symlink bin/* into a PATH dir (default ~/bin)
```

## Install

```sh
bun run setup            # symlinks bin/*.ts into ~/bin as `cc`, `cc-msg`
bun run setup ~/.local/bin   # ...or another PATH dir
```

Symlinks, not copies — edits here are live immediately. Bun resolves the
symlink to the real file before resolving imports, so the tools find `src/`
with no extra wiring. (`bun link` also works if you prefer `~/.bun/bin`.)

## Changing a tool later

`~/bin/cc-msg` is a **symlink** to `bin/cc-msg.ts` in this repo, so running
`cc-msg` executes the repo file directly. **Edit the source → the next run uses
the new code. There is no reinstall step.**

```sh
cd ~/workspace/cc-tools
# edit bin/cc-msg.ts (CLI/flags) or src/claude-tmux.ts (shared logic)
bun test                 # verify
cc-msg ...               # already running the new version
git commit -am "…"       # optional: keep history
```

Re-run `bun run setup` **only** when the symlinks themselves need (re)creating —
i.e. you added a new tool (`bin/cc-<name>.ts`), set up a new machine, or moved
this repo (the links are absolute paths and would dangle). `setup` replaces
dangling/old links cleanly. Changing existing code never needs it.

## Usage

```sh
cc-msg ls                                    # list live Claude Code panes
cc-msg send bp#710 "rebased — pull please"   # paste + Enter into that session
cc-msg send --if-idle --wait 120 bp#710 "…"  # wait up to 2m for it to go idle
cc-msg send --no-submit bp#710 "draft …"     # stage text, don't press Enter
cc msg send bp#710 "hi"                        # same thing, via the dispatcher

cc-status                                    # live monitor of all Claude panes
cc-status --interval 5                       # refresh every 5s
# in the monitor: ↑/↓ select · Enter preview (live popup) · g jump · m message · q quit
```

A pane is detected as Claude when its `pane_current_command` is a version
string (e.g. `2.1.170`); shells report `zsh`/`bash` and are ignored. Targets
resolve by exact session name → lookup-key prefix (`bp#710`) → unique substring
→ worktree-path fallback (`bp#710` finds a bare session named `710` in
`~/.worktrees/bp/710`). See `cc-msg help` for the full surface.

Each Claude is identified by its tmux **pane**, so multiple Claudes in one
session (split panes or several windows) are handled individually: `cc-status`
groups them under a bold session header (`bp#710  (2 · 1 busy)`) with each pane
as an indented `w<n>` child row, and selects, jumps to, and messages the chosen
pane. `cc-msg send` refuses an
ambiguous session and lists the panes, so you target the exact one by its
pane id (`cc-msg send %395 "…"`).

In the live monitor, `Enter` opens a read-only popup of the selected Claude's
pane — its real session, live, in a `tmux display-popup`; `q`/`Esc` closes it —
and `g` switches your client to that pane.

## Adding a tool

1. Create `bin/cc-<name>.ts` (with `#!/usr/bin/env bun`). Keep the header line
   `// cc-<name> — one-line description` so `cc help` can show it.
2. Import the library and dispatch:
   ```ts
   #!/usr/bin/env bun
   import { CcError, requireTmux, resolveTarget /* … */ } from "../src/claude-tmux.ts";
   const PROG = "cc-<name>";
   const die = (m: string): never => { console.error(`${PROG}: ${m}`); process.exit(1); };
   requireTmux().then(main).catch((e) => { if (e instanceof CcError) die(e.message); throw e; });
   ```
3. Use the shared API; re-run `bun run setup` to link the new tool.

### Library API (`src/claude-tmux.ts`)

| Export | Returns |
|---|---|
| `requireTmux()` | throws `CcError` unless tmux is installed and a server is running |
| `isClaudeCmd(cmd)` | `true` if `cmd` looks like a Claude version string |
| `claudePanes()` | `Pane[]` (`{session, paneId, cmd, title, path}`) for Claude panes |
| `selfSession()` | the session name the tool was invoked from |
| `resolveTarget(str)` | a single session name / `%pane-id`; throws on no-match/ambiguity |
| `paneIsIdle(target)` | `true` if the target Claude is at its prompt (not generating) |
| `ccPaste(dest, msg, submit?)` | paste `msg`; `submit` (default `true`) presses Enter |
| `tmux(args, {input?})` | low-level `Bun.spawn` wrapper → `{stdout, code}` |

`CcError` is the user-facing error channel: library functions throw it, tools
catch it and print `<prog>: <message>`.

## Tests

```sh
bun test
```

Needs tmux. Spins up short-lived `cctest-*` sessions to exercise detection,
delivery (submit on/off), idle-vs-busy classification, and target resolution,
then cleans them up. (The suite never touches real Claude sessions — neither
should manual tests of `send`.)

Editor type hints: `bun add -d @types/bun` (not required to run).
