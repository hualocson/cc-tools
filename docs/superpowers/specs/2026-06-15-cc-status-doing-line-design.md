# cc-status live "doing" line — design

**Date:** 2026-06-15
**Status:** Approved (design); pending implementation plan
**Feature backlog item:** #1 (doing-line) + its unlocking primitive `parseTranscriptTail`

## Problem

`cc-status` line 2 currently renders `pane_title` (`bin/cc-status.ts:226`, `:244`),
which is a weak signal: it's whatever last wrote to the tmux pane title, often
stale, set by side-effects rather than intent, and identical/meaningless across
agents. The monitor answers "which agents are alive and busy/idle" but never
"what is each one working on." For someone orchestrating several Claude panes,
that second question is the point.

This feature replaces the static title with a live one-liner of each agent's
current action, read from the tail of its transcript `.jsonl`.

## Decisions (locked during brainstorming)

- **Drop the VER column** from line 2 so the doing-line gets full width.
- **Idle panes show the last assistant line** (e.g. "✓ done: …"), not blank.
- **Keep the tool-name prefix** (`Edit  src/auth.ts`, `Bash  bun test`).
- **Pane→transcript mapping = Option A:** the hook stamps the exact transcript
  path onto the pane; newest-mtime-per-cwd is the fallback only for un-hooked
  panes.

## Architecture & data flow

```
cc-hook (Stop/UserPromptSubmit/Notification/…)
  └─ parses event JSON → stamps @claude_state + @claude_transcript on $TMUX_PANE
        │
claudePanes()  ─ reads both back in the existing `list-panes -F` call
        │   Pane.transcript: string | undefined
        ▼
parseTranscriptTail(path)            [src/claude-tmux.ts, NEW]
  ─ mtime-gated + byte-offset cached → { doing, mode, turns, errors }
        │
cc-status refresh()  ─ resolves r.doing (transcript → fallback pane_title)
        ▼
formatRow()  ─ line 2 = doing (VER dropped, full width)
```

Exact 1:1 pane→transcript mapping comes from the hook (Option A). Newest-mtime
via `transcriptDir(cwd)` + `newestJsonlMtime` (`src/claude-tmux.ts:296`, `:306`)
is the fallback only for panes whose Claude has not fired a hook since install.

## Transcript schema (verified 2026-06-15 against a live `.jsonl`)

- JSONL; message entries have `type: "assistant" | "user"` with a nested
  `message.content` array of blocks: `text`, `tool_use` (has `name`, `input`),
  `tool_result` (has `is_error`). Assistant messages carry `stop_reason`.
- **Trailing meta singletons** `last-prompt`, `ai-title`, `mode` are rewritten at
  the END of the file. The last *line* is therefore frequently NOT a message —
  the parser MUST scan backward past meta lines to find the last real message.
- `tool_use.input` useful field varies by tool: `Bash` → `command` + `description`;
  `Read`/`Edit`/`Write` → `file_path`. Extraction priority:
  `description || file_path || command || <first input key>`.
- `mode` entry value is the permission mode (`normal` / `plan` / `acceptEdits` / …).

> The `.jsonl` schema is Claude Code internal. Re-verify field names at build
> time; the parser must tolerate unknown entry types and malformed lines by
> skipping them.

## Component 1: `cc-hook` transcript stamping

`cc-hook` already drains the event JSON from stdin and discards it
(`bin/cc-hook.ts:20-25`). Change: parse that JSON, read `transcript_path`, and
stamp it onto the pane alongside the state.

- Add `setPaneTranscript(pane, path)` (or extend `setPaneState`) in
  `src/claude-tmux.ts` to write `@claude_transcript`.
- Must remain a no-op-on-error hook: malformed/empty stdin must never throw into
  Claude's turn (exit 0 always, as today).
- Only stamps when `transcript_path` is present in the payload.

## Component 2: `parseTranscriptTail` (the unlocking primitive)

```ts
interface TailInfo {
  doing: string;        // rendered action line; "" if nothing extractable
  mode: string | null;  // last `mode` entry: normal | plan | acceptEdits | …
  turns: number;        // assistant-message count (running tally)
  errors: number;       // trailing consecutive tool_result.is_error===true count
}

parseTranscriptTail(path: string): TailInfo  // cached; disk only on mtime change
```

