# Doing-line User-Prompt Gap Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the freshly-typed user prompt on the `cc-status` doing-line during the idle→busy gap, then hand back to the live assistant action line once the agent responds.

**Architecture:** Track a `pendingPrompt` in the transcript fold (`src/claude-tmux.ts`): a `typed`/`queued` user entry sets it (cleaned via a new `cleanPrompt` helper); the next assistant entry clears it. `TailInfo` exposes it as `prompt`. `cc-status` renders `prompt` (prefixed with a Nerd Font glyph) when present, falling back to the existing `doing`/`title` otherwise. The display glyph stays in the render layer; the library stays pure and testable.

**Tech Stack:** TypeScript run by Bun, `bun:test`. No build step, no dependencies.

**Spec:** `docs/superpowers/specs/2026-06-15-doing-line-user-prompt-design.md`

---

## File Structure

- **`src/claude-tmux.ts`** — shared library. Add `cleanPrompt` (pure helper near `toolArg`), extend `TailAcc`/`TailInfo`/`emptyTailAcc`/`accInfo` with the prompt field, and wire `foldTail`'s user/assistant branches.
- **`tests/claude-tmux.test.ts`** — unit tests for `cleanPrompt` and the `foldTail` prompt sequence (mirrors the existing `foldTail`/`accInfo` tests at lines ~764–806).
- **`bin/cc-status.ts`** — the tool. Add `PROMPT_GLYPH`, `Row.prompt`, default it in `buildRows`, fill it in `refresh()`, and swap the two `formatRow` doing sites.
- **`tests/cc-status.test.ts`** — `formatRow` test for the glyph+prompt render and fallback (mirrors existing `formatRow` tests at lines ~37–60; update the `row()` factory).

---

## Task 1: `cleanPrompt` pure helper

**Files:**
- Modify: `src/claude-tmux.ts` (add after `toolArg`, which ends at line 407)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts`. First add `cleanPrompt` to the import list at the top (line 5, the `from "../src/claude-tmux.ts"` import — add `cleanPrompt` alongside `toolArg`):

```ts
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

test("cleanPrompt: empty / no extractable text → ''", () => {
  expect(cleanPrompt("")).toBe("");
  expect(cleanPrompt([{ type: "image" }])).toBe("");
  expect(cleanPrompt(undefined)).toBe("");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/claude-tmux.test.ts -t "cleanPrompt"`
Expected: FAIL — `cleanPrompt is not a function` / import error.

- [ ] **Step 3: Implement `cleanPrompt`**

Add this directly after the `toolArg` function (after line 407) in `src/claude-tmux.ts`:

```ts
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

  const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) return cmd[1].trim();

  const stripped = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, "")
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, "");

  const firstLine = stripped.split("\n").map((s) => s.trim()).find((s) => s) ?? "";
  return firstLine.replace(/\s+/g, " ");
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/claude-tmux.test.ts -t "cleanPrompt"`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): add cleanPrompt helper for the doing-line prompt label

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 2: Thread `pendingPrompt`/`prompt` through the fold types

**Files:**
- Modify: `src/claude-tmux.ts:368-385` (`TailInfo`, `TailAcc`, `emptyTailAcc`), `:445-447` (`accInfo`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts`:

```ts
test("emptyTailAcc + accInfo: prompt defaults to ''", () => {
  expect(accInfo(emptyTailAcc()).prompt).toBe("");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/claude-tmux.test.ts -t "prompt defaults"`
Expected: FAIL — `accInfo(...).prompt` is `undefined`, not `""`.

- [ ] **Step 3: Extend the types**

In `src/claude-tmux.ts`, add `prompt` to `TailInfo` (after the `doing` line at 369):

```ts
export interface TailInfo {
  doing: string; // rendered action line; "" when nothing extractable
  prompt: string; // pending user prompt for the idle→busy gap; "" when none
  mode: string | null; // last `mode` entry value (normal | plan | acceptEdits | …)
  turns: number; // assistant-message count
  errors: number; // trailing consecutive tool_result.is_error===true count
}
```

Add `pendingPrompt` to `TailAcc` (after the `doing` line at 377):

```ts
export interface TailAcc {
  doing: string; // doing candidate from the most recent assistant message
  pendingPrompt: string; // user prompt awaiting the next assistant action
  mode: string | null;
  turns: number;
  errors: number;
}
```

Update `emptyTailAcc` (line 383-385):

