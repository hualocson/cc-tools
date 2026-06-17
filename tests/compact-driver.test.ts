// Unit tests for src/compact-driver.ts. Pure decide() core + injected-dep orchestration.
import { describe, expect, test } from "bun:test";
import {
  decide,
  COMPACT_FLOW,
  STEP_DEADLINE_MS,
  SETTLE_MS,
  type DecideInput,
} from "../src/compact-driver.ts";

const base: DecideInput = {
  index: 0,
  sent: false,
  beganAt: 1_000,
  sentAt: 0,
  state: "idle",
  handoffMtime: null,
  now: 2_000,
};

describe("decide", () => {
  test("waiting at any step pauses (hand back to user)", () => {
    expect(decide({ ...base, state: "waiting" })).toEqual({ kind: "pause" });
  });

  test("unsent step waits while the pane is busy", () => {
    expect(decide({ ...base, sent: false, state: "busy" })).toEqual({ kind: "wait" });
  });

  test("unsent step sends its command once the pane is idle", () => {
    expect(decide({ ...base, sent: false, state: "idle" })).toEqual({
      kind: "send",
      command: "/session-handoff",
    });
  });

  test("fileFresh step waits until the handoff file is newer than beganAt", () => {
    expect(decide({ ...base, sent: true, sentAt: 1_500, state: "idle", handoffMtime: null }))
      .toEqual({ kind: "wait" });
    expect(decide({ ...base, sent: true, sentAt: 1_500, state: "idle", handoffMtime: 1_900 }))
      .toEqual({ kind: "advance" });
    expect(decide({ ...base, sent: true, sentAt: 1_500, state: "idle", handoffMtime: 500 }))
      .toEqual({ kind: "wait" });
  });

  test("fileFresh step waits while pane is busy even when the file is fresh", () => {
    expect(
      decide({ ...base, sent: true, sentAt: 1_500, state: "busy", handoffMtime: 1_900 }),
    ).toEqual({ kind: "wait" });
  });

  test("idle step advances only after the settle window", () => {
    const clearStep = { ...base, index: 1, sent: true };
    expect(decide({ ...clearStep, sentAt: 2_000 - SETTLE_MS + 1, now: 2_000 }))
      .toEqual({ kind: "wait" });
    expect(decide({ ...clearStep, sentAt: 2_000 - SETTLE_MS, now: 2_000 }))
      .toEqual({ kind: "advance" });
    expect(decide({ ...clearStep, sentAt: 0, state: "busy", now: 2_000 }))
      .toEqual({ kind: "wait" });
  });

  test("a sent step that overruns the deadline errors", () => {
    expect(decide({ ...base, sent: true, sentAt: 1_000, now: 1_000 + STEP_DEADLINE_MS + 1 }))
      .toEqual({ kind: "error" });
  });

  test("an unsent step never times out (waits for idle indefinitely)", () => {
    expect(decide({ ...base, sent: false, state: "busy", now: 9_999_999 }))
      .toEqual({ kind: "wait" });
  });

  test("COMPACT_FLOW is the three-step handoff sequence", () => {
    expect(COMPACT_FLOW.map((s) => s.name)).toEqual(["handoff", "clear", "resume"]);
    expect(COMPACT_FLOW.map((s) => s.command)).toEqual([
      "/session-handoff",
      "/clear",
      "/resume-handoff",
    ]);
  });
});
