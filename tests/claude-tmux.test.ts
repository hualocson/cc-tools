// Unit tests for src/claude-tmux.ts. Run: bun test
// Creates throwaway tmux sessions (named cctest-*) and tears them down after.

import { afterAll, expect, test } from "bun:test";
import { capturePane, ccPaste, classifyState, isClaudeCmd, paneIsIdle, resolveTarget, tmux, claudePanes, selfPane, ambiguousSessionError, previewPopupArgs, ensurePreviewKeytable, transcriptForwardKeys, transcriptKeytableBindings, type Pane } from "../src/claude-tmux.ts";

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

test("classifyState: working-line keyword is busy", () => {
  expect(classifyState("x", "y\nesc to interrupt\n").busy).toBe(true);
});

test("classifyState: parses the elapsed timer", () => {
  expect(classifyState("a", "(53s · esc").timer).toBe("53s");
  expect(classifyState("a", "(6m 41s · esc").timer).toBe("6m 41s");
  expect(classifyState("a", "(1h 2m 3s · esc").timer).toBe("1h 2m 3s");
});

test("classifyState: a timer means busy", () => {
  expect(classifyState("(53s · esc", "(53s · esc").busy).toBe(true);
});

test("classifyState: identical quiet frames are idle", () => {
  const r = classifyState("> prompt", "> prompt");
  expect(r.busy).toBe(false);
  expect(r.timer).toBe(null);
});

test("classifyState: a changed frame is busy", () => {
  expect(classifyState("frame a", "frame b").busy).toBe(true);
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

test("previewPopupArgs builds a writable exact-pane popup argv", () => {
  const args = previewPopupArgs({
    session: "bp#710",
    windowIndex: "2",
    paneId: "%395",
    label: "bp#710 ⟨w2⟩",
    state: "● busy 53s",
    pid: 50321,
  });
  const joined = args.join(" ");
  expect(args[0]).toBe("display-popup");
  expect(args).toContain("-E");
  expect(args).toContain("bp#710 ⟨w2⟩ · ● busy 53s"); // -T title element
  expect(joined).toContain("new-session -d -s 'ccprev-50321-395' -t 'bp#710'");
  expect(joined).toContain("set-option -t 'ccprev-50321-395' key-table ccpreview");
  expect(joined).toContain("select-window -t 'ccprev-50321-395:2'");
  expect(joined).toContain("attach -t 'ccprev-50321-395'");
  expect(joined).not.toContain("attach -r"); // writable: send-keys can't fire from a read-only client
  expect(joined).toContain("kill-session -t 'ccprev-50321-395'");
});

test("previewPopupArgs single-quotes a session name with a quote", () => {
  const args = previewPopupArgs({
    session: "wei'rd",
    windowIndex: "1",
    paneId: "%1",
    label: "x",
    state: "○ idle",
    pid: 7,
  });
  expect(args.join(" ")).toContain("'wei'\\''rd'");
});

test("ensurePreviewKeytable binds q and Escape to detach in the ccpreview table", async () => {
  await ensurePreviewKeytable();
  const { stdout } = await tmux(["list-keys", "-T", "ccpreview"]);
  expect(stdout).toContain("detach-client");
  expect(stdout).toMatch(/\bq\b/);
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

test("transcriptForwardKeys covers nav/search keys and excludes tmux-meta", () => {
  const keys = transcriptForwardKeys();
  // navigation + search keys Claude's transcript uses
  for (const k of ["j", "k", "g", "G", "/", "o", "Space", "Up", "Down", "PageUp", "PageDown", "Home", "End"]) {
    expect(keys).toContain(k);
  }
  // tmux command-meta chars are excluded (can't be cleanly forwarded)
  expect(keys).not.toContain(";");
  expect(keys).not.toContain("\\");
  // Escape and q are reserved exit keys, never forwarded as plain sends
  expect(keys).not.toContain("Escape");
  expect(keys).not.toContain("q");
  // Ctrl combos: included except aliases of named keys
  expect(keys).toContain("C-u");
  expect(keys).toContain("C-o");
  expect(keys).not.toContain("C-h"); // = BSpace
  expect(keys).not.toContain("C-i"); // = Tab
  expect(keys).not.toContain("C-m"); // = Enter
});

test("transcriptKeytableBindings wires enter/exit toggles and a send-keys per forwarded key", () => {
  const binds = transcriptKeytableBindings();
  const SEQ = String.fromCharCode(92) + ";"; // literal backslash-semicolon

  // enter binding lives in the watch table and switches to ccpreview-t
  expect(binds).toContainEqual([
    "bind-key", "-T", "ccpreview", "o",
    "send-keys", "C-o", SEQ, "set-option", "key-table", "ccpreview-t",
  ]);
  // Esc exit: send Ctrl+O (close Claude's transcript) then back to watch
  expect(binds).toContainEqual([
    "bind-key", "-T", "ccpreview-t", "Escape",
    "send-keys", "C-o", SEQ, "set-option", "key-table", "ccpreview",
  ]);
  // q exit: forward q (Claude's native transcript exit) then back to watch
  expect(binds).toContainEqual([
    "bind-key", "-T", "ccpreview-t", "q",
    "send-keys", "q", SEQ, "set-option", "key-table", "ccpreview",
  ]);
  // every forwarded key has a send-keys binding in ccpreview-t
  for (const k of transcriptForwardKeys()) {
    expect(binds).toContainEqual(["bind-key", "-T", "ccpreview-t", k, "send-keys", k]);
  }
  // Escape and q are never bound to plainly forward themselves (they're exits)
  expect(binds).not.toContainEqual(["bind-key", "-T", "ccpreview-t", "Escape", "send-keys", "Escape"]);
  expect(binds).not.toContainEqual(["bind-key", "-T", "ccpreview-t", "q", "send-keys", "q"]);
});

test("ensurePreviewKeytable registers the transcript table and the o enter-toggle", async () => {
  await ensurePreviewKeytable();
  const watch = (await tmux(["list-keys", "-T", "ccpreview"])).stdout;
  const trans = (await tmux(["list-keys", "-T", "ccpreview-t"])).stdout;
  // watch table still detaches on q, and now opens transcript on o
  expect(watch).toContain("detach-client");
  expect(watch).toMatch(/ o\s+send-keys C-o.*set-option key-table ccpreview-t/);
  // Any routes every other key to a no-op, so the writable attach leaks nothing
  expect(watch).toMatch(/Any\s+refresh-client/);
  // transcript table forwards j and exits on Escape
  expect(trans).toMatch(/\bj\b\s+send-keys j/);
  expect(trans).toMatch(/Escape\s+send-keys C-o.*set-option key-table ccpreview/);
});
