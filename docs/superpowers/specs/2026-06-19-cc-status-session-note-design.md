# cc-status session note — design

**Date:** 2026-06-19
**Status:** approved, pre-implementation

## Goal

Attach a free-text **note** to a Claude session, visible in the cc-status list
and editable in `$EDITOR`. The note serves two purposes at once:

- a **glance-label** — a short reminder of what a session is for, read straight
  from the list when you come back to it;
- a **scratch area** — a possibly multi-line TODO list / backlog / next-steps,
  read and edited in full on demand.

## Non-goals

- **No `cc note` CLI.** Setting a note from outside the TUI, or one Claude
  leaving a note for another, is explicitly out of scope. This is purely the
  in-TUI `'` feature.
- No `$EDITOR`-independent in-TUI text editor. Editing happens in `$EDITOR`.

## Identity & storage

The hard part is *what a note is keyed to*. Two facts about the environment
drive the choice:

- A restart-stable key (session name, worktree path) is deliberately **not**
  unique per Claude instance — multiple windows in one session share the session
  name, multiple panes in one window share the path. Keying on those conflates
  notes exactly where we don't want it.
- The only handle that is always unique per live Claude is the **pane**
  (`pane_id`), and we already attach per-pane data this way (`@claude_state`).

So the design uses **two layers**:

### Layer 1 — live truth: per-pane tmux option `@cc_note`

The note lives as a pane option, exactly like `@claude_state`:

- **Write:** new `setPaneNote(paneId, text)` helper in `src/claude-tmux.ts`,
  next to `setPaneState` (src/claude-tmux.ts:471). One call:
  `tmux set-option -p -t <paneId> @cc_note <encoded text>`. Empty/cleared note
  sets it to the empty string.
- **Read:** add `#{@cc_note}` to the existing `list-panes -a -F` format string in
  `claudePanes()` (src/claude-tmux.ts:346–356), parsed (and decoded) into the
  `Pane` object alongside `hookState`/`transcript`.
