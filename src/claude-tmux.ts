// claude-tmux.ts — shared primitives for cc-* tools that discover and message
// Claude Code instances running inside tmux sessions.
//
// Tools import these directly (Bun resolves the install symlink before resolving
// imports, so `../src/claude-tmux.ts` works even when run via ~/bin/cc-msg).
// Functions return data and throw CcError for user-facing failures; the calling
// tool catches CcError and prints "<prog>: <message>".

import { homedir } from "node:os";
import { basename, join } from "node:path";
import { readdir, stat } from "node:fs/promises";
import { GLYPHS } from "./glyphs.ts";

export interface Pane {
  session: string;
  paneId: string;
  cmd: string;
  title: string;
  path: string;
  windowIndex: string;
  hookState?: string; // @claude_state set by cc-hook; undefined when unset (no hooks / pre-install)
  hookAt?: number | null; // @claude_state_at as epoch MS; null when unset
  transcript?: string; // @claude_transcript set by cc-hook; undefined when unset
  ephemeral?: boolean; // @cc_ephemeral set by cc-status spawn; true = auto-close window
}

/** A worktree's git working-tree status: branch + changed-file count. */
export interface GitState {
  branch: string | null; // `git branch --show-current`; null on detached HEAD
  dirty: number; // count of `git status --porcelain` entries (staged + unstaged + untracked)
  hasUpstream: boolean; // an origin/<branch> tracking ref exists (gates the PR sweep)
  originUrl: string | null; // `git remote get-url origin`, or null when no origin
}

/**
 * Compact "<dirty-glyph>N" read-out of the uncommitted-change count, "" when the
 * tree is clean. Glyph lives in GLYPHS.git.dirty (see src/glyphs.ts). Pure.
 */
export function formatGitState(g: GitState): string {
  return g.dirty > 0 ? `${GLYPHS.git.dirty}${g.dirty}` : "";
}

/** CI health of a PR's checks, collapsed from a gh statusCheckRollup. */
export type CiState = "pass" | "fail" | "pending" | "none";

/** One gh statusCheckRollup node: a CheckRun (status+conclusion) or StatusContext (state). */
interface RollupNode {
  status?: string; // CheckRun: QUEUED | IN_PROGRESS | COMPLETED
  conclusion?: string; // CheckRun (COMPLETED): SUCCESS | FAILURE | NEUTRAL | ...
  state?: string; // StatusContext: SUCCESS | FAILURE | PENDING | ERROR | ...
}

// Conclusion/state strings that mean a check failed, vs is still running. Anything
// else (SUCCESS/NEUTRAL/SKIPPED/empty) is treated as success. Values are GitHub's
// own CheckRun conclusion / StatusContext state enums (gh statusCheckRollup).
const CI_FAIL = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const CI_PENDING = new Set(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "EXPECTED", "REQUESTED"]);

/** Normalize a rollup node to one status string (CheckRun conclusion, or StatusContext state). */
function rollupNodeStatus(n: RollupNode): string {
  if (n.state) return n.state; // StatusContext
  if (n.status && n.status !== "COMPLETED") return n.status; // CheckRun still running
  return n.conclusion ?? ""; // COMPLETED CheckRun
}

/**
 * Collapse a gh `statusCheckRollup` array to one CiState with fail-dominant
 * precedence: any failing check → "fail"; else any still-running → "pending"; else
 * "pass". An empty array (PR exists but no CI configured) → "none". Pure.
 */
export function collapseRollup(checks: RollupNode[]): CiState {
  if (!checks || checks.length === 0) return "none";
  const states = checks.map(rollupNodeStatus);
  if (states.some((s) => CI_FAIL.has(s))) return "fail";
  if (states.some((s) => CI_PENDING.has(s))) return "pending";
  return "pass";
}

/**
 * Extract the "owner/repo" slug from a github.com remote URL (scp-style ssh,
 * ssh://, or https, with or without a trailing ".git"/"/"). Returns null for a
 * non-github.com remote or a null/empty URL — so a non-GitHub worktree renders no
 * PR. Pure.
 */
