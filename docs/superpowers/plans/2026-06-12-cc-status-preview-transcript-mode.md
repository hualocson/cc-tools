# cc-status Preview Transcript Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user open and drive a watched Claude's transcript view from inside the `cc-status` live preview popup — `o` opens it (sends `Ctrl+O`) and switches the popup into a key-forwarding mode, `Esc` closes it and returns to read-only watch.

**Architecture:** A second tmux key-table `ccpreview-t` (generated once in `ensurePreviewKeytable`) binds the full practical key set to `send-keys`, forwarding keystrokes into the watched pane under the existing read-only attach. `o` (in the `ccpreview` watch table) sends `C-o` and flips the popup's session `key-table` option to `ccpreview-t`; `Esc` (in `ccpreview-t`) sends `C-o` and flips it back. Using `set-option key-table` (not one-shot `switch-client -T`) makes the mode persist across keystrokes; chaining two commands in one binding uses the literal `\;` separator.

**Tech Stack:** TypeScript on Bun, tmux key-tables, `bun:test`.

---

## Background facts (verified against tmux 3.6a during design)

- `send-keys` in a key-table binding injects into the pane and works under `attach -r` (read-only) — exactly how the existing `q → detach-client` binding fires.
- `set-option key-table <t>` changes the session's default key-table and **persists**; `switch-client -T` is one-shot (reverts after one key) and must NOT be used here.
- Chaining two commands inside ONE binding needs the literal two-character string `\;` (backslash + semicolon). A bare `;` argv element is split by tmux into a *separate top-level command* (the binding then captures only the first command).
- A literal `;` or `\` cannot be cleanly forwarded via `send-keys` inside a binding (nested escaping yields an empty send), so they are **excluded** from the forward set. Irrelevant for transcript navigation/search.
- `{`, `}`, `#`, `'`, `"`, `$`, Space, Ctrl combos, and `PageUp`/`PageDown` all bind cleanly as bare argv.

## File structure

- `src/claude-tmux.ts` — add pure helpers `transcriptForwardKeys()` and `transcriptKeytableBindings()`; extend `ensurePreviewKeytable()`. (`previewPopupArgs`, `livePreview`, and the inner popup script are unchanged — the popup still starts in the `ccpreview` table.)
- `tests/claude-tmux.test.ts` — unit tests for the pure generators + one integration test that registers the tables via real tmux.
- `bin/cc-status.ts` — update the `HELP` text so the in-popup `o`/`Esc` keys are discoverable.

---

## Task 1: Pure key-table binding generators

**Files:**
- Modify: `src/claude-tmux.ts` (add new code immediately after `previewPopupArgs`, before `ensurePreviewKeytable` at line ~210)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Add the two new exports to the test import line**

Modify `tests/claude-tmux.test.ts:5`. Replace:

```ts
import { capturePane, ccPaste, classifyState, isClaudeCmd, paneIsIdle, resolveTarget, tmux, claudePanes, selfPane, ambiguousSessionError, previewPopupArgs, ensurePreviewKeytable, type Pane } from "../src/claude-tmux.ts";
```

with:

```ts
import { capturePane, ccPaste, classifyState, isClaudeCmd, paneIsIdle, resolveTarget, tmux, claudePanes, selfPane, ambiguousSessionError, previewPopupArgs, ensurePreviewKeytable, transcriptForwardKeys, transcriptKeytableBindings, type Pane } from "../src/claude-tmux.ts";
```

- [ ] **Step 2: Write the failing unit tests**

Append to `tests/claude-tmux.test.ts` (before the final `afterAll` is fine; placement does not matter — append at end of file):

