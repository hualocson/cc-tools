# LEARNINGS

Durable cross-session lessons. Append-only; reviewed before merging.

## tmux

**`tmux send-keys -t <session>` only reaches the session's active pane, so a
Claude must be identified by `pane_id`, not session name.** Multiple Claudes in
one session (split panes / windows) are otherwise unreachable or mis-targeted.
Discover panes with `list-panes -a` carrying `#{pane_id}` + `#{window_index}`.

**A grouped session (`tmux new-session -t <orig>`) shares the window list but
keeps an independent active-window pointer**, so you can pin it to a specific
window and attach read-only without disturbing the user's real client — the basis
for a live read-only pane preview in a `display-popup`. Verified on tmux 3.6a.

## Terminal UI

**Flicker-free TUI loop: never `\x1b[2J` per frame.** Use cursor-home `\x1b[H` +
per-line clear-to-EOL `\x1b[K`, build the whole frame as one string wrapped in
synchronized-output (mode 2026, `\x1b[?2026h/l`), and write once. Restore the
terminal idempotently (`restored` flag) on *every* exit path (q, SIGINT/TERM/HUP,
`process.on('exit')`, uncaught throw). Diffing isn't worth it below ~interactive
refresh rates.

## Bun

**A file created via an editor Write has no execute bit**, so a symlinked CLI
entrypoint (`~/bin/foo` → `repo/foo.ts`) fails with "permission denied". Set `+x`
on the source and have the installer `chmod` linked tools.
