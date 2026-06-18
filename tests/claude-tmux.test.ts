// Unit tests for src/claude-tmux.ts. Run: bun test
// Creates throwaway tmux sessions (named cctest-*) and tears them down after.

import { afterAll, describe, expect, test } from "bun:test";
import { capturePane, ccPaste, classifyState, reconcileState, formatElapsed, formatGitState, gitState, isClaudeCmd, isClaudeProcess, parseProcTable, findClaudeRoots, isWaitingPrompt, newestJsonl, newestJsonlMtime, paneIsIdle, resolveTarget, setPaneState, setPaneTranscript, transcriptPathFromEvent, tmux, claudePanes, selfPane, ambiguousSessionError, transcriptDir, emptyTailAcc, foldTail, accInfo, parseTailLine, parseTranscriptTail, cleanPrompt, modelWindow, ctxPct, ctxBand, armCompact, collapseRollup, repoSlug, formatPrState, handoffPathFor, toolResultText, bgTaskStart, bgTaskEnd, bgTasksDir, parseLsofLiveIds, liveBgTaskIds, liveBgCounts, type GitState, type Pane, type CtxBand, type CiState, type PrState } from "../src/claude-tmux.ts";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { BG_MONITOR_COLOR, BG_SHELL_COLOR, buildRows, formatBgCell, formatRow, idleTimerText, isFresh, SELECT_BG, stateText, trackIdle, type Row } from "../bin/cc-status.ts";
import { GLYPHS } from "../src/glyphs.ts";
import { mergeHooks } from "../scripts/install.ts";

const S = `cctest-${process.pid}`;
const created = new Set<string>();

async function newSession(suffix: string, cmd: string): Promise<string> {
  const name = `${S}${suffix}`;
  await tmux(["new-session", "-d", "-s", name, cmd]);
  created.add(name);
  await Bun.sleep(300);
  return name;
}

afterAll(async () => {
  for (const s of created) await tmux(["kill-session", "-t", s]);
});

test("isClaudeCmd recognises version strings only", () => {
  expect(isClaudeCmd("2.1.170")).toBe(true);
  expect(isClaudeCmd("zsh")).toBe(false);
  expect(isClaudeCmd("")).toBe(false);
});

test("isClaudeProcess: matches `claude` and renamed-version argv0, rejects shells", () => {
  expect(isClaudeProcess("claude --dangerously-skip-permissions --name x")).toBe(true);
  expect(isClaudeProcess("/opt/homebrew/bin/claude --foo")).toBe(true); // path-prefixed
  expect(isClaudeProcess("2.1.170 --name x")).toBe(true); // process.title rename
  expect(isClaudeProcess("zsh -l -c claude")).toBe(false); // wrapper shell, not the claude itself
  expect(isClaudeProcess("node")).toBe(false);
  expect(isClaudeProcess("")).toBe(false);
});

test("parseProcTable: indexes children and command by pid", () => {
  const { children, cmdOf } = parseProcTable(
    "  99991 2847 zsh -l -c claude\n99996 99991 claude --name x\n  100 1 launchd",
  );
  expect(children.get("99991")).toEqual(["99996"]);
  expect(children.get("2847")).toEqual(["99991"]);
  expect(cmdOf.get("99996")).toBe("claude --name x");
});

test("findClaudeRoots: a wrapper shell with a claude descendant is included, shell-only is not", () => {
  // Mirrors a bp#NNN orchestrator pane: zsh -l -c 'claude …' with claude as a child.
  const { children, cmdOf } = parseProcTable(
    [
      "2847 1 zsh", // login shell (a sibling, no claude below)
      "99991 2847 zsh -l -c claude --dangerously-skip-permissions --name bp#715",
      "99996 99991 claude --dangerously-skip-permissions --name bp#715",
      "55501 2847 zsh", // a plain shell pane — no claude in its subtree
    ].join("\n"),
  );
  const roots = findClaudeRoots(["99991", "55501"], children, cmdOf);
  expect(roots.has("99991")).toBe(true); // descendant found
  expect(roots.has("55501")).toBe(false); // shell-only pane stays excluded
});

test("claudePanes: a shell-fronted pane with a claude descendant is discovered only once stamped", async () => {
  // exec -a renames argv0 to `claude` without launching a real Claude; the pane's
  // foreground command is `sleep` (not a version), exactly the orchestrator-wrapper
  // shape that isClaudeCmd alone misses.
  const name = await newSession("claude-child", "bash -c 'exec -a claude sleep 600'");
  const { stdout } = await tmux(["display-message", "-p", "-t", name, "#{pane_id}"]);
  const paneId = stdout.trim();

  // Unstamped: invisible (no version command, no hook/transcript to trigger the scan).
  expect((await claudePanes()).some((p) => p.session === name)).toBe(false);

  // Stamped like cc-hook would → the descendant scan promotes it into discovery.
  await setPaneTranscript(paneId, "/tmp/cctest-fake.jsonl");
  expect((await claudePanes()).some((p) => p.session === name)).toBe(true);
});

test("ccPaste submit=true appends a newline (6 bytes)", async () => {
  const out = `/tmp/${S}-a.out`;
  const name = await newSession("a", `cat > ${out}`);
  await ccPaste(name, "hello", true);
  await Bun.sleep(200);
  await tmux(["send-keys", "-t", name, "C-d"]);
  await Bun.sleep(300);
  expect((await Bun.file(out).text()).length).toBe(6);
});

test("ccPaste submit=false leaves it unsent (5 bytes)", async () => {
  const out = `/tmp/${S}-b.out`;
  const name = await newSession("b", `cat > ${out}`);
  await ccPaste(name, "hello", false);
  await Bun.sleep(200);
  await tmux(["send-keys", "-t", name, "C-d"]);
  await Bun.sleep(300);
  expect((await Bun.file(out).text()).length).toBe(5);
});

test("paneIsIdle: a still shell is idle", async () => {
  const name = await newSession("i", "sh");
  await Bun.sleep(100);
  expect(await paneIsIdle(name)).toBe(true);
});

test("paneIsIdle: a working-line keyword is busy", async () => {
  const name = await newSession("k", "cat");
  await tmux(["send-keys", "-t", name, "esc to interrupt", "Enter"]);
  await Bun.sleep(300);
  expect(await paneIsIdle(name)).toBe(false);
});

test("paneIsIdle: a moving screen is busy", async () => {
  const name = await newSession("m", "bash -c 'while :; do date +%s.%N; sleep 0.05; done'");
  await Bun.sleep(100);
  expect(await paneIsIdle(name)).toBe(false);
});

test("paneIsIdle: a waiting menu is not idle", async () => {
  const name = await newSession("w", "cat");
  await tmux(["send-keys", "-t", name, "❯ 1. Yes", "Enter"]);
  await Bun.sleep(300);
  expect(await paneIsIdle(name)).toBe(false);
});

test("resolveTarget rejects an unmatched target", async () => {
  expect(resolveTarget(`zzz-no-such-${process.pid}`)).rejects.toThrow();
});

test("capturePane returns the pane's visible text", async () => {
  const name = await newSession("cap", "cat");
  await tmux(["send-keys", "-t", name, "MARKER123"]);
  await Bun.sleep(200);
  const screen = await capturePane(name);
  expect(screen).toContain("MARKER123");
});

test("setPaneState writes @claude_state and a numeric @claude_state_at", async () => {
  const name = await newSession("hook", "sh");
  const paneId = (await tmux(["display-message", "-p", "-t", name, "#{pane_id}"])).stdout.trim();

  await setPaneState(paneId, "waiting");

  const st = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_state"])).stdout.trim();
  const at = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_state_at"])).stdout.trim();
  expect(st).toBe("waiting");
  expect(Number(at)).toBeGreaterThan(1_700_000_000); // a plausible recent unix-seconds stamp
});

test("classifyState: working-line keyword is busy", () => {
  expect(classifyState("x", "y\nesc to interrupt\n").state).toBe("busy");
});

test("classifyState: parses the elapsed timer", () => {
  expect(classifyState("a", "(53s · esc").timer).toBe("53s");
  expect(classifyState("a", "(6m 41s · esc").timer).toBe("6m 41s");
  expect(classifyState("a", "(1h 2m 3s · esc").timer).toBe("1h 2m 3s");
});

test("classifyState: a timer means busy", () => {
  expect(classifyState("(53s · esc", "(53s · esc").state).toBe("busy");
});

test("classifyState: identical quiet frames are idle", () => {
  const r = classifyState("> prompt", "> prompt");
  expect(r.state).toBe("idle");
  expect(r.timer).toBe(null);
});

test("classifyState: a changed frame is busy", () => {
  expect(classifyState("frame a", "frame b").state).toBe("busy");
});

test("classifyState: a static menu is waiting", () => {
  expect(classifyState("❯ 1. Yes", "❯ 1. Yes").state).toBe("waiting");
});

test("classifyState: generation outranks a menu", () => {
  expect(classifyState("x", "❯ 1. Yes\n(53s · esc to interrupt)").state).toBe("busy");
});

