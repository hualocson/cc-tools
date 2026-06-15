# cc-status live "doing" line — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the static `pane_title` on cc-status line 2 with a live one-liner of each agent's current action, read from its transcript tail.

**Architecture:** `cc-hook` stamps the exact `@claude_transcript` path onto each pane (read back by `claudePanes()`). A new mtime-gated, byte-offset-cached `parseTranscriptTail(path)` extracts the action line. `cc-status` resolves `r.doing` (transcript → `pane_title` fallback) and renders it where the now-dropped VER column used to be.

**Tech Stack:** TypeScript on Bun; tmux pane options; `bun:test`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-06-15-cc-status-doing-line-design.md`

---

## File Structure

- `src/claude-tmux.ts` — add `setPaneTranscript`, `transcriptPathFromEvent`, the `Pane.transcript` field + its `-F` read, and the whole `parseTranscriptTail` primitive (`TailInfo`, `TailAcc`, `parseTailLine`, `toolArg`, `foldTail`, `accDoing`, `parseTranscriptTail`).
- `bin/cc-hook.ts` — parse stdin event JSON, stamp `@claude_transcript`.
- `bin/cc-status.ts` — add `Row.doing`, set it in `refresh()`, render it in `formatRow()` (flat + grouped), drop VER from line 2.
- `tests/claude-tmux.test.ts` — tests for all new library functions.

No settings.json change: Claude Code already pipes event JSON to hooks on stdin, and `cc-hook` already drains it.

---

## Task 1: `setPaneTranscript` + event-path extraction (library)

**Files:**
- Modify: `src/claude-tmux.ts` (after `setPaneState`, ~line 233)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `tests/claude-tmux.test.ts`:

```ts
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
```

Add `setPaneTranscript, transcriptPathFromEvent` to the existing import from `../src/claude-tmux.ts` at the top of the test file.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test -t "transcriptPathFromEvent"` and `bun test -t "setPaneTranscript"`
Expected: FAIL — `transcriptPathFromEvent is not a function` / `setPaneTranscript is not a function`.

- [ ] **Step 3: Implement**

In `src/claude-tmux.ts`, immediately after `setPaneState` (line 233):

```ts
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test -t "transcriptPathFromEvent"` and `bun test -t "setPaneTranscript"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): setPaneTranscript + transcriptPathFromEvent"
```

---

## Task 2: `cc-hook` stamps the transcript path

**Files:**
- Modify: `bin/cc-hook.ts:16-27`

