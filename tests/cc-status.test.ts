// Unit tests for the pure helpers in bin/cc-status.ts. Run: bun test
// These never touch tmux or real Claude sessions — they exercise string logic.

import { describe, expect, test } from "bun:test";
import {
  buildDisplay,
  buildRows,
  formatHeader,
  headerLine,
  formatRow,
  formatCtxSlot,
  formatCompactCell,
  renderFrame,
  scrollIndicator,
  trackIdle,
  truncateMiddle,
  formatBranch,
  fitSessionLabel,
  viewport,
  fuzzyScore,
  filterRows,
  matchPositions,
  snapTarget,
  decodeKey,
  SELECT_BG,
  HIGHLIGHT_FG,
  spawnArgv,
  spawnPopupArgs,
  compactPopupArgs,
  fishPath,
  stateRank,
  paneRank,
  sortRows,
  type DisplayLine,
  type Row,
} from "../bin/cc-status.ts";
import type { CompactStep } from "../src/compact-driver.ts";
import type { Pane } from "../src/claude-tmux.ts";
import { GLYPHS } from "../src/glyphs.ts";

// Code-point column of `needle` in `s`. The idle/fresh gutter glyphs are
// supplementary-plane (surrogate pairs), so String.indexOf — which counts UTF-16
// units — over-counts the lead; this counts code points (= display cells) instead.
const col = (s: string, needle: string): number => {
  const i = s.indexOf(needle);
  return i < 0 ? -1 : [...s.slice(0, i)].length;
};

const row = (over: Partial<Row> = {}): Row => ({
  session: "bp#710",
  paneId: "%1",
  windowIndex: "1",
  state: "idle",
  timer: null,
  ver: "2.1.170",
  title: "review",
  doing: "",
  prompt: "",
  isSelf: false,
  label: "bp#710",
  path: "/work/bp",
  ctxPct: null,
  ctxBand: "dim",
  ...over,
});

test("formatRow: selected row carries the background stripe on both lines, marked", () => {
  const [l1, l2] = formatRow(row(), true, 80);
  expect(l1).toContain(SELECT_BG); // background highlight, not a foreground recolor
  expect(l1).toContain(`${GLYPHS.marker} `);
  expect(l1).toContain(GLYPHS.state.idle); // idle gutter glyph
  expect(l1).toContain("bp#710");
  expect(l2).toContain(SELECT_BG); // line 2 also striped when selected
  expect(l1.endsWith("\x1b[0m")).toBe(true);
});

test("formatRow: a quiet idle row's line 1 carries no color codes", () => {
  const [l1] = formatRow(row(), false, 80);
  expect(l1.startsWith(`${GLYPHS.state.idle} `)).toBe(true); // status gutter glyph, default color
  expect(l1).not.toContain("\x1b[");
});