```ts
test("transcriptForwardKeys covers nav/search keys and excludes tmux-meta", () => {
  const keys = transcriptForwardKeys();
  // navigation + search keys Claude's transcript uses
  for (const k of ["j", "k", "g", "G", "/", "o", "q", "Space", "Up", "Down", "PageUp", "PageDown", "Home", "End"]) {
    expect(keys).toContain(k);
  }
  // tmux command-meta chars are excluded (can't be cleanly forwarded)
  expect(keys).not.toContain(";");
  expect(keys).not.toContain("\\");
  // Escape is reserved as the exit key, never forwarded
  expect(keys).not.toContain("Escape");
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
  // exit binding lives in ccpreview-t and switches back to watch
  expect(binds).toContainEqual([
    "bind-key", "-T", "ccpreview-t", "Escape",
    "send-keys", "C-o", SEQ, "set-option", "key-table", "ccpreview",
  ]);
  // every forwarded key has a send-keys binding in ccpreview-t
  for (const k of transcriptForwardKeys()) {
    expect(binds).toContainEqual(["bind-key", "-T", "ccpreview-t", k, "send-keys", k]);
  }
  // Escape is never bound to forward itself
  expect(binds).not.toContainEqual(["bind-key", "-T", "ccpreview-t", "Escape", "send-keys", "Escape"]);
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `bun test -t "transcript"`
Expected: FAIL — `transcriptForwardKeys` / `transcriptKeytableBindings` are not exported (TypeError / undefined).

- [ ] **Step 4: Implement the generators**

In `src/claude-tmux.ts`, insert immediately after the `previewPopupArgs` function (after its closing `}` at line ~209) and before `ensurePreviewKeytable`:

```ts
/** The forwarding key-table the preview popup switches into for transcript mode. */
const TRANSCRIPT_TABLE = "ccpreview-t";
/** tmux command separator inside ONE binding (literal backslash-semicolon). A bare
 * ";" argv element would split into a separate top-level command instead. */
const SEQ = "\\;";

/** Named (non-printable) keys forwarded verbatim in transcript mode. */
const TRANSCRIPT_NAMED_KEYS = [
  "Space", "Enter", "Tab", "BSpace",
  "Up", "Down", "Left", "Right",
  "PageUp", "PageDown", "Home", "End",
];

/**
 * Every key forwarded to the watched pane in transcript mode. Printable ASCII
 * (minus the two tmux command-meta chars ";" and "\" that can't be cleanly sent
 * from a binding), the named navigation keys, and Ctrl combos C-a..C-z except the
 * aliases of already-named keys (C-h=BSpace, C-i=Tab, C-m=Enter). Pure.
 */
