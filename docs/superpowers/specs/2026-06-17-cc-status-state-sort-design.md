# cc-status — always-on state-priority session ordering

**Date:** 2026-06-17
**Status:** Design approved, ready for implementation plan

## Problem

`cc-status` lists sessions in a fixed order — session name, then window index.
For a fleet of worktree agents the useful question is "which agent needs me
now," and the fixed alphabetical order buries that. A pane sitting at a blocking
prompt (`waiting`) can be anywhere in the list.

## Goal

Order sessions by their most-urgent pane state so the sessions that need
attention rise to the top, always-on, without disturbing the existing
session-grouping, group headers, or shared git/PR cluster.

## Behavior

- Sessions are ranked by their **most-urgent pane's state**, highest first.
- Panes stay **grouped under their session**, in **window-index order**.
- Equal-rank sessions **tie-break by session name** (today's order), so
  equal-urgency sessions remain alphabetically stable.
- Single-pane (flat) sessions participate by their one pane's state.
- Always-on: no toggle, no mode. The fixed name-sort is replaced.

### State ranking

A new pure helper (`stateRank`) maps state → rank:

| state     | rank |
| --------- | ---- |
| `waiting` | 3    |
| `busy`    | 2    |
| `idle`    | 1    |
| `unknown` | 0    |

`fresh` (the green "just finished" idle) is still `idle` state and ranks as
idle. The fresh glyph/color is unaffected — only the row's position changes. If
this proves surprising in use, special-casing fresh can be revisited; it is out
of scope here.

## Where it changes

Only `buildRows` in `bin/cc-status.ts`.

It already builds a `counts` map per session before sorting. Add a parallel
`sessionPriority` map (session → max `stateRank` over its panes), computed in the
same pre-pass, then replace the comparator:

```
sessionPriority(b) - sessionPriority(a)        // urgent sessions first
  || a.session.localeCompare(b.session)        // tie-break: name (stable)
  || a.windowIndex.localeCompare(b.windowIndex, undefined, { numeric: true })
```

Because same-session rows share both priority and name, they still come out
**contiguous**. `buildDisplay`'s contiguous-run grouping therefore needs **no
change** — headers, `[w<n>]` tags, and the shared git/PR cluster all keep working
untouched.

## Cursor & scroll

The cursor is tracked by pane id, so it follows its pane as the pane moves; the
scroll viewport already follows the cursor. No change needed. The list will
visibly reorder as states flip — this is the intended always-on behavior.

## Testing

`buildRows` is pure, so unit tests in `tests/`:

1. A session with a `waiting` pane sorts above a `busy`-only session.
2. An `idle`-only session sorts below a `busy`-only session.
3. `unknown` sinks to the bottom.
4. Equal-rank sessions stay alphabetical (tie-break by name).
5. Within a multi-pane group, window order is preserved regardless of per-pane
   state.

## Out of scope

- A toggle between name-sort and state-sort (decided: always-on).
- Sorting panes by state *within* a group (decided: keep window order).
- Special-casing `fresh` (revisit only if needed).
