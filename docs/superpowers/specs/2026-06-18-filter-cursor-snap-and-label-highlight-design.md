# Filter UX: cursor snap-to-top + matched-label highlight

**Date:** 2026-06-18
**Tool:** `cc-status`
**Status:** design approved, pending implementation plan

## Problem

`cc-status` already has a `/` fuzzy filter (`filterRows` + `fuzzyScore`), but two
things make searching feel worse than it should:

1. **Sticky cursor.** The cursor is pane-tracked (`state.cursorPane`), and
   `reparkCursor()` only moves it to the top match when the current pane falls
   *out* of the filtered set. While you type and the ranking re-sorts, the cursor
   stays parked on a now-lower-ranked row instead of following the best match.
2. **No visual tie between query and result.** Nothing shows *why* a row matched
   or which characters line up with what you typed.

This spec snaps the cursor to the best match on each query change, and highlights
the matched subsequence in the session label.

## Scope

- Cursor snaps to the top match on every non-empty query mutation (typed char or
  backspace). Empty query / entering filter mode leaves the cursor where it is.
- Highlight the matched subsequence **only in the visible SESSION/label column**,
  recomputed against the *displayed* (possibly truncated) label string.
- Color: Catppuccin Peach, bold.

### Out of scope (deliberately punted)

- Highlighting hidden match fields (path) or the compact-row branch/git tail —
  label only.
- Biasing truncation to keep matched chars on screen. Middle-truncation can hide
  matched chars; those simply don't highlight.
- Any change to grouped/list-mode rendering. Filter mode is always a flat ranked
  list (`render()` maps every visible row to `{ grouped: false }`), so only the
  non-grouped `formatRow` path is touched.

## Behavior

### Cursor snap-to-top

Add `snapCursorTop()`:

- If `state.query` is non-empty: `state.cursorPane = visibleRows()[0]?.paneId ?? ""`.
- If empty: fall back to `reparkCursor()` (keep the cursor on its pane if still
  visible; otherwise park on `vis[0]`).

Call `snapCursorTop()` in place of the current `reparkCursor()` calls in the
filter-mode input dispatch — both the printable-char append branch and the
backspace branch.

Resulting semantics:

| Action | Cursor |
| --- | --- |
| Enter filter mode (`/`, empty query) | unchanged |
| Type a char (query non-empty) | snaps to top match |
| Backspace to non-empty query | snaps to top match |
| Backspace to empty query | repark (keep if still visible) |
| Ctrl-J / Ctrl-K / ↑ / ↓ | manual move, holds until next keystroke |
| Next keystroke after a manual move | snaps to top match again |

### Label highlight

1. **`matchPositions(query, text): number[] | null`** — pure helper. Same greedy
   left-to-right subsequence walk as `fuzzyScore`, but returns the matched
   **code-point** indices into `text`, or `null` when `query` is not a
   subsequence. Empty query returns `[]` (nothing to highlight). Lives beside
   `fuzzyScore`.

2. **`HIGHLIGHT_FG`** — new color constant beside `SELECT_BG`:
   `"\x1b[1;38;2;250;179;135m"` (bold + Catppuccin Peach `#fab387`, truecolor).
   Per project rule, a named constant, never a scattered literal. Matched runs
   open with `HIGHLIGHT_FG` and close with `\x1b[0m` — exactly like the existing
   STATE/ctx/PR ranges in `styleRow1`. The SESSION label is rendered at default
   weight (`styleRow1` leaves it uncolored), so there is no state-color
   foreground in the label region to preserve, and `highlightRow` already
   re-asserts `SELECT_BG` after every `\x1b[0m`, so a cursored highlighted row
   keeps its stripe with no extra handling.

3. **`formatRow` gains an optional `query` param**, threaded from `renderFrame`
   (which already receives the data it needs from `render()`). When `query` is
   set and non-empty, in the non-grouped path:
   - Run `matchPositions(query, name)` against the **displayed** `name` (after
     `fitSessionLabel` + `trimEnd`).
   - Offset matched indices by the name's start column (`STATE_W + markerW`) to
     get row-line code-point positions.
   - Paint each matched run via the existing positional overpaint mechanism
     (`styleRow1` already overpaints code-point ranges for the ctx slot and PR
     fragment — extend it to accept highlight spans).
   - Each Peach run opens with `HIGHLIGHT_FG` and closes with `\x1b[0m`, nesting
     in `styleRow1`'s single code-point pass alongside the (disjoint) STATE, ctx,
     and PR ranges.

   Grouped callers and list mode pass no `query` and are unaffected.

## Rendering rationale

`formatRow` keeps `l1plain` as plain text and applies all color *positionally*
afterward, precisely so the `fit`/`truncate` width math (which counts code
points, including ANSI escape chars) stays correct. The highlight follows that
grain rather than fighting it:

- **Rejected:** post-processing the finished ANSI line — re-finding the name
  region inside an escape-laden string is exactly the surrogate/escape miscount
  the project warns against.
- **Rejected:** baking ANSI into `name` before composition — breaks every
  downstream width calc.

## Testing

- `matchPositions` — direct unit tests: subsequence hit returns ascending
  code-point indices; miss returns `null`; empty query returns `[]`; a
  surrogate-pair-bearing label indexes by code point, not UTF-16 unit; multi-run
  (non-contiguous) match.
- `formatRow` with a `query` — asserts the `HIGHLIGHT_FG` escape wraps the
  matched code points in the rendered label, an unmatched label carries no
  highlight escape, and a cursored (selected) matched row keeps both the
  `SELECT_BG` stripe and the Peach run (foreground-only reset preserves the
  background).
- Cursor snap is covered by the existing idle-safe unit harness — assert
  `snapCursorTop()` moves `cursorPane` to `visibleRows()[0]` for a non-empty
  query and leaves it for an empty one. No `send`/`--if-idle` against real
  sessions.
