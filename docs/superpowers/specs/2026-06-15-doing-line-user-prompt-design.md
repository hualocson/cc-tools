# Doing-line: show the user's prompt in the idle→busy gap

**Date:** 2026-06-15
**Status:** Design approved, ready for implementation plan

## Problem

The `cc-status` doing-line (line 2 of each pane row) shows what a Claude agent is
doing, derived from the transcript tail by `foldTail` in `src/claude-tmux.ts`.
`doing` is recomputed **only from assistant messages** — the last content block of
each assistant entry (`tool_use` → `"<Name>  <arg>"`, else the first line of the
last text block). `user` entries are read but only to drive the trailing
tool-result error counter; they never touch `doing`.

When a pane flips **idle → busy**, the user's freshly-typed prompt lands in the
transcript *before* the assistant emits its first action of the turn. Because
`foldTail` ignores user messages, the doing-line keeps showing the **previous
turn's last assistant action** (stale) for the first seconds of "busy", until the
agent responds. The operator scanning panes sees the wrong thing in exactly the
window they most want to know "what was this agent just told to do?".

## Goal

During the gap between a user submitting a prompt and the agent's first action of
that turn, the doing-line shows the **user's prompt** (prefixed with a distinct
glyph), then hands back to the live assistant action line once the agent responds.

Non-goals: the prompt does **not** persist for the whole turn (it only fills the
gap); no change to idle/busy/waiting classification; no change to the elapsed
timer or layout.

## Key transcript facts (verified against real transcripts)

User entries carry a `promptSource` field:

- `"typed"` (821× across local transcripts) — human typed it.
- `"queued"` (13×) — human queued it while the agent was busy.
- `"system"` (69×) — injected (task-notifications, shell-reset, etc.) — **not** human.

So "the user message that was sent" is reliably `promptSource ∈ {typed, queued}`.
Slash commands / skills also arrive as user entries, but their text is either a
`<command-name>…</command-name>` wrapper or a large expanded skill body, which must
not flood the line.

## Approach (chosen: A — track in `foldTail`, expose structurally)

State lives in `TailAcc`, so the prompt rides the existing incremental fold. The
display glyph and styling stay in the render layer (`cc-status`), where per-state
colors already live. Both branches stay unit-testable through `foldTail`/`accInfo`,
matching the existing `doing` tests.

Approaches considered and rejected:

- **B — bake the glyph into `doing` inside the library.** Fewer moving parts, but
  couples a display glyph into the library, can't be colored separately from a real
  action line, and the two cases are harder to test apart.
- **C — compute the selection in `cc-status`.** Re-derives turn ordering the fold
  already has; worst fit with the streaming model.

## Design

### 1. Data model (`src/claude-tmux.ts`)

- `TailAcc` gains `pendingPrompt: string`, defaulted to `""` in `emptyTailAcc()`.
- `TailInfo` gains `prompt: string`. `doing` keeps its current meaning ("last
  rendered assistant action; `""` when nothing extractable").
- `accInfo` returns `{ doing, prompt, mode, turns, errors }` with
  `prompt = acc.pendingPrompt`.

### 2. `foldTail` logic

- **assistant entry:** unchanged (recompute `acc.doing`) **plus**
  `acc.pendingPrompt = ""` — the agent has acted, the gap is over.
- **user entry:**
  - if `promptSource ∈ {"typed", "queued"}` → `acc.pendingPrompt = cleanPrompt(content)`.
  - `tool_result` blocks still drive `acc.errors` exactly as today, and must **not**
    clear `pendingPrompt` (a tool result is the agent's own loop, not a new action —
    only an assistant entry closes the gap).
  - `system` promptSource (and any other value) leaves `pendingPrompt` untouched.

Ordering note: `foldTail` folds entries in file order, so a typed user entry sets
`pendingPrompt` and the next assistant entry clears it — the streaming/byte-offset
cache in `readTranscriptTail` is unaffected (it just folds whatever new lines
appended).

### 3. `cleanPrompt(content)` — new exported pure helper

Input is the user entry's `message.content` (string or content-block array).

1. Resolve text: string content → itself; array → the first `text` block's `text`.
2. If the text contains `<command-name>`, extract its inner value and return that
   (e.g. `/code-review`) — ignore the expansion / stdout entirely.
3. Else strip wrapper/noise blocks: `<system-reminder>…</system-reminder>`,
   `<local-command-stdout>…</local-command-stdout>`,
   `<local-command-caveat>…</local-command-caveat>`, `<command-message>…`,
   `<command-args>…`.
4. Return the first non-empty line, internal whitespace collapsed. Width is left to
   the existing `fit`/`truncate` in the render layer.
5. Empty / no extractable text → `""`.

### 4. Render (`bin/cc-status.ts`)

- Add `PROMPT_GLYPH = ""` (Nerd Font user/prompt glyph, U+EDC5 / ``).
- `Row` gains `prompt: string`, defaulted `""` in `buildRows` and filled in
  `refresh()` from `parseTranscriptTail` alongside `doing` (~line 753):
  `r.prompt = tpath ? (await parseTranscriptTail(tpath)).prompt : ""`.
- At the two doing sites (~`:259` and `:283`), the displayed action becomes:
  `r.prompt ? `${PROMPT_GLYPH} ${r.prompt}` : (r.doing || r.title) || "—"`.
- The `(you)` suffix, `fit`, `truncate`, and per-state color all apply unchanged to
  the result. `` width is measured by the existing `Bun.stringWidth` path, so
  the flush-right elapsed alignment stays correct.

### 5. Tests (`tests/claude-tmux.test.ts`)

- `cleanPrompt`: plain text, multi-line (first line wins), slash-command wrapper
  (returns `/cmd`), system-reminder-wrapped text (stripped), empty input.
- `foldTail` sequence:
  - user(`typed`) → `prompt` set, `doing` still the prior assistant action.
  - then assistant → `prompt` cleared, `doing` updated.
  - `tool_result` user entry → `prompt` unchanged, `errors` updated.
  - `system` promptSource → ignored.
  - `queued` promptSource → treated like `typed`.

## Edge cases

- **Stale gap removed:** the previous turn's assistant action no longer shows during
  idle→busy — the fresh prompt does.
- **Already-busy on launch / no transcript:** `prompt` is `""`, falls back to
  `doing`/title — current behavior preserved.
- **Glyph width:** measured by `Bun.stringWidth`, so elapsed alignment is unaffected.
- **Queued mid-turn:** a `queued` prompt sets `pendingPrompt`; if the agent is still
  acting, the next assistant entry clears it. When the current turn ends and the
  queued message starts a new turn, its `pendingPrompt` fills the new gap.
