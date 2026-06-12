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
import { emitKeypressEvents } from "node:readline";

const PROG = "cc-status";
const die = (msg: string): never => {
  console.error(`${PROG}: ${msg}`);
  process.exit(1);
};

export interface Row {
  session: string;
  paneId: string;
  windowIndex: string;
  busy: boolean;
  timer: string | null;
  ver: string;
  title: string;
  isSelf: boolean;
  label: string; // SESSION column text; gets a ⟨w<n>⟩ suffix when the session repeats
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
  const line = `${marker}${fit(r.label, SESS_W)} ${fit(state, STATE_W)} ${fit(r.ver, VER_W)} ${r.title}${you}`;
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
export function renderFrame(rows: Row[], cursorPane: string, cols: number, footer: string[]): string {
  const lines: string[] = [truncate(HEADER, cols)];
  if (rows.length === 0) {
    lines.push(truncate("  no Claude sessions running", cols));
  } else {
    for (const r of rows) lines.push(formatRow(r, r.paneId === cursorPane, cols));
  }
  lines.push("");
  for (const f of footer) lines.push(truncate(f, cols));

  let frame = "\x1b[?2026h\x1b[H";
  for (const l of lines) frame += l + "\x1b[K\r\n";
  frame += "\x1b[J\x1b[?2026l";
  return frame;
}

/**
 * Panes + captured screens → sorted Row[]. Identity is the pane id, so two
 * Claudes in the same session stay distinct. Sorted by session name then window
 * (stable, so a pane-tracked cursor stays put across refreshes). When a session
 * holds more than one pane, its label gets a ⟨w<n>⟩ suffix. A pane absent from
 * prevScreens compares against its own current frame, so it is never falsely
 * busy on frame 1. Pure.
 */
export function buildRows(
  panes: Pane[],
  prevScreens: Map<string, string>,
  curScreens: Map<string, string>,
  selfPaneId: string,
): Row[] {
  const counts = new Map<string, number>();
  for (const p of panes) counts.set(p.session, (counts.get(p.session) ?? 0) + 1);
  return panes
    .map((p) => {
      const cur = curScreens.get(p.paneId) ?? "";
      const prev = prevScreens.get(p.paneId) ?? cur;
      const { busy, timer } = classifyState(prev, cur);
      const label = (counts.get(p.session) ?? 0) > 1 ? `${p.session} ⟨w${p.windowIndex}⟩` : p.session;
      return {
        session: p.session,
        paneId: p.paneId,
        windowIndex: p.windowIndex,
        busy,
        timer,
        ver: p.cmd,
        title: p.title,
        isSelf: p.paneId === selfPaneId,
        label,
      };
    })
    .sort(
      (a, b) =>
        a.session.localeCompare(b.session) ||
        a.windowIndex.localeCompare(b.windowIndex, undefined, { numeric: true }),
    );
}

// ───────────────────────── interactive loop (untested) ─────────────────────────

type Mode = "list" | "compose" | "confirm";

const state = {
  rows: [] as Row[],
  cursorSession: "",
  mode: "list" as Mode,
  target: "", // session pinned when compose starts (so a refresh can't retarget it)
  buffer: "", // compose-mode message text
  flash: "", // transient footer message, cleared on the next refresh tick
  self: "",
  prevScreens: new Map<string, string>(),
  intervalMs: 2000,
};

const OUT = process.stdout;
const IN = process.stdin;
let timer: ReturnType<typeof setInterval> | null = null;
let restored = false;

const HELP = `cc-status — live monitor + control center for Claude tmux sessions.

  cc-status                 open the live monitor (refreshes every 2s)
  cc-status --interval <s>  refresh every <s> seconds instead

In the monitor:
  ↑/↓ or k/j   move the selection
  Enter        switch the tmux client to the selected session
  m            compose a message to it (Enter = newline, Ctrl-D = send, Esc = cancel)
  q / Ctrl-C   quit

Detection matches cc-msg: a pane is "Claude" when pane_current_command looks like
a version (e.g. 2.1.170). A busy session shows "● busy <elapsed>", idle shows "○ idle".`;

function setup(): void {
  OUT.write("\x1b[?1049h"); // alternate screen
  OUT.write("\x1b[?25l"); // hide cursor
  if (IN.isTTY) IN.setRawMode(true);
  emitKeypressEvents(IN);
  IN.on("keypress", onKey);
  OUT.write("\x1b[2J\x1b[H"); // one-time clear
  OUT.on("resize", () => {
    OUT.write("\x1b[2J");
    render();
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => shutdown(0));
  process.on("exit", cleanup);
}

/** Restore the terminal. Idempotent — safe to call from any exit path. */
function cleanup(): void {
  if (restored) return;
  restored = true;
  if (IN.isTTY) IN.setRawMode(false);
  OUT.write("\x1b[?25h"); // show cursor
  OUT.write("\x1b[?1049l"); // leave alternate screen
}

function shutdown(code: number): void {
  if (timer) clearInterval(timer);
  cleanup();
  process.exit(code);
}

function footer(): string[] {
  if (state.mode === "compose") {
    return [
      `msg → ${state.target}  (Ctrl-D send · Esc cancel)`,
      ...state.buffer.split("\n").map((l) => "> " + l),
    ];
  }
  if (state.mode === "confirm") {
    return [`${state.target} is busy — send anyway? (y / n)`];
  }
  const busy = state.rows.filter((r) => r.busy).length;
  const help = `${state.rows.length} sessions · ${busy} busy · ↑↓ select · Enter jump · m message · q quit`;
  return [state.flash || help];
}

function render(): void {
  OUT.write(renderFrame(state.rows, state.cursorSession, OUT.columns ?? 80, footer()));
}

async function refresh(): Promise<void> {
  state.flash = ""; // clear last tick's flash (it showed for ~one refresh cycle)
  const panes = await claudePanes();
  const cur = new Map<string, string>();
  await Promise.all(
    panes.map(async (p) => {
      try {
        cur.set(p.paneId, await capturePane(p.paneId));
      } catch {
        cur.set(p.paneId, ""); // pane died mid-frame → treat as quiet
      }
    }),
  );
  state.rows = buildRows(panes, state.prevScreens, cur, state.self);
  state.prevScreens = cur;
  if (state.mode === "list" && !state.rows.some((r) => r.session === state.cursorSession)) {
    state.cursorSession = state.rows[0]?.session ?? "";
  }
  render();
}

function moveCursor(delta: number): void {
  const i = state.rows.findIndex((r) => r.session === state.cursorSession);
  const ni = Math.max(0, Math.min(state.rows.length - 1, (i < 0 ? 0 : i) + delta));
  state.cursorSession = state.rows[ni]?.session ?? state.cursorSession;
}

function jump(): void {
  if (!state.cursorSession) return;
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't switch";
    render();
    return;
  }
  tmux(["switch-client", "-t", state.cursorSession]);
}

async function send(): Promise<void> {
  const dest = state.target;
  state.mode = "list";
  if (!state.buffer.trim()) {
    // nothing typed — just cancel quietly
  } else if (!dest || !state.rows.some((r) => r.session === dest)) {
    state.flash = `target ${dest || "?"} is gone — not sent`;
  } else if (dest === state.self) {
    state.flash = "refusing to message your own session";
  } else {
    await ccPaste(dest, state.buffer, true);
    state.flash = `delivered to ${dest}`;
  }
  state.buffer = "";
  render();
}

function attemptSend(): void {
  const row = state.rows.find((r) => r.session === state.target);
  if (row?.busy) {
    state.mode = "confirm";
    render();
    return;
  }
  void send();
}

function onKey(str: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean }): void {
  if (state.mode === "list") {
    if (key.ctrl && key.name === "c") return shutdown(0);
    switch (key.name) {
      case "q":
        return shutdown(0);
      case "up":
      case "k":
        moveCursor(-1);
        break;
      case "down":
      case "j":
        moveCursor(1);
        break;
      case "return":
        return jump();
      case "m":
        if (state.rows.length) {
          state.mode = "compose";
          state.target = state.cursorSession;
          state.buffer = "";
          state.flash = "";
        }
        break;
      default:
        return;
    }
    render();
  } else if (state.mode === "compose") {
    if (key.name === "escape") {
      state.mode = "list";
      state.buffer = "";
    } else if (key.ctrl && key.name === "d") {
      return attemptSend();
    } else if (key.name === "return") {
      state.buffer += "\n";
    } else if (key.name === "backspace") {
      state.buffer = state.buffer.slice(0, -1);
    } else if (str && !key.ctrl && !key.meta) {
      state.buffer += str;
    } else {
      return;
    }
    render();
  } else if (state.mode === "confirm") {
    if (key.name === "y") return void send();
    if (key.name === "n" || key.name === "escape") {
      state.mode = "compose"; // back to the composer, text preserved
      render();
    }
  }
}

function parseArgs(): void {
  const a = Bun.argv.slice(2);
  if (a[0] === "help" || a[0] === "-h" || a[0] === "--help") {
    console.log(HELP);
    process.exit(0);
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--interval") {
      const v = a[++i];
      if (!v || !/^[0-9]+$/.test(v)) die("--interval needs a whole number of seconds");
      state.intervalMs = Number(v) * 1000;
    } else {
      die(`unknown argument "${a[i]}" (try: cc-status help)`);
    }
  }
}

async function main(): Promise<void> {
  parseArgs();
  state.self = await selfSession();
  setup();
  await refresh();
  timer = setInterval(() => void refresh().catch(() => {}), state.intervalMs);
}

if (import.meta.main) {
  requireTmux()
    .then(main)
    .catch((e) => {
      cleanup(); // restore the terminal if we got as far as setup()
      if (e instanceof CcError) die(e.message);
      throw e;
    });
}
