// Unit tests for the pure helpers in bin/cc-status.ts. Run: bun test
// These never touch tmux or real Claude sessions — they exercise string logic.

import { expect, test } from "bun:test";
import { buildRows, formatRow, renderFrame, type Row } from "../bin/cc-status.ts";
import type { Pane } from "../src/claude-tmux.ts";

const row = (over: Partial<Row> = {}): Row => ({
  session: "bp#710",
  paneId: "%1",
  busy: false,
  timer: null,
  ver: "2.1.170",
  title: "review",
  isSelf: false,
  ...over,
});

test("formatRow: selected row is marked, idle shows the idle glyph", () => {
  const line = formatRow(row(), true, 80);
  expect(line.startsWith("▸ ")).toBe(true);
  expect(line).toContain("○ idle");
  expect(line).toContain("bp#710");
});

test("formatRow: a busy row shows the timer", () => {
  const line = formatRow(row({ busy: true, timer: "53s" }), false, 80);
  expect(line.startsWith("  ")).toBe(true);
  expect(line).toContain("● busy 53s");
});

test("formatRow: the calling session is tagged (you)", () => {
  expect(formatRow(row({ isSelf: true }), false, 80)).toContain("(you)");
});

test("formatRow: a row never exceeds the column width", () => {
  const line = formatRow(row({ title: "x".repeat(200) }), false, 40);
  expect([...line].length).toBeLessThanOrEqual(40);
});

test("renderFrame: wraps the frame in synchronized output and homes the cursor", () => {
  const frame = renderFrame([row()], "bp#710", 80, ["footer"]);
  expect(frame.startsWith("\x1b[?2026h")).toBe(true);
  expect(frame).toContain("\x1b[H");
  expect(frame.endsWith("\x1b[?2026l")).toBe(true);
  expect(frame).toContain("\x1b[K");
  expect(frame).toContain("footer");
});

test("renderFrame: marks the selected row and includes the others", () => {
  const rows = [row({ session: "alpha" }), row({ session: "bp#710" })];
  const frame = renderFrame(rows, "bp#710", 80, []);
  expect(frame).toContain("▸ bp#710");
  expect(frame).toContain("  alpha");
});

test("renderFrame: empty session list shows a placeholder", () => {
  const frame = renderFrame([], "", 80, ["0 sessions"]);
  expect(frame).toContain("no Claude sessions running");
});

const pane = (over: Partial<Pane> = {}): Pane => ({
  session: "bp#710",
  paneId: "%1",
  cmd: "2.1.170",
  title: "t",
  path: "",
  ...over,
});

test("buildRows: sorts by session name and flags self", () => {
  const panes = [pane({ session: "bp#710", paneId: "%1" }), pane({ session: "alpha", paneId: "%2" })];
  const cur = new Map([["%1", "quiet"], ["%2", "quiet"]]);
  const rows = buildRows(panes, cur, cur, "alpha");
  expect(rows.map((r) => r.session)).toEqual(["alpha", "bp#710"]);
  expect(rows[0].isSelf).toBe(true);
});

test("buildRows: keyword in the capture marks the row busy", () => {
  const panes = [pane({ paneId: "%1" })];
  const cur = new Map([["%1", "esc to interrupt"]]);
  const rows = buildRows(panes, cur, cur, "");
  expect(rows[0].busy).toBe(true);
});

test("buildRows: a first-seen pane is not falsely busy", () => {
  const panes = [pane({ paneId: "%1" })];
  const cur = new Map([["%1", "just a quiet prompt"]]);
  const rows = buildRows(panes, new Map(), cur, "");
  expect(rows[0].busy).toBe(false);
});
