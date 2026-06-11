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