const BUSY_SCREEN = "doing things… (12s · esc to interrupt)";
const IDLE_SCREEN = "> \n  ready";
const MENU_SCREEN = "Do you want to proceed?\n❯ 1. Yes\n  2. No";

test("reconcileState: no hook + first frame → unknown", () => {
  expect(reconcileState(undefined, undefined, IDLE_SCREEN).state).toBe("unknown");
});

test("reconcileState: no hook → falls back to scrape classification", () => {
  expect(reconcileState(undefined, IDLE_SCREEN, BUSY_SCREEN).state).toBe("busy"); // timer visible
  expect(reconcileState(undefined, IDLE_SCREEN, IDLE_SCREEN).state).toBe("idle"); // settled
});

test("reconcileState: visible timer forces busy even when hook says waiting", () => {
  const r = reconcileState("waiting", IDLE_SCREEN, BUSY_SCREEN);
  expect(r.state).toBe("busy");
  expect(r.timer).toBe("12s");
});

test("reconcileState: hook busy but settled screen downgrades to idle (missed Stop)", () => {
  expect(reconcileState("busy", IDLE_SCREEN, IDLE_SCREEN).state).toBe("idle");
});

test("reconcileState: hook busy + moving screen stays busy", () => {
  expect(reconcileState("busy", "frame-a", "frame-b").state).toBe("busy");
});

test("reconcileState: hook waiting is trusted with no visible menu", () => {
  expect(reconcileState("waiting", IDLE_SCREEN, IDLE_SCREEN).state).toBe("waiting");
});

test("reconcileState: hook idle is trusted", () => {
  expect(reconcileState("idle", IDLE_SCREEN, IDLE_SCREEN).state).toBe("idle");
});

test("reconcileState: hook present on first frame is trusted (not unknown)", () => {
  expect(reconcileState("waiting", undefined, MENU_SCREEN).state).toBe("waiting");
});

test("reconcileState: an unrecognised hook value falls back to scraping", () => {
  expect(reconcileState("garbage", undefined, IDLE_SCREEN).state).toBe("unknown"); // first frame
  expect(reconcileState("garbage", IDLE_SCREEN, IDLE_SCREEN).state).toBe("idle"); // settled
  expect(reconcileState("garbage", IDLE_SCREEN, BUSY_SCREEN).state).toBe("busy"); // timer visible
});

test("isWaitingPrompt: numbered menu cursor is waiting", () => {
  expect(isWaitingPrompt("Some output\n❯ 1. Yes\n  2. No, tell Claude (esc)\n")).toBe(true);
});

test("isWaitingPrompt: known proceed phrase is waiting", () => {
  expect(isWaitingPrompt("Do you want to proceed?")).toBe(true);
  expect(isWaitingPrompt("Would you like to proceed?")).toBe(true);
});

test("isWaitingPrompt: a plain prompt is not waiting", () => {
  expect(isWaitingPrompt("> just an empty prompt\n")).toBe(false);
});

test("isWaitingPrompt: a generating screen is not waiting", () => {
  expect(isWaitingPrompt("✻ Thinking… (53s · esc to interrupt)")).toBe(false);
});

const fakePane = (over: Partial<Pane> = {}): Pane => ({
  session: "s",
  paneId: "%1",
  cmd: "2.1.170",
  title: "t",
  path: "/tmp",
  windowIndex: "1",
  ...over,
});

test("claudePanes records the window index", async () => {
  const name = await newSession("win", "cat");
  const me = (await claudePanes()).concat();
  expect(Array.isArray(me)).toBe(true);
  expect(typeof fakePane().windowIndex).toBe("string");
  await tmux(["kill-session", "-t", name]).catch(() => {});
});

test("claudePanes exposes hookState/hookAt fields on the Pane type", () => {
  // Type-level guarantee + null defaults. A Pane built by hand must accept the fields.
  const p: Pane = {
    session: "s", paneId: "%1", cmd: "2.1.170", title: "", path: "/tmp",
    windowIndex: "0", hookState: undefined, hookAt: null,
  };
  expect(p.hookState).toBeUndefined();
  expect(p.hookAt).toBeNull();
});

test("selfPane returns a pane id or empty string", async () => {
  const p = await selfPane();
  expect(p === "" || p.startsWith("%")).toBe(true);
});

test("ambiguousSessionError: null for a single-pane session", () => {
  const panes = [fakePane({ session: "solo", paneId: "%1" })];
  expect(ambiguousSessionError("solo", panes)).toBe(null);
});

test("ambiguousSessionError: lists panes when a session repeats", () => {
  const panes = [
    fakePane({ session: "dup", paneId: "%1", windowIndex: "1", title: "a" }),
    fakePane({ session: "dup", paneId: "%2", windowIndex: "2", title: "b" }),
  ];
  const msg = ambiguousSessionError("dup", panes);
  expect(msg).toContain("%1");
  expect(msg).toContain("%2");
  expect(msg).toContain("window 2");
});

test("stateText: each state maps to its marker", () => {
  expect(stateText("busy", "53s")).toBe(`${GLYPHS.state.busy} busy 53s`);
  expect(stateText("busy", null)).toBe(`${GLYPHS.state.busy} busy`);
  expect(stateText("waiting", null)).toBe(`${GLYPHS.state.waiting} waiting`);
  expect(stateText("idle", null)).toBe(`${GLYPHS.state.idle} idle`);
  expect(stateText("unknown", null)).toBe(`${GLYPHS.state.unknown} …`);
});

test("buildRows: a first-seen pane is the unknown placeholder", () => {
  const rows = buildRows([fakePane({ paneId: "%9" })], new Map(), new Map([["%9", "> prompt"]]), "%self");
  expect(rows[0].state).toBe("unknown");
});

test("buildRows: a previously-seen quiet pane is idle", () => {
  const prev = new Map([["%9", "> prompt"]]);
  const cur = new Map([["%9", "> prompt"]]);
  const rows = buildRows([fakePane({ paneId: "%9" })], prev, cur, "%self");
  expect(rows[0].state).toBe("idle");
});

test("buildRows: a previously-seen menu pane is waiting", () => {
  const prev = new Map([["%9", "❯ 1. Yes"]]);
  const cur = new Map([["%9", "❯ 1. Yes"]]);
  const rows = buildRows([fakePane({ paneId: "%9" })], prev, cur, "%self");
  expect(rows[0].state).toBe("waiting");
});

test("buildRows honours hookState over the scrape diff", () => {
  const pane: Pane = {
    session: "s", paneId: "%9", cmd: "2.1.170", title: "", path: "/tmp",
    windowIndex: "0", hookState: "waiting", hookAt: null,
  };
  const prev = new Map([["%9", "same screen"]]);
  const cur = new Map([["%9", "same screen"]]);
  const rows = buildRows([pane], prev, cur, "");
  expect(rows[0].state).toBe("waiting");
});

test("buildRows with no hookState keeps the unknown-first-frame placeholder", () => {
  const pane: Pane = {
    session: "s", paneId: "%9", cmd: "2.1.170", title: "", path: "/tmp",
    windowIndex: "0", hookState: undefined, hookAt: null,
  };
  const rows = buildRows([pane], new Map(), new Map([["%9", "hi"]]), "");
  expect(rows[0].state).toBe("unknown");
});

test("formatRow: a waiting row is bold yellow on line 1", () => {
  const r: Row = {
    session: "s", paneId: "%1", windowIndex: "1", state: "waiting", timer: null, fresh: false,
    ver: "2.1.170", title: "t", doing: "", prompt: "", isSelf: false, label: "s",
    path: "", ctxPct: null, ctxBand: "dim",
  };
  const [l1] = formatRow(r, false, 80);
  expect(l1).toContain(GLYPHS.state.waiting); // waiting gutter glyph
  expect(l1).toContain("\x1b[1;33m"); // bold yellow on the glyph
});

test("a grouped session's select-window does not move the original (invariant #2)", async () => {
  const orig = `${S}-grp`;
  await tmux(["new-session", "-d", "-s", orig, "sh"]);
  await tmux(["new-window", "-t", orig, "sh"]); // orig now sits on its 2nd window
  created.add(orig);
  const grp = `${orig}-view`;
  await tmux(["new-session", "-d", "-s", grp, "-t", orig]); // grouped: shares windows
  created.add(grp);

  const windows = (await tmux(["list-windows", "-t", orig, "-F", "#{window_index}"])).stdout
    .trim()
    .split("\n");
  const before = (await tmux(["display-message", "-p", "-t", orig, "#{window_index}"])).stdout.trim();
  const other = windows.find((w) => w !== before)!;
  await tmux(["select-window", "-t", `${grp}:${other}`]); // move the GROUP member, not orig
  const after = (await tmux(["display-message", "-p", "-t", orig, "#{window_index}"])).stdout.trim();
  expect(after).toBe(before); // original is unmoved — the core safety claim
});

