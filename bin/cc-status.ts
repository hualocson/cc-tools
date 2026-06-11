#!/usr/bin/env bun
// cc-status — live monitor + control center for Claude tmux sessions.

import {
  CcError,
  capturePane,
  ccPaste,
  claudePanes,
  classifyState,
  type Pane,
  requireTmux,
  selfSession,
  tmux,
} from "../src/claude-tmux.ts";

const PROG = "cc-status";
const die = (msg: string): never => {
  console.error(`${PROG}: ${msg}`);
  process.exit(1);
};

export interface Row {
  session: string;
  paneId: string;
  busy: boolean;
  timer: string | null;
  ver: string;
  title: string;
  isSelf: boolean;
}

const SESS_W = 30;
const STATE_W = 11;
const VER_W = 8;

/** Truncate to `n` display cells, marking the cut with an ellipsis. */
function truncate(s: string, n: number): string {
  const a = [...s];
  return a.length <= n ? s : a.slice(0, Math.max(0, n - 1)).join("") + "…";
}

/** Truncate-then-pad a field to a fixed column width. */
function fit(s: string, n: number): string {
  const a = [...s];
  return a.length > n ? a.slice(0, n - 1).join("") + "…" : s.padEnd(n);
}

/** Render one table row, truncated to the terminal width. Pure. */
export function formatRow(r: Row, selected: boolean, cols: number): string {
  const marker = selected ? "▸ " : "  ";
  const state = r.busy ? `● busy${r.timer ? " " + r.timer : ""}` : "○ idle";
  const you = r.isSelf ? " (you)" : "";
  const line = `${marker}${fit(r.session, SESS_W)} ${fit(state, STATE_W)} ${fit(r.ver, VER_W)} ${r.title}${you}`;
  return truncate(line, cols);
}

const HEADER = `  ${"SESSION".padEnd(SESS_W)} ${"STATE".padEnd(STATE_W)} ${"VER".padEnd(VER_W)} TITLE`;

/**
 * Build the whole frame as one string. Synchronized-output (mode 2026) brackets
 * an atomic swap; cursor-home + per-line clear-to-EOL overwrite in place (no
 * full clear → no flicker); a trailing clear-to-end-of-screen drops stale rows
 * when the table shrinks. `footer` is the dynamic status/help/composer lines.
 * Pure: returns the string, writing is the caller's job.
 */
export function renderFrame(rows: Row[], cursorSession: string, cols: number, footer: string[]): string {
  const lines: string[] = [truncate(HEADER, cols)];
  if (rows.length === 0) {
    lines.push(truncate("  no Claude sessions running", cols));
  } else {
    for (const r of rows) lines.push(formatRow(r, r.session === cursorSession, cols));
  }
  lines.push("");
  for (const f of footer) lines.push(truncate(f, cols));

  let frame = "\x1b[?2026h\x1b[H";
  for (const l of lines) frame += l + "\x1b[K\r\n";
  frame += "\x1b[J\x1b[?2026l";
  return frame;
}

/**
 * Panes + captured screens → sorted Row[]. Sorted by session name (stable, so a
 * name-tracked cursor stays put across refreshes). A pane absent from prevScreens
 * compares against its own current frame, so it is never falsely busy on frame 1.
 * Pure.
 */
export function buildRows(
  panes: Pane[],
  prevScreens: Map<string, string>,
  curScreens: Map<string, string>,
  self: string,
): Row[] {
  return panes
    .map((p) => {
      const cur = curScreens.get(p.paneId) ?? "";
      const prev = prevScreens.get(p.paneId) ?? cur;
      const { busy, timer } = classifyState(prev, cur);
      return {
        session: p.session,
        paneId: p.paneId,
        busy,
        timer,
        ver: p.cmd,
        title: p.title,
        isSelf: p.session === self,
      };
    })
    .sort((a, b) => a.session.localeCompare(b.session));
}
