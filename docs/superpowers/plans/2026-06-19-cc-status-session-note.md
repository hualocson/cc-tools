# cc-status Session Note Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Attach an editable free-text note (glance-label + multi-line TODO/backlog) to a Claude session, shown inline in cc-status and edited in `$EDITOR`.

**Architecture:** The note's live truth is a per-pane tmux option `@cc_note` (naturally unique per pane → multiple sessions/windows in one pwd each get an independent note). Because a note can be multi-line and `list-panes -F` is newline/tab-delimited, the value is stored backslash-escaped (`encodeNote`/`decodeNote`). A JSON file keyed by session name (`~/.cache/cc-tools/notes.json`) mirrors notes for best-effort restore after a deterministic relaunch. Display adds a glyph + truncated first-line preview on noted rows; editing opens `$EDITOR` inside a blocking `tmux display-popup -E` (the existing spawn/compact pattern — no manual raw-mode suspend).

**Tech Stack:** TypeScript on Bun; tmux user-options; `bun:test`.

**Spec:** `docs/superpowers/specs/2026-06-19-cc-status-session-note-design.md`

**Two refinements vs. the spec, discovered while grounding in code:**
1. Multi-line notes can't round-trip through `list-panes -F` raw → the pane option stores a backslash-escaped form (`encodeNote`/`decodeNote`). The full multi-line note is preserved.
2. Editing uses `tmux display-popup -E` (blocks until the editor exits, exactly like `spawn()`/`compactKey()`) instead of suspending the main TUI's raw mode. Same UX, far less risk.

---

## File structure

- **`src/claude-tmux.ts`** — all storage/tmux knowledge (per CLAUDE.md). Adds: `note?` on `Pane`; `#{@cc_note}` in the `claudePanes` format + decode on read; `encodeNote`/`decodeNote`; `setPaneNote`; JSON helpers `readNotes`/`writeNote`; `applyPersistedNotes`.
- **`src/glyphs.ts`** — one new glyph in `GLYPHS`.
- **`bin/cc-status.ts`** — `note?` on `Row` (from `buildRows`); `formatNoteCell` pure helper; inline preview wired into `formatRow` (flat + grouped); a `note` paint range added to `styleRow1`; `noteEditorPopupArgs`; the `'` key handler + `editNote()` flow; `applyPersistedNotes` call in `refresh()`.
- **`tests/claude-tmux.test.ts`** — unit tests for every pure/library piece (the `$EDITOR` shell-out itself is manual).

---

### Task 1: `encodeNote` / `decodeNote` — make a note safe for `-F` readback

A note may contain newlines (a TODO list) or tabs. `claudePanes()` reads pane options from `tmux list-panes -F`, which is `\t`-joined and `\n`-split, so a raw newline/tab in the value would corrupt parsing. Escape on store, unescape on read.