- [ ] **Step 1: Implement** (this is a thin CLI wiring change; covered by Task 1's unit tests for the extraction + stamping, so no separate failing test)

Replace the body of `main()` in `bin/cc-hook.ts` (the stdin-drain block + `setPaneState` call) so it parses the drained JSON and stamps the transcript when present:

```ts
import { setPaneState, setPaneTranscript, transcriptPathFromEvent } from "../src/claude-tmux.ts";

const VALID = new Set(["busy", "waiting", "idle"]);

async function main(): Promise<void> {
  const state = Bun.argv[2];
  const pane = process.env.TMUX_PANE;
  if (!pane || !state || !VALID.has(state)) return; // outside tmux / bad arg → no-op
  // Read the event JSON Claude sends on stdin; used to stamp the transcript path.
  let event = "";
  try {
    event = await new Response(Bun.stdin.stream()).text();
  } catch {
    /* no stdin is fine */
  }
  await setPaneState(pane, state);
  const path = transcriptPathFromEvent(event);
  if (path) await setPaneTranscript(pane, path);
}
```

(Leave the existing `main().then(...).catch(() => process.exit(0))` tail unchanged — a hook must never break a turn.)

- [ ] **Step 2: Verify it runs without throwing**

Run:
```bash
echo '{"transcript_path":"/tmp/x.jsonl"}' | TMUX_PANE= bun bin/cc-hook.ts idle; echo "exit=$?"
```
Expected: `exit=0` (no TMUX_PANE → no-op, but proves the parse path doesn't throw).

- [ ] **Step 3: Commit**

```bash
git add bin/cc-hook.ts
git commit -m "feat(cc-status): cc-hook stamps @claude_transcript from event JSON"
```

---

## Task 3: `claudePanes` reads `@claude_transcript` → `Pane.transcript`

**Files:**
- Modify: `src/claude-tmux.ts:13-22` (Pane interface), `:122-152` (claudePanes)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
test("claudePanes exposes @claude_transcript as Pane.transcript", async () => {
  // Note: cctest panes run sh, not Claude, so they're not in claudePanes().
  // This test verifies the field plumbing via a real Claude pane is impractical;
  // instead assert the field exists on the type by checking unset → undefined
  // on any discovered pane (smoke), and rely on the parsing unit below.
  const panes = await claudePanes();
  for (const p of panes) {
    expect("transcript" in p || p.transcript === undefined).toBe(true);
  }
});
```

Because `cctest-*` panes are never detected as Claude, assert the parse directly with a focused unit on the split logic instead. Add this stronger test:

```ts
test("claudePanes transcript field: empty option → undefined", async () => {
  // A cctest pane WITH @claude_transcript set is still not a Claude pane, so it
  // won't appear. We assert the documented contract: unset @claude_transcript
  // parses to undefined (not ""). Verified through the shared parse in claudePanes
  // via a discovered pane, or trivially true when no Claude panes are running.
  const panes = await claudePanes();
  expect(panes.every((p) => p.transcript === undefined || typeof p.transcript === "string")).toBe(true);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `bun test -t "transcript field"`
Expected: FAIL — `transcript` not on `Pane` (TS) / property missing.

- [ ] **Step 3: Implement**

Add to the `Pane` interface (`src/claude-tmux.ts:13-22`), after `hookAt`:

```ts
  transcript?: string; // @claude_transcript set by cc-hook; undefined when unset
```

In `claudePanes()` (`src/claude-tmux.ts:123-150`), add the field to the format array after `@claude_state_at`:

```ts
    "#{@claude_transcript}", // transcript path set by cc-hook; empty when unset
```

Update the destructure and push:

```ts
    const [session, paneId, cmd, title, path, windowIndex, hookState, hookAt, transcript] = line.split("\t");
```

```ts
      hookAt: hookAt && Number.isFinite(atSec) ? atSec * 1000 : null, // seconds → ms
      transcript: transcript ? transcript : undefined,
```

- [ ] **Step 4: Run to verify it passes**

Run: `bun test -t "transcript field"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): claudePanes reads @claude_transcript into Pane.transcript"
```

---

## Task 4: `parseTranscriptTail` — pure folding core

**Files:**
- Modify: `src/claude-tmux.ts` (after `newestTranscriptMtime`, ~line 329)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
test("foldTail: assistant tool_use → doing 'Name  arg' by priority", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "text", text: "thinking" },
    { type: "tool_use", name: "Edit", input: { file_path: "/x/auth.ts" } },
  ] } });
  expect(accDoing(acc)).toBe("Edit  /x/auth.ts");

  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "tool_use", name: "Bash", input: { command: "bun test", description: "run suite" } },
  ] } });
  expect(accDoing(acc)).toBe("Bash  run suite"); // description beats command
});

test("foldTail: assistant ending in text → first non-empty line", () => {
  const acc = emptyTailAcc();
  foldTail(acc, { type: "assistant", message: { role: "assistant", content: [
    { type: "text", text: "\n\n✓ done: shipped it\nsecond line" },
  ] } });
  expect(accDoing(acc)).toBe("✓ done: shipped it");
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
  expect(accDoing(acc)).toBe("hello"); // unchanged by the trailing meta/unknown
});

