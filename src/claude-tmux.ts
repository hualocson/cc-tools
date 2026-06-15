// claude-tmux.ts — shared primitives for cc-* tools that discover and message
// Claude Code instances running inside tmux sessions.
//
// Tools import these directly (Bun resolves the install symlink before resolving
// imports, so `../src/claude-tmux.ts` works even when run via ~/bin/cc-msg).
// Functions return data and throw CcError for user-facing failures; the calling
// tool catches CcError and prints "<prog>: <message>".

import { homedir } from "node:os";
import { join } from "node:path";
import { readdir, stat } from "node:fs/promises";

export interface Pane {
  session: string;
  paneId: string;
  cmd: string;
  title: string;
  path: string;
  windowIndex: string;
  hookState?: string; // @claude_state set by cc-hook; undefined when unset (no hooks / pre-install)
  hookAt?: number | null; // @claude_state_at as epoch MS; null when unset
}

/** A worktree's git working-tree status: branch, changed-file count, ahead/behind base. */
export interface GitState {
  branch: string | null; // `git branch --show-current`; null on detached HEAD
  dirty: number; // count of `git status --porcelain` entries (staged + unstaged + untracked)
  ahead: number; // commits on HEAD not in the base branch (main/master)
  behind: number; // commits on the base branch not in HEAD
}

/**
 * Compact "✎N ↑A ↓B" read-out, each field shown only when non-zero, "" when clean
 * and level with the base. The ✎ is U+270E, ↑ U+2191, ↓ U+2193. Pure.
 */
export function formatGitState(g: GitState): string {
  const parts: string[] = [];
  if (g.dirty > 0) parts.push(`✎${g.dirty}`);
  if (g.ahead > 0) parts.push(`↑${g.ahead}`);
  if (g.behind > 0) parts.push(`↓${g.behind}`);
  return parts.join(" ");
}

/**
 * Git working-tree status for a worktree `path`, or null when `path` is not a git
 * work tree / git is unavailable. `dirty` = porcelain entry count; ahead/behind are
 * measured against the base branch (`main`, else `master`) via
 * `rev-list --left-right --count <base>...HEAD` and are 0 when no base exists.
 */
export async function gitState(path: string): Promise<GitState | null> {
  const status = await run(["git", "-C", path, "status", "--porcelain"]);
  if (status === null) return null; // not a git work tree (or git missing)
  const dirty = status.split("\n").filter((l) => l.length > 0).length;

  const branchOut = await run(["git", "-C", path, "branch", "--show-current"]);
  const branch = branchOut && branchOut.trim() ? branchOut.trim() : null; // empty = detached HEAD

  let base: string | null = null;
  for (const b of ["main", "master"]) {
    if ((await run(["git", "-C", path, "rev-parse", "--verify", "--quiet", b])) !== null) {
      base = b;
      break;
    }
  }
  let ahead = 0;
  let behind = 0;
  if (base) {
    const counts = await run(["git", "-C", path, "rev-list", "--left-right", "--count", `${base}...HEAD`]);
    if (counts) {
      const [b, a] = counts.trim().split(/\s+/).map(Number);
      behind = Number.isFinite(b) ? b : 0;
      ahead = Number.isFinite(a) ? a : 0;
    }
  }
  return { branch, dirty, ahead, behind };
}

/** A user-facing error: tools print its message with their name and exit 1. */
export class CcError extends Error {}

/** Run a command, returning stdout on exit 0, else null (also null if it can't spawn). */
async function run(cmd: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out : null;
  } catch {
    return null;
  }
}

