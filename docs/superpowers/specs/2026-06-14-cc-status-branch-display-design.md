# Design: display git branch in cc-status

**Date:** 2026-06-14 · **Branch:** `main` · **Status:** approved, ready for plan

## Objective

Show each session's real git HEAD branch in the `cc-status` TUI. Today the
branch is only *inferred* from the tmux session-name string (the
`<key>--<branch>` orchestrator convention, rendered by `fitSessionLabel`).
Sessions that don't follow that convention — a bare `main`, or a worktree
session named `710` — show no branch at all. This sources the branch from git
truth and gives it one consistent home for every session.

## Approach (chosen)

A branch is a **worktree-level fact**: every pane in a session shares one path,
so it shares one branch, exactly like the `✎↑↓` dirty/ahead/behind state already
shown. Branch therefore gets the *same home* git state has — the dim,
right-aligned **metrics cluster** on flat rows, and the **group header** for
multi-pane sessions.

The branch moves to a single home: the metrics cluster, sourced from git. The
identity column (`fitSessionLabel`) stops painting the branch portion, so
convention sessions don't show the branch twice. (Rejected alternatives:
metrics-branch only for non-convention sessions — inconsistent placement; always
show in metrics tolerating duplication — visibly redundant.)

## Layout sketch

```
○   main                              ⎇ main  ✎3 ↑2   16s
●   710                               ⎇ feat-login  ✎1   4m
    bp#710  ⎇ enhance-spec-721  ✎3 ↑2  ·  3 panes · 1 busy
```

Glyph: `⎇` (U+2387), the conventional TUI branch mark.

## Changes

### Library layer — `src/claude-tmux.ts`

- `GitState` gains `branch: string | null` (null on detached HEAD or no work
  tree).
- `gitState(path)` adds one git call: `git -C <path> branch --show-current`.
  Empty output (detached HEAD) → `null`. The branch is returned **raw** — no
  prefix-stripping or truncation here; that is the presentation layer's job, per
  the library/tool split in CLAUDE.md.
- `formatGitState` is **unchanged** — it remains the `✎↑↓` formatter only.
  Branch is formatted separately, so `formatGitState`'s existing exact-string
  tests do not move.

### Presentation layer — `bin/cc-status.ts`

- New pure helper `formatBranch(branch: string | null): string` → `""` when
  null, else `"⎇ "` + `stripBranchPrefix(branch)` middle-truncated to
  `BRANCH_MAX_W` (start at 20 display cells). Reuses the existing
  `stripBranchPrefix` and `truncateMiddle`.
- `fitSessionLabel`: when the label splits on `--`, render the **key only** —
  drop the branch portion. `bp#712--dev-chore-enhance-spec-721` → `bp#712`.
  Labels with no `--` (`main`, `710`) render whole, as today.
- **Flat row metrics** (`formatRow`): prepend the branch token to the dim
  cluster → `[formatBranch(r.git?.branch ?? null), formatGitState(...), timer]`
  joined with the existing 2-space gap. `styleRow1`'s tail-dimming already
  covers the whole cluster, branch included.
- **Group header** (`formatHeader`): prepend `⎇ branch` before the git-state
  read-out. Branch is a shared worktree fact → header only.
- **Grouped children:** unchanged — no branch token (stays compact).
- `Row.git` is already `GitState | null`, and the `refresh()` git cache stores
  the whole `GitState` per path, so branch flows through with zero extra
  plumbing.

## Edge cases

- **Detached HEAD** → `branch: null` → no `⎇` token.
- **Non-git path** → `gitState` returns `null` → no token (unchanged path).
- **Very long branch** → capped at `BRANCH_MAX_W` via middle-truncation; the
  line-level `truncate(line, cols)` remains the final width backstop.
- **Narrow terminal** → branch is in the metrics cluster, so it competes with
  the identity label for width; the existing `Math.max(1, …)` budget floor and
  final `truncate` keep the line from overflowing.

## Testing

- `tests/claude-tmux.test.ts`: the hermetic `gitState` test asserts `branch`
  equals the test repo's current branch string; add a detached-HEAD case
  asserting `branch === null` if cheap to set up.
- `tests/cc-status.test.ts`:
  - New `formatBranch` unit tests: null → `""`; plain name → `⎇ name`;
    `dev-<type>-` prefix stripped; over-long name middle-truncated to
    `BRANCH_MAX_W`.
  - Update `fitSessionLabel` expectations: convention labels now render
    key-only (no branch portion).
  - `formatRow` (flat) and `formatHeader` show the branch token in the
    metrics/header; grouped children do not.

## Non-goals

- No change to git-state semantics (`✎↑↓` base-branch comparison stays as is).
- No branch display on grouped children.
- No new git-refresh cadence (branch rides the existing throttled sweep).