- **Cache:** `Map<path, { mtime, offset, info }>`. On call, `stat` the file. If
  mtime unchanged → return cached `info` (most ticks). Else read from the cached
  byte `offset` to EOF, parse only the new lines, update offset/mtime/info.
  Never re-reads the whole (~750 KB) file after warm-up.
- **`doing` extraction** — scan entries backward, skipping
  `last-prompt`/`ai-title`/`mode` and unknown types:
  - last `assistant` ending in a `tool_use` block →
    `"<Name>  <description|file_path|command>"`.
  - last `assistant` ending in a `text` block → first non-empty line of that text.
  - nothing usable → `""` (caller falls back to `pane_title`).
- `mode` / `turns` / `errors` are computed in the same backward scan because it
  is free. They feed the future #2 "stuck?" heuristic. **They are NOT rendered
  by this feature** — populated only so #2 needs no second scan.

### Edge cases

- File absent / empty / all-garbage → `{ doing: "", mode: null, turns: 0, errors: 0 }`.
- Offset cache: if the file shrank (mtime changed, size < offset — e.g. a new
  session reused the path) → reset offset to 0 and re-parse from the top.
- Multiple Claudes sharing a cwd with NO hook stamp → caller cannot pick the
  right transcript; it falls back to `pane_title` (degrade gracefully, never
  show a confidently-wrong line).

## Component 3: cc-status wiring & rendering

- `Pane.transcript?: string` added in `src/claude-tmux.ts`; `claudePanes()` adds
  `#{@claude_transcript}` to its `list-panes -F`.
- `Row` gains `doing: string`. In `refresh()`:
  `doing = parseTranscriptTail(transcript).doing || pane_title`, where
  `transcript = pane.transcript ?? newestTranscriptForUniqueCwd(cwd)`.
- `formatRow()` (`bin/cc-status.ts:243-244` and the grouped branch `:218-229`):
  - **Drop `r.ver`** from line 2 and from the grouped tail.
  - Render `r.doing` in the doing slot.
  - Widen `titleBudget` to `cols - NAME_COL` (no version reserved on the right).
  - `Row.ver` may stay populated but unrendered, or be removed entirely — decided
    in the implementation plan.
- `waiting` panes keep showing the screen-scraped prompt (unchanged — not from
  the transcript).

## Rendering examples

Flat sessions:

```
● busy     bp#704            ⎇ feat/auth  ✎3 ↑1   1m12s
             Edit  src/auth/middleware.ts
● idle     bp#710            ⎇ main
             ✓ done: refactored token store, all tests green
◓ waiting  db#12             ⎇ migrate            45s
             Do you want to proceed?
```

Grouped session (the showcase — exact mapping via the hook):

```
  bp#704  (3 panes)                    ⎇ feat/auth ✎3
● busy       w1  Edit  src/auth/middleware.ts          1m12s
● busy       w2  Grep  "validateSession"                 8s
● idle       w3  ✓ committed and pushed to origin       2m
```

## Testing

- `parseTranscriptTail` — unit tests with fixture `.jsonl` strings: tool_use
  cases per tool, text case, trailing-meta case, empty/garbage lines, error runs,
  unknown entry types. No tmux, no real Claude.
- Cache — write a temp file, parse; append a line + bump mtime; re-parse and
  assert only the delta was read (assert via `turns` delta) and that an unchanged
  mtime short-circuits. Test the file-shrank reset path.
- `cc-hook` — feed sample event JSON on stdin; assert the `@claude_transcript`
  write; assert malformed/empty stdin is a no-op that exits 0.
- `formatRow` — extend existing tests for dropped VER + the doing slot in both
  flat and grouped branches.
- **Never** test `send`/idle against real Claude sessions (per CLAUDE.md).

## Scope / YAGNI

- In scope: hook transcript stamping, `parseTranscriptTail`, doing-line render,
  VER drop.
- Populated-but-not-rendered: `mode`, `turns`, `errors` (groundwork for #2).
- Out of scope: the #2 "stuck?" glyph rendering, #3 git state (already shipped),
  cost/token sums, expandable detail pane.

## Constraints carried from research

- Transcript↔pane mapping is not 1:1 for un-hooked panes — degrade to `pane_title`.
- The `.jsonl` schema is internal — tolerate unknown/malformed entries.
- Fixed-width columns: SESS 38 / STATE 16 / (VER 8 being removed) / doing fills
  the remainder.
