# cc-status preview transcript mode — design

**Date:** 2026-06-12 · **Branch:** `main` · **Component:** `cc-status` live preview popup

## Objective

Let the user drive a watched Claude's **transcript view** from inside the
`cc-status` live preview popup. Press `o` to open Claude Code's transcript
(`Ctrl+O`) and switch the popup into a full key-forwarding mode; navigate it with
Claude's own keys (j/k scroll, `/` search, `g`/`G`, PageUp/Dn, …); press `Esc` to
close the transcript and return to the read-only watch view.

## Background

The preview popup (`livePreview` / `previewPopupArgs` in `src/claude-tmux.ts`) is a
throwaway **grouped** tmux session pinned to the watched pane's window and attached
**read-only** (`tmux attach -r`). A `ccpreview` key-table makes `q`/`Esc` detach;
all other keys are inert. The grouped session shares the watched pane's PTY, so
anything rendered by Claude (including its transcript view) is the *same* output
the real user sees.

Two facts drive the mechanics:

1. **The transcript toggle is shared.** Claude Code renders to one PTY. Sending
   `Ctrl+O` toggles the transcript on *both* the popup and the watched user's own
   screen. This is accepted — there is no per-viewer rendering with one process.
2. **Only tmux's `root` key-table passes unbound keys to the pane.** A custom
   key-table drops keys it does not bind. So "forward all keys" under a custom
   table means *explicitly binding* each forwarded key to `send-keys`.
   `send-keys` injects into the pane and works under `attach -r` — exactly how the
   existing `q → detach-client` binding already fires in read-only mode.

## Decisions

- **`o` enters, `Esc` exits** (not a single toggle key). The reserved exit key
  must be **non-printable**: if it were `o`, the user could not type any word
  containing `o` into Claude's transcript search. `o` entering is safe because
  watch mode is read-only — there is nothing to type into.
- **Read-only attach is preserved.** Forwarding is done with generated
  `send-keys` bindings in a custom key-table, not by dropping `-r`. This keeps the
  validated safety model (watch mode cannot type into the watched Claude) and the
  clean two-way toggle, with no detach/re-attach flicker.
  - Rejected: writable + `root` passthrough (fuzzier read-only safety, no clean
    toggle-back); re-attach loop (toggle flicker, most complex).
- **Ctrl combos are forwarded** in v1 (user accepts that `C-c` could interrupt the
  watched Claude). Skip the Ctrl aliases that collide with already-bound special
  keys: `C-[`(=Esc, reserved), `C-m`(=Enter), `C-i`(=Tab), `C-h`(=Backspace).
- **Claude's view is restored on exit.** `Ctrl+O` is sent on both enter and exit,
  so leaving transcript mode returns the watched user to the normal view.

## Behaviour

Two sub-modes inside the one popup, toggled via the popup session's `key-table`
option:

| Mode | Key-table | Keys |
| --- | --- | --- |
| **Watch** (default, unchanged) | `ccpreview` | `q`/`Esc` → close popup. `o` → `send-keys C-o` then `set-option key-table ccpreview-t`. |
| **Transcript** | `ccpreview-t` | Every forwarded key → `send-keys <key>` into the pane. `Esc` → `send-keys C-o` then `set-option key-table ccpreview` (restore + back to Watch). |

`set-option key-table` (not the one-shot `switch-client -T`, which reverts after a
single key) makes the mode persist, and it targets the throwaway popup session
only, so the real user's client is never touched.

### Forwarded key set (`ccpreview-t`)

- Printable ASCII `0x20`–`0x7E` (Space through `~`), including `o` and `q`.
- `Enter`, `Tab`, `BSpace`, `Up`, `Down`, `Left`, `Right`, `PageUp`, `PageDown`,
  `Home`, `End`.
- `C-a`…`C-z` **except** `C-[`, `C-m`, `C-i`, `C-h` (special-key aliases) and with
  `C-o` included (forwarding a manual `C-o` is allowed).
- **Reserved, not forwarded:** `Escape`.

## Architecture / code surface

Changes are almost entirely in `src/claude-tmux.ts`:

- **New pure helper `transcriptKeytableBindings(): string[][]`** — returns the
  list of `bind-key` argv arrays for the `ccpreview-t` table plus the two toggle
  bindings (`o` in `ccpreview`, `Escape` in `ccpreview-t`). Pure and
  unit-testable, mirroring `previewPopupArgs`. Argv-array form (not a command
  string) so keys like `;` `'` `"` need no quoting — the same reason the library
  wraps tmux in `tmux(args[])`.
- **`ensurePreviewKeytable` extended** — keep the existing `ccpreview` `q`/`Esc`
  bindings, add the `o` enter-binding, and apply every argv from
  `transcriptKeytableBindings()`. Still idempotent.
- **`previewPopupArgs`, `livePreview`, the inner popup script — unchanged.** The
  popup still starts in the `ccpreview` table.
- **`bin/cc-status.ts`** — only the `HELP` text and the preview-related footer/help
  hint updated to mention `o` (open transcript) / `Esc` (back).

`send-keys` in the bindings uses no `-t`, so it targets the grouped session's
active pane = the previewed pane. Safe because Claude panes occupy the whole
window and multi-Claude sessions use separate windows (per the session-grouping
design), never splits — so the active pane is always the watched Claude.

## Edge cases

- **Manual `C-o` inside transcript mode** is forwarded, so the user can desync the
  enter/exit `C-o` parity by one. Recoverable: press `o`/`Esc` again. Acceptable
  for v1.
- **`C-c` forwarded** can interrupt the watched Claude — accepted by the user.
- **Exit always restores:** the only way to detach is from Watch mode (`q`/`Esc`),
  and the only route from Transcript back to Watch (`Esc`) sends `C-o` first, so
  the watched Claude is never left stuck in transcript view by a normal close.

## Testing

- Unit-test `transcriptKeytableBindings()`: the forward set is complete; `Escape`
  is reserved (absent from the send set); the four Ctrl aliases are excluded; the
  `o` and `Escape` toggle bindings send `C-o` and switch to the correct table.
- The interactive popup remains manually validated (TUI), consistent with the rest
  of `cc-status`.

## Out of scope (YAGNI)

- Per-viewer / non-shared transcript (impossible with one PTY).
- Reading Claude's session JSONL to render an independent transcript.
- A cc-status status-line indicator for "in transcript mode" — Claude's own
  visible transcript view is the indicator.
