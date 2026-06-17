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

export interface CompactDeps {
  paste: (paneId: string, command: string) => Promise<void>;
  mtimeOf: (path: string) => Promise<number | null>;
}

interface Entry {
  paneId: string;
  handoffPath: string;
  beganAt: number;
  index: number;
  sent: boolean;
  sentAt: number;
  status: "active" | "paused" | "error";
}

/** A minimal view of a row the driver needs — cc-status's Row is structurally compatible. */
export interface PaneStateView {
  paneId: string;
  state: PaneLifecycle;
}

/**
 * In-memory orchestrator for compact sequences. One Entry per in-flight pane,
 * advanced by tick() each refresh. State is transient: if cc-status restarts
 * mid-sequence the pane is left at a safe resting point (the handoff file is written
 * before /clear ever runs). Sends and mtime reads go through injected deps so the
 * suite never touches tmux or runs a real /clear.
 */
export class CompactDriver {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly deps: CompactDeps) {}

  /** Seed a sequence for a pane (called on confirm). No-op if one is already in flight. */
  begin(paneId: string, handoffPath: string, now: number): void {
    if (this.entries.has(paneId)) return;
    this.entries.set(paneId, {
      paneId,
      handoffPath,
      beganAt: now,
      index: 0,
      sent: false,
      sentAt: 0,
      status: "active",
    });
  }

  /** Drop a sequence — called on user cancel (x key). tick() handles vanished panes automatically. */
  abort(paneId: string): void {
    this.entries.delete(paneId);
  }

  /** Count of tracked sequences (active/paused/error) — for the quit guard. */
  active(): number {
    return this.entries.size;
  }

  /** Render label for a pane's sequence, or null when none. */
  renderStep(paneId: string): CompactStep | null {
    const e = this.entries.get(paneId);
    if (!e) return null;
    if (e.status === "paused") return "paused";
    if (e.status === "error") return "error";
    return COMPACT_FLOW[e.index].name;
  }

  /**
   * Advance every active sequence by one decision. `rows` carries each pane's
   * reconciled state; a missing pane drops its sequence. Reads the handoff mtime
   * only for the active fileFresh step. `deps` may be passed per-call (tests vary
   * the mtime map); defaults to the constructor deps.
   */
  async tick(rows: PaneStateView[], now: number, deps: CompactDeps = this.deps): Promise<void> {
    const byId = new Map(rows.map((r) => [r.paneId, r.state]));
    for (const e of [...this.entries.values()]) {
      if (e.status !== "active") continue; // paused/error are terminal until aborted
      const state = byId.get(e.paneId);
      if (state === undefined) {
        this.entries.delete(e.paneId); // pane closed
        continue;
      }
      // Loop within a single tick so that an `advance` immediately tries the next step.
      // This lets fileFresh → clear and clear → resume happen in one tick without
      // requiring an extra refresh cycle.
      let keepGoing = true;
      while (keepGoing && this.entries.has(e.paneId) && e.status === "active") {
        const step = COMPACT_FLOW[e.index];
        const handoffMtime =
          step.done === "fileFresh" && e.sent ? await deps.mtimeOf(e.handoffPath) : null;
        const action = decide({
          index: e.index,
          sent: e.sent,
          beganAt: e.beganAt,
          sentAt: e.sentAt,
          state,
          handoffMtime,
          now,
        });
        switch (action.kind) {
          case "send":
            await deps.paste(e.paneId, action.command);
            e.sent = true;
            e.sentAt = now;
            keepGoing = false; // sent — stop until next tick
            break;
          case "advance":
            e.index += 1;
            if (e.index >= COMPACT_FLOW.length) {
              this.entries.delete(e.paneId); // sequence complete
              keepGoing = false;
            } else {
              e.sent = false;
              e.sentAt = 0;
              // continue loop to immediately try sending the next step
            }
            break;
          case "pause":
            e.status = "paused";
            keepGoing = false;
            break;
          case "error":
            e.status = "error";
            keepGoing = false;
            break;
          case "wait":
            keepGoing = false;
            break;
        }
      }
    }
  }
}
