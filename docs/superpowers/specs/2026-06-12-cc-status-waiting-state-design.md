# cc-status: detect a "waiting for user answer" state

**Date:** 2026-06-12 · **Branch:** `feat/preview-transcript-mode` (current) · **Status:** design approved

## Problem

`cc-status` classifies every Claude pane into two states: `busy` or `idle`
(`classifyState` in `src/claude-tmux.ts`). When a Claude is **blocked on a
prompt** — a permission request, plan approval, tool confirmation, or an
`AskUserQuestion` menu — the screen is static and shows no "esc to interrupt"
working line, so it falls into `idle`, indistinguishable from "done and at rest."

That hides the single most useful signal in a multi-Claude monitor: *which Claude
is blocked waiting on me right now*. The same blind spot is a footgun for
`--if-idle` sends — `paneIsIdle` reports a blocked Claude as idle, so a message
gets pasted into a pane that's actually awaiting a numbered menu answer.

A secondary issue surfaced during design: the current frame-1 handling commits a
freshly-seen pane to a guessed state, which can flip on the next frame (flicker).

## Goals

- Add a third real state, **`waiting`**, surfaced distinctly in the monitor.
- Make detection robust to wording changes in Claude Code's prompts.
- Share one detector between display and send-gating so they never disagree.
- Render a neutral **placeholder** on a pane's first observation instead of a
  guessed state, removing first-frame flicker.

## Non-goals

- Splitting `busy` into "generating" vs "running a tool" — out of scope.
- Reordering/sorting rows by state — rows stay positionally stable.
- Changing `ccPaste` delivery or how prompts are *answered* — this is detection
  and gating only.

## State model

Four rendered states: **busy · waiting · idle · placeholder** (`unknown`).

`placeholder` is not a classification outcome; it is the "only one frame seen so
far, not enough to classify" case. It appears for ~1 refresh tick when a pane is
first observed, then the pane classifies normally.

## Detection: `isWaitingPrompt`

New **pure** function in `src/claude-tmux.ts`:

```ts
isWaitingPrompt(capture: string): boolean
```

Layered recognition:

- **Structural (primary):** a visible line matching the numbered-menu selection
  cursor — `/❯\s+\d+\.\s/` (e.g. `❯ 1. Yes`). Catches permission prompts,
  plan-approval, tool confirmations, and `AskUserQuestion` uniformly, and is
  resilient to copy changes.
- **Known-phrase backstop:** `/\b(Do you want to proceed|Would you like to proceed)\b/`
  for any blocking prompt that does not render the numbered-menu shape.

Returns true if either layer matches.

> **TDD validation step (must do before locking the regexes):** capture a real
> live permission prompt with `tmux capture-pane -p` and confirm the exact glyph
> (`❯`, U+276F) and spacing match the structural regex. Adjust the pattern to the
> real bytes; do not ship the regex on assumption alone.

### Bias and false positives

Consistent with the existing "bias toward busy" safety stance: a false `waiting`
only mislabels a row in the display and (via send-gating) *skips* a send — the
same harmless direction as a false `busy`. A false "not waiting" is the dangerous
direction and is avoided by the layered match. `capture-pane -p` captures only the
visible screen (not scrollback), so a menu scrolled out of view won't match.

## Classification: `classifyState`

Return type changes from `{ busy: boolean; timer }` to:

```ts
{ state: "busy" | "waiting" | "idle"; timer: string | null }
```

It always receives two real frames, so it never returns `placeholder`.
Precedence (order matters):

1. `esc to interrupt` present, or an elapsed timer parsed → **busy**
   (active generation never coexists with a menu).
2. `isWaitingPrompt(cur)` → **waiting**.
3. `prev !== cur` (screen moved between frames) → **busy** (diff backstop, kept).
4. else → **idle**.

Putting `waiting` above the diff backstop prevents a freshly-painted prompt from
flickering as `busy` for one frame.

## Placeholder: `buildRows` (`bin/cc-status.ts`)

`buildRows` owns the first-observation placeholder, replacing today's
`const prev = prevScreens.get(p.paneId) ?? cur` frame-1 trick:

- If `!prevScreens.has(p.paneId)` (genuine first observation) → `state: "unknown"`,
  `timer: null`.
- Else → `classifyState(prev, cur)`.

After the first refresh populates `prevScreens`, the pane classifies normally on
every subsequent tick. `paneIsIdle` has no first-frame notion (it captures two
frames itself), so the placeholder is a monitor-display concept only.

## Rendering (`bin/cc-status.ts`)

`Row.busy: boolean` becomes `Row.state: "busy" | "waiting" | "idle" | "unknown"`.
`Row.timer` stays. `formatRow` STATE column:

| state       | render                  | style          |
| ----------- | ----------------------- | -------------- |
| `busy`      | `● busy <timer>`        | unchanged      |
| `waiting`   | `◆ waiting`             | yellow + bold  |
| `idle`      | `○ idle`                | unchanged      |
| `unknown`   | `· …`                   | dim / grey     |

- Footer tally gains waiting: `N sessions · X busy · Y waiting · …`.
- `formatHeader` group line keeps its busy count and gains a waiting count; both
  derive from `r.state` (`group.filter(r => r.state === "busy")`, etc.).
- No reordering — rows stay positionally stable across frames.
- `HELP` text updated to describe the waiting (`◆`) and placeholder (`· …`) states.

Glyphs/colors (`◆`, `· …`, yellow) are the proposed defaults and may be tuned
during implementation.

## Send-gating (`paneIsIdle`)

One added guard, after the existing `esc to interrupt | timer` early-return:

```ts
if (isWaitingPrompt(a)) return false;
```

A Claude blocked on a menu is no longer reported safe-to-send, so `cc-msg
--if-idle` skips it. `paneIsIdle` still returns a boolean — no placeholder here.

## Testing (`tests/claude-tmux.test.ts`)

`isWaitingPrompt` and `classifyState` are pure → table-test with fixture captures:

- **Permission prompt** (`❯ 1. Yes` shape) → `isWaitingPrompt` true; `classifyState`
  → `waiting`.
- **Known-phrase only** (no numbered menu) → `isWaitingPrompt` true.
- **Generating screen** (`esc to interrupt` / timer) → `classifyState` → `busy`,
  not `waiting` (precedence rule 1 wins).
- **Idle prompt** (empty, static) → `classifyState` → `idle`; `isWaitingPrompt` false.
- Update the existing `classifyState` test for the new 3-way return shape.
- `buildRows`: a pane absent from `prevScreens` → `state: "unknown"`; a pane
  present and unchanged → its classified state.

Per repo rule, never test `send`/`--if-idle` against real Claude sessions; the
pure unit tests cover the `paneIsIdle` waiting branch via `isWaitingPrompt`.

## Files touched

- `src/claude-tmux.ts` — add `isWaitingPrompt`; change `classifyState` return
  shape and precedence; add the `paneIsIdle` waiting guard.
- `bin/cc-status.ts` — `Row.state` replaces `Row.busy`; `buildRows` placeholder
  branch; `formatRow` / `formatHeader` / footer / `HELP` rendering.
- `tests/claude-tmux.test.ts` — new fixtures and the cases above.

## LEARNINGS candidate (propose after implementation)

Under `## tmux` or `## Terminal UI`: a multi-pane TUI monitor should render an
explicit placeholder on first observation rather than committing to a classified
state from a single frame — guessing from one frame flickers on the next.