export function repoSlug(url: string | null): string | null {
  if (!url) return null;
  const m = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** A worktree's open PR: its number and collapsed CI health. */
export interface PrState {
  number: number;
  ci: CiState;
}

/**
 * Compact PR/CI fragment for the metrics cluster: the CI-status glyph (GLYPHS.ci)
 * prefixed to the PR number — "<pass>704", "<fail>704", "<pending>704" — or a bare
 * number when the PR has no CI configured ("none"), or "" when there is no open PR.
 * Color is applied by the row renderer, not here. Pure.
 */
export function formatPrState(p: PrState | null): string {
  if (!p) return "";
  const n = `${p.number}`;
  switch (p.ci) {
    case "pass": return `${GLYPHS.ci.pass}${n}`;
    case "fail": return `${GLYPHS.ci.fail}${n}`;
    case "pending": return `${GLYPHS.ci.pending}${n}`;
    case "none": return n;
  }
}

/**
 * The open PR's number + collapsed CI health for `branch` on `repo` (an
 * "owner/repo" slug from repoSlug), via `gh pr view`. Returns null when there is no
 * open PR, gh is unavailable/unauthed, or the output can't be parsed — so a row
 * with no resolvable PR simply renders blank. Only OPEN PRs count; merged/closed
 * return null. Network; not unit-tested against live GitHub (mirrors gitState).
 */
export async function prState(branch: string, repo: string): Promise<PrState | null> {
  const out = await run(["gh", "pr", "view", branch, "--repo", repo, "--json", "number,statusCheckRollup,state"]);
  if (out === null) return null;
  let j: { number?: number; state?: string; statusCheckRollup?: RollupNode[] };
  try {
    j = JSON.parse(out);
  } catch {
    return null;
  }
  if (!j || j.state !== "OPEN" || typeof j.number !== "number") return null;
  return { number: j.number, ci: collapseRollup(j.statusCheckRollup ?? []) };
}

/** Display color band for a context-usage %, by the design's graduated thresholds. */
export type CtxBand = "dim" | "yellow" | "red" | "redBold";

const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const SMALL_CONTEXT_WINDOW = 200_000;
// Model ids that still use the legacy 200k window. Current models default to ~1M
// (verified: a live claude-opus-4-8 session sits past 200k tokens without
// compacting), so the DEFAULT is 1M; list any tighter-window model ids here.
const SMALL_WINDOW_MODELS = new Set<string>([]);

/**
 * Raw context-window size for a model id. Defaults to ~1M (what current models
 * ship), dropping to 200k only for ids listed in SMALL_WINDOW_MODELS. An
 * unknown/null id gets the 1M default. Pure.
 */
export function modelWindow(model: string | null): number {
  return model && SMALL_WINDOW_MODELS.has(model) ? SMALL_CONTEXT_WINDOW : DEFAULT_CONTEXT_WINDOW;
}

/**
 * Share of the model's context window currently in use, rounded to 0–100.
 * `null` when no usage has been seen yet (so the column renders blank).
 * Clamped to 100 if usage somehow exceeds the assumed window. Pure.
 */
export function ctxPct(ctxTokens: number, model: string | null): number | null {
  if (!(ctxTokens > 0)) return null;
  return Math.min(100, Math.round((100 * ctxTokens) / modelWindow(model)));
}

/** Map a context-usage % to its display band. 25% is the first trigger. Pure. */
export function ctxBand(pct: number): CtxBand {
  if (pct < 25) return "dim";
  if (pct < 60) return "yellow";
  if (pct < 85) return "red";
  return "redBold";
}

/**
 * Whether a pane's context usage is high enough to offer a compact reset. Operates
 * on the already-computed ctxPct (null = no usage seen yet → never armed). Strict
 * `> 30` so a pane sitting at exactly 30% stays unarmed. Pure.
 */
export function armCompact(pct: number | null): boolean {
  return (pct ?? 0) > 30;
}

/**
 * Git working-tree status for a worktree `path`, or null when `path` is not a git
 * work tree / git is unavailable. `dirty` = porcelain entry count.
 */
export async function gitState(path: string): Promise<GitState | null> {
  const status = await run(["git", "-C", path, "status", "--porcelain"]);
  if (status === null) return null; // not a git work tree (or git missing)
  const dirty = status.split("\n").filter((l) => l.length > 0).length;

  const branchOut = await run(["git", "-C", path, "branch", "--show-current"]);
  const branch = branchOut && branchOut.trim() ? branchOut.trim() : null; // empty = detached HEAD

  // Cheap local gate fields for the PR sweep: does origin/<branch> exist, and what
  // is origin's URL. Both are local git calls — no network.
  const hasUpstream =
    branch !== null &&
    (await run(["git", "-C", path, "rev-parse", "--verify", "--quiet", `origin/${branch}`])) !== null;
  const originUrlRaw = await run(["git", "-C", path, "remote", "get-url", "origin"]);
  const originUrl = originUrlRaw && originUrlRaw.trim() ? originUrlRaw.trim() : null;

  return { branch, dirty, hasUpstream, originUrl };
}

/**
 * Canonical handoff-file path for a project + branch, mirroring the session-handoff
 * skill's derivation: ~/.claude/docs/handoffs/<project>/context-<slug>.md, where the
 * slug is the branch with "/"→"-", or the project name on a detached HEAD. Pure.
 */
export function handoffPathFor(home: string, project: string, branch: string | null): string {
  const slug = branch ? branch.replace(/\//g, "-") : project;
  return join(home, ".claude", "docs", "handoffs", project, `context-${slug}.md`);
}

/**
 * Resolve the handoff-file path for a pane's working directory by reading its git
 * toplevel (→ project name) and current branch. Falls back to the path's basename
 * when not a git work tree. Impure (shells out to git); handoffPathFor is the pure core.
 */
export async function handoffPath(panePath: string): Promise<string> {
  const topRaw = await run(["git", "-C", panePath, "rev-parse", "--show-toplevel"]);
  const top = topRaw ? topRaw.trim() : "";
  const project = basename(top || panePath);
  const branchRaw = await run(["git", "-C", panePath, "branch", "--show-current"]);
  const branch = branchRaw && branchRaw.trim() ? branchRaw.trim() : null;
  return handoffPathFor(homedir(), project, branch);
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

/**
 * Whether a full `ps` command line is a Claude Code process, by its argv0
 * basename: a renamed Claude shows a bare version (`2.1.170`); a not-yet-renamed
 * launch (the orchestrator's `zsh -l -c 'claude …'` wrapper) still shows `claude`.
 * Pure — used to spot a Claude living below a shell-fronted pane.
 */
export function isClaudeProcess(command: string): boolean {
  const arg0 = command.trim().split(/\s+/)[0] ?? "";
  const base = arg0.slice(arg0.lastIndexOf("/") + 1);
  return base === "claude" || isClaudeCmd(base);
}

/** Parse `ps -axo pid=,ppid=,command=` into a child index + command lookup. Pure. */
export function parseProcTable(psOutput: string): {
  children: Map<string, string[]>; // ppid -> child pids
  cmdOf: Map<string, string>; // pid -> full command line
} {
  const children = new Map<string, string[]>();
  const cmdOf = new Map<string, string>();
  for (const line of psOutput.split("\n")) {
    const m = line.match(/^\s*([0-9]+)\s+([0-9]+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, ppid, cmd] = m;
    cmdOf.set(pid, cmd);
    const sib = children.get(ppid);
    if (sib) sib.push(pid);
    else children.set(ppid, [pid]);
  }
  return { children, cmdOf };
}

/**
 * The subset of root pids that have a Claude process somewhere in their subtree
 * (root included). The structural half of the discovery fallback: a pane whose
 * foreground is a shell is still a live Claude pane if `claude` runs below it.
 * Pure given a parsed table; BFS, cycle-guarded.
 */
export function findClaudeRoots(
  roots: string[],
  children: Map<string, string[]>,
  cmdOf: Map<string, string>,
): Set<string> {
  const out = new Set<string>();
  for (const root of roots) {
    const stack = [root];
    const seen = new Set<string>();
    while (stack.length) {
      const pid = stack.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      if (isClaudeProcess(cmdOf.get(pid) ?? "")) {
        out.add(root);
        break;
      }
      for (const c of children.get(pid) ?? []) stack.push(c);
    }
  }
  return out;
}

/**
 * Disk wrapper over findClaudeRoots: from a set of pane PIDs, those whose process
 * subtree holds a live `claude`. One `ps` snapshot for the whole call (not per
 * pane); empty set on no pids or when `ps` is unavailable.
 */
export async function panesWithClaudeChild(pids: string[]): Promise<Set<string>> {
  if (pids.length === 0) return new Set();
  const out = await run(["ps", "-axo", "pid=,ppid=,command="]);
  if (out === null) return new Set();
  const { children, cmdOf } = parseProcTable(out);
  return findClaudeRoots(pids, children, cmdOf);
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
    "#{@claude_transcript}", // transcript path set by cc-hook; empty when unset
    "#{@cc_ephemeral}", // set by cc-status spawn on an auto-close window; empty when unset
    "#{pane_pid}", // pane's lead process; root of the descendant-scan fallback
  ].join("\t");
  const { stdout } = await tmux(["list-panes", "-a", "-F", fmt]);
  const panes: Pane[] = [];
  // Panes whose foreground is a shell but that carry a hook/transcript stamp: a
  // Claude launched via a wrapper (`zsh -l -c 'claude …'`) reports its shell, not
  // a version, so isClaudeCmd misses it. Confirm with a descendant scan below —
  // the stamp pre-filter keeps that ps walk to a handful of panes, and requiring
  // a live `claude` child avoids resurrecting a pane whose stamp outlived Claude.
  const candidates: Array<{ pane: Pane; pid: string }> = [];
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const [session, paneId, cmd, title, path, windowIndex, hookState, hookAt, transcript, ephemeral, panePid] =
      line.split("\t");
    const atSec = Number(hookAt);
    const pane: Pane = {
      session,
      paneId,
      cmd,
      title,
      path,
      windowIndex,
      hookState: hookState ? hookState : undefined,
      hookAt: hookAt && Number.isFinite(atSec) ? atSec * 1000 : null, // seconds → ms
      transcript: transcript ? transcript : undefined,
      ephemeral: ephemeral ? true : undefined,
    };
    if (isClaudeCmd(cmd)) panes.push(pane);
    else if (hookState || transcript) candidates.push({ pane, pid: panePid });
  }

  if (candidates.length > 0) {
    const live = await panesWithClaudeChild(candidates.map((c) => c.pid));
    for (const { pane, pid } of candidates) {
      if (live.has(pid)) panes.push(pane); // a live claude below it; else a stale stamp — drop
    }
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
 * Stamp the pane's exact Claude transcript path (@claude_transcript) so cc-status
 * can map a pane to its .jsonl without guessing — the fix for multiple Claudes
 * sharing one cwd. Written by cc-hook; read back by claudePanes. Pane-scoped, so
 * it dies with the pane (no stale-file cleanup).
 */
export async function setPaneTranscript(paneId: string, path: string): Promise<void> {
  await tmux(["set-option", "-p", "-t", paneId, "@claude_transcript", path]);
}

/**
 * Extract `transcript_path` from a Claude Code hook event JSON (the stdin payload).
 * Returns null on missing field, non-string value, or unparseable input — callers
 * must tolerate hooks that fire without a path. Pure.
 */
export function transcriptPathFromEvent(json: string): string | null {
  try {
    const o = JSON.parse(json);
    return typeof o?.transcript_path === "string" ? o.transcript_path : null;
  } catch {
    return null;
  }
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
 * Newest .jsonl in a directory as {name, mtimeMs}, or null if the dir is
 * absent/empty or holds no transcripts. The single dir-scan primitive; both the
 * mtime-only and name-needing callers project from it. Pure but for the disk read.
 */
export async function newestJsonl(dir: string): Promise<{ name: string; mtimeMs: number } | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null; // dir absent (fresh session, never written)
  }
  let best: { name: string; mtimeMs: number } | null = null;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const { mtimeMs } = await stat(join(dir, name));
      if (best === null || mtimeMs > best.mtimeMs) best = { name, mtimeMs };
    } catch {
      // file vanished between readdir and stat — skip it
    }
  }
  return best;
}

/**
 * Newest *.jsonl mtime (epoch ms) in a directory, or null if the directory is
 * absent/empty or holds no transcripts. The live session's transcript is the one
 * currently being written, so it has the newest mtime. The only disk read this
 * feature introduces. Split from cwd encoding so the scan is unit-testable.
 */
export async function newestJsonlMtime(dir: string): Promise<number | null> {
  return (await newestJsonl(dir))?.mtimeMs ?? null;
}

/** Newest transcript mtime for a working directory; see newestJsonlMtime. */
export async function newestTranscriptMtime(cwd: string): Promise<number | null> {
  return newestJsonlMtime(transcriptDir(cwd));
}

/** Extracted summary of a transcript tail; see parseTranscriptTail. */
export interface TailInfo {
  doing: string; // rendered action line; "" when nothing extractable
  prompt: string; // pending user prompt for the idle→busy gap; "" when none
  mode: string | null; // last `mode` entry value (normal | plan | acceptEdits | …)
  turns: number; // assistant-message count
  errors: number; // trailing consecutive tool_result.is_error===true count
  ctxTokens: number; // input-side tokens of the latest assistant message (0 until first seen)
  model: string | null; // model id of the latest assistant message (drives the window size)
  bgShellIds: string[]; // candidate background-shell task ids (started − ended); liveness filters to running
  bgMonitorIds: string[]; // candidate Monitor task ids (started − ended); liveness filters to running
}

/** Mutable fold state for streaming a transcript; accInfo projects it. */
export interface TailAcc {
  doing: string; // doing candidate from the most recent assistant message
  pendingPrompt: string; // most recent typed/queued user prompt; persists until the next one
  mode: string | null;
  turns: number;
  errors: number;
  ctxTokens: number; // recomputed from each assistant message's usage (latest wins)
  model: string | null;
  bgShells: Set<string>; // candidate background-shell task ids (started, not yet ended in transcript)
  bgMonitors: Set<string>; // candidate Monitor task ids (started, not yet ended in transcript)
}

export function emptyTailAcc(): TailAcc {
  return { doing: "", pendingPrompt: "", mode: null, turns: 0, errors: 0, ctxTokens: 0, model: null, bgShells: new Set(), bgMonitors: new Set() };
}

/** Parse one JSONL line; null on blank/garbage (the schema is Claude-internal). */
export function parseTailLine(line: string): any | null {
  const t = line.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/** The useful argument of a tool_use input, by priority. Pure. */
export function toolArg(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  for (const k of ["description", "file_path", "command"]) {
    if (typeof o[k] === "string" && o[k]) return o[k] as string;
  }
  const first = Object.values(o).find((v) => typeof v === "string" && v);
  return (first as string) ?? "";
}

/** A tool_result block's text — its string content, or its text blocks joined. Pure. */
export function toolResultText(block: any): string {
  const c = block?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x.text === "string" ? x.text : "")).join("");
  return "";
}