**Files:**
- Modify: `src/claude-tmux.ts` (add the two pure functions near `setPaneState`, ~line 470)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts` (and add `encodeNote, decodeNote` to the existing import from `../src/claude-tmux.ts` on line 5):

```typescript
test("encodeNote/decodeNote round-trips newlines, tabs, and backslashes", () => {
  const samples = ["", "single line", "line1\nline2\nline3", "a\tb", "C:\\notes", "trailing\n"];
  for (const s of samples) expect(decodeNote(encodeNote(s))).toBe(s);
  // The encoded form is single-line and tab-free, so it survives -F parsing.
  expect(encodeNote("a\nb\tc")).not.toContain("\n");
  expect(encodeNote("a\nb\tc")).not.toContain("\t");
  // A literal backslash-n typed by the user is NOT turned into a newline.
  expect(decodeNote(encodeNote("literal\\n"))).toBe("literal\\n");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "encodeNote/decodeNote"`
Expected: FAIL — `decodeNote is not a function` (or import error).

- [ ] **Step 3: Write the implementation**

In `src/claude-tmux.ts`, just above `setPaneState` (~line 470):

```typescript
/**
 * Encode a note for storage in a tmux pane option. claudePanes reads options via
 * `list-panes -F`, which is tab-joined and newline-split, so a raw newline or tab
 * in the value would corrupt parsing. Backslash-escape both (and the backslash
 * itself) so the stored value is always single-line and tab-free. Reversed by
 * decodeNote. Pure.
 */
export function encodeNote(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
}

/** Inverse of encodeNote: \\ → \, \n → newline, \t → tab; lone trailing \ kept. Pure. */
export function decodeNote(enc: string): string {
  let out = "";
  for (let i = 0; i < enc.length; i++) {
    if (enc[i] === "\\" && i + 1 < enc.length) {
      const c = enc[++i];
      out += c === "n" ? "\n" : c === "t" ? "\t" : c;
    } else {
      out += enc[i];
    }
  }
  return out;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "encodeNote/decodeNote"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(claude-tmux): add encodeNote/decodeNote for note pane-option storage"
```

---

### Task 2: `setPaneNote` + read `@cc_note` into `Pane.note`

**Files:**
- Modify: `src/claude-tmux.ts` — `Pane` interface (line 14); `claudePanes` format (line 345) + destructure (line 368) + literal (line 371); add `setPaneNote` near `setPaneTranscript` (~line 485)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts` (add `setPaneNote` to the import on line 5):

```typescript
test("setPaneNote writes @cc_note encoded; claudePanes reads it back decoded", async () => {
  // A stamped, shell-fronted claude pane so claudePanes discovers it (mirrors the
  // existing claudePanes test). exec -a renames argv0 to `claude`.
  const name = await newSession("note", "bash -c 'exec -a claude sleep 600'");
  const { stdout } = await tmux(["display-message", "-p", "-t", name, "#{pane_id}"]);
  const paneId = stdout.trim();
  await setPaneTranscript(paneId, "/tmp/cctest-note.jsonl"); // promote into discovery

  await setPaneNote(paneId, "fix snap\nthen ship");
  // Stored form is escaped (single-line).
  const raw = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@cc_note"])).stdout.trim();
  expect(raw).toBe("fix snap\\nthen ship");
  // Read back through claudePanes is the original multi-line text.
  const pane = (await claudePanes()).find((p) => p.session === name);
  expect(pane?.note).toBe("fix snap\nthen ship");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "setPaneNote writes"`
Expected: FAIL — `setPaneNote is not a function`.

- [ ] **Step 3: Write the implementation**

In `src/claude-tmux.ts`:

(a) Add the field to the `Pane` interface (after line 24, `ephemeral?`):

```typescript
  note?: string; // @cc_note (decoded) set by the cc-status ' editor; undefined when unset
```

(b) In `claudePanes` format array, add after the `@cc_ephemeral` line (line 355), before `#{pane_pid}`:

```typescript
    "#{@cc_note}", // free-text note (encoded) set by the ' editor; empty when unset
```

(c) Update the destructure (line 368) to include `note` in the same position:

```typescript
    const [session, paneId, cmd, title, path, windowIndex, hookState, hookAt, transcript, ephemeral, note, panePid] =
      line.split("\t");
```

(d) Add to the `Pane` literal (after the `ephemeral:` line, line 381):

```typescript
      note: note ? decodeNote(note) : undefined,
```

(e) Add `setPaneNote` after `setPaneTranscript` (~line 485):

```typescript
/**
 * Stamp the pane's free-text note (@cc_note), encoded so it survives the
 * tab/newline-delimited list-panes readback. Written by the cc-status ' editor;
 * read back (and decoded) by claudePanes. Pane-scoped, so it dies with the pane —
 * the notes.json mirror (writeNote) is what restores it after a relaunch. An
 * empty string clears the option.
 */
export async function setPaneNote(paneId: string, text: string): Promise<void> {
  await tmux(["set-option", "-p", "-t", paneId, "@cc_note", encodeNote(text)]);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "setPaneNote writes"`
Expected: PASS.

- [ ] **Step 5: Run the full suite to confirm no regression in pane parsing**

Run: `bun test`
Expected: PASS (the added `@cc_note` field shifts no existing destructure position because it is inserted before `pane_pid` and `panePid` is re-bound to the new last column).

- [ ] **Step 6: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(claude-tmux): read/write @cc_note pane option as Pane.note"
```

---

### Task 3: JSON mirror — `readNotes` / `writeNote`

A small file maps **session name → full note text**, the best-effort restore layer.

**Files:**
- Modify: `src/claude-tmux.ts` — imports (lines 10–11) + new helpers near `setPaneNote`
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

The notes file lives under `~/.cache`, which tests must not clobber. So test `writeNote`/`readNotes` against a real temp HOME override is heavy; instead test the pure merge/encode pieces and exercise `writeNote`→`readNotes` round-trip in a temp dir by pointing `XDG`-style at a fixed path is not supported. Keep it simple: test the round-trip and the delete-on-empty behavior, accepting it writes to the real `~/.cache/cc-tools/notes.json` under a namespaced test key, then cleans up.

Add to `tests/claude-tmux.test.ts` (add `readNotes, writeNote` to the import on line 5):

```typescript
test("writeNote/readNotes round-trip and clear-on-empty", async () => {
  const key = `cctest-note-${process.pid}`;
  try {
    await writeNote(key, "line1\nline2");
    expect((await readNotes())[key]).toBe("line1\nline2");
    await writeNote(key, ""); // empty clears the entry
    expect(key in (await readNotes())).toBe(false);
  } finally {
    await writeNote(key, ""); // ensure cleanup even on assertion failure
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "writeNote/readNotes"`
Expected: FAIL — `writeNote is not a function`.

- [ ] **Step 3: Write the implementation**

In `src/claude-tmux.ts`, extend the imports:

```typescript
import { basename, dirname, join } from "node:path";
import { readdir, readFile, writeFile, mkdir, stat } from "node:fs/promises";
```

Add the helpers near `setPaneNote`:

```typescript
/** Path of the per-session note mirror. ~/.cache/cc-tools/notes.json. */
function notesPath(): string {
  return join(homedir(), ".cache", "cc-tools", "notes.json");
}

/** Read the session-name → note map. Returns {} on a missing or unparseable file. */
export async function readNotes(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(notesPath(), "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * Mirror a note under its session name for best-effort restore after a relaunch.
 * Empty text deletes the entry (a cleared note must not be resurrected on restore).
 */
export async function writeNote(session: string, text: string): Promise<void> {
  const notes = await readNotes();
  if (text) notes[session] = text;
  else delete notes[session];
  await mkdir(dirname(notesPath()), { recursive: true });
  await writeFile(notesPath(), JSON.stringify(notes, null, 2));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "writeNote/readNotes"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(claude-tmux): add notes.json session-note mirror (readNotes/writeNote)"
```

---

### Task 4: `applyPersistedNotes` — restore + re-stamp on refresh

For a pane with no live `@cc_note` whose session name has a saved note, fill `pane.note` and re-stamp the option so live truth converges.

**Files:**
- Modify: `src/claude-tmux.ts` — new helper near `readNotes`
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
test("applyPersistedNotes fills note from the mirror and re-stamps the pane", async () => {
  const name = await newSession("restore", "bash -c 'exec -a claude sleep 600'");
  const { stdout } = await tmux(["display-message", "-p", "-t", name, "#{pane_id}"]);
  const paneId = stdout.trim();
  await setPaneTranscript(paneId, "/tmp/cctest-restore.jsonl");
  try {
    await writeNote(name, "restored backlog");
    // A freshly-discovered pane has no @cc_note yet.
    const panes = await claudePanes();
    const before = panes.find((p) => p.session === name);
    expect(before?.note).toBeUndefined();
    await applyPersistedNotes(panes);
    expect(panes.find((p) => p.session === name)?.note).toBe("restored backlog");
    // Re-stamped onto the pane option, so the next read needs no mirror.
    const raw = (await tmux(["show-options", "-p", "-qv", "-t", paneId, "@cc_note"])).stdout.trim();
    expect(raw).toBe("restored backlog");
  } finally {
    await writeNote(name, "");
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "applyPersistedNotes"`
Expected: FAIL — `applyPersistedNotes is not a function`.

- [ ] **Step 3: Write the implementation**

In `src/claude-tmux.ts`, after `writeNote`:

```typescript
/**
 * Restore notes onto freshly-discovered panes from the notes.json mirror: for any
 * pane lacking a live @cc_note whose session name has a saved note, fill pane.note
 * and re-stamp the pane option so future reads need no mirror lookup. Mutates panes
 * in place. No-op (no file read) when every pane already carries its note.
 */
export async function applyPersistedNotes(panes: Pane[]): Promise<void> {
  if (!panes.some((p) => !p.note)) return;
  const notes = await readNotes();
  for (const p of panes) {
    if (p.note) continue;
    const saved = notes[p.session];
    if (saved) {
      p.note = saved;
      await setPaneNote(p.paneId, saved);
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "applyPersistedNotes"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/claude-tmux.ts tests/claude-tmux.test.ts
git commit -m "feat(claude-tmux): restore session notes from the mirror on discovery"
```

---

### Task 5: Glyph + `formatNoteCell` + `note` on `Row`

**Files:**
- Modify: `src/glyphs.ts` — add `note` to `GLYPHS`
- Modify: `bin/cc-status.ts` — `Row` interface (line 50); `buildRows` literal (line 896); add `NOTE_PREVIEW_MAX` + `formatNoteCell` near the other format helpers (~line 138)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts` (add `formatNoteCell` to the import from `../bin/cc-status.ts` on line 9):

```typescript
test("formatNoteCell shows the glyph + first line only, truncated to width", () => {
  const cell = formatNoteCell("fix snap\nthen ship", 28);
  expect(cell.startsWith(GLYPHS.note)).toBe(true);
  expect(cell).toContain("fix snap");
  expect(cell).not.toContain("then ship"); // second line dropped
  // Truncated to the budget (display width of the visible cell ≤ maxW).
  const long = formatNoteCell("x".repeat(100), 12);
  expect([...long.replace(GLYPHS.note + " ", "")].length).toBeLessThanOrEqual(12);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "formatNoteCell"`
Expected: FAIL — `formatNoteCell is not a function`.

- [ ] **Step 3: Write the implementation**

(a) In `src/glyphs.ts`, inside `GLYPHS` after the `bg` block (before the closing `} as const;`), add:

```typescript
  // Session note indicator — prefixes the inline note preview on a noted row, and
  // is shown alone on a grouped child row. nf-md note-text.
  note: "\u{F082E}", // Nerd Font (nf-md-note_text) — session note
```

(b) In `bin/cc-status.ts`, add to the `Row` interface (after `armed?` line 72):

```typescript
  note?: string; // free-text session note (decoded), set in buildRows from Pane.note
```

(c) In `buildRows`, add to the returned literal (after the `ctxBand:` line 912):

```typescript
      note: p.note,
```

(d) Add the helper and tunable near the other format helpers (after `formatBgCell`, ~line 145):

```typescript
// Inline note preview: the note glyph + the note's FIRST line only, truncated to a
// fixed cap so it never crowds the session name or the ctx slot beside it. The full
// multi-line note is read via the ' editor. Pure.
const NOTE_PREVIEW_MAX = 28; // display cells for the truncated first line
export function formatNoteCell(note: string, maxW: number): string {
  const first = note.split("\n")[0];
  return `${GLYPHS.note} ${truncate(first, maxW)}`;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "formatNoteCell"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/glyphs.ts bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): add note glyph, formatNoteCell, and Row.note"
```

---

### Task 6: Inline preview in `formatRow` (flat + grouped) via a `styleRow1` note range

The flat row shows `<glyph> <first line>` (dim) right after the session label, before the ctx slot. The grouped child shows the glyph only (no room for a preview beside the inline action line). The note must be plain text in the line and dimmed via a `styleRow1` paint range — embedding ANSI mid-line would break `styleRow1`'s code-point index math.

**Files:**
- Modify: `bin/cc-status.ts` — `styleRow1` (line 457); `formatRow` flat branch (lines 582–644) and grouped branch (lines 536–579)
- Test: `tests/claude-tmux.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/claude-tmux.test.ts`. There is an existing `mkRow`-style row builder pattern in this file; if a helper exists reuse it, otherwise build a minimal `Row` inline:

```typescript
test("formatRow shows note glyph + preview only on noted rows", () => {
  const base: Row = {
    session: "bp#704", paneId: "%1", windowIndex: "0", state: "idle", timer: null,
    fresh: false, ver: "2.1.170", title: "t", doing: "", prompt: "", isSelf: false,
    label: "bp#704", ephemeral: false, path: "/x", ctxPct: null, ctxBand: "dim",
  };
  const noted = formatRow({ ...base, note: "fix snap\nthen ship" }, false, 80)[0];
  expect(noted).toContain(GLYPHS.note);
  expect(noted).toContain("fix snap");
  const plain = formatRow({ ...base }, false, 80)[0];
  expect(plain).not.toContain(GLYPHS.note); // no glyph, no padding on an unnoted row
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "formatRow shows note glyph"`
Expected: FAIL — the rendered line has no `GLYPHS.note`.

- [ ] **Step 3: Add the `note` paint range to `styleRow1`**

Change the signature (line 457) to add a `note` range after `highlight`:

```typescript
function styleRow1(
  line: string,
  stateClr: string,
  stateW: number,
  metricsW: number,
  ctx?: { start: number; width: number; ansi: string },
  pr?: { start: number; width: number; ansi: string },
  highlight?: { positions: number[]; ansi: string },
  note?: { start: number; width: number; ansi: string },
): string {
```

Add the paint guard next to `paintPr` (after line 473):

```typescript
  const paintNote = !!(note && note.ansi && note.width > 0 && note.start >= 0 && note.start + note.width <= n);
```

Inside the loop, open the note run (after the `paintPr` open, line 483):

```typescript
    if (paintNote && i === note!.start) out += note!.ansi;
```

and close it (after the `paintPr` close, line 489):

```typescript
    if (paintNote && i === note!.start + note!.width - 1) out += "\x1b[0m";
```

- [ ] **Step 4: Wire the note into the flat branch of `formatRow`**

In the flat branch, just before `const nameBudget = ...` (line 608), build the cell:

```typescript
  // Inline note preview: glyph + first line, dim, sitting between the session name
  // and the ctx slot. Reserve its display width from the name budget; record its
  // code-point span for the dim paint range and the ctx-slot start offset.
  const noteCell = r.note ? "  " + formatNoteCell(r.note, NOTE_PREVIEW_MAX) : "";
  const noteW = dwidth(noteCell); // display width, for the budget
  const noteCP = [...noteCell].length; // code points, for styleRow1 indices
```

Change `nameBudget` (line 608) to subtract `noteW`:

```typescript
  const nameBudget = Math.max(1, cols - STATE_W - markerW - noteW - ctxW - rightW - bgW);
```

Insert `noteCell` into `left` (line 612):

```typescript
  const left = lead + marker + name + noteCell + CTX_GAP + formatCtxSlot(r.ctxPct) + bgCell; // note rides after the name
```

Shift `ctxStart` (line 614) by `noteCP`:

```typescript
  const ctxStart = STATE_W + markerW + [...name].length + noteCP + CTX_GAP.length; // start of the 4-cell slot
```

Add the dim paint range just before the `styleRow1` call (after the `highlight` const, line 633):

```typescript
  const notePaint = noteCell
    ? { start: STATE_W + markerW + [...name].length, width: noteCP, ansi: "\x1b[2m" }
    : undefined;
```

Pass it as the new last argument to `styleRow1` (line 639–643):

```typescript
  const l1styled = styleRow1(l1plain, stateColor(r.state, r.fresh), STATE_W, metricsW + compactRawLen, {
    start: ctxStart,
    width: CTX_SLOT_W,
    ansi: ctxAnsi,
  }, prPaint, highlight, notePaint);
```

- [ ] **Step 5: Wire the glyph into the grouped branch of `formatRow`**

In the grouped branch, after `const win = ...` (line 544), add the glyph indicator and fold it into the line + widths:

```typescript
    const noteMark = r.note ? " " + GLYPHS.note : ""; // grouped children show the glyph only
```

Update `leadW` (line 555) to include it:

```typescript
    const leadW = STATE_W + [...marker].length + nest.length + [...win].length + [...noteMark].length;
```

Insert `noteMark` after `win` in BOTH constructed lines — the `showPrompt` `lineA` (line 570) and the `plain` line (line 578):

```typescript
      const lineA = truncate(lead + marker + nest + win + noteMark + ctxCell + fit(promptText, budget) + elapsedCell + compactCell, cols);
```

```typescript
    const plain = truncate(lead + marker + nest + win + noteMark + ctxCell + spin + fit(actionText, budget) + elapsedCell + compactCell, cols);
```

(The grouped glyph stays plain — no dim range — keeping this branch's width math unchanged apart from the `leadW` widening, which `ctxStart = leadW + CTX_GAP.length` already tracks.)

- [ ] **Step 6: Run the test to verify it passes**

Run: `bun test -t "formatRow shows note glyph"`
Expected: PASS.

- [ ] **Step 7: Run the full suite — guard the row-layout assertions**

Run: `bun test`
Expected: PASS. If an existing `formatRow`/`styleRow1` width assertion fails, it is exercising an unnoted row (`note` undefined → `noteCell` `""` → all offsets unchanged); re-confirm the failing row has no note and fix the offset math, not the test.

- [ ] **Step 8: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): render inline note preview (flat) and glyph (grouped)"
```

---

### Task 7: `'` key + `$EDITOR` popup + restore wiring

The `'` key opens the cursor session's note in `$EDITOR` via a blocking `display-popup -E`; on close the note is saved to the pane option + the mirror. `refresh()` restores notes from the mirror each tick.

**Files:**
- Modify: `bin/cc-status.ts` — imports; `noteEditorPopupArgs` (near `compactPopupArgs`, ~line 262); `editNote()` (near `spawn()`, ~line 1633); the `'` key in `onKey` list mode (~line 1748); `applyPersistedNotes` call in `refresh()` (line 1379); the footer hint (line 1262 region, optional)
- Test: `tests/claude-tmux.test.ts` (popup-args builder only; the editor shell-out is manual)

- [ ] **Step 1: Write the failing test for the popup-args builder**

Add to `tests/claude-tmux.test.ts` (add `noteEditorPopupArgs` to the import from `../bin/cc-status.ts` on line 9):

```typescript
test("noteEditorPopupArgs builds a blocking display-popup that runs $EDITOR on the tmp file", () => {
  const args = noteEditorPopupArgs("/tmp/cc-note-1", "bp#704");
  expect(args[0]).toBe("display-popup");
  expect(args).toContain("-E"); // blocks until the editor exits
  expect(args.join(" ")).toContain("note · bp#704"); // titled with the session
  expect(args.join(" ")).toContain("${EDITOR:-vi}"); // respects $EDITOR, falls back to vi
  expect(args[args.length - 1]).toBe("/tmp/cc-note-1"); // tmp file is the editor's target
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test -t "noteEditorPopupArgs"`
Expected: FAIL — `noteEditorPopupArgs is not a function`.

- [ ] **Step 3: Add the popup-args builder**

In `bin/cc-status.ts`, after `compactPopupArgs` (~line 262):

```typescript
/**
 * Build the `tmux display-popup` argv that opens the seeded note temp file in the
 * user's editor. `-E` blocks until the editor exits (same pattern as the spawn /
 * compact popups), so the caller can read the file back afterwards. The command is
 * `sh -c '"${EDITOR:-vi}" "$1"' sh <tmp>` — $EDITOR is expanded inside the popup
 * shell (falling back to vi), and the tmp path is a positional arg, never spliced,
 * so it stays shell-safe. Pure.
 */
export function noteEditorPopupArgs(tmpPath: string, session: string): string[] {
  return [
    "display-popup", "-E", "-w", "80%", "-h", "80%", "-b", "rounded", "-S", "fg=colour39",
    "-T", ` note · ${session} `,
    "sh", "-c", '"${EDITOR:-vi}" "$1"', "sh", tmpPath,
  ];
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test -t "noteEditorPopupArgs"`
Expected: PASS.

- [ ] **Step 5: Add the `editNote()` flow**

First extend the cc-status imports from `../src/claude-tmux.ts` to include `setPaneNote, writeNote, applyPersistedNotes` (find the existing import line and add them). `readFile`, `rm`, `tmpdir`, `join` are already imported (used by `spawn()`).

Add `editNote()` near `spawn()` (~line 1633):

```typescript
/**
 * Open the cursor session's note in $EDITOR via a blocking display-popup, then save
 * the result to the pane option (@cc_note) and the notes.json mirror. The tmp file
 * is seeded with the current note so the editor opens on it; an empty save clears
 * the note. A dismissed editor that wrote nothing leaves the seed in place, so the
 * note is re-saved unchanged (harmless). Pins paneId/session so a refresh can't
 * retarget mid-edit.
 */
async function editNote(): Promise<void> {
  const row = state.rows.find((r) => r.paneId === state.cursorPane);
  if (!row) {
    state.flash = "no session selected";
    render();
    return;
  }
  if (!process.env.TMUX) {
    state.flash = "not inside tmux — can't edit notes";
    render();
    return;
  }
  const { paneId, session } = row;
  const tmp = join(tmpdir(), `cc-note-${process.pid}-${Date.now()}`);
  await Bun.write(tmp, row.note ?? "");
  await tmux(noteEditorPopupArgs(tmp, session));
  let text = "";
  try {
    text = await readFile(tmp, "utf8");
  } catch {
    text = row.note ?? ""; // editor wrote nothing → keep the current note
  }
  await rm(tmp, { force: true }).catch(() => {});
  text = text.replace(/\s+$/, ""); // drop the trailing newline editors append
  await setPaneNote(paneId, text);
  await writeNote(session, text);
  render(); // repaint over the popup residue with the new preview
}
```

- [ ] **Step 6: Bind the `'` key in list mode**

In `onKey`, list mode, next to the `/` filter check (after line 1753, inside `if (state.mode === "list")`):

```typescript
    if (str === "'" && !ctrl && !meta) {
      void editNote();
      return;
    }
```

- [ ] **Step 7: Wire restore into `refresh()`**

In `refresh()`, immediately after `const panes = await claudePanes();` (line 1379):

```typescript
  await applyPersistedNotes(panes); // restore notes from the mirror onto fresh panes
```

- [ ] **Step 8: Run the full suite**

Run: `bun test`
Expected: PASS.

- [ ] **Step 9: Manual verification (the `$EDITOR` shell-out is not automated)**

Per the testing notes, never drive a real editor in tests. Verify by hand:

```bash
# Kill any stale popup process first (see memory: ccstatus-popup-stale-process).
tmux kill-session -t _ccstatus 2>/dev/null
bun bin/cc-status.ts
```

Expected: with the cursor on a session, press `'` → `$EDITOR` opens in a popup seeded with the current note. Type a multi-line note, save+quit → the popup closes and the row shows `<glyph> <first line>`. Press `'` again → the full multi-line note reopens. Empty the file + save → the glyph disappears. Kill and relaunch the session with the same name → the note returns (mirror restore).

- [ ] **Step 10: Commit**

```bash
git add bin/cc-status.ts tests/claude-tmux.test.ts
git commit -m "feat(cc-status): edit session notes in \$EDITOR via the ' key"
```

---

## Self-review

**Spec coverage:**
- Per-pane `@cc_note` live store → Tasks 1, 2. ✓
- Multi-line safety (not in spec; surfaced here) → Task 1 encode/decode. ✓
- Session-name JSON mirror + restore → Tasks 3, 4, 7 (refresh wiring). ✓
- `note?` on `Pane`/`Row` → Tasks 2, 5. ✓
- Inline glyph + truncated first line, only on noted rows → Tasks 5, 6. ✓
- Glyph from `GLYPHS`, `\u{…}` with comment, code-point math → Task 5 (glyph), Task 6 (`[...]` offsets). ✓
- Full note via `'` in `$EDITOR` (display-popup, not raw-mode suspend) → Task 7. ✓
- Empty save clears note (option + mirror) → Tasks 3 (`writeNote` delete), 7 (`editNote`). ✓
- No `cc note` CLI → not in plan. ✓
- Grouped (multi-pane) rows: glyph-only indicator (a planning decision — no room for a preview beside the inline action line) → Task 6, Step 5. **Override here if you want the preview on grouped rows too.**

**Placeholder scan:** none — every code step has full code and exact run/commit commands.

**Type consistency:** `setPaneNote(paneId, text)`, `writeNote(session, text)`, `readNotes(): Record<string,string>`, `applyPersistedNotes(panes)`, `formatNoteCell(note, maxW)`, `noteEditorPopupArgs(tmpPath, session)`, `Pane.note?`/`Row.note?`, and the `styleRow1` `note` range `{start,width,ansi}` are referenced consistently across tasks.
