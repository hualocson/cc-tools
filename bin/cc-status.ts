#!/usr/bin/env bun
// cc-status — live monitor + control center for Claude tmux sessions.

import {
  CcError,
  capturePane,
  ccPaste,
  claudePanes,
  ctxBand,
  ctxPct,
  type CtxBand,
  formatElapsed,
  formatGitState,
  formatPrState,
  gitState,
  type GitState,
  prState,
  repoSlug,
  type PrState,
  type CiState,
  newestJsonl,
  newestTranscriptMtime,
  parseTranscriptTail,
  liveBgCounts,
  bgTasksDir,
  type BgCounts,
  type Pane,
  reconcileState,
  requireTmux,
  selfPane,
  selfSession,
  tmux,
  transcriptDir,
  armCompact,
  handoffPath,
} from "../src/claude-tmux.ts";
import { GLYPHS } from "../src/glyphs.ts";
import { CompactDriver, type CompactStep } from "../src/compact-driver.ts";
import { emitKeypressEvents } from "node:readline";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { readFile, rm, stat } from "node:fs/promises";

const PROG = "cc-status";
const die = (msg: string): never => {
  console.error(`${PROG}: ${msg}`);
  process.exit(1);
};

export interface Row {
  session: string;
  paneId: string;
  windowIndex: string;
  state: "busy" | "waiting" | "idle" | "unknown";
  timer: string | null;
  fresh: boolean; // idle, known start, still under the timer threshold — "just finished"
  ver: string;
  title: string;
  doing: string; // transcript-derived action line; falls back to title when ""
  prompt: string; // pending user prompt during the idle→busy gap; "" when none
  isSelf: boolean;
  label: string; // SESSION column text; gets a ⟨w<n>⟩ suffix when the session repeats
  ephemeral: boolean; // cc-status-spawned auto-close window; renders a ghost marker
  path: string; // pane cwd; searched by the / filter, otherwise display-agnostic
  git?: GitState | null; // worktree git status, set in refresh() from the cache; undefined/null = none
  pr?: PrState | null; // worktree open-PR CI status, set in refresh() from the cache; undefined/null = none
  ctxPct: number | null; // context-window usage %, set in refresh() from the transcript; null = blank
  ctxBand: CtxBand; // color band for ctxPct (dim when null)
  bgShellCount?: number; // live background shells in this session; set in refresh() from the transcript
  bgMonitorCount?: number; // live Monitors in this session; set in refresh() from the transcript
  compact?: CompactStep | null; // in-flight compact step, set in refresh() from the driver; null = none
  armed?: boolean; // context past the compact threshold, set in refresh() from armCompact
}

const SESS_W = 38;
const STATE_W = 10; // fixed left STATE column: "<symbol> <label>" (longest "<glyph> waiting" = 9 cells) + gap
const NAME_COL = STATE_W + 2; // SESSION column start = STATE column + 2-cell selection marker
const PROMPT_GLYPH = GLYPHS.prompt; // Nerd Font user/prompt glyph, shown before a gap prompt

// ─── idle-timer display tunables ────────────────────────────────────────────
// Everything governing how an idle row's elapsed time is shown. All three here.
const IDLE_TIMER_THRESHOLD_MS = 10_000; // < this: an idle row shows no number yet
const IDLE_FRESH_WINDOW_MS = 5 * 60_000; // < this: row is "just finished" (green STATE column)
const IDLE_COARSE_AFTER_MS = 10 * 60_000; // ≥ this: drop seconds from the elapsed (12m, not 12m 41s)
const FRESH_COLOR = "\x1b[32m"; // green — STATE-column color for a freshly-idle ("just finished") row
const BUSY_COLOR = "\x1b[34m"; // blue — STATE-column color for an actively-working row

// Background-task token colors: live shells blue, live Monitors pink — each token
// self-colors (so they read distinctly regardless of the ctx band beside them).
// Truecolor (Catppuccin Blue/Pink), like SELECT_BG; needs a truecolor terminal.
// Exported so tests assert the constants.
export const BG_SHELL_COLOR = "\x1b[38;2;137;180;250m"; // Catppuccin Blue (#89b4fa)
export const BG_MONITOR_COLOR = "\x1b[38;2;245;194;231m"; // Catppuccin Pink (#f5c2e7)

// Cursor-row highlight. Selection is shown on the BACKGROUND channel so the
// foreground state colors (STATE glyph, ctx band, dim metrics) survive under the
// cursor — a waiting row stays yellow, a busy row stays blue, on a gray stripe.
// Catppuccin Surface1 (#45475a) via truecolor — the palette's canonical selection
// shade, a calm blue-slate that reads in dark mode without washing out the state
// colors. Needs a truecolor terminal. Exported so tests assert the constant.
export const SELECT_BG = "\x1b[48;2;69;71;90m";

// Matched-character highlight for the `/` filter: bold Catppuccin Peach (#fab387)
// foreground on the subsequence chars in the session label. A run closes with the
// universal `\x1b[0m` reset (like styleRow1's other ranges), which highlightRow
// re-asserts SELECT_BG after — so a cursored, highlighted row keeps its stripe.
// Needs a truecolor terminal. Exported so tests assert the constant.
export const HIGHLIGHT_FG = "\x1b[1;38;2;250;179;135m";

/**
 * Wrap a full-width, already-styled line in the selection background. `\x1b[0m`
 * resets ALL attributes (background included), so re-assert SELECT_BG after every
 * internal reset — otherwise each foreground close would punch a hole in the
 * stripe. The re-assert sits between escapes (zero printed cells in the gap), so
 * the highlight stays solid while the foreground colors reset and repaint beneath
 * it. Caller guarantees `line` already spans the full terminal width. Pure.
 */
function highlightRow(line: string): string {
  return SELECT_BG + line.replaceAll("\x1b[0m", "\x1b[0m" + SELECT_BG) + "\x1b[0m";
}

// Context-usage column: a fixed 6-cell slot — the GLYPHS.context icon + a space +
// up to "100%" — rendered just after the session name/tag. Color is graded by band
// (see ctxBand in the library). Blank (no icon) until a pane reports usage.
const CTX_SLOT_W = 6;
const CTX_GAP = " "; // 1-space gap separating the label/tag from the slot
export function formatCtxSlot(pct: number | null): string {
  if (pct == null) return " ".repeat(CTX_SLOT_W);
  return fit(`${GLYPHS.context} ${pct}%`, CTX_SLOT_W); // icon + pct, left-aligned, padded to width
}
// Live background-task tokens shown immediately after the ctx slot: shell count
// then monitor count, each only when > 0. Each token is led by a space so it
// separates from the % (and from each other); "" when nothing is live. Each token
// self-colors — shells blue, Monitors pink — and resets, so the colors survive
// independently of the ctx band the row painter applies to the % slot beside them.
// The glyph and number stay contiguous (color precedes the glyph) so placement
// assertions still match. Glyphs: GLYPHS.bg; colors: BG_SHELL_COLOR/BG_MONITOR_COLOR.
export function formatBgCell(shells: number, monitors: number): string {
  let s = "";
  if (shells > 0) s += ` ${BG_SHELL_COLOR}${GLYPHS.bg.shell}${shells}\x1b[0m`;
  if (monitors > 0) s += ` ${BG_MONITOR_COLOR}${GLYPHS.bg.monitor}${monitors}\x1b[0m`;
  return s;
}
/**
 * Compact-sequence cell, rendered right after the context slot. An in-flight step
 * shows the spinner + step name; a paused/errored sequence shows the error glyph;
 * an armed-but-idle row shows the arm glyph (color is applied by the row painter via
 * the ctx band, so this stays a plain token). Empty when neither armed nor in flight.
 * Pure.
 */
export function formatCompactCell(
  step: CompactStep | null | undefined,
  armed: boolean,
  spinFrame: string,
  band: CtxBand,
): string {
  if (step === "paused" || step === "error") return ` ${GLYPHS.compact.error}`;
  if (step === "handoff" || step === "clear" || step === "resume") {
    return ` ${spinFrame} ${step}`;
  }
  return armed ? ` ${ctxColor(band)}${GLYPHS.compact.arm}\x1b[0m` : "";
}

/**
 * Build the `tmux new-window` argv that launches a named Claude in `session`,
 * started in `path`. The command is passed as an argv vector (not a shell
 * string), so `name` is shell-safe — spaces and metacharacters survive intact.
 * `new-window` selects the new window as the session's active window (no -d); the
 * `-P -F` prints the new pane id so the caller can stamp/rename it. Pure.
 */
export function spawnArgv(session: string, path: string, name: string): string[] {
  return [
    "new-window", "-t", session, "-c", path, "-P", "-F", "#{pane_id}",
    "claude", "--dangerously-skip-permissions", "--name", name,
  ];
}

/**
 * Fish-shell-style path abbreviation: `$HOME` → `~`, then every component except
 * the last shrinks to its first character (a leading dot is kept, so `.config` →
 * `.c`). `/Users/son/workspace/cc-tools` (home `/Users/son`) → `~/w/cc-tools`. Pure.
 */
export function fishPath(path: string, home: string): string {
  let p = path;
  if (home && (p === home || p.startsWith(home + "/"))) p = "~" + p.slice(home.length);
  const parts = p.split("/");
  return parts
    .map((seg, i) => {
      if (i === parts.length - 1) return seg; // last component stays full
      if (seg === "" || seg === "~") return seg; // root slash / home tilde
      if (seg.startsWith(".")) return seg.slice(0, 2); // hidden dir → ".x"
      return seg.slice(0, 1);
    })
    .join("/");
}

/**
 * Build the `tmux display-popup` argv that prompts for a session name and writes it
 * to `tmpPath`. The popup shows where the new Claude will land (`session` + the
 * fish-abbreviated `cwd`). All three are positional args ($1 tmp, $2 session, $3
 * cwd) — never spliced into the script — so they stay shell-safe. Rounded blue
 * border; `-E` closes the popup when the inner shell command exits.
 *
 * The prompt reads ONE key at a time (`read -rsn1`) instead of a line so cancel is
 * immediate — a plain `read` is line-buffered and would swallow the cancel key into
 * the buffer until Enter. Cancel keys: Ctrl-C (instant — a single byte, never an
 * escape sequence) and Esc (works, but the terminal/tmux holds a lone ESC for its
 * escape-sequence timeout, so it lags; Ctrl-C is the snappy cancel). Enter
 * (CR/NL/EOF) submits; DEL backspaces; other keys append and echo. Only a non-empty
 * name is written, so the caller treats a missing/empty file as cancel. Pure.
 */
