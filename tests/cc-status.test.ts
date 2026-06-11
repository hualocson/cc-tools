// Unit tests for the pure helpers in bin/cc-status.ts. Run: bun test
// These never touch tmux or real Claude sessions — they exercise string logic.

import { expect, test } from "bun:test";
import { formatRow, type Row } from "../bin/cc-status.ts";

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
