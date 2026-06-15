# cc-status `/` fuzzy filter — design

**Date:** 2026-06-15 · **Component:** `bin/cc-status.ts`

## Objective

Add an inline `/` search to the cc-status monitor: press `/` to drop into a
filter mode, type a query, and the session list narrows to fzf-style
fuzzy-subsequence matches in place, ranked best-first, while the 1s refresh keeps
running underneath. `Enter` jumps to the selected match; `Esc` clears. The filter
is **transient** — it clears on jump or `Esc`, never sticks.

No external `fzf` binary: the matching is implemented in-process (~15 lines of
pure code), preserving the tool's zero-dependency, live-monitor character.

## Decisions

- **Inline filter, not the external `fzf` binary.** Keeps the live monitor
  visible while searching and adds no runtime dependency. (fzf would take over
  the whole screen and disappear the live view.)
- **Match against stable identity fields only — label, session, branch, path.**
  The live doing/prompt text is deliberately excluded: it changes every refresh,
  so matching on it would make rows flicker in and out of the results as agent
  action text scrolls. Identity fields keep the filtered list steady.
- **Fuzzy subsequence matching, ranked.** fzf-style: `bp` matches `bp#704`. A
  score rewards contiguous runs and earlier/word-boundary matches so the best
  match parks under the cursor first.
- **Grouping is dropped during filter mode.** Ranking reorders rows, which breaks
  `buildDisplay`'s contiguous-by-session grouping. A flat ranked list is the
  natural shape for fzf-style results; grouping returns when the filter clears.
- **`Ctrl-J` / `Ctrl-K` move the cursor** within the results (plain `j`/`k` are
  swallowed by the query). Arrow keys also work. `Ctrl-J` arrives as `\n` and
  `Enter` as `\r`; the implementation must confirm Node's keypress events keep
  them distinct (`enter` vs `return`) so `Ctrl-J` never triggers the jump.
- **Transient filter.** Clears on jump or `Esc`, matching `less`/`vim` `/`-search
  muscle memory. No sticky state to manage or surface.
- **Matching logic is pure and tested; interactive wiring stays untested**, per
  the existing repo convention (the `onKey`/render loop is the "interactive loop
  (untested)" section).

## Components

### Pure functions (tested region of `bin/cc-status.ts`)

- `fuzzyScore(query: string, text: string): number | null`
  - Case-insensitive subsequence match. Returns `null` if `query` is not a
    subsequence of `text`; else a numeric score where higher = better.
  - Scoring rewards: contiguous matched runs, matches at the start / after a
    word boundary (`#`, `-`, `/`, `_`, space, digit↔alpha transition), and
    earlier overall position. Exact details are an implementation choice; the
    contract is "more intuitively-relevant matches score higher."
  - Empty query: caller handles passthrough (see `filterRows`); `fuzzyScore`
    itself may treat an empty query as score 0 (matches everything).

- `filterRows(rows: Row[], query: string): Row[]`
  - Empty/whitespace query → returns `rows` unchanged (preserves grouping order).
  - Else: for each row, take the **max** `fuzzyScore` across its `label`,
    `session`, branch, and path fields; drop rows scoring `null`; return the
    survivors sorted by score descending (stable for ties → original order).

### State

- `type Mode` gains `"filter"`.
- `state` gains `query: ""`.

### Wiring (untested interactive loop)

- **Enter filter:** in `list` mode, `/` → `mode = "filter"`, `query = ""`.
- **`onKey` filter branch:**
  - printable char (`str && !ctrl && !meta`) → `query += str`; re-park cursor.
  - `backspace` → `query = query.slice(0, -1)`; re-park cursor.
  - `Ctrl-J` / `down` → `moveCursor(+1)`; `Ctrl-K` / `up` → `moveCursor(-1)`,
    operating over the filtered list.
  - `return` (Enter) → `void jump()`, then `mode = "list"`, `query = ""`.
  - `escape` → `mode = "list"`, `query = ""`.
  - `Ctrl-C` → `shutdown(0)`.
- **Re-park cursor:** after the query changes (or a refresh removes the cursored
  pane), if `cursorPane` is not in the filtered results, set it to the top
  match's `paneId` (or `""` if no matches).

### Render & refresh

- `render()`: `const rows = state.mode === "filter" ? filterRows(state.rows, state.query) : state.rows;`
  feed `rows` to `buildDisplay`. `moveCursor` must also operate over the filtered
  list, so cursor math uses the same filtered array (extract a small
  `visibleRows()` helper used by both `render` and `moveCursor`).
- Footer in filter mode: a query line `/ <query>▮` plus `<n> matches`, mirroring
  the compose-mode footer shape. The scroll indicator still applies.
- `refresh()`: the cursor-fallback currently gated on `mode === "list"`
  (around line 840) extends to also cover `"filter"` — re-park on the top match
  when the cursored pane vanishes between ticks.

### Docs

- In-app `HELP` text and the list-mode footer hint gain:
  `/ search (Ctrl-J/K move · ↵ jump · Esc clear)`.

## Edge cases

- **No matches:** empty body, footer shows `0 matches`; `Enter` is a no-op
  (`jump()` finds no row); `Esc` returns to the full list.
- **A session filters down to one matched row:** `buildDisplay` already renders a
  lone-session group as a flat row, so no special handling — but since grouping
  is dropped in filter mode anyway, all results are flat regardless.
- **Cursored pane finishes / disappears mid-filter:** re-park logic moves the
  cursor to the new top match.
- **`/` typed while already in filter mode:** treated as a printable char and
  appended to the query (a literal `/` in a session/path is searchable).

## Testing

Pure unit tests (no tmux), added to `tests/`:

- `fuzzyScore`: subsequence hit returns a number; non-subsequence returns
  `null`; a contiguous/boundary match outscores a scattered one; empty query
  is permissive.
- `filterRows`: matches across each of label/session/branch/path; ranks
  best-first; empty query returns the input unchanged in original order; a
  non-matching query returns `[]`.

The `onKey`/render wiring follows the existing untested-interactive-loop
convention — never exercised against real Claude sessions.

## Out of scope

- The external `fzf` binary (explicitly rejected).
- Searching live doing/prompt text (explicitly excluded — flicker).
- Sticky/persistent filters.
- Filtering by state (busy/idle/waiting) — a possible future `f`-style toggle,
  not this change.
