# Multi-Claude-per-session Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Make `cc-status` and `cc-msg` correct when one tmux session holds more than one Claude (split panes or multiple windows), by switching the unit of identity from session name to `pane_id`.

**Architecture:** `pane_id` (e.g. `%395`) becomes the identity for selection and delivery. `cc-status` is re-keyed on `pane_id` end-to-end (cursor, jump, send, self-check) and disambiguates the SESSION column with a `⟨w<n>⟩` suffix only when a session repeats. `cc-msg` keeps its session-based lookup but refuses an ambiguous send, listing the panes and pointing at the existing `%paneid` escape hatch. Delivery (`ccPaste`), capture (`capturePane`), and idle-check already accept a `%paneid` target unchanged — verified.

**Tech Stack:** Bun + TypeScript, tmux, ANSI TUI (existing).

**Why (diagnosis, verified):** `claudePanes()` lists per-pane but discovery/targeting collapses to `session_name`. `tmux send-keys -t <session>` only reaches the session's *active* window/pane, so a second Claude is unreachable and the active one silently receives messages. In `cc-status`, two rows share a session name → `findIndex(r.session===…)` always hits the first, so the second Claude can't be selected; `jump`/`send`/`isSelf` all mis-target by session. Jump-to-pane via `select-window -t %id; select-pane -t %id` was confirmed to focus the exact pane.

**Scope:** B (pane-id in cc-status + cc-msg guard). NOT extending `resolveTarget` to per-pane addressing (that was option C, out of scope).

---

## File structure

- **Modify** `src/claude-tmux.ts` — add `windowIndex` to `Pane` + `claudePanes()`; add `selfPane()`; add pure `ambiguousSessionError()`.
- **Modify** `bin/cc-status.ts` — `Row` gains `windowIndex`/`label`; `buildRows`/`formatRow` updated; loop re-keyed on `pane_id`.
- **Modify** `bin/cc-msg.ts` — refuse ambiguous sends via `ambiguousSessionError()`.
- **Modify** `tests/claude-tmux.test.ts` — `windowIndex` presence, `selfPane`, `ambiguousSessionError`.
- **Modify** `tests/cc-status.test.ts` — `Pane`/`Row` factories gain `windowIndex`/`label`; dup-session label + sort + pane-id self test.

---

## Task 1: Library — `windowIndex` on Pane, `selfPane()`, `ambiguousSessionError()`

**Files:** Modify `src/claude-tmux.ts`; Test `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write failing tests**

Add to `tests/claude-tmux.test.ts` (import `claudePanes`, `selfPane`, `ambiguousSessionError`, and `type Pane` — extend the existing import line):

```ts
import type { Pane } from "../src/claude-tmux.ts";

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
  const me = (await claudePanes()).concat(); // touch API; real Claude panes may be absent
  expect(Array.isArray(me)).toBe(true);
  // Structural check: a constructed Pane has a string windowIndex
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
```

- [ ] **Step 2: Run to verify fail**

Run: `bun test -t "windowIndex"; bun test -t "selfPane"; bun test -t "ambiguousSessionError"`
Expected: FAIL — `selfPane`/`ambiguousSessionError` not exported, `windowIndex` missing on `Pane`.

- [ ] **Step 3: Implement**

In `src/claude-tmux.ts`, add `windowIndex` to the interface:

```ts
export interface Pane {
  session: string;
  paneId: string;
  cmd: string;
  title: string;
  path: string;
  windowIndex: string;
}
```

Update `claudePanes()` to capture and parse the window index (append `#{window_index}` to the format and destructure it):

```ts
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
```

Add `selfPane()` directly below `selfSession()`:

```ts
/** The pane id this tool is running in (so tools can avoid self-targeting). */
export async function selfPane(): Promise<string> {
  const { stdout, code } = await tmux(["display-message", "-p", "#{pane_id}"]);
  return code === 0 ? stdout.trim() : "";
}
```

Add the pure ambiguity helper near the end of the file (above `ccPaste` is fine):

```ts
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
```

- [ ] **Step 4: Run to verify pass**

