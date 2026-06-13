# cc-status: scrollable viewport with a cursor-following window

**Date:** 2026-06-13
**Status:** Approved design (pre-implementation)
**Component:** `cc-status` (`bin/cc-status.ts`)

## Problem

`cc-status` renders the entire table on every frame with no awareness of how
tall the terminal is. `renderFrame` (`bin/cc-status.ts:223`) reads terminal
**width** (`OUT.columns`, line 453) but **never** reads terminal **height**
(`OUT.rows` is referenced nowhere). It builds one line per display item and
emits all of them between a cursor-home and a clear-to-end-of-screen.

The whole no-flicker scheme depends on one invariant: `\x1b[H` (home) must land
on the same absolute screen cell every frame so each frame overwrites the
previous in place. That holds **only while the frame fits the viewport**. Once
the number of lines (column header + body rows + group headers + blank +
footer) exceeds the terminal height, three failures compound:

1. **The top of the list — including the `SESSION/STATE/VER/TITLE` column
   header — scrolls off and is unreachable.** Rows are sorted by session name,
   so the alphabetically-first sessions silently disappear.
2. **Navigation goes blind.** `moveCursor` (`bin/cc-status.ts:513`) walks
   `cursorPane` through *all* of `state.rows`, including rows scrolled
   off-screen. Nothing scrolls the view to follow the cursor, so `j`/`k` moves
   an invisible selection and `Enter`/`m`/`g` then act on a row you cannot see.
3. **Scroll churn every tick.** Writing more lines than fit force-scrolls the
   terminal inside each 1s frame, pinning the visible window to the bottom slice
   of the table.

There is also a latent boundary bug: `renderFrame` appends `\x1b[K\r\n` after
**every** line including the last. A newline written in the bottom-right cell
scrolls the terminal, so the frame misbehaves even when it *exactly* fills the
height.

This is the standard alternate-screen-TUI failure. The fix is a **viewport**:
render only the slice that fits and keep the cursor inside it.

## Goal

Render only the slice of the table that fits the terminal, with a window that
follows the cursor (keeping a row of context past it), frozen column-header and
footer chrome, sticky group headers so grouped child rows never lose their
session context, and a scroll-position indicator. The monitor stays correct and
navigable at any session count and any terminal height.

## Non-goals

- Jump-to-next-`waiting`, filtering, and sorting are **separate features** that
  build on this viewport; they are out of scope here.
- The compose buffer is not independently scrolled. An extremely long composed
  message can still exceed the screen; `bodyHeight` simply clamps to 1 in that
  degenerate case. Rare in practice; noted for a later iteration.

## Design

### Operate on `DisplayLine[]`, not `Row[]`

The slice and the cursor location are computed over the output of
`buildDisplay(rows)` — the `DisplayLine[]` that already interleaves session-group
headers with rows — because display lines are what we render and slice. The
selectable `Row[]`, `moveCursor`, `cursorPane`, `jump`, `preview`, and `send`
are unchanged; the cursor remains keyed by `paneId`.

### Frozen chrome + scrollable body

`render()` reads `OUT.rows ?? 24` to compute the body height — mirroring how it
already reads `OUT.columns ?? 80` for width — runs the viewport math, and passes
the pre-sliced `visible` lines to `renderFrame`. The resize handler
(`bin/cc-status.ts:410`) already re-renders, and `render()` reads `OUT.rows`
fresh each call, so resizing recomputes the viewport for free.

The frame splits into fixed chrome (always on screen) and a scrollable body:

```
row 1              SESSION  STATE  VER  TITLE      ← frozen column header
rows 2 .. 1+B      <scrollable body: B lines>      ← the viewport slice
                   (blank)                           ← chrome
                   <footer lines>                    ← chrome
```

The body height is:

```
B = max(1, termRows − 1 (column header) − 1 (blank) − footer.length)
```

`footer.length` is taken from the actual `footer()` array each frame, so
compose/confirm modes (which add lines) shrink the body correctly.

**Bottom-right newline fix:** `renderFrame` no longer appends `\r\n` after the
final emitted line. With the trailing newline dropped, a frame whose total line
count equals `termRows` no longer scrolls the terminal.

### `viewport()` — the pure function

A new exported, unit-tested pure function in `bin/cc-status.ts`:

```ts
export function viewport(
  display: DisplayLine[],
  cursorIdx: number,   // index of the selected row within display (−1 if none)
  bodyHeight: number,  // B above; caller guarantees ≥ 1
  prevScrollTop: number,
  margin: number,      // scrolloff; SCROLLOFF = 1
): { scrollTop: number; visible: DisplayLine[] }
```

**Scroll-follow (scrolloff margin).** Starting from `prevScrollTop`, adjust so
the cursor stays `margin` rows inside the window:

- if `cursorIdx < scrollTop + margin` → `scrollTop = cursorIdx − margin`
- if `cursorIdx > scrollTop + bodyHeight − 1 − margin`
  → `scrollTop = cursorIdx − bodyHeight + 1 + margin`
- then clamp `scrollTop` to `[0, max(0, display.length − bodyHeight)]`.

