# cc-status: reserve the "just finished" green for witnessed transitions

**Date:** 2026-06-12
**Status:** Approved

## Problem

An idle row's elapsed clock (`idleSince`) is seeded from one of two sources in
`trackIdle` (`bin/cc-status.ts:316-325`):

1. **Witnessed transition** — the pane was busy/waiting on the previous tick and is
   now idle, so `idleSince = now`. We actually saw it finish.
2. **Seeded from start** — the pane was already idle when first discovered (never
   seen working) on a unique cwd, so `idleSince = newestTranscriptMtime(cwd)`. This
   is a guess from disk, not a witnessed event.

The "just finished" treatment — the green `\u{F04B2}` glyph plus green STATE-column
color — is driven solely by `r.fresh = isFresh(since, now)` (`bin/cc-status.ts:496`),
which only checks whether the clock is inside the fresh window. It does not care
which source set the clock. So a pane that was *already idle* when discovered, but
whose transcript was touched recently, renders as bright-green "just finished" even
though we never witnessed it finish. That is a false signal: green should mean "I
saw this one wrap up," not "the file on disk looks recent."

## Goal

Reserve the green "just finished" treatment for rows whose idle clock came from a
**witnessed** busy/waiting → idle transition. Rows seeded from transcript mtime
always render as normal idle (`○` glyph, normal color), regardless of how recent
the mtime is. The elapsed number is unaffected — both kinds still show their
elapsed once past the 10s threshold.

## Approach

Track the clock's source with a parallel `Set<string>` of pane ids
(`idleWitnessed`), threaded through `trackIdle` in lockstep with `idleSince`, and
gate `r.fresh` on membership.

This mirrors the existing state-threading pattern (`idleSince`, `prevState` are
already passed into `trackIdle` and pruned there). `isFresh` stays a pure
time-window check; the witnessed gate is applied at the assignment site.

Rejected alternatives:
- **Enrich `idleSince` values** to `{at, witnessed}` — changes the
  `Map<string, number>` type that `idleTimerText`, `isFresh`, and the seed-filter
  all read, plus its tests. More churn, no added benefit.
- **A `Map<string,'witnessed'|'seeded'>` source map** — only one bit matters, so a
  `Set` is the simpler shape.

## Components

All changes in `bin/cc-status.ts` and its test file. No new tunables.

### State

Add `idleWitnessed: Set<string>` to the monitor `state` object, initialized empty
alongside `idleSince` (near `bin/cc-status.ts:370`).

### `trackIdle` (`bin/cc-status.ts:301`)

Gains an `idleWitnessed: Set<string>` parameter and updates it in lockstep with
`idleSince`:

- **Witnessed transition** (`prev === "busy" || prev === "waiting"`):
  `idleSince.set(paneId, now)` **and** `idleWitnessed.add(paneId)`.
- **Seed from mtime** (already idle, unique cwd): set `idleSince` only — never add
  to `idleWitnessed`.
- **Row not idle:** `idleSince.delete(paneId)` **and** `idleWitnessed.delete(paneId)`.
- **Vanished-pane prune:** the existing loop that drops dead pane ids from
  `idleSince` also drops them from `idleWitnessed`.

Natural re-classification: a seeded row that later goes busy then idle leaves idle
(clearing both maps), then re-enters through the witnessed branch and earns green —
no special-casing needed.

### Refresh loop (`bin/cc-status.ts:496`)

```ts
r.fresh = isFresh(since, now) && state.idleWitnessed.has(r.paneId);
```

### Unchanged

`isFresh` remains a pure time-window predicate. `stateText`, `formatRow`, and
`colorStateColumn` already key entirely off `r.fresh`, so the glyph
(`\u{F04B2}` vs `○`) and the green color follow automatically. Seeded rows render
plain `○ idle <elapsed>`.

## Testing

Extend the existing `trackIdle` tests in the test suite:

- A **witnessed** busy → idle pane lands in `idleWitnessed`.
- A **seeded** already-idle pane on a unique cwd with a recent mtime is seeded in
  `idleSince` but is **not** in `idleWitnessed`.
- Leaving idle (idle → busy) prunes the pane from **both** maps.
- A **vanished** pane (absent from `rows`) is pruned from **both** maps.
- **Re-entry:** a previously-seeded pane that goes busy then idle ends up witnessed
  (in `idleWitnessed`).

## Out of scope

- No change to `isFresh`, the fresh window (`IDLE_FRESH_WINDOW_MS`), the 10s number
  threshold, or the elapsed formatting.
- No change to how `idleSince` is seeded or to the seed-filter in the refresh loop.
- The green treatment still applies to witnessed rows exactly as today.
