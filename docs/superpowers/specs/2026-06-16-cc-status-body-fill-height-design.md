# cc-status — body fills viewport height (footer pinned to bottom)

**Date:** 2026-06-16 · **Branch:** `main` · **Component:** `bin/cc-status.ts`

## Problem

When fewer rows are displayed than the viewport can hold, `renderFrame` emits
`header → rows → blank → footer` and then clears everything below with `\x1b[J`.
The footer floats up directly beneath the last row, leaving the bottom of the
popup empty. The footer is not pinned to the bottom edge.

```
STATE   SESSION          ← header (line 1)
 busy   bp#710
 idle   bp#704
                         ← blank separator
3 sessions · 1 busy ...  ← footer floats here
   (empty space)           ← wasted; footer not at bottom edge
```

## Desired behavior

The body region grows to its full height budget, padding with blank lines so
the footer is pinned to the bottom row of the viewport:

```
STATE   SESSION          ← header (pinned top)
 busy   bp#710
 idle   bp#704
   (blank padding)         ← body padded to full height
   (blank padding)
                         ← blank separator (kept)
3 sessions · 1 busy ...  ← footer pinned to bottom edge
```

The single blank separator line between body and footer is **kept** (footer sits
one row above the padded body's bottom, matching current spacing).

## Approach

Pad the body region to a fixed height inside `renderFrame` (the pure render
function), driven by the `bodyHeight` already computed in `render()` (line 820:
`termRows - 2 - footer.length`).

- **Signature change:** add a `bodyHeight: number` parameter to `renderFrame`.
  `render()` passes its existing `bodyHeight` value through.
- **Padding:** count only the **body** physical lines emitted (the row/group
  lines, or the placeholder line — excluding the column-header line at index 0).
  If that count is less than `bodyHeight`, push `(bodyHeight - used)` blank lines,
  each terminated with `\x1b[K` so a stale glyph can't survive a shrink.
- **Unchanged tail:** the existing single blank separator line, then the footer
  lines, are pushed after the padding.
- Net frame is always exactly `termRows` physical lines, so the footer lands on
  the bottom row every frame regardless of row count. The trailing `\x1b[J` and
  the "no newline on the last line" rule are unchanged.

`renderFrame` stays pure — the only new input is the `bodyHeight` number; writing
remains the caller's job.

## Edge cases

- **Full / overflowing list:** body already fills `bodyHeight`; padding count is
  `0`, so the frame is byte-identical to today.
- **Empty list:** the `"no Claude sessions running"` placeholder is one body line;
  padding fills the rest so the footer still pins to the bottom.
- **Sticky group header prepended by `viewport`:** counted as a normal body line;
  padding math uses actual emitted line count, so it stays correct.

## Testing

`tests/cc-status.test.ts`, exercising the pure `renderFrame`:

- Few rows + a given `bodyHeight` → footer appears on the expected bottom line,
  with the right number of blank padding lines above the separator.
- Rows that exactly fill `bodyHeight` → output unchanged (no padding lines added).
- Empty list → placeholder shown, footer still pinned to the bottom.

## Out of scope

- No change to height/width detection (`OUT.rows`/`OUT.columns`), the resize
  handler, the scroll/viewport logic, or the footer contents.
- No change to the blank-separator policy (kept as one line).