This makes the view scroll a row *before* the cursor reaches the edge, so the
next row is always visible. Because `scrollTop` is persisted (see below), the
window only moves when the cursor moves or the list changes — not on every
refresh tick.

**Tiny-window guard.** When `bodyHeight` is small the two margin constraints can
fight (no `scrollTop` satisfies both). The effective margin degrades to
`min(margin, floor((bodyHeight − 1) / 2))` so the function always resolves.

**`cursorIdx = −1`** (empty list / no selection) is treated as cursor at 0 for
clamp purposes; with an empty list `display.length` is 0 and `scrollTop` clamps
to 0.

**Sticky header.** After `scrollTop` is settled, inspect `display[scrollTop]`:

- If it is a *grouped child* (`kind:"row"`, `grouped:true`) whose
  `kind:"header"` has scrolled above the window, find the nearest preceding
  header (scan backward — `buildDisplay` emits a header immediately followed by
  its contiguous children, so the nearest preceding header is the right one) and
  **prepend it** as the first visible line. It consumes one body line:
  `visible = [stickyHeader, ...display.slice(scrollTop, scrollTop + bodyHeight − 1)]`.
- Otherwise `visible = display.slice(scrollTop, scrollTop + bodyHeight)`.

A flat row or a visible `kind:"header"` at `display[scrollTop]` needs no sticky
header.

### Persisted scroll state

`state` gains `scrollTop: number` (initialized 0). `render()`:

1. builds `display = buildDisplay(state.rows)`,
2. computes `cursorIdx` = index in `display` of the row whose
   `row.paneId === state.cursorPane` (−1 if none),
3. computes `bodyHeight` from `OUT.rows` and the footer length,
4. calls `viewport(display, cursorIdx, bodyHeight, state.scrollTop, SCROLLOFF)`,
5. writes back `state.scrollTop` and renders `visible`.

`renderFrame` renders the `visible` slice (already including any sticky header)
instead of iterating all display lines. List shrink/growth is handled entirely
by the clamp in `viewport()`; no separate reset is needed.

### Scroll indicator

When `display.length > bodyHeight`, append a compact position read-out to the
footer status line, e.g. `· 12–28/40 ▲▼` (1-based first/last visible row indices
over the total). It is placed in the footer rather than the fixed-width column
header to avoid disturbing column alignment, and is omitted entirely when the
whole list fits.

## Components touched

- **`bin/cc-status.ts`**
  - New exported pure fn `viewport(...)` (the slice + scroll-follow + sticky
    header logic).
  - `render()` owns the orchestration: it builds `display = buildDisplay(rows)`,
    computes `cursorIdx` and `bodyHeight`, calls `viewport(...)`, writes back
    `state.scrollTop`, and passes the resulting `visible: DisplayLine[]` to
    `renderFrame`.
  - `renderFrame(visible, cursorPane, cols, footer)` becomes a thin renderer of
    an already-sliced `DisplayLine[]`: it no longer takes `Row[]`, no longer
    calls `buildDisplay`, and takes no `termRows` (the slicing already happened
    in `render()`). It still receives `cursorPane` to style the selected line,
    and it drops the trailing `\r\n` on the last emitted line.
  - `render()` — passes `OUT.rows ?? 24`.
  - `state` — add `scrollTop: number`.
  - `footer()` — append the scroll indicator when scrolled.
  - New constant `SCROLLOFF = 1`.
- **No change** to `src/claude-tmux.ts`, `buildRows`, `buildDisplay`,
  `moveCursor`, `jump`, `preview`, `send`, or the key handling. Selection and
  delivery semantics are untouched.

## Testing

`viewport()` is pure and fully unit-testable in `tests/` next to the existing
`buildDisplay`/`trackIdle`/`formatRow` tests — no TTY required. Cases:

- cursor at top of a long list → `scrollTop = 0`;
- cursor at bottom → window pinned to end, cursor `margin` rows from the bottom;
- cursor in the middle, scrolling down across the margin → `scrollTop` advances
  one row early (scrolloff behavior);
- list shorter than `bodyHeight` → `scrollTop = 0`, all lines visible;
- list exactly `bodyHeight` → no scroll, no trailing-newline scroll;
- tiny window (`bodyHeight` so small the margins collide) → margin degrades,
  function resolves, cursor stays on screen;
- sticky-header injection when a grouped child is the top visible line;
- **no** sticky header when the group's header is itself visible, and for flat
  (ungrouped) rows;
- `scrollTop` re-clamped down when the list shrinks between ticks.

Per repository policy, no test drives `send`/`--if-idle` against real Claude
sessions; these are pure-function tests only.

## Risks & mitigations

- **`cursorIdx` ↔ display-index mismatch.** Group headers shift row positions,
  so the cursor must be located by `paneId` within `display`, never by a `Row[]`
  index. Mitigated by computing `cursorIdx` from `display` in `render()` and
  covered by the sticky-header tests.
- **Margin/`bodyHeight` collision on short terminals.** Mitigated by the
  tiny-window guard (`min(margin, floor((bodyHeight−1)/2))`).
- **Footer length drift.** `bodyHeight` is derived from the live `footer` array
  length every frame, so compose/confirm growth can never overflow the height.