/**
 * A background task starting, from the tool_result text Claude Code emits: a
 * run_in_background shell (`Command running in background with ID: <id>`) or a
 * Monitor (`Monitor started (task <id>…)`). Returns the task id + kind, or null.
 * Anchored at start so a quotation of the phrase elsewhere can't false-match.
 * Real task ids are alphanumeric (e.g. `bewrtj35e`); `[\w-]+` is a safe superset
 * that also bounds cleanly on the trailing `.`/`,` either line ends with. Pure.
 */
export function bgTaskStart(text: string): { kind: "shell" | "monitor"; id: string } | null {
  let m = text.match(/^Command running in background with ID: ([\w-]+)/);
  if (m) return { kind: "shell", id: m[1] };
  m = text.match(/^Monitor started \(task ([\w-]+)/);
  if (m) return { kind: "monitor", id: m[1] };
  return null;
}

/**
 * A background task reporting in: Claude Code wraps every shell completion and
 * Monitor event in a <task-notification> carrying <task-id>. Returns that id, or
 * null. The fold treats the first notification for a tracked id as terminal —
 * correct for the common one-shot shell + non-persistent Monitor; a persistent
 * Monitor that keeps eventing is undercounted after its first event (documented
 * v1 limit). This is the single fragile recogniser — tune the grammar here.
 * Deliberately NOT start-anchored: the <task-notification> sentinel may follow
 * other content in the same tool_result. Id capture mirrors bgTaskStart. Pure.
 */
export function bgTaskEnd(text: string): string | null {
  const m = text.match(/<task-notification>[\s\S]*?<task-id>([\w-]+)<\/task-id>/);
  return m ? m[1] : null;
}

/**
 * The /tmp tasks dir for a session transcript — where Claude Code writes a
 * `<id>.output` file per background task. Mirrors its layout:
 * `/private/tmp/claude-<uid>/<projectDir>/<sessionId>/tasks`, with projectDir +
 * sessionId taken straight from the transcript path
 * (`…/projects/<projectDir>/<sessionId>.jsonl`). null if the path doesn't match
 * that shape (e.g. a subagent sidechain transcript). macOS layout. Pure given uid.
 */
export function bgTasksDir(transcriptPath: string, uid: number): string | null {
  const m = transcriptPath.match(/\/projects\/([^/]+)\/([^/]+)\.jsonl$/);
  return m ? `/private/tmp/claude-${uid}/${m[1]}/${m[2]}/tasks` : null;
}

/**
 * From `lsof -Fn` output, the subset of `ids` whose `<id>.output` file appears as
 * an open-file (`n…`) record — i.e. a live process is holding it (still running).
 * Keyed by id only, so it assumes the lsof output is scoped to one tasks dir
 * (liveBgTaskIds queries exactly that). Pure: just parses the lsof field output.
 */
export function parseLsofLiveIds(lsofOut: string | null, ids: Set<string>): Set<string> {
  const live = new Set<string>();
  if (!lsofOut) return live;
  for (const raw of lsofOut.split("\n")) {
    const line = raw.trimEnd(); // tolerate a trailing \r
    if (line[0] !== "n") continue; // lsof -F name record
    const m = line.match(/\/([\w-]+)\.output$/);
    if (m && ids.has(m[1])) live.add(m[1]);
  }
  return live;
}

/**
 * Of the given background-task ids, those still RUNNING — determined by whether
 * their `<id>.output` file under tasksDir is currently held open by a live process
 * (a finished task's file is closed). One targeted `lsof` over just those files
 * (fast — names specific paths, not a full scan). Empty set if lsof is missing or
 * nothing is open. This is the authoritative "running now" signal (the transcript
 * is not — many completions are never recorded there).
 */
export async function liveBgTaskIds(tasksDir: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const files = ids.map((id) => `${tasksDir}/${id}.output`);
  // Not run(): lsof exits 1 whenever ANY named file is not open (the common case —
  // most candidates have finished), yet still prints the open ones on stdout. So
  // capture stdout regardless of exit code; "" on a missing lsof / spawn failure.
  let out = "";
  try {
    const proc = Bun.spawn(["lsof", "-Fn", "--", ...files], { stdout: "pipe", stderr: "ignore" });
    out = await new Response(proc.stdout).text();
    await proc.exited;
  } catch {
    out = "";
  }
  return parseLsofLiveIds(out, new Set(ids));
}

/** Live background-task counts split by kind. */
export interface BgCounts {
  shells: number;
  monitors: number;
}

/**
 * Live (running-now) background shell + Monitor counts: of the candidate ids by
 * kind (from the transcript fold), how many are still running — i.e. have an open
 * `<id>.output` file under tasksDir. Caller derives tasksDir via bgTasksDir.
 */
export async function liveBgCounts(tasksDir: string, shellIds: string[], monitorIds: string[]): Promise<BgCounts> {
  const live = await liveBgTaskIds(tasksDir, [...shellIds, ...monitorIds]);
  return {
    shells: shellIds.filter((id) => live.has(id)).length,
    monitors: monitorIds.filter((id) => live.has(id)).length,
  };
}

/**
 * Render a user entry's message.content into a one-line prompt label for the
 * doing-line. A slash command (`<command-name>/foo</command-name>`) collapses to
 * just `/foo` — never its expansion. Otherwise known wrapper/noise blocks
 * (system-reminders, local-command stdout/caveats, command message/args) are
 * stripped, then the first non-empty line is returned with internal whitespace
 * collapsed. "" when nothing usable remains. Pure.
 */
export function cleanPrompt(content: unknown): string {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const block = content.find((c) => c?.type === "text" && typeof c.text === "string");
    text = block ? (block.text as string) : "";
  }
  if (!text) return "";

  // The command-name check intentionally precedes stripping: a slash command's
  // <command-name> collapses to just the command, ignoring its expansion. Fall
  // through to strip-and-extract if the tag is somehow empty.
  const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) {
    const name = cmd[1].trim();
    if (name) return name;
  }

  const stripped = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .replace(/<command-name>[\s\S]*?<\/command-name>/g, "")
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, "")
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, "");

  const firstLine = stripped.split("\n").map((s) => s.trim()).find((s) => s) ?? "";
  return firstLine.replace(/\s+/g, " ");
}