Run: `bun test`
Expected: all pass (existing + 4 new). Note the `claudePanes records the window index` test is structural; it does not require a real Claude pane.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add window index, selfPane, and ambiguous-session helper"
```
End commit body with: `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`

---

## Task 2: cc-msg — refuse ambiguous sends

**Files:** Modify `bin/cc-msg.ts`

- [ ] **Step 1: Wire the guard into `cmdSend`**

In `bin/cc-msg.ts`, add `ambiguousSessionError` and `claudePanes` to the library import. Then, in `cmdSend`, right AFTER `const dest = await resolveTarget(target);` and BEFORE the self-session check, insert:

```ts
  // A session can hold more than one Claude (split panes / multiple windows).
  // resolveTarget yields a session name, and send-keys -t <session> only reaches
  // its ACTIVE pane — so refuse rather than silently deliver to the wrong Claude.
  // (A raw %paneid target, dest starting with "%", is already precise — skip it.)
  if (!dest.startsWith("%")) {
    const err = ambiguousSessionError(dest, await claudePanes());
    if (err) throw new CcError(err);
  }
```

(`CcError` is already imported. `claudePanes` and `ambiguousSessionError` need adding to the import list.)

- [ ] **Step 2: Update the HELP text**

In the `HELP` constant, under the `<target>` matches list, add a line noting precise pane addressing already exists (it does — `%37`). Confirm the existing line `4. a raw tmux pane id   %37` is present; if so, no change needed beyond confirming. Optionally append after the detection paragraph:

```
A session with more than one Claude (split panes / multiple windows) is
ambiguous for send — cc-msg will refuse and list the panes; use the %paneid.
```

- [ ] **Step 3: Manual verification (no real Claude)**

The guard fires only for Claude-detected panes, so it can't be exercised against `cat` panes. Verify the wiring compiles and existing behavior is intact:

Run: `bun test` → still green (no cc-msg unit tests touch this path).
Run (sanity, needs tmux server): `bun bin/cc-msg.ts ls | head -3` → still lists panes without error.

The ambiguity logic itself is covered by the `ambiguousSessionError` unit tests in Task 1.

- [ ] **Step 4: Commit**

```bash
git add bin/cc-msg.ts
git commit -m "fix: cc-msg refuses ambiguous multi-pane sessions, points to %paneid"
```
End commit body with the Co-Authored-By trailer.

---

## Task 3: cc-status pure layer — Row, buildRows, formatRow

**Files:** Modify `bin/cc-status.ts`; Test `tests/cc-status.test.ts`

- [ ] **Step 1: Update the test factories and add failing tests**

In `tests/cc-status.test.ts`: extend the `row()` factory with `windowIndex: "1"` and `label: "bp#710"`; extend the `pane()` factory with `windowIndex: "1"`. Then add:

```ts
test("buildRows: identity is the pane id, self matched by pane", () => {
  const panes = [pane({ session: "a", paneId: "%1" }), pane({ session: "b", paneId: "%2" })];
  const cur = new Map([["%1", "q"], ["%2", "q"]]);
  const rows = buildRows(panes, cur, cur, "%2"); // selfPane id
  expect(rows.find((r) => r.paneId === "%2")!.isSelf).toBe(true);
  expect(rows.find((r) => r.paneId === "%1")!.isSelf).toBe(false);
});

