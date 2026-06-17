// Unit tests for src/compact-driver.ts. Pure decide() core + injected-dep orchestration.
import { describe, expect, test } from "bun:test";
import {
  decide,
  COMPACT_FLOW,
  STEP_DEADLINE_MS,
  SETTLE_MS,
  type DecideInput,
  CompactDriver,
  type PaneLifecycle,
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

describe("CompactDriver orchestration", () => {
  type Sent = { paneId: string; command: string };

  test("drives handoff → clear → resume to completion", async () => {
    const sends: Sent[] = [];
    const paste = async (paneId: string, command: string) => void sends.push({ paneId, command });
    const driver = new CompactDriver({ paste, mtimeOf: async () => null });
    const rows = (state: PaneLifecycle) => [{ paneId: "%1", state }];
    const deps = (mtime: number | null) => ({ paste, mtimeOf: async () => mtime });

    driver.begin("%1", "/hand.md", 1_000);

    await driver.tick(rows("idle"), 1_100, deps(null)); // send /session-handoff
    expect(sends.at(-1)).toEqual({ paneId: "%1", command: "/session-handoff" });
    expect(driver.renderStep("%1")).toBe("handoff");

    await driver.tick(rows("busy"), 2_000, deps(null)); // writing → no new send
    expect(sends).toHaveLength(1);

    await driver.tick(rows("idle"), 3_000, deps(2_500)); // idle + fresh file → /clear
    expect(sends.at(-1)).toEqual({ paneId: "%1", command: "/clear" });
    expect(driver.renderStep("%1")).toBe("clear");

    await driver.tick(rows("idle"), 3_000 + SETTLE_MS + 1, deps(2_500)); // settle → /resume-handoff
    expect(sends.at(-1)).toEqual({ paneId: "%1", command: "/resume-handoff" });
    expect(driver.renderStep("%1")).toBe("resume");

    const t = 3_000 + SETTLE_MS + 1;
    await driver.tick(rows("idle"), t + SETTLE_MS + 1, deps(2_500)); // resume settled → done
    expect(driver.renderStep("%1")).toBeNull();
    expect(driver.active()).toBe(0);
  });

  test("a waiting pane mid-sequence pauses, no further sends", async () => {
    const sends: Sent[] = [];
    const driver = new CompactDriver({
      paste: async (paneId, command) => void sends.push({ paneId, command }),
      mtimeOf: async () => null,
    });
    const rows = (state: PaneLifecycle) => [{ paneId: "%1", state }];
    driver.begin("%1", "/hand.md", 1_000);
    await driver.tick(rows("idle"), 1_100); // /session-handoff sent
    expect(sends).toHaveLength(1);
    await driver.tick(rows("waiting"), 2_000);
    expect(driver.renderStep("%1")).toBe("paused");
    await driver.tick(rows("idle"), 3_000);
    expect(sends).toHaveLength(1); // paused is terminal — nothing more sent
  });

  test("a step overrunning the deadline errors", async () => {
    const driver = new CompactDriver({ paste: async () => {}, mtimeOf: async () => null });
    const rows = (state: PaneLifecycle) => [{ paneId: "%1", state }];
    driver.begin("%1", "/hand.md", 1_000);
    await driver.tick(rows("idle"), 1_100); // send handoff
    await driver.tick(rows("idle"), 1_100 + STEP_DEADLINE_MS + 1);
    expect(driver.renderStep("%1")).toBe("error");
  });

  test("abort clears an in-flight sequence", () => {
    const driver = new CompactDriver({ paste: async () => {}, mtimeOf: async () => null });
    driver.begin("%1", "/hand.md", 1_000);
    driver.abort("%1");
    expect(driver.renderStep("%1")).toBeNull();
    expect(driver.active()).toBe(0);
  });

  test("a vanished pane drops its sequence", async () => {
    const driver = new CompactDriver({ paste: async () => {}, mtimeOf: async () => null });
    driver.begin("%1", "/hand.md", 1_000);
    await driver.tick([], 1_100); // pane no longer present
    expect(driver.active()).toBe(0);
  });
});
