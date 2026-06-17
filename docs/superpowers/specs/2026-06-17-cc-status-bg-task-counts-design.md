# cc-status: live background-task counts (shells + monitors)

## Goal

For each Claude session row in `cc-status`, show how many background **shells**
and **Monitors** are running *right now*, as two small tokens beside the
context-window readout. The number answers one question at a glance: "is there
live churn in this session's background?"

## Definition

"Running right now" = a background task that the session **started** (and whose
end the transcript hasn't recorded) **and** whose process is **still alive**. A
*done* task is never counted — that is the explicit requirement.

This is a two-source definition because **neither source alone is sufficient**:

- The **transcript** tells us which tasks were started and classifies each as a
  shell vs a Monitor — but it is **not** a reliable "still running" signal.
  Completions are frequently never recorded (observed: only 4 of 7 shells in a
  real transcript had an end event), and an idle session records a completion
  only on the agent's *next* turn. Counting `started − ended` from the transcript
  therefore **overcounts done tasks** — the exact failure we must avoid.
- The **process liveness** of a task's output file is the authoritative signal:
  a running background task holds its `<id>.output` file open; a finished one
  does not (verified: completed files have no open handle, and Claude Code does
  not keep them open to serve later `BashOutput` reads).

So: the transcript supplies *candidate* ids by kind; liveness filters them to
those still running.

## Data source & parsing

### Candidate ids by kind (transcript)

The session's own transcript (`@claude_transcript`, stamped per pane by
`cc-hook`), parsed through the **existing** incremental pipeline
(`parseTranscriptTail` → `foldTail` → `TailAcc`, byte-offset `tailCache`). Two
recognisers classify a tool_result's text:

| kind    | start marker (add candidate id)                                | end marker (drop candidate id)                |
|---------|----------------------------------------------------------------|-----------------------------------------------|
| shell   | `Command running in background with ID: <id>`                  | `<task-notification>` carrying `<task-id><id>` |
| monitor | `Monitor started (task <id>, …)`                               | `<task-notification>` carrying `<task-id><id>` |

`bgTaskStart(text)` → `{kind, id}`; `bgTaskEnd(text)` → the `<task-id>`. The end
removal is only an **optimisation** to keep the candidate set small — it is *not*
relied on for correctness (it misses completions), because liveness is the real
filter. `Set<string>` dedupes (a re-reported notification / re-poll is a no-op).

### Liveness (the authoritative "running" filter)

`<id>.output` files live at
`/private/tmp/claude-<uid>/<projectDir>/<sessionId>/tasks/` — derivable from the
transcript path via `bgTasksDir(transcriptPath, uid)`. A single targeted
`lsof -Fn -- <candidate files>` reports which are currently open; those ids are
running. Verified fast (~18 ms) because it names specific files rather than
scanning. lsof exits 1 whenever any named file is closed (the common case) yet
still prints the open ones, so liveness must capture lsof stdout **regardless of
exit code** (not via the exit-0-gated `run()` helper).

### Known risks

- **End-marker grammar / start-line wording** are Claude Code internals; confined
  to `bgTaskStart`/`bgTaskEnd` with unit tests. Because liveness — not the end
  marker — decides "running", a missed/changed end marker only leaves a stale
  *candidate*, which liveness then drops anyway.
- **`/tmp` tasks-dir layout + `lsof` dependency** are the real coupling. If the
  layout changes or lsof is absent, counts read 0 (fail safe — never a wrong
  count). macOS path (`/private/tmp`).
- **Transient overcount**: if Claude is actively reading a *finished* task's
  output file at the refresh instant, lsof briefly sees it open. Sub-second; rare.

## State & projection

- `TailAcc` keeps `bgShells: Set<string>` / `bgMonitors: Set<string>` as the
  **candidate** id sets (started − ended); `foldTail` adds on start, drops on end.
- `TailInfo` exposes `bgShellIds: string[]` / `bgMonitorIds: string[]` (candidate
  ids by kind); `accInfo` projects `[...acc.bgShells]` / `[...acc.bgMonitors]`.