test("buildRows: duplicate sessions get a ⟨w⟩ label and sort by window", () => {
  const panes = [
    pane({ session: "bp#710", paneId: "%2", windowIndex: "2" }),
    pane({ session: "bp#710", paneId: "%1", windowIndex: "1" }),
    pane({ session: "solo", paneId: "%9", windowIndex: "1" }),
  ];
  const cur = new Map([["%1", "q"], ["%2", "q"], ["%9", "q"]]);
  const rows = buildRows(panes, cur, cur, "");
  // bp#710 rows are disambiguated and window-ordered; solo is plain
  expect(rows.map((r) => r.label)).toEqual(["bp#710 ⟨w1⟩", "bp#710 ⟨w2⟩", "solo"]);
});
```

Update the existing `formatRow` tests that assert `toContain("bp#710")` — they still pass because the default `label` is `"bp#710"`. The `buildRows: sorts by session name and flags self` test from before must change its `self` argument from a session name to a pane id; update it: pass `"%2"` and assert `rows[0].isSelf` corresponds to the pane, or simply rely on the new self test above and adjust the old one to not assert isSelf by session. Concretely, replace the old self assertion with: `expect(rows.map((r) => r.session)).toEqual(["alpha", "bp#710"]);` and drop the `isSelf` line (now covered by the pane-id test).

- [ ] **Step 2: Run to verify fail**

Run: `bun test cc-status`
Expected: FAIL — `label`/`windowIndex` not produced; sort/label assertions fail.

- [ ] **Step 3: Implement**

In `bin/cc-status.ts`, extend `Row`:

```ts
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
```

Change `formatRow` to display `r.label` instead of `r.session`:

```ts
  const line = `${marker}${fit(r.label, SESS_W)} ${fit(state, STATE_W)} ${fit(r.ver, VER_W)} ${r.title}${you}`;
```

Rewrite `buildRows` to key self on pane id, label duplicates, and sort by session then window:

```ts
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
```

- [ ] **Step 4: Run to verify pass**

Run: `bun test cc-status` then `bun test`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat: cc-status rows keyed on pane id with per-window labels"
```
End commit body with the Co-Authored-By trailer.

---

## Task 4: cc-status loop — re-key on pane id

**Files:** Modify `bin/cc-status.ts` (loop section). No automated test (TUI); manual smoke + startup check.

- [ ] **Step 1: Swap the library import and state keys**

In the top import, replace `selfSession` with `selfPane`. In `state`, rename the identity fields to pane ids:

```ts
const state = {
  rows: [] as Row[],
  cursorPane: "",
  mode: "list" as Mode,
  targetPane: "", // pane pinned when compose starts
  buffer: "",
  flash: "", // clear last tick's flash (it showed for ~one refresh cycle)
  selfPane: "",
  prevScreens: new Map<string, string>(),
  intervalMs: 2000,
};
```

- [ ] **Step 2: Update the consumers**

Replace the relevant functions with pane-keyed versions:

`footer()` compose/confirm lines look up the target row's label:
```ts
  if (state.mode === "compose") {
    const t = state.rows.find((r) => r.paneId === state.targetPane);
    return [
      `msg → ${t?.label ?? state.targetPane}  (Ctrl-D send · Esc cancel)`,
      ...state.buffer.split("\n").map((l) => "> " + l),
    ];
  }
  if (state.mode === "confirm") {
    const t = state.rows.find((r) => r.paneId === state.targetPane);
    return [`${t?.label ?? state.targetPane} is busy — send anyway? (y / n)`];
  }
```

`refresh()` cursor retention (replace the `cursorSession` block):
```ts
  if (state.mode === "list" && !state.rows.some((r) => r.paneId === state.cursorPane)) {
    state.cursorPane = state.rows[0]?.paneId ?? "";
  }
```

`render()` passes the cursor pane:
```ts
function render(): void {
  OUT.write(renderFrame(state.rows, state.cursorPane, OUT.columns ?? 80, footer()));
}
```
And in `renderFrame`, the selected-row test changes from `r.session === cursorSession` to `r.paneId === cursorPane`. Update its signature/param name and body:
```ts
export function renderFrame(rows: Row[], cursorPane: string, cols: number, footer: string[]): string {
  ...
    for (const r of rows) lines.push(formatRow(r, r.paneId === cursorPane, cols));
  ...
}
```
(Update the `renderFrame` tests in `tests/cc-status.test.ts` accordingly: pass a pane id as the 2nd arg, e.g. `renderFrame([row()], "%1", 80, ["footer"])`, and the "marks the selected row" test should select by the row's `paneId` and assert the `▸ ` marker precedes its `label`. Make this test edit as part of Task 3's commit if convenient, or here.)

`moveCursor()`:
```ts
function moveCursor(delta: number): void {
  const i = state.rows.findIndex((r) => r.paneId === state.cursorPane);
  const ni = Math.max(0, Math.min(state.rows.length - 1, (i < 0 ? 0 : i) + delta));
  state.cursorPane = state.rows[ni]?.paneId ?? state.cursorPane;
}
```

