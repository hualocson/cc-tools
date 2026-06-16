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

**tmux blocks `send-keys` from a read-only (`attach -r`) client — it errors "client
is read-only".** `detach-client` is read-only-safe (so q/Esc-to-detach works under
`-r`), but `send-keys` is not. A popup that needs to forward keystrokes into the pane
must attach **writable**; you can't have both a hard read-only guard and key forwarding.

**A grouped session (`new-session -t <orig>`) attached WRITABLE inside a
`display-popup` is a fully interactive view of a shared pane that doesn't disturb the
real client's window focus** (grouped sessions keep an independent active-window
pointer). Pin it with `select-window -t <grp>:<n>`; close by detaching (prefix `d`),
which lets the inner script `kill-session` and dismiss the popup.

## Terminal UI

**Flicker-free TUI loop: never `\x1b[2J` per frame.** Use cursor-home `\x1b[H` +
per-line clear-to-EOL `\x1b[K`, build the whole frame as one string wrapped in
synchronized-output (mode 2026, `\x1b[?2026h/l`), and write once. Restore the
terminal idempotently (`restored` flag) on *every* exit path (q, SIGINT/TERM/HUP,
`process.on('exit')`, uncaught throw). Diffing isn't worth it below ~interactive
refresh rates.

**Anchor ANSI coloring to a fixed-position cell, not a truncation-relative offset.**
The old `colorTail(line, n)` colored the last `n` cells, but after `truncate(line, cols)`
ate into that span on narrow terminals the color bled onto the wrong text. Moving the
state color to a fixed-left gutter glyph (`styleRow1`, always cell 0) made it
un-bleedable. Rule: if a colored segment can be truncated, color it before truncation
or anchor it to an edge that truncation never touches.

**Measure terminal line width with `Bun.stringWidth`, never `[...s].length`.** Emoji
(✅ 🎉) and CJK render as 2 cells but are 1 code point, so code-point math composes a
line one cell too wide and the terminal wraps the trailing char to a new row.
`Bun.stringWidth` returns true cell width and correctly keeps Nerd Font PUA glyphs /
box-drawing at 1 cell. See `355f3c8`.

**Nerd Font / PUA glyphs are usually supplementary-plane surrogate pairs, so
`String.indexOf`/`.slice`/`.length` mis-count terminal columns — count code points
instead (`[...str]`).** Column-alignment tests in cc-status broke when `●`/`◆` were
swapped for `U+F0AC4`/`U+F0A4F`: a one-cell glyph is two UTF-16 units. Fix was a
`col(s, needle)` helper (`[...s.slice(0, s.indexOf(needle))].length`) and `[...str]`
indexing. Production code was already correct because it pads via `fit`/`[...]`. See
commit `94728a5`.

**Under the Kitty keyboard protocol / xterm `modifyOtherKeys`, `Ctrl`+<letter> arrives
as an unparsed CSI sequence — Bun's readline reports `name:"undefined"`, `ctrl:false`,
no `str` — so naive `key.ctrl && key.name === "j"` checks silently miss.** Ghostty (and
other modern terminals) send `Ctrl-J` as `ESC[106;5u` (Kitty: `CSI codepoint;mods u`,
mods = `1 + bitmask`, Ctrl = `&4`) or `ESC[27;5;106~` (modifyOtherKeys), not the C0
byte `0x0a`. Plain keys and arrows still parse, so typing works while Ctrl-combos
appear dead. Fix: a pure `decodeKey()` that normalizes both forms back to
`{name, ctrl}` at the top of the key handler; legacy control bytes pass through. See
commit `a9c8b2f`.

**A tmux-side key plugin can swallow a TUI's keys before they reach the app — check
`tmux list-keys -T root <key>` before debugging the program.** cc-status's `Ctrl-j/k`
filter navigation did nothing because vim-tmux-navigator binds `C-h/j/k/l` in the root
table and only forwards them to processes whose `ps -o comm` matches `vim|view|fzf`;
cc-status is a `bun` process (and `process.title` can't change `ps comm` on macOS), so
tmux ran `select-pane` instead. No app-side decode can recover a key tmux never
delivers. Resolved outside the repo by setting `@vim_navigator_check` to also return
true when `#{window_name}` is the popup's pinned name (`cc-status`), so the navigator
forwards the keys there and behaves normally elsewhere.

**A persistent helper session masks code changes during development.** cc-status's
`prefix + u` popup runs `tmux new-session -A -s _ccstatus 'cc-status --popup'`; the `-A`
re-attaches to the long-lived process, so edits to `bin/cc-status.ts` look like no-ops
until `tmux kill-session -t _ccstatus` forces the next launch to load fresh on-disk code.

## Bun

**A file created via an editor Write has no execute bit**, so a symlinked CLI
entrypoint (`~/bin/foo` → `repo/foo.ts`) fails with "permission denied". Set `+x`
on the source and have the installer `chmod` linked tools.

## Refactoring

**A single source of truth for a derived quantity makes downstream changes free.**
`viewport`'s packing/scroll/sticky-header logic all route through one `itemHeight(d)`
helper. Changing grouped-child height from 2→1 lines was a one-line edit; the generic
helpers needed zero changes and only one hand-traced test required recomputation. When
several functions consume the same "how big is X" fact, funnel it through one helper.

## Claude Code internals

**A Claude transcript `.jsonl` is append-only but ends with rewritten meta singletons
(`last-prompt`, `ai-title`, `mode`), so the last line is frequently NOT a message.** A
tail parser must scan backward past unknown/meta entry types to find the last
`assistant`/`user` message. Hooks also receive `transcript_path` on stdin, which is the
clean way to map a tmux pane to its exact transcript (no cwd-based guessing). See
`d173377`, `6588415`.

**Slash commands and skills appear as `type:"user"` entries with string content holding
`<command-name>/foo</command-name>` and NO `promptSource` — they share the `undefined`
bucket with tool_results.** To surface only human prompts on a doing-line, gate on
`promptSource === "typed"|"queued"` OR (string content includes `<command-name>`);
tool_results are content arrays, so the string check excludes them. See commit `166f4da`.
