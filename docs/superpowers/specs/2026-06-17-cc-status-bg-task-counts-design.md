# cc-status: live background-task counts (shells + monitors)

## Goal

For each Claude session row in `cc-status`, show how many background **shells**
and **Monitors** are running *right now*, as two small tokens beside the
context-window readout. The number answers one question at a glance: "is there
live churn in this session's background?"

## Definition

"Running right now" = **started IDs − ended IDs**, per session, computed from the
session transcript. This is the deliberately-chosen definition (over "tasks
spawned this session", which only grows). It is heuristic at one edge — see
*Edge behavior* — and that fuzz is accepted, matching the tolerance cc-status
already has for the "just finished" green glyph.

## Data source & parsing

The session's own transcript (`@claude_transcript`, already stamped per pane by
`cc-hook`), parsed through the **existing** incremental pipeline:
`parseTranscriptTail` → `foldTail` → `TailAcc`, with the byte-offset `tailCache`
so each refresh folds only newly-appended lines. No new disk-read primitive.

Both background primitives share the same shape — a start line carrying an ID,
and a terminating notice keyed by that ID:

| kind     | start marker (add id)                                  | end marker (remove id)                          |
|----------|--------------------------------------------------------|-------------------------------------------------|
| shell    | tool_result text `Command running in background with ID: <id>` | `…completed (exit code N)` for that id  |
| monitor  | tool_result text `Monitor started (task <id>, …)`      | terminating `Monitor event:` / timeout for that id (a non-persistent monitor ends on its first event) |

Keying on **id** (not on text-match counts) is what makes this robust: `BashOutput`
polls re-report "completed (exit code N)" for an already-finished shell, so a
plain count would over-subtract and could go negative. A `Set<string>` dedupes:
removing an id already absent is a no-op.

`foldTail` today only inspects assistant content and a user prompt's
tool_result errors; it ignores tool_result/system *text*. This work extends it
to scan those entries for the four markers above, isolated into small recogniser
functions.

### Known risk

The exact end-marker grammar — especially Monitor stop / timeout / `persistent:true`
cases — is the one fragile spot. The design confines it to dedicated recogniser
functions (`bgShellEvent`, `bgMonitorEvent` or similar) with direct unit tests,
so the grammar can be corrected in one place without touching the fold or the
renderer. A missed end marker fails safe toward a brief overcount, never a wrong
session.

## State & projection

- `TailAcc` gains `bgShells: Set<string>` and `bgMonitors: Set<string>`.
- `emptyTailAcc()` initialises both to empty sets.
- `foldTail` adds an id on a start marker, deletes it on an end marker.
- `TailInfo` gains `bgShellCount: number` and `bgMonitorCount: number`;
  `accInfo` projects them as `acc.bgShells.size` / `acc.bgMonitors.size`.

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

- A shell that finishes while the session is **idle** may briefly overcount until
  its completion notice is written to the transcript (Claude surfaces it on its
  next turn). Accepted per the "running now" definition.
- `/clear` (or any new session) → a new/shrunk transcript path → `tailCache`
  resets the offset and re-parses from scratch → counts rebuild correctly (a
  freshly-cleared session shows 0 until it respawns background work).
- Subagent `.output` files (symlinks under `/tmp/claude-<uid>/<project>/<session>/tasks/`)
  are irrelevant here — we read the transcript, not that directory.

## Testing

Unit tests over the recognisers and `foldTail`, driven by synthetic transcript
lines (no live Claude, no `send`/`--if-idle`):

- shell start adds, matching completion removes
- monitor start adds, terminating event removes
- repeated `completed (exit code N)` for one id dedupes (count never goes negative)
- interleaved shell + monitor starts/ends
- `/clear` reset (shrunk file) rebuilds counts from zero
- `formatBgCell` renders nothing at 0/0, shell-only, monitor-only, and both
- both row renderers emit the tokens (grouped child + flat)

All glyph assertions reference `GLYPHS.bg.*`, so an icon change stays a one-line
edit the suite tracks.

## Out of scope

- Counting daemon/background-agent jobs under `~/.claude/jobs/` (the `/loop`,
  `/schedule`, cloud-agent runs) — a different concept.
- Showing *what* each background task is (command / watch target). The count is
  an at-a-glance churn indicator; open the pane for specifics.