/**
 * Fold one parsed transcript entry into the accumulator. Recognises assistant /
 * user / mode entries; ignores meta (last-prompt, ai-title) and unknown types.
 * `doing` is recomputed from each assistant message: its last content block —
 * a tool_use → "<Name>  <arg>", else a text block → first non-empty line.
 * `pendingPrompt` holds the most recent typed/queued/slash (human-originated)
 * user prompt; it persists until the next such prompt replaces it (the render
 * layer surfaces it only while the pane is busy, reverting to `doing` once idle).
 * A new human prompt also clears `doing`, so the live-action line goes blank for
 * the idle→busy gap and only fills back in on this turn's first assistant action.
 * Source "system" (task-notifications etc.) and tool_result entries leave both
 * unchanged.
 */
export function foldTail(acc: TailAcc, e: any): void {
  if (!e || typeof e !== "object") return;
  if (e.type === "mode" && typeof e.mode === "string") {
    acc.mode = e.mode;
    return;
  }
  const content = e?.message?.content;
  if (e.type === "assistant" && Array.isArray(content)) {
    acc.turns++;
    // Context size = input side of THIS (latest) assistant message's usage.
    // Output tokens are excluded — they re-enter as input next turn. A message
    // without a usage block zeroes the total (latest assistant message wins).
    const usage = e?.message?.usage;
    acc.ctxTokens =
      usage && typeof usage === "object"
        ? (Number(usage.input_tokens) || 0) +
          (Number(usage.cache_read_input_tokens) || 0) +
          (Number(usage.cache_creation_input_tokens) || 0)
        : 0;
    if (typeof e?.message?.model === "string") acc.model = e.message.model;
    const last = content[content.length - 1];
    if (last?.type === "tool_use") {
      const arg = toolArg(last.input);
      acc.doing = arg ? `${last.name}  ${arg}` : String(last.name ?? "");
    } else {
      // last block is text (or anything else): use the last text block's first line
      const text = [...content].reverse().find((c) => c?.type === "text" && typeof c.text === "string");
      if (text) {
        const firstLine = text.text.split("\n").map((s: string) => s.trim()).find((s: string) => s);
        if (firstLine) acc.doing = firstLine;
      }
    }
    return;
  }
  if (e.type === "user") {
    // A typed/queued prompt's content is usually a plain string (real transcript
    // shape), occasionally a content-block array — cleanPrompt handles both.
    // Slash commands / skills carry NO promptSource (they land in the same bucket
    // as tool_results), but their string content holds a <command-name> tag — treat
    // that as a human-originated prompt so the doing-line shows "/foo".
    const isSlashCommand = typeof content === "string" && content.includes("<command-name>");
    if (e.promptSource === "typed" || e.promptSource === "queued" || isSlashCommand) {
      acc.pendingPrompt = cleanPrompt(content);
      // A new turn starts: drop the prior action so a stale "doing" can't bleed in
      // under the fresh prompt. The doing-line stays blank until this turn's first
      // assistant message repopulates `doing`.
      acc.doing = "";
    }
    // tool_result blocks (agent-loop shape): trailing-error counting, plus
    // candidate background-task tracking (a start adds its id; a recorded
    // <task-notification> end removes it). Transcript ends are unreliable — many
    // completions are never recorded — so these are only *candidates*; liveness
    // (liveBgTaskIds, by open output file) is what filters them to "running".
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c?.type !== "tool_result") continue;
        acc.errors = c.is_error === true ? acc.errors + 1 : 0;
        const text = toolResultText(c);
        const start = bgTaskStart(text);
        if (start) {
          (start.kind === "shell" ? acc.bgShells : acc.bgMonitors).add(start.id);
          continue;
        }
        const endId = bgTaskEnd(text);
        if (endId) {
          acc.bgShells.delete(endId);
          acc.bgMonitors.delete(endId);
        }
      }
    }
  }
}

