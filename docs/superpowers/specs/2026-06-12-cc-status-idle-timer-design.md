# cc-status idle-duration timer — design

## Summary

Give each `idle` row in `cc-status` an elapsed timer, the way `busy` rows
already show one — so at a glance you can tell a session that *just* finished
from one that has been sitting quiet for an hour. The timer counts **up from the
moment the session went idle** (busy/waiting → idle).

The hard part is that, unlike the busy timer, nothing on an idle screen tells you
*when* it went idle. The busy timer is free: Claude prints `(53s · …)` in its own
working line and `classifyState` regex-greps it out. The idle timer has no such
source — the monitor has to track the transition itself, and seed a best-effort
start time for panes that were already idle when the monitor launched.

## Behavior

- Each `idle` row counts up from when it went idle (the busy/waiting → idle
  transition).
- **Witnessed transitions** (the steady-state case): the moment we first see a
  pane classify `idle` after seeing it `busy`/`waiting` is its start time. Exact,
  and independent of anything on disk.
- **Already idle at launch** (we never saw it working): seed the start time from
  the transcript, but only when that seed is provably correct (see Seeding).
- **Display** (option C — hide-until-threshold, then precise):
  - `< 10s` idle → plain `○ idle`, no number (keeps the common "just finished"
    rows clean).
  - `≥ 10s` idle → `○ idle <elapsed>` (`14s`, `6m 41s`, `2h 3m`). Seconds are
    dropped once past 10 minutes (`12m`, `59m`) — at that scale they're just
    churn; busy keeps its own precise string.
- Leaving idle (→ busy / waiting / pane gone) clears the start time. A later
  return to idle starts a fresh count.
- Unresolvable seed and no witnessed transition yet → stay plain `○ idle`, no
  number. Never show a wrong number.

## Seeding (already-idle-at-launch panes)

The transcript lives at `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`,
where the encoding replaces both `/` and `.` with `-`
(`/Users/son/.worktrees/bp/712` → `-Users-son--worktrees-bp-712`). Its mtime is
the last write — for an idle session, the final message of the last turn, i.e.
the busy → idle moment. That makes mtime an accurate seed.

Picking *which* `.jsonl` is the catch. There is no reliable per-pane → sessionId
channel on macOS:

- The `CLAUDE_CODE_SESSION_ID` env var exists, but macOS hides process env in
  `ps` (since 10.12) without root.
- Claude opens/appends/closes the transcript, so it holds no fd — `lsof` reveals
  nothing.
- Content fingerprinting (matching the visible pane against transcript tails) is
  possible but fragile and expensive — explicitly out of scope.

So resolution uses **newest `*.jsonl` mtime in the cwd's project dir**. The live
session is the one currently being written, so it sorts to the top; historical
sessions in the same dir sort below. This was verified exact: cc-tools' newest
transcript matched the live pane's `CLAUDE_CODE_SESSION_ID` exactly.

Newest-mtime is exact **iff** the pane's cwd has exactly one live Claude pane.
When two or more live Claudes share a cwd (which does happen), newest-mtime picks
one transcript for all of them — wrong for at least one. So the seed is **gated
on the live-pane-per-cwd count**, which `refresh()` already has:

- cwd has **exactly one** live Claude pane → newest-mtime seed.
- cwd **shared** by 2+ live Claude panes → **do not seed**; show plain `○ idle`
  until a witnessed transition supplies a real, exact start time.

Witnessed transitions are always exact regardless of cwd sharing — they never
touch the transcript. The only cost of the gate: a shared-cwd pane that is
already idle at launch shows no timer until its next work cycle completes.

## Architecture

The existing split holds: `buildRows` and the formatters are **pure and tested**;
`refresh()` is the impure orchestrator. The idle clock is cross-tick state, so it
lives in `refresh()`, never in the per-frame `classifyState`.

### New library helpers (`src/claude-tmux.ts`)

- `transcriptDir(cwd): string` — encode cwd (`/` and `.` → `-`) to
  `~/.claude/projects/<enc>`. Pure (reads `HOME`).
- `newestTranscriptMtime(cwd): Promise<number | null>` — newest `*.jsonl` mtime
  (epoch ms) in that dir, or `null` if the dir is absent/empty. The only disk
  read introduced.