- **Multi-line safety:** a note can be multi-line (a TODO list), but
  `list-panes -F` is tab-joined and newline-split, so a raw newline/tab in the
  value would corrupt parsing. The value is therefore stored **backslash-escaped**
  (`encodeNote`: `\` → `\\`, newline → `\n`, tab → `\t`) and decoded on read
  (`decodeNote`). The stored option is always single-line; the full multi-line
  note round-trips intact.

Because it is pane-scoped, every pane — every window, every session, same pwd or
not — gets an **independent** note for free. This is the answer to "multiple
sessions in one pwd" *and* "multiple windows in one pwd": different panes,
different notes, no conflation, no extra logic.

The one thing a pane option does not survive is the pane being killed (or tmux
server restart / reboot). That is what Layer 2 recovers.

### Layer 2 — best-effort restore: JSON file keyed by session name

A small JSON file (`~/.cache/cc-tools/notes.json`) maps **session name →**
**note text**.

- **On save:** after writing `@cc_note`, mirror the note under its
  `#{session_name}` in the JSON.
- **On refresh / restore:** when a pane has an empty `@cc_note` but its session
  name matches a saved note, restore it — re-stamp the pane option from the JSON
  so the live truth and display converge.

This recovers the common case (a deterministically-named session like `bp#704`
killed and relaunched comes back with its note). It is lossy only for the rare
"multiple windows in one session, then relaunch" case — the mirror holds one
note per session name, so per-window notes can't all be restored. That
degradation is acceptable: live behavior is always perfectly per-pane; only
cross-restart restore for genuinely-ambiguous same-session panes is best-effort.

### Data model

- Add `note?: string` to the `Pane` interface (src/claude-tmux.ts:14).
- Propagate it onto the computed `Row` in `buildRows()` (bin/cc-status.ts).

## Display

### Surface A — inline glance (always visible)

On rows that **have** a note, render, right after the SESSION label:

```
<noteGlyph> <first line of note, truncated to one line>
```

```
STATE       SESSION                         ctx    branch
●  idle     bp#704  󰠮 fix snap-cursor bug   12%    feat/snap ✚3
●  busy     bp#710  󰠮 next: wire hook…       8%    feat/hook
   ↳ (53s · esc to interrupt) refactoring classifyState
●  idle     710                              31%    main
```

- The glyph appears **only** on rows that have a note — no placeholder glyph, no
  padding, on noteless rows (e.g. `710` above stays clean).
- Preview is the note's **first line only**, truncated so it never wraps and
  never fights the dim doing-line on lines 2–3. A busy noted session shows both:
  note preview on line 1, doing-line below.
- Rendered dim/colored, placed right after the session label (natural reading
  order — it reads as a label on the session, which is what you scan for when
  you go back).

### Glyph

Add one entry to `GLYPHS` in `src/glyphs.ts` — a real **Nerd Font** codepoint
written as `\u{…}` with the codepoint noted in a trailing comment, per the
glyphs rule. Candidate: `\u{F082E}` (nf-md `note-text`, 󰠮); final pick confirmed
against the Nerd Font cheat sheet at implementation time. Never hard-code the
literal — reference `GLYPHS` everywhere, tests included. Note that column math
on the preview must count **code points** (`[...str]`), not UTF-16 units, since
the glyph is supplementary-plane.

### Surface B — full note via `$EDITOR`

A new key **`'`** (apostrophe) in **list mode** opens the cursor session's note
in `$EDITOR`. This is both the read view and the editor; the full multi-line
backlog is shown.

Mechanic — `tmux display-popup -E`, the existing `spawn()`/`compactKey()`
pattern (bin/cc-status.ts:1604, 1667), **not** a manual raw-mode suspend. The
popup is a separate tmux client that overlays the TUI and blocks until the editor
exits, so the main process's raw mode and timers are never touched:

1. **Stage the note:** write the current note text to a temp file (seeds the
   editor with the existing note).
2. **Run the editor in a blocking popup:**
   `tmux display-popup -E … sh -c '"${EDITOR:-vi}" "$1"' sh <tmpfile>`. The call
   `await`s until the popup closes; `$EDITOR` is expanded inside the popup shell,
   falling back to `vi`.
3. **Commit:** read the temp file back; `setPaneNote(paneId, text)` + JSON
   mirror. An **empty** file clears the note (`@cc_note` set to "", drop the
   session's JSON entry).
4. **Repaint:** `render()` over the popup residue with the new preview.

Failure modes the spec commits to handling:

- `$EDITOR` unset → fall back to `vi` (inside the popup shell).
- Editor wrote nothing (dismissed) → the seed file is still the current note, so
  it is re-saved unchanged (harmless); the note is not lost.
- Temp file cleaned up after read regardless of outcome.
- Because the popup is a separate client, no raw-mode/timer teardown-and-restore
  is needed — eliminating that whole class of bug from the original mechanic.

## Keybinding summary

- **`'`** (list mode) — open the cursor session's note in `$EDITOR`.
- Existing bindings unchanged (`m`/`n`/`c`/`x`/`/`/`q`, arrows, Enter).

## Testing

Per the repo testing notes (throwaway `cctest-*` panes; never exercise
send/idle paths against real Claude):

- **`setPaneNote` round-trip:** set a note on a `cctest-*` pane, read it back via
  `claudePanes()`, assert `Pane.note`.
- **JSON mirror + restore:** writing a note mirrors it under the session name;
  a pane with empty `@cc_note` but a matching session name restores from JSON.
- **Empty clears:** an empty note unsets the pane option and drops the JSON
  entry.
- **Render:** a row with a note shows the glyph + truncated first line; a row
  without a note shows neither glyph nor padding. Truncation counts code points.
- The `$EDITOR` shell-out itself is **manual** — do not automate spawning an
  interactive editor. Unit tests cover the pure save/restore/clear logic the
  shell-out calls into.
- All glyph assertions reference `GLYPHS`, never a hard-coded literal.

## Implementation surface (files touched)

- `src/glyphs.ts` — add the note glyph to `GLYPHS`.
- `src/claude-tmux.ts` — `note?` on `Pane`; `#{@cc_note}` in the `-F` format and
  its parse; `setPaneNote()` helper; the JSON mirror read/write/restore helpers
  (storage and tmux knowledge live in the shared library per CLAUDE.md, not in
  a tool).
- `bin/cc-status.ts` — `note` on `Row`; inline preview in `formatRow()`; the `'`
  key handler and the `$EDITOR` suspend/edit/resume routine; JSON
  mirror/restore wiring into the refresh path.
