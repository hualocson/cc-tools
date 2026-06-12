// claude-tmux.ts — shared primitives for cc-* tools that discover and message
// Claude Code instances running inside tmux sessions.
//
// Tools import these directly (Bun resolves the install symlink before resolving
// imports, so `../src/claude-tmux.ts` works even when run via ~/bin/cc-msg).
// Functions return data and throw CcError for user-facing failures; the calling
// tool catches CcError and prints "<prog>: <message>".

export interface Pane {
  session: string;
  paneId: string;
  cmd: string;
  title: string;
  path: string;
  windowIndex: string;
}

/** A user-facing error: tools print its message with their name and exit 1. */
export class CcError extends Error {}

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
  ].join("\t");
  const { stdout } = await tmux(["list-panes", "-a", "-F", fmt]);
  const panes: Pane[] = [];
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const [session, paneId, cmd, title, path, windowIndex] = line.split("\t");
    if (isClaudeCmd(cmd)) panes.push({ session, paneId, cmd, title, path, windowIndex });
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
 * Per-frame idle/busy classification for the live monitor. Busy when the
 * current capture shows a working line (the "esc to interrupt" hint or a
 * "(<elapsed> · " timer) or differs from the previous frame — successive frames
 * are the movement diff, so this needs no 0.6s sleep. `timer` is the parsed
 * elapsed string (e.g. "53s", "6m 41s") when present, else null.
 */
