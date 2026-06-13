# cc-status: two-line rows with git working-tree status

**Date:** 2026-06-13
**Status:** Approved design (pre-implementation)
**Component:** `cc-status` (`bin/cc-status.ts`), shared lib (`src/claude-tmux.ts`)

## Problem

`cc-status` renders each Claude session as a single fixed-width line
(`marker · SESSION(38) · STATE(16) · VER(8) · TITLE`). When triaging many
worktrees, two useful signals are missing: **is this worktree dirty** (has
uncommitted work) and **does it have unmerged / stale work** relative to the
base branch. There is no room for them on the single line without squeezing
`SESSION` or `TITLE`, and a dedicated narrow column would fight `TITLE` (which we
want to keep roomy for a future live "doing line").

## Goal

Give each session **two lines** of vertical space, and use the freed room to show
per-worktree git status — a dirty-file count and ahead/behind-vs-`main` counts —
without shrinking the session label or title. The monitor stays correct and
scrollable at any session count and terminal height.

## Non-goals

- No git *actions* (no commit/push/pull from the monitor) — display only.
- No branch name in the git fields: the SESSION column already renders the
  worktree's branch (via `fitSessionLabel`), so re-showing it would be noise.
- Push-status (ahead/behind vs the remote upstream) is **not** what `↑`/`↓` mean
  here — see "What git status shows".
- The live "doing line" (replacing TITLE with the agent's last action) is a
  separate, later feature; this spec only reserves TITLE's place on line 2.

## The two-line row

```
▸ bp#712  enhance-spec-721                    ✎3 ↑2   ● busy 53s
    reviewing auth middleware                            2.1.170
  bp#704  chore-bump-deps                              ○ idle
    waiting on CI                                        2.1.170
```

- **Line 1:** selection marker (`▸ ` / `  `) + SESSION label (left, middle-
  truncated to fit the freed width) + a right-aligned cluster `GIT  STATE`, with
  STATE flush to the right edge (the headline you scan for) and the git fields
  immediately to its left. Git fields are omitted entirely when the tree is clean
  and level with `main`.
- **Line 2:** indented 4 columns, rendered **dim**; TITLE (left, truncated) and a
  right-aligned `VER`. When TITLE is empty the line still carries VER.
- **Selection:** when a row is selected, **both** of its lines get the highlight
  so the 2-line cell reads as one block.
- **Group headers** (multi-pane sessions, from `buildDisplay`) remain a single
  bold line; their child rows are 2 lines like any other row.

### What git status shows

- **`✎N`** — dirty: `N` = number of changed entries from `git status --porcelain`
  (staged + unstaged + untracked). Omitted when `N == 0`.
- **`↑A ↓B`** — ahead/behind the **base branch** (`main`, or `master` if `main`
  is absent), computed as `git rev-list --left-right --count <base>...HEAD`
  → `behind` (left, base-only commits) and `ahead` (right, HEAD-only commits).
  Each side is shown only when non-zero (`↑2` alone, `↓3` alone, `↑2 ↓3`, or
  nothing when level). `↑` therefore means "commits not yet in `main`" (unmerged
  work), **not** "unpushed".
- A worktree that is clean and level with `main` shows **no git fields** at all
  (blank), keeping quiet rows quiet.

## Design

### Component split

One cohesive feature, built in two plan phases to de-risk the viewport rewrite:

- **Phase 1 — layout:** convert rows to two lines and make the viewport
  height-aware. Line 2 shows only `TITLE` + `VER` (no git yet). Fully working and
  shippable on its own.
- **Phase 2 — git data:** add the git primitive + cache + throttled sweep and
  populate the git fields on line 1.

### Two-line rendering (`bin/cc-status.ts`)

`formatRow` returns the row's two lines as a `[string, string]` tuple (line 1,
line 2) instead of one string. Both lines are independently truncated to `cols`.

- The previous fixed-column constants (`STATE_COL`, the `VER_W` slot) no longer
  describe the layout. STATE and the git cluster on line 1, and VER on line 2,
  are **right-aligned** by computing plain-text (escape-free) display widths and
  padding, then applying color to the assembled segment.
- **STATE coloring moves from a fixed-index splice to segment-built color.**
  `colorStateColumn` assumes STATE begins at a constant codepoint index
  (`STATE_COL = 2 + SESS_W + 1`); right-aligning STATE makes that index variable,
  so it breaks. Replace it with a pure `colorState(text, state, fresh)` helper
  that returns the colored STATE string (bold-yellow for `waiting`, green
  `FRESH_GLYPH` for witnessed-fresh idle, plain otherwise); the colored segment is
  then placed into the right-aligned line. `stateText` stays as the source of the
  STATE label; `colorStateColumn` (fixed-index splice) is removed.
- Line 2 is wrapped in the dim SGR (`\x1b[2m … \x1b[0m`); selection highlight
  takes precedence on both lines.

### Height-aware viewport (`bin/cc-status.ts`)

The shipped `viewport()` assumes one physical line per `DisplayLine`. Two-line
rows break that. Generalize it:

- Each display item has a **height**: a `kind:"header"` is 1 line, a `kind:"row"`
  is 2 lines.
- `viewport()` packs **whole items** from `scrollTop` until the cumulative height
  would exceed `bodyHeight`; it **never splits a row** (no dangling line-1 with
  line-2 clipped). The last item that doesn't fully fit is excluded.
