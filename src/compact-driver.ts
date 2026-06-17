// compact-driver — drives a context-pressured Claude pane through the
// /session-handoff → /clear → /resume-handoff reset, one step per tick, gated on
// the pane being idle. The flow is one declarative list (COMPACT_FLOW) so a skill
// rename is a one-line edit. decide() is the pure transition core; CompactDriver
// (next task) is the in-memory orchestrator that performs the sends.

/** Render/status label for a pane's compact sequence. */
export type CompactStep = "handoff" | "clear" | "resume" | "paused" | "error";

/** How a step's completion is detected. */
export type DoneSignal = "fileFresh" | "idle";

export interface CompactStepDef {
  name: "handoff" | "clear" | "resume"; // drives the render label
  command: string; // exact slash text pasted into the pane
  done: DoneSignal; // completion detector for this step
}

// EDIT HERE if a skill is renamed — the only place command strings live.
export const COMPACT_FLOW: CompactStepDef[] = [
  { name: "handoff", command: "/session-handoff", done: "fileFresh" },
  { name: "clear", command: "/clear", done: "idle" },
  { name: "resume", command: "/resume-handoff", done: "idle" },
];

/** A sent step that does not complete within this window errors out. */
export const STEP_DEADLINE_MS = 120_000;
/** Idle-signal steps must hold idle this long after the send before completing. */
export const SETTLE_MS = 800;

export type PaneLifecycle = "busy" | "waiting" | "idle" | "unknown";

export interface DecideInput {
  index: number; // current step index into COMPACT_FLOW
  sent: boolean; // has the current step's command been pasted yet
  beganAt: number; // epoch ms the sequence started (baseline for fileFresh)
  sentAt: number; // epoch ms the current step's command was pasted (0 if unsent)
  state: PaneLifecycle; // the pane's reconciled lifecycle state this tick
  handoffMtime: number | null; // mtime of the handoff file (null = absent)
  now: number; // epoch ms
}

export type CompactAction =
  | { kind: "send"; command: string }
  | { kind: "advance" }
  | { kind: "wait" }
  | { kind: "pause" }
  | { kind: "error" };

/**
 * Pure transition for one in-flight pane this tick. A `waiting` pane always pauses
 * (a paste can't answer a blocking prompt). An unsent step waits for idle, then
 * sends — and never times out before sending, so a busy pane at confirm time is
 * tolerated. Once sent, the step completes on its done-signal (handoff-file freshness
 * or a settled idle) or errors past the deadline.
 */
export function decide(i: DecideInput): CompactAction {
  const step = COMPACT_FLOW[i.index];
  if (i.state === "waiting") return { kind: "pause" };
  if (!i.sent) {
    return i.state === "idle" ? { kind: "send", command: step.command } : { kind: "wait" };
  }
  if (i.now - i.sentAt > STEP_DEADLINE_MS) return { kind: "error" };
  const done =
    step.done === "fileFresh"
      ? i.handoffMtime != null && i.handoffMtime > i.beganAt && i.state === "idle"
      : i.state === "idle" && i.now - i.sentAt >= SETTLE_MS;
  return done ? { kind: "advance" } : { kind: "wait" };
}