export function spawnPopupArgs(tmpPath: string, session: string, cwd: string): string[] {
  // Header: blank line, "<session>  <cwd>" (session bold, cwd dim), a dim hint, then
  // a "Name: " prompt on its own line so typed text echoes cleanly after it.
  const header =
    'printf "\\n  \\033[1m%s\\033[0m  \\033[2m%s\\033[0m\\n  \\033[2mEnter launch · ^C cancel\\033[0m\\n\\n  Name: " "$2" "$3"; ';
  const read =
    'n=""; ' +
    'e=$(printf "\\033"); x=$(printf "\\003"); d=$(printf "\\177"); cr=$(printf "\\r"); nl=$(printf "\\nx"); nl=${nl%x}; ' +
    'while IFS= read -rsn1 c; do case "$c" in ' +
    '"$e"|"$x") n=""; break ;; ' +
    '"$cr"|"$nl"|"") break ;; ' +
    '"$d") [ -n "$n" ] && { n="${n%?}"; printf "\\b \\b"; } ;; ' +
    '*) n="$n$c"; printf "%s" "$c" ;; ' +
    'esac; done; ' +
    '[ -n "$n" ] && printf "%s" "$n" > "$1"';
  return [
    "display-popup", "-E", "-w", "60", "-h", "8", "-b", "rounded", "-S", "fg=colour39",
    "-T", " new session ",
    "sh", "-c", header + read, "sh", tmpPath, session, cwd,
  ];
}

/**
 * Build the `tmux display-popup` argv for the compact confirmation. Shows the
 * target session + fish-abbreviated cwd + current context usage and the three-step
 * sequence that will fire, then reads ONE key: `y` writes "y" to `tmpPath` (confirm);
 * anything else (Esc, Ctrl-C, any other key) leaves the file absent (cancel).
 * tmp/session/cwd/ctx are positional args ($1/$2/$3/$4) — never spliced into the
 * script — so they stay shell-safe. Rounded blue border; `-E` closes the popup when
 * the shell exits. Pure.
 */
export function compactPopupArgs(
  tmpPath: string,
  session: string,
  cwd: string,
  ctx: string,
): string[] {
  const header =
    'printf "\\n  \\033[1m%s\\033[0m  \\033[2m%s\\033[0m  \\033[2mcontext %s\\033[0m\\n' +
    '  \\033[2m/session-handoff → /clear → /resume-handoff\\033[0m\\n' +
    '  \\033[2my compact · ^C cancel\\033[0m\\n\\n  Compact? " "$2" "$3" "$4"; ';
  const read =
    'y=$(printf "y"); ' +
    'IFS= read -rsn1 c; ' +
    '[ "$c" = "$y" ] && printf "y" > "$1"';
  return [
    "display-popup", "-E", "-w", "60", "-h", "9", "-b", "rounded", "-S", "fg=colour39",
    "-T", " compact session ",
    "sh", "-c", header + read, "sh", tmpPath, session, cwd, ctx,
  ];
}

function ctxColor(band: CtxBand): string {
  switch (band) {
    case "dim": return "\x1b[2m";
    case "yellow": return "\x1b[33m";
    case "red": return "\x1b[31m";
    case "redBold": return "\x1b[1;31m";
  }
}

/** ANSI color for a PR's CI state; "" for "none" (stays dim, no override). Pure. */
function ciColor(ci: CiState): string {
  switch (ci) {
    case "pass": return "\x1b[32m"; // green
    case "fail": return "\x1b[31m"; // red
    case "pending": return "\x1b[33m"; // yellow
    default: return ""; // none → no override
  }
}

const FRESH_GLYPH = GLYPHS.state.fresh; // STATE glyph for a freshly-idle ("just finished") row
const IDLE_GLYPH = GLYPHS.state.idle; // STATE glyph for a normal (settled) idle row
const SCROLLOFF = 1; // viewport: keep this many context rows past the cursor before scrolling
const GIT_REFRESH_MS = 10_000; // git status is swept at most this often, off the render path
const PR_REFRESH_MS = 30_000; // PR/CI status swept at most this often (network; slower than git)
const BG_REFRESH_MS = 2_000; // background-task liveness (lsof) swept at most this often, off the render path
const SPIN_FRAMES = GLYPHS.spinner; // braille loading spinner frames
const COMPACT_SPIN_FRAMES = GLYPHS.compactSpinner; // distinct spinner for in-flight compact
const SPIN_MS = 120; // spinner animation cadence (the 1s refresh tick is too slow to read as motion)

/**
 * Display width of `s` in terminal CELLS, via Bun's width tables: emoji and CJK
 * count as 2 (e.g. ✅ 🎉 中), zero-width/combining as 0, everything else as 1 —
 * including the Nerd Font PUA glyphs and box-drawing this UI uses. Code-point
 * counting (`[...s].length`) undercounts wide glyphs, which makes a composed line
 * exceed the terminal width and wrap (the trailing char spills to a new row). Pure.
 */
function dwidth(s: string): number {
  return Bun.stringWidth(s);
}

/** Truncate to `n` display CELLS, marking the cut with an ellipsis. */
function truncate(s: string, n: number): string {
  if (dwidth(s) <= n) return s;
  let w = 0;
  let out = "";
  for (const ch of s) {
    const cw = dwidth(ch);
    if (w + cw > n - 1) break; // reserve one cell for the …
    out += ch;
    w += cw;
  }
  return out + "…";
}

/**
 * Truncate-then-pad a field to a fixed column width, counted in display CELLS (not
 * code points), so a field holding a wide glyph (emoji, CJK) still lands exactly
 * `n` cells wide and the line it composes never overruns the terminal. Pad width is
 * `n - dwidth(s)`, never UTF-16 units (which over/under-pad supplementary glyphs). Pure.
 */
function fit(s: string, n: number): string {
  const w = dwidth(s);
  return w > n ? truncate(s, n) : s + " ".repeat(n - w);
}

/**
 * Truncate to `n` display cells by cutting the MIDDLE, keeping the head and
 * the tail with a single `…` between them. Returns `s` unchanged when it fits.
 * The odd leftover cell biases to the tail (the more distinguishing end of a
 * branch name). Pure; operates on display codepoints like `truncate`.
 */
export function truncateMiddle(s: string, n: number): string {
  const a = [...s];
  if (a.length <= n) return s;
  const budget = Math.max(0, n - 1); // room for head+tail once the … is placed
  const tail = Math.ceil(budget / 2);
  const head = budget - tail;
  return a.slice(0, head).join("") + "…" + a.slice(a.length - tail).join("");
}

const BRANCH_MAX_W = 32; // cap so a long branch can't dominate the metrics cluster

/**
 * The "<glyph> <branch>" token for the dim metrics cluster, or "" when there is no
 * branch (detached HEAD / non-git). The name is shown verbatim, middle-truncated
 * to BRANCH_MAX_W so a long branch can't dominate the line. Glyph: GLYPHS.git.branch.
 * Pure; render only.
 */
export function formatBranch(branch: string | null | undefined): string {
  if (!branch) return "";
  return `${GLYPHS.git.branch} ` + truncateMiddle(branch, BRANCH_MAX_W);
}

/**
 * Fit a session label into exactly `width` display cells for the SESSION column.
 * Convention is `<key>--<branch>` (e.g. `bp#712--dev-chore-...`). Renders the KEY
 * only — split on the FIRST `--`, drop the branch portion (the branch is shown in
 * the dim metrics cluster, sourced from git). A label with no `--` is rendered
 * whole. The key is middle-truncated if it overflows and always right-padded to
 * exactly `width`. Pure; render only — the underlying label string is unchanged.
 */
export function fitSessionLabel(label: string, width: number): string {
  const sep = label.indexOf("--");
  const key = sep === -1 ? label : label.slice(0, sep);
  return fit(truncateMiddle(key, width), width);
}

/**
 * The STATE-column text for a row's state. Pure. `unknown` is the first-frame
 * placeholder — only one frame seen, not enough to classify yet.
 */
export function stateText(s: Row["state"], timer: string | null, fresh = false): string {
  switch (s) {
    case "busy":
      return `${GLYPHS.state.busy} busy${timer ? " " + timer : ""}`;
    case "waiting":
      return `${GLYPHS.state.waiting} waiting`;
    case "unknown":
      return `${GLYPHS.state.unknown} …`;
    default:
      return `${fresh ? FRESH_GLYPH : IDLE_GLYPH} idle${timer ? " " + timer : ""}`;
  }
}

/**
 * A bold session-group header, e.g. "bp#710  <branch> <dirty>3  ·  3 panes · 1 busy". It
 * carries the worktree-level facts shared by every pane — git status and the pane
 * count/state tally — so the grouped child lines below can stay compact. Indented to
 * NAME_COL so its session name lines up with the flat rows' SESSION column (the STATE
 * column to its left is left blank — a group has no single state). Pure.
 */
export function formatHeader(
  h: { session: string; count: number; busy: number; waiting: number; git?: GitState | null; pr?: PrState | null },
  cols: number,
): string {
  const branch = formatBranch(h.git?.branch);
  const git = h.git ? formatGitState(h.git) : "";
  const pr = formatPrState(h.pr ?? null);
  const meta = [branch, git, pr].filter(Boolean).join("  ");
  const states = [h.busy ? `${h.busy} busy` : "", h.waiting ? `${h.waiting} waiting` : ""].filter(Boolean).join(", ");
  const tally = `${h.count} panes${states ? " · " + states : ""}`;
  const name = fitSessionLabel(h.session, SESS_W).trimEnd();
  const head = `${name}${meta ? "  " + meta : ""}  ·  ${tally}`;
  // Overpaint the PR fragment with its CI color, mirroring the flat-row path
  // (styleRow1's prPaint). truncate isn't ANSI-aware, so colorize AFTER it, and only
  // when the whole fragment survived (a narrow terminal can cut into it). \x1b[39m
  // resets the foreground only, so the surrounding bold lives on for the tally.
  let body = truncate(head, cols - NAME_COL);
  const ciClr = pr ? ciColor(h.pr!.ci) : "";
  if (ciClr && body.includes(pr)) body = body.replace(pr, ciClr + pr + "\x1b[39m");
  return `\x1b[1m${" ".repeat(NAME_COL)}${body}\x1b[0m`;
}

/**
 * The fixed-width left STATE column for a row: "<symbol> <label>" (one symbol per
 * state, all from GLYPHS.state) padded to STATE_W so the SESSION labels align in a
 * scannable vertical column. The timer is NOT folded in — it lives in the dim
 * metrics cluster — so this column's width stays stable across state changes. Color
 * is applied separately by styleRow1. Pure; render only.
 */
function stateCell(s: Row["state"], fresh = false): string {
  // fit pads to STATE_W display cells; the STATE glyphs are all single-cell (the
  // FRESH_GLYPH surrogate pair still measures 1 cell), so the column — and the
  // code-point offsets later layout math derives from it — stays stable across states.
  return fit(stateText(s, null, fresh), STATE_W);
}

