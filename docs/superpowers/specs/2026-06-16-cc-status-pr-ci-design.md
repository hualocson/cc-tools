# cc-status PR/CI status per worktree — design

**Date:** 2026-06-16 · **Branch:** `main` · **Backlog:** `cc-status-feature-backlog` (research pick: "PR/CI status per worktree")

## Objective

Show each worktree's open-PR CI health in the cc-status monitor, at a glance:
`✓#704` (passing), `✗#704` (failing), `●#704` (pending), `#704` (PR but no CI),
or blank (no PR / unavailable). The signal answers one question per row — "is this
branch's PR green?" — for a fleet of worktree agents.

## Non-goals

- No review/merge-state surfacing (approved, changes-requested, conflicts). The
  core signal is CI health only; the cluster is designed so review state could
  slot in later, but it is out of scope here.
- No per-check detail (which check failed). That belongs in `gh`, not a fleet
  monitor.
- No closed/merged PR display — once a PR is merged the work is done; nothing to
  watch.
- No hard `gh` timeout. Matches `gitState`'s stance.

## Architecture & data flow

A **separate** `prState`/`prCache`/`sweepPr` stack, parallel to but distinct from
the git stack. They are kept apart on purpose: different cost (network vs local),
different cadence (30s vs 10s), different failure mode (`gh` missing/unauthed).
Folding PR state into `GitState` would couple the snappy git cluster to network
latency.

### Library (`src/claude-tmux.ts`)

```ts
type CiState = "pass" | "fail" | "pending" | "none";
interface PrState { number: number; ci: CiState }

// Pure. Collapse a gh statusCheckRollup array to one CiState.
function collapseRollup(checks: RollupNode[]): CiState

// Network. Query the open PR for `branch` in `repo`. null = no open PR /
// gh unavailable / error. Run with cwd = path; mirrors gitState's null-on-failure.
function prState(path: string, branch: string, repo: string): Promise<PrState | null>

// Pure. Render fragment: "✓#704" | "✗#704" | "●#704" | "#704" | "".
function formatPrState(p: PrState | null): string
```

`GitState` gains two cheap, locally-computed fields so the git sweep can gate the
network sweep:

```ts
interface GitState {
  branch: string | null;
  dirty: number;
  ahead: number;
  behind: number;
  hasUpstream: boolean;   // origin/<branch> tracking ref exists
  originUrl: string | null; // `git remote get-url origin`, or null
}
```

`hasUpstream` comes from `git -C path rev-parse --verify --quiet origin/<branch>`
(local, fast). `originUrl` from `git -C path remote get-url origin`. Both fold
into the existing `gitState` call — zero extra network.

### Tool (`bin/cc-status.ts`)

```ts
const PR_REFRESH_MS = 30_000;                     // dedicated, slower than git's 10s
state.prCache: Map<string, PrState | null>;       // keyed by worktree path
state.prSweeping: boolean;
state.prSweepAt: number;

async function sweepPr(now, worktrees): Promise<void>
```

`sweepPr` mirrors `sweepGit`: a `prSweeping` overlap guard, a `PR_REFRESH_MS`
throttle, prune of vanished paths, and a `render()` on completion so fresh state
appears off the render path.

### The cheap gate

`sweepPr` only spends a `gh` call on a worktree whose `GitState` shows
`hasUpstream === true`, `branch !== null`, and `originUrl !== null`. Otherwise the
`prCache` entry is set to `null` (blank) with no network call. This skips
local-only / PR-less / detached-HEAD worktrees — common during active dev — so
`gh` is never hammered for branches that cannot have a PR.

## The gh call

One call per gated worktree:

```sh
gh pr view <branch> --repo <originUrl> --json number,statusCheckRollup,state
```

- Run via the existing `run()` helper with `cwd: path`. Non-zero exit → `null` →
  cached as `null` → renders blank.
- Explicit `--repo <originUrl>` (the raw remote URL; `gh` accepts it directly, no
  owner/repo parsing) rather than cwd auto-detection — more robust for odd remote
  setups.
- Only **open** PRs count: `state === "OPEN"`. Merged/closed → treated as no PR
  (blank).

## Rollup collapse

`collapseRollup` is pure and the gnarliest piece. `statusCheckRollup` mixes two
node shapes — `CheckRun` (`.status` + `.conclusion`) and `StatusContext`
(`.state`) — so it first normalizes each node to one status string, then applies
**fail-dominant** precedence:

1. any node in {`FAILURE`, `ERROR`, `CANCELLED`, `TIMED_OUT`, `ACTION_REQUIRED`}
   → `fail`
2. else any in {`PENDING`, `QUEUED`, `IN_PROGRESS`, `WAITING`} → `pending`
3. else (all `SUCCESS` / `NEUTRAL` / `SKIPPED`) → `pass`
4. empty array (PR exists, no CI configured) → `none`

## Rendering

`formatPrState` appends a fragment after the git cluster in the row-1 metrics
area, space-separated:

| State | Render | Color |
|-------|--------|-------|
| pass | `✓#704` | green |
| fail | `✗#704` | red |
| pending | `●#704` | yellow |
| none (PR, no CI) | `#704` | dim |
| no PR / unavailable | *(blank)* | — |

- Glyphs from a new `GLYPHS.ci.{pass,fail,pending}` in `src/glyphs.ts` — Nerd Font
  codepoints, `\u{…}` escapes with the codepoint in a trailing comment. `#` and
  digits are plain ASCII.
- Width math uses `Bun.stringWidth` (Nerd Font glyphs can be 2 cells), never code
  points / `.length`.
- A row with everything reads e.g. `✎3 ↑2 ✓#704`.
- A worktree with dirty changes but no pushed branch shows only the git cluster —
  intended (nothing to report yet).

## Error handling & edge cases

| Situation | Behavior |
|-----------|----------|
| `gh` not installed / not authed | `run()` → null → blank. Feature silently no-ops; never crashes a row. |
| Worktree not on GitHub / no origin / non-GH remote | No originUrl or `gh` errors → null → blank. |
| Branch has no upstream | Gated out before any `gh` call → null → blank. |
| Detached HEAD (`branch == null`) | Skipped → blank. |
| Multiple open PRs for a branch | `gh pr view <branch>` returns the single most relevant; taken as-is. |
| Sweep overlap | `prSweeping` guard, same as `gitSweeping`. |
| Worktree vanished | Prune `prCache` for paths no longer live, same as `gitCache`. |
| `gh` slow / hangs | Sweep is off the render path; UI never blocks. No hard timeout (mirrors `gitState`). |

Failure and "no PR" are deliberately **indistinguishable** (both blank) — a fleet
monitor shouldn't nag about a broken `gh`; the absence of CI on every row is the
tell.

## Testing

Mirrors the existing pure-core / thin-network-wrapper split:

- **`collapseRollup`** — empty → `none`; mixed `CheckRun` + `StatusContext`
  shapes; fail-dominance (one `FAILURE` among successes → `fail`); pending over
  pass; all-success → `pass`; `NEUTRAL`/`SKIPPED`/unknown treated as success.
- **`formatPrState`** — each state → exact string, glyphs via `GLYPHS.ci.*` (never
  literals), blank for null.
- **The `hasUpstream` gate** — an unpushed/detached worktree yields a `null`
  cache verdict without invoking `gh`.
- **`prState` / `sweepPr` network path** — not exercised against live GitHub (same
  stance as `gitState`); covered only structurally.

No new throwaway tmux sessions needed — all pure-function tests in the existing
suites.
