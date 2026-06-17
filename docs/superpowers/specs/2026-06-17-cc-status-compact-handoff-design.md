# cc-status — context-compact via handoff sequence

**Date:** 2026-06-17
**Status:** Approved, ready for planning
**Backlog item:** #4 "Auto-compact trigger" (reframed to integrate the user's
`/session-handoff` → `/clear` → `/resume-handoff` skills instead of `/compact`).

## Problem

A long-running Claude pane eventually nears its context window. The lossy fix is
`/compact`. The user already owns a richer reset: `/session-handoff` writes a
durable intent artifact, `/clear` wipes context, `/resume-handoff` reads the
artifact back and reconciles against git. Run in sequence, that is a
context reset that **preserves intent** instead of summarizing it away.

cc-status already sees per-pane context pressure (`ctxPct`/`ctxBand`, folded out
of the transcript by `parseTranscriptTail`) and already owns the safe send path
(`ccPaste`) and the idle/busy/waiting state machine (`reconcileState`). This
feature wires those together so a pressured pane can be reset from the control
center with one confirmed keystroke.

## Decisions (locked during brainstorming)

1. **Offer-only, never auto-fire.** A pressured row *arms* a keystroke; cc-status
   never sends a destructive command unprompted. (`/clear` is irreversible; the
   whole codebase is paranoid about false-idle injection.)
2. **One up-front confirm, then hands-off.** After the confirm popup, the
   sequence runs `/session-handoff` → wait → `/clear` → `/resume-handoff`
   back-to-back with no further prompts.
3. **Arm threshold: `ctxPct` > 30%.** Dedicated low threshold (not tied to a
   display band). The keystroke is live anytime usage is past 30%; the glyph's
   visual **intensity tracks `ctxBand`** (quiet at 30%, escalating near the wall)
   so an early-armed fleet does not scream.
4. **State machine that only advances on idle.** The sequence is multi-step and
   crosses a `/clear` boundary, so it is driven as a per-pane state machine that
   fires each step on a tick where the pane is idle, using the existing
   busy→idle edge plus a deterministic per-step completion signal.
5. **In-memory driver (not pane-option-persisted).** The sequence lives ~1–2
   minutes and its failure resting-points are safe (handoff written, or already
   cleared), so transient in-process state is preferred over `@cc_compact_step`
   persistence. (Approach 1 over Approach 2.)

## Flow

```
pane ctxPct > 30%        → row arms: compact glyph (intensity by ctxBand)
press `c` on that row    → styled display-popup confirm ("compact session?")
confirm (y/Enter)        → compactDriver.begin(pane); hands-off from here:
  S1  send "/session-handoff"                  done: handoff file mtime fresh AND idle
  S2  send "/clear"                            done: screen settles / idle
  S3  send "/resume-handoff"                   done: idle after reconcile → entry cleared
mid-sequence `waiting`   → driver PAUSES, hands back to user (no blind next-step)
per-step timeout / `x`   → abort to error glyph; pane left at safe resting point
```

**S1 assumes `/session-handoff` writes the handoff file in that same turn** (its
direct-save path), because the `fileFresh` signal is what advances the sequence.
If the skill instead drafts-and-presents and waits without saving, `fileFresh`
never trips and S1 deadlines to `error` — the fix is to add a trigger phrase to
the one `command` string in `COMPACT_FLOW` (the single tunable knob), not to
touch the driver. The bare command is the default; tune it there if needed.

## Components

### Library additions — `src/claude-tmux.ts`

- **`handoffPath(panePath): Promise<string>`** — mirrors the skill's canonical
  derivation exactly: `project = basename(git toplevel of panePath)`,
  `slug = branch | project` (branch with `/`→`-`, falling back to project on
  detached HEAD), → `~/.claude/docs/handoffs/<project>/context-<slug>.md`. The
  driver stats this for the S1 completion signal. Branch already lives in
  `GitState`; toplevel/project are derived here.
- **`armCompact(ctxTokens, model): boolean`** — pure: `(ctxPct(ctxTokens, model)
  ?? 0) > 30`. The arm predicate, unit-tested alongside `ctxPct`/`ctxBand`.
- **`type CompactStep = "handoff" | "clear" | "resume" | "paused" | "error"`**.

Sending stays on the existing `ccPaste(dest, msg)`. No change to `ccPaste`.

### The driver — `src/compact-driver.ts` (new, isolated unit)

Self-contained so the state machine is testable without a TUI or real panes.

- State: `Map<paneId, { step: CompactStep; startedAt: number; handoffPath: string;
  deadline: number }>`.
- **`begin(pane)`** — seed a sequence (called on confirm). Resolves `handoffPath`,
  sets the step index to 0 (`COMPACT_FLOW[0]`), stamps `startedAt`/`deadline`, and
  fires that step's `command` send.
- **`tick(panes, now)`** — called each monitor repaint. For each in-flight pane:
  read its reconciled state (idle / busy / **waiting**) and the handoff-file
  mtime, then decide: fire the next send, keep waiting, pause, or abort. Returns
  the per-pane `CompactStep` for rendering.
- **`abort(paneId)`** — `x` key or timeout; drops the entry to `error` (or removes
  it) leaving the pane untouched.

Sends are performed through an **injected `paste` function** (defaults to
`ccPaste`) so tests assert "would send `/clear`" without touching tmux.

**The flow is one declarative list — the single source of truth.** The driver
holds no hard-coded command strings; it walks an exported `COMPACT_FLOW` array and
advances an index per pane. Renaming a skill (`/session-handoff` →
`/save-context`, etc.) is a **one-line edit** to this list and nothing else:

```ts
type DoneSignal = "fileFresh" | "idle"; // how a step's completion is detected

interface CompactStepDef {
  name: CompactStep; // "handoff" | "clear" | "resume" — drives render label
  command: string;   // exact slash text sent via the injected paste fn
  done: DoneSignal;  // completion detector for this step
}

// EDIT HERE if a skill is renamed — the only place command strings live.
export const COMPACT_FLOW: CompactStepDef[] = [
  { name: "handoff", command: "/session-handoff", done: "fileFresh" },
  { name: "clear",   command: "/clear",           done: "idle" },
  { name: "resume",  command: "/resume-handoff",  done: "idle" },
];
```

`tick()` is generic over the list: for the current step it fires `command` once,
then waits on `done`. The two detectors, strongest-available (Approach 1):

| `done` | Completion condition |
| --- | --- |
| `fileFresh` | `stat(handoffPath).mtime > startedAt` **AND** pane idle (deterministic — exact path known) |
| `idle` | pane settled to idle (covers both the near-instant `/clear` and the busy→idle after the resume reconcile turn) |

Adding/removing a step is editing the array — the driver, render labels (derived
from `name`), and tests all key off it, so the flow stays consistent by
construction. Tests inject their own `COMPACT_FLOW` to exercise edge shapes.

Guards:
- A **`waiting`** state at any step → `step = "paused"`, surfaced on the row, no
  further sends until the user intervenes.
- A per-step **deadline** (≈120s) → `step = "error"`.
- Both leave the pane at a safe resting point (handoff written, or already
  cleared) the user can finish manually.

### cc-status wiring — `bin/cc-status.ts`

- **Keymap (list mode):** `case "c"` → open the confirm popup for `cursorPane`,
  only if that row is armed (`armCompact` true). `case "x"` → `compactDriver.abort`
  the cursor row if a sequence is in flight.
- **Quit guard:** when `compactDriver` holds any in-flight sequence, `q` does not
  quit immediately — it warns `compact in progress on N pane(s) — quit anyway?
  (y/N)` (reusing the existing confirm mode) and only exits on `y`. Ctrl-C still
  hard-exits. Keeps the user from abandoning a sequence blind.
- **Confirm popup:** reuse the existing `display-popup` builder from spawn-session
  (rounded blue border, title `" compact session "`, shows target session +
  fish-abbreviated cwd + the 3-step sequence; `read -rsn1` so Ctrl-C cancels
  instantly). On confirm → `compactDriver.begin(pane)`.
- **Driver advance:** `compactDriver.tick(...)` is called inside the existing
  repaint loop (already a 120ms cadence while any row is busy — the in-flight
  sequence keeps it live).
- **Render:** armed rows show `GLYPHS.compact` colored by `ctxBand`; in-flight
  rows show a per-step indicator (`handoff…` / `clear…` / `resume…`); `paused`
  and `error` get distinct treatment. Slots into the row-1 metrics cluster
  alongside the existing context-aware fields.

### Glyphs — `src/glyphs.ts`

New `GLYPHS.compact` family: an arm/compress icon plus per-step indicators (or
reuse the existing braille spinner for in-flight). Nerd Font `\u{…}` escapes with
the codepoint noted in a trailing comment, picked from the Nerd Font cheat sheet,
referenced via `GLYPHS` everywhere — including tests, so an icon change stays a
one-line edit the suite tracks.

## Testing — `tests/`

- **Pure:** `armCompact` boundary at exactly 30%; `handoffPath` derivation for the
  branch case and the detached-HEAD → project fallback.
- **Driver:** feed synthetic `(state, handoffMtime, now)` sequences into `tick()`
  and assert the `handoff → clear → resume → done` transitions, that a `waiting`
  state pauses, and that a passed deadline errors. Sends go through the injected
  `paste` fn, so the test asserts the *intended* command without touching tmux.
- **Never** exercise the real send / `/clear` against a live Claude pane (test
  rule): the driver's `paste` injection is exactly what keeps the suite safe.

## Quitting cc-status mid-sequence (recovery contract)

The driver is in-memory (decision 5), so quitting cc-status drops the in-flight
`Map` and the sequence stops where it was. **Step ordering makes this safe**: the
handoff — the artifact that preserves intent — is written *first* and is durable
on disk, so the only context-destructive step (`/clear`) never runs without a
recovery file already present.

| Quit during… | Pane state | Severity |
| --- | --- | --- |
| S1 wait (handoff being written — the long, likely window) | handoff written/writing, context intact, idle | safe (best resting point) |
| S1→S2 gap | handoff on disk, context intact | safe |
| S2→S3 gap (cleared, resume not yet sent — one ~120ms tick) | context wiped, no auto-resume; **handoff file on disk** | recoverable: one `/resume-handoff` |
| S3 wait (resume already sent) | resume runs independently of cc-status | safe (completes on its own) |

**Recovery contract:** on a fresh cc-status start there is no driver state to
restore and none is needed. An orphaned "cleared-but-not-resumed" pane is
recovered by the user (or a relaunched sequence) running `/resume-handoff`, which
reads the persisted handoff file. This durable-file + safe-ordering property is
why driver persistence (Approach 2 / `@cc_compact_step`) is *not* adopted — see
decision 5.

## Out of scope

- Auto-firing (offer-only, decision 1).
- Persistence across a cc-status restart (decision 5 / Approach 1).
- `/compact` itself — replaced by the handoff sequence.
- The `?` help overlay entry documenting `c`/`x` — that is backlog item #3,
  tracked separately.