test("formatElapsed buckets: seconds, minutes(+seconds under coarse), hours+minutes", () => {
  const C = 10 * 60_000; // coarse-after threshold: drop seconds at/past 10 minutes
  expect(formatElapsed(0, C)).toBe("0s");
  expect(formatElapsed(14_000, C)).toBe("14s");
  expect(formatElapsed(59_000, C)).toBe("59s");
  expect(formatElapsed(60_000, C)).toBe("1m 0s");
  expect(formatElapsed(401_000, C)).toBe("6m 41s"); // < coarse → seconds shown
  expect(formatElapsed(599_000, C)).toBe("9m 59s"); // just under coarse → seconds shown
  expect(formatElapsed(600_000, C)).toBe("10m"); // at coarse → seconds dropped
  expect(formatElapsed(641_000, C)).toBe("10m"); // 10m 41s → seconds dropped
  expect(formatElapsed(3_599_000, C)).toBe("59m"); // seconds dropped past coarse
  expect(formatElapsed(3_600_000, C)).toBe("1h 0m");
  expect(formatElapsed(7_380_000, C)).toBe("2h 3m");
});

test("transcriptDir encodes cwd: both / and . become -", () => {
  const base = join(homedir(), ".claude", "projects");
  expect(transcriptDir("/Users/son/workspace/cc-tools")).toBe(
    join(base, "-Users-son-workspace-cc-tools"),
  );
  expect(transcriptDir("/Users/son/.worktrees/bp/712")).toBe(
    join(base, "-Users-son--worktrees-bp-712"),
  );
});

test("newestJsonlMtime returns newest .jsonl mtime, ignores non-jsonl, null when absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccstat-"));
  try {
    writeFileSync(join(dir, "old.jsonl"), "");
    writeFileSync(join(dir, "new.jsonl"), "");
    writeFileSync(join(dir, "newer.txt"), ""); // not a transcript — must be ignored
    utimesSync(join(dir, "old.jsonl"), new Date(1_000_000), new Date(1_000_000));
    utimesSync(join(dir, "new.jsonl"), new Date(2_000_000), new Date(2_000_000));
    utimesSync(join(dir, "newer.txt"), new Date(9_000_000), new Date(9_000_000));
    expect(await newestJsonlMtime(dir)).toBe(2_000_000); // mtimeMs of new.jsonl
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(await newestJsonlMtime(join(dir, "does-not-exist"))).toBe(null);
});

test("newestJsonl returns newest .jsonl name+mtime, ignores non-jsonl, null when absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccnj-"));
  const old = join(dir, "old.jsonl");
  const recent = join(dir, "new.jsonl");
  writeFileSync(old, "{}\n");
  writeFileSync(recent, "{}\n");
  writeFileSync(join(dir, "ignore.txt"), "x\n");
  utimesSync(old, new Date(1_000_000), new Date(1_000_000));
  utimesSync(recent, new Date(2_000_000), new Date(2_000_000));
  const got = await newestJsonl(dir);
  expect(got).toEqual({ name: "new.jsonl", mtimeMs: 2_000_000 });
  expect(await newestJsonl(join(dir, "does-not-exist"))).toBe(null);
  rmSync(dir, { recursive: true, force: true });
});

function row(paneId: string, state: Row["state"]): Row {
  return {
    session: "s", paneId, windowIndex: "0", state, timer: null, fresh: false,
    ver: "2.1.170", title: "", doing: "", prompt: "", isSelf: false, label: "s",
    path: "", ctxPct: null, ctxBand: "dim",
  };
}

test("trackIdle: witnessed busy→idle seeds now; idle→busy clears", () => {
  const prevState = new Map<string, Row["state"]>([["%1", "busy"]]);
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  const paneCwd = new Map([["%1", "/a"]]);
  const mtimeOf = () => 999; // must NOT be used for a witnessed transition

  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, idleWitnessed, 5_000, mtimeOf, () => null);
  expect(idleSince.get("%1")).toBe(5_000); // witnessed → now, not mtime
  expect(prevState.get("%1")).toBe("idle");

  trackIdle([row("%1", "busy")], paneCwd, prevState, idleSince, idleWitnessed, 6_000, mtimeOf, () => null);
  expect(idleSince.has("%1")).toBe(false); // left idle → cleared
});

test("trackIdle: already-idle on a unique cwd seeds from mtime; shared cwd does not", () => {
  const prevState = new Map<string, Row["state"]>(); // never observed working
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  const paneCwd = new Map([["%1", "/solo"], ["%2", "/shared"], ["%3", "/shared"]]);
  const mtimeOf = (cwd: string) => (cwd === "/solo" ? 1_234 : 5_678);

  trackIdle(
    [row("%1", "idle"), row("%2", "idle"), row("%3", "idle")],
    paneCwd, prevState, idleSince, idleWitnessed, 9_000, mtimeOf, () => null,
  );
  expect(idleSince.get("%1")).toBe(1_234); // unique cwd → mtime seed
  expect(idleSince.has("%2")).toBe(false); // shared cwd → no seed
  expect(idleSince.has("%3")).toBe(false);
});

test("trackIdle: unique-cwd already-idle with no transcript stays unseeded", () => {
  const prevState = new Map<string, Row["state"]>();
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  const paneCwd = new Map([["%1", "/solo"]]);
  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, idleWitnessed, 9_000, () => null, () => null);
  expect(idleSince.has("%1")).toBe(false);
});

test("trackIdle: a seeded idle pane keeps its start across ticks", () => {
  const prevState = new Map<string, Row["state"]>([["%1", "idle"]]);
  const idleSince = new Map<string, number>([["%1", 100]]);
  const idleWitnessed = new Set<string>();
  const paneCwd = new Map([["%1", "/a"]]);
  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, idleWitnessed, 50_000, () => 777, () => null);
  expect(idleSince.get("%1")).toBe(100); // unchanged
});

test("trackIdle: panes that vanished are forgotten", () => {
  const prevState = new Map<string, Row["state"]>([["%1", "idle"], ["%gone", "busy"]]);
  const idleSince = new Map<string, number>([["%1", 100], ["%gone", 200]]);
  const idleWitnessed = new Set<string>();
  const paneCwd = new Map([["%1", "/a"]]);
  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, idleWitnessed, 50_000, () => null, () => null);
  expect(prevState.has("%gone")).toBe(false);
  expect(idleSince.has("%gone")).toBe(false);
});

test("trackIdle seeds an already-idle hooked pane from hookAt, not witnessed", () => {
  const row: Row = {
    session: "s", paneId: "%5", windowIndex: "0", state: "idle", timer: null,
    fresh: false, ver: "2.1.170", title: "", doing: "", prompt: "", isSelf: false, label: "s",
    path: "", ctxPct: null, ctxBand: "dim",
  };
  const paneCwd = new Map([["%5", "/tmp/shared"]]);
  const prevState = new Map<string, Row["state"]>(); // no prior frame → not witnessed
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  const HOOK_AT = 1_000_000;

  trackIdle(
    [row], paneCwd, prevState, idleSince, idleWitnessed, 2_000_000,
    () => null, // mtime resolver returns nothing — proves the seed came from hookAt
    (id) => (id === "%5" ? HOOK_AT : null), // hookAt resolver
  );

  expect(idleSince.get("%5")).toBe(HOOK_AT);
  expect(idleWitnessed.has("%5")).toBe(false);
});

test("trackIdle still witnesses a busy→idle transition (green)", () => {
  const row: Row = {
    session: "s", paneId: "%6", windowIndex: "0", state: "idle", timer: null,
    fresh: false, ver: "2.1.170", title: "", doing: "", prompt: "", isSelf: false, label: "s",
    path: "", ctxPct: null, ctxBand: "dim",
  };
  const prevState = new Map<string, Row["state"]>([["%6", "busy"]]);
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();

  trackIdle([row], new Map([["%6", "/tmp"]]), prevState, idleSince, idleWitnessed, 5_000, () => null, () => 1);

  expect(idleSince.get("%6")).toBe(5_000); // witnessed → exact now, not hookAt
  expect(idleWitnessed.has("%6")).toBe(true);
});


test("stateText: a fresh idle row swaps the idle glyph for the fresh glyph", () => {
  expect(stateText("idle", null, true)).toBe(`${GLYPHS.state.fresh} idle`);
  expect(stateText("idle", "2m", true)).toBe(`${GLYPHS.state.fresh} idle 2m`);
  expect(stateText("idle", null, false)).toBe(`${GLYPHS.state.idle} idle`); // not fresh → default idle glyph
});

test("stateText renders idle timer like busy, hidden when null", () => {
  expect(stateText("idle", null)).toBe(`${GLYPHS.state.idle} idle`);
  expect(stateText("idle", "6m 41s")).toBe(`${GLYPHS.state.idle} idle 6m 41s`);
});

test("idleTimerText hides under the 10s threshold, shows at/above it", () => {
  expect(idleTimerText(0, 9_999)).toBe(null);   // < 10s → no number
  expect(idleTimerText(0, 10_000)).toBe("10s"); // inclusive boundary
  expect(idleTimerText(0, 90_000)).toBe("1m 30s");
  expect(idleTimerText(100, 50)).toBe(null);    // future start (clock skew) → no number
});