export function classifyState(prev: string, cur: string): { busy: boolean; timer: string | null } {
  const m = cur.match(/\(((?:[0-9]+h )?(?:[0-9]+m )?[0-9]+s) · /);
  const timer = m ? m[1] : null;
  const busy = /esc to interrupt/.test(cur) || timer !== null || prev !== cur;
  return { busy, timer };
}

/**
 * Is the Claude in <target> idle (at its prompt), not mid-response?
 * Primary signal: the live working line (a parenthesised elapsed timer like
 * "(53s · " / "(6m 41s · ", or the "esc to interrupt" hint) shows only while
 * generating. Backstop: a 0.6s screen diff — a generating TUI keeps moving.
 * Biased toward "busy" when unsure (a false "idle" injects mid-response).
 */
export async function paneIsIdle(target: string): Promise<boolean> {
  const capture = async () => (await tmux(["capture-pane", "-p", "-t", target])).stdout;
  const a = await capture();
  if (/esc to interrupt|\(([0-9]+h )?([0-9]+m )?[0-9]+s · /.test(a)) return false;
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

/** The watch key-table the preview popup starts in (neutralizes stray input). */
const WATCH_TABLE = "ccpreview";
/** The forwarding key-table the preview popup switches into for transcript mode. */
const TRANSCRIPT_TABLE = "ccpreview-t";

/**
 * Build the `tmux display-popup` argv (for tmux(...)) that shows the EXACT
 * selected pane live. The inner shell script creates a throwaway grouped session
 * (shares windows, independent active-window so the real client is undisturbed),
 * pins it to the pane's window, attaches, and kills it on detach. The attach is
 * NOT read-only: transcript mode forwards keys via `send-keys`, which tmux blocks
 * from a read-only client. Watch-mode safety instead comes from the `ccpreview`
 * key-table, which binds only q/Esc/o and routes every other key to a no-op via
 * `Any` (so no stray keystroke reaches the watched pane). Pure — unit-testable.
 */
export function previewPopupArgs(o: PreviewOpts): string[] {
  const tmp = `ccprev-${o.pid}-${o.paneId.replace("%", "")}`;
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`; // POSIX single-quote
  const inner = [
    `tmux new-session -d -s ${q(tmp)} -t ${q(o.session)}`,
    `tmux set-option -t ${q(tmp)} key-table ${WATCH_TABLE}`,
    `tmux select-window -t ${q(`${tmp}:${o.windowIndex}`)}`,
    `tmux attach -t ${q(tmp)}`,
    `tmux kill-session -t ${q(tmp)} 2>/dev/null`,
  ].join("; ");
  return ["display-popup", "-w", "90%", "-h", "90%", "-T", `${o.label} · ${o.state}`, "-E", inner];
}

/** tmux command separator inside ONE binding (literal backslash-semicolon). A bare
 * ";" argv element would split into a separate top-level command instead. */
const SEQ = "\\;";

/** Named (non-printable) keys forwarded verbatim in transcript mode. Escape is
 * forwarded so it reaches Claude's transcript search to cancel it; the popup's own
 * exit is `q` (see transcriptKeytableBindings), not Escape. */
const TRANSCRIPT_NAMED_KEYS = [
  "Escape", "Space", "Enter", "Tab", "BSpace",
  "Up", "Down", "Left", "Right",
  "PageUp", "PageDown", "Home", "End",
];

/**
 * Every key forwarded to the watched pane in transcript mode. Printable ASCII
 * from `!` (0x21) — space is covered by the `Space` named key to avoid
 * whitespace-in-argv issues — minus the two tmux command-meta chars ";" and "\"
 * that can't be cleanly sent from a binding, and minus "q" (reserved: it is
 * Claude's own transcript-exit key, so it doubles as our mode-exit — see
 * transcriptKeytableBindings). Plus the named navigation keys and Ctrl combos
 * C-a..C-z except the aliases of already-named keys (C-h=BSpace, C-i=Tab,
 * C-m=Enter). Pure.
 */
export function transcriptForwardKeys(): string[] {
  const printable: string[] = [];
  for (let c = 0x21; c <= 0x7e; c++) {
    const ch = String.fromCharCode(c);
    if (ch === ";" || ch === "\\" || ch === "q") continue;
    printable.push(ch);
  }
  const ctrlSkip = new Set(["h", "i", "m"]);
  const ctrl: string[] = [];
  for (let c = 0x61; c <= 0x7a; c++) {
    const ch = String.fromCharCode(c);
    if (!ctrlSkip.has(ch)) ctrl.push(`C-${ch}`);
  }
  return [...printable, ...TRANSCRIPT_NAMED_KEYS, ...ctrl];
}

/**
 * The `tmux(...)` argv arrays that build transcript mode: the `o` enter-toggle in
 * the watch table, the `q` exit in the transcript table, and a send-keys binding
 * per forwarded key (Escape among them, so it reaches Claude's search). `q` is the
 * single popup exit: it forwards `q` (Claude's own transcript-exit key) AND flips
 * the session `key-table` back to watch in one keystroke, so the popup never keeps
 * forwarding into Claude's normal prompt after the transcript closes. Every other
 * key — Esc, `/`, j/k, letters — passes straight through to Claude's transcript.
 * `set-option key-table` makes the mode persist. Pure — unit-testable.
 */
export function transcriptKeytableBindings(): string[][] {
  const forward = transcriptForwardKeys().map(
    (k) => ["bind-key", "-T", TRANSCRIPT_TABLE, k, "send-keys", k],
  );
  return [
    ["bind-key", "-T", WATCH_TABLE, "o", "send-keys", "C-o", SEQ, "set-option", "key-table", TRANSCRIPT_TABLE],
    ["bind-key", "-T", TRANSCRIPT_TABLE, "q", "send-keys", "q", SEQ, "set-option", "key-table", WATCH_TABLE],
    ...forward,
  ];
}

/**
 * Idempotently set up the preview key-tables. Watch table (ccpreview): q/Escape
 * detach (close popup), o opens transcript mode, and `Any` routes every other key
 * to a harmless refresh-client — so on the (writable) preview attach no stray
 * keystroke can reach the watched pane. Transcript table (ccpreview-t): forwards
 * keys to the pane, Escape returns to watch. bind-key overwrites, so re-running is
 * safe.
 */
export async function ensurePreviewKeytable(): Promise<void> {
  await tmux(["bind-key", "-T", WATCH_TABLE, "q", "detach-client"]);
  await tmux(["bind-key", "-T", WATCH_TABLE, "Escape", "detach-client"]);
  await tmux(["bind-key", "-T", WATCH_TABLE, "Any", "refresh-client"]);
  for (const args of transcriptKeytableBindings()) await tmux(args);
}

/** Open the live preview popup for a pane. Blocks until it closes. */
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
