# Doing-line: show the user's prompt while a pane is busy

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

While a pane is **busy**, the row shows BOTH the **user's prompt** for the turn and
the **live agent action**, on two stacked doing-lines:

```
● busy   bp#721                                      ⎇ dev-…static  ✎1 ↑35
          how to smoke test it                                     4m 47s   ← prompt (glyph) + elapsed
         ⠼ Bash  Watch rerun and report conclusion                          ← spinner + live action
```

So a scan reads "what each agent was told to do" *and* "what it's doing right now".
When the pane goes **idle**, the prompt line disappears and the row collapses to a
single doing-line = its last assistant action (`doing`/title) as a completion cue.

> **Revision 1 (2026-06-15):** original design showed the prompt only in the
> idle→busy *gap*; changed to **persist the prompt for the whole busy turn**
> (option A) — no longer cleared on the first assistant entry; the render layer
> hides it once idle.
> **Revision 2 (2026-06-15):** the prompt and the live action are shown on
> *separate* lines while busy (prompt above, spinner+action below) instead of the
> prompt replacing the action. A busy-with-prompt row is therefore 3 physical lines
> (header + prompt + action); a grouped busy child is 2.

Non-goals: no change to idle/busy/waiting classification. The prompt is never shown
on an idle pane.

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

- **assistant entry:** unchanged — recompute `acc.doing`. It does **not** clear
  `pendingPrompt` (option A: the prompt persists for the whole turn).
- **user entry:**
  - if `promptSource ∈ {"typed", "queued"}` → `acc.pendingPrompt = cleanPrompt(content)`.
  - `tool_result` blocks still drive `acc.errors` exactly as today, and leave
    `pendingPrompt` untouched.
  - `system` promptSource (and any other value) leaves `pendingPrompt` untouched.

So `pendingPrompt` is simply "the most recent typed/queued user prompt", persisting
until the next such prompt replaces it. The transcript fold no longer models the
gap; *hiding the prompt once idle is a render-layer decision* (§4). The
streaming/byte-offset cache in `readTranscriptTail` is unaffected.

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
- `formatRow` returns a variable-length `string[]` (the lines to print, in order)
  rather than a fixed `[l1, l2]`. With `showPrompt = r.state === "busy" && !!r.prompt`:
  - **showPrompt** → flat: `[header, glyph+prompt (+elapsed), spinner+action]` (3 lines);
    grouped: `[lead+win+prompt (+elapsed), indent+spinner+action]` (2 lines). The
    spinner sits on the **action** line; the elapsed timer pairs with the **prompt**
    line; the prompt line has no spinner.
  - **otherwise** → the prior layout: one doing-line (`spinner+action`, elapsed
    flush-right); flat = 2 lines, grouped = 1.
- `itemHeight` matches: `base = grouped ? 1 : 2`, `+1` when `r.state === "busy" && r.prompt`.
  The viewport math (`fitCount`/`rangeFits`/`maxScrollTop`) derives from it, so scrolling
  adapts to the taller rows. `renderFrame` pushes every line `formatRow` returns.
- The `(you)` suffix, `fit`, `truncate`, and per-state color all apply unchanged to
  the result. `` width is measured by the existing `Bun.stringWidth` path, so
  the flush-right elapsed alignment stays correct.

### 5. Tests (`tests/claude-tmux.test.ts`)

- `cleanPrompt`: plain text, multi-line (first line wins), slash-command wrapper
  (returns `/cmd`), system-reminder-wrapped text (stripped), empty input.
- `foldTail` sequence:
  - user(`typed`) → `prompt` set, `doing` still the prior assistant action.
  - then assistant → `prompt` **persists**, `doing` updated; a new typed prompt replaces it.
  - `tool_result` user entry → `prompt` unchanged, `errors` updated.
  - `system` promptSource → ignored.
  - `queued` promptSource → treated like `typed`.
- `foldTail`: a typed prompt followed by a later assistant entry → `prompt` **persists**.
- `formatRow`: a `busy` row shows the glyph+prompt over `doing`; an `idle` row hides
  the prompt and reverts to `doing`/title; a `busy` row with empty `prompt` falls back.

## Edge cases

- **Whole-turn task context:** while busy, the doing-line shows the prompt the agent
  is working on, not the momentary action — the operator always sees the task.
- **Idle reverts:** once the pane is idle, the prompt is hidden and the last assistant
  action shows as a completion cue (the prompt is never shown on an idle pane).
- **Already-busy on launch / no transcript:** `prompt` is `""`, falls back to
  `doing`/title.
- **Glyph width:** measured by `Bun.stringWidth`, so elapsed alignment is unaffected.
- **New turn:** a fresh `typed`/`queued` prompt overwrites `pendingPrompt` before the
  pane re-enters busy, so the prompt shown always matches the current turn.