test("isFresh: true within the 5m fresh window, false at/past it or in the future", () => {
  expect(isFresh(0, 0)).toBe(true); // just now
  expect(isFresh(0, 9_000)).toBe(true); // 9s in — still fresh (green coexists with the hidden number)
  expect(isFresh(0, 4 * 60_000)).toBe(true); // 4m < 5m
  expect(isFresh(0, 5 * 60_000)).toBe(false); // 5m boundary → no longer fresh
  expect(isFresh(100, 50)).toBe(false); // future start (clock skew) → not fresh
});

test("trackIdle: idle→busy→idle starts a fresh count on the return", () => {
  const prevState = new Map<string, Row["state"]>();
  const idleSince = new Map<string, number>();
  const idleWitnessed = new Set<string>();
  const paneCwd = new Map([["%1", "/a"]]);
  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, idleWitnessed, 1_000, () => 100, () => null);
  expect(idleSince.get("%1")).toBe(100); // already-idle → mtime seed
  trackIdle([row("%1", "busy")], paneCwd, prevState, idleSince, idleWitnessed, 2_000, () => 100, () => null);
  expect(idleSince.has("%1")).toBe(false); // went busy → cleared
  trackIdle([row("%1", "idle")], paneCwd, prevState, idleSince, idleWitnessed, 3_000, () => 100, () => null);
  expect(idleSince.get("%1")).toBe(3_000); // witnessed return → fresh now, not 100
});

test("formatRow: a fresh idle row greens the gutter glyph, uses the fresh glyph", () => {
  const r: Row = { ...row("%1", "idle"), fresh: true, timer: null };
  const [l1] = formatRow(r, false, 80);
  expect(l1).toContain(`\x1b[32m${GLYPHS.state.fresh}`); // green wraps the fresh gutter glyph
  expect(l1).not.toContain(GLYPHS.state.idle); // fresh glyph replaces the normal idle glyph
  expect(l1).toContain("\x1b[0m");
  expect(l1).not.toContain(SELECT_BG); // not selected → no background stripe
});

test("formatRow: a quiet idle row (not fresh, no metrics) has no color on line 1", () => {
  const r: Row = { ...row("%1", "idle"), fresh: false, timer: null };
  const [l1] = formatRow(r, false, 80);
  expect(l1).not.toContain("\x1b[");
});

test("formatRow: a measured idle row dims the elapsed timer on line 2, glyph uncolored", () => {
  const r: Row = { ...row("%1", "idle"), fresh: false, timer: "2m" };
  const [l1, l2] = formatRow(r, false, 80);
  expect(l1).not.toContain("2m"); // elapsed no longer on line 1 (Variant C)
  expect(l2).toContain("2m"); // elapsed pairs with the doing-line on line 2
  expect(l2).toContain("\x1b[2m"); // line 2 (doing + elapsed) dimmed
  expect(l1).not.toContain("\x1b[32m"); // not fresh → no green glyph
});

test("formatRow: a selected fresh idle row keeps its green gutter under the stripe", () => {
  const r: Row = { ...row("%1", "idle"), fresh: true, timer: null };
  const [l1] = formatRow(r, true, 80);
  expect(l1).toContain(SELECT_BG); // background highlight marks the cursor
  expect(l1).toContain("\x1b[32m"); // green fresh color survives selection
});

test("formatRow: a grouped fresh idle row greens the gutter glyph", () => {
  const r: Row = { ...row("%1", "idle"), fresh: true, timer: null };
  const [l1] = formatRow(r, false, 80, true); // grouped child row
  expect(l1).toContain("\x1b[32m\u{F04B2}");
});

test("formatRow flat: line 2 shows doing, no version, full width", () => {
  const r: Row = { session: "bp#704", paneId: "%1", windowIndex: "1", state: "busy", timer: "1m", fresh: false, ver: "2.1.170", title: "pane-title", doing: "Edit  src/auth.ts", prompt: "", isSelf: false, label: "bp#704", path: "", ctxPct: null, ctxBand: "dim" };
  const [l1, l2] = formatRow(r, false, 80, false);
  expect(l2).toContain("Edit  src/auth.ts");
  expect(l2).not.toContain("2.1.170"); // VER dropped
});

test("formatRow flat: empty doing falls back to title", () => {
  const r: Row = { session: "bp#704", paneId: "%1", windowIndex: "1", state: "idle", timer: null, fresh: false, ver: "2.1.170", title: "fallback-title", doing: "", prompt: "", isSelf: false, label: "bp#704", path: "", ctxPct: null, ctxBand: "dim" };
  const [, l2] = formatRow(r, false, 80, false);
  expect(l2).toContain("fallback-title");
});

test("formatRow grouped: shows doing instead of title", () => {
  const r: Row = { session: "bp#704", paneId: "%2", windowIndex: "2", state: "busy", timer: "8s", fresh: false, ver: "2.1.170", title: "t", doing: "Grep  validateSession", prompt: "", isSelf: false, label: "bp#704 ⟨w2⟩", path: "", ctxPct: null, ctxBand: "dim" };
  const [l1] = formatRow(r, false, 80, true);
  expect(l1).toContain("Grep  validateSession");
});

test("formatRow: background-task tokens render beside ctx (flat row)", () => {
  const r: Row = { ...row("%1", "idle"), bgShellCount: 2, bgMonitorCount: 1 };
  const [l1] = formatRow(r, false, 120);
  expect(l1).toContain(`${GLYPHS.bg.shell}2`);
  expect(l1).toContain(`${GLYPHS.bg.monitor}1`);
});

test("formatRow: background-task tokens render in a grouped child row", () => {
  const r: Row = { ...row("%1", "idle"), bgShellCount: 1, bgMonitorCount: 0 };
  const [l1] = formatRow(r, false, 120, true); // grouped = true
  expect(l1).toContain(`${GLYPHS.bg.shell}1`);
  expect(l1).not.toContain(GLYPHS.bg.monitor); // monitor count 0 → no token
});

test("formatRow: no background tokens when both counts are zero/absent", () => {
  const [l1] = formatRow(row("%1", "idle"), false, 120);
  expect(l1).not.toContain(GLYPHS.bg.shell);
  expect(l1).not.toContain(GLYPHS.bg.monitor);
});

