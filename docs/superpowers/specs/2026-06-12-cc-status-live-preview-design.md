# cc-status: Enter → live read-only pane preview

Date: 2026-06-12
Status: Approved design (pre-implementation)

## Purpose

Change the `cc-status` monitor's `Enter` action from *jump to the session* to
*open a live, read-only preview of the selected Claude's pane in a tmux popup*.
You can glance at what a Claude is doing without leaving the monitor or switching
your client. Jumping moves to a dedicated key.

## Decisions (resolved during brainstorming)

| Question | Decision |
|---|---|
| What Enter does | Opens a live preview popup of the selected pane (not jump) |
| Popup kind | A genuine `tmux display-popup` showing the real live session, read-only |
| Fidelity | The **exact** selected pane/window (grouped read-only session, killed on close) |
| Close | Single key — `q` or `Esc` |
| Jump action | Moves from `Enter` to **`g`** (keeps the exact-pane focus behavior) |
| Popup size | 90% × 90%, border title = row label + state |

## Keybinding changes (list mode only)

- `Enter` → `preview()` the selected pane (new).
- `g` → `jump()` (the existing `select-window`+`select-pane`+`switch-client`
  logic, moved off `Enter`).
- Footer help line updates to: `… · Enter preview · g go · m message · q quit`.
- Compose/confirm modes are unchanged (`Enter` still inserts a newline in the
  composer; `g` typed in the composer is literal text).

## The popup mechanism

Pressing `Enter` runs a single `tmux display-popup` whose command shows the exact
selected pane live and read-only, then cleans itself up. The pane is shown via
tmux's **grouped-session** trick so the user's real client is never disturbed:

1. Create a throwaway grouped session bound to the target session:
   `tmux new-session -d -s <tmp> -t <session>`. A grouped session shares the
   window list but has an **independent active-window pointer**, so changing its
   current window does not move the original session for any other client.
2. Pin it to the selected pane's window: `tmux select-window -t <tmp>:<windowIndex>`.
3. Attach read-only inside the popup pane: `tmux attach -r -t <tmp>`.
4. When the attach exits (detach), `tmux kill-session -t <tmp>`.

`<tmp>` is unique per preview: `ccprev-<pid>-<paneid-without-%>` (e.g.
`ccprev-50321-395`).

### Single-key close

A read-only client still executes **command** key-bindings (only key *forwarding*
to panes is blocked), which is why this works:

- At cc-status startup, define a dedicated key table once (idempotent):
  `tmux bind-key -T ccpreview q detach-client` and the same for `Escape`.
- The temp session sets `key-table ccpreview` (`tmux set-option -t <tmp> key-table
  ccpreview`), so bare `q`/`Esc` in the popup detaches → the attach exits → the
  popup closes → the temp session is killed. Other keys are unbound (and harmless,
  since the client is read-only).

### Popup invocation

```
tmux display-popup -w 90% -h 90% -T " <label> · <state> " -E "<inner-sh>"
```
- `-E` closes the popup when `<inner-sh>` exits.
- `-T` sets the border title, e.g. `bp#710 ⟨w2⟩ · ● busy 53s`.
- `<inner-sh>` performs steps 1–4 above.

## Lifecycle inside cc-status

`preview()` (async):
1. Look up the selected row; return if none.
2. Pause the data tick: clear the `setInterval` (or set a `paused` flag the tick
   checks) so cc-status does not repaint underneath the popup.
3. `await` the (blocking) `display-popup` call.
4. Resume the tick and force one `render()` (the screen needs a repaint after the
   popup is dismissed).

On cc-status exit, best-effort `kill-session` of any stray `ccprev-<pid>-*`
sessions (defensive — the inner script normally kills its own temp session).

## Architecture / layering

Per the project rule, tmux specifics live in the library, not the tool.

Add to `src/claude-tmux.ts`:
- `ensurePreviewKeytable(): Promise<void>` — idempotently binds `q`/`Escape` →
  `detach-client` in the `ccpreview` key table. Called once at cc-status startup.
- `previewPopupArgs(opts): string[]` — **pure**. Given
  `{ session, windowIndex, paneId, label, state, pid }`, returns the full
  `display-popup` argv (including the assembled `<inner-sh>`). Pure so it is
  unit-testable without tmux.
- `livePreview(opts): Promise<void>` — runs `tmux(previewPopupArgs(opts))`. Thin.
- `killStrayPreviews(pid): Promise<void>` — best-effort cleanup of
  `ccprev-<pid>-*`.

`bin/cc-status.ts` keeps the loop: on `Enter`, call `preview()` which pauses the
tick and calls `livePreview(...)`.

## Testing

The popup is interactive (real tmux client), so it is verified by a manual smoke
test. Two things are automatable and will be tested:

1. **`previewPopupArgs` (pure)** — asserts the argv contains `display-popup`,
   `-E`, the read-only `attach -r`, the temp name `ccprev-<pid>-<paneid>`, the
   correct `<session>` and `select-window … :<windowIndex>`, and the title.
2. **Core invariant (throwaway tmux sessions)** — create a 2-window session, make
   a grouped session, `select-window` to window 1 in the grouped session, and
   assert the **original** session's active window is unchanged. This de-risks the
   "doesn't disturb your client" claim without any Claude or popup.

Manual smoke (real Claude panes, throwaway): Enter opens the popup on the exact
selected pane, content is live and read-only, `q`/`Esc` closes it, the monitor
repaints cleanly, and no `ccprev-*` session is left behind. Never send to a live
agent during testing.

## Risks to validate in the implementation plan (each with a fallback)

These tmux behaviors are assumed; the plan verifies each with a real experiment
before the code depends on it, and surfaces any failure rather than shipping
something flaky:

1. **`display-popup -E <cmd>` blocks** the invoking `tmux` call until the popup
   closes. *Fallback:* if it returns immediately, drive the pause/resume via a
   completion signal (e.g. the inner script writes a sentinel) instead of `await`.
2. **Grouped `select-window` does not disturb the original** session's active
   window. *Fallback:* `link-window` the target window into a plain temp session
   instead of grouping.
3. **Read-only + `ccpreview` key-table makes bare `q` detach.** *Fallback:* close
   via native `prefix d` and document it (drop the single-key requirement).
4. **Nested `attach` inside a popup** behaves acceptably (tmux warns about nesting;
   read-only should keep it safe). *Fallback:* show the window via a different
   popup content strategy if nesting misbehaves.

## Out of scope

- Interacting with the previewed pane (it is strictly read-only).
- Scrollback navigation inside the popup beyond what the live attach provides.
- Any change to `cc-msg`.
- Preview for the cc-status pane itself (previewing your own pane is allowed but
  unremarkable; no special-casing).