- Library liveness helpers: `bgTasksDir`, `parseLsofLiveIds` (pure),
  `liveBgTaskIds` (the lsof call), and `liveBgCounts(tasksDir, shellIds,
  monitorIds)` → `{shells, monitors}`.
- `refresh()` derives the tasks dir and calls `liveBgCounts` only when the session
  has candidates, then sets `Row.bgShellCount` / `Row.bgMonitorCount`.

Because the fold is incremental and `tailCache`-backed, every start/end is folded
exactly once and the live set persists across refreshes.

## Display

Two tokens rendered immediately after the context-window slot (`formatCtxSlot`),
each shown **only when its count > 0**, colored to match the dim ctx cluster.

- shell  — `GLYPHS.bg.shell`   = `\u{F0BC2}` + count
- monitor — `GLYPHS.bg.monitor` = `\u{F0379}` + count

Order: shell, then monitor (trivial to flip).

A new `GLYPHS.bg` group holds both glyphs (per the repo rule, no glyph literal
lives in a tool, the library, or a test — everything references `GLYPHS`). Both
are Nerd Font supplementary-plane codepoints, written as `\u{…}` with the
codepoint in a trailing comment; width math counts **code points** (`[...str]`),
never `.length`.

### Both row layouts (required)

`cc-status` has two row renderers and the tokens MUST appear in both:

- **grouped child row** — the `[w<n>]`-tagged path; tokens append right after `ctxCell`.
- **flat / single row** — ctx slot hugs the session name; tokens append right after that same slot.

A single shared helper — `formatBgCell(bgShellCount, bgMonitorCount)` — builds the
segment once and is appended to the ctx segment in **both** paths, so placement,
width accounting, and the disjoint colour paint-ranges stay identical. Both row
types are covered by tests.

## Edge behavior

- A **done** task stops counting as soon as its process exits (its output file
  closes) — independent of whether the transcript ever records the completion.
  This is the whole point of the liveness filter.
- `/clear` (or any new session) → a new/shrunk transcript path → `tailCache`
  resets the offset and re-parses from scratch → candidate sets rebuild from the
  new file; liveness then reflects only what is actually running.
- Subagent `.output` files are **symlinks** (`a…`-prefixed ids) into
  `subagents/*.jsonl`; background shells/Monitors are `b…`-prefixed regular files.
  Subagents are never started by `bgTaskStart`, so they're never candidates.
- If lsof is missing or the tasks dir can't be derived, counts read 0 (fail safe).

## Testing

Unit tests, driven by synthetic transcript lines and real temp files (no live
Claude, no `send`/`--if-idle`):

- recognisers: `bgTaskStart` (shell/monitor/none), `bgTaskEnd` (task-id/none),
  `toolResultText` (string / text-array / empty)
- `foldTail`: shell start adds a candidate, end notification drops it; monitor
  ditto; repeated notification idempotent; concurrent same-kind + cross-kind
  isolation; empty acc → no candidate ids
- `bgTasksDir`: derives the path from a main-session transcript; null for a
  subagent sidechain / nonsense path
- `parseLsofLiveIds` (pure): keeps only our ids on open-name records; null → empty
- `liveBgTaskIds` + `liveBgCounts` (**integration**): a child process holds one
  `<id>.output` open → that id reads as running, a closed sibling does not; counts
  split by the shell/monitor id lists. (This test caught the lsof exit-code bug.)
- `formatBgCell`: nothing at 0/0; shell-only; monitor-only; both
- both row renderers emit the tokens (grouped child + flat); contiguity after the
  ctx %; tokens survive narrow-terminal name truncation; zero-count row unchanged

All glyph assertions reference `GLYPHS.bg.*`, so an icon change stays a one-line
edit the suite tracks.

## Out of scope

- Counting daemon/background-agent jobs under `~/.claude/jobs/` (the `/loop`,
  `/schedule`, cloud-agent runs) — a different concept.
- Showing *what* each background task is (command / watch target). The count is
  an at-a-glance churn indicator; open the pane for specifics.