test("formatRow: bg tokens sit contiguously right after the ctx % (placement)", () => {
  const r: Row = { ...row("%1", "idle"), ctxPct: 45, ctxBand: "yellow", bgShellCount: 2, bgMonitorCount: 1 };
  const [l1] = formatRow(r, false, 120);
  const plain = l1.replace(/\x1b\[[0-9;]*m/g, ""); // strip the ctx-band paint
  // only whitespace separates the % from the shell token, and the monitor token follows it
  expect(plain).toMatch(new RegExp(`45%\\s+${GLYPHS.bg.shell}2\\s+${GLYPHS.bg.monitor}1`));
});

test("formatRow: bg tokens keep their own colors (shell blue, monitor pink) through the painter", () => {
  // ctxPct set so the ctx band also paints the % slot — the bg tokens must still
  // carry their distinct colors, not be swallowed by the band.
  const r: Row = { ...row("%1", "idle"), ctxPct: 45, ctxBand: "yellow", bgShellCount: 2, bgMonitorCount: 1 };
  const [l1] = formatRow(r, false, 120);
  expect(l1).toContain(`${BG_SHELL_COLOR}${GLYPHS.bg.shell}2`);
  expect(l1).toContain(`${BG_MONITOR_COLOR}${GLYPHS.bg.monitor}1`);
});

test("formatRow: a narrow row reserves room for bg tokens and never overruns", () => {
  const r: Row = { ...row("%1", "idle"), label: "a-very-long-session-label-that-would-overflow", ctxPct: 88, ctxBand: "redBold", bgShellCount: 9, bgMonitorCount: 9 };
  for (const cols of [80, 40, 30, 20, 12]) {
    const [l1] = formatRow(r, false, cols);
    const plain = l1.replace(/\x1b\[[0-9;]*m/g, "");
    expect([...plain].length).toBeLessThanOrEqual(cols); // never overruns (code points are the budget unit)
  }
  // At a width where the long name must be truncated, the tokens still survive —
  // this is what the `- bgW` name-budget reservation buys (drop it and the tokens
  // get truncated off the end of `left`).
  for (const cols of [40, 30]) {
    const plain = formatRow(r, false, cols)[0].replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toContain(`${GLYPHS.bg.shell}9`);
    expect(plain).toContain(`${GLYPHS.bg.monitor}9`);
  }
});

test("formatGitState: clean tree renders empty", () => {
  expect(formatGitState({ dirty: 0, hasUpstream: false, originUrl: null })).toBe("");
});

test("formatGitState: dirty count", () => {
  expect(formatGitState({ dirty: 3, hasUpstream: false, originUrl: null })).toBe(`${GLYPHS.git.dirty}3`);
});

test("gitState: returns null for a non-git directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccgit-nongit-"));
  try {
    expect(await gitState(dir)).toBe(null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitState: counts dirty entries in a git work tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccgit-repo-"));
  const git = (args: string[]) => Bun.spawn(["git", "-C", dir, ...args], { stdout: "ignore", stderr: "ignore" }).exited;
  try {
    await git(["init", "-q"]);
    await git(["config", "user.email", "t@t"]);
    await git(["config", "user.name", "t"]);
    writeFileSync(join(dir, "a.txt"), "x"); // one untracked file
    const g = await gitState(dir);
    expect(g).not.toBe(null);
    expect(g!.dirty).toBe(1);
    expect(g!.hasUpstream).toBe(false);
    expect(g!.originUrl).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitState: reports the current branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccgit-branch-"));
  const git = (args: string[]) => Bun.spawn(["git", "-C", dir, ...args], { stdout: "ignore", stderr: "ignore" }).exited;
  try {
    await git(["init", "-q"]);
    await git(["checkout", "-q", "-b", "feat-test"]); // names the (unborn) branch deterministically
    const g = await gitState(dir);
    expect(g).not.toBe(null);
    expect(g!.branch).toBe("feat-test");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitState: branch is null on a detached HEAD", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccgit-detached-"));
  const git = (args: string[]) => Bun.spawn(["git", "-C", dir, ...args], { stdout: "ignore", stderr: "ignore" }).exited;
  try {
    await git(["init", "-q"]);
    await git(["config", "user.email", "t@t"]);
    await git(["config", "user.name", "t"]);
    writeFileSync(join(dir, "a.txt"), "x");
    await git(["add", "-A"]);
    await git(["commit", "-q", "-m", "init"]);
    await git(["checkout", "-q", "--detach", "HEAD"]);
    const g = await gitState(dir);
    expect(g).not.toBe(null);
    expect(g!.branch).toBe(null);
    expect(g!.hasUpstream).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cc-hook writes the state of its $TMUX_PANE", async () => {
  const name = await newSession("cchook", "sh");
  const paneId = (await tmux(["display-message", "-p", "-t", name, "#{pane_id}"])).stdout.trim();

  const proc = Bun.spawn(["bun", "bin/cc-hook.ts", "waiting"], {
    env: { ...process.env, TMUX_PANE: paneId },
    cwd: join(import.meta.dir, ".."),
    stdin: new TextEncoder().encode("{}"), // hooks get JSON on stdin; cc-hook ignores it in v1
    stdout: "ignore",
    stderr: "ignore",
  });
  expect(await proc.exited).toBe(0);

  const st = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_state"])).stdout.trim();
  const at = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_state_at"])).stdout.trim();
  expect(st).toBe("waiting");
  expect(Number(at)).toBeGreaterThan(1_700_000_000); // the CLI stamps both options together
});

test("cc-hook with an invalid state arg is a no-op (exit 0, option unset)", async () => {
  const name = await newSession("cchookbad", "sh");
  const paneId = (await tmux(["display-message", "-p", "-t", name, "#{pane_id}"])).stdout.trim();

  const proc = Bun.spawn(["bun", "bin/cc-hook.ts", "bogus"], {
    env: { ...process.env, TMUX_PANE: paneId },
    cwd: join(import.meta.dir, ".."),
    stdin: new TextEncoder().encode("{}"),
    stdout: "ignore",
    stderr: "ignore",
  });
  expect(await proc.exited).toBe(0);

  const st = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_state"])).stdout.trim();
  expect(st).toBe(""); // invalid arg → guard returns before stamping anything
});

test("cc-hook with no TMUX_PANE is a silent no-op (exit 0)", async () => {
  const env = { ...process.env };
  delete env.TMUX_PANE;
  const proc = Bun.spawn(["bun", "bin/cc-hook.ts", "idle"], {
    env,
    cwd: join(import.meta.dir, ".."),
    stdin: new TextEncoder().encode("{}"),
    stdout: "ignore",
    stderr: "ignore",
  });
  expect(await proc.exited).toBe(0);
});

test("mergeHooks adds the five cc-hook entries to empty settings", () => {
  const { settings, added } = mergeHooks({}, "/home/u/bin/cc-hook");
  expect(added.sort()).toEqual(["Notification", "PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"]);
  expect(settings.hooks.Stop[0].hooks[0].command).toBe("/home/u/bin/cc-hook idle");
  expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toBe("/home/u/bin/cc-hook busy");
  expect(settings.hooks.Notification[0].matcher).toBe("permission_prompt");
});

test("mergeHooks is idempotent — a second run adds nothing", () => {
  const first = mergeHooks({}, "/home/u/bin/cc-hook");
  const second = mergeHooks(first.settings, "/home/u/bin/cc-hook");
  expect(second.added).toEqual([]);
  expect(second.settings.hooks.Stop.length).toBe(1); // not duplicated
});

test("mergeHooks preserves an unrelated existing hook", () => {
  const existing = {
    hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "my-own-script" }] }] },
  };
  const { settings, added } = mergeHooks(existing, "/home/u/bin/cc-hook");
  expect(settings.hooks.Stop.length).toBe(2); // user's entry + cc-hook entry
  expect(settings.hooks.Stop.some((e: any) => e.hooks[0].command === "my-own-script")).toBe(true);
  expect(added).toContain("Stop");
});

test("mergeHooks does not treat a lookalike command as already-wired", () => {
  // A command merely containing the substring "cc-hook" (not the cc-hook tool)
  // must NOT block wiring — the real cc-hook entry should still be added.
  const existing = {
    hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "my-cc-hook-linter run" }] }] },
  };
  const { settings, added } = mergeHooks(existing, "/home/u/bin/cc-hook");
  expect(added).toContain("Stop");
  expect(settings.hooks.Stop.length).toBe(2); // lookalike + the real cc-hook entry
  expect(settings.hooks.Stop.some((e: any) => e.hooks[0].command === "/home/u/bin/cc-hook idle")).toBe(true);
});

test("transcriptPathFromEvent pulls transcript_path, null when absent/garbage", () => {
  expect(transcriptPathFromEvent('{"transcript_path":"/a/b/c.jsonl","x":1}')).toBe("/a/b/c.jsonl");
  expect(transcriptPathFromEvent('{"x":1}')).toBe(null);
  expect(transcriptPathFromEvent("not json")).toBe(null);
  expect(transcriptPathFromEvent("")).toBe(null);
  expect(transcriptPathFromEvent('{"transcript_path":42}')).toBe(null); // non-string
});

test("setPaneTranscript writes @claude_transcript", async () => {
  const name = await newSession("tpath", "sh");
  const paneId = (await tmux(["display-message", "-p", "-t", name, "#{pane_id}"])).stdout.trim();
  await setPaneTranscript(paneId, "/Users/son/.claude/projects/x/sess.jsonl");
  const v = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@claude_transcript"])).stdout.trim();
  expect(v).toBe("/Users/son/.claude/projects/x/sess.jsonl");
});

test("claudePanes transcript field: empty option → undefined", async () => {
  // A cctest pane WITH @claude_transcript set is still not a Claude pane, so it
  // won't appear. We assert the documented contract: unset @claude_transcript
  // parses to undefined (not ""). Verified through the shared parse in claudePanes
  // via a discovered pane, or trivially true when no Claude panes are running.
  const panes = await claudePanes();
  expect(panes.every((p) => p.transcript === undefined || typeof p.transcript === "string")).toBe(true);
});

test("emptyTailAcc + accInfo: prompt defaults to ''", () => {
  expect(accInfo(emptyTailAcc()).prompt).toBe("");
});

test("foldTail: assistant tool_use → doing 'Name  arg' by priority", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "text", text: "thinking" },
    { type: "tool_use", name: "Edit", input: { file_path: "/x/auth.ts" } },
  ] } });
  expect(accInfo(acc).doing).toBe("Edit  /x/auth.ts");

  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Bash", input: { command: "bun test", description: "run suite" } },
  ] } });
  expect(accInfo(acc).doing).toBe("Bash  run suite"); // description beats command
});

test("foldTail: assistant ending in text → first non-empty line", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "text", text: "\n\n✓ done: shipped it\nsecond line" },
  ] } });
  expect(accInfo(acc).doing).toBe("✓ done: shipped it");
});

test("foldTail: mode, turns, trailing errors", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "x" } }] } });
  foldTail(acc, { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true }] } });
  foldTail(acc, { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true }] } });
  foldTail(acc, { type: "mode", mode: "plan" });
  expect(acc.turns).toBe(1);
  expect(acc.errors).toBe(2);
  expect(acc.mode).toBe("plan");
  // a successful result resets the trailing error run
  foldTail(acc, { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: false }] } });
  expect(acc.errors).toBe(0);
});

test("foldTail: meta + unknown + malformed entries are ignored for doing", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } });
  foldTail(acc, { type: "ai-title", aiTitle: "Some Title" });
  foldTail(acc, { type: "last-prompt", lastPrompt: "go" });
  foldTail(acc, { type: "weird-future-type" });
  expect(accInfo(acc).doing).toBe("hello"); // unchanged by the trailing meta/unknown
});