/**
 * ANSI color for a row's STATE column: blue busy, bold-yellow waiting, green for a
 * witnessed-fresh idle, "" (default weight) otherwise. Pure.
 */
function stateColor(s: Row["state"], fresh = false): string {
  if (s === "busy") return BUSY_COLOR;
  if (s === "waiting") return "\x1b[1;33m";
  if (s === "idle" && fresh) return FRESH_COLOR;
  return "";
}

/**
 * Color line 1's leading STATE column (the first `stateW` display cells), optionally
 * paint a mid-line segment (the ctx slot) with a band color, dim the trailing
 * `metricsW`-cell metrics cluster (git), and optionally override the PR fragment at
 * the tail end with its own color — leaving the SESSION label at default weight.
 * The STATE column is fixed left — never truncated so it can't bleed; the metrics are
 * the last `metricsW` code points. The optional `ctx` param paints a mid-line segment
 * in a single code-point walk so escapes never corrupt the slice math. The three
 * ranges (STATE head, ctx slot, metrics tail) are caller-guaranteed disjoint, which
 * is what lets their open/close escape pairs nest safely in one pass; the optional
 * `pr` segment is a nested override at the tail end (its color clears the surrounding
 * dim and its trailing reset harmlessly also ends the dim, since it is the last tail
 * element). The optional `highlight` param paints a set of disjoint label code points
 * (filter matches) as coalesced runs. Pure.
 */
function styleRow1(
  line: string,
  stateClr: string,
  stateW: number,
  metricsW: number,
  ctx?: { start: number; width: number; ansi: string },
  pr?: { start: number; width: number; ansi: string },
  highlight?: { positions: number[]; ansi: string },
): string {
  const a = [...line];
  if (a.length === 0) return line;
  const n = a.length;
  const hasTail = metricsW > 0 && metricsW < n;
  const tailStart = hasTail ? n - metricsW : n;
  const headW = stateClr ? Math.min(stateW, tailStart) : 0; // STATE-colored prefix
  const paintCtx = !!(ctx && ctx.ansi && ctx.width > 0 && ctx.start >= 0 && ctx.start + ctx.width <= n);
  const paintPr = !!(pr && pr.ansi && pr.width > 0 && pr.start >= 0 && pr.start + pr.width <= n);
  // Matched-char highlight: a set of in-range code-point columns, coalesced into
  // runs as the walk crosses them. Disjoint from the STATE/ctx/PR ranges (those
  // sit in the gutter, the ctx slot, and the tail; the highlight is in the label).
  const hl = highlight && highlight.ansi ? new Set(highlight.positions.filter((p) => p >= 0 && p < n)) : null;
  let out = "";
  for (let i = 0; i < n; i++) {
    if (headW > 0 && i === 0) out += stateClr;
    if (paintCtx && i === ctx!.start) out += ctx!.ansi;
    if (hasTail && i === tailStart) out += "\x1b[2m";
    if (paintPr && i === pr!.start) out += pr!.ansi;
    if (hl && hl.has(i) && !hl.has(i - 1)) out += highlight!.ansi; // run open
    out += a[i];
    if (hl && hl.has(i) && !hl.has(i + 1)) out += "\x1b[0m"; // run close
    if (headW > 0 && i === headW - 1) out += "\x1b[0m";
    if (paintCtx && i === ctx!.start + ctx!.width - 1) out += "\x1b[0m";
    if (paintPr && i === pr!.start + pr!.width - 1) out += "\x1b[0m";
  }
  if (hasTail) out += "\x1b[0m";
  return out;
}

/**
 * Render one session into 2–3 physical lines (returned in order; `itemHeight` must
 * agree). A FLAT (single-pane) session is line 1 = a colored fixed-width STATE column
 * ("<symbol> <label>", e.g. "<glyph> busy") + selection marker + SESSION label (left) + a
 * right-aligned dimmed metrics cluster (branch glyph, then the git dirty count). The doing-lines
 * follow, dim and indented to the SESSION column:
 *   - busy WITH a prompt → TWO lines: line 2 = `<glyph> <user prompt>` (+ elapsed
 *     flush-right), line 3 = `<spinner> <live agent action>`. So a scan reads "what it
 *     was told to do" above "what it's doing right now".
 *   - otherwise → ONE line: the action (transcript `doing`, falling back to pane title)
 *     + " (you)", with elapsed flush-right and the busy spinner prefixed.
 * A GROUPED child mirrors this one nest-tab in, prefixed with a "[w<n>]" tag instead of
 * the SESSION label: one line normally, two lines (prompt then spinner+action) while
 * busy-with-a-prompt. The STATE column carries the state color (blue busy, bold-yellow
 * waiting, green fresh-idle) and doing-lines dim; selection adds a background stripe
 * (SELECT_BG) ACROSS those colors — a cursored row keeps its state color, gaining a
 * gray highlight rather than being recolored. Pure.
 */