- Scroll-follow keeps the **selected row fully visible** (both its lines) with the
  `SCROLLOFF` margin (margin measured in items/rows). `scrollTop` stays an item
  index into the `DisplayLine[]`, persisted across frames as today.
- The sticky group header still prepends the nearest preceding header (height 1)
  when the top visible item is an orphaned grouped child, consuming one line of
  the budget.
- `renderFrame` emits the per-item physical lines (2 for a row, 1 for a header)
  from the packed slice, still inside the synchronized-output frame with the
  no-trailing-newline-on-last-line behavior.

The cursor still selects one row = one unit; `moveCursor`, `jump`, `preview`,
`send` are unchanged.

### Git data layer (`src/claude-tmux.ts`)

- **`gitState(path): Promise<GitState | null>`** — runs the git subprocesses for
  one worktree path and returns `{ dirty: number; ahead: number; behind: number }`,
  or `null` when the path is not a git work tree / git errors / detached or
  base-branch-missing. Uses the existing array-arg `Bun.spawn` pattern (no shell
  quoting). Two cheap commands: `git -C <path> status --porcelain` and
  `git -C <path> rev-list --left-right --count <base>...HEAD` after resolving the
  base (`main` else `master`, e.g. via `git -C <path> rev-parse --verify`).
- **`formatGitState(g: GitState): string`** — pure: `{dirty,ahead,behind}` →
  `"✎3 ↑2 ↓1"` with zero fields omitted, `""` when all zero. Unit-tested.

### Caching & cadence (`bin/cc-status.ts`, impure `refresh()` loop)

- Git runs **off the render hot path**. A `Map<path, GitState | null>` cache is
  read by `render()`; it is refreshed by a throttled sweep that runs at most once
  per `GIT_REFRESH_MS` (~10s) over each **unique** `Pane.path`.
- Sweeps are async/concurrent (`Promise.all` over paths), never blocking the 1s
  refresh; when results land, the next tick paints them. This mirrors the
  idle-timer's discipline of keeping disk/subprocess work off the per-frame path.
- **Edge cases:** non-git / non-worktree path → cached as `null` ("no git"), not
  re-shelled every cycle (re-checked on the normal throttle); multiple Claudes
  sharing one worktree → computed once per path, all those rows show the same
  state (correct — same tree); first sweep not yet done → git fields blank; git
  binary missing → all `null`, feature silently absent.
- `Row` gains an optional `git: GitState | null`, set in `refresh()` from the
  cache after `buildRows` (which stays pure, exactly like the idle-timer fields).

## Components touched

- **`src/claude-tmux.ts`:** new `GitState` type, `gitState(path)` (thin
  subprocess), `formatGitState(g)` (pure). No change to existing exports.
- **`bin/cc-status.ts`:** `formatRow` → two lines; right-aligned STATE/git/VER;
  STATE coloring built into the segment (retire `colorStateColumn`'s fixed index);
  height-aware `viewport`; `renderFrame` emits per-item line(s); `Row.git` field;
  git cache + throttled sweep in `refresh()`; new constant `GIT_REFRESH_MS`.
- **No change** to `moveCursor`, `jump`, `preview`, `send`, `onKey`, or the
  selection/delivery model.

## Testing

Pure, unit-tested in `tests/cc-status.test.ts` / `tests/claude-tmux.test.ts`:

- **`formatGitState`**: clean (`""`), dirty only (`✎3`), ahead only (`↑2`),
  behind only (`↓1`), ahead+behind (`↑2 ↓1`), dirty+ahead+behind.
- **`formatRow` (2-line)**: line 1 has marker + label + right-aligned STATE with
  git just left of it; line 2 is dim, indented, TITLE left + VER right; git fields
  blank when state is clean; selected row colors both lines; line widths never
  exceed `cols`.
- **STATE coloring**: `waiting` bold-yellow, witnessed-fresh idle green glyph,
  measured/unknown idle plain — verified on the new right-aligned segment (the
  old fixed-index assumption is gone).
- **Height-aware `viewport`**: a 2-line row is never split at the top or bottom
  edge; selected row stays fully visible with scrolloff; sticky header (height 1)
  prepends correctly above 2-line children; list-shorter-than-body and
  list-shrink cases; mixed header/row packing fills the budget without overflow.
- **`renderFrame`**: emits 2 physical lines per row and 1 per header for the
  packed slice; no trailing newline on the final line.

The subprocess `gitState`, the cache, and the throttled sweep live in the
intentionally-untested interactive layer; verified by the suite staying green
plus a launch smoke check, consistent with how the idle clock is handled. Per
repo policy, no test drives `send`/`--if-idle` against real Claude sessions.

## Risks & mitigations

- **Subprocess cost.** Git runs only on the ~10s throttle over unique paths, off
  the render path, cached and async — never on the 1s frame. Non-git paths are
  cached so they aren't re-shelled.
- **Right-alignment vs. ANSI codes.** Width math must use escape-free display-cell
  counts (as `truncate`/`fit` already do); color is applied after padding so it
  can't desync the alignment.
- **Viewport regression.** The height-aware rewrite changes a freshly-shipped
  function; its unit tests are rewritten for item heights and the "never split a
  row" invariant before the layout is wired in (Phase 1).
- **Base-branch detection.** When neither `main` nor `master` exists (or HEAD is
  detached), ahead/behind is omitted (`null`); the dirty count can still show.
- **Transcript/pane vs. worktree.** Git keys on `Pane.path` (the worktree), so
  multiple Claudes in one worktree correctly share one git state.