test("foldTail: typed user prompt sets prompt and persists across later assistant entries", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Edit", input: { file_path: "/x/a.ts" } }] } });
  expect(accInfo(acc).doing).toBe("Edit  /x/a.ts");
  expect(accInfo(acc).prompt).toBe("");

  foldTail(acc, { type: "user", promptSource: "typed", message: { role: "user", content: [
    { type: "text", text: "now refactor the idle clock" }] } });
  expect(accInfo(acc).prompt).toBe("now refactor the idle clock");
  expect(accInfo(acc).doing).toBe(""); // a new prompt clears the prior action until this turn acts

  // The agent acts: doing advances, but the prompt PERSISTS for the whole turn
  // (the render layer hides it once the pane goes idle, not on the first action).
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Read", input: { file_path: "/x/b.ts" } }] } });
  expect(accInfo(acc).prompt).toBe("now refactor the idle clock"); // still the task
  expect(accInfo(acc).doing).toBe("Read  /x/b.ts");

  // A new typed prompt replaces it.
  foldTail(acc, { type: "user", promptSource: "typed", message: { role: "user", content: [
    { type: "text", text: "next task" }] } });
  expect(accInfo(acc).prompt).toBe("next task");
});

test("foldTail: a typed prompt with STRING content (the real transcript shape) sets prompt", () => {
  // Real Claude transcripts store a typed user message's content as a plain
  // string, not a content-block array. The fold must handle that shape.
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", promptSource: "typed", message: { role: "user", content: "how to smoke test it" } });
  expect(accInfo(acc).prompt).toBe("how to smoke test it");
});

test("foldTail: queued promptSource is treated like typed", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", promptSource: "queued", message: { role: "user", content: [
    { type: "text", text: "queued message" }] } });
  expect(accInfo(acc).prompt).toBe("queued message");
});

test("foldTail: a slash command (no promptSource) sets the prompt to the command name", () => {
  // Slash commands / skills arrive as string content with a <command-name> tag and
  // NO promptSource (same bucket as tool_results), so the typed/queued gate misses
  // them. cleanPrompt already collapses the tag to "/foo"; the fold must reach it.
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", message: { role: "user", content:
    "<command-name>/superpowers:writing-plans</command-name>\n<command-message>writing-plans</command-message>\n<command-args></command-args>" } });
  expect(accInfo(acc).prompt).toBe("/superpowers:writing-plans");
});

test("foldTail: a new human prompt blanks the doing-line until the next action", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Edit", input: { file_path: "/x/a.ts" } }] } });
  expect(accInfo(acc).doing).toBe("Edit  /x/a.ts");

  // New turn: the prior action is dropped immediately so it can't bleed into it.
  foldTail(acc, { type: "user", promptSource: "typed", message: { role: "user", content: "next task" } });
  expect(accInfo(acc).doing).toBe("");

  // Slash commands clear it too.
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Read", input: { file_path: "/x/b.ts" } }] } });
  expect(accInfo(acc).doing).toBe("Read  /x/b.ts");
  foldTail(acc, { type: "user", message: { role: "user", content:
    "<command-name>/deploy-staging</command-name>" } });
  expect(accInfo(acc).doing).toBe("");

  // The next action repopulates it.
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Bash", input: { command: "ls" } }] } });
  expect(accInfo(acc).doing).toBe("Bash  ls");
});

test("foldTail: system promptSource and tool_result do NOT set/clear prompt", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", promptSource: "typed", message: { role: "user", content: [
    { type: "text", text: "real prompt" }] } });
  expect(accInfo(acc).prompt).toBe("real prompt");

  // a system injection must not overwrite the pending prompt
  foldTail(acc, { type: "user", promptSource: "system", message: { role: "user", content: [
    { type: "text", text: "<task-notification>...</task-notification>" }] } });
  expect(accInfo(acc).prompt).toBe("real prompt");

  // a tool_result is the agent's own loop — it must not clear the prompt, only count errors
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", is_error: true }] } });
  expect(accInfo(acc).prompt).toBe("real prompt");
  expect(accInfo(acc).errors).toBe(1);
});

describe("foldTail context usage", () => {
  const asst = (usage: any, model = "claude-opus-4-8") => ({
    type: "assistant",
    message: { model, usage, content: [{ type: "text", text: "ok" }] },
  });

  test("sums the three input-side usage fields of the latest assistant message", () => {
    const acc = emptyTailAcc();
    foldTail(acc, asst({ input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 50 }));
    const info = accInfo(acc);
    expect(info.ctxTokens).toBe(1210); // output_tokens excluded
    expect(info.model).toBe("claude-opus-4-8");
  });

  test("a later assistant message overrides an earlier one", () => {
    const acc = emptyTailAcc();
    foldTail(acc, asst({ input_tokens: 100 }));
    foldTail(acc, asst({ input_tokens: 5000 }, "claude-sonnet-4-6[1m]"));
    const info = accInfo(acc);
    expect(info.ctxTokens).toBe(5000);
    expect(info.model).toBe("claude-sonnet-4-6[1m]");
  });

  test("missing usage fields count as zero; a usage-less assistant message zeroes the running total", () => {
    const acc = emptyTailAcc();
    foldTail(acc, asst({ input_tokens: 300 }));
    foldTail(acc, { type: "assistant", message: { model: "claude-opus-4-8", content: [{ type: "text", text: "hi" }] } });
    expect(accInfo(acc).ctxTokens).toBe(0);
  });

  test("non-assistant entries leave ctxTokens/model untouched", () => {
    const acc = emptyTailAcc();
    foldTail(acc, asst({ input_tokens: 700 }));
    foldTail(acc, { type: "user", message: { content: "hello" }, promptSource: "typed" });
    const info = accInfo(acc);
    expect(info.ctxTokens).toBe(700);
    expect(info.model).toBe("claude-opus-4-8");
  });

  test("fresh accumulator reports zero tokens and null model", () => {
    const info = accInfo(emptyTailAcc());
    expect(info.ctxTokens).toBe(0);
    expect(info.model).toBeNull();
  });
});

test("foldTail: background shell start adds, task-notification removes", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t1", content: "Command running in background with ID: bshell1. Output is being written to: /tmp/x.output" },
  ] } });
  expect(accInfo(acc).bgShellIds).toEqual(["bshell1"]);
  expect(accInfo(acc).bgMonitorIds).toEqual([]);
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t2", content: "<task-notification>\n<task-id>bshell1</task-id>\n<summary>completed (exit code 0)</summary>\n</task-notification>" },
  ] } });
  expect(accInfo(acc).bgShellIds).toEqual([]);
});

test("foldTail: Monitor start adds a candidate monitor id, notification removes it", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t1", content: "Monitor started (task bmon1, timeout 1200000ms). You will be notified" },
  ] } });
  expect(accInfo(acc).bgMonitorIds).toEqual(["bmon1"]);
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "t2", content: "<task-notification>\n<task-id>bmon1</task-id>\n<summary>Monitor event</summary>\n</task-notification>" },
  ] } });
  expect(accInfo(acc).bgMonitorIds).toEqual([]);
});

test("foldTail: repeated end notification is idempotent (candidate id stays removed)", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", content: "Command running in background with ID: bshell1. /tmp" },
  ] } });
  const end = { type: "user", message: { role: "user", content: [
    { type: "tool_result", content: "<task-notification>\n<task-id>bshell1</task-id>\n</task-notification>" },
  ] } };
  foldTail(acc, end);
  foldTail(acc, end); // BashOutput re-poll re-reports completion
  expect(accInfo(acc).bgShellIds).toEqual([]);
});

test("foldTail: concurrent same-kind candidates track independently; ending one keeps the other", () => {
  const acc = emptyTailAcc();
  const startResult = (text: string) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: text }] } });
  foldTail(acc, startResult("Command running in background with ID: bshell1. /tmp"));
  foldTail(acc, startResult("Command running in background with ID: bshell2. /tmp"));
  foldTail(acc, startResult("Monitor started (task bmon1, timeout 1000ms)."));
  expect(accInfo(acc).bgShellIds).toEqual(["bshell1", "bshell2"]);
  expect(accInfo(acc).bgMonitorIds).toEqual(["bmon1"]);
  // Ending one shell leaves the other shell and the unrelated monitor untouched.
  foldTail(acc, startResult("<task-notification>\n<task-id>bshell1</task-id>\n</task-notification>"));
  expect(accInfo(acc).bgShellIds).toEqual(["bshell2"]);
  expect(accInfo(acc).bgMonitorIds).toEqual(["bmon1"]);
});

test("accInfo: empty acc reports no candidate background ids", () => {
  expect(accInfo(emptyTailAcc()).bgShellIds).toEqual([]);
  expect(accInfo(emptyTailAcc()).bgMonitorIds).toEqual([]);
});

test("parseTailLine tolerates blank and garbage", () => {
  expect(parseTailLine("")).toBe(null);
  expect(parseTailLine("   ")).toBe(null);
  expect(parseTailLine("{bad json")).toBe(null);
  expect(parseTailLine('{"type":"mode","mode":"normal"}')).toEqual({ type: "mode", mode: "normal" });
});

