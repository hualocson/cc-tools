# cc-status — per-pane context-window usage %

**Date:** 2026-06-16 · **Branch:** `main` · **Components:** `src/claude-tmux.ts`, `bin/cc-status.ts`, `tests/`

## Problem

The monitor shows what each Claude pane is doing, but not how full its context
window is. You can't tell at a glance which sessions are approaching a compaction
boundary and would benefit from a manual `/compact` at a clean stopping point.

## Desired behavior

Each session row shows a context-usage percentage **immediately after the session
label**, before the right-aligned git cluster:

```
STATE   SESSION                         METRICS
 busy   bp#710        34%        branch  ✎2 ↑1
 idle   bp#704        72%        branch
 idle   my-feature     8%        branch  ✎5
```

The percentage is the share of the model's raw context window currently in use
(`used / window`). 100% = the model's hard ceiling. The number is **color-graded**
so a session that has crossed 25% lights up, and the fullest sessions stand apart
from those merely past the trigger:

- `< 25%` → **dim/grey** (present but recedes)
- `25–59%` → **yellow**
- `60–84%` → **red**
- `≥ 85%` → **red + bold**

A pane with no assistant message yet (freshly started) shows **no number** —
blank in that slot — until the first assistant turn produces a usage block.

## Data source (no new disk I/O)

Every `assistant` entry in a transcript carries `message.usage`. The **current
context size** is the input side of the **most recent** assistant message:

```
used = (input_tokens ?? 0)
     + (cache_read_input_tokens ?? 0)
     + (cache_creation_input_tokens ?? 0)
```

(Output tokens are excluded: they re-enter as input on the next turn and are
already reflected in the following message's `usage`. Using the latest assistant
message's input-side sum is the true "current context size".)

This rides on the existing `foldTail` streaming pass — no extra reads. Two fields
are added to `TailAcc` and `TailInfo`:

- `ctxTokens: number` — the `used` value from the most recent assistant message
  (`0` until the first assistant message is seen).
- `model: string | null` — `message.model` from the most recent assistant message
  (drives the denominator).

`foldTail`'s existing `assistant` branch already destructures `message.content`;
it gains a read of `e.message.usage` and `e.message.model`, recomputing
`acc.ctxTokens`/`acc.model` from each assistant message (latest wins). `emptyTailAcc`
seeds `ctxTokens: 0`, `model: null`. `accInfo` projects both through.

## Denominator (window size)

A pure `modelWindow` helper lives beside the other tmux/TUI knowledge in
`src/claude-tmux.ts`:

```ts
const DEFAULT_WINDOW = 1_000_000;
const SMALL_WINDOW_MODELS = new Set<string>([]); // legacy 200k ids, if any
function modelWindow(model: string | null): number { … }
```

Current models default to a ~1M window — verified empirically: a live
`claude-opus-4-8` session sits past 200k tokens without compacting — so the
denominator is `1_000_000` for any id (including unknown/`null`), dropping to
`200_000` only for ids explicitly listed in `SMALL_WINDOW_MODELS`. (An earlier
draft defaulted to 200k and detected the 1M beta via a `[1m]` suffix; that pegged
every long session at 100%, since modern ids carry no suffix — the default is the
opposite now.)

## Computation (pure, testable)

```ts
// share of the window in use, 0–100, rounded; null when no usage seen yet
export function ctxPct(ctxTokens: number, model: string | null): number | null {
  if (ctxTokens <= 0) return null;            // no assistant message yet → blank
  return Math.round((100 * ctxTokens) / modelWindow(model));
}
```

A separate pure band selector maps a percentage to its display style, so each
boundary is unit-testable:

```ts
// → "dim" | "yellow" | "red" | "redBold"
export function ctxBand(pct: number): CtxBand { … }
```

Both live in `src/claude-tmux.ts` (the home for reusable primitives) and are
imported by `cc-status`. The ANSI strings for each band live in `cc-status` next
to the other color constants (`FRESH_COLOR`, `BUSY_COLOR`, …) — the library stays
escape-code-free; it returns the band, the tool owns the rendering.

## Rendering / placement

The percentage renders in `formatRow` (`bin/cc-status.ts`), on line 1, **hugging
the session name on the left** (`<name>  <pct>`) — not pushed toward the metrics:

- A fixed-width slot of **4 cells** (`100%` is the widest), right-justified within
  the slot so the digits' ones-place aligns down the column; blank (4 spaces) when
  `ctxPct` is `null`.
- Carried in `Row` as a precomputed `ctxPct: number | null` (and the chosen
  `ctxBand`), populated where the row is built from `TailInfo`, so `formatRow`
  stays a pure formatter.
- **Flat row:** the session name renders at its **natural width** (truncated only
  if it would overflow `nameBudget = cols − STATE_W − markerW − ctxW − metricsW`),
  then `CTX_GAP` + the 4-cell slot; the line is then padded so the metrics cluster
  stays flush-right. So the % sits immediately beside a short name like `bp#704`
  rather than being dragged to the right edge by a padded label.
- **Grouped child:** the slot follows the `w<n>` tag (`CTX_GAP` + slot + `CTX_GAP`)
  — note the **trailing** gap, so the % doesn't butt against the inline doing /
  prompt text that continues on the same line. The busy-with-prompt action line
  indents by `leadW + ctxCellW` so it stays aligned under the prompt text.

### Color without corrupting `styleRow1`

`styleRow1` colors by **code-point slicing** the plain string (STATE head colored,
metrics tail dimmed). Embedding an ANSI escape mid-string would break that slice
math (escape bytes counted as cells). So:

- `l1plain` is built with the ctx% slot as **plain text** (no escapes), preserving
  `styleRow1`'s code-point accounting.
- **As implemented:** rather than wrapping the slot in a separate pass after
  `styleRow1`, `styleRow1` takes an optional `ctx { start, width, ansi }` segment and
  paints STATE head + ctx slot + metrics tail in a **single code-point walk**. The
  slot's column offset is deterministic (`STATE_W + markerW + [...name].length + gap`
  on a flat row, `leadW + gap` on a grouped child),
  and the three ranges are disjoint, so their escape pairs nest safely in one pass —
  no escape ever lands mid-string to corrupt the slice math. (Equivalent to the
  wrap-after approach first sketched here, but keeps all of line 1's coloring in one
  function.)