export function accInfo(acc: TailAcc): TailInfo {
  return { doing: acc.doing, prompt: acc.pendingPrompt, mode: acc.mode, turns: acc.turns, errors: acc.errors, ctxTokens: acc.ctxTokens, model: acc.model, bgShellIds: [...acc.bgShells], bgMonitorIds: [...acc.bgMonitors] };
}

const tailCache = new Map<string, { mtime: number; size: number; offset: number; acc: TailAcc }>();
const tailInFlight = new Map<string, Promise<TailInfo>>();

/**
 * Extract a TailInfo from a transcript .jsonl, cached and incremental. Re-reads
 * only when mtime advances, and only the bytes appended since the last read
 * (byte-offset cache) — never the whole ~750 KB file after warm-up. A shrunk
 * file (path reused by a new session) resets the offset and re-parses. Missing /
 * unreadable file → empty TailInfo. The only disk reads this primitive does.
 *
 * Concurrent same-path calls share one in-flight read: the second caller gets
 * the same Promise so the delta is folded into the cache entry exactly once.
 */
export function parseTranscriptTail(path: string): Promise<TailInfo> {
  const pending = tailInFlight.get(path);
  if (pending) return pending;
  const p = readTranscriptTail(path).finally(() => tailInFlight.delete(path));
  tailInFlight.set(path, p);
  return p;
}