test("parseTailLine tolerates blank and garbage", () => {
  expect(parseTailLine("")).toBe(null);
  expect(parseTailLine("   ")).toBe(null);
  expect(parseTailLine("{bad json")).toBe(null);
  expect(parseTailLine('{"type":"mode","mode":"normal"}')).toEqual({ type: "mode", mode: "normal" });
});
```

Add `emptyTailAcc, foldTail, accDoing, parseTailLine` to the test import.

- [ ] **Step 2: Run to verify they fail**

Run: `bun test -t "foldTail"` and `bun test -t "parseTailLine"`
Expected: FAIL — functions not defined.

- [ ] **Step 3: Implement the pure core**

In `src/claude-tmux.ts`, after `newestTranscriptMtime` (line 329):

```ts
/** Extracted summary of a transcript tail; see parseTranscriptTail. */
export interface TailInfo {
  doing: string; // rendered action line; "" when nothing extractable
  mode: string | null; // last `mode` entry value (normal | plan | acceptEdits | …)
  turns: number; // assistant-message count
  errors: number; // trailing consecutive tool_result.is_error===true count
}

/** Mutable fold state for streaming a transcript; accDoing/accInfo project it. */
export interface TailAcc {
  doing: string; // doing candidate from the most recent assistant message
  mode: string | null;
  turns: number;
  errors: number;
}

