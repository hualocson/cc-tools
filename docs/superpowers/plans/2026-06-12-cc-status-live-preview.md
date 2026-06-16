# cc-status Live Preview Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Change `cc-status`'s `Enter` from "jump to session" to "open a live, read-only `tmux display-popup` preview of the exact selected pane", and move jump to `g`.

**Architecture:** A pure argv-builder (`previewPopupArgs`) produces the `tmux display-popup` command, which runs an inner shell script that creates a throwaway **grouped** session (shares windows, independent active-window), pins it to the selected pane's window, attaches read-only, and kills it on close. Single-key close comes from a `ccpreview` key-table binding `q`/`Esc` → `detach-client`. The tool stays thin; tmux specifics live in `src/claude-tmux.ts`.

**Tech Stack:** Bun + TypeScript, tmux (`display-popup`, grouped sessions, key-tables), existing cc-status ANSI TUI.

**Reference:** Spec `docs/superpowers/specs/2026-06-12-cc-status-live-preview-design.md`.

**Note on validation:** Of the spec's four risky tmux assumptions, #2 (grouped `select-window` doesn't disturb the original — the only one that could damage the user's real session) is automated in Task 2. The other three (#1 `display-popup -E` blocks, #3 read-only `q` close, #4 nested attach) require an interactive tmux client and are verified by the human in Task 4, each with a documented fallback. A subagent cannot drive an interactive popup.

**Scope deviation from spec:** `killStrayPreviews` is dropped (YAGNI). The inner script's `kill-session` on close is the reliable cleanup; a pid-scoped exit-time sweep cannot complete during synchronous `process.exit`, so it would be dead code.

---

## File structure

- **Modify** `src/claude-tmux.ts` — add `PreviewOpts`, pure `previewPopupArgs()`, `ensurePreviewKeytable()`, `livePreview()`.
- **Modify** `bin/cc-status.ts` — rebind `Enter`→`preview()`, add `g`→`jump()`, update footer, add `preview()` lifecycle + startup key-table call.
- **Modify** `tests/claude-tmux.test.ts` — `previewPopupArgs` unit tests + grouped-session invariant test.
- **Modify** `README.md` — document the preview key.

---

## Task 1: Library — `previewPopupArgs` (pure)

**Files:** Modify `src/claude-tmux.ts`; Test `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write failing tests**

Add to `tests/claude-tmux.test.ts` (extend the import from `"../src/claude-tmux.ts"` to include `previewPopupArgs`):

```ts
test("previewPopupArgs builds a read-only exact-pane popup argv", () => {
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
  expect(joined).toContain("attach -r -t 'ccprev-50321-395'");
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
  // single quotes are escaped as '\'' so the inner shell stays well-formed
  expect(args.join(" ")).toContain("'wei'\\''rd'");
});
```

- [ ] **Step 2: Run, verify fail**

Run: `bun test -t "previewPopupArgs"`
Expected: FAIL — `previewPopupArgs is not a function`.

- [ ] **Step 3: Implement**

In `src/claude-tmux.ts`, add (above `ccPaste` is fine):

```ts
export interface PreviewOpts {
  session: string;
  windowIndex: string;
  paneId: string;
  label: string;
  state: string;
  pid: number;
}

/**
 * Build the `tmux display-popup` argv (for tmux(...)) that shows the EXACT
 * selected pane live and read-only. The inner shell script creates a throwaway
 * grouped session (shares windows, independent active-window so the real client
 * is undisturbed), pins it to the pane's window, attaches read-only, and kills
 * it on detach. The `ccpreview` key-table (set elsewhere) makes q/Esc detach.
 * Pure — no tmux call here, so it is unit-testable.
 */