/** Run tmux with array args (no shell quoting pitfalls). Returns stdout + exit code. */
export async function tmux(
  args: string[],
  opts: { input?: string } = {},
): Promise<{ stdout: string; code: number }> {
  const proc = Bun.spawn(["tmux", ...args], {
    stdin: opts.input !== undefined ? new TextEncoder().encode(opts.input) : "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  return { stdout, code };
}

/** Throw unless tmux is installed and a server is running. Call once at startup. */
export async function requireTmux(): Promise<void> {
  if (!Bun.which("tmux")) throw new CcError("tmux is not installed");
  if ((await tmux(["has-session"])).code !== 0) throw new CcError("no tmux server running");
}

/**
 * True when a pane_current_command looks like a Claude Code version (e.g. 2.1.170).
 * Claude renames its process to the version string; shells report zsh/bash/etc.
 */
export function isClaudeCmd(cmd: string): boolean {
  return /^[0-9]+\.[0-9]+\.[0-9]+$/.test(cmd);
}

/** Every Claude pane on the local tmux server. The data spine for discovery. */
export async function claudePanes(): Promise<Pane[]> {
  const fmt = [
    "#{session_name}",
    "#{pane_id}",
    "#{pane_current_command}",
    "#{pane_title}",
    "#{pane_current_path}",
    "#{window_index}",
    "#{@claude_state}", // pane option set by cc-hook; empty when unset
    "#{@claude_state_at}", // unix seconds; empty when unset
  ].join("\t");
  const { stdout } = await tmux(["list-panes", "-a", "-F", fmt]);
  const panes: Pane[] = [];
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const [session, paneId, cmd, title, path, windowIndex, hookState, hookAt] = line.split("\t");
    if (!isClaudeCmd(cmd)) continue;
    const atSec = Number(hookAt);
    panes.push({
      session,
      paneId,
      cmd,
      title,
      path,
      windowIndex,
      hookState: hookState ? hookState : undefined,
      hookAt: hookAt && Number.isFinite(atSec) ? atSec * 1000 : null, // seconds → ms
    });
  }
  return panes;
}

/** The session this tool is being called from (so tools can avoid self-targeting). */
export async function selfSession(): Promise<string> {
  const { stdout, code } = await tmux(["display-message", "-p", "#{session_name}"]);
  return code === 0 ? stdout.trim() : "";
}

/** The pane id this tool is running in (so tools can avoid self-targeting). */
export async function selfPane(): Promise<string> {
  const { stdout, code } = await tmux(["display-message", "-p", "#{pane_id}"]);
  return code === 0 ? stdout.trim() : "";
}

/**
 * Resolve a user target to a single tmux send target (session name or %pane-id).
 * Match order: exact session name -> lookup-key prefix (bp#704) -> unique
 * substring -> worktree-path fallback, which maps an off-convention session (a
 * bare "710" living in ~/.worktrees/bp/710) back to its bp#710 lookup key.
 * Throws CcError on no-match or ambiguity.
 */
export async function resolveTarget(target: string): Promise<string> {
  const rows = await claudePanes();
  if (rows.length === 0) throw new CcError("no Claude Code sessions are running");

  // Raw pane id — the multi-window escape hatch.
  if (target.startsWith("%")) {
    if (rows.some((p) => p.paneId === target)) return target;
    throw new CcError(`no Claude pane with id ${target}`);
  }

  const sessions = [...new Set(rows.map((p) => p.session))];
  const tiers: Array<[string, string[]]> = [
    ["is ambiguous — matches", sessions.filter((s) => s === target)],
    ["is ambiguous — matches", sessions.filter((s) => s.startsWith(target))],
    ["is ambiguous — matches", sessions.filter((s) => s.includes(target))],
  ];
  for (const [label, cand] of tiers) {
    if (cand.length === 1) return cand[0];
    if (cand.length > 1) {
      throw new CcError(`"${target}" ${label}:\n${cand.map((s) => "  " + s).join("\n")}`);
    }
  }

  // Fallback: lookup-key "<alias>#<number>" whose live session is off-convention.
  const m = target.match(/^([a-z0-9-]+)#([0-9]+)$/);
  if (m) {
    const [, alias, num] = m;
    const byPath = [
      ...new Set(
        rows
          .filter((p) => p.path.endsWith(`/${alias}/${num}`) || p.path.includes(`/${alias}/${num}/`))
          .map((p) => p.session),
      ),
    ];
    if (byPath.length === 1) return byPath[0];
    if (byPath.length > 1) {
      throw new CcError(
        `"${target}" matches multiple sessions by worktree path:\n${byPath.map((s) => "  " + s).join("\n")}`,
      );
    }
  }
  throw new CcError(`no Claude session matches "${target}" (try: cc-msg ls)`);
}

/** The visible text of a target pane (single capture-pane -p, no diff sleep). */
export async function capturePane(target: string): Promise<string> {
  return (await tmux(["capture-pane", "-p", "-t", target])).stdout;
}

/**
 * Stamp a pane's Claude state for the live monitor. Writes two tmux PANE options
 * on <paneId>: @claude_state (busy|waiting|idle) and @claude_state_at (unix
 * seconds). Pane-scoped so two Claudes in one session stay distinct; the options
 * die with the pane, so there is no stale-file cleanup. Written by cc-hook from
 * Claude Code lifecycle hooks; read back by claudePanes.
 */
export async function setPaneState(paneId: string, state: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await tmux(["set-option", "-p", "-t", paneId, "@claude_state", state]);
  await tmux(["set-option", "-p", "-t", paneId, "@claude_state_at", String(now)]);
}

/**
 * Per-frame state classification for the live monitor. Precedence:
 *   1. "esc to interrupt" or an elapsed "(<n>s · " timer → busy (active
 *      generation never coexists with a menu).
 *   2. a blocking prompt (isWaitingPrompt) → waiting.
 *   3. the screen moved between frames (prev !== cur) → busy (diff backstop).
 *   4. otherwise → idle.
 * Successive frames are the movement diff, so this needs no sleep. `timer` is the
 * parsed elapsed string (e.g. "53s", "6m 41s") when present, else null.
 */
export function classifyState(prev: string, cur: string): { state: "busy" | "waiting" | "idle"; timer: string | null } {
  const m = cur.match(/\(((?:[0-9]+h )?(?:[0-9]+m )?[0-9]+s) · /);
  const timer = m ? m[1] : null;
  if (/esc to interrupt/.test(cur) || timer !== null) return { state: "busy", timer };
  if (isWaitingPrompt(cur)) return { state: "waiting", timer };
  if (prev !== cur) return { state: "busy", timer };
  return { state: "idle", timer };
}

/**
 * Reconcile a pane's hook state (the source of truth) with live scraping. Used by
 * the monitor when @claude_state is present; otherwise fall through to the pure
 * scrape path. The hook is base truth, corrected for its two staleness gaps:
 *   - a visible working line (timer / "esc to interrupt") → busy, even if the
 *     hook still says waiting (no hook re-arms busy after a permission approval);
 *   - hook says busy but the screen is settled (no timer, prev === cur) → idle
 *     (a missed Stop from a crash / ctrl-c / clear).
 * Otherwise the hook state is trusted (this is what fixes permission `waiting`).
 * With no hook state: first frame → unknown, else classifyState(prev, cur).
 * `prev` is the previous capture (undefined on first observation). Pure.
 */
export function reconcileState(
  hookState: string | undefined,
  prev: string | undefined,
  cur: string,
): { state: "busy" | "waiting" | "idle" | "unknown"; timer: string | null } {
  // Timer parse kept in sync with classifyState (shared-helper refactor deferred).
  const m = cur.match(/\(((?:[0-9]+h )?(?:[0-9]+m )?[0-9]+s) · /);
  const timer = m ? m[1] : null;
  const active = /esc to interrupt/.test(cur) || timer !== null;

  if (!hookState) {
    if (prev === undefined) return { state: "unknown", timer: null };
    return classifyState(prev, cur);
  }
  if (active) return { state: "busy", timer }; // visible work wins over a stale hook
  if (hookState === "busy") {
    if (prev !== undefined && prev === cur) return { state: "idle", timer: null }; // missed Stop
    return { state: "busy", timer };
  }
  if (hookState === "waiting") return { state: "waiting", timer };
  if (hookState === "idle") return { state: "idle", timer };
  // unrecognised hook value — fall back to scraping
  return prev === undefined ? { state: "unknown", timer: null } : classifyState(prev, cur);
}

/**
 * The Claude Code transcript directory for a working directory. Claude encodes
 * the cwd into the project-dir name by replacing every "/" AND "." with "-"
 * (e.g. /Users/son/.worktrees/bp/712 → -Users-son--worktrees-bp-712). Pure.
 */
export function transcriptDir(cwd: string): string {
  return join(homedir(), ".claude", "projects", cwd.replace(/[/.]/g, "-"));
}

/**
 * Newest *.jsonl mtime (epoch ms) in a directory, or null if the directory is
 * absent/empty or holds no transcripts. The live session's transcript is the one
 * currently being written, so it has the newest mtime. The only disk read this
 * feature introduces. Split from cwd encoding so the scan is unit-testable.
 */
export async function newestJsonlMtime(dir: string): Promise<number | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null; // dir absent (fresh session, never written)
  }
  let newest: number | null = null;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const { mtimeMs } = await stat(join(dir, name));
      if (newest === null || mtimeMs > newest) newest = mtimeMs;
    } catch {
      // file vanished between readdir and stat — skip it
    }
  }
  return newest;
}

