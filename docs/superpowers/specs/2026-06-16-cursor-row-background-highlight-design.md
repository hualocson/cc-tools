# Cursor row: background highlight

## Problem

The selected (cursor) row is rendered by repainting the **entire line's foreground**
bold-cyan (`\x1b[1;36m…\x1b[0m`) in `formatRow` (`bin/cc-status.ts`). Selection and
per-row state both compete for the same channel — foreground color — so selection
wins by *erasing*: it discards `styleRow1`'s output (STATE color, ctx band, dimmed
git metrics) and substitutes one flat color.

Consequence: moving the cursor onto a row destroys its state signal. A `waiting`
row's bold-yellow STATE glyph, a `busy` row's blue, a fresh-idle green, and the
graded ctx band all vanish, replaced by uniform cyan.

## Goal

Show "the cursor is here" on a **different visual channel** (background) so the
foreground state colors survive under the cursor.

## Design

Compute every physical line of a row exactly as if **unselected** (keeping STATE
color, ctx band, dim metrics/doing), then — only when selected — wrap it in a
background stripe.

### New primitives (near the color constants, `cc-status.ts:66`)

```js
// dark-gray cursor-row background (256-color, theme-neutral). Exported so tests
// reference the constant, not a literal.
export const SELECT_BG = "\x1b[48;5;237m";

// Wrap a full-width line in the selection background. `\x1b[0m` resets ALL
// attributes (incl. bg), so re-assert SELECT_BG after every internal reset —
// otherwise each foreground close punches a hole in the highlight.
function highlightRow(line: string): string {
  return SELECT_BG + line.replaceAll("\x1b[0m", "\x1b[0m" + SELECT_BG) + "\x1b[0m";
}
```

### Edit sites (all currently `selected ? '\x1b[1;36m…' : styled`)

1. **Flat line-1** (`:364`): compute `l1styled` via `styleRow1(...)` unconditionally;
   `const l1 = selected ? highlightRow(l1styled) : l1styled`. `l1plain` is already
   padded to `cols` by `fit()`, so the stripe spans the full width.
2. **Grouped lead** (`:321`): same pattern — always `styleRow1`, then `highlightRow`
   when selected. Grouped lead lines are full width via `fit(..., budget)`.
3. **`dimOrCyan`** (`:303`): the selected branch becomes dim text *on* the bg:
   `highlightRow("\x1b[2m" + fit(s, cols) + "\x1b[0m")`. The `fit(s, cols)` pads the
   under-prompt action lines (the only doing-lines not already full width) so the
   stripe fills the row. Rename to `dimOrSel` for clarity.
4. **`❯` marker** (`:309`, `:344`): unchanged — it stays as a left anchor on the stripe.

### Why the `replaceAll`

`styleRow1` emits `…\x1b[0m` after the STATE-color head, the ctx-band slot, and the
dim metrics tail. A bare `SELECT_BG + line + reset` would go dark at the first
internal reset. Re-asserting `SELECT_BG` immediately after each `\x1b[0m` keeps the
stripe solid while the foreground colors still reset and repaint normally beneath it.
The re-assert sits between escapes (zero printed characters between the reset and the
re-assert), so no cell is left un-striped.

### Full-width invariant

A bg only reads as a "row" if it covers all `cols` cells. `fit()` already pads
flat line-1, the grouped lead, and the main doing-line to full width. The only
exceptions are the under-prompt live-action lines (`liveAction` / `actionPlain`
are not `fit`-padded); the `dimOrSel` selected branch applies `fit(s, cols)` to
cover them.

## Net effect

- `waiting` → yellow STATE glyph preserved, on a gray stripe.
- `busy` → blue preserved; `idle`-fresh → green preserved.
- ctx band keeps its grade.
- Cursor shown by: the gray stripe across the whole row + the `❯` marker.
- Emphasis: background-only (no bold-name). Shade `48;5;237`.

## Testing

~8 assertions across `tests/cc-status.test.ts` and `tests/claude-tmux.test.ts`
currently assert `\x1b[1;36m` for a selected row and `not.toContain` the state
color. These invert:

- selected row now **contains `SELECT_BG`**, and
- selected row **still contains** its state color (`\x1b[34m` busy, `\x1b[32m`
  fresh, `\x1b[1;33m` waiting) and ctx band.

Tests import `SELECT_BG` from the module rather than hard-coding the escape.

## Out of scope

- No change to the marker glyph, state colors, ctx bands, or layout math.
- No bold-name emphasis (can be added later as a one-liner if desired).