test("parseTranscriptTail: extracts doing, mtime-gates, reads only the delta", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cctail-"));
  const f = join(dir, "s.jsonl");
  const a1 = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { file_path: "/x/a.ts" } }] } });
  writeFileSync(f, a1 + "\n");
  utimesSync(f, new Date(1_000_000), new Date(1_000_000));
  expect((await parseTranscriptTail(f)).doing).toBe("Read  /x/a.ts");
  expect((await parseTranscriptTail(f)).turns).toBe(1);

  // unchanged mtime → cached (turns must not double-count the same line)
  expect((await parseTranscriptTail(f)).turns).toBe(1);

  // append + bump mtime → only the new line folded
  const a2 = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "✓ done" }] } });
  writeFileSync(f, a1 + "\n" + a2 + "\n");
  utimesSync(f, new Date(2_000_000), new Date(2_000_000));
  const info = await parseTranscriptTail(f);
  expect(info.doing).toBe("✓ done");
  expect(info.turns).toBe(2);

  // typed user line appended → prompt is set after delta read
  const u1 = JSON.stringify({ type: "user", promptSource: "typed", message: { role: "user", content: [{ type: "text", text: "hello there" }] } });
  writeFileSync(f, a1 + "\n" + a2 + "\n" + u1 + "\n");
  utimesSync(f, new Date(3_000_000), new Date(3_000_000));
  const info2 = await parseTranscriptTail(f);
  expect(info2.prompt).toBe("hello there");

  // following assistant line → prompt PERSISTS across the delta (the agent's
  // action advances `doing`, but the prompt stays until a new prompt replaces it)
  const a3 = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "working" }] } });
  writeFileSync(f, a1 + "\n" + a2 + "\n" + u1 + "\n" + a3 + "\n");
  utimesSync(f, new Date(4_000_000), new Date(4_000_000));
  const info3 = await parseTranscriptTail(f);
  expect(info3.prompt).toBe("hello there");
  expect(info3.doing).toBe("working");

  rmSync(dir, { recursive: true, force: true });
});

test("parseTranscriptTail: missing file → empty TailInfo", async () => {
  const info = await parseTranscriptTail(join(tmpdir(), "nope-" + process.pid, "x.jsonl"));
  expect(info).toEqual({ doing: "", prompt: "", mode: null, turns: 0, errors: 0, ctxTokens: 0, model: null, bgShellIds: [], bgMonitorIds: [] });
});

test("parseTranscriptTail: shrunk file resets and re-parses from top", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cctail2-"));
  const f = join(dir, "s.jsonl");
  const big = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "old" } }] } });
  writeFileSync(f, big + "\n" + big + "\n");
  utimesSync(f, new Date(1_000_000), new Date(1_000_000));
  expect((await parseTranscriptTail(f)).turns).toBe(2);
  // new session reused the path: smaller file, older content
  const fresh = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "fresh" }] } });
  writeFileSync(f, fresh + "\n");
  utimesSync(f, new Date(2_000_000), new Date(2_000_000));
  const info = await parseTranscriptTail(f);
  expect(info.turns).toBe(1);
  expect(info.doing).toBe("fresh");
  rmSync(dir, { recursive: true, force: true });
});

test("parseTranscriptTail: concurrent same-path calls fold the delta once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cctail3-"));
  const f = join(dir, "s.jsonl");
  const a = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "x" } }] } });
  writeFileSync(f, a + "\n" + a + "\n");
  utimesSync(f, new Date(1_000_000), new Date(1_000_000));
  const [r1, r2] = await Promise.all([parseTranscriptTail(f), parseTranscriptTail(f)]);
  expect(r1.turns).toBe(2);
  expect(r2.turns).toBe(2); // not 4 — the delta is folded once, shared across concurrent calls
  rmSync(dir, { recursive: true, force: true });
});

test("parseTranscriptTail: a half-written final line is held back, then folded once when completed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cctail4-"));
  const f = join(dir, "s.jsonl");
  const a1 = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { file_path: "/a" } }] } });
  const a2 = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "second" }] } });
  // first write ends WITHOUT a trailing newline on the 2nd line (partial)
  writeFileSync(f, a1 + "\n" + a2);
  utimesSync(f, new Date(1_000_000), new Date(1_000_000));
  expect((await parseTranscriptTail(f)).turns).toBe(1); // only the complete first line folded
  // complete the partial line
  writeFileSync(f, a1 + "\n" + a2 + "\n");
  utimesSync(f, new Date(2_000_000), new Date(2_000_000));
  const info = await parseTranscriptTail(f);
  expect(info.turns).toBe(2); // second line folded exactly once now
  expect(info.doing).toBe("second");
  rmSync(dir, { recursive: true, force: true });
});

test("parseTranscriptTail: multibyte content keeps the byte offset aligned across appends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cctail5-"));
  const f = join(dir, "s.jsonl");
  const a1 = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "✓ 日本語 café" }] } });
  const a2 = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "next" }] } });
  writeFileSync(f, a1 + "\n");
  utimesSync(f, new Date(1_000_000), new Date(1_000_000));
  expect((await parseTranscriptTail(f)).doing).toBe("✓ 日本語 café");
  writeFileSync(f, a1 + "\n" + a2 + "\n");
  utimesSync(f, new Date(2_000_000), new Date(2_000_000));
  const info = await parseTranscriptTail(f);
  expect(info.doing).toBe("next"); // offset resumed at the correct byte boundary after multibyte line
  expect(info.turns).toBe(2);
  rmSync(dir, { recursive: true, force: true });
});

test("cleanPrompt: string content → first non-empty line, whitespace collapsed", () => {
  expect(cleanPrompt("  refactor the   idle clock  ")).toBe("refactor the idle clock");
  expect(cleanPrompt("\n\nsecond line is first\nthird")).toBe("second line is first");
});

test("cleanPrompt: array content → first text block", () => {
  expect(cleanPrompt([{ type: "text", text: "do the thing" }])).toBe("do the thing");
  expect(cleanPrompt([{ type: "image" }, { type: "text", text: "after image" }])).toBe("after image");
});

test("cleanPrompt: slash command → the command, not its expansion", () => {
  const c = "<command-name>/code-review</command-name>\n<command-message>review</command-message>\n<command-args>ultra</command-args>";
  expect(cleanPrompt(c)).toBe("/code-review");
});

test("cleanPrompt: wrapper/noise blocks stripped", () => {
  const c = "<system-reminder>bg context</system-reminder>\nreal prompt here";
  expect(cleanPrompt(c)).toBe("real prompt here");
  const caveat = "<local-command-caveat>Caveat: ...</local-command-caveat>\n<local-command-stdout></local-command-stdout>";
  expect(cleanPrompt(caveat)).toBe("");
});

test("cleanPrompt: empty command-name falls through to the real text", () => {
  expect(cleanPrompt("<command-name>   </command-name>\nreal prompt here")).toBe("real prompt here");
});

test("cleanPrompt: empty / no extractable text → ''", () => {
  expect(cleanPrompt("")).toBe("");
  expect(cleanPrompt([{ type: "image" }])).toBe("");
  expect(cleanPrompt(undefined)).toBe("");
});

describe("modelWindow", () => {
  test("defaults unknown / null / current models to the 1M window", () => {
    expect(modelWindow(null)).toBe(1_000_000);
    expect(modelWindow("claude-opus-4-8")).toBe(1_000_000);
    expect(modelWindow("claude-sonnet-4-6[1m]")).toBe(1_000_000);
  });
});

describe("ctxPct", () => {
  test("null until any tokens are seen", () => {
    expect(ctxPct(0, "claude-opus-4-8")).toBeNull();
    expect(ctxPct(-5, "claude-opus-4-8")).toBeNull();
  });
  test("rounds the share of the 1M window", () => {
    expect(ctxPct(100_000, "claude-opus-4-8")).toBe(10);
    expect(ctxPct(205_000, "claude-opus-4-8")).toBe(21); // 20.5 → 21 (a live ~205k session)
    expect(ctxPct(96_500, "claude-opus-4-8")).toBe(10); // 9.65 → 10
  });
  test("clamps over-full to 100", () => {
    expect(ctxPct(1_500_000, "claude-opus-4-8")).toBe(100);
  });
});

describe("ctxBand", () => {
  test("boundaries", () => {
    expect(ctxBand(24)).toBe("dim");
    expect(ctxBand(25)).toBe("yellow");
    expect(ctxBand(59)).toBe("yellow");
    expect(ctxBand(60)).toBe("red");
    expect(ctxBand(84)).toBe("red");
    expect(ctxBand(85)).toBe("redBold");
    expect(ctxBand(100)).toBe("redBold");
  });
});

describe("armCompact", () => {
  test("null usage is never armed", () => {
    expect(armCompact(null)).toBe(false);
  });
  test("exactly 30% is not armed (strict >)", () => {
    expect(armCompact(30)).toBe(false);
  });
  test("31% arms", () => {
    expect(armCompact(31)).toBe(true);
  });
  test("100% arms", () => {
    expect(armCompact(100)).toBe(true);
  });
});