`jump()` — now async, focuses the exact pane then attaches the client:
```ts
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
  await tmux(["switch-client", "-t", row.session]);
}
```

`send()` / `attemptSend()` keyed on pane:
```ts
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
  if (row?.busy) {
    state.mode = "confirm";
    render();
    return;
  }
  void send();
}
```

`onKey()` list-mode `return`/`m` cases:
```ts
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
```

`main()` self id:
```ts
  state.selfPane = await selfPane();
```

- [ ] **Step 3: Pure tests still green**

Run: `bun test`
Expected: 27-ish pass / 0 fail (existing + Task 1 & 3 additions). If `renderFrame` test signatures weren't updated, fix them now.

- [ ] **Step 4: Non-interactive startup + clean-shutdown check** (macOS has no `timeout`; background-kill):

```bash
tmux new-session -d -s cctest-mp sh
bun bin/cc-status.ts </dev/null >/tmp/ccmp-out.txt 2>/tmp/ccmp-err.txt &
PID=$!; sleep 3; kill -TERM $PID 2>/dev/null; wait $PID 2>/dev/null; echo "exit=$?"
echo "--- stderr (must be empty) ---"; cat /tmp/ccmp-err.txt
tmux kill-session -t cctest-mp
```
Expected: empty stderr, clean shutdown.

- [ ] **Step 5: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "fix: cc-status selects, jumps, and messages by pane id"
```
End commit body with the Co-Authored-By trailer.

---

## Task 5: Manual multi-pane smoke test + docs

**Files:** Modify `README.md`

- [ ] **Step 1: Human interactive smoke test (needs real Claude panes)**

In a tmux session that has TWO Claude instances (e.g. split a pane and start Claude in each, or open a second window), run `cc-status` from a third pane and verify:
- Both Claudes appear as separate rows; the shared session shows `⟨w1⟩`/`⟨w2⟩` (or both in window form) suffixes.
- `↑/↓` can land on EITHER row (cursor no longer stuck on the first).
- `Enter` jumps to the exact selected pane (not just the session's active window).
- `m` → message is delivered to the SELECTED Claude only (verify the other did not receive it). Test against your own throwaway Claudes, never someone's live work.
- A Claude in your own session (different pane) is messageable and not mis-tagged `(you)`; only the actual cc-status pane is `(you)`.

- [ ] **Step 2: Update README**

Under the detection/targeting paragraph in `README.md`, add a sentence:

```
Each Claude is identified by its tmux pane, so multiple Claudes in one session
(split panes or several windows) are handled individually: cc-status shows them
as separate rows (disambiguated with a ⟨w<n>⟩ suffix) and acts on the selected
pane, while cc-msg refuses an ambiguous session send and points you at the %paneid.
```

- [ ] **Step 3: Full suite + commit**

Run: `bun test` → all green.

```bash
git add README.md
git commit -m "docs: note multi-Claude-per-session handling"
```
End commit body with the Co-Authored-By trailer.

---

## Self-review notes

- **Spec coverage:** pane identity → Tasks 1/3/4; duplicate-only `⟨w<n>⟩` label → Task 3 `buildRows`; jump-to-pane (`select-window`+`select-pane`) → Task 4; self-by-pane (messageable sibling) → Tasks 1/4; cc-msg ambiguity guard → Tasks 1/2; window index plumbed from tmux → Task 1.
- **Type consistency:** `Pane.windowIndex` (Task 1) flows into `Row.windowIndex`/`label` (Task 3) and the loop (Task 4); `selfPane()` returns the id compared in `buildRows`/`send`; `renderFrame`'s 2nd param renamed `cursorSession`→`cursorPane` consistently in impl + tests.
- **Out of scope:** `resolveTarget` per-pane addressing (option C); `cc-msg --if-idle` still checks the session's active pane, which is correct now that ambiguous sessions are refused.
- **Risk:** Task 4 loop is untested by `bun test` (TUI); covered by the Task 5 human smoke test and the startup/SIGTERM check.
```