- `formatElapsed(ms, coarseAfterMs): string` — `"14s"` / `"6m 41s"` / `"12m"` /
  `"2h 3m"`; seconds dropped once the duration reaches `coarseAfterMs` (the caller
  owns the threshold). Pure.

### Monitor state (`bin/cc-status.ts`)

- `state.idleSince: Map<paneId, number>` — start epoch (ms) per idle pane.
- `state.prevState: Map<paneId, Row["state"]>` — last tick's classification, used
  to recognise the transition *into* idle.

### Flow in `refresh()`

`buildRows` already classifies, so rows carry `.state` before tracking runs:

1. Compute `paneCwdCounts` — live Claude panes per cwd (`panes` already in hand).
2. For each row, update `idleSince` via the pure tracker (below).
3. Set each idle row's `timer` to `formatElapsed(now − idleSince)` once the gap is
   `≥ 10s`; otherwise leave `timer` null.
4. `stateText` is extended so the `idle` case renders its `timer` exactly like the
   `busy` case does today (`○ idle 6m 41s`).

### The tracker (pure, injected resolver)

Extract the transition logic so it can be unit-tested without disk:

```
trackIdle(rows, prevState, idleSince, now, paneCwdCounts, mtimeOf)
```

- `mtimeOf(cwd): number | null` is an **injected** resolver (the real one wraps
  `newestTranscriptMtime`; tests pass a fake). Already-idle seeds resolve through
  it, so the pure function stays disk-free.
- Per pane:
  - `idle` and no `idleSince` entry → seed:
    - prevState was `busy`/`waiting` → `idleSince = now` (witnessed; no disk).
    - else (already idle / first seen) and `paneCwdCounts[cwd] === 1` →
      `idleSince = mtimeOf(cwd)` if non-null, else leave unset.
    - else (shared cwd) → leave unset.
  - not `idle` → delete the `idleSince` entry.
  - record `prevState[pane] = curState` for the next tick.

`mtimeOf` is consulted **once per pane per idle-episode** — only for already-idle,
unique-cwd panes. Witnessed transitions never hit disk.

## Testing

Pure functions get unit tests; `send`/idle-injection against real Claude is never
tested (a misjudged target injects into a live agent).

- **`formatElapsed(ms)`** — table-test the buckets: `<1m` → `"14s"`, `<1h` →
  `"6m 41s"`, `≥1h` → `"2h 3m"`, plus `0s` and boundary rolls (59s→1m, 59m→1h).
- **`transcriptDir(cwd)`** — `/Users/son/workspace/cc-tools` →
  `…/-Users-son-workspace-cc-tools`; the `.`-bearing worktree path →
  `…/-Users-son--worktrees-bp-712`.
- **`newestTranscriptMtime`** — point it at a temp dir with a couple of stamped
  `*.jsonl` files; assert it returns the newest, and `null` for an empty/absent
  dir.
- **`trackIdle`** with an injected `mtimeOf` — witnessed busy→idle seeds `now`;
  unique-cwd already-idle seeds from `mtimeOf`; shared-cwd already-idle stays
  unseeded; leaving idle clears the entry; `<10s` shows no number while `≥10s`
  shows it.
- The `cctest-*` `cat`/`sh` sessions are unchanged — never detected as Claude, so
  the live loop runs but idle-injection never fires.

## Out of scope (YAGNI)

- True per-pane → sessionId pinning for the shared-cwd case (env/lsof/root/
  content-fingerprint). The gated seed degrades gracefully instead.
- Coarse/rounded idle display, or sorting idle rows by duration. Format is precise
  past the 10s threshold; existing session→window sort is unchanged.
- Reusing the idle formatter for the busy timer (busy keeps Claude's own string).

## Tunables

The idle-timer display tunables are grouped together in `bin/cc-status.ts`:

- `IDLE_TIMER_THRESHOLD_MS = 10_000` — below it, no number is shown.
- `IDLE_COARSE_AFTER_MS = 10 * 60_000` — at/past it, seconds are dropped (passed
  to `formatElapsed`).
- `FRESH_COLOR = "\x1b[32m"` — STATE-column color for a freshly-idle row (see the
  fresh-color spec).