export function formatRow(r: Row, selected: boolean, cols: number, grouped = false, spinner = "", compactSpinner = "", query = ""): string[] {
  const you = r.isSelf ? " (you)" : "";
  // Loading spinner — prefixed to the BUSY agent-action line so it reads as in-motion.
  const spin = r.state === "busy" && spinner ? spinner + " " : "";
  const spinW = [...spin].length;
  // While busy with a captured prompt, the prompt gets its own line above the live
  // action; otherwise the doing-line is just the action (the prompt is hidden).
  const showPrompt = r.state === "busy" && !!r.prompt;
  const promptText = `${PROMPT_GLYPH} ${r.prompt}`;
  const actionText = ((r.doing || r.title) || "—") + you;
  // Under a prompt the action line shows only the LIVE action. Until this turn
  // acts (foldTail clears `doing` on a new prompt) it reads "Thinking…" rather
  // than the stale prior action or the title — the agent has the prompt but
  // hasn't produced its first action yet.
  const liveAction = r.doing ? r.doing + you : "Thinking…";
  // Doing-lines stay dim; selection adds the background stripe (text stays dim on
  // it). fit(s, cols) pads the under-prompt action lines — the only doing-lines not
  // already full width — so the stripe fills the whole row.
  const dimOrSel = (s: string) =>
    selected ? highlightRow(`\x1b[2m${fit(s, cols)}\x1b[0m`) : `\x1b[2m${s}\x1b[0m`;

  // A grouped child nests one tab past the SESSION column under its session header,
  // tagged "[w<n>]"; git/branch live on the header, omitted here.
  if (grouped) {
    const lead = stateCell(r.state, r.fresh); // fixed-width STATE column at col 0
    const marker = selected ? `${GLYPHS.marker} ` : "  ";
    // 1-tab nest under the session-group header. For a cc-status-spawned auto-close
    // window the ghost rides IN this existing 2-cell tab (ghost + space) instead of
    // the two spaces — same width either way, so ephemeral and plain siblings keep
    // their ctx/doing columns aligned with no extra indent.
    const nest = r.ephemeral ? GLYPHS.ephemeral + " " : "  ";
    const win = `[w${r.windowIndex}]`; // bracketed window tag
    // reserved slot after the w<n> tag: 2-cell gap + 4-cell % + 2-cell gap, so the
    // % never butts against the inline doing/prompt text that follows on this line.
    const bgCell = formatBgCell(r.bgShellCount ?? 0, r.bgMonitorCount ?? 0); // self-colored
    const ctxCell = CTX_GAP + formatCtxSlot(r.ctxPct) + bgCell + CTX_GAP; // bg tokens hug the %
    const ctxCellW = [...ctxCell.replace(/\x1b\[[0-9;]*m/g, "")].length;
    const compactCell = formatCompactCell(r.compact, r.armed ?? false, compactSpinner, r.ctxBand);
    const compactW = [...compactCell.replace(/\x1b\[[0-9;]*m/g, "")].length;
    const compactRawLen = [...compactCell].length; // raw code points (includes ANSI escape chars)
    const elapsedCell = r.timer ? "  " + r.timer : "";
    const elapsedW = [...elapsedCell].length;
    const leadW = STATE_W + [...marker].length + nest.length + [...win].length;
    const ctxStart = leadW + CTX_GAP.length; // slot starts after the 2-space gap
    const ctxAnsi = r.ctxPct == null ? "" : ctxColor(r.ctxBand);
    // Always style the lead with its state/ctx colors; selection adds the
    // background stripe on top so those foreground colors survive under the cursor.
    const styleLead = (s: string) => {
      const styled = styleRow1(s, stateColor(r.state, r.fresh), STATE_W, elapsedW + compactRawLen, {
        start: ctxStart,
        width: CTX_SLOT_W, // bg tokens self-color now, so the band paints only the % slot
        ansi: ctxAnsi,
      });
      return selected ? highlightRow(styled) : styled;
    };
    if (showPrompt) {
      const budget = Math.max(1, cols - leadW - ctxCellW - elapsedW - compactW);
      const lineA = truncate(lead + marker + nest + win + ctxCell + fit(promptText, budget) + elapsedCell + compactCell, cols);
      // lineB aligns the live action under the prompt text: the prompt sits after
      // the ctx slot on lineA, so indent by leadW + ctxCellW (then the 2-cell
      // spinner gutter). (spin || "  ") keeps the gutter even on an empty-spinner frame.
      const lineB = truncate(" ".repeat(leadW + ctxCellW) + (spin || "  ") + liveAction, cols);
      return [styleLead(lineA), dimOrSel(lineB)];
    }
    const budget = Math.max(1, cols - leadW - ctxCellW - spinW - elapsedW - compactW);
    const plain = truncate(lead + marker + nest + win + ctxCell + spin + fit(actionText, budget) + elapsedCell + compactCell, cols);
    return [styleLead(plain)];
  }

  const lead = stateCell(r.state, r.fresh); // fixed-width STATE column at col 0
  const marker = selected ? `${GLYPHS.marker} ` : "  ";
  const markerW = [...marker].length;
  const branch = formatBranch(r.git?.branch);
  const git = r.git ? formatGitState(r.git) : "";
  // Variant C: elapsed moves OFF line 1 (only branch + git stay) and pairs with the
  // first doing-line so "doing X · for 1m12s" reads together.
  const metrics = [branch, git].filter(Boolean).join("  ");
  const metricsCell = metrics ? "  " + metrics : ""; // 2-space min gap from the label
  const prText = formatPrState(r.pr ?? null);
  const prCell = prText ? (metricsCell ? " " + prText : "  " + prText) : "";
  const prW = [...prCell].length;
  const tailCell = metricsCell + prCell; // the whole dim tail (git cluster + PR fragment)
  const metricsW = [...tailCell].length;
  // Context-usage slot hugs the session name on the LEFT: "<name>  <pct>", always
  // reserved (blank when unknown). The name is its natural width (not padded to fill
  // the row), so the % sits right beside it; trailing space then flush-rights the
  // metrics cluster. CTX_GAP separates name↔slot; CTX_SLOT_W is the 4-cell %.
  // The compact cell is now flush-right (after the git/PR tail), not inline.
  const compactCell = formatCompactCell(r.compact, r.armed ?? false, compactSpinner, r.ctxBand);
  const compactW = [...compactCell.replace(/\x1b\[[0-9;]*m/g, "")].length;
  const compactRawLen = [...compactCell].length; // raw code points (includes ANSI escape chars)
  const ctxW = CTX_GAP.length + CTX_SLOT_W; // compact moved to the right cluster
  const rightW = metricsW + compactW; // display-cell budget for name (ANSI-stripped widths)
  const bgCell = formatBgCell(r.bgShellCount ?? 0, r.bgMonitorCount ?? 0); // self-colored
  const bgW = dwidth(bgCell); // visible width (ignores the token color escapes)
  const nameBudget = Math.max(1, cols - STATE_W - markerW - ctxW - rightW - bgW);
  // A ghost prefixes the label for a cc-status-spawned auto-close session.
  const labelText = r.ephemeral ? `${GLYPHS.ephemeral} ${r.label}` : r.label;
  const name = fitSessionLabel(labelText, nameBudget).trimEnd(); // natural width (truncated only if huge)
  const left = lead + marker + name + CTX_GAP + formatCtxSlot(r.ctxPct) + bgCell; // bg tokens hug the %
  const l1plain = truncate(fit(left, Math.max(0, cols - rightW)) + tailCell + compactCell, cols);
  const ctxStart = STATE_W + markerW + [...name].length + CTX_GAP.length; // start of the 4-cell slot
  const ctxAnsi = r.ctxPct == null ? "" : ctxColor(r.ctxBand);
  // PR fragment sits before the compact cell in the right cluster; overpaint it with
  // its CI color. Check that the PR cell (plain text) is present before the compact
  // cell — use endsWith on the prCell + compactCell suffix so a truncated row is
  // skipped. compactCellLen is the raw code-point count (including any ANSI escapes)
  // needed to offset back from nLine to the PR start.
  const nLine = [...l1plain].length;
  const ciClr = r.pr ? ciColor(r.pr.ci) : "";
  const prPaint = prW > 0 && ciClr && l1plain.endsWith(prCell + compactCell) ? { start: nLine - compactRawLen - prW, width: prW, ansi: "\x1b[0m" + ciClr } : undefined;
  // Filter-match highlight: paint the matched subsequence of the DISPLAYED label
  // (post-truncation) in Peach. Recomputed against `name` itself, not the field
  // that won the filter score, so it only ever colors chars actually on screen.
  // Positions are offset into the label region (start STATE_W + markerW code points).
  // stateCell() emits only single-cell ASCII, so STATE_W cells == STATE_W code points
  // here; the region is disjoint from styleRow1's gutter / ctx-slot / tail / PR ranges.
  const hlPositions = query ? matchPositions(query, name) : null;
  const highlight = hlPositions && hlPositions.length
    ? { positions: hlPositions.map((p) => STATE_W + markerW + p), ansi: HIGHLIGHT_FG }
    : undefined;
  // Always style line 1 with its state/ctx colors; selection adds the background
  // stripe on top so those foreground colors survive under the cursor. The whole
  // right cluster (git tail + compact cell) is dimmed as one unit; pass the raw
  // code-point length (metricsW + compactRawLen) so styleRow1's tail-start index
  // lands correctly in the code-point array (which includes ANSI escape chars).
  const l1styled = styleRow1(l1plain, stateColor(r.state, r.fresh), STATE_W, metricsW + compactRawLen, {
    start: ctxStart,
    width: CTX_SLOT_W, // bg tokens self-color now, so the band paints only the % slot
    ansi: ctxAnsi,
  }, prPaint, highlight);
  const l1 = selected ? highlightRow(l1styled) : l1styled;

  const elapsedCell = r.timer ? "  " + r.timer : "";
  const elapsedW = [...elapsedCell].length;

  if (showPrompt) {
    // Line 2: the prompt (glyph, no spinner) + elapsed flush-right.
    const promptBudget = Math.max(0, cols - NAME_COL - elapsedW);
    const promptPlain = truncate(" ".repeat(NAME_COL) + fit(promptText, promptBudget) + elapsedCell, cols);
    // Line 3: the spinner + live agent action (no elapsed — it pairs with the prompt).
    // (spin || "  ") keeps a 2-cell gutter so the action aligns under the prompt text.
    const actionPlain = truncate(" ".repeat(NAME_COL) + (spin || "  ") + liveAction, cols);
    return [l1, dimOrSel(promptPlain), dimOrSel(actionPlain)];
  }
  // Single doing-line: spinner + action, elapsed flush-right.
  const doingBudget = Math.max(0, cols - NAME_COL - spinW - elapsedW);
  const l2plain = truncate(" ".repeat(NAME_COL) + spin + fit(actionText, doingBudget) + elapsedCell, cols);
  return [l1, dimOrSel(l2plain)];
}

export type DisplayLine =
  | { kind: "header"; session: string; count: number; busy: number; waiting: number; git?: GitState | null; pr?: PrState | null }
  | { kind: "row"; row: Row; grouped: boolean };

/**
 * Interleave session-group headers into the (already session→window sorted) rows.
 * A session with one Claude stays a single flat row; a session with several gets
 * a header followed by its rows as grouped children. Pure — display only; the
 * selectable Row[] is unchanged, so headers never affect navigation.
 */
export function buildDisplay(rows: Row[]): DisplayLine[] {
  const out: DisplayLine[] = [];
  let i = 0;
  while (i < rows.length) {
    let j = i;
    while (j < rows.length && rows[j].session === rows[i].session) j++;
    const group = rows.slice(i, j);
    if (group.length === 1) {
      out.push({ kind: "row", row: group[0], grouped: false });
    } else {
      out.push({
        kind: "header",
        session: group[0].session,
        count: group.length,
        busy: group.filter((r) => r.state === "busy").length,
        waiting: group.filter((r) => r.state === "waiting").length,
        git: group[0].git ?? null, // all panes share one worktree → one git status
        pr: group[0].pr ?? null, // ...and one PR/CI status
      });
      for (const r of group) out.push({ kind: "row", row: r, grouped: true });
    }
    i = j;
  }
  return out;
}

/**
 * Physical line height of a display item, matching `formatRow`'s line count: a header
 * is 1; a grouped child is 1 (2 while busy-with-a-prompt); a flat row is 2 (3 while
 * busy-with-a-prompt — the extra line is the live agent action below the prompt).
 */
const itemHeight = (d: DisplayLine): number => {
  if (d.kind === "header") return 1;
  const base = d.grouped ? 1 : 2;
  return base + (d.row.state === "busy" && d.row.prompt ? 1 : 0);
};

/** Count of whole items from `top` whose cumulative height fits in `H` (≥1 item). */
function fitCount(display: DisplayLine[], top: number, H: number): number {
  let used = 0, n = 0;
  for (let i = top; i < display.length; i++) {
    const h = itemHeight(display[i]);
    if (n > 0 && used + h > H) break; // always keep at least the first item
    used += h;
    n++;
  }
  return n;
}

/** Do items `top..target` (inclusive) fit in `H` physical lines? */
function rangeFits(display: DisplayLine[], top: number, target: number, H: number): boolean {
  let used = 0;
  for (let i = top; i <= target; i++) used += itemHeight(display[i]);
  return used <= H;
}

/** Smallest scrollTop such that the tail (that index..end) fills, not overflows, `H`. */
function maxScrollTop(display: DisplayLine[], H: number): number {
  let used = 0;
  for (let t = display.length - 1; t >= 0; t--) {
    used += itemHeight(display[t]);
    if (used > H) return t + 1;
  }
  return 0;
}

/**
 * Slice `display` to the items that fit in `bodyHeight` PHYSICAL lines, following
 * the cursor with a `margin`-item scrolloff. A row is a 2-line atomic item and is
 * never split across an edge; a header is 1 line. `scrollTop` (an item index) is
 * carried across frames. When the top visible item is a grouped child whose header
 * scrolled above the window, the nearest preceding header is prepended (1 line) and
 * trailing items are dropped to stay within `bodyHeight`. Pure.
 */
export function viewport(
  display: DisplayLine[],
  cursorIdx: number,
  bodyHeight: number,
  prevScrollTop: number,
  margin: number,
): { scrollTop: number; visible: DisplayLine[] } {
  const H = Math.max(1, bodyHeight);
  if (display.length === 0) return { scrollTop: 0, visible: [] };
  const cur = Math.max(0, Math.min(cursorIdx < 0 ? 0 : cursorIdx, display.length - 1));
  let scrollTop = Math.max(0, Math.min(prevScrollTop, display.length - 1));

  // Top scrolloff: keep `margin` items above the cursor.
  if (cur - margin < scrollTop) scrollTop = Math.max(0, cur - margin);

  // Bottom scrolloff: scroll down until the cursor (+ up to `margin` trailing
  // items) is fully visible, never scrolling the cursor itself off the top.
  const target = Math.min(display.length - 1, cur + margin);
  while (scrollTop < cur && !rangeFits(display, scrollTop, target, H)) scrollTop++;

  // Don't over-scroll past where the tail fills the window.
  scrollTop = Math.max(0, Math.min(scrollTop, maxScrollTop(display, H)));

  let visible = display.slice(scrollTop, scrollTop + fitCount(display, scrollTop, H));

  const top = display[scrollTop];
  if (top && top.kind === "row" && top.grouped) {
    let hi = scrollTop - 1;
    while (hi >= 0 && display[hi].kind !== "header") hi--;
    if (hi >= 0) {
      visible = [display[hi], ...visible];
      let used = visible.reduce((s, d) => s + itemHeight(d), 0);
      while (visible.length > 1 && used > H) used -= itemHeight(visible.pop()!);
    }
  }
  return { scrollTop, visible };
}

/** A compact "first–last/total" window-position read-out for the footer. Pure. */
export function scrollIndicator(first: number, last: number, total: number): string {
  return `${first}–${last}/${total}`;
}

/**
 * The frozen column-header line: dim "STATE" over the left STATE column and
 * "SESSION" over the name column, aligned to the exact columns the rows use
 * (STATE at col 0, SESSION at NAME_COL). Pure.
 */
export function headerLine(cols: number): string {
  const head = fit("STATE", STATE_W) + "  " + "SESSION";
  return `\x1b[2m${truncate(head, cols)}\x1b[0m`;
}

/**
 * Render a pre-sliced viewport `visible` (already trimmed to fit, with any sticky
 * header prepended by `viewport`) as one frame string. Synchronized-output (mode
 * 2026) brackets an atomic swap; cursor-home + per-line clear-to-EOL overwrite in
 * place (no full clear → no flicker); a trailing clear-to-end-of-screen drops
 * stale rows when the table shrinks. The final line carries NO trailing newline —
 * a newline in the bottom-right cell scrolls the terminal even when the frame
 * exactly fits. `footer` is the dynamic status/help/composer lines. `bodyHeight`
 * pads the body with blank lines so the footer pins to the bottom edge of the
 * popup; 0 (the default) means no padding — preserves the legacy frame exactly.
 * Pure: returns the string, writing is the caller's job.
 */
export function renderFrame(visible: DisplayLine[], cursorPane: string, cols: number, footer: string[], bodyHeight = 0, spinner = "", compactSpinner = "", query = ""): string {
  const lines: string[] = [headerLine(cols)];
  if (visible.length === 0) {
    lines.push(truncate("  no Claude sessions running", cols));
  } else {
    for (const d of visible) {
      if (d.kind === "header") {
        lines.push(formatHeader(d, cols));
      } else {
        // formatRow returns 2–3 lines (3 when busy-with-a-prompt); push them all.
        for (const l of formatRow(d.row, d.row.paneId === cursorPane, cols, d.grouped, spinner, compactSpinner, query)) lines.push(l);
      }
    }
  }
  // Pad the body (everything after the column-header line at index 0) up to
  // bodyHeight physical lines so the footer pins to the bottom edge. bodyHeight
  // 0 (the default) means no padding — preserves the legacy frame exactly.
  for (let body = lines.length - 1; body < bodyHeight; body++) lines.push("");
  lines.push("");
  for (const f of footer) lines.push(truncate(f, cols));

  let frame = "\x1b[?2026h\x1b[H";
  lines.forEach((l, i) => {
    frame += l + "\x1b[K";
    if (i < lines.length - 1) frame += "\r\n";
  });
  frame += "\x1b[J\x1b[?2026l";
  return frame;
}

/**
 * Sort rank for a pane state — higher is more urgent. Drives the always-on
 * state-priority session ordering: waiting (blocking prompt) > busy > idle >
 * unknown (first-frame placeholder). Leaves a gap at 2 for the freshly-idle
 * "just finished" slot — see paneRank. Pure.
 */
export function stateRank(s: Row["state"]): number {
  switch (s) {
    case "waiting":
      return 4;
    case "busy":
      return 3;
    case "idle":
      return 1;
    case "unknown":
      return 0;
  }
}

/**
 * Urgency rank for a single pane, accounting for the "just finished" flag: a
 * witnessed-fresh idle (green STATE column) outranks a stale idle but stays
 * below busy — a finished agent wants a glance, not a row above one still
 * working. Every other state ignores `fresh`. Pure.
 */
export function paneRank(state: Row["state"], fresh: boolean): number {
  if (state === "idle" && fresh) return 2; // between idle (1) and busy (3)
  return stateRank(state);
}

/**
 * Panes + captured screens → sorted Row[]. Identity is the pane id, so two
 * Claudes in the same session stay distinct. Sorted via sortRows so the
 * most-urgent session rises first. Here every row is still `fresh: false`
 * (freshness is computed later in refresh()), so the freshly-idle slot only
 * takes effect on refresh's re-sort. The cursor is pane-tracked, so it follows
 * its pane as the order shifts. A never-before-seen pane is the `unknown`
 * placeholder for one tick, not a guessed state. Pure. When a session holds
 * more than one pane, its label gets a ⟨w<n>⟩ suffix.
 */
export function buildRows(
  panes: Pane[],
  prevScreens: Map<string, string>,
  curScreens: Map<string, string>,
  selfPaneId: string,
): Row[] {
  const counts = new Map<string, number>();
  for (const p of panes) counts.set(p.session, (counts.get(p.session) ?? 0) + 1);
  const built = panes.map((p) => {
    const cur = curScreens.get(p.paneId) ?? "";
    const prev = prevScreens.get(p.paneId); // undefined on first observation
    const { state, timer } = reconcileState(p.hookState, prev, cur);
    const label = (counts.get(p.session) ?? 0) > 1 ? `${p.session} ⟨w${p.windowIndex}⟩` : p.session;
    return {
      session: p.session,
      paneId: p.paneId,
      windowIndex: p.windowIndex,
      state,
      timer,
      fresh: false,
      ver: p.cmd,
      title: p.title,
      doing: "", // filled in refresh() from parseTranscriptTail; buildRows stays pure
      prompt: "", // ditto — the gap prompt, filled in refresh()
      isSelf: p.paneId === selfPaneId,
      label,
      ephemeral: !!p.ephemeral,
      path: p.path,
      ctxPct: null, // filled in refresh() from parseTranscriptTail; buildRows stays pure
      ctxBand: "dim" as CtxBand, // annotate so the map() literal doesn't widen to string
    };
  });
  return sortRows(built);
}

/**
 * Order rows so the most-urgent session rises first: by each session's highest
 * pane rank (waiting > busy > fresh-idle > idle > unknown), then session name,
 * then window index. A session floats by its top pane (paneRank's MAX), so
 * same-session rows share a priority and stay contiguous — buildDisplay's
 * grouping is unaffected. Sorts in place and returns the array. `fresh` is set
 * after buildRows in refresh(), so refresh re-runs this once it is known. Pure.
 */
export function sortRows(rows: Row[]): Row[] {
  const sessionPriority = new Map<string, number>();
  for (const r of rows) {
    sessionPriority.set(r.session, Math.max(sessionPriority.get(r.session) ?? 0, paneRank(r.state, r.fresh)));
  }
  return rows.sort(
    (a, b) =>
      (sessionPriority.get(b.session) ?? 0) - (sessionPriority.get(a.session) ?? 0) ||
      a.session.localeCompare(b.session) ||
      a.windowIndex.localeCompare(b.windowIndex, undefined, { numeric: true }),
  );
}

/**
 * Update the cross-tick idle clock in place. For each idle pane with no recorded
 * start: a witnessed transition (prev was busy/waiting) starts at `now` and is recorded
 * in `idleWitnessed` (only these earn the green "just finished"); an
 * already-idle pane (never seen working) seeds from the pane's exact hook
 * timestamp (`hookAtOf`), else from `mtimeOf(cwd)` — but the mtime fallback fires
 * ONLY when the cwd holds exactly one live Claude (else newest-mtime can't
 * disambiguate, so we wait for a witnessed transition). Neither seed is witnessed.
 * Leaving idle clears the entry; vanished panes are forgotten. Pure given the
 * injected `mtimeOf`/`hookAtOf` resolvers — no disk here.
 */
export function trackIdle(
  rows: Row[],
  paneCwd: Map<string, string>,
  prevState: Map<string, Row["state"]>,
  idleSince: Map<string, number>,
  idleWitnessed: Set<string>,
  now: number,
  mtimeOf: (cwd: string) => number | null,
  hookAtOf: (paneId: string) => number | null,
): void {
  const cwdCount = new Map<string, number>();
  for (const cwd of paneCwd.values()) cwdCount.set(cwd, (cwdCount.get(cwd) ?? 0) + 1);

  const live = new Set<string>();
  for (const r of rows) {
    live.add(r.paneId);
    if (r.state === "idle") {
      if (!idleSince.has(r.paneId)) {
        const prev = prevState.get(r.paneId);
        const cwd = paneCwd.get(r.paneId) ?? "";
        if (prev === "busy" || prev === "waiting") {
          idleSince.set(r.paneId, now); // witnessed transition — exact
          idleWitnessed.add(r.paneId); // we saw it finish → earns the green "just finished"
        } else {
          // already idle (never seen working this run): prefer the exact hook
          // timestamp; else fall back to transcript mtime, but only on a unique
          // cwd (shared-cwd newest-mtime can't disambiguate). Neither is witnessed.
          const at = hookAtOf(r.paneId);
          if (at !== null) {
            idleSince.set(r.paneId, at);
          } else if ((cwdCount.get(cwd) ?? 0) === 1) {
            const m = mtimeOf(cwd);
            if (m !== null) idleSince.set(r.paneId, m);
          }
        }
      }
    } else {
      idleSince.delete(r.paneId);
      idleWitnessed.delete(r.paneId);
    }
    prevState.set(r.paneId, r.state);
  }
  for (const id of [...prevState.keys()]) if (!live.has(id)) prevState.delete(id);
  for (const id of [...idleSince.keys()]) if (!live.has(id)) idleSince.delete(id);
  for (const id of [...idleWitnessed]) if (!live.has(id)) idleWitnessed.delete(id);
}

/**
 * The idle elapsed string for a row given its start time, or null while it has
 * been idle less than the threshold (keeps the freshly-idle "just finished" case
 * clean) or when `since` is in the future (clock skew). Pure.
 */
export function idleTimerText(since: number, now: number): string | null {
  const ms = now - since;
  return ms >= IDLE_TIMER_THRESHOLD_MS ? formatElapsed(ms, IDLE_COARSE_AFTER_MS) : null;
}

/**
 * Is an idle row still "just finished" — a known start, idle less than
 * IDLE_FRESH_WINDOW_MS, and not in the future (clock skew)? Drives the green
 * STATE column. Independent of the number-hiding threshold. Pure.
 */
export function isFresh(since: number, now: number): boolean {
  const ms = now - since;
  return ms >= 0 && ms < IDLE_FRESH_WINDOW_MS;
}

/** True when position `i` in lowercased `t` starts a "word": index 0, after a
 * separator (#-/_ space or dot), or across a digit↔letter transition. */
function isBoundary(t: string, i: number): boolean {
  if (i === 0) return true;
  const prev = t[i - 1];
  const cur = t[i];
  if ("#-/_. ".includes(prev)) return true;
  const prevDigit = prev >= "0" && prev <= "9";
  const curDigit = cur >= "0" && cur <= "9";
  return prevDigit !== curDigit;
}

/**
 * Case-insensitive fuzzy (subsequence) match score. Returns null when `query` is
 * not a subsequence of `text`; otherwise a number where higher = a better match.
 * Greedy left-to-right; rewards contiguous runs, word-boundary hits, and earlier
 * positions. An empty query scores 0 (matches everything). Pure.
 */
export function fuzzyScore(query: string, text: string): number | null {
  if (query === "") return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let qi = 0;
  let score = 0;
  let prev = -2; // index in t of the previously matched char
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    let bonus = 1;
    if (ti === prev + 1) bonus += 3; // contiguous run
    if (isBoundary(t, ti)) bonus += 2; // start of a word
    bonus += Math.max(0, 3 - ti * 0.1); // earlier is slightly better
    score += bonus;
    prev = ti;
    qi++;
  }
  return qi === q.length ? score : null;
}

/**
 * Code-point indices of a greedy left-to-right subsequence match of `query` in
 * `text` (same greedy subsequence logic as `fuzzyScore`), case-insensitive. Returns `null` when
 * `query` is not a subsequence, `[]` for an empty query (nothing to highlight).
 * Indices count CODE POINTS, not UTF-16 units, so they line up with the
 * code-point column math the renderer uses. Pure.
 */
export function matchPositions(query: string, text: string): number[] | null {
  if (query === "") return [];
  const q = query.toLowerCase();
  const t = [...text.toLowerCase()]; // code-point array
  const pos: number[] = [];
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    pos.push(ti);
    qi++;
  }
  return qi === q.length ? pos : null;
}

/**
 * Filter + rank rows for the `/` search. An empty/whitespace query returns the
 * input unchanged (preserves grouping order). Otherwise each row is scored by the
 * BEST fuzzyScore across its label, session, branch, and path; non-matches drop;
 * survivors sort by score descending (stable — ties keep input order). Pure.
 */
export function filterRows(rows: Row[], query: string): Row[] {
  if (query.trim() === "") return rows;
  const scored: { row: Row; score: number }[] = [];
  for (const r of rows) {
    const fields = [r.label, r.session, r.git?.branch ?? "", r.path];
    let best: number | null = null;
    for (const f of fields) {
      const s = fuzzyScore(query, f);
      if (s !== null && (best === null || s > best)) best = s;
    }
    if (best !== null) scored.push({ row: r, score: best });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.row);
}

/** A keypress reduced to the only two fields the dispatcher cares about. */
export interface DecodedKey {
  name?: string;
  ctrl: boolean;
}

/**
 * Normalize a Node/Bun keypress for terminals using the Kitty keyboard protocol
 * or xterm `modifyOtherKeys`, where `Ctrl`+<letter> arrives as an unparsed CSI
 * sequence (readline reports `name:"undefined"`, `ctrl:false`, no `str`) instead
 * of a C0 control byte. Those are decoded back to `{name, ctrl}`; everything
 * readline already understood (legacy control bytes, normal keys) passes through.
 *
 *   Kitty:            CSI <codepoint> ; <mods> u      e.g. ESC[106;5u  (j, Ctrl)
 *   modifyOtherKeys:  CSI 27 ; <mods> ; <codepoint> ~ e.g. ESC[27;5;106~
 *
 * `mods` is `1 + bitmask` (shift 1, alt 2, ctrl 4), so Ctrl is `(mods-1) & 4`. Pure.
 */
export function decodeKey(key: { name?: string; ctrl?: boolean; sequence?: string }): DecodedKey {
  if (key.name && key.name !== "undefined") return { name: key.name, ctrl: !!key.ctrl };
  const seq = key.sequence ?? "";
  let m = /^\x1b\[(\d+);(\d+)u$/.exec(seq);
  if (!m) {
    const mok = /^\x1b\[27;(\d+);(\d+)~$/.exec(seq);
    if (mok) m = [seq, mok[2], mok[1]] as unknown as RegExpExecArray; // → [_, codepoint, mods]
  }
  if (!m) return { name: key.name, ctrl: !!key.ctrl };
  const ctrl = ((Number(m[2]) - 1) & 4) !== 0;
  return { name: String.fromCodePoint(Number(m[1])).toLowerCase(), ctrl };
}

// ───────────────────────── interactive loop (untested) ─────────────────────────

type Mode = "list" | "compose" | "confirm" | "filter";

const state = {
  rows: [] as Row[],
  cursorPane: "",
  mode: "list" as Mode,
  targetPane: "", // pane pinned when compose starts (so a refresh can't retarget it)
  buffer: "", // compose-mode message text
  flash: "", // transient footer message, cleared on the next refresh tick
  query: "", // filter-mode search text; "" when not filtering
  selfPane: "",
  prevScreens: new Map<string, string>(),
  prevState: new Map<string, Row["state"]>(),
  idleSince: new Map<string, number>(),
  idleWitnessed: new Set<string>(),
  intervalMs: 1000,
  scrollTop: 0, // viewport: index of the first visible display line, persisted across frames
  spin: 0, // spinner animation frame counter, advanced by the spin timer while any row is busy
  gitCache: new Map<string, GitState | null>(), // GitState is imported in Task 5
  gitSweepAt: 0, // epoch ms of the last git sweep
  gitSweeping: false, // a sweep is in flight (prevents overlap)
  prCache: new Map<string, PrState | null>(), // worktree path → open-PR CI status (or null)
  prSweepAt: 0, // epoch ms of the last PR sweep
  prSweeping: false, // a PR sweep is in flight (prevents overlap)
  bgCache: new Map<string, BgCounts>(), // pane id → live background-task counts
  bgSweepAt: 0, // epoch ms of the last background-task liveness sweep
  bgSweeping: false, // a bg sweep is in flight (prevents overlap)
  confirmKind: "send" as "send" | "quit", // what the confirm prompt is asking about
};

const compactDriver = new CompactDriver({
  paste: (paneId, command) => ccPaste(paneId, command, true),
  mtimeOf: async (path) => {
    try {
      return (await stat(path)).mtimeMs;
    } catch {
      return null;
    }
  },
});

const OUT = process.stdout;
const IN = process.stdin;
let timer: ReturnType<typeof setInterval> | null = null;
let spinTimer: ReturnType<typeof setInterval> | null = null;
let restored = false;
// Set by --popup when launched from the `prefix + u` tmux binding, where we run
// as a nested client inside a display-popup. Changes how Enter (jump) behaves: it
// must switch the *parent* client and detach ourselves, not switch the popup.
let POPUP_MODE = false;

const HELP = `cc-status — live monitor + control center for Claude tmux sessions.

  cc-status                 open the live monitor (refreshes every 1s)
  cc-status --interval <s>  refresh every <s> seconds instead
  cc-status --popup         running inside the 'prefix + u' tmux popup; makes
                            Enter jump the parent terminal and close the popup

In the monitor:
  ↑/↓ or k/j   move the selection
  /            fuzzy-filter the list (Ctrl-J/K move · ↵ jump · Ctrl-/ or Esc clear)
  Enter        switch the tmux client to the selected pane
  m            compose a message to it (Enter = newline, Ctrl-D = send, Esc = cancel)
  n            spawn a new named Claude session in the selected pane's worktree
  c            compact the selected pane (handoff → clear → resume; any context level)
  x            abort an in-flight compact on the selected pane
  q / Ctrl-C   quit

Detection matches cc-msg: a pane is "Claude" when pane_current_command looks like
a version (e.g. 2.1.170). States: "${GLYPHS.state.busy} busy <elapsed>", "${GLYPHS.state.waiting} waiting"
(blocked on a prompt — needs you), "${GLYPHS.state.idle} idle <elapsed>" (green
"${GLYPHS.state.fresh} idle" while just-finished), and "${GLYPHS.state.unknown} …" (just appeared,
still classifying).`;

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
  if (spinTimer) clearInterval(spinTimer);
  cleanup();
  process.exit(code);
}

function footer(): string[] {
  if (state.mode === "compose") {
    const t = state.rows.find((r) => r.paneId === state.targetPane);
    return [
      `msg → ${t?.label ?? state.targetPane}  (Ctrl-D send · Esc cancel)`,
      ...state.buffer.split("\n").map((l) => "> " + l),
    ];
  }
  if (state.mode === "filter") {
    const n = visibleRows().length;
    return [`/ ${state.query}  ${n} match${n === 1 ? "" : "es"}`];
  }
  if (state.mode === "confirm") {
    if (state.confirmKind === "quit") {
      return [`compact sequence active on ${compactDriver.active()} pane(s) — quit anyway? (y / n)`];
    }
    const t = state.rows.find((r) => r.paneId === state.targetPane);
    const why = t?.state === "waiting" ? "waiting on a prompt" : "busy";
    return [`${t?.label ?? state.targetPane} is ${why} — send anyway? (y / n)`];
  }
  const busy = state.rows.filter((r) => r.state === "busy").length;
  const waiting = state.rows.filter((r) => r.state === "waiting").length;
  const help = `${state.rows.length} sessions · ${busy} ${GLYPHS.state.busy} busy · ${waiting} ${GLYPHS.state.waiting} waiting · / filter · ↑↓ move · ↵ go · m msg · n spawn · c compact · x abort · q quit`;
  return [state.flash || help];
}

function render(): void {
  const cols = OUT.columns ?? 80;
  const termRows = OUT.rows ?? 24;
  const f = footer();
  const bodyHeight = Math.max(1, termRows - 2 - f.length); // column header + blank + footer
  const vis = visibleRows();
  // Filter mode shows a flat ranked list — re-ranking breaks buildDisplay's
  // consecutive-session grouping, so skip headers entirely while searching.
  const display =
    state.mode === "filter"
      ? vis.map((r) => ({ kind: "row" as const, row: r, grouped: false }))
      : buildDisplay(vis);
  const cursorIdx = display.findIndex((d) => d.kind === "row" && d.row.paneId === state.cursorPane);
  const { scrollTop, visible } = viewport(display, cursorIdx, bodyHeight, state.scrollTop, SCROLLOFF);
  state.scrollTop = scrollTop;
  const stickied = visible.length > 0 && visible[0] !== display[scrollTop];
  const shown = visible.length - (stickied ? 1 : 0);
  const last = scrollTop + shown;
  if ((state.mode === "list" || state.mode === "filter") && f.length && (scrollTop > 0 || last < display.length)) {
    f[0] += ` · ${scrollIndicator(scrollTop + 1, last, display.length)} ${GLYPHS.scrollUp}${GLYPHS.scrollDown}`;
  }
  const spinner = SPIN_FRAMES[state.spin % SPIN_FRAMES.length];
  const compactSpinner = COMPACT_SPIN_FRAMES[state.spin % COMPACT_SPIN_FRAMES.length];
  OUT.write(renderFrame(visible, state.cursorPane, cols, f, bodyHeight, spinner, compactSpinner, state.query));
}

/**
 * Refresh the git cache for the given worktree paths, at most once per
 * GIT_REFRESH_MS and never overlapping. Runs off the render path; repaints when
 * done so freshly-read git state appears. Prunes cache entries for vanished paths.
 */
async function sweepGit(now: number, paths: string[]): Promise<void> {
  if (state.gitSweeping || now - state.gitSweepAt < GIT_REFRESH_MS) return;
  state.gitSweeping = true;
  state.gitSweepAt = now;
  try {
    await Promise.all(paths.map(async (p) => state.gitCache.set(p, await gitState(p))));
    const live = new Set(paths);
    for (const k of [...state.gitCache.keys()]) if (!live.has(k)) state.gitCache.delete(k);
  } finally {
    state.gitSweeping = false;
  }
  render();
}

/**
 * Refresh the PR/CI cache for the given worktree paths, at most once per
 * PR_REFRESH_MS and never overlapping. Reads the git cache (populated by sweepGit)
 * for each path's branch/upstream/origin; only spends a `gh` call when the worktree
 * has a pushed branch on a github.com origin — otherwise the entry is null (blank)
 * with no network call. Runs off the render path; repaints when done. Prunes
 * entries for vanished paths.
 */
async function sweepPr(now: number, paths: string[]): Promise<void> {
  if (state.prSweeping || now - state.prSweepAt < PR_REFRESH_MS) return;
  // Defer until the git cache is warm: sweepPr reads gitCache for each worktree's
  // branch/upstream/origin, but sweepGit (kicked the same tick) only fills it after
  // its awaits. Bailing WITHOUT stamping prSweepAt means the next tick retries once
  // git data lands, instead of blanking every PR for a full PR_REFRESH_MS.
  if (state.gitCache.size === 0) return;
  state.prSweeping = true;
  state.prSweepAt = now;
  try {
    await Promise.all(
      paths.map(async (p) => {
        const g = state.gitCache.get(p);
        const slug = g ? repoSlug(g.originUrl) : null;
        if (!g || !g.hasUpstream || !g.branch || !slug) {
          state.prCache.set(p, null); // can't have a resolvable PR → blank, no gh call
          return;
        }
        state.prCache.set(p, await prState(g.branch, slug));
      }),
    );
    const live = new Set(paths);
    for (const k of [...state.prCache.keys()]) if (!live.has(k)) state.prCache.delete(k);
  } finally {
    state.prSweeping = false;
  }
  render();
}

/** One pane's background-task liveness inputs for a sweepBg pass. */
interface BgSweepItem {
  paneId: string;
  tasksDir: string;
  shellIds: string[];
  monitorIds: string[];
}

/**
 * Refresh the background-task liveness cache for the given panes, at most once per
 * BG_REFRESH_MS and never overlapping. Each item's lsof (over its candidate output
 * files) runs here — OFF the per-row refresh await — so a slow lsof can't widen the
 * gap during which the spin timer would repaint half-built rows. Writes state.bgCache
 * (read synchronously by refresh); repaints when done; prunes panes no longer present.
 */
async function sweepBg(now: number, items: BgSweepItem[]): Promise<void> {
  if (state.bgSweeping || now - state.bgSweepAt < BG_REFRESH_MS) return;
  state.bgSweeping = true;
  state.bgSweepAt = now;
  try {
    await Promise.all(
      items.map(async (it) => {
        state.bgCache.set(it.paneId, await liveBgCounts(it.tasksDir, it.shellIds, it.monitorIds));
      }),
    );
    const live = new Set(items.map((it) => it.paneId));
    for (const k of [...state.bgCache.keys()]) if (!live.has(k)) state.bgCache.delete(k);
  } finally {
    state.bgSweeping = false;
  }
  render();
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
  // Build into a LOCAL array, fully populate it, and only swap it into
  // state.rows at the very end. The spin timer repaints between refreshes
  // (and only while a row is busy), so if it read state.rows mid-population it
  // would paint half-filled rows — blank ctx/doing and missing bg tokens — then
  // snap back, i.e. flicker. Keeping the prior frame live until `next` is whole
  // means any repaint during the async gap shows the last good frame.
  const next = buildRows(panes, state.prevScreens, cur, state.selfPane);
  state.prevScreens = cur;

  const paneCwd = new Map(panes.map((p) => [p.paneId, p.path]));
  const cwdCount = new Map<string, number>();
  for (const cwd of paneCwd.values()) cwdCount.set(cwd, (cwdCount.get(cwd) ?? 0) + 1);

  // Doing-line: prefer the hook-stamped exact transcript; else the newest .jsonl
  // in the cwd, but ONLY when the cwd holds exactly one Claude (newest-mtime can't
  // disambiguate a shared cwd — degrade to pane_title there).
  const paneTranscript = new Map(panes.map((p) => [p.paneId, p.transcript]));
  // Background-task liveness inputs collected here, then handed to the throttled
  // sweepBg AFTER this loop — the slow lsof never sits on the per-row await path.
  const bgItems: BgSweepItem[] = [];
  await Promise.all(
    next.map(async (r) => {
      let tpath = paneTranscript.get(r.paneId);
      if (!tpath) {
        const cwd = paneCwd.get(r.paneId) ?? "";
        if ((cwdCount.get(cwd) ?? 0) === 1) {
          const dir = transcriptDir(cwd);
          const newest = await newestJsonl(dir);
          tpath = newest ? join(dir, newest.name) : undefined;
        }
      }
      const info = tpath ? await parseTranscriptTail(tpath) : null;
      r.doing = info ? info.doing : "";
      r.prompt = info ? info.prompt : "";
      r.ctxPct = info ? ctxPct(info.ctxTokens, info.model) : null;
      r.ctxBand = r.ctxPct == null ? "dim" : ctxBand(r.ctxPct);
      // Live (running-now) background-task counts: read from the cache the
      // throttled sweepBg fills (an lsof over candidate output files — a done
      // task's file is closed, so it stops counting). Reading the cache here keeps
      // lsof off this await path; the candidate ids/dir are queued for the sweep.
      const bg = state.bgCache.get(r.paneId) ?? { shells: 0, monitors: 0 };
      r.bgShellCount = bg.shells;
      r.bgMonitorCount = bg.monitors;
      const bgDir = info && tpath && (info.bgShellIds.length || info.bgMonitorIds.length)
        ? bgTasksDir(tpath, process.getuid?.() ?? 0)
        : null;
      if (info && bgDir) {
        bgItems.push({ paneId: r.paneId, tasksDir: bgDir, shellIds: info.bgShellIds, monitorIds: info.bgMonitorIds });
      }
      r.armed = armCompact(r.ctxPct);
    }),
  );

  // Idle clock: seed already-idle/unique-cwd panes from their transcript mtime,
  // then format each idle row's elapsed once it passes the threshold.
  const now = Date.now();
  const hookAt = new Map(panes.map((p) => [p.paneId, p.hookAt ?? null]));
  // Pre-resolve mtimes only for panes trackIdle might seed from disk:
  // already-idle (prev not busy/waiting), unseeded, WITHOUT a hook timestamp, on a unique cwd.
  const mtimeCache = new Map<string, number | null>();
  await Promise.all(
    next
      .filter((r) => {
        if (r.state !== "idle" || state.idleSince.has(r.paneId)) return false;
        const prev = state.prevState.get(r.paneId);
        if (prev === "busy" || prev === "waiting") return false;
        if ((hookAt.get(r.paneId) ?? null) !== null) return false; // hook timestamp wins, no disk read
        return (cwdCount.get(paneCwd.get(r.paneId) ?? "") ?? 0) === 1;
      })
      .map(async (r) => {
        const cwd = paneCwd.get(r.paneId) ?? "";
        if (!mtimeCache.has(cwd)) mtimeCache.set(cwd, await newestTranscriptMtime(cwd));
      }),
  );
  trackIdle(
    next,
    paneCwd,
    state.prevState,
    state.idleSince,
    state.idleWitnessed,
    now,
    (cwd) => mtimeCache.get(cwd) ?? null,
    (paneId) => hookAt.get(paneId) ?? null,
  );
  for (const r of next) {
    if (r.state === "idle") {
      const since = state.idleSince.get(r.paneId);
      if (since !== undefined) {
        r.timer = idleTimerText(since, now);
        r.fresh = isFresh(since, now) && state.idleWitnessed.has(r.paneId); // green only for witnessed finishes
      }
    }
  }
  sortRows(next); // re-sort now that `fresh` is known — "just finished" lifts above stale idle

  for (const r of next) r.git = state.gitCache.get(paneCwd.get(r.paneId) ?? "") ?? null;
  void sweepGit(now, [...new Set(panes.map((p) => p.path))]);
  for (const r of next) r.pr = state.prCache.get(paneCwd.get(r.paneId) ?? "") ?? null;
  void sweepPr(now, [...new Set(panes.map((p) => p.path))]);
  void sweepBg(now, bgItems);

  await compactDriver.tick(next, now);
  for (const r of next) r.compact = compactDriver.renderStep(r.paneId);

  // Whole now: publish the populated frame in one swap, then repaint.
  state.rows = next;
  if (state.mode === "list" || state.mode === "filter") reparkCursor();
  render();
}

/** Rows currently shown: filtered + ranked in filter mode, else all of them. */
function visibleRows(): Row[] {
  return state.mode === "filter" ? filterRows(state.rows, state.query) : state.rows;
}

/** Keep the cursor on a visible row; park it on the top match when it falls out. */
function reparkCursor(): void {
  const vis = visibleRows();
  if (!vis.some((r) => r.paneId === state.cursorPane)) state.cursorPane = vis[0]?.paneId ?? "";
}

/** The pane the cursor should land on after a filter-query edit. A non-empty
 * query snaps to the top-ranked match (the ranking just re-sorted, so the best
 * match is the natural landing spot). An empty or whitespace-only query keeps the
 * current pane if it is still visible, else parks on the top row — the existing
 * repark semantics (filterRows treats a blank query as "match everything"). Pure. */
export function snapTarget(rows: Row[], query: string, currentPane: string): string {
  const vis = filterRows(rows, query);
  if (query.trim() !== "") return vis[0]?.paneId ?? "";
  if (vis.some((r) => r.paneId === currentPane)) return currentPane;
  return vis[0]?.paneId ?? "";
}

/** Apply snapTarget to live state after a query change (filter mode only, where
 * visibleRows() === filterRows(state.rows, state.query)). */
function snapCursorTop(): void {
  state.cursorPane = snapTarget(state.rows, state.query, state.cursorPane);
}

function moveCursor(delta: number): void {
  const vis = visibleRows();
  const i = vis.findIndex((r) => r.paneId === state.cursorPane);
  const ni = Math.max(0, Math.min(vis.length - 1, (i < 0 ? 0 : i) + delta));
  state.cursorPane = vis[ni]?.paneId ?? state.cursorPane;
}

/**
 * In --popup mode we run as a nested client inside a display-popup, so the
 * "current" client is the popup itself. Find the real terminal to switch: the
 * most-recently-active client NOT attached to our own (popup) session. Computed
 * at jump time, not launch time, because the popup session persists across
 * reattaches that may come from different terminals. Returns null if none found.
 * (With two real terminals attached, the most recently active one wins.)
 */
async function parentClient(): Promise<string | null> {
  const self = await selfSession();
  const { stdout, code } = await tmux([
    "list-clients",
    "-F",
    "#{client_name}\t#{session_name}\t#{client_activity}",
  ]);
  if (code !== 0) return null;
  let best: { name: string; activity: number } | null = null;
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const [name, session, activity] = line.split("\t");
    if (session === self) continue; // skip the popup client(s) on our own session
    const a = Number(activity) || 0;
    if (!best || a > best.activity) best = { name, activity: a };
  }
  return best?.name ?? null;
}

/**
 * Switch the controlling client to `session`'s current window. In --popup mode we
 * run as a nested client inside a display-popup, so move the PARENT client to the
 * session and detach ourselves (closing the popup, leaving the monitor alive for
 * `prefix + u`). Inline, just switch this client.
 */
async function switchToSession(session: string): Promise<void> {
  if (POPUP_MODE) {
    const parent = await parentClient();
    if (parent) {
      await tmux(["switch-client", "-c", parent, "-t", session]);
      await tmux(["detach-client"]);
      return;
    }
    // No parent client found (unexpected) — fall through to the default below.
  }
  await tmux(["switch-client", "-t", session]);
}

/**
 * Spawn a new named Claude in a new window in the selected row's session + cwd,
 * then jump to it. Opens a tmux popup (which BLOCKS this call until closed) to
 * capture the name, reads it back from a temp file, launches via an argv vector
 * (shell-safe name), and reuses switchToSession for the popup/inline jump.
 */
async function spawn(): Promise<void> {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (!row) {
    state.flash = "no session to spawn from";
    render();
    return;
  }
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't spawn";
    render();
    return;
  }
  const { session, path } = row; // pin target now; a refresh can't retarget it
  const tmp = join(tmpdir(), `cc-spawn-${process.pid}-${Date.now()}`);
  // display-popup -E blocks until the popup closes; it shows the target session +
  // fish-abbreviated cwd so the user can confirm where the new Claude will land.
  await tmux(spawnPopupArgs(tmp, session, fishPath(path, homedir())));
  let name = "";
  try {
    name = (await readFile(tmp, "utf8")).trim();
  } catch {
    name = ""; // dismissed without writing
  }
  await rm(tmp, { force: true }).catch(() => {});
  if (!name) {
    render(); // cancelled — repaint over the popup's residue
    return;
  }
  let paneId: string;
  try {
    const { stdout } = await tmux(spawnArgv(session, path, name));
    paneId = stdout.trim();
  } catch {
    state.flash = `couldn't spawn in ${session} — gone?`;
    render();
    return;
  }
  // Mark the new window as an ephemeral (auto-close) cc-status spawn: stamp a pane
  // option the monitor reads back (ghost in the TUI), and pin a ghost-prefixed
  // window name in the tmux status bar — automatic-rename off so the running
  // command can't clobber it (same trick as pinWindowName).
  await tmux(["set-option", "-p", "-t", paneId, "@cc_ephemeral", "1"]);
  await tmux(["set-window-option", "-t", paneId, "automatic-rename", "off"]);
  await tmux(["rename-window", "-t", paneId, `${GLYPHS.ephemeral} ${name}`]);
  await switchToSession(session);
}