```ts
export function emptyTailAcc(): TailAcc {
  return { doing: "", pendingPrompt: "", mode: null, turns: 0, errors: 0 };
}
```

Update `accInfo` (line 445-447):

```ts
export function accInfo(acc: TailAcc): TailInfo {
  return { doing: acc.doing, prompt: acc.pendingPrompt, mode: acc.mode, turns: acc.turns, errors: acc.errors };
}
```

Also update the two early-return empty literals in `readTranscriptTail` (lines 476 and 484) so they carry `prompt`. Line 476:

```ts
    return { doing: "", prompt: "", mode: null, turns: 0, errors: 0 };
```

Line 483-485 (the reset branch builds a `TailAcc`, so it already uses `emptyTailAcc()` — no change needed there; confirm it reads `entry = { mtime: 0, size: 0, offset: 0, acc: emptyTailAcc() };`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/claude-tmux.test.ts -t "prompt defaults"`
Expected: PASS. Then run the existing fold tests to confirm no regression: `bun test tests/claude-tmux.test.ts -t "foldTail"` → all PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): add pendingPrompt/prompt to the fold types

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 3: Wire `foldTail` — set prompt on typed/queued user, clear on assistant

**Files:**
- Modify: `src/claude-tmux.ts:415-443` (`foldTail`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts`:

```ts
test("foldTail: typed user prompt sets prompt, leaves stale doing; assistant clears it", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Edit", input: { file_path: "/x/a.ts" } }] } });
  expect(accInfo(acc).doing).toBe("Edit  /x/a.ts");
  expect(accInfo(acc).prompt).toBe("");

  foldTail(acc, { type: "user", promptSource: "typed", message: { role: "user", content: [
    { type: "text", text: "now refactor the idle clock" }] } });
  expect(accInfo(acc).prompt).toBe("now refactor the idle clock"); // gap: show the prompt
  expect(accInfo(acc).doing).toBe("Edit  /x/a.ts"); // doing still the prior action

  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Read", input: { file_path: "/x/b.ts" } }] } });
  expect(accInfo(acc).prompt).toBe(""); // agent acted → gap over
  expect(accInfo(acc).doing).toBe("Read  /x/b.ts");
});

test("foldTail: queued promptSource is treated like typed", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "user", promptSource: "queued", message: { role: "user", content: [
    { type: "text", text: "queued message" }] } });
  expect(accInfo(acc).prompt).toBe("queued message");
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

  // a tool_result is the agent's own loop — it must not clear the gap, only count errors
  foldTail(acc, { type: "user", message: { role: "user", content: [
    { type: "tool_result", is_error: true }] } });
  expect(accInfo(acc).prompt).toBe("real prompt");
  expect(accInfo(acc).errors).toBe(1);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/claude-tmux.test.ts -t "foldTail: typed user"`
Expected: FAIL — `prompt` stays `""` (user branch doesn't set it yet).

- [ ] **Step 3: Wire `foldTail`**

In `src/claude-tmux.ts`, in the `assistant` branch of `foldTail`, clear the pending prompt. Change the assistant block (lines 422-437) so it ends by clearing the prompt — add the clear line just before its `return` at line 436:

```ts
  if (e.type === "assistant" && Array.isArray(content)) {
    acc.turns++;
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
    acc.pendingPrompt = ""; // agent acted → the idle→busy gap is over
    return;
  }
```

Then extend the `user` branch (lines 438-442) to set the prompt for human input. Replace it with:

```ts
  if (e.type === "user" && Array.isArray(content)) {
    if (e.promptSource === "typed" || e.promptSource === "queued") {
      acc.pendingPrompt = cleanPrompt(content);
    }
    for (const c of content) {
      if (c?.type === "tool_result") acc.errors = c.is_error === true ? acc.errors + 1 : 0;
    }
  }
```

Note: a `system`/`undefined` promptSource skips the prompt assignment; a `tool_result` user entry has no `typed`/`queued` source, so it only drives `errors` — exactly as the test asserts.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test tests/claude-tmux.test.ts -t "foldTail"`
Expected: PASS (all foldTail tests, old and new).

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): foldTail tracks pending user prompt across the gap

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 4: Render the prompt in `cc-status` (glyph + fallback)

**Files:**
- Modify: `bin/cc-status.ts:33-46` (`Row`), `:48-50` (add `PROMPT_GLYPH`), `:259` + `:283` (`formatRow`), `:485-491` (`buildRows` literal), `:753` (`refresh`)
- Test: `tests/cc-status.test.ts`

- [ ] **Step 1: Write the failing test**

In `tests/cc-status.test.ts`, first add `prompt: ""` to the `row()` factory default (after the `doing: "",` line at line 31). Then add:

```ts
test("formatRow: a pending prompt shows the glyph+prompt, overriding doing", () => {
  const [, l2] = formatRow(row({ doing: "Edit  /x/a.ts", prompt: "refactor the idle clock" }), false, 80);
  const plain = l2.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain(" refactor the idle clock"); // glyph + prompt
  expect(plain).not.toContain("Edit  /x/a.ts"); // the prompt overrides the stale action
});

test("formatRow: no prompt → falls back to doing/title (unchanged)", () => {
  const [, l2] = formatRow(row({ doing: "Edit  /x/a.ts", prompt: "" }), false, 80);
  const plain = l2.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain("Edit  /x/a.ts");
  expect(plain).not.toContain("");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test tests/cc-status.test.ts -t "pending prompt"`
Expected: FAIL — `prompt` is not a `Row` field / glyph not rendered.

- [ ] **Step 3: Add `Row.prompt` and `PROMPT_GLYPH`**

In `bin/cc-status.ts`, add `prompt` to the `Row` interface, right after the `doing` line (line 42):

```ts
  doing: string; // transcript-derived action line; falls back to title when ""
  prompt: string; // pending user prompt during the idle→busy gap; "" when none
```

Add the glyph constant near the other column constants (after `NAME_COL` at line 50):

```ts
const PROMPT_GLYPH = ""; // Nerd Font user/prompt glyph, shown before a gap prompt
```

- [ ] **Step 4: Swap the two `formatRow` doing sites**

In `formatRow`, compute the action once at the top of the function (after the `you`/`spin` setup, before the `if (grouped)` block at line 251). Insert:

```ts
  // During the idle→busy gap the transcript carries the just-sent user prompt;
  // show it (glyphed) over the stale prior action until the agent's first move.
  const action = r.prompt ? `${PROMPT_GLYPH} ${r.prompt}` : "";
```

Then change the grouped `doing` line (line 259) from:

```ts
    const doing = fit(((r.doing || r.title) || "—") + you, budget);
```
to:
```ts
    const doing = fit(((action || r.doing || r.title) || "—") + you, budget);
```

And change the non-grouped line-2 (line 283) from:

```ts
  const l2plain = truncate(" ".repeat(NAME_COL) + spin + fit((r.doing || r.title) + you, doingBudget) + elapsedCell, cols);
```
to:
```ts
  const l2plain = truncate(" ".repeat(NAME_COL) + spin + fit(((action || r.doing || r.title)) + you, doingBudget) + elapsedCell, cols);
```

- [ ] **Step 5: Default `prompt` in `buildRows` and fill it in `refresh`**

In `buildRows`, add `prompt: ""` to the Row object literal, right after the `doing: "",` line (line 488):

```ts
        doing: "", // filled in refresh() from parseTranscriptTail; buildRows stays pure
        prompt: "", // ditto — the gap prompt, filled in refresh()
```

In `refresh()`, where `r.doing` is filled (line 753), capture the tail once and set both fields:

```ts
      const info = tpath ? await parseTranscriptTail(tpath) : null;
      r.doing = info ? info.doing : "";
      r.prompt = info ? info.prompt : "";
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `bun test tests/cc-status.test.ts -t "formatRow"`
Expected: PASS (existing formatRow tests + the 2 new ones).

- [ ] **Step 7: Run the full suite**

Run: `bun test`
Expected: all PASS (needs tmux available; spins up throwaway `cctest-*` sessions).

- [ ] **Step 8: Commit**

```bash
git add bin/cc-status.ts tests/cc-status.test.ts
git commit -m "feat(cc-status): show the user prompt on the doing-line in the idle→busy gap

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Manual verification (after Task 4)

Run `bun bin/cc-status.ts` in one pane, then in another live Claude pane submit a
prompt. Confirm: the moment the pane flips to busy, line 2 shows ` <your prompt>`,
and once the agent emits its first tool/text block the line switches to the live
assistant action. Confirm an already-busy pane at launch (no fresh prompt) still
shows the assistant action/title, not a stale glyph.