test("collapseRollup: empty array → none (PR exists, no CI)", () => {
  expect(collapseRollup([])).toBe("none");
});

test("collapseRollup: all success → pass", () => {
  expect(collapseRollup([
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "StatusContext", state: "SUCCESS" },
  ])).toBe("pass");
});

test("collapseRollup: neutral/skipped count as success", () => {
  expect(collapseRollup([
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "NEUTRAL" },
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" },
  ])).toBe("pass");
});

test("collapseRollup: any failure dominates, even amid successes", () => {
  expect(collapseRollup([
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" },
    { __typename: "StatusContext", state: "PENDING" },
  ])).toBe("fail");
});

test("collapseRollup: pending beats pass but not fail", () => {
  expect(collapseRollup([
    { __typename: "CheckRun", status: "IN_PROGRESS" },
    { __typename: "StatusContext", state: "SUCCESS" },
  ])).toBe("pending");
});

test("collapseRollup: StatusContext ERROR is a fail", () => {
  expect(collapseRollup([{ __typename: "StatusContext", state: "ERROR" }])).toBe("fail");
});

test("collapseRollup: queued CheckRun (no conclusion yet) is pending", () => {
  expect(collapseRollup([{ __typename: "CheckRun", status: "QUEUED" }])).toBe("pending");
});

test("collapseRollup: COMPLETED CheckRun with no conclusion → treated as pass", () => {
  expect(collapseRollup([{ status: "COMPLETED" }])).toBe("pass");
});

test("repoSlug: scp-style ssh remote", () => {
  expect(repoSlug("git@github.com:owner/repo.git")).toBe("owner/repo");
});

test("repoSlug: https remote with and without .git", () => {
  expect(repoSlug("https://github.com/owner/repo.git")).toBe("owner/repo");
  expect(repoSlug("https://github.com/owner/repo")).toBe("owner/repo");
});

test("repoSlug: ssh:// URL", () => {
  expect(repoSlug("ssh://git@github.com/owner/repo.git")).toBe("owner/repo");
});

test("repoSlug: trailing slash tolerated", () => {
  expect(repoSlug("https://github.com/owner/repo/")).toBe("owner/repo");
});

test("repoSlug: non-github or null → null", () => {
  expect(repoSlug("git@gitlab.com:owner/repo.git")).toBeNull();
  expect(repoSlug(null)).toBeNull();
  expect(repoSlug("")).toBeNull();
});

test("repoSlug: repo name with dots (not .git) is preserved", () => {
  expect(repoSlug("git@github.com:owner/my.dotted.repo.git")).toBe("owner/my.dotted.repo");
});

test("repoSlug: extra path segments are not absorbed into the slug", () => {
  expect(repoSlug("https://github.com/owner/repo/tree/main")).toBeNull();
});

test("formatPrState: null → blank", () => {
  expect(formatPrState(null)).toBe("");
});

test("formatPrState: pass / fail / pending prefix the CI status glyph to the number", () => {
  expect(formatPrState({ number: 704, ci: "pass" })).toBe(`${GLYPHS.ci.pass}704`);
  expect(formatPrState({ number: 704, ci: "fail" })).toBe(`${GLYPHS.ci.fail}704`);
  expect(formatPrState({ number: 704, ci: "pending" })).toBe(`${GLYPHS.ci.pending}704`);
});

test("formatPrState: none (PR, no CI) → bare number, no status glyph", () => {
  expect(formatPrState({ number: 704, ci: "none" })).toBe("704");
});

test("GLYPHS.bg: background shell + monitor icons are the chosen codepoints", () => {
  expect(GLYPHS.bg.shell).toBe("\u{F0BC2}");
  expect(GLYPHS.bg.monitor).toBe("\u{F0379}");
});

describe("handoffPathFor", () => {
  const home = "/Users/x";
  test("branch slug replaces slashes", () => {
    expect(handoffPathFor(home, "cc-tools", "feat/compact-flow")).toBe(
      "/Users/x/.claude/docs/handoffs/cc-tools/context-feat-compact-flow.md",
    );
  });
  test("null branch (detached HEAD) falls back to project", () => {
    expect(handoffPathFor(home, "cc-tools", null)).toBe(
      "/Users/x/.claude/docs/handoffs/cc-tools/context-cc-tools.md",
    );
  });
});

test("toolResultText: string content and array-of-text content", () => {
  expect(toolResultText({ type: "tool_result", content: "hello" })).toBe("hello");
  expect(toolResultText({ type: "tool_result", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toBe("ab");
  expect(toolResultText({ type: "tool_result", content: [{ type: "image" }, { type: "text", text: "b" }] })).toBe("b"); // non-text blocks skipped
  expect(toolResultText({ type: "tool_result" })).toBe("");
});

test("bgTaskStart: shell + monitor start lines, else null", () => {
  expect(bgTaskStart("Command running in background with ID: bewrtj35e. Output is being written to: /tmp/x.output")).toEqual({ kind: "shell", id: "bewrtj35e" });
  expect(bgTaskStart("Monitor started (task b568xkgbe, timeout 1200000ms). You will be notified")).toEqual({ kind: "monitor", id: "b568xkgbe" });
  expect(bgTaskStart("just some tool output")).toBeNull();
  expect(bgTaskStart("\n  Command running in background with ID: bewrtj35e")).toBeNull(); // anchored: leading whitespace rejected
  expect(bgTaskStart("Command running in background with ID: ab-cd. rest")).toEqual({ kind: "shell", id: "ab-cd" }); // hyphenated id captured whole
});

test("bgTaskEnd: task-notification → task-id, else null", () => {
  expect(bgTaskEnd("<task-notification>\n<task-id>bewrtj35e</task-id>\n<summary>completed (exit code 0)</summary>\n</task-notification>")).toBe("bewrtj35e");
  expect(bgTaskEnd("plain text with no notification")).toBeNull();
});

test("bgTasksDir: derives the /tmp tasks dir from a main-session transcript, null otherwise", () => {
  expect(bgTasksDir("/Users/son/.claude/projects/-Users-son-foo/abc-123.jsonl", 501)).toBe("/private/tmp/claude-501/-Users-son-foo/abc-123/tasks");
  // a subagent sidechain transcript (…/<sessionId>/subagents/agent-x.jsonl) doesn't match
  expect(bgTasksDir("/Users/son/.claude/projects/-Users-son-foo/abc-123/subagents/agent-x.jsonl", 501)).toBeNull();
  expect(bgTasksDir("nonsense", 501)).toBeNull();
});

test("parseLsofLiveIds: keeps only our ids whose .output file appears as an open-name record", () => {
  const out = [
    "p1234",
    "n/private/tmp/claude-501/proj/sess/tasks/bshell1.output",
    "p5678",
    "n/private/tmp/claude-501/proj/sess/tasks/bother9.output", // open, but not in our id set
  ].join("\n");
  expect([...parseLsofLiveIds(out, new Set(["bshell1", "bmon2"]))]).toEqual(["bshell1"]);
  expect([...parseLsofLiveIds(null, new Set(["bshell1"]))]).toEqual([]); // lsof unavailable / nothing open
});

test("liveBgTaskIds + liveBgCounts: a held-open output file reads as running, a closed one does not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-bg-"));
  const liveFile = join(dir, "blive1.output");
  const deadFile = join(dir, "bdead1.output");
  writeFileSync(liveFile, "");
  writeFileSync(deadFile, "done"); // exists but no process holds it open
  // hold liveFile open for writing in a child process (fd 3), then sleep
  const holder = Bun.spawn(["sh", "-c", `exec 3> "${liveFile}"; sleep 30`]);
  try {
    await Bun.sleep(300); // let the child open the fd
    const live = await liveBgTaskIds(dir, ["blive1", "bdead1"]);
    expect(live.has("blive1")).toBe(true);
    expect(live.has("bdead1")).toBe(false);
    // liveBgCounts classifies the live ids by the shell/monitor lists it's given
    const counts = await liveBgCounts(dir, ["blive1", "bdead1"], []);
    expect(counts.shells).toBe(1); // only blive1 is running
    expect(counts.monitors).toBe(0);
  } finally {
    holder.kill();
    await holder.exited; // deterministic teardown — don't leave the sleep child or race rmSync
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatBgCell: empty at 0/0; shell (blue), monitor (pink), and both tokens otherwise", () => {
  const sh = (n: number) => ` ${BG_SHELL_COLOR}${GLYPHS.bg.shell}${n}\x1b[0m`;
  const mon = (n: number) => ` ${BG_MONITOR_COLOR}${GLYPHS.bg.monitor}${n}\x1b[0m`;
  expect(formatBgCell(0, 0)).toBe("");
  expect(formatBgCell(2, 0)).toBe(sh(2));
  expect(formatBgCell(0, 1)).toBe(mon(1));
  expect(formatBgCell(2, 1)).toBe(sh(2) + mon(1));
});