/**
 * Offer the compact reset for the cursor row. Works at any context level (the arm
 * glyph is only an informational pressure hint, not a gate). Opens a confirm popup
 * (BLOCKS until closed), and on "y" hands the pane to compactDriver, which drives
 * the rest hands-off.
 */
async function compactKey(): Promise<void> {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (!row) {
    state.flash = "no session selected";
    render();
    return;
  }
  const inFlight = compactDriver.renderStep(row.paneId);
  if (inFlight) {
    state.flash = `compact already ${inFlight} — x to abort first`;
    render();
    return;
  }
  if (row.paneId === state.selfPane) {
    state.flash = "refusing to compact your own pane";
    render();
    return;
  }
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't compact";
    render();
    return;
  }
  const { paneId, session, path } = row; // pin now; a refresh can't retarget
  const ctx = row.ctxPct == null ? "unknown" : `${row.ctxPct}%`;
  const tmp = join(tmpdir(), `cc-compact-${process.pid}-${Date.now()}`);
  await tmux(compactPopupArgs(tmp, session, fishPath(path, homedir()), ctx));
  let ok = "";
  try {
    ok = (await readFile(tmp, "utf8")).trim();
  } catch {
    ok = "";
  }
  await rm(tmp, { force: true }).catch(() => {});
  if (ok !== "y") {
    render(); // cancelled — repaint over the popup residue
    return;
  }
  const hp = await handoffPath(path);
  compactDriver.begin(paneId, hp, Date.now());
  state.flash = `compacting ${row.label} — handoff → clear → resume`;
  render();
}