async function readTranscriptTail(path: string): Promise<TailInfo> {
  let st: { mtimeMs: number; size: number };
  try {
    const s = await stat(path);
    st = { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return { doing: "", prompt: "", mode: null, turns: 0, errors: 0, ctxTokens: 0, model: null, bgShellIds: [], bgMonitorIds: [] };
  }
  let entry = tailCache.get(path);
  if (entry && entry.mtime === st.mtimeMs && entry.size === st.size) {
    return accInfo(entry.acc);
  }
  // New file, or it shrank (reused path) → start clean.
  if (!entry || st.size < entry.offset) {
    entry = { mtime: 0, size: 0, offset: 0, acc: emptyTailAcc() };
    tailCache.set(path, entry);
  }
  // Read only [offset, EOF); advance offset to the last complete line.
  const blob = Bun.file(path).slice(entry.offset, st.size);
  const text = await blob.text();
  const lastNl = text.lastIndexOf("\n");
  const consumed = lastNl < 0 ? "" : text.slice(0, lastNl + 1); // whole lines only
  for (const line of consumed.split("\n")) {
    const e = parseTailLine(line);
    if (e) foldTail(entry.acc, e);
  }
  entry.offset += Buffer.byteLength(consumed, "utf8");
  entry.mtime = st.mtimeMs;
  entry.size = st.size;
  return accInfo(entry.acc);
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
