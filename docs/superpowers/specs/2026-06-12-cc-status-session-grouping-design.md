# cc-status: group multiple Claudes under their tmux session

Date: 2026-06-12
Status: Approved design (pre-implementation)

## Purpose

When a tmux session holds more than one Claude (split panes / multiple windows),
display those Claudes grouped under a single session header in the `cc-status`
monitor, instead of as flat repeated rows. A session with a single Claude stays a
plain flat row.

## Decisions (resolved during brainstorming)

| Question | Decision |
|---|---|
| When to group | Only sessions with >1 Claude; singletons stay flat (no header) |
| Header line | `name  (count · busy busy)` — e.g. `bp#710  (2 · 1 busy)` |
| Header style | Bold (`\x1b[1m…\x1b[0m`); no new colour |
| Grouped child left column | Window index `w<n>` (e.g. `w1`, `w2`) |
| Child indent / alignment | 2-space indent; STATE/VER/TITLE stay aligned with flat rows |
| Header selectable? | No — `↑/↓`/`j/k` skip headers, landing only on pane rows |

## Key design property

Grouping is a **pure display concern**. The selectable set — the `Row[]` produced
by `buildRows`, keyed by `paneId` — is unchanged. Headers are display-only lines
interleaved at render time. Therefore navigation (`moveCursor`), the cursor
(`cursorPane`), `jump`, `preview`, `send`, and the bold-cyan selection highlight
all keep operating on pane rows exactly as today, and naturally skip headers
(headers are not members of `Row[]`). This keeps the change low-risk and confined
to rendering.

## Architecture

All changes are in `bin/cc-status.ts` (pure functions) plus its tests. No library
change.

### New display model

```ts
export type DisplayLine =
  | { kind: "header"; session: string; count: number; busy: number }
  | { kind: "row"; row: Row; grouped: boolean };
```

### New / changed pure functions

- `buildDisplay(rows: Row[]): DisplayLine[]` — **new, pure.** Walks the rows
  (already sorted by session name then window index by `buildRows`) and groups
  consecutive same-session rows:
  - A session with exactly one row → one `{ kind:"row", row, grouped:false }`.
  - A session with >1 row → a `{ kind:"header", session, count, busy }` (where
    `count` = rows in the group, `busy` = how many are busy) followed by each row
    as `{ kind:"row", row, grouped:true }` in window order.

- `formatHeader(h: { session; count; busy }, cols: number): string` — **new,
  pure.** Returns `\x1b[1m` + `truncate(`${session}  (${count} · ${busy} busy)`,
  cols)` + `\x1b[0m`.

- `formatRow(r: Row, selected: boolean, cols: number, grouped = false): string`
  — **changed.** New optional `grouped` flag:
  - `grouped === false` (flat / singleton): unchanged — `${marker}${fit(r.label,
    SESS_W)} …`, where `marker` is `"▸ "`/`"  "`, and `r.label` is the session
    name (singletons have no `⟨w⟩` suffix).
  - `grouped === true` (child): `"  "` (2-space indent) + `${marker}` +
    `fit("w" + r.windowIndex, SESS_W - 2)` + the same ` ${fit(state, STATE_W)}
    ${fit(ver, VER_W)} ${title}${you}` tail. The widths (`2 + 2 + (SESS_W-2)` =
    `2 + SESS_W`) match the flat row's `2 + SESS_W`, so STATE aligns.
  - The bold-cyan selection wrap (`\x1b[1;36m … \x1b[0m`) still applies when
    `selected`, for both flat and grouped rows.

- `renderFrame(rows, cursorPane, cols, footer)` — **changed.** Body iterates
  `buildDisplay(rows)`:
  - `header` → `formatHeader(...)`.
  - `row` → `formatRow(d.row, d.row.paneId === cursorPane, cols, d.grouped)`.
  - Empty-state (`rows.length === 0`) still renders the
    `no Claude sessions running` placeholder. Signature, the synchronized-output
    wrap, header row, blank line, footer, and clear codes are all unchanged.

### Unchanged

`buildRows` (still sorts by session→window and still sets `row.label =
"session ⟨w<n>⟩"` for duplicate sessions — that label remains the human-friendly
target name used in the compose/confirm/flash text). `moveCursor`, `cursorPane`,
`jump`, `preview`, `send`, `attemptSend`, the loop, and all key handling.

## Resulting layout

```
SESSION                        STATE      VER      TITLE
  solo-chore                   ○ idle     2.1.170  chore
bp#710  (2 · 1 busy)
  ▸ w1                         ○ idle     2.1.170  —
    w2                         ● busy 53s 2.1.170  review
```

## Testing

The display logic is pure → unit-tested in `tests/cc-status.test.ts`:

- `buildDisplay`:
  - all singletons → no headers; each a `row` with `grouped:false`.
  - a 2-pane session → a `header` with `count:2` and the right `busy` count,
    followed by two `grouped:true` rows in window order.
  - mixed (one singleton + one dup session) → correct ordered sequence
    (`row`, `header`, `row`, `row`).
- `formatHeader` → contains the session name and `(2 · 1 busy)`, is bold.
- `formatRow(grouped:true)` → left column shows `w<n>`, is indented (starts with
  spaces before the marker), and a busy grouped child still shows its timer; a
  selected grouped child is still bold-cyan.
- `renderFrame` → for a dup session the frame contains the header text and the
  child `w<n>` rows; a singleton session shows no header.

The visible result is confirmed by a manual glance in the live monitor (run
`cc-status` with two Claudes in one session). No new tmux behavior is involved.

## Out of scope

- Collapsing/expanding groups.
- Grouping by anything other than tmux session (e.g. by worktree).
- Any change to `cc-msg` or the library.
- Sorting groups by anything other than session name (kept from `buildRows`).
- Selectable headers / group-level actions.