/** Abort an in-flight compact sequence on the cursor row. */
function abortCompact(): void {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (row && compactDriver.renderStep(row.paneId)) {
    compactDriver.abort(row.paneId);
    state.flash = `compact aborted on ${row.label}`;
  }
  render();
}

async function jump(): Promise<void> {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (!row) return;
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't switch";
    render();
    return;
  }
  await tmux(["select-window", "-t", row.paneId]);
  await tmux(["select-pane", "-t", row.paneId]);
  await switchToSession(row.session);
}

async function send(): Promise<void> {
  const dest = state.targetPane;
  state.mode = "list";
  if (!state.buffer.trim()) {
    // nothing typed — cancel quietly
  } else if (!dest || !state.rows.some((r) => r.paneId === dest)) {
    state.flash = `target ${dest || "?"} is gone — not sent`;
  } else if (dest === state.selfPane) {
    state.flash = "refusing to message your own pane";
  } else {
    await ccPaste(dest, state.buffer, true);
    const t = state.rows.find((r) => r.paneId === dest);
    state.flash = `delivered to ${t?.label ?? dest}`;
  }
  state.buffer = "";
  render();
}

function attemptSend(): void {
  const row = state.rows.find((r) => r.paneId === state.targetPane);
  if (row && row.state !== "idle") {
    // busy, waiting, or still-classifying → confirm before injecting text
    state.confirmKind = "send";
    state.mode = "confirm";
    render();
    return;
  }
  void send();
}

