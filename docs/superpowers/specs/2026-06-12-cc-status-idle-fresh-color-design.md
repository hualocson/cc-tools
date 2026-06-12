# cc-status fresh-idle color — design

## Summary

After adding the idle-duration timer, three idle sub-states exist but two render
identically. Distinguish the "just finished" case by coloring **only the STATE
column** (not the whole row), so the three are visually distinct at a glance.

## Problem

An idle row's display today depends on whether its start time is known and how
long it has been idle:

| Sub-state | Meaning | Current display |
|-----------|---------|-----------------|
| Known start, ≥ 10s | idle a measurable while | `○ idle 2m 30s` |
| Known start, < 10s | just finished — clock running, hidden by the threshold | `○ idle` |
| Unknown start | unseeded (shared-cwd already-idle, or no transcript) | `○ idle` |

The last two both render as a bare `○ idle`, so "just finished" is
indistinguishable from "idle for an unknown duration".

## Behavior

Introduce a transient **fresh** sub-state: idle, with a *known* start, still under
the 10-second timer threshold. It covers both a witnessed busy/waiting→idle
transition (seeded `now`) and a transcript-seeded pane whose mtime is < 10s old —
both mean the session genuinely just finished.

Rendering:

```
known ≥10s   ○ idle 2m 30s     (normal color, number shown)
fresh <10s   ○ idle            (STATE column GREEN — "just finished")
unknown      ○ idle            (normal color, bare — duration unknown)
```

- The green is a ~10-second pulse: a session you just saw finish glows green for
  up to 10s, then settles into the normal `○ idle 12s` once the timer crosses the
  threshold.
- Unseeded / unknown-duration panes never glow — bare-and-normal stays "unknown".
- Only the `○ idle` text (the STATE column) is colored; the rest of the row keeps
  its normal color.
- Existing whole-row colors take precedence: a **selected** row is bold cyan, a
  **waiting** row is bold yellow — neither shows the green STATE column.

Net effect — all three idle sub-states are now distinguishable: green-bare = just
finished, plain-numbered = measured idle, plain-bare = unknown duration.

## Architecture

### `Row` gains a `fresh` flag (`bin/cc-status.ts`)

Add `fresh: boolean` to the `Row` interface. `buildRows` sets it `false` on every
row it constructs (it classifies per-frame and has no cross-tick clock). The flag
is set true only in `refresh()`, alongside the idle-timer computation:

```
fresh = (idle) && (idleSince has an entry) && (timer === null) && (now ≥ since)
```

i.e. a known start, still under the threshold (so `idleTimerText` returned null),
and not in the future (clock-skew guard). Measured rows (`timer` set) and unknown
rows (no `idleSince` entry) are never fresh.

### `formatRow` colors only the STATE column (`bin/cc-status.ts`)

The table's column layout is fixed: `marker` is always 2 cells, the name field is
`SESS_W` for flat rows and `2 + (SESS_W − 2)` for grouped rows — both total
`2 + SESS_W` — then a single separator space. So the STATE column always begins at
a constant codepoint index:

```
const STATE_COL = 2 + SESS_W + 1; // marker + name + separator space
```

A pure helper splices the color in by codepoint position, *after* the line is
built and truncated, so truncation can never desync the span:

```
function colorStateColumn(line: string, color: string): string {
  const chars = [...line];
  if (chars.length <= STATE_COL) return line; // column truncated away → no color
  const end = Math.min(STATE_COL + STATE_W, chars.length);
  return (
    chars.slice(0, STATE_COL).join("") +
    color +
    chars.slice(STATE_COL, end).join("") +
    "\x1b[0m" +
    chars.slice(end).join("")
  );
}
```

The reset lands mid-line, so the color never bleeds past the STATE field (the same
discipline as the existing per-line clear-to-EOL).

Precedence in `formatRow` (unchanged order, one new branch):

1. `selected` → wrap whole line in bold cyan (`\x1b[1;36m … \x1b[0m`).
2. `r.state === "waiting"` → wrap whole line in bold yellow (`\x1b[1;33m`).
3. **new:** `r.state === "idle" && r.fresh` → `colorStateColumn(line, FRESH_COLOR)`.
4. otherwise → plain line.

`FRESH_COLOR = "\x1b[32m"` (green) — a single tunable constant.

## Testing

Pure functions only; the live loop is never tested against real Claude.

- **`colorStateColumn`** — wraps exactly the `[STATE_COL, STATE_COL+STATE_W)` span
  with the color and a reset; no-ops (returns the input unchanged) when the line
  is shorter than `STATE_COL`.
- **`formatRow`**:
  - a fresh idle row (`state:"idle", fresh:true, timer:null`) → output contains
    `\x1b[32m` at the STATE column and a `\x1b[0m` reset.
  - an unknown idle row (`state:"idle", fresh:false, timer:null`) → no color code.
  - a measured idle row (`state:"idle", fresh:false, timer:"2m"`) → no color code.
  - a *selected* fresh idle row → bold cyan whole-row, no green.
- The `row()` test factory and `buildRows` are updated to include `fresh: false`
  by default; existing `formatRow`/`buildRows` tests continue to pass.

## Out of scope (YAGNI)

- A distinct marker/glyph for the unknown case (bare-and-normal already reads as
  "unknown" once fresh is colored).
- Showing the sub-threshold count for fresh rows (the 10s hide-fresh behavior
  stays; color, not a number, marks "just finished").
- Configurable color via flag/env — a single `FRESH_COLOR` constant suffices.

## Tunables

- `FRESH_COLOR = "\x1b[32m"` — the STATE-column color for a freshly-idle row.