export function transcriptForwardKeys(): string[] {
  const printable: string[] = [];
  for (let c = 0x21; c <= 0x7e; c++) {
    const ch = String.fromCharCode(c);
    if (ch === ";" || ch === "\\") continue;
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
 * the watch table, the `Esc` exit-toggle in the transcript table, and a send-keys
 * binding per forwarded key. Both toggles send Ctrl+O (Claude's transcript toggle,
 * shared with the watched user) and flip the session `key-table` option so the mode
 * persists. Pure — no tmux call here, so it is unit-testable like previewPopupArgs.
 */
export function transcriptKeytableBindings(): string[][] {
  const forward = transcriptForwardKeys().map(
    (k) => ["bind-key", "-T", TRANSCRIPT_TABLE, k, "send-keys", k],
  );
  return [
    ["bind-key", "-T", "ccpreview", "o", "send-keys", "C-o", SEQ, "set-option", "key-table", TRANSCRIPT_TABLE],
    ["bind-key", "-T", TRANSCRIPT_TABLE, "Escape", "send-keys", "C-o", SEQ, "set-option", "key-table", "ccpreview"],
    ...forward,
  ];
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bun test -t "transcript"`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: add pure transcript-mode key-table binding generators"
```

---

## Task 2: Register transcript mode in ensurePreviewKeytable

**Files:**
- Modify: `src/claude-tmux.ts:211-215` (the `ensurePreviewKeytable` function)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing integration test**

Append to `tests/claude-tmux.test.ts`:

```ts
test("ensurePreviewKeytable registers the transcript table and the o enter-toggle", async () => {
  await ensurePreviewKeytable();
  const watch = (await tmux(["list-keys", "-T", "ccpreview"])).stdout;
  const trans = (await tmux(["list-keys", "-T", "ccpreview-t"])).stdout;
  // watch table still detaches on q, and now opens transcript on o
  expect(watch).toContain("detach-client");
  expect(watch).toMatch(/\bo\b.*send-keys C-o.*set-option key-table ccpreview-t/);
  // transcript table forwards j and exits on Escape
  expect(trans).toContain("send-keys j");
  expect(trans).toMatch(/Escape\s+send-keys C-o.*set-option key-table ccpreview/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun test -t "registers the transcript table"`
Expected: FAIL — `ccpreview-t` has no keys; `watch` has no `o` binding.

- [ ] **Step 3: Extend ensurePreviewKeytable**

In `src/claude-tmux.ts`, replace the existing function (lines ~211-215):

```ts
/** Idempotently bind q/Escape → detach-client in the ccpreview key table. */
export async function ensurePreviewKeytable(): Promise<void> {
  await tmux(["bind-key", "-T", "ccpreview", "q", "detach-client"]);
  await tmux(["bind-key", "-T", "ccpreview", "Escape", "detach-client"]);
}
```

with:

```ts
/**
 * Idempotently set up the preview key-tables. Watch table `ccpreview`: q/Escape
 * detach (close popup), o opens transcript mode. Transcript table `ccpreview-t`:
 * forwards keys to the pane, Escape returns to watch. bind-key overwrites, so
 * re-running is safe.
 */
export async function ensurePreviewKeytable(): Promise<void> {
  await tmux(["bind-key", "-T", "ccpreview", "q", "detach-client"]);
  await tmux(["bind-key", "-T", "ccpreview", "Escape", "detach-client"]);
  for (const args of transcriptKeytableBindings()) await tmux(args);
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `bun test -t "registers the transcript table"`
Expected: PASS.

- [ ] **Step 5: Run the full suite to confirm no regression**

Run: `bun test`
Expected: PASS, all tests (the pre-existing "ensurePreviewKeytable binds q and Escape" test still passes — `o` was added, q/Escape are unchanged).

- [ ] **Step 6: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat: register transcript-mode key-tables in ensurePreviewKeytable"
```

---

## Task 3: Surface the in-popup keys in cc-status HELP

**Files:**
- Modify: `bin/cc-status.ts:211` (the `Enter` line inside the `HELP` template string)

- [ ] **Step 1: Update the HELP text**

In `bin/cc-status.ts`, in the `HELP` constant (lines ~204-217), replace this line:

```
  Enter        open a live read-only preview popup of the selected pane (q/Esc to close)
```

with these two lines:

```
  Enter        open a live read-only preview popup of the selected pane (q/Esc to close)
               in the popup: o = open Claude's transcript (j/k scroll, / search) · Esc = back
```

- [ ] **Step 2: Verify the help renders**

Run: `bun bin/cc-status.ts help`
Expected: output includes the new `in the popup: o = open Claude's transcript ...` line.

- [ ] **Step 3: Commit**

```bash
git add bin/cc-status.ts
git commit -m "docs: document preview transcript-mode keys in cc-status help"
```

---

## Manual validation (after all tasks)

The interactive popup is not auto-tested (TUI), consistent with the rest of `cc-status`. Validate live with two real Claude panes:

1. Run `cc-status`, select another Claude pane, press `Enter` to open the preview.
2. Press `o` — the watched Claude opens its transcript (visible on the watched session too, as designed).
3. Scroll with `j`/`k`, page with `PageUp`/`PageDown`, search with `/foo`.
4. Press `Esc` — Claude's transcript closes (restored for the watched user) and the popup returns to read-only watch.
5. Press `q` — popup closes.

Known caveats (accepted in the spec): a manual `C-o` typed inside transcript mode can desync the enter/exit `C-o` parity by one (recover by pressing `o`/`Esc` again); a forwarded `C-c` can interrupt the watched Claude; literal `;`/`\` are not forwarded.

## Self-review notes

- **Spec coverage:** `o`/`Esc` toggle (Task 1+2), full forwarded set incl. Ctrl combos minus aliases (Task 1), read-only attach preserved / no inner-script change (Tasks touch only `ensurePreviewKeytable`), shared `C-o` restore on exit (toggle bindings), HELP mention (Task 3), pure-generator unit test + integration test (Tasks 1+2).
- **Deviation from spec, accepted during planning:** the forward set excludes the two tmux command-meta chars `;` and `\` (verified un-forwardable from a binding). All other printables are forwarded. Spec's "Ctrl combos forwarded" is honored as C-a..C-z minus the special-key aliases C-h/C-i/C-m.
- **Type consistency:** `transcriptForwardKeys()` and `transcriptKeytableBindings()` names are used identically in src and tests; `TRANSCRIPT_TABLE = "ccpreview-t"` and `SEQ = "\\;"` are the single sources for those literals.