function onKey(
  str: string | undefined,
  key: { name?: string; ctrl?: boolean; meta?: boolean; sequence?: string },
): void {
  // Decode Kitty/modifyOtherKeys Ctrl-combos that readline leaves unparsed, so
  // every mode sees a consistent {name, ctrl} regardless of the terminal protocol.
  const { name, ctrl } = decodeKey(key);
  const meta = key.meta;
  if (state.mode === "list") {
    if (ctrl && name === "c") return shutdown(0);
    if (str === "/" && !ctrl && !meta) {
      state.mode = "filter";
      state.query = "";
      render();
      return;
    }
    switch (name) {
      case "q":
        if (compactDriver.active() > 0) {
          state.confirmKind = "quit";
          state.mode = "confirm";
          render();
          return;
        }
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
        return void jump();
      case "m":
        if (state.rows.length) {
          state.mode = "compose";
          state.targetPane = state.cursorPane;
          state.buffer = "";
          state.flash = "";
        }
        break;
      case "n":
        return void spawn();
      case "c":
        return void compactKey();
      case "x":
        return abortCompact();
      default:
        return;
    }
    render();
  } else if (state.mode === "compose") {
    if (name === "escape") {
      state.mode = "list";
      state.buffer = "";
    } else if (ctrl && name === "d") {
      return attemptSend();
    } else if (name === "return") {
      state.buffer += "\n";
    } else if (name === "backspace") {
      state.buffer = state.buffer.slice(0, -1);
    } else if (str && !ctrl && !meta) {
      state.buffer += str;
    } else {
      return;
    }
    render();
  } else if (state.mode === "confirm") {
    if (name === "y") {
      if (state.confirmKind === "quit") return shutdown(0);
      return void send();
    }
    if (name === "n" || name === "escape") {
      state.mode = state.confirmKind === "quit" ? "list" : "compose";
      render();
    }
  } else if (state.mode === "filter") {
    if (ctrl && name === "c") return shutdown(0);
    // Ctrl+/ reaches the app as the byte 0x1f (US); caught here before the
    // printable branch so it isn't typed into the query. Esc still works too.
    if (name === "escape" || key.sequence === "\x1f") {
      state.mode = "list";
      state.query = "";
    } else if (name === "return") {
      // Enter (\r) = jump to the selected match, then drop the transient filter.
      state.mode = "list";
      state.query = "";
      void jump();
      render();
      return;
    } else if ((ctrl && name === "j") || name === "enter" || name === "down") {
      // Ctrl-J: kitty/modifyOtherKeys decode to ctrl+j; legacy linefeed (\n) lands
      // as name "enter". Both are distinct from Enter's "return" (\r) jump above.
      moveCursor(1);
    } else if ((ctrl && name === "k") || name === "up") {
      moveCursor(-1);
    } else if (name === "backspace") {
      state.query = state.query.slice(0, -1);
      snapCursorTop();
    } else if (str && !ctrl && !meta) {
      state.query += str;
      snapCursorTop();
    } else {
      return;
    }
    render();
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
    } else if (a[i] === "--popup") {
      POPUP_MODE = true;
    } else {
      die(`unknown argument "${a[i]}" (try: cc-status help)`);
    }
  }
}

/**
 * In --popup mode the monitor owns its own tmux window (the persistent
 * _ccstatus session). Pin a stable name so the nested status bar reads
 * "cc-status" instead of automatic-rename's current-dir basename. Disabling
 * automatic-rename first stops the format from clobbering the name later.
 * Scoped to this window only; never touches the user's real windows. Runs once
 * at startup — the name then survives detach/reattach (prefix + u).
 */
async function pinWindowName(): Promise<void> {
  await tmux(["set-window-option", "automatic-rename", "off"]);
  await tmux(["rename-window", "cc-status"]);
}

async function main(): Promise<void> {
  parseArgs();
  if (POPUP_MODE) await pinWindowName();
  state.selfPane = await selfPane();
  setup();
  await refresh();
  timer = setInterval(() => void refresh().catch(() => {}), state.intervalMs);
  // Animate the busy spinner between refresh ticks: advance + repaint only while
  // something is busy, so an idle monitor stays quiet (no needless repaints).
  spinTimer = setInterval(() => {
    if (state.mode === "compose" || state.mode === "confirm") return; // don't repaint over a prompt
    if (!state.rows.some((r) => r.state === "busy") && compactDriver.active() === 0) return;
    state.spin++;
    render();
  }, SPIN_MS);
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