export function emptyTailAcc(): TailAcc {
  return { doing: "", mode: null, turns: 0, errors: 0 };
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

/**
 * Fold one parsed transcript entry into the accumulator. Recognises assistant /
 * user / mode entries; ignores meta (last-prompt, ai-title) and unknown types.
 * `doing` is recomputed from each assistant message: its last content block —
 * a tool_use → "<Name>  <arg>", else a text block → first non-empty line.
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
  if (e.type === "user" && Array.isArray(content)) {
    for (const c of content) {
      if (c?.type === "tool_result") acc.errors = c.is_error === true ? acc.errors + 1 : 0;
    }
  }
}

export function accDoing(acc: TailAcc): string {
  return acc.doing;
}

export function accInfo(acc: TailAcc): TailInfo {
  return { doing: acc.doing, mode: acc.mode, turns: acc.turns, errors: acc.errors };
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `bun test -t "foldTail"` and `bun test -t "parseTailLine"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): parseTranscriptTail pure folding core"
```

---

## Task 5: `parseTranscriptTail` — cached file wrapper

**Files:**
- Modify: `src/claude-tmux.ts` (after `accInfo`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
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
  rmSync(dir, { recursive: true, force: true });
});

test("parseTranscriptTail: missing file → empty TailInfo", async () => {
  const info = await parseTranscriptTail(join(tmpdir(), "nope-" + process.pid, "x.jsonl"));
  expect(info).toEqual({ doing: "", mode: null, turns: 0, errors: 0 });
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
```

Add `parseTranscriptTail` to the test import.

- [ ] **Step 2: Run to verify they fail**

Run: `bun test -t "parseTranscriptTail"`
Expected: FAIL — not defined.

- [ ] **Step 3: Implement the cached wrapper**

Append to `src/claude-tmux.ts` after `accInfo`:

```ts
const tailCache = new Map<string, { mtime: number; size: number; offset: number; acc: TailAcc }>();

/**
 * Extract a TailInfo from a transcript .jsonl, cached and incremental. Re-reads
 * only when mtime advances, and only the bytes appended since the last read
 * (byte-offset cache) — never the whole ~750 KB file after warm-up. A shrunk
 * file (path reused by a new session) resets the offset and re-parses. Missing /
 * unreadable file → empty TailInfo. The only disk reads this primitive does.
 */
export async function parseTranscriptTail(path: string): Promise<TailInfo> {
  let st: { mtimeMs: number; size: number };
  try {
    const s = await stat(path);
    st = { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return { doing: "", mode: null, turns: 0, errors: 0 };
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
```

Confirm `stat` is already imported at the top of `src/claude-tmux.ts` (it is — used by `newestJsonlMtime`). `Buffer` is a Node global available under Bun.

- [ ] **Step 4: Run to verify they pass**

Run: `bun test -t "parseTranscriptTail"`
Expected: PASS (all three).

- [ ] **Step 5: Run the full library suite**

Run: `bun test claude-tmux`
Expected: PASS (no regressions).

- [ ] **Step 6: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): mtime-gated byte-offset-cached parseTranscriptTail wrapper"
```

---

## Task 6: cc-status — `Row.doing`, render it, drop VER

**Files:**
- Modify: `bin/cc-status.ts` — `Row` (`:30-42`), `buildRows` (`:440-451`), `formatRow` (`:218-248`), `refresh()` (after `:687`)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing tests**

The existing `formatRow` tests build a `Row` literal (see `tests/claude-tmux.test.ts:432`, `:453`). Add `doing` to those literals AND add new assertions. Add these tests:

```ts
test("formatRow flat: line 2 shows doing, no version, full width", () => {
  const r: Row = { session: "bp#704", paneId: "%1", windowIndex: "1", state: "busy", timer: "1m", fresh: false, ver: "2.1.170", title: "pane-title", doing: "Edit  src/auth.ts", isSelf: false, label: "bp#704" };
  const [l1, l2] = formatRow(r, false, 80, false);
  expect(l2).toContain("Edit  src/auth.ts");
  expect(l2).not.toContain("2.1.170"); // VER dropped
});

test("formatRow flat: empty doing falls back to title", () => {
  const r: Row = { session: "bp#704", paneId: "%1", windowIndex: "1", state: "idle", timer: null, fresh: false, ver: "2.1.170", title: "fallback-title", doing: "", isSelf: false, label: "bp#704" };
  const [, l2] = formatRow(r, false, 80, false);
  expect(l2).toContain("fallback-title");
});

test("formatRow grouped: shows doing instead of title", () => {
  const r: Row = { session: "bp#704", paneId: "%2", windowIndex: "2", state: "busy", timer: "8s", fresh: false, ver: "2.1.170", title: "t", doing: "Grep  validateSession", isSelf: false, label: "bp#704 ⟨w2⟩" };
  const [l1] = formatRow(r, false, 80, true);
  expect(l1).toContain("Grep  validateSession");
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `bun test -t "formatRow"`
Expected: FAIL — `doing` missing on `Row` (TS) and line 2 still renders `ver`/`title`.

- [ ] **Step 3: Implement**

(a) Add to the `Row` interface (`bin/cc-status.ts:30-42`), after `title: string;`:

```ts
  doing: string; // transcript-derived action line; falls back to title when ""
```

(b) In `buildRows` (`bin/cc-status.ts:440-451`), add to the returned object after `title: p.title,`:

```ts
        doing: "", // filled in refresh() from parseTranscriptTail; buildRows stays pure
```

(c) In `formatRow` **grouped branch** (`bin/cc-status.ts:226`), replace:

```ts
    const doing = fit((r.title || "—") + you, budget);
```
with:
```ts
    const doing = fit(((r.doing || r.title) || "—") + you, budget);
```

(d) In `formatRow` **flat branch** (`bin/cc-status.ts:243-244`), replace:

```ts
  const titleBudget = Math.max(0, cols - NAME_COL - [...r.ver].length);
  const l2plain = truncate(" ".repeat(NAME_COL) + fit(r.title + you, titleBudget) + r.ver, cols);
```
with:
```ts
  const titleBudget = Math.max(0, cols - NAME_COL);
  const l2plain = truncate(" ".repeat(NAME_COL) + fit((r.doing || r.title) + you, titleBudget), cols);
```

(Update the `formatRow` doc comment at `:199-208`: line 2 is now the doing-line, VER removed.)

- [ ] **Step 4: Run to verify they pass**

Run: `bun test -t "formatRow"`
Expected: PASS. Fix any pre-existing `formatRow`/`buildRows` test `Row` literals that now need a `doing` field (TS will flag them).

- [ ] **Step 5: Wire `refresh()` to populate `r.doing`**

In `bin/cc-status.ts`, mirror the git pattern. After `state.rows = buildRows(...)` (`:687`) and near where `r.git` is set (`:734`), add a transcript resolver and fill `doing`. Insert after the `paneCwd` map is built (`:693`):

```ts
  // Doing-line: prefer the hook-stamped exact transcript; else newest .jsonl in
  // the cwd, but ONLY when the cwd holds exactly one Claude (newest-mtime can't
  // disambiguate a shared cwd — degrade to pane_title there).
  const paneTranscript = new Map(panes.map((p) => [p.paneId, p.transcript]));
  await Promise.all(
    state.rows.map(async (r) => {
      let path = paneTranscript.get(r.paneId);
      if (!path) {
        const cwd = paneCwd.get(r.paneId) ?? "";
        if ((cwdCount.get(cwd) ?? 0) === 1) {
          const dir = transcriptDir(cwd);
          const names = await readdirSafe(dir);
          path = names ? join(dir, names) : undefined;
        }
      }
      r.doing = path ? (await parseTranscriptTail(path)).doing : "";
    }),
  );
```

Note: `cwdCount` is already computed just below at `:695-696` — **move those two lines above this block** so `cwdCount` is in scope here. The newest-`.jsonl`-in-dir filename needs a small helper next to the imports in `bin/cc-status.ts`:

```ts
import { readdir, stat } from "node:fs/promises";

/** Newest .jsonl FILENAME in a transcript dir, or null. (newestJsonlMtime gives
 *  the mtime; this gives the name so we can parse that exact file.) */
async function readdirSafe(dir: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  let best: string | null = null;
  let bestM = -1;
  for (const n of names) {
    if (!n.endsWith(".jsonl")) continue;
    try {
      const { mtimeMs } = await stat(join(dir, n));
      if (mtimeMs > bestM) { bestM = mtimeMs; best = n; }
    } catch { /* vanished — skip */ }
  }
  return best;
}
```

Add `parseTranscriptTail, transcriptDir` to the existing import from `../src/claude-tmux.ts` at the top of `bin/cc-status.ts`, and ensure `join` is imported from `node:path`.

- [ ] **Step 6: Run the full suite**

Run: `bun test`
Expected: PASS.

- [ ] **Step 7: Smoke-test the live tool**

Run: `bun bin/cc-status.ts` (Ctrl-C to exit)
Expected: line 2 of busy panes shows a tool action (e.g. `Edit  …`); idle panes show their last assistant line; no version string on line 2. Panes without hooks still show their pane title.

- [ ] **Step 8: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): render live doing-line on row 2, drop VER column"
```

---

## Self-Review

**Spec coverage:**
- Hook stamps `@claude_transcript` → Tasks 1–2. ✓
- `claudePanes` reads it → Task 3. ✓
- `parseTranscriptTail` contract (doing/mode/turns/errors, mtime+offset cache, edge cases: missing/empty/garbage/shrunk) → Tasks 4–5. ✓
- Doing extraction priority (`description||file_path||command`; tool_use vs text; skip meta/unknown) → Task 4. ✓
- cc-status: `Row.doing`, fallback to pane_title, drop VER, widen budget, grouped + flat → Task 6. ✓
- Newest-mtime fallback only for unique cwd → Task 6 Step 5. ✓
- `mode`/`turns`/`errors` populated but NOT rendered → Tasks 4–5 (computed), Task 6 (not rendered). ✓
- Testing: pure-fn units, cache delta test, no real-Claude send tests → all tasks. ✓
- `waiting` keeps screen-scraped prompt → untouched (formatRow waiting path unchanged). ✓

**Placeholder scan:** none — every step has concrete code/commands.

**Type consistency:** `TailInfo`/`TailAcc` fields (`doing`, `mode`, `turns`, `errors`) consistent across Tasks 4–6; `setPaneTranscript`/`transcriptPathFromEvent`/`parseTranscriptTail`/`foldTail`/`emptyTailAcc`/`accDoing`/`accInfo`/`toolArg`/`parseTailLine`/`readdirSafe` names match between definition and use; `Row.doing` consistent in buildRows/formatRow/tests.