- On a **selected** row the whole line is wrapped bold-cyan; the ctx% color yields
  to selection, exactly as the STATE color already does. The selected path bypasses
  `styleRow1` entirely, so no segment colorization happens.

### Grouped children

A grouped child has no session label — it carries a `w<n>` tag. The ctx% renders
in the same slot position relative to its identifier (after the `w<n>` tag), so
every pane shows its own window usage, parents and children alike. The selected /
dim rules are identical.

## Edge cases

- **No assistant message yet** → `ctxTokens === 0` → `ctxPct` null → blank slot.
- **Unknown / `null` model** → `modelWindow` returns `200_000`; percentage still
  computed (slightly conservative for an unknown big-window model — acceptable,
  and fixable by extending the map).
- **Usage fields missing/partial** on an assistant message → treat each absent
  field as `0`; if all three are absent `used` stays `0` (no regression to the
  prior value — latest assistant message wins, so a malformed one zeroes it). If
  this proves noisy in practice, a later refinement can keep the last non-zero
  value; out of scope for v1.
- **`> 100%`** (rare: usage exceeds the assumed window) → clamp display to `100%`;
  the band selector treats it as `redBold`.
- **Transcript path reused by a new session** (file shrinks) → existing
  `parseTranscriptTail` offset-reset path re-folds from scratch, so `ctxTokens`
  rebuilds correctly.

## Testing

Pure helpers, no live Claude panes (per the testing rules):

- `ctxPct` — token math and rounding; `200k` vs `1M` denominators; unknown-model
  fallback to `200k`; `0`/negative → `null`; `>100%` clamp.
- `ctxBand` — every boundary: 24/25 (dim→yellow), 59/60 (yellow→red), 84/85
  (red→redBold).
- `foldTail` — synthetic JSONL with `usage` blocks asserts `ctxTokens` (sum of the
  three fields) and `model`; later assistant message overrides earlier; missing
  `usage` zeroes; non-assistant entries leave both unchanged.
- `formatRow` — a row with a known `ctxPct` renders the right-justified 4-cell slot
  in the correct position (flat and grouped); `null` renders 4 blanks; selected
  row omits the band color; the slot's presence correctly reduces `lblBudget`
  (long label truncates).

## Out of scope

- Raw token counts (`96k/200k`) or a mini-bar — percentage only for v1.
- A "% toward auto-compact" denominator — v1 uses the literal raw window.
- Any popup/detail/expanded view of usage history.
- Auto-actions (no automatic `/compact`); the column is informational only.
- Per-model window sizes beyond a small seeded map.