/** Newest transcript mtime for a working directory; see newestJsonlMtime. */
export async function newestTranscriptMtime(cwd: string): Promise<number | null> {
  return newestJsonlMtime(transcriptDir(cwd));
}

/**
 * Human elapsed time from milliseconds: "14s", "6m 41s", "12m", "2h 3m". Seconds
 * are dropped once the duration reaches `coarseAfterMs` (at that scale they're
 * just churn); hours always drop seconds. The caller owns the coarse threshold.
 * Pure.
 */
export function formatElapsed(ms: number, coarseAfterMs: number): string {
  const clamped = Math.max(0, ms);
  const s = Math.floor(clamped / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (clamped < coarseAfterMs) return `${m}m ${s % 60}s`;
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * Is the captured screen a blocking prompt awaiting a user choice (a permission
 * request, plan approval, tool confirmation, or AskUserQuestion menu)? Layered:
 * the structural numbered-menu cursor ("❯ 1. Yes") is primary; a couple of known
 * phrases are a backstop for prompts that don't use the menu shape. Pure.
 * Note: capture-pane -p captures only the visible screen, not scrollback, so a
 * menu scrolled out of view won't match. A false positive only skips a send /
 * mislabels a row — the same safe direction as the existing "busy" bias.
 */
export function isWaitingPrompt(capture: string): boolean {
  return /❯\s+\d+\.\s/.test(capture) || /Do you want to proceed|Would you like to proceed/.test(capture);
}

/**
 * Is the Claude in <target> idle (at its prompt), not mid-response AND not blocked
 * on a prompt? Working-line signal (timer / "esc to interrupt") → not idle; a
 * blocking prompt (isWaitingPrompt) → not idle (a menu answer isn't a paste);
 * else a 0.6s screen diff. Biased toward "not idle" (a false "idle" injects).
 */
export async function paneIsIdle(target: string): Promise<boolean> {
  const capture = async () => (await tmux(["capture-pane", "-p", "-t", target])).stdout;
  const a = await capture();
  if (/esc to interrupt|\(([0-9]+h )?([0-9]+m )?[0-9]+s · /.test(a)) return false;
  if (isWaitingPrompt(a)) return false;
  await Bun.sleep(600);
  return a === (await capture());
}

/**
 * If <session> holds more than one Claude pane, return a user-facing error that
 * lists those panes and points at the precise %paneid escape hatch; else null.
 * Pure — the caller passes all Claude panes and throws CcError on a non-null result.
 */
export function ambiguousSessionError(session: string, panes: Pane[]): string | null {
  const inSession = panes.filter((p) => p.session === session);
  if (inSession.length <= 1) return null;
  const list = inSession
    .map((p) => `  ${p.paneId}  (window ${p.windowIndex}${p.title ? ", " + p.title : ""})`)
    .join("\n");
  return `"${session}" has ${inSession.length} Claude panes — target one precisely with its pane id:\n${list}`;
}

export interface PreviewOpts {
  session: string;
  windowIndex: string;
  paneId: string;
  label: string;
  state: string;
  pid: number;
}

/**
 * Build the `tmux display-popup` argv (for tmux(...)) that opens the EXACT
 * selected pane in the popup as a fully interactive, native pane. The inner shell
 * script creates a throwaway grouped session (shares windows, with an independent
 * active-window pointer so the real client's focus is undisturbed), pins it to the
 * pane's window, attaches it WRITABLE — so you drive Claude natively (scroll,
 * Ctrl+O transcript, type, send) — and kills it on detach. Detach (the tmux prefix
 * then `d`) closes the popup and returns to cc-status. Pure — unit-testable.
 */
export function previewPopupArgs(o: PreviewOpts): string[] {
  const tmp = `ccprev-${o.pid}-${o.paneId.replace("%", "")}`;
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`; // POSIX single-quote
  const inner = [
    `tmux new-session -d -s ${q(tmp)} -t ${q(o.session)}`,
    `tmux select-window -t ${q(`${tmp}:${o.windowIndex}`)}`,
    `tmux attach -t ${q(tmp)}`,
    `tmux kill-session -t ${q(tmp)} 2>/dev/null`,
  ].join("; ");
  return ["display-popup", "-w", "90%", "-h", "90%", "-T", `${o.label} · ${o.state}`, "-E", inner];
}

/** Open the interactive preview popup for a pane. Blocks until it closes. */
export async function livePreview(opts: PreviewOpts): Promise<void> {
  await tmux(previewPopupArgs(opts));
}

/**
 * Deliver <msg> to a resolved tmux <dest>. submit (default true) presses Enter;
 * false leaves the text in the input box unsent. Multi-line safe: load-buffer /
 * paste-buffer avoids the mangling send-keys <text> causes, and the capture-pane
 * settle loop lets the TUI flush the paste before Enter races ahead of it.
 */
export async function ccPaste(dest: string, msg: string, submit = true): Promise<void> {
  const buf = `cc-${process.pid}`;
  await tmux(["load-buffer", "-b", buf, "-"], { input: msg });
  await tmux(["paste-buffer", "-t", dest, "-b", buf, "-d"]);
  const firstLine = msg.split("\n")[0];
  for (let i = 0; i < 10; i++) {
    if ((await tmux(["capture-pane", "-p", "-t", dest, "-S", "-50"])).stdout.includes(firstLine)) break;
    await Bun.sleep(100);
  }
  if (submit) await tmux(["send-keys", "-t", dest, "Enter"]);
}