test("formatRow: line 2 is dim and holds the doing-line (or title fallback), no version", () => {
  const [l1, l2] = formatRow(row({ title: "review", doing: "", ver: "2.1.170", label: "bp#704" }), false, 80);
  expect(l2).toContain("\x1b[2m"); // dim
  expect(l2).toContain("review"); // title fallback when doing is ""
  expect(l2).not.toContain("2.1.170"); // VER no longer shown on line 2
  const p1 = l1.replace(/\x1b\[[0-9;]*m/g, "");
  const p2 = l2.replace(/\x1b\[[0-9;]*m/g, "");
  // code-point indices ([...str]): the idle gutter glyph is a surrogate pair, so
  // String.indexOf (UTF-16 units) would over-count by one on the line-1 lead.
  expect(col(p2, "review")).toBe(col(p1, "bp#704")); // title aligns under the SESSION name
});

test("formatRow: a busy row shows the elapsed timer on line 2 with the doing-line", () => {
  const [l1, l2] = formatRow(row({ state: "busy", timer: "53s" }), false, 80);
  expect(l1).toContain(GLYPHS.state.busy); // busy gutter glyph
  expect(l1).not.toContain("53s"); // elapsed no longer on line 1 (Variant C)
  expect(l2).toContain("53s"); // elapsed now pairs with the doing-line on line 2
});

test("formatRow: a busy row colors the gutter glyph blue, dims the metrics", () => {
  const [l1] = formatRow(row({ state: "busy", timer: "53s", git: { dirty: 1 } }), false, 80);
  expect(l1).toContain(`\x1b[34m${GLYPHS.state.busy}`); // blue wraps the leading gutter glyph
  expect(l1).toContain("\x1b[2m"); // git metrics cluster dimmed
  expect(l1).not.toContain(SELECT_BG); // not selected → no background stripe
});

test("formatRow: a selected busy row keeps its blue gutter under the stripe", () => {
  const [l1] = formatRow(row({ state: "busy", timer: "53s" }), true, 80);
  expect(l1).toContain(SELECT_BG); // background highlight marks the cursor
  expect(l1).toContain("\x1b[34m"); // blue state color survives selection
});

test("HIGHLIGHT_FG is a non-empty truecolor escape distinct from SELECT_BG", () => {
  expect(HIGHLIGHT_FG).toContain("\x1b[");
  expect(HIGHLIGHT_FG).not.toBe(SELECT_BG);
});

test("formatRow: filter query highlights the matched label chars in Peach", () => {
  const [l1] = formatRow(row({ label: "bp#710" }), false, 80, false, "", "", "bp7");
  expect(l1).toContain(HIGHLIGHT_FG); // matched chars are painted
});

test("formatRow: no query leaves the label unhighlighted", () => {
  const [l1] = formatRow(row({ label: "bp#710" }), false, 80);
  expect(l1).not.toContain(HIGHLIGHT_FG);
});

test("formatRow: a non-matching query paints no highlight", () => {
  const [l1] = formatRow(row({ label: "bp#710" }), false, 80, false, "", "", "zzz");
  expect(l1).not.toContain(HIGHLIGHT_FG);
});

test("formatRow: a selected, highlighted row keeps both stripe and Peach", () => {
  const [l1] = formatRow(row({ label: "bp#710" }), true, 80, false, "", "", "bp7");
  expect(l1).toContain(SELECT_BG);   // cursor stripe survives
  expect(l1).toContain(HIGHLIGHT_FG); // and the match is still painted
});

test("formatRow: ephemeral row highlights the label chars, not the ghost glyph", () => {
  const [l1] = formatRow(row({ label: "bp#710", ephemeral: true }), false, 80, false, "", "", "bp7");
  expect(l1).toContain(HIGHLIGHT_FG);
  // The Peach run must open on the first matched LABEL char ("b"), not the ghost
  // glyph prefix — so the char immediately after the first highlight escape is "b".
  expect(l1.split(HIGHLIGHT_FG)[1]?.[0]).toBe("b");
  expect(l1).toContain(GLYPHS.ephemeral); // ghost still rendered, just unhighlighted
});

test("formatRow: the calling session is tagged (you) on line 2", () => {
  const [, l2] = formatRow(row({ isSelf: true }), false, 80);
  expect(l2).toContain("(you)");
});

test("formatRow: neither line exceeds the column width", () => {
  const [l1, l2] = formatRow(row({ title: "x".repeat(200), label: "y".repeat(200) }), false, 40);
  expect([...l1.replace(/\x1b\[[0-9;]*m/g, "")].length).toBeLessThanOrEqual(40);
  expect([...l2.replace(/\x1b\[[0-9;]*m/g, "")].length).toBeLessThanOrEqual(40);
});

test("renderFrame: wraps the frame in synchronized output and homes the cursor", () => {
  const frame = renderFrame(buildDisplay([row()]), "%1", 80, ["footer"]);
  expect(frame.startsWith("\x1b[?2026h")).toBe(true);
  expect(frame).toContain("\x1b[H");
  expect(frame.endsWith("\x1b[?2026l")).toBe(true);
  expect(frame).toContain("\x1b[K");
  expect(frame).toContain("footer");
});

test("renderFrame: marks the selected row and includes the others", () => {
  const rows = [
    row({ session: "alpha", paneId: "%1", label: "alpha" }),
    row({ session: "bp#710", paneId: "%2", label: "bp#710" }),
  ];
  const frame = renderFrame(buildDisplay(rows), "%2", 80, []);
  expect(frame).toContain(`${GLYPHS.marker} bp#710`);
  expect(frame).toContain("  alpha");
});

test("renderFrame: a duplicate session renders a header and w<n> children", () => {
  const rows = [
    row({ session: "bp#710", paneId: "%1", windowIndex: "1", label: "bp#710 ⟨w1⟩" }),
    row({ session: "bp#710", paneId: "%2", windowIndex: "2", label: "bp#710 ⟨w2⟩" }),
  ];
  const frame = renderFrame(buildDisplay(rows), "%1", 80, []);
  expect(frame).toContain("bp#710");
  expect(frame).toContain("2 panes");
  expect(frame).toContain("w1");
  expect(frame).toContain("w2");
});

test("renderFrame: a single-Claude session shows no header", () => {
  const frame = renderFrame(buildDisplay([row({ session: "solo", paneId: "%1", label: "solo" })]), "%1", 80, []);
  expect(frame).not.toContain("(1 · ");
  expect(frame).toContain("solo");
});

test("renderFrame: empty slice shows a placeholder", () => {
  const frame = renderFrame([], "", 80, ["0 sessions"]);
  expect(frame).toContain("no Claude sessions running");
});

test("renderFrame: the last line has no trailing newline before the clear-to-end", () => {
  const frame = renderFrame([], "", 80, ["only"]);
  expect(frame).toContain("only\x1b[K\x1b[J"); // no \r\n between the last line and \x1b[J
  expect(frame).not.toContain("only\x1b[K\r\n");
  expect(frame).toContain("\r\n"); // earlier lines are still newline-separated
});

test("renderFrame: pads the body so the footer pins to the bottom (bodyHeight given)", () => {
  // One 2-line row, bodyHeight 10, one footer line.
  // Frame = colHeader(1) + body(bodyHeight=10) + separator(1) + footer(1) = 13 physical lines.
  const frame = renderFrame(buildDisplay([row()]), "%1", 80, ["footer"], 10);
  const segments = frame.split("\r\n");
  expect(segments.length).toBe(1 + 10 + 1 + 1);
  expect(frame).toContain("footer");
});

test("renderFrame: full body adds no padding (output unchanged from bodyHeight 0)", () => {
  // Five 2-line rows = 10 body lines; bodyHeight 10 is already full -> no padding.
  const rows = Array.from({ length: 5 }, (_, i) =>
    row({ session: `s${i}`, paneId: `%${i}`, label: `s${i}` }),
  );
  const padded = renderFrame(buildDisplay(rows), "%0", 80, ["f"], 10);
  const unpadded = renderFrame(buildDisplay(rows), "%0", 80, ["f"], 0);
  expect(padded).toBe(unpadded);
});

test("renderFrame: empty list still pins the footer to the bottom", () => {
  // Placeholder is 1 body line; bodyHeight 6 pads 5 blanks below it.
  // Frame = colHeader(1) + body(6) + separator(1) + footer(1) = 9 physical lines.
  const frame = renderFrame([], "", 80, ["0 sessions"], 6);
  expect(frame.split("\r\n").length).toBe(1 + 6 + 1 + 1);
  expect(frame).toContain("no Claude sessions running");
});

test("renderFrame: bodyHeight defaults to 0 (no padding) for legacy callers", () => {
  const frame = renderFrame(buildDisplay([row()]), "%1", 80, ["footer"]);
  // colHeader(1) + body(2) + separator(1) + footer(1) = 5 physical lines, no padding.
  expect(frame.split("\r\n").length).toBe(5);
});

const pane = (over: Partial<Pane> = {}): Pane => ({
  session: "bp#710",
  paneId: "%1",
  windowIndex: "1",
  cmd: "2.1.170",
  title: "t",
  path: "",
  ...over,
});

test("buildRows: sorts by session name", () => {
  const panes = [pane({ session: "bp#710", paneId: "%1" }), pane({ session: "alpha", paneId: "%2" })];
  const cur = new Map([["%1", "quiet"], ["%2", "quiet"]]);
  const rows = buildRows(panes, cur, cur, "alpha");
  expect(rows.map((r) => r.session)).toEqual(["alpha", "bp#710"]);
});

test("buildRows: identity is the pane id, self matched by pane", () => {
  const panes = [pane({ session: "a", paneId: "%1" }), pane({ session: "b", paneId: "%2" })];
  const cur = new Map([["%1", "q"], ["%2", "q"]]);
  const rows = buildRows(panes, cur, cur, "%2"); // selfPane id
  expect(rows.find((r) => r.paneId === "%2")!.isSelf).toBe(true);
  expect(rows.find((r) => r.paneId === "%1")!.isSelf).toBe(false);
});

test("buildRows: carries the pane cwd as path", () => {
  const panes = [pane({ session: "a", paneId: "%1", path: "/home/me/work/bp" })];
  const cur = new Map([["%1", "q"]]);
  const rows = buildRows(panes, cur, cur, "");
  expect(rows[0].path).toBe("/home/me/work/bp");
});

test("buildRows: duplicate sessions get a ⟨w⟩ label and sort by window", () => {
  const panes = [
    pane({ session: "bp#710", paneId: "%2", windowIndex: "2" }),
    pane({ session: "bp#710", paneId: "%1", windowIndex: "1" }),
    pane({ session: "solo", paneId: "%9", windowIndex: "1" }),
  ];
  const cur = new Map([["%1", "q"], ["%2", "q"], ["%9", "q"]]);
  const rows = buildRows(panes, cur, cur, "");
  expect(rows.map((r) => r.label)).toEqual(["bp#710 ⟨w1⟩", "bp#710 ⟨w2⟩", "solo"]);
});

test("buildRows: a session with a waiting pane sorts above a busy-only session", () => {
  const panes = [
    pane({ session: "busy-sess", paneId: "%1", windowIndex: "1" }),
    pane({ session: "wait-sess", paneId: "%2", windowIndex: "1" }),
  ];
  const prev = new Map([["%1", "x"], ["%2", "❯ 1. Yes"]]);
  const cur = new Map([["%1", "esc to interrupt"], ["%2", "❯ 1. Yes"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.session)).toEqual(["wait-sess", "busy-sess"]);
});

test("buildRows: an idle-only session sorts below a busy-only session", () => {
  const panes = [
    pane({ session: "idle-sess", paneId: "%1", windowIndex: "1" }),
    pane({ session: "busy-sess", paneId: "%2", windowIndex: "1" }),
  ];
  const prev = new Map([["%1", "> prompt"], ["%2", "x"]]);
  const cur = new Map([["%1", "> prompt"], ["%2", "esc to interrupt"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.session)).toEqual(["busy-sess", "idle-sess"]);
});

test("buildRows: an unknown-only session sinks to the bottom", () => {
  const panes = [
    pane({ session: "new-sess", paneId: "%1", windowIndex: "1" }),
    pane({ session: "idle-sess", paneId: "%2", windowIndex: "1" }),
  ];
  // %1 absent from prev → unknown (first frame); %2 seen + quiet → idle.
  const prev = new Map([["%2", "> prompt"]]);
  const cur = new Map([["%1", "> prompt"], ["%2", "> prompt"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.session)).toEqual(["idle-sess", "new-sess"]);
});

test("buildRows: equal-rank sessions stay alphabetical (tie-break by name)", () => {
  const panes = [
    pane({ session: "zeta", paneId: "%1", windowIndex: "1" }),
    pane({ session: "alpha", paneId: "%2", windowIndex: "1" }),
  ];
  const prev = new Map([["%1", "> prompt"], ["%2", "> prompt"]]);
  const cur = new Map([["%1", "> prompt"], ["%2", "> prompt"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.session)).toEqual(["alpha", "zeta"]);
});

test("buildRows: within a group, window order is preserved regardless of state", () => {
  // Session has an idle w1 and a busy w2. The session rises (busy), but inside
  // the group panes stay in window order — w1 (idle) before w2 (busy).
  const panes = [
    pane({ session: "grp", paneId: "%2", windowIndex: "2" }),
    pane({ session: "grp", paneId: "%1", windowIndex: "1" }),
  ];
  const prev = new Map([["%1", "> prompt"], ["%2", "x"]]);
  const cur = new Map([["%1", "> prompt"], ["%2", "esc to interrupt"]]);
  const rows = buildRows(panes, prev, cur, "");
  expect(rows.map((r) => r.windowIndex)).toEqual(["1", "2"]);
  expect(rows.map((r) => r.state)).toEqual(["idle", "busy"]);
});

test("formatHeader: bold session summary with pane count and state tally", () => {
  const h = formatHeader({ session: "bp#710", count: 2, busy: 1, waiting: 0 }, 80);
  expect(h.startsWith("\x1b[1m" + " ".repeat(12))).toBe(true); // bold + indent to the SESSION column
  expect(h).toContain("bp#710");
  expect(h).toContain("2 panes · 1 busy");
  expect(h.endsWith("\x1b[0m")).toBe(true);
});

test("formatHeader: carries the shared worktree git status", () => {
  const h = formatHeader({ session: "bp#710", count: 2, busy: 0, waiting: 0, git: { dirty: 3 } }, 80);
  expect(h).toContain(`${GLYPHS.git.dirty}3`); // git shown once on the header, not per child
  expect(h).toContain("2 panes");
});

test("formatRow grouped: child shows window index under the gutter, no session name", () => {
  const [l1] = formatRow(row({ windowIndex: "2", state: "busy", timer: "53s" }), false, 80, true);
  const plain = l1.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain.startsWith(`${GLYPHS.state.busy} busy`)).toBe(true); // STATE column at the left edge
  expect(col(plain, "w2")).toBe(15); // nested 1 tab past the SESSION column, then the "[" of "[w2]" (code points: busy gutter glyph is a surrogate pair)
  expect(l1).toContain("53s");
  expect(l1).not.toContain("bp#710"); // the session name lives in the header
});

test("formatRow grouped + selected: background stripe with the marker on the child", () => {
  const [l1] = formatRow(row({ windowIndex: "1" }), true, 80, true);
  expect(l1).toContain(SELECT_BG);
  const plain = l1.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain(GLYPHS.marker); // selection marker in the gutter
  expect(col(plain, "w1")).toBe(15); // nested 1 tab past the SESSION column, then the "[" of "[w1]" (code points: idle gutter glyph is a surrogate pair)
  expect(l1.endsWith("\x1b[0m")).toBe(true);
});

test("formatRow: the STATE column shows the '<symbol> <label>' text", () => {
  const busy = formatRow(row({ state: "busy" }), false, 80)[0].replace(/\x1b\[[0-9;]*m/g, "");
  expect(busy.startsWith(`${GLYPHS.state.busy} busy`)).toBe(true);
  const idle = formatRow(row({ state: "idle" }), false, 80)[0].replace(/\x1b\[[0-9;]*m/g, "");
  expect(idle.startsWith(`${GLYPHS.state.idle} idle`)).toBe(true);
  const waiting = formatRow(row({ state: "waiting" }), false, 80)[0].replace(/\x1b\[[0-9;]*m/g, "");
  expect(waiting.startsWith(`${GLYPHS.state.waiting} waiting`)).toBe(true);
});

test("formatRow: the STATE label is fixed-width, so the SESSION label aligns", () => {
  const busy = formatRow(row({ state: "busy", label: "x" }), false, 80)[0].replace(/\x1b\[[0-9;]*m/g, "");
  const idle = formatRow(row({ state: "idle", label: "x" }), false, 80)[0].replace(/\x1b\[[0-9;]*m/g, "");
  // code-point columns: both gutter glyphs are supplementary-plane surrogate pairs.
  expect(col(busy, "x")).toBe(col(idle, "x")); // label starts at the same column regardless of state
});

test("formatRow: a fresh-idle row aligns its SESSION column with a normal idle row", () => {
  // FRESH_GLYPH is a supplementary-plane surrogate pair (1 code point, 1 cell). fit
  // pads by code points, so the SESSION column lands at the same place as a plain idle row.
  // Compare CODE-POINT indices ([...str]), not String.indexOf (which counts UTF-16 units).
  const fresh = [...formatRow(row({ state: "idle", fresh: true, label: "x" }), false, 80)[0].replace(/\x1b\[[0-9;]*m/g, "")];
  const idle = [...formatRow(row({ state: "idle", fresh: false, label: "x" }), false, 80)[0].replace(/\x1b\[[0-9;]*m/g, "")];
  expect(fresh.indexOf("x")).toBe(idle.indexOf("x")); // same display column
});

test("column alignment: flat row, group header, and 'SESSION' label share one column", () => {
  const flat = formatRow(row({ state: "idle", label: "bp#704" }), false, 80)[0].replace(/\x1b\[[0-9;]*m/g, "");
  const header = formatHeader({ session: "bp#710", count: 2, busy: 0, waiting: 0 }, 80).replace(/\x1b\[[0-9;]*m/g, "");
  const cols = headerLine(80).replace(/\x1b\[[0-9;]*m/g, "");
  const nameCol = 12; // STATE_W (10) + 2-cell marker
  // code-point columns: the flat row's idle gutter glyph is a surrogate pair.
  expect(col(flat, "bp#704")).toBe(nameCol);
  expect(col(header, "bp#710")).toBe(nameCol);
  expect(col(cols, "SESSION")).toBe(nameCol);
  expect(cols.startsWith("STATE")).toBe(true); // STATE label heads column 1
});

test("buildDisplay: singletons produce no headers", () => {
  const rows = [row({ session: "a", paneId: "%1", label: "a" }), row({ session: "b", paneId: "%2", label: "b" })];
  const d = buildDisplay(rows);
  expect(d.every((x) => x.kind === "row")).toBe(true);
  expect(d.length).toBe(2);
});

test("buildDisplay: a multi-pane session gets a header then grouped children", () => {
  const rows = [
    row({ session: "bp#710", paneId: "%1", windowIndex: "1", state: "idle" }),
    row({ session: "bp#710", paneId: "%2", windowIndex: "2", state: "busy" }),
  ];
  const d = buildDisplay(rows);
  expect(d[0]).toEqual({ kind: "header", session: "bp#710", count: 2, busy: 1, waiting: 0, git: null, pr: null });
  expect(d[1]).toMatchObject({ kind: "row", grouped: true });
  expect(d[2]).toMatchObject({ kind: "row", grouped: true });
  expect((d[1] as { row: Row }).row.paneId).toBe("%1"); // window order preserved
});

test("buildDisplay: mixes a singleton and a group in order", () => {
  const rows = [
    row({ session: "alpha", paneId: "%9", label: "alpha" }),
    row({ session: "bp#710", paneId: "%1", windowIndex: "1" }),
    row({ session: "bp#710", paneId: "%2", windowIndex: "2" }),
  ];
  const d = buildDisplay(rows);
  expect(d.map((x) => x.kind)).toEqual(["row", "header", "row", "row"]);
  expect((d[0] as { grouped: boolean }).grouped).toBe(false);
});

test("buildRows: keyword in the capture marks the row busy", () => {
  const panes = [pane({ paneId: "%1" })];
  const cur = new Map([["%1", "esc to interrupt"]]);
  const rows = buildRows(panes, cur, cur, "");
  expect(rows[0].state).toBe("busy");
});

test("buildRows: a first-seen pane is the unknown placeholder", () => {
  const panes = [pane({ paneId: "%1" })];
  const cur = new Map([["%1", "just a quiet prompt"]]);
  const rows = buildRows(panes, new Map(), cur, "");
  expect(rows[0].state).toBe("unknown");
});

test("truncateMiddle: returns the string whole when it fits", () => {
  expect(truncateMiddle("short", 10)).toBe("short");
  expect(truncateMiddle("exactfit12", 10)).toBe("exactfit12");
});

test("truncateMiddle: cuts the middle, keeping head and tail, exact width", () => {
  const out = truncateMiddle("enhance-spec-721", 12);
  expect([...out].length).toBe(12);
  expect(out).toContain("…");
  expect(out.startsWith("enha")).toBe(true); // head preserved
  expect(out.endsWith("-721")).toBe(true); // distinguishing tail preserved
});

test("truncateMiddle: odd leftover budget biases the extra cell to the tail", () => {
  // width 8 → 7 visible chars + "…"; tail gets ceil(7/2)=4, head gets 3
  const out = truncateMiddle("abcdefghij", 8);
  expect([...out].length).toBe(8);
  expect(out).toBe("abc…ghij");
});

test("formatBranch: null/empty yields no token", () => {
  expect(formatBranch(null)).toBe("");
  expect(formatBranch(undefined)).toBe("");
});

test("formatBranch: prefixes a plain branch with the branch glyph", () => {
  expect(formatBranch("main")).toBe(`${GLYPHS.git.branch} main`);
});

test("formatBranch: shows the branch verbatim, prefix not stripped", () => {
  expect(formatBranch("dev-chore-enhance-spec-721")).toBe(`${GLYPHS.git.branch} dev-chore-enhance-spec-721`);
});

test("formatBranch: middle-truncates a branch past BRANCH_MAX_W (32)", () => {
  const prefix = `${GLYPHS.git.branch} `;
  const out = formatBranch("feature-some-really-long-branch-name-that-overflows");
  expect(out.startsWith(prefix)).toBe(true);
  const name = out.slice(prefix.length); // drop the "<glyph> " prefix
  expect([...name].length).toBe(32);  // capped
  expect(name).toContain("…");
});

test("fitSessionLabel: convention label shows the key only, branch dropped", () => {
  const out = fitSessionLabel("bp#712--dev-chore-enhance-spec-721", 30);
  expect([...out].length).toBe(30);              // padded to exact width
  expect(out.trimEnd()).toBe("bp#712");          // key only — branch moved to metrics
  expect(out).not.toContain("enhance-spec-721");
  expect(out).not.toContain("--");
});

test("fitSessionLabel: a key longer than the field is middle-truncated, no overflow", () => {
  const out = fitSessionLabel("verylongaliasname#999999--feat-x", 12);
  expect([...out].length).toBe(12);
  expect(out).toContain("…"); // the key itself had to be cut
  expect(out).not.toContain("feat-x"); // branch never rendered here
});

test("fitSessionLabel: off-convention name (no --) is whole-string middle-truncated", () => {
  expect(fitSessionLabel("betterprompt-next", 30).trimEnd()).toBe("betterprompt-next"); // fits, untouched
  const longOut = fitSessionLabel("betterprompt-next-taskmaster-ui-app", 30);
  expect([...longOut].length).toBe(30);
  expect(longOut).toContain("…");
  expect(longOut).not.toContain("  "); // no key/gap treatment on the fallback path
});

test("fitSessionLabel: splits on the first -- and keeps the key", () => {
  const out = fitSessionLabel("bp#5--dev-chore-a--b", 30);
  expect(out.trimEnd()).toBe("bp#5");
  expect(out).not.toContain("a--b");
});

test("formatRow: flat row shows the key in the label and the branch in metrics", () => {
  const [l1] = formatRow(
    row({
      session: "bp#712--dev-chore-enhance-spec-721",
      label: "bp#712--dev-chore-enhance-spec-721",
      git: { branch: "dev-chore-enhance-spec-721", dirty: 0 },
    }),
    false,
    80,
  );
  const plain = l1.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain("bp#712");                        // key in the identity column
  expect(plain).toContain(`${GLYPHS.git.branch} dev-chore-enhance-spec-721`);  // branch verbatim in the metrics cluster
  expect(plain.indexOf("bp#712")).toBeLessThan(plain.indexOf(GLYPHS.git.branch)); // label precedes metrics
});

test("formatHeader: header shows the key and the shared branch in the metrics", () => {
  const line = formatHeader(
    { session: "bp#712--dev-chore-enhance-spec-721", count: 2, busy: 1, waiting: 0,
      git: { branch: "dev-chore-enhance-spec-721", dirty: 3 } },
    80,
  );
  expect(line).toContain("bp#712");
  expect(line).toContain(`${GLYPHS.git.branch} dev-chore-enhance-spec-721`); // branch verbatim
  expect(line).toContain(`${GLYPHS.git.dirty}3`); // git state still present
  expect(line).toContain("2 panes · 1 busy"); // tally still appended
});

test("trackIdle: a witnessed busy→idle transition is recorded as witnessed", () => {
  const rows = [row({ paneId: "%1", state: "idle" })];
  const prevState = new Map<string, Row["state"]>([["%1", "busy"]]);
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  trackIdle(rows, new Map([["%1", "/work"]]), prevState, idleSince, idleWitnessed, 1000, () => null, () => null);
  expect(idleSince.get("%1")).toBe(1000); // exact start
  expect(idleWitnessed.has("%1")).toBe(true);
});

test("trackIdle: a pane seeded from mtime is NOT marked witnessed", () => {
  const rows = [row({ paneId: "%1", state: "idle" })];
  const prevState = new Map<string, Row["state"]>(); // never seen working
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  // unique cwd "/work", recent mtime 900
  trackIdle(rows, new Map([["%1", "/work"]]), prevState, idleSince, idleWitnessed, 1000, (cwd) =>
    cwd === "/work" ? 900 : null,
    () => null,
  );
  expect(idleSince.get("%1")).toBe(900); // seeded from transcript
  expect(idleWitnessed.has("%1")).toBe(false); // never witnessed → not green
});

test("trackIdle: leaving idle prunes the pane from both maps", () => {
  const rows = [row({ paneId: "%1", state: "busy" })];
  const idleSince = new Map<string, number>([["%1", 900]]);
  const idleWitnessed = new Set<string>(["%1"]);
  trackIdle(rows, new Map([["%1", "/work"]]), new Map(), idleSince, idleWitnessed, 1000, () => null, () => null);
  expect(idleSince.has("%1")).toBe(false);
  expect(idleWitnessed.has("%1")).toBe(false);
});

test("trackIdle: a vanished pane is pruned from both maps", () => {
  const rows: Row[] = []; // pane %1 is gone
  const idleSince = new Map<string, number>([["%1", 900]]);
  const idleWitnessed = new Set<string>(["%1"]);
  trackIdle(rows, new Map(), new Map([["%1", "idle"]]), idleSince, idleWitnessed, 1000, () => null, () => null);
  expect(idleSince.has("%1")).toBe(false);
  expect(idleWitnessed.has("%1")).toBe(false);
});

test("trackIdle: a previously-seeded pane that goes busy then idle becomes witnessed", () => {
  const paneCwd = new Map([["%1", "/work"]]);
  const prevState = new Map<string, Row["state"]>([["%1", "idle"]]);
  const idleSince = new Map<string, number>([["%1", 900]]); // seeded earlier
  const idleWitnessed = new Set<string>(); // was never witnessed
  // Tick A: pane goes busy → idleSince cleared, prevState becomes busy
  trackIdle([row({ paneId: "%1", state: "busy" })], paneCwd, prevState, idleSince, idleWitnessed, 1000, () => null, () => null);
  expect(idleSince.has("%1")).toBe(false);
  // Tick B: pane idle again, prev was busy → witnessed
  trackIdle([row({ paneId: "%1", state: "idle" })], paneCwd, prevState, idleSince, idleWitnessed, 2000, () => null, () => null);
  expect(idleSince.get("%1")).toBe(2000);
  expect(idleWitnessed.has("%1")).toBe(true);
});

// Build a flat (ungrouped) display of N rows with pane ids %0..%N-1.
const flatDisplay = (n: number): DisplayLine[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: "row" as const,
    row: row({ paneId: `%${i}`, label: `s${i}`, session: `s${i}` }),
    grouped: false,
  }));

test("viewport: short list fits entirely (3 rows in 6 lines)", () => {
  const { scrollTop, visible } = viewport(flatDisplay(3), 0, 6, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(3);
});

test("viewport: packs whole rows only, never a half row", () => {
  // bodyHeight 5 fits two 2-line rows (4 lines); the 5th line stays empty.
  const { scrollTop, visible } = viewport(flatDisplay(10), 0, 5, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(2);
});

test("viewport: cursor at the top keeps scrollTop at 0", () => {
  const { scrollTop } = viewport(flatDisplay(20), 0, 8, 0, 1);
  expect(scrollTop).toBe(0);
});

test("viewport: scrolloff scrolls one row early", () => {
  // bodyHeight 8 fits four 2-line rows; margin 1 scrolls as the cursor reaches row 3.
  const { scrollTop } = viewport(flatDisplay(20), 3, 8, 0, 1);
  expect(scrollTop).toBe(1);
});

test("viewport: cursor at the bottom pins the window to the end", () => {
  const { scrollTop, visible } = viewport(flatDisplay(10), 9, 5, 0, 1);
  expect(scrollTop).toBe(8);
  expect(visible).toHaveLength(2);
  expect((visible[1] as { row: Row }).row.paneId).toBe("%9");
});

test("viewport: scrollTop re-clamped down when the list shrinks", () => {
  const { scrollTop, visible } = viewport(flatDisplay(4), 0, 8, 5, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(4);
});

// A grouped display: header + 3 children (w1..w3), then 2 flat rows.
const groupedDisplay = (): DisplayLine[] => [
  { kind: "header", session: "bp#710", count: 3, busy: 0, waiting: 0 },
  { kind: "row", row: row({ paneId: "%1", windowIndex: "1" }), grouped: true },
  { kind: "row", row: row({ paneId: "%2", windowIndex: "2" }), grouped: true },
  { kind: "row", row: row({ paneId: "%3", windowIndex: "3" }), grouped: true },
  { kind: "row", row: row({ paneId: "%4", session: "solo", label: "solo" }), grouped: false },
  { kind: "row", row: row({ paneId: "%5", session: "zeta", label: "zeta" }), grouped: false },
];

test("viewport: orphaned grouped child gets a sticky header (1 line)", () => {
  // heights now: header 1, grouped children 1 each, flat rows 2 each.
  // cursor on w2 (idx 2); margin 1 pulls scrollTop to idx 1 (w1), so the header
  // at idx 0 scrolls above the window and is re-prepended sticky.
  const { scrollTop, visible } = viewport(groupedDisplay(), 2, 5, 2, 1);
  expect(scrollTop).toBe(1);
  expect(visible[0].kind).toBe("header");
  expect((visible[0] as { session: string }).session).toBe("bp#710");
  expect(visible).toHaveLength(4); // sticky header(1) + w1,w2,w3 (1 each) = 5 lines; flat4 trimmed
  expect((visible[1] as { row: Row }).row.paneId).toBe("%1");
});

test("viewport: a visible header is not duplicated", () => {
  const { scrollTop, visible } = viewport(groupedDisplay(), 0, 5, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible[0].kind).toBe("header");
  expect(visible[1].kind).toBe("row");
});

test("viewport: a flat row at the top needs no sticky header", () => {
  const { scrollTop, visible } = viewport(groupedDisplay(), 5, 4, 4, 1);
  expect(scrollTop).toBe(4);
  expect(visible[0].kind).toBe("row");
  expect((visible[0] as { row: Row }).row.paneId).toBe("%4");
});

test("viewport: empty list yields no visible items", () => {
  const { scrollTop, visible } = viewport([], -1, 8, 0, 1);
  expect(scrollTop).toBe(0);
  expect(visible).toHaveLength(0);
});

test("scrollIndicator: formats the 1-based window position", () => {
  expect(scrollIndicator(12, 28, 40)).toBe("12–28/40");
});

test("formatRow: git status sits in the right metrics cluster, after the gutter", () => {
  const [l1, l2] = formatRow(row({ state: "busy", timer: "5s", git: { dirty: 3 } }), false, 80);
  expect(l1).toContain(`${GLYPHS.git.dirty}3`);
  const plain = l1.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain.indexOf(GLYPHS.state.busy)).toBeLessThan(plain.indexOf(`${GLYPHS.git.dirty}3`)); // gutter glyph precedes git
  expect(l1).not.toContain("5s"); // elapsed no longer on line 1 (Variant C)
  expect(l2).toContain("5s"); // elapsed pairs with the doing-line on line 2
});

test("formatRow: a clean git state shows no git glyphs", () => {
  const [l1] = formatRow(row({ git: { dirty: 0 } }), false, 80);
  expect(l1).not.toContain(GLYPHS.git.dirty);
});

test("formatRow: a fresh idle row with git greens the STATE column, not git", () => {
  const r = row({ state: "idle", fresh: true, timer: null, git: { dirty: 1 } });
  const [l1] = formatRow(r, false, 80);
  expect(l1).toContain("\x1b[32m\u{F04B2}"); // green opens on the STATE column's fresh glyph
  const greened = l1.slice(l1.indexOf("\x1b[32m"), l1.indexOf("\x1b[0m"));
  expect(greened).toContain("idle"); // the whole "<glyph> idle" label is greened, not just the glyph
  expect(l1).toContain(`${GLYPHS.git.dirty}1`); // git rendered (dimmed), not greened
});

test("formatRow: a busy pane shows the glyph+prompt, overriding the live action", () => {
  const [, l2] = formatRow(row({ state: "busy", doing: "Edit  /x/a.ts", prompt: "refactor the idle clock" }), false, 80);
  const plain = l2.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain(" refactor the idle clock"); // U+EDC5 glyph + prompt
  expect(plain).not.toContain("Edit  /x/a.ts"); // the prompt overrides the stale action
});

test("formatRow: an idle pane hides the prompt and reverts to doing/title", () => {
  const [, l2] = formatRow(row({ state: "idle", doing: "Edit  /x/a.ts", prompt: "refactor the idle clock" }), false, 80);
  const plain = l2.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain("Edit  /x/a.ts"); // idle → last action as a completion cue
  expect(plain).not.toContain("refactor the idle clock"); // prompt hidden once idle
});

test("formatRow: busy with no prompt → falls back to doing/title", () => {
  const [, l2] = formatRow(row({ state: "busy", doing: "Edit  /x/a.ts", prompt: "" }), false, 80);
  const plain = l2.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain("Edit  /x/a.ts");
  expect(plain).not.toContain(""); // the U+EDC5 prompt glyph must be absent
});

test("formatRow: busy with a prompt but no action yet → 'Thinking…' (no title/em-dash)", () => {
  // The gap after a new prompt: foldTail cleared doing, so the live-action line
  // reads "Thinking…" until the agent's first action — it must NOT fall back to
  // the pane title or "—" the way a prompt-less row does.
  const lines = formatRow(row({ state: "busy", doing: "", title: "review", prompt: "do the thing" }), false, 80);
  const action = lines[2].replace(/\x1b\[[0-9;]*m/g, "");
  expect(action.trim()).toBe("Thinking…"); // placeholder until the next action
  expect(action).not.toContain("review");
  expect(action).not.toContain("—");
});

test("formatRow grouped: a busy pane shows the glyph+prompt over the action", () => {
  const [l1] = formatRow(row({ state: "busy", doing: "Edit  /x/a.ts", prompt: "refactor the idle clock" }), false, 80, true);
  const plain = l1.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain(" refactor the idle clock"); // U+EDC5 glyph + prompt
  expect(plain).not.toContain("Edit  /x/a.ts"); // prompt overrides the stale action
});

test("formatRow: busy with a prompt → 3 lines, spinner on the action line not the prompt line", () => {
  const lines = formatRow(row({ state: "busy", doing: "Bash  run suite", prompt: "fix the bug" }), false, 80, false, "X");
  const p = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  expect(lines.length).toBe(3); // header, prompt, action
  expect(p(lines[1])).toContain("fix the bug"); // line 2 = the prompt
  expect(p(lines[1])).not.toContain("X "); // no spinner on the prompt line
  expect(p(lines[1])).not.toContain("Bash  run suite"); // the action is NOT on the prompt line
  expect(p(lines[2])).toContain("X Bash  run suite"); // line 3 = spinner + live agent action
});

test("formatRow: idle with a prompt → 2 lines (prompt hidden, action only)", () => {
  const lines = formatRow(row({ state: "idle", doing: "Bash  run suite", prompt: "fix the bug" }), false, 80);
  const p = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  expect(lines.length).toBe(2);
  expect(p(lines[1])).toContain("Bash  run suite");
  expect(p(lines[1])).not.toContain("fix the bug");
});

test("formatRow grouped: busy with a prompt → 2 lines (prompt then spinner+action)", () => {
  const lines = formatRow(row({ state: "busy", doing: "Bash  run suite", prompt: "fix the bug" }), false, 80, true, "X");
  const p = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  expect(lines.length).toBe(2);
  expect(p(lines[0])).toContain("fix the bug"); // prompt on the lead line
  expect(p(lines[0])).toContain("w1"); // window tag stays on the lead line
  expect(p(lines[0])).not.toContain("X "); // no spinner on the prompt line
  expect(p(lines[1])).toContain("X Bash  run suite"); // action on the continuation line
});

test("formatRow grouped: idle → still a single line", () => {
  const lines = formatRow(row({ state: "idle", doing: "Bash  run suite" }), false, 80, true);
  expect(lines.length).toBe(1);
});

test("formatRow grouped: action aligns under the prompt text, even with the ctx slot on lineA", () => {
  const lines = formatRow(row({ state: "busy", doing: "Bash  run suite", prompt: "fix the bug" }), false, 80, true); // no spinner
  const p = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  // The ctx slot shifts the prompt text right on lineA; lineB must shift by the same
  // amount so the live action still sits directly under the prompt text.
  const promptCol = col(p(lines[0]), "fix the bug");
  const actionCol = col(p(lines[1]), "Bash  run suite");
  expect(promptCol).toBeGreaterThan(0);
  expect(actionCol).toBe(promptCol);
});

test("formatRow grouped + selected: busy with prompt → both lines striped, marker on the lead line", () => {
  const lines = formatRow(row({ state: "busy", doing: "Bash  run suite", prompt: "fix the bug" }), true, 80, true, "X");
  expect(lines.length).toBe(2);
  expect(lines[0]).toContain(SELECT_BG); // stripe on the lead line
  expect(lines[1]).toContain(SELECT_BG); // and on the continuation line
  const p0 = lines[0].replace(/\x1b\[[0-9;]*m/g, "");
  expect(p0).toContain(`${GLYPHS.marker} `); // selection marker on the lead line
  expect(p0).toContain("w1"); // window tag retained
});

test("formatRow: action aligns under the prompt text on a flat busy row (no-spinner gutter)", () => {
  const lines = formatRow(row({ state: "busy", doing: "Bash  run suite", prompt: "fix the bug" }), false, 80); // no spinner
  const p = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  const promptCol = p(lines[1]).indexOf("fix the bug");
  const actionCol = p(lines[2]).indexOf("Bash  run suite");
  expect(actionCol).toBe(promptCol); // action under prompt on the flat 3-line layout
});

// ─────────────────────────────── fuzzyScore ───────────────────────────────

test("fuzzyScore: a subsequence match returns a number", () => {
  expect(typeof fuzzyScore("bp", "bp#704")).toBe("number");
  expect(typeof fuzzyScore("b74", "bp#704")).toBe("number");
});

test("fuzzyScore: a non-subsequence returns null", () => {
  expect(fuzzyScore("zz", "bp#704")).toBeNull();
  expect(fuzzyScore("704x", "bp#704")).toBeNull();
});

test("fuzzyScore: empty query is permissive (score 0)", () => {
  expect(fuzzyScore("", "anything")).toBe(0);
});

test("fuzzyScore: case-insensitive", () => {
  expect(fuzzyScore("BP", "bp#704")).not.toBeNull();
});

test("fuzzyScore: contiguous/boundary match outscores a scattered one", () => {
  const tight = fuzzyScore("bp", "bp#704")!; // b@0 boundary, p@1 contiguous
  const loose = fuzzyScore("bp", "backup-please")!; // b@0, p far away
  expect(tight).toBeGreaterThan(loose);
});

test("filterRows: empty query returns rows unchanged, original order", () => {
  const rows = [row({ paneId: "%1" }), row({ paneId: "%2" })];
  expect(filterRows(rows, "").map((r) => r.paneId)).toEqual(["%1", "%2"]);
  expect(filterRows(rows, "   ").map((r) => r.paneId)).toEqual(["%1", "%2"]);
});

test("filterRows: matches across label, session, branch, path", () => {
  const byBranch = row({ paneId: "%b", label: "x", session: "x", path: "/x",
    git: { branch: "feature-login", dirty: 0 } });
  const byPath = row({ paneId: "%p", label: "y", session: "y", path: "/home/me/payments" });
  const rows = [byBranch, byPath];
  expect(filterRows(rows, "login").map((r) => r.paneId)).toEqual(["%b"]);
  expect(filterRows(rows, "paym").map((r) => r.paneId)).toEqual(["%p"]);
});

test("filterRows: a non-matching query returns []", () => {
  expect(filterRows([row({ label: "bp", session: "bp", path: "/bp" })], "zzz")).toEqual([]);
});

test("filterRows: ranks the better match first", () => {
  const tight = row({ paneId: "%t", label: "bp#704", session: "bp#704", path: "/bp" });
  const loose = row({ paneId: "%l", label: "backup-please", session: "backup-please", path: "/x" });
  expect(filterRows([loose, tight], "bp").map((r) => r.paneId)).toEqual(["%t", "%l"]);
});

describe("matchPositions", () => {
  test("returns ascending code-point indices of a greedy subsequence match", () => {
    expect(matchPositions("bp7", "bp#710")).toEqual([0, 1, 3]);
  });
  test("returns null when the query is not a subsequence", () => {
    expect(matchPositions("zz", "bp#710")).toBeNull();
  });
  test("an empty query matches nothing to highlight", () => {
    expect(matchPositions("", "bp#710")).toEqual([]);
  });
  test("is case-insensitive", () => {
    expect(matchPositions("BP", "bp#710")).toEqual([0, 1]);
  });
  test("indexes by code point, not UTF-16 unit, past a surrogate pair", () => {
    // U+1F600 is a surrogate pair (2 UTF-16 units, 1 code point).
    expect(matchPositions("x", "\u{1F600}x")).toEqual([1]);
  });
});

test("decodeKey: readline-parsed keys pass through unchanged", () => {
  expect(decodeKey({ name: "k", ctrl: true, sequence: "" })).toEqual({ name: "k", ctrl: true });
  expect(decodeKey({ name: "enter", ctrl: false, sequence: "\n" })).toEqual({ name: "enter", ctrl: false });
  expect(decodeKey({ name: "a", ctrl: false, sequence: "a" })).toEqual({ name: "a", ctrl: false });
  expect(decodeKey({ name: "down", ctrl: false, sequence: "[B" })).toEqual({ name: "down", ctrl: false });
});

test("decodeKey: Kitty protocol Ctrl-combos decode to {name, ctrl}", () => {
  // CSI <codepoint> ; <mods> u — mods 5 = Ctrl. 106='j', 107='k', 99='c'.
  expect(decodeKey({ name: "undefined", ctrl: false, sequence: "[106;5u" })).toEqual({ name: "j", ctrl: true });
  expect(decodeKey({ name: "undefined", ctrl: false, sequence: "[107;5u" })).toEqual({ name: "k", ctrl: true });
  expect(decodeKey({ name: "undefined", ctrl: false, sequence: "[99;5u" })).toEqual({ name: "c", ctrl: true });
});

test("decodeKey: xterm modifyOtherKeys Ctrl-combos decode to {name, ctrl}", () => {
  // CSI 27 ; <mods> ; <codepoint> ~
  expect(decodeKey({ name: "undefined", ctrl: false, sequence: "[27;5;106~" })).toEqual({ name: "j", ctrl: true });
  expect(decodeKey({ name: "undefined", ctrl: false, sequence: "[27;5;107~" })).toEqual({ name: "k", ctrl: true });
});

test("decodeKey: an unrecognized sequence falls back without throwing", () => {
  expect(decodeKey({ name: "undefined", ctrl: false, sequence: "[200~" })).toEqual({ name: "undefined", ctrl: false });
  expect(decodeKey({ ctrl: false, sequence: "" })).toEqual({ name: undefined, ctrl: false });
});

describe("buildRows context defaults", () => {
  test("rows start with a null context % and dim band (filled in by refresh)", () => {
    const panes = [
      { session: "s1", paneId: "%1", windowIndex: "0", cmd: "2.1.170", title: "t", path: "/tmp",
        hookState: null, hookAt: null },
    ] as any;
    const rows = buildRows(panes, new Map(), new Map([["%1", "screen"]]), "%self");
    expect(rows[0].ctxPct).toBeNull();
    expect(rows[0].ctxBand).toBe("dim");
  });
});

const flatRow = (over: any = {}) => ({
  session: "demo", paneId: "%1", windowIndex: "0", state: "idle", timer: null, fresh: false,
  ver: "2.1.170", title: "t", doing: "", prompt: "", isSelf: false, label: "demo",
  path: "/tmp", git: null, ctxPct: null, ctxBand: "dim", ...over,
});

describe("formatCtxSlot", () => {
  const g = GLYPHS.context;
  test("null → 6 blanks; values are 'icon pct%' padded to 6 cells", () => {
    expect(formatCtxSlot(null)).toBe("      ");
    expect(formatCtxSlot(8)).toBe(`${g} 8%  `);
    expect(formatCtxSlot(48)).toBe(`${g} 48% `);
    expect(formatCtxSlot(100)).toBe(`${g} 100%`);
  });
});

describe("formatRow context slot (grouped child)", () => {
  test("a grouped child shows its own % after the w<n> tag, colored by band", () => {
    const [l1] = formatRow(flatRow({ windowIndex: "2", ctxPct: 72, ctxBand: "red" }), false, 80, true);
    expect(l1).toContain("w2");
    expect(l1).toContain("72%");
    expect(l1).toContain("\x1b[31m"); // red band
  });

  test("a selected grouped child keeps its band color under the stripe", () => {
    const [l1] = formatRow(flatRow({ windowIndex: "2", ctxPct: 72, ctxBand: "red" }), true, 80, true);
    expect(l1).toContain("72%");
    expect(l1).toContain("\x1b[31m"); // red band survives selection
    expect(l1).toContain(SELECT_BG); // background stripe marks the cursor
  });

  test("null ctxPct on a grouped child renders the blank slot", () => {
    const [l1] = formatRow(flatRow({ windowIndex: "2", ctxPct: null, ctxBand: "dim" }), false, 80, true);
    expect(l1).not.toContain("%");
  });
});

describe("formatRow context slot", () => {
  test("a flat row shows the % after the label and colors it by band", () => {
    const [l1] = formatRow(flatRow({ ctxPct: 48, ctxBand: "yellow" }), false, 80);
    expect(l1).toContain("48%");
    expect(l1).toContain("\x1b[33m"); // yellow band escape present
  });

  test("null ctxPct renders the blank slot (no stray %), no band color", () => {
    const [l1] = formatRow(flatRow({ ctxPct: null, ctxBand: "dim" }), false, 80);
    expect(l1).not.toContain("%");
  });

  test("a selected row keeps the band color under the stripe", () => {
    const [l1] = formatRow(flatRow({ ctxPct: 90, ctxBand: "redBold" }), true, 80);
    expect(l1).toContain("90%");
    expect(l1).toContain("\x1b[1;31m"); // redBold band survives selection
    expect(l1).toContain(SELECT_BG); // background stripe marks the cursor
  });

  test("the slot reduces the label budget (long label truncates earlier)", () => {
    const long = "x".repeat(200);
    const [withSlot] = formatRow(flatRow({ label: long, ctxPct: 50, ctxBand: "yellow" }), false, 40);
    const visible = withSlot.replace(/\x1b\[[0-9;]*m/g, "");
    expect([...visible].length).toBeLessThanOrEqual(40);
    expect(withSlot).toContain("50%");
  });
});

describe("formatCompactCell", () => {
  const spin = GLYPHS.spinner[0];
  test("no sequence and not armed → empty", () => {
    expect(formatCompactCell(null, false, spin, "dim")).toBe("");
  });
  test("armed (no sequence) → arm glyph", () => {
    expect(formatCompactCell(null, true, spin, "dim")).toContain(GLYPHS.compact.arm);
  });
  test("armed glyph is colored by the band", () => {
    expect(formatCompactCell(null, true, GLYPHS.spinner[0], "red")).toContain("\x1b[");
  });
  test("in-flight handoff → spinner + label", () => {
    const out = formatCompactCell("handoff", true, spin, "yellow");
    expect(out).toContain(spin);
    expect(out).toContain("handoff");
  });
  test("clear and resume show their labels", () => {
    expect(formatCompactCell("clear", true, spin, "dim")).toContain("clear");
    expect(formatCompactCell("resume", true, spin, "dim")).toContain("resume");
  });
  test("paused and error show the error glyph", () => {
    expect(formatCompactCell("paused", true, spin, "dim")).toContain(GLYPHS.compact.error);
    expect(formatCompactCell("error", true, spin, "dim")).toContain(GLYPHS.compact.error);
  });
});

test("an in-flight compact cell never overflows the row width", () => {
  const cols = 60;
  const r = flatRow({ compact: "handoff", armed: true });
  for (const grouped of [false, true]) {
    const lines = formatRow(r, false, cols, grouped, GLYPHS.spinner[0], GLYPHS.compactSpinner[0]);
    for (const line of lines) {
      const visible = line.replace(/\x1b\[[0-9;]*m/g, "");
      expect([...visible].length).toBeLessThanOrEqual(cols);
    }
  }
});

test("compact cell sits to the right of the ctx slot on an ungrouped row", () => {
  const cols = 100;
  const r = flatRow({
    compact: "handoff",
    armed: true,
    ctxPct: 72,
    ctxBand: "yellow",
    git: { branch: "main", dirty: 0, hasUpstream: true, originUrl: null },
  });
  const [l1] = formatRow(r, false, cols, false, "", GLYPHS.compactSpinner[0]);
  const visible = l1.replace(/\x1b\[[0-9;]*m/g, "");
  const ctxIdx = visible.indexOf(GLYPHS.context);
  const compactIdx = visible.indexOf("handoff");
  expect(ctxIdx).toBeGreaterThanOrEqual(0);
  expect(compactIdx).toBeGreaterThanOrEqual(0);
  expect(compactIdx).toBeGreaterThan(ctxIdx);
});

test("compact cell is the rightmost element on an ungrouped row (after git metrics tail)", () => {
  const cols = 100;
  const branch = "feat/my-branch";
  const r = flatRow({
    compact: "handoff",
    armed: true,
    ctxPct: 72,
    ctxBand: "yellow",
    git: { branch, dirty: 0, hasUpstream: true, originUrl: null },
  });
  const [l1] = formatRow(r, false, cols, false, "", GLYPHS.compactSpinner[0]);
  const visible = l1.replace(/\x1b\[[0-9;]*m/g, "");
  const branchIdx = visible.indexOf(branch);
  const compactIdx = visible.indexOf("handoff");
  expect(branchIdx).toBeGreaterThanOrEqual(0);
  expect(compactIdx).toBeGreaterThanOrEqual(0);
  expect(compactIdx).toBeGreaterThan(branchIdx);
});

test("compact cell sits to the right of the ctx slot on a grouped row", () => {
  const cols = 100;
  const r = flatRow({
    compact: "handoff",
    armed: true,
    ctxPct: 72,
    ctxBand: "yellow",
    windowIndex: "2",
  });
  const [l1] = formatRow(r, false, cols, true, "", GLYPHS.compactSpinner[0]);
  const visible = l1.replace(/\x1b\[[0-9;]*m/g, "");
  const ctxIdx = visible.indexOf(GLYPHS.context);
  const compactIdx = visible.indexOf("handoff");
  expect(ctxIdx).toBeGreaterThanOrEqual(0);
  expect(compactIdx).toBeGreaterThanOrEqual(0);
  expect(compactIdx).toBeGreaterThan(ctxIdx);
});

describe("spawnArgv", () => {
  test("builds the new-window command with claude flags and prints the pane id", () => {
    expect(spawnArgv("bp#712", "/home/x/wt/712", "auth")).toEqual([
      "new-window", "-t", "bp#712", "-c", "/home/x/wt/712", "-P", "-F", "#{pane_id}",
      "claude", "--dangerously-skip-permissions", "--name", "auth",
    ]);
  });

  test("keeps a name with spaces as a single argv element", () => {
    const a = spawnArgv("s", "/p", "fix the bug");
    expect(a).toHaveLength(12);
    expect(a[a.length - 1]).toBe("fix the bug");
  });
});

describe("spawnPopupArgs", () => {
  test("is a titled, -E rounded popup ending with tmp/session/cwd positional args", () => {
    const a = spawnPopupArgs("/tmp/cc-spawn-1-2", "bp#712", "~/w/bp");
    expect(a[0]).toBe("display-popup");
    expect(a).toContain("-E");
    expect(a[a.indexOf("-T") + 1]).toBe(" new session ");
    expect(a[a.indexOf("-b") + 1]).toBe("rounded");
    expect(a.slice(-3)).toEqual(["/tmp/cc-spawn-1-2", "bp#712", "~/w/bp"]); // $1 $2 $3
  });

  test("passes tmp/session/cwd as positional args, never interpolated into the script", () => {
    const a = spawnPopupArgs("/tmp/x", "bp#712", "~/secret/path");
    const script = a[a.indexOf("-c") + 1];
    expect(script).not.toContain("/tmp/x");
    expect(script).not.toContain("bp#712");
    expect(script).not.toContain("secret");
    expect(script).toContain('"$1"'); // name written to the temp path via $1
  });

  test("reads one key at a time so cancel is immediate (not line-buffered)", () => {
    const a = spawnPopupArgs("/tmp/x", "s", "~");
    const script = a[a.indexOf("-c") + 1];
    expect(script).toContain("read -rsn1"); // single-key read, not `read -r n`
  });
});

describe("fishPath", () => {
  test("shortens every component but the last, home → ~", () => {
    expect(fishPath("/Users/son/workspace/cc-tools", "/Users/son")).toBe("~/w/cc-tools");
  });
  test("no home match keeps an absolute root and shortens intermediates", () => {
    expect(fishPath("/usr/local/bin", "")).toBe("/u/l/bin");
  });
  test("home itself is just ~", () => {
    expect(fishPath("/Users/son", "/Users/son")).toBe("~");
  });
  test("a single level under home is not shortened (it is the last component)", () => {
    expect(fishPath("/Users/son/work", "/Users/son")).toBe("~/work");
  });
  test("hidden intermediate dirs keep their leading dot", () => {
    expect(fishPath("/Users/son/.config/nvim", "/Users/son")).toBe("~/.c/nvim");
  });
});

describe("ephemeral spawn marker", () => {
  test("buildRows carries the pane's ephemeral flag (default false)", () => {
    const panes = [pane({ session: "a", paneId: "%1", ephemeral: true }), pane({ session: "b", paneId: "%2" })];
    const cur = new Map([["%1", "q"], ["%2", "q"]]);
    const rows = buildRows(panes, cur, cur, "");
    expect(rows.find((r) => r.paneId === "%1")!.ephemeral).toBe(true);
    expect(rows.find((r) => r.paneId === "%2")!.ephemeral).toBe(false);
  });

  test("a flat ephemeral row prefixes the label with the ghost glyph", () => {
    const [l1] = formatRow(flatRow({ ephemeral: true }), false, 80);
    expect(l1).toContain(GLYPHS.ephemeral);
  });

  test("a non-ephemeral row shows no ghost", () => {
    const [l1] = formatRow(flatRow({ ephemeral: false }), false, 80);
    expect(l1).not.toContain(GLYPHS.ephemeral);
  });

  test("a grouped ephemeral child prefixes the w<n> tag with the ghost", () => {
    const [l1] = formatRow(flatRow({ windowIndex: "2", ephemeral: true }), false, 80, true);
    expect(l1).toContain(GLYPHS.ephemeral);
    expect(l1).toContain("w2");
  });
});

// ─── PR/CI fragment rendering ────────────────────────────────────────────────

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("formatRow: flat row shows the PR fragment after the git cluster", () => {
  const r = flatRow({
    state: "idle",
    git: { branch: "feat/x", dirty: 2, hasUpstream: true, originUrl: "git@github.com:o/r.git" },
    pr: { number: 704, ci: "pass" },
  });
  const lines = formatRow(r, false, 120);
  expect(stripAnsi(lines[0])).toContain(`${GLYPHS.ci.pass}704`);
  expect(stripAnsi(lines[0])).toContain(`${GLYPHS.git.dirty}2`);
});

test("formatRow: no PR → no fragment", () => {
  const r = flatRow({ state: "idle", git: { branch: "x", dirty: 1, hasUpstream: false, originUrl: null }, pr: null });
  const lines = formatRow(r, false, 120);
  // no PR → no CI status glyph appears
  expect(stripAnsi(lines[0])).not.toContain(GLYPHS.ci.pass);
  expect(stripAnsi(lines[0])).not.toContain(GLYPHS.ci.fail);
  expect(stripAnsi(lines[0])).not.toContain(GLYPHS.ci.pending);
});

test("formatRow: failing PR fragment is colored red", () => {
  const r = flatRow({ state: "idle", git: { branch: "x", dirty: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" }, pr: { number: 5, ci: "fail" } });
  const line = formatRow(r, false, 120)[0];
  expect(line).toContain("\x1b[31m");
  expect(stripAnsi(line)).toContain(`${GLYPHS.ci.fail}5`);
});

test("formatHeader: pending PR fragment is colored yellow, like the flat row", () => {
  const line = formatHeader(
    { session: "bp#710", count: 3, busy: 1, waiting: 0,
      git: { branch: "feat/x", dirty: 3, hasUpstream: true, originUrl: "git@github.com:o/r.git" },
      pr: { number: 710, ci: "pending" } },
    120,
  );
  expect(stripAnsi(line)).toContain(`${GLYPHS.ci.pending}710`);
  expect(line).toContain("\x1b[33m"); // yellow opens on the fragment
  expect(line).toContain("\x1b[39m"); // fg-only reset keeps the header bold for the trailing tally
});

test("formatHeader: none CI in a header → bare number, no color escape", () => {
  const line = formatHeader(
    { session: "bp#710", count: 2, busy: 0, waiting: 0,
      git: { branch: "x", dirty: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" },
      pr: { number: 12, ci: "none" } },
    120,
  );
  expect(stripAnsi(line)).toContain("12");
  expect(line).not.toContain("\x1b[32m");
  expect(line).not.toContain("\x1b[31m");
  expect(line).not.toContain("\x1b[33m");
});

test("formatHeader: PR fragment truncated off a narrow header emits no CI color", () => {
  const line = formatHeader(
    { session: "bp#710", count: 2, busy: 0, waiting: 0,
      git: { branch: "x", dirty: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" },
      pr: { number: 704, ci: "pass" } },
    14, // too narrow for the fragment to survive
  );
  expect(stripAnsi(line)).not.toContain("704");
  expect(line).not.toContain("\x1b[32m"); // no green misfire onto leftover text
});

test("formatRow: pending PR fragment is colored yellow", () => {
  const r = flatRow({ state: "idle", git: { branch: "x", dirty: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" }, pr: { number: 9, ci: "pending" } });
  const line = formatRow(r, false, 120)[0];
  expect(line).toContain("\x1b[33m");
  expect(stripAnsi(line)).toContain(`${GLYPHS.ci.pending}9`);
});

test("formatRow: none CI (PR, no checks) → bare number, no color escape", () => {
  const r = flatRow({ state: "idle", git: { branch: "x", dirty: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" }, pr: { number: 12, ci: "none" } });
  const line = formatRow(r, false, 120)[0];
  expect(stripAnsi(line)).toContain("12");
  expect(line).not.toContain("\x1b[32m");
  expect(line).not.toContain("\x1b[31m");
  expect(line).not.toContain("\x1b[33m");
});

test("formatRow: PR fragment truncated off a narrow row emits no CI color", () => {
  const r = flatRow({ state: "idle", git: { branch: "x", dirty: 0, hasUpstream: true, originUrl: "git@github.com:o/r.git" }, pr: { number: 704, ci: "pass" } });
  const line = formatRow(r, false, 10)[0]; // too narrow for the fragment to survive
  expect(stripAnsi(line)).not.toContain("704");
  expect(line).not.toContain("\x1b[32m"); // no green misfire onto leftover text
});

describe("compactPopupArgs", () => {
  const args = compactPopupArgs("/tmp/cc-compact-x", "bp#704", "~/w/cc-tools", "72%");
  test("is a rounded display-popup titled for compaction", () => {
    expect(args[0]).toBe("display-popup");
    expect(args).toContain("rounded");
    expect(args.join(" ")).toContain("compact");
  });
  test("passes tmp/session/cwd/ctx positionally, never spliced into the script", () => {
    expect(args.slice(-4)).toEqual(["/tmp/cc-compact-x", "bp#704", "~/w/cc-tools", "72%"]);
  });
  test("shows the current context usage", () => {
    expect(args.join(" ")).toContain("context");
  });
  test("mentions the three-step sequence so the user knows what fires", () => {
    const script = args.join(" ");
    expect(script).toContain("session-handoff");
    expect(script).toContain("clear");
    expect(script).toContain("resume");
  });
});

test("stateRank: waiting > busy > idle > unknown", () => {
  expect(stateRank("waiting")).toBeGreaterThan(stateRank("busy"));
  expect(stateRank("busy")).toBeGreaterThan(stateRank("idle"));
  expect(stateRank("idle")).toBeGreaterThan(stateRank("unknown"));
});

test("paneRank: a just-finished idle ranks between idle and busy", () => {
  expect(paneRank("idle", true)).toBeGreaterThan(paneRank("idle", false));
  expect(paneRank("idle", true)).toBeLessThan(paneRank("busy", false));
});

test("paneRank: fresh only lifts idle, other states match stateRank", () => {
  expect(paneRank("busy", true)).toBe(stateRank("busy"));
  expect(paneRank("waiting", true)).toBe(stateRank("waiting"));
  expect(paneRank("unknown", true)).toBe(stateRank("unknown"));
  expect(paneRank("idle", false)).toBe(stateRank("idle"));
});

test("sortRows: a just-finished session outranks a stale-idle session", () => {
  const rows = [
    row({ session: "astale", paneId: "%1", state: "idle", fresh: false }),
    row({ session: "zfresh", paneId: "%2", state: "idle", fresh: true }),
  ];
  expect(sortRows(rows).map((r) => r.session)).toEqual(["zfresh", "astale"]);
});

test("sortRows: a busy session still outranks a just-finished session", () => {
  const rows = [
    row({ session: "afresh", paneId: "%1", state: "idle", fresh: true }),
    row({ session: "zbusy", paneId: "%2", state: "busy", fresh: false }),
  ];
  expect(sortRows(rows).map((r) => r.session)).toEqual(["zbusy", "afresh"]);
});

describe("snapTarget", () => {
  const rows = [row({ paneId: "%1", label: "alpha" }), row({ paneId: "%2", label: "bravo" })];

  test("non-empty query returns the top-ranked match's pane", () => {
    expect(snapTarget(rows, "bravo", "%1")).toBe("%2"); // "bravo" is the only match, so filterRows ranks it at index 0
  });

  test("empty query keeps a still-visible current pane (repark, no snap)", () => {
    expect(snapTarget(rows, "", "%2")).toBe("%2");
  });

  test("empty query parks on the top row when the current pane is gone", () => {
    expect(snapTarget(rows, "", "%9")).toBe("%1");
  });

  test("a non-matching non-empty query yields no pane", () => {
    expect(snapTarget(rows, "zzz", "%1")).toBe("");
  });

  test("a whitespace-only query is treated as empty (reparks, no snap)", () => {
    expect(snapTarget(rows, " ", "%2")).toBe("%2"); // filterRows trims blank → keep cursor
  });
});