export function previewPopupArgs(o: PreviewOpts): string[] {
  const tmp = `ccprev-${o.pid}-${o.paneId.replace("%", "")}`;
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`; // POSIX single-quote
  const inner = [
    `tmux new-session -d -s ${q(tmp)} -t ${q(o.session)}`,
    `tmux set-option -t ${q(tmp)} key-table ccpreview`,
    `tmux select-window -t ${q(`${tmp}:${o.windowIndex}`)}`,
    `tmux attach -r -t ${q(tmp)}`,
    `tmux kill-session -t ${q(tmp)} 2>/dev/null`,
  ].join("; ");
  return ["display-popup", "-w", "90%", "-h", "90%", "-T", `${o.label} · ${o.state}`, "-E", inner];
}
```

- [ ] **Step 4: Run, verify pass**

Run: `bun test -t "previewPopupArgs"` then `bun test`
Expected: PASS; full suite green.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add previewPopupArgs popup command builder"
```
End commit body with: `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`

---

## Task 2: Library — `ensurePreviewKeytable`, `livePreview`, and the grouped-session invariant

**Files:** Modify `src/claude-tmux.ts`; Test `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing/guard tests**

Add to `tests/claude-tmux.test.ts` (extend import to include `ensurePreviewKeytable`):

```ts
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
```

- [ ] **Step 2: Run, verify fail**

Run: `bun test -t "ensurePreviewKeytable"`
Expected: FAIL — `ensurePreviewKeytable is not a function`. (The invariant test will pass once `ensurePreviewKeytable` exists, since it uses only `tmux`; if it fails, STOP — assumption #2 is false and the design needs the `link-window` fallback. Report it.)

- [ ] **Step 3: Implement**

In `src/claude-tmux.ts`, add below `previewPopupArgs`:

```ts
/** Idempotently bind q/Escape → detach-client in the ccpreview key table. */
export async function ensurePreviewKeytable(): Promise<void> {
  await tmux(["bind-key", "-T", "ccpreview", "q", "detach-client"]);
  await tmux(["bind-key", "-T", "ccpreview", "Escape", "detach-client"]);
}

/** Open the live read-only preview popup for a pane. Blocks until it closes. */
export async function livePreview(opts: PreviewOpts): Promise<void> {
  await tmux(previewPopupArgs(opts));
}
```

- [ ] **Step 4: Run, verify pass**

Run: `bun test`
Expected: all pass, including the grouped-session invariant. If the invariant FAILS, stop and report — do not proceed; the fallback (`link-window` into a plain temp session) must be designed first.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add preview key-table + livePreview, verify grouped-session safety"
```
End commit body with the Co-Authored-By trailer.

---

## Task 3: cc-status — rebind Enter→preview, g→jump, wire the lifecycle

**Files:** Modify `bin/cc-status.ts`. No automated test (interactive); non-interactive startup check only.

- [ ] **Step 1: Imports**

In the top `import { … } from "../src/claude-tmux.ts";` block, add `ensurePreviewKeytable` and `livePreview` (keep tidy).

- [ ] **Step 2: Add `preview()`**

Add this function next to `jump()` in `bin/cc-status.ts`:

```ts
async function preview(): Promise<void> {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (!row) return;
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't preview";
    render();
    return;
  }
  // Pause the data tick so we don't repaint underneath the popup.
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  const stateLabel = row.busy ? `● busy${row.timer ? " " + row.timer : ""}` : "○ idle";
  await livePreview({
    session: row.session,
    windowIndex: row.windowIndex,
    paneId: row.paneId,
    label: row.label,
    state: stateLabel,
    pid: process.pid,
  });
  // Resume the tick and repaint (the popup left the screen needing a redraw).
  timer = setInterval(() => void refresh().catch(() => {}), state.intervalMs);
  render();
}
```

- [ ] **Step 3: Rebind keys in `onKey`**

In the list-mode branch of `onKey`, change the `return` (Enter) case and add a `g` case:

```ts
      case "return":
        return void preview();
      case "g":
        return void jump();
```
(Remove the old `case "return": return void jump();`.)

- [ ] **Step 4: Update the footer help text**

In `footer()`, the list-mode help line currently contains `Enter jump`. Replace that segment so the line reads:

```ts
  const help = `${state.rows.length} sessions · ${busy} busy · ↑↓ select · Enter preview · g go · m message · q quit`;
```

- [ ] **Step 5: Update the HELP constant**

In the `HELP` template literal, update the in-monitor key list:
- Change the `Enter` line to: `  Enter        open a live read-only preview popup of the selected pane (q/Esc to close)`
- Add a line: `  g            switch the tmux client to the selected pane`
(Keep the `m` and `q` lines.)

- [ ] **Step 6: Call `ensurePreviewKeytable()` at startup**

In `main()`, after `setup();` and before `await refresh();`, add:

```ts
  await ensurePreviewKeytable();
```

- [ ] **Step 7: Pure tests still green + non-interactive startup check**

Run: `bun test` → all pass (no pure logic changed).

Then confirm startup is clean (macOS has no `timeout`; background-kill):
```bash
tmux new-session -d -s cctest-prev sh
bun bin/cc-status.ts </dev/null >/tmp/ccprev-out.txt 2>/tmp/ccprev-err.txt &
PID=$!; sleep 3; kill -TERM $PID 2>/dev/null; wait $PID 2>/dev/null; echo "exit=$?"
echo "--- stderr (must be empty) ---"; cat /tmp/ccprev-err.txt
# the ccpreview key table should now exist on the server:
tmux list-keys -T ccpreview | grep detach-client && echo "keytable OK"
tmux kill-session -t cctest-prev
```
Expected: empty stderr, clean shutdown, `keytable OK`.

- [ ] **Step 8: Commit**

```bash
git add bin/cc-status.ts
git commit -m "feat: cc-status Enter opens live pane preview; jump moves to g"
```
End commit body with the Co-Authored-By trailer.

---

## Task 4: Human interactive validation + docs

**Files:** Modify `README.md`. Plus interactive verification of assumptions #1/#3/#4.

- [ ] **Step 1: Interactive validation (HUMAN, at a real tmux client)**

A subagent cannot drive a popup; this step is run by a person attached to tmux. Set up a throwaway target with two windows and one extra pane that IS detected as Claude is not required — to test the popup *mechanics* a plain shell session works (we are validating tmux behavior, not Claude detection). From inside tmux:

```bash
tmux new-session -d -s ccdemo 'bash'
tmux new-window -t ccdemo 'bash'         # ccdemo now has windows 1 and 2
# From a pane you're attached to, exercise the popup command directly:
tmux display-popup -w 90% -h 90% -E "tmux new-session -d -s ccprev-test -t ccdemo; tmux set-option -t ccprev-test key-table ccpreview; tmux bind-key -T ccpreview q detach-client; tmux bind-key -T ccpreview Escape detach-client; tmux select-window -t ccprev-test:2; tmux attach -r -t ccprev-test; tmux kill-session -t ccprev-test 2>/dev/null"
```

Verify each assumption and note the result:
- **#1 blocks:** the `display-popup` command does not return to your shell until you close the popup. ✅ expected.
- **#3 single-key close:** pressing `q` (or `Esc`) closes the popup. ✅ expected. *If it does NOT close*, FALLBACK: drop the `key-table`/`bind-key` lines from `previewPopupArgs` and the spec, and document closing via the tmux prefix then `d`. Re-run.
- **#4 nested attach:** the popup shows window 2 of `ccdemo` live and read-only (typing does nothing to it). ✅ expected. *If tmux refuses the nested attach*, FALLBACK noted in spec (alternate popup content strategy) — STOP and report.
- **No side effects:** after closing, your original `ccdemo`/other clients are on the same window as before, and `tmux has-session -t ccprev-test` is false (the temp was killed).

Cleanup: `tmux kill-session -t ccdemo`.

If all pass, the `previewPopupArgs` implementation needs no change. If a fallback was required, apply it to `src/claude-tmux.ts` (and its Task 1 tests) and re-run `bun test`, then commit with `fix: …`.

- [ ] **Step 2: Real cc-status smoke (HUMAN, throwaway Claude)**

With at least one real Claude pane present, run `cc-status`, select a row, press `Enter`, and verify: the popup opens on the exact selected pane, content is live and read-only, `q`/`Esc` closes it, the monitor repaints cleanly, no `ccprev-*` session lingers (`tmux ls | grep ccprev` is empty), and `g` still jumps. Never message a live agent during testing.

- [ ] **Step 3: Update README**

In `README.md`, in the `## Usage` block, update the in-monitor hint line to:
```
# in the monitor: ↑/↓ select · Enter preview (live popup) · g jump · m message · q quit
```
And after the multi-Claude paragraph, add:
```
In the live monitor, Enter opens a read-only popup of the selected Claude's pane
(its real session, live; q/Esc closes it) and g switches your client to it.
```

- [ ] **Step 4: Full suite + commit**

Run: `bun test` → all green.

```bash
git add README.md
git commit -m "docs: document cc-status live preview + g jump"
```
End commit body with the Co-Authored-By trailer.

---

## Self-review notes

- **Spec coverage:** Enter→preview / g→jump + footer/HELP → Task 3; popup mechanism (grouped session, key-table, attach -r, kill on close) → `previewPopupArgs` Task 1; single-key close key-table → Task 2 `ensurePreviewKeytable` + Task 3 startup call; exact-pane fidelity + "doesn't disturb original" → Task 2 invariant test; 90%×90% + border title → Task 1 argv; lifecycle pause/resume → Task 3 `preview()`; library layering (`previewPopupArgs`/`ensurePreviewKeytable`/`livePreview`) → Tasks 1–2; pure argv test + invariant test → Tasks 1–2; manual smoke + risk validation w/ fallbacks → Task 4.
- **Type consistency:** `PreviewOpts` (Task 1) is consumed by `livePreview` (Task 2) and constructed in `preview()` (Task 3) with the same fields (`session/windowIndex/paneId/label/state/pid`); `previewPopupArgs` returns `string[]` passed straight to `tmux(...)`.
- **Deviation:** `killStrayPreviews` dropped (YAGNI — inner script self-cleans; synchronous exit can't await a sweep). Noted above.
- **Risk:** assumptions #1/#3/#4 are validated by the human in Task 4 with fallbacks; #2 (the dangerous one) is automated in Task 2 and gates the build.
```
